import { db } from "./db";

export function isGameCancelled(chatId: number, gameDate: string): boolean {
  return Boolean(db().prepare("SELECT 1 FROM game_cancellations WHERE chat_id = ? AND game_date = ?").get(chatId, gameDate));
}

/** A moved occurrence should not be published again by its original cron slot. */
export function isGamePublicationSuppressed(chatId: number, gameDate: string): boolean {
  return isGameCancelled(chatId, gameDate) || Boolean(db().prepare(
    "SELECT 1 FROM game_moves WHERE chat_id = ? AND original_date = ?",
  ).get(chatId, gameDate));
}
