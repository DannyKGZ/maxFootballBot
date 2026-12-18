import { gameAt } from "./gameIdentity";
import { config } from "./config";
import { db } from "./db";
import { dmTarget } from "./dmTarget";
import { cancelAndNotify, restoreAndRefresh } from "./gameCancelLogic";
import { isGameCancelled, isGamePublicationSuppressed } from "./gameCancellations";
import { computeNextGameDate, isSignupOpen, nextPlayablePublication } from "./gameDays";
import { dateFull, NOT_ADMIN, timeHM } from "./format";
import { callbackButton } from "./keyboard";
import * as api from "./maxApi";
import { isChatAdmin, refreshEditedRoster } from "./sessionLogic";
import { getArchivedSession, getCancelledGameSession, getSession, getVoteSession, moveOpenSession, setSession } from "./store";
import type { ButtonAction, FootballSession } from "./types";

type GroupOpen = Extract<ButtonAction, { a: "game_open_group" }>;
type GameAction = Extract<ButtonAction, { a: "game_edit" | "game_cancel_confirm" }>;
type GameField = Exclude<Extract<GameAction, { a: "game_edit" }>["op"], "cancel" | "restore">;
type GameRef = { panelChat: number; sessionCreatedAt: number; gameDate: string; revision?: string };
const TTL = 10 * 60_000;
const stale = "Игра или выбранный чат изменились. Откройте раздел «Игра» заново.";
const fields = {
  date: "Напишите дату в формате ДД.ММ.ГГГГ. Можно сразу добавить время: ДД.ММ.ГГГГ ЧЧ:ММ.",
  time: "Напишите новое время в формате ЧЧ:ММ.",
  description: "Напишите описание этой игры (до 250 символов) или «очистить».",
};
const pending = new Map<number, GameRef & { channel: number; inGroup: boolean; messageId?: string; field: GameField; expiresAt: number }>();
const gameWhen = (value: string) => dateFull(new Date(value)) + " в " + timeHM(new Date(value));

function exactGame(ref: GameRef): FootballSession | undefined {
  const session = getSession(ref.panelChat);
  return session?.createdAt === ref.sessionCreatedAt && session.date === ref.gameDate &&
    session.gameEditRevision === ref.revision &&
    isSignupOpen(session) && !isGameCancelled(session.chatId, session.date) ? session : undefined;
}

export function gameEditRows(session: FootballSession, groupOwner?: number, cancelledToken?: string): api.KeyboardButton[][] {
  const bound = { panelChat: session.chatId, sessionCreatedAt: session.createdAt, gameDate: session.date, revision: cancelledToken ?? session.gameEditRevision };
  const button = (text: string, op: Extract<GameAction, { a: "game_edit" }>["op"]) =>
    callbackButton(text, { a: "game_edit", op, groupOwner, ...bound });
  if (cancelledToken) return [[button("↩️ Вернуть игру", "restore")]];
  return [
    [button("📅 Изменить дату", "date"), button("🕒 Изменить время", "time")],
    [button("📝 Описание игры", "description"), button("🚫 Отменить игру", "cancel")],
  ];
}

export function isGameEditAction(action: ButtonAction): action is GameAction {
  return action.a === "game_edit" || action.a === "game_cancel_confirm";
}

export async function openGroupGame(chatId: number, userId: number, action: GroupOpen, messageId?: string): Promise<string> {
  if (action.g !== chatId || !messageId) return stale;
  if (!(await isChatAdmin(chatId, userId, true))) return NOT_ADMIN;
  const active = getSession(chatId);
  const saved = getCancelledGameSession(chatId, action.gameDate);
  const session = exactGame({ ...action, panelChat: chatId, revision: active?.gameEditRevision })
    ?? (saved?.session.createdAt === action.sessionCreatedAt ? saved.session : undefined);
  if (!session || session.messageId !== messageId) return stale;
  await api.sendMessageToChat(chatId, { notify: false,
    text: "⚽ Управление игрой " + gameWhen(session.date) + ". Изменения только для этой игры.",
    attachments: [{ type: "inline_keyboard", payload: { buttons: gameEditRows(session, userId, session === saved?.session ? saved.token : undefined) } }],
  });
  return "Управление игрой ниже";
}

