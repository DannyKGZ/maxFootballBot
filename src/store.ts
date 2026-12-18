import { randomUUID } from "node:crypto";
import { ensureGameId, gameAt, gameById, gameMatches } from "./gameIdentity";
import { db } from "./db";
import { config } from "./config";
import { FootballSession, PendingAction, VoteSession } from "./types";
import { CancellationReason, matchExpiresAt, rememberCancelledMatch, rememberPlayedMatch } from "./matchHistory";
import { isSignupOpen } from "./gameDays";
import { isGameCancelled } from "./gameCancellations";

// Состояние бота по чатам. Источник правды — SQLite (см. db.ts); в памяти —
// кэш тех же объектов: обработчики меняют объект и потом вызывают set*, а
// параллельные запросы работают с одним и тем же объектом и не затирают друг
// друга. Каждая запись сразу уходит в базу, поэтому перезапуск ничего не теряет.

const sessions = new Map<number, FootballSession>(); // текущая запись чата
// Последняя закрытая запись чата: по ней голосуют за MVP, если новая уже открыта.
const archived = new Map<number, FootballSession>();
const votes = new Map<number, VoteSession>();
const pendingActions = new Map<string, PendingAction>(); // key = `${chatId}:${userId}`
// id сообщений бота с момента последней очистки — после голосования их удаляем.
const sentMessageIds = new Map<number, Set<string>>();
// Последнее сообщение с рейтингом MVP — новое /mvp заменяет его.
const ratingMessages = new Map<number, string>();

const pendingKey = (chatId: number, userId: number) => `${chatId}:${userId}`;

// ---- Запись ----

export function getSession(chatId: number): FootballSession | undefined {
  return sessions.get(chatId);
}

export function getAllSessions(): FootballSession[] {
  return [...sessions.values()];
}

export function setSession(session: FootballSession): void {
  if (isGameCancelled(session.chatId, session.date)) return;
  db().transaction(() => {
    bindSession(session);
    db().prepare("INSERT OR REPLACE INTO sessions (chat_id, data) VALUES (?, ?)").run(session.chatId, JSON.stringify(session));
    rememberPlayedMatch(session);
  })();
  sessions.set(session.chatId, session);
}

function bindSession(session: FootballSession): void {
  if (session.gameId !== undefined && gameById(session.chatId, session.gameId)?.scheduled_at === session.date) return;
  session.gameId = ensureGameId(session.chatId, session.date, session.originalDate);
}

/** Preserves the roster/message identity while suppressing the original cron slot. */
export function moveOpenSession(session: FootballSession, date: string): void {
  if (sessions.get(session.chatId) !== session || isGameCancelled(session.chatId, date)) {
    throw new Error("Cannot move a stale session or into a cancelled slot");
  }
  bindSession(session);
  const original = session.originalDate ?? session.date;
  const next = { ...session, date, originalDate: date === original ? undefined : original };
  const d = db();
  d.transaction(() => {
    if (date === original) {
      d.prepare("DELETE FROM game_moves WHERE chat_id = ? AND original_date = ?").run(session.chatId, original);
    } else {
      d.prepare("INSERT INTO game_moves (chat_id, original_date, moved_date) VALUES (?, ?, ?) ON CONFLICT(chat_id, original_date) DO UPDATE SET moved_date = excluded.moved_date")
        .run(session.chatId, original, date);
    }
    const changed = d.prepare("UPDATE football_games SET scheduled_at = ? WHERE chat_id = ? AND id = ? AND scheduled_at = ?")
      .run(date, session.chatId, session.gameId, session.date);
    if (changed.changes !== 1) throw new Error("Game changed before move");
    d.prepare("UPDATE sessions SET data = ? WHERE chat_id = ?").run(JSON.stringify(next), session.chatId);
  }).immediate();
  Object.assign(session, next);
}

export function deleteSession(chatId: number): void {
  sessions.delete(chatId);
  db().prepare("DELETE FROM sessions WHERE chat_id = ?").run(chatId);
}

export function getArchivedSession(chatId: number): FootballSession | undefined {
  return archived.get(chatId);
}

