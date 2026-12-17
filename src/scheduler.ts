import cron, { ScheduledTask } from "node-cron";
import { config, isManagedChat } from "./config";
import { closeSignupIfStarted, publishNewSession } from "./sessionLogic";
import { runNotifications } from "./notifications";
import { getChatOptions, getGameSlots, loadSchedule } from "./settingsStore";
import { gameAtPublication, slotCrons } from "./gameDays";
import { isGameCancelled, isGamePublicationSuppressed } from "./gameCancellations";
import { rolloverIfDue } from "./seasonLogic";
import { getAllArchivedSessions, getAllSessions, getAllVoteSessions, getSession, getSessionForGame, setArchivedSession, setSession, syncMatchHistory } from "./store";
import { pruneMatchHistory } from "./matchHistory";
import { pruneIncomingUpdates } from "./updateQueue";
import { autoStartVoteIfDue, finalizeVote, publishVoteResults } from "./voteLogic";
import { MIN_GAME_PLAYERS, mainPlayerCount, needsAttendanceCheck } from "./gameAttendance";
import { cancelAndNotify } from "./gameCancelLogic";
import { dateFull, timeHM } from "./format";

// Свои cron-задачи публикации записи у каждого чата (у /игры — по одной на пару).
const tasks = new Map<number, ScheduledTask[]>();

/**
 * (Пере)запускает публикацию записи чата по cron-выражению; прежнее расписание
 * этого чата останавливается. Вызывается при старте и после /расписание.
 */
export function applySchedule(chatId: number, expression: string | string[]): void {
  const expressions = Array.isArray(expression) ? expression : [expression];
  const slots = Array.isArray(expression) ? getGameSlots(chatId) : null;
  for (const e of expressions) if (!cron.validate(e)) throw new Error(`Некорректное cron-выражение: ${e}`);
  for (const t of tasks.get(chatId) ?? []) t.stop();
  tasks.set(
    chatId,
    expressions.map((e, index) =>
      cron.schedule(
        e,
        async () => {
          try {
            const game = gameAtPublication(chatId, new Date(), slots?.[index]);
            if (isGamePublicationSuppressed(chatId, game.toISOString())) {
              console.log(`[scheduler] пропускаю ${isGameCancelled(chatId, game.toISOString()) ? "отменённую" : "перенесённую"} игру ${game.toISOString()} в чате ${chatId}`);
              return;
            }
            if (getSession(chatId)?.date === game.toISOString()) return;
            console.log(`[scheduler] публикую новую запись в чат ${chatId}`);
            await publishNewSession(chatId, game);
          } catch (err) {
            console.error(`[scheduler] ошибка публикации записи в чат ${chatId}:`, err);
          }
        },
        { timezone: config.timezone },
      ),
    ),
  );
  console.log(`[scheduler] чат ${chatId}: запись по расписанию ${expressions.map((e) => `"${e}"`).join(", ")} (${config.timezone})`);
}

/** Действующее расписание чата: /игры, иначе /расписание, иначе CRON_SCHEDULE. */
export function applyChatSchedule(chatId: number): void {
  applySchedule(chatId, slotCrons(chatId) ?? loadSchedule(chatId)?.cron ?? config.cronSchedule);
}

/**
 * Раз в TICK_INTERVAL_MS: уведомления перед/после игры (notifications.ts) и
 * автозакрытие голосования. Отметки хранятся в базе — рестарт не даёт повторов.
 */
async function tick(now = Date.now()): Promise<void> {
  const current = getAllSessions();
  const archived = getAllArchivedSessions().filter((s) => getSession(s.chatId)?.date !== s.date);
  for (const session of [...current, ...archived]) {
    const game = new Date(session.date);
    if (!isManagedChat(session.chatId) || !needsAttendanceCheck(session) || game.getTime() > now) continue;
    if (getSessionForGame(session.chatId, session.date, session.gameId) !== session) continue;
    const count = mainPlayerCount(session);
    if (count < MIN_GAME_PLAYERS) {
      const notice = `🚫 Игра ${dateFull(game)} в ${timeHM(game)} не состоялась. В основе собралось ${count} из ${MIN_GAME_PLAYERS} игроков.`;
      await cancelAndNotify(session.chatId, session.date, "not_enough_players", notice, true);
    } else {
      session.attendanceConfirmed = true;
      const save = getSession(session.chatId) === session ? setSession : setArchivedSession;
      save(session);
    }
  }
  syncMatchHistory(now);
  pruneMatchHistory(now);
  pruneIncomingUpdates(now);
  // Игра началась — запись закрывается, список фиксируется.
  const sessions = getAllSessions().filter((s) => isManagedChat(s.chatId)); // только чаты из CHAT_IDS
  for (const session of sessions) {
    try {
      await closeSignupIfStarted(session, now);
    } catch (err) {
      console.error("[scheduler] ошибка закрытия записи:", err);
    }
  }

  await runNotifications(now);

  // Новый сезон / игровой год: сезонный рейтинг MVP с нуля, 1 декабря — легенда года.
  for (const chatId of config.chatIds) {
    await rolloverIfDue(chatId, new Date(now)).catch((err) => console.error(`[scheduler] ошибка смены сезона в чате ${chatId}:`, err));
    await publishVoteResults(chatId);
  }

  // Через час после начала игры (в 21:30) голосование за MVP открывается само.
  for (const session of sessions) {
    try {
      await autoStartVoteIfDue(session, now);
    } catch (err) {
      console.error("[scheduler] ошибка автозапуска голосования:", err);
    }
  }

  for (const vote of getAllVoteSessions()) {
    const hours = getChatOptions(vote.chatId).voteAutoClose;
    if (hours <= 0 || now - vote.createdAt < hours * 3_600_000) continue;
    try {
      console.log(`[scheduler] автозакрытие голосования в чате ${vote.chatId}`);
      await finalizeVote(vote.chatId, true);
    } catch (err) {
      console.error("[scheduler] ошибка автозакрытия голосования:", err);
    }
  }
}

let ticking = false;
let timer: NodeJS.Timeout | undefined;

/** Старт: расписание, сохранённое админом (иначе CRON_SCHEDULE), и периодические проверки. */
export function startScheduler(): void {
  if (config.chatIds.length === 0) console.warn("[scheduler] CHAT_IDS (CHAT_ID) не задан — публиковать запись некуда");
  for (const chatId of config.chatIds) applyChatSchedule(chatId);
  timer = setInterval(() => {
    if (ticking) return; // предыдущая проверка ещё идёт (очистка чата может занять время)
    ticking = true;
    tick()
      .catch((err) => console.error("[scheduler] ошибка периодической проверки:", err))
      .finally(() => (ticking = false));
  }, config.tickIntervalMs);
}

export function stopScheduler(): void {
  clearInterval(timer);
  for (const chatTasks of tasks.values()) for (const task of chatTasks) task.stop();
  tasks.clear();
}