export async function handleGameEditAction(channel: number, userId: number, action: GameAction, inGroup = false): Promise<string> {
  const group = inGroup ? channel : await dmTarget(userId);
  if (group !== action.panelChat || (inGroup ? action.groupOwner !== userId : action.groupOwner !== undefined)) return stale;
  if (!(await isChatAdmin(group, userId, true))) return NOT_ADMIN;
  if (action.a === "game_edit" && action.op === "restore") {
    return restoreAndRefresh(group, action.gameDate, action.sessionCreatedAt, action.revision);
  }
  const session = exactGame(action);
  if (!session) return stale;
  if (action.a === "game_cancel_confirm") {
    if (action.u !== userId || !Number.isFinite(action.expiresAt) || action.expiresAt <= Date.now()) return stale;
    const notice = "🚫 Игра " + gameWhen(session.date) + " отменена. Остальные игры остаются по расписанию.";
    return await cancelAndNotify(group, session.date, "admin", notice, true) ? "Игра отменена" : stale;
  }
  if (action.op === "cancel") {
    pending.delete(userId);
    await api.sendMessageToChat(channel, {
      text: "Отменить только игру " + gameWhen(session.date) + "? Запись на неё закроется.",
      attachments: [{ type: "inline_keyboard", payload: { buttons: [
        [callbackButton("Да, отменить эту игру", {
          a: "game_cancel_confirm", u: userId, groupOwner: action.groupOwner, panelChat: group, sessionCreatedAt: session.createdAt,
          gameDate: session.date, revision: session.gameEditRevision, expiresAt: Date.now() + TTL,
        })],
      ] } }],
    });
    return "Подтвердите отмену";
  }
  if (action.op !== "date" && action.op !== "time" && action.op !== "description") return stale;
  const now = Date.now();
  for (const [id, value] of pending) if (value.expiresAt <= now) pending.delete(id);
  const prompt = { panelChat: group, sessionCreatedAt: session.createdAt, gameDate: session.date, revision: session.gameEditRevision,
    field: action.op, channel, inGroup, expiresAt: now + TTL, messageId: undefined as string | undefined };
  pending.set(userId, prompt);
  const message = await api.sendMessageToChat(channel, { notify: !inGroup,
    text: "Игра " + gameWhen(session.date) + " (" + config.timezone + ").\n" + fields[action.op] +
      (inGroup ? (action.op === "time"
        ? "\nМожно отправить время в чат отдельным сообщением или ответить здесь."
        : "\nОтветьте на это сообщение.") : "") + "\nВыйти без изменений: /отмена." });
  prompt.messageId = message.message.body.mid;
  return "Напишите новое значение";
}

const clock = /^([01]\d|2[0-3]):([0-5]\d)$/;
function newStart(current: string, field: "date" | "time", input: string): Date | undefined {
  const next = new Date(current);
  if (field === "time") {
    const time = clock.exec(input);
    if (!time) return;
    next.setHours(Number(time[1]), Number(time[2]), 0, 0);
    return timeHM(next) === input ? next : undefined;
  }
  const match = /^(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}:\d{2}))?$/.exec(input);
  if (!match) return;
  const time = match[4] ?? timeHM(next);
  const hhmm = clock.exec(time);
  if (!hhmm) return;
  next.setFullYear(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  next.setHours(Number(hhmm[1]), Number(hhmm[2]), 0, 0);
  return dateFull(next) === match.slice(1, 4).join(".") && timeHM(next) === time ? next : undefined;
}