export function getSessionForGame(chatId: number, gameDate: string, gameId?: number): FootballSession | undefined {
  return [getSession(chatId), getArchivedSession(chatId)].find((session) => gameMatches(session, gameDate, gameId));
}

export function getAllArchivedSessions(): FootballSession[] {
  return [...archived.values()];
}

export function setArchivedSession(session: FootballSession): void {
  if (isGameCancelled(session.chatId, session.date)) return;
  db().transaction(() => {
    bindSession(session);
    db().prepare("INSERT OR REPLACE INTO archived_sessions (chat_id, data) VALUES (?, ?)").run(session.chatId, JSON.stringify(session));
    rememberPlayedMatch(session);
  })();
  archived.set(session.chatId, session);
}

export function syncMatchHistory(now = Date.now()): void {
  for (const session of archived.values()) {
    if (matchExpiresAt(Date.parse(session.date)) <= now) {
      db().prepare("DELETE FROM archived_sessions WHERE chat_id = ?").run(session.chatId);
      archived.delete(session.chatId);
    } else rememberPlayedMatch(session, now);
  }
  for (const session of sessions.values()) {
    if (matchExpiresAt(Date.parse(session.date)) <= now) deleteSession(session.chatId);
    else rememberPlayedMatch(session, now);
  }
  for (const vote of votes.values()) {
    if (matchExpiresAt(Date.parse(vote.gameDate)) <= now) deleteVoteSession(vote.chatId);
  }
}

// ---- Открытые вопросы ("Да/Нет", "напишите имя") ----

/** Возвращает вопрос, если он ещё не устарел (PENDING_TTL_MINUTES); устаревший забывается. */
export function getPendingAction(chatId: number, userId: number): PendingAction | undefined {
  const action = pendingActions.get(pendingKey(chatId, userId));
  if (action && Date.now() - action.createdAt > config.pendingTtlMinutes * 60_000) {
    clearPendingAction(chatId, userId);
    return undefined;
  }
  return action;
}

export function setPendingAction(action: PendingAction): void {
  pendingActions.set(pendingKey(action.chatId, action.userId), action);
  db()
    .prepare("INSERT OR REPLACE INTO pending_actions (chat_id, user_id, data) VALUES (?, ?, ?)")
    .run(action.chatId, action.userId, JSON.stringify(action));
}

export function clearPendingAction(chatId: number, userId: number): void {
  if (!pendingActions.delete(pendingKey(chatId, userId))) return;
  db().prepare("DELETE FROM pending_actions WHERE chat_id = ? AND user_id = ?").run(chatId, userId);
}

// ---- Голосование ----

export function getVoteSession(chatId: number): VoteSession | undefined {
  return votes.get(chatId);
}

export function getAllVoteSessions(): VoteSession[] {
  return [...votes.values()];
}

export function setVoteSession(vote: VoteSession): void {
  if (isGameCancelled(vote.chatId, vote.gameDate)) return;
  vote.gameId ??= ensureGameId(vote.chatId, vote.gameDate);
  votes.set(vote.chatId, vote);
  db().prepare("INSERT OR REPLACE INTO votes (chat_id, data) VALUES (?, ?)").run(vote.chatId, JSON.stringify(vote));
}

export interface CancelledGameSession {
  session: FootballSession;
  token: string;
}

export function getCancelledGameSession(chatId: number, date?: string, now = Date.now()): CancelledGameSession | undefined {
  const row = (date === undefined
    ? db().prepare("SELECT token, data FROM cancelled_game_sessions WHERE chat_id = ? AND starts_at > ? ORDER BY starts_at LIMIT 1").get(chatId, now)
    : db().prepare("SELECT token, data FROM cancelled_game_sessions WHERE chat_id = ? AND game_date = ? AND starts_at > ?").get(chatId, date, now)
  ) as { token: string; data: string } | undefined;
  return row ? { token: row.token, session: JSON.parse(row.data) as FootballSession } : undefined;
}

