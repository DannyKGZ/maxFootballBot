import { randomUUID } from "node:crypto";
import { gameAt } from "./gameIdentity";
import { config } from "./config";
import { db } from "./db";
import { dmTarget } from "./dmTarget";
import { cancelAndNotify, restoreAndRefresh } from "./gameCancelLogic";
import { isGameCancelled, isGamePublicationSuppressed } from "./gameCancellations";
import { computeNextGameDate, isSignupOpen, nextPlayablePublication } from "./gameDays";
import { dateFull, dateShort, NOT_ADMIN, timeHM, WEEKDAYS_SHORT } from "./format";
import { callbackButton } from "./keyboard";
import * as api from "./maxApi";
import { isChatAdmin, refreshEditedRoster } from "./sessionLogic";
import { getArchivedSession, getCancelledGameSession, getSession, getVoteSession, moveOpenSession, setSession } from "./store";
import type { ButtonAction, FootballSession } from "./types";

type GroupOpen = Extract<ButtonAction, { a: "game_open_group" }>;
type GameAction = Extract<ButtonAction, { a: "game_edit" | "game_cancel_confirm" | "game_edit_pick" }>;
type GameField = Exclude<Extract<GameAction, { a: "game_edit" }>["op"], "cancel" | "restore">;
type GameRef = { panelChat: number; sessionCreatedAt: number; gameDate: string; revision?: string };
const TTL = 10 * 60_000;
const stale = "Игра или выбранный чат изменились. Откройте раздел «Игра» заново.";
const fields = {
  date: "Напишите дату в формате ДД.ММ.ГГГГ. Можно сразу добавить время: ДД.ММ.ГГГГ ЧЧ:ММ.",
  time: "Напишите новое время в формате ЧЧ:ММ.",
  description: "Напишите описание этой игры (до 250 символов) или «очистить».",
};
type EditPrompt = GameRef & {
  channel: number; inGroup: boolean; messageId?: string; field: GameField;
  expiresAt: number; token: string; hour?: string; dates?: Array<[string, string]>;
};
const pending = new Map<number, EditPrompt>();
const hours = Array.from({ length: 8 }, (_, i) => String(i + 16));
const minutes = Array.from({ length: 12 }, (_, i) => String(i * 5).padStart(2, "0"));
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
  return action.a === "game_edit" || action.a === "game_cancel_confirm" || action.a === "game_edit_pick";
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

export async function handleGameEditAction(
  channel: number, userId: number, action: GameAction, inGroup = false, messageId?: string,
): Promise<string> {
  const group = inGroup ? channel : await dmTarget(userId);
  if (group !== action.panelChat) return stale;
  if (action.a === "game_edit_pick") {
    if (action.u !== userId) return stale;
    if (!(await isChatAdmin(group, userId, true))) return NOT_ADMIN;
    return handleGamePick(channel, userId, action, inGroup, messageId);
  }
  if (inGroup ? action.groupOwner !== userId : action.groupOwner !== undefined) return stale;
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
  const prompt: EditPrompt = {
    panelChat: group, sessionCreatedAt: session.createdAt, gameDate: session.date, revision: session.gameEditRevision,
    field: action.op, channel, inGroup, expiresAt: now + TTL, token: randomUUID(),
    dates: action.op === "date" ? upcomingDates(session.date, now) : undefined,
  };
  pending.set(userId, prompt);
  const message = await api.sendMessageToChat(channel, { notify: !inGroup, ...promptBody(prompt, userId) });
  prompt.messageId = message.message.body.mid;
  return prompt.field === "description" ? "Напишите описание" : "Выберите вариант или введите вручную";
}

function upcomingDates(gameDate: string, now: number): Array<[string, string]> {
  const dates: Array<[string, string]> = [];
  const today = new Date(now);
  for (let offset = 0; offset <= 7 && dates.length < 7; offset++) {
    const day = new Date(today);
    day.setDate(day.getDate() + offset);
    const value = dateFull(day);
    const kickoff = newStart(gameDate, "date", value);
    if (kickoff && +kickoff > now) dates.push([WEEKDAYS_SHORT[day.getDay()] + " " + dateShort(day), value]);
  }
  return dates;
}