function moveBlocker(session: FootballSession, next: Date): string | undefined {
  const group = session.chatId;
  const date = next.toISOString();
  const original = session.originalDate ?? session.date;
  if (+next <= Date.now()) return "Новое время должно быть в будущем.";
  if (isGameCancelled(group, date) || (date !== original && isGamePublicationSuppressed(group, date))) {
    return "Это время уже относится к другой отменённой или перенесённой игре.";
  }
  const targetId = gameAt(group, date)?.id;
  if ((targetId !== undefined && targetId !== session.gameId) || getArchivedSession(group)?.date === date ||
      db().prepare("SELECT 1 FROM game_moves WHERE chat_id = ? AND moved_date = ? AND original_date <> ?")
        .get(group, date, original) ||
      (date !== original && +computeNextGameDate(group, new Date(+next - 1)) === +next)) {
    return "В это время уже есть другая игра.";
  }
  if (session.paymentMessageId || (session.gameId !== undefined ? getVoteSession(group)?.gameId === session.gameId : getVoteSession(group)?.gameDate === session.date) || session.voteAutoStarted ||
      db().prepare("SELECT 1 FROM payments WHERE chat_id = ? AND game_date IN (?, ?)").get(group, session.date, date) ||
      db().prepare("SELECT 1 FROM game_payment_destinations WHERE chat_id = ? AND game_date IN (?, ?)").get(group, session.date, date) ||
      db().prepare("SELECT 1 FROM game_payment_methods WHERE chat_id = ? AND game_date IN (?, ?)").get(group, session.date, date) ||
      session.notified?.some((key) => key.startsWith("pay"))) {
    return "Оплата или голосование уже открыты. Бот не переносит игру, чтобы не потерять связанные записи.";
  }
  // The current architecture has a single active signup per chat. Never let a moved game
  // be silently archived by another game's scheduled publication.
  let publication = nextPlayablePublication(group);
  if (publication?.game.toISOString() === original) publication = nextPlayablePublication(group, publication.publication);
  if (!publication) return "Не удалось проверить следующую публикацию по расписанию. Дата и время не изменены.";
  if (next >= publication.publication) {
    return "На это время уже откроется запись на другую игру. Выберите время до " + gameWhen(publication.publication.toISOString()) + ".";
  }
  return undefined;
}

export async function handleAwaitedGameEdit(
  channel: number, userId: number, raw: string, inGroup = false, replyTo?: string, isPlainMessage = false,
): Promise<boolean> {
  const prompt = pending.get(userId);
  if (!prompt || prompt.channel !== channel || prompt.inGroup !== inGroup) return false;
  const input = raw.trim();
  if (inGroup) {
    if (!prompt.messageId) return false;
    const directTime = isPlainMessage && prompt.field === "time" && clock.test(input) && Date.now() < prompt.expiresAt;
    if (replyTo !== prompt.messageId && !directTime) return false;
  }
  if (input.startsWith("/") && input.toLowerCase() !== "/отмена") return false;
  const reply = async (text: string) => { await api.sendMessageToChat(channel, { text, notify: !inGroup }); return true; };
  if (input.toLowerCase() === "/отмена") { pending.delete(userId); return reply("Изменения не сохранены."); }
  const group = inGroup ? channel : await dmTarget(userId);
  const allowed = group === prompt.panelChat && await isChatAdmin(group, userId, true);
  if (pending.get(userId) !== prompt) return reply(stale);
  const session = exactGame(prompt);
  if (!allowed || !session || Date.now() >= prompt.expiresAt) { pending.delete(userId); return reply(stale); }
  if (prompt.field === "description") {
    if ([...input].length > 250) return reply(fields.description);
    session.gameDescription = input.toLowerCase() === "очистить" ? undefined : input;
    setSession(session);
  } else {
    const next = newStart(session.date, prompt.field, input);
    if (!next) return reply("Не понял значение. " + fields[prompt.field]);
    if (next.toISOString() === session.date) { pending.delete(userId); return reply("Дата и время не изменились."); }
    const blocked = moveBlocker(session, next);
    if (blocked) return reply(blocked);
    moveOpenSession(session, next.toISOString());
  }
  pending.delete(userId);
  const refreshed = await refreshEditedRoster(session);
  return reply((refreshed ? "✅ Обновил карточку игры " : "Игра сохранена, но карточка в чате пока не обновилась: ") +
    gameWhen(session.date) + ". Расписание остальных игр не изменилось.");
}
