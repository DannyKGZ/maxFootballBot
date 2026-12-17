import { db } from "./db";

interface GameIdentity {
  id: number;
  original_date: string;
  scheduled_at: string;
}

export function gameAt(chatId: number, date: string): GameIdentity | undefined {
  return db().prepare("SELECT id, original_date, scheduled_at FROM football_games WHERE chat_id = ? AND scheduled_at = ?")
    .get(chatId, date) as GameIdentity | undefined;
}

export function gameById(chatId: number, id: number): GameIdentity | undefined {
  return db().prepare("SELECT id, original_date, scheduled_at FROM football_games WHERE chat_id = ? AND id = ?")
    .get(chatId, id) as GameIdentity | undefined;
}

/** One handle for old and new records. Lookup by date only at this compatibility boundary. */
export function ensureGameId(chatId: number, date: string, originalDate = date): number {
  const existing = gameAt(chatId, date);
  if (existing) return existing.id;
  db().prepare("INSERT OR IGNORE INTO football_games (chat_id, original_date, scheduled_at) VALUES (?, ?, ?)")
    .run(chatId, originalDate, date);
  const created = gameAt(chatId, date);
  if (!created) throw new Error("Cannot bind a different game to an existing original slot");
  return created.id;
}

export function gameMatches(record: { date: string; gameId?: number } | undefined, date: string, id?: number): boolean {
  if (!record) return false;
  return id === undefined ? record.date === date : record.gameId === id;
}