function promptBody(prompt: EditPrompt, userId: number): api.NewMessageBody {
  const button = (text: string, value: string) => callbackButton(text, {
    a: "game_edit_pick", panelChat: prompt.panelChat, u: userId, token: prompt.token, value,
  });
  let choices: api.KeyboardButton[] = [];
  let guidance = "";
  if (prompt.field === "time") {
    choices = prompt.hour === undefined
      ? hours.map(h => button(h + " ч", h))
      : minutes.map(m => button(":" + m, m));
    guidance = prompt.hour === undefined
      ? "\nВыберите час, затем минуты."
      : "\nВыбран час " + prompt.hour + ":__. Выберите минуты.";
  } else if (prompt.field === "date") {
    choices = (prompt.dates ?? []).map(([label, date]) => button(label, date));
    guidance = "\nВыберите дату. Время игры останется прежним.";
  }
  const rows: api.KeyboardButton[][] = [];
  for (let i = 0; i < choices.length; i += 4) rows.push(choices.slice(i, i + 4));
  if (prompt.hour !== undefined) rows.push([button("‹ Другой час", "back")]);
  return {
    text: "Игра " + gameWhen(prompt.gameDate) + " (" + config.timezone + ").\n" + fields[prompt.field] + guidance +
      (prompt.inGroup ? (prompt.field === "time"
        ? "\nМожно отправить время в чат отдельным сообщением или ответить здесь."
        : "\nОтветьте на это сообщение.") : "") + "\nВыйти без изменений: /отмена.",
    attachments: rows.length ? [{ type: "inline_keyboard", payload: { buttons: rows } }] : undefined,
  };
}

async function handleGamePick(
  channel: number, userId: number, action: Extract<GameAction, { a: "game_edit_pick" }>, inGroup: boolean, messageId?: string,
): Promise<string> {
  const prompt = pending.get(userId);
  if (!prompt || prompt.panelChat !== action.panelChat || prompt.channel !== channel || prompt.inGroup !== inGroup ||
      !messageId || prompt.messageId !== messageId || prompt.token !== action.token || Date.now() >= prompt.expiresAt) return stale;
  const session = exactGame(prompt);
  if (!session) { pending.delete(userId); return stale; }

  let input: string;
  if (prompt.field === "date") {
    if (!prompt.dates?.some(([, value]) => value === action.value)) return stale;
    input = action.value;
  } else if (prompt.field === "time") {
    if (prompt.hour === undefined ? hours.includes(action.value) : action.value === "back") {
      const hour = action.value === "back" ? undefined : action.value;
      const next = { ...prompt, hour, token: randomUUID() };
      pending.set(userId, next);
      try {
        await api.editMessage(channel, messageId, promptBody(next, userId));
      } catch {
        if (pending.get(userId) === next) pending.set(userId, prompt);
        return "Не удалось обновить кнопки в MAX. Введите время вручную.";
      }
      return hour === undefined ? "Выберите час" : "Выберите минуты для " + hour + ":__";
    }
    if (prompt.hour === undefined || !minutes.includes(action.value)) return stale;
    input = prompt.hour + ":" + action.value;
  } else return stale;

  const result = await applyGameEdit(userId, prompt, session, input);
  if (!result.changed) return result.text;
  await api.sendMessageToChat(channel, { text: result.text, notify: !inGroup });
  return "Изменения сохранены";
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
  return reply((await applyGameEdit(userId, prompt, session, input)).text);
}

async function applyGameEdit(userId: number, prompt: EditPrompt, session: FootballSession, input: string) {
  const unchanged = (text: string) => ({ changed: false, text });
  if (prompt.field === "description") {
    if ([...input].length > 250) return unchanged(fields.description);
    session.gameDescription = input.toLowerCase() === "очистить" ? undefined : input;
    setSession(session);
  } else {
    const next = newStart(session.date, prompt.field, input);
    if (!next) return unchanged("Не понял значение. " + fields[prompt.field]);
    if (next.toISOString() === session.date) {
      pending.delete(userId);
      return unchanged("Дата и время не изменились.");
    }
    const blocked = moveBlocker(session, next);
    if (blocked) return unchanged(blocked);
    moveOpenSession(session, next.toISOString());
  }
  pending.delete(userId);
  const refreshed = await refreshEditedRoster(session);
  return { changed: true,
    text: (refreshed ? "✅ Обновил карточку игры " : "Игра сохранена, но карточка в чате пока не обновилась: ") +
      gameWhen(session.date) + ". Расписание остальных игр не изменилось." };
}