export function restoreStoredGame(chatId: number, date: string, createdAt: number, token: string | undefined, now = Date.now()):
  { status: "stale" | "collision" } | { status: "restored"; session: FootballSession } {
  const d = db();
  const result = d.transaction(() => {
    const saved = getCancelledGameSession(chatId, date, now);
    if (!saved || saved.token !== token || saved.session.createdAt !== createdAt || !isGameCancelled(chatId, date)) {
      return { status: "stale" } as const;
    }
    if (d.prepare("SELECT 1 FROM sessions WHERE chat_id = ?").get(chatId)) return { status: "collision" } as const;
    if (gameAt(chatId, date)?.id !== saved.session.gameId) return { status: "stale" } as const;
    const session = { ...saved.session, gameEditRevision: randomUUID() };
    d.prepare("DELETE FROM game_cancellations WHERE chat_id = ? AND game_date = ?").run(chatId, date);
    d.prepare("DELETE FROM cancelled_game_sessions WHERE chat_id = ? AND game_date = ?").run(chatId, date);
    d.prepare("DELETE FROM match_history WHERE chat_id = ? AND game_at = ? AND cancellation_reason = 'admin'").run(chatId, Date.parse(date));
    d.prepare("INSERT INTO sessions (chat_id, data) VALUES (?, ?)").run(chatId, JSON.stringify(session));
    return { status: "restored", session } as const;
  }).immediate();
  if (result.status === "restored") sessions.set(chatId, result.session);
  return result;
}

/** Отмена и снятие записей этой игры вступают в силу вместе, до обращений к MAX. */
export function cancelStoredGame(chatId: number, gameDate: string, reason: CancellationReason): { sessions: FootballSession[]; vote?: VoteSession } | undefined {
  const current = sessions.get(chatId);
  const previous = archived.get(chatId);
  const vote = votes.get(chatId);
  const targetId = gameAt(chatId, gameDate)?.id;
  const cancelCurrent = gameMatches(current, gameDate, targetId);
  const cancelPrevious = gameMatches(previous, gameDate, targetId);
  const cancelVote = vote !== undefined && (targetId !== undefined && vote.gameId !== undefined
    ? vote.gameId === targetId : vote.gameDate === gameDate);
  const session = cancelCurrent ? current : cancelPrevious ? previous : undefined;
  const d = db();
  const changed = d.transaction(() => {
    if (!d.prepare("INSERT OR IGNORE INTO game_cancellations (chat_id, game_date) VALUES (?, ?)").run(chatId, gameDate).changes) return false;
    if (reason === "admin" && cancelCurrent && current && isSignupOpen(current)) {
      d.prepare("INSERT INTO cancelled_game_sessions (chat_id, game_date, starts_at, token, data) VALUES (?, ?, ?, ?, ?)")
        .run(chatId, gameDate, Date.parse(gameDate), randomUUID(), JSON.stringify(current));
    }
    if (cancelCurrent) d.prepare("DELETE FROM sessions WHERE chat_id = ?").run(chatId);
    if (cancelPrevious) d.prepare("DELETE FROM archived_sessions WHERE chat_id = ?").run(chatId);
    if (cancelVote) d.prepare("DELETE FROM votes WHERE chat_id = ?").run(chatId);
    rememberCancelledMatch(chatId, gameDate, reason, session);
    return true;
  })();
  if (!changed) return undefined;
  if (cancelCurrent) sessions.delete(chatId);
  if (cancelPrevious) archived.delete(chatId);
  if (cancelVote) votes.delete(chatId);
  return {
    sessions: [cancelCurrent ? current : undefined, cancelPrevious ? previous : undefined].filter((s): s is FootballSession => !!s),
    vote: cancelVote ? vote : undefined,
  };
}

export function deleteVoteSession(chatId: number): void {
  db().prepare("DELETE FROM votes WHERE chat_id = ?").run(chatId);
  votes.delete(chatId);
}

export function commitVoteResult(vote: VoteSession, persistResult: () => void): void {
  const current = sessions.get(vote.chatId);
  const finished = current && gameMatches(current, vote.gameDate, vote.gameId) ? { ...current, mvpDone: true } : undefined;
  db().transaction(() => {
    persistResult();
    if (finished) db().prepare("UPDATE sessions SET data = ? WHERE chat_id = ?").run(JSON.stringify(finished), vote.chatId);
    db().prepare("DELETE FROM votes WHERE chat_id = ?").run(vote.chatId);
  })();
  if (finished && current) current.mvpDone = true;
  votes.delete(vote.chatId);
}

// ---- Сообщения бота (для очистки) и рейтинг ----

/** Запоминает id сообщения, отправленного ботом в чат (для последующей очистки). */
export function trackSentMessage(chatId: number, messageId: string): void {
  let set = sentMessageIds.get(chatId);
  if (!set) sentMessageIds.set(chatId, (set = new Set()));
  set.add(messageId);
  db().prepare("INSERT OR IGNORE INTO sent_messages (chat_id, message_id) VALUES (?, ?)").run(chatId, messageId);
}

/** Забывает id удалённого сообщения, чтобы очистка не пыталась удалить его снова. */
export function untrackSentMessage(chatId: number, messageId: string): void {
  sentMessageIds.get(chatId)?.delete(messageId);
  db().prepare("DELETE FROM sent_messages WHERE chat_id = ? AND message_id = ?").run(chatId, messageId);
}

/**
 * Возвращает все отслеженные id сообщений чата, кроме `keep`, и сбрасывает
 * список (сообщения из `keep` остаются отслеженными дальше).
 */
export function takeSentMessagesForCleanup(chatId: number, keep: Array<string | null | undefined>): string[] {
  const set = sentMessageIds.get(chatId);
  if (!set) return [];
  const keepSet = new Set(keep.filter((id): id is string => Boolean(id)));
  const toDelete = [...set].filter((id) => !keepSet.has(id));
  const del = db().prepare("DELETE FROM sent_messages WHERE chat_id = ? AND message_id = ?");
  db().transaction(() => {
    for (const id of toDelete) {
      set.delete(id);
      del.run(chatId, id);
    }
  })();
  return toDelete;
}

export function getRatingMessage(chatId: number): string | undefined {
  return ratingMessages.get(chatId);
}

export function setRatingMessage(chatId: number, messageId: string): void {
  ratingMessages.set(chatId, messageId);
  db().prepare("INSERT OR REPLACE INTO rating_messages (chat_id, message_id) VALUES (?, ?)").run(chatId, messageId);
}

// ---- Загрузка при старте ----

/** Поднимает состояние из базы в кэш (и один раз переносит старые JSON — см. db.ts). */
export function loadSessionsFromDisk(): void {
  const d = db();
  const rows = (table: string) => d.prepare(`SELECT data FROM ${table}`).all() as Array<{ data: string }>;
  for (const [table, cache] of [["sessions", sessions], ["archived_sessions", archived]] as const) {
    for (const r of rows(table)) {
      const session = JSON.parse(r.data) as FootballSession;
      if (isGameCancelled(session.chatId, session.date)) continue;
      const previousId = session.gameId;
      bindSession(session);
      if (previousId !== session.gameId) d.prepare("UPDATE " + table + " SET data = ? WHERE chat_id = ?")
        .run(JSON.stringify(session), session.chatId);
      cache.set(session.chatId, session);
    }
  }
  for (const r of rows("votes")) {
    const v = JSON.parse(r.data) as VoteSession;
    if (isGameCancelled(v.chatId, v.gameDate)) continue;
    if (v.gameId === undefined) setVoteSession(v);
    else votes.set(v.chatId, v);
  }
  for (const r of rows("pending_actions")) {
    const p = JSON.parse(r.data) as PendingAction;
    pendingActions.set(pendingKey(p.chatId, p.userId), p);
  }
  for (const r of d.prepare("SELECT chat_id, message_id FROM sent_messages").all() as Array<{ chat_id: number; message_id: string }>) {
    let set = sentMessageIds.get(r.chat_id);
    if (!set) sentMessageIds.set(r.chat_id, (set = new Set()));
    set.add(r.message_id);
  }
  for (const r of d.prepare("SELECT chat_id, message_id FROM rating_messages").all() as Array<{ chat_id: number; message_id: string }>) {
    ratingMessages.set(r.chat_id, r.message_id);
  }
  console.log(
    `[store] восстановлено из ${config.dbFile}: записей ${sessions.size}, голосований ${votes.size}, открытых вопросов ${pendingActions.size}`,
  );
}

/** Каждая правка уже записана в базу — при остановке остаётся только закрыть её. */
export { closeDb as flushSessionsToDiskSync } from "./db";
