import { ensureGameId, gameAt, gameById } from "./gameIdentity";
import { dateShort } from "./format";
import { db } from "./db";
import { isGameCancelled } from "./gameCancellations";
import { hasEnoughPlayers } from "./gameAttendance";
import { getSessionForGame } from "./store";
import * as api from "./maxApi";
import { escapeHtml, mention, paymentDetailsLine, paymentHeader } from "./messageFormatter";
import { getPayment } from "./settingsStore";
import { isCashPayment, receiptDestination, rememberPaymentDestination } from "./paymentDetails";
import { paymentDetailsKeyboard } from "./keyboard";
import { FootballSession } from "./types";

/**
 * Учёт оплаты игры (для чатов с проверкой чеков — getChatOptions().receipts):
 * после игры у каждого, кто записывал игроков основы, строка «сколько должен и
 * оплатил ли». Оплату отмечает проверка PDF-чека (receiptLogic.ts) или админ
 * (/оплатил N). Сообщение «💰 Оплата» в чате — живой список: обновляется при каждой
 * оплате, упоминает только тех, кто ещё ничего не прислал. /должники — помесячно.
 */

export type PayStatus = "unpaid" | "paid" | "review" | "manual";

export interface PaymentRow {
  id: number;
  chat_id: number;
  game_date: string;
  game_id: number | null;
  payer_id: number;
  payer_name: string;
  payer_profile: string;
  players: string; // JSON string[]
  due: number;
  paid: number;
  status: PayStatus;
  note: string | null;
  file_type: string | null; // чек на ручной проверке (вложение MAX)
  file_token: string | null;
  updated_at: number | null;
}

export const receiptsEnabled = (chatId: number, gameDate?: string) => Boolean(receiptDestination(chatId, gameDate));

export function paymentLedgerEnabled(chatId: number, gameDate?: string): boolean {
  if (isCashPayment(chatId, gameDate) || receiptsEnabled(chatId, gameDate)) return true;
  return !gameDate && Boolean(db().prepare(`SELECT 1 FROM payments p
    JOIN game_payment_methods m ON m.chat_id = p.chat_id AND (m.game_id = p.game_id OR ((m.game_id IS NULL OR p.game_id IS NULL) AND m.game_date = p.game_date))
    WHERE p.chat_id = ? AND m.method = 'cash' LIMIT 1`).get(chatId));
}
export const isSettled = (r: PaymentRow) => r.status === "paid" || r.status === "manual";
export const shortDate = (iso: string) => dateShort(new Date(iso));

export function ledgerRows(chatId: number, gameDate: string): PaymentRow[] {
  return db().prepare("SELECT * FROM payments WHERE chat_id = ? AND (game_id = ? OR (game_id IS NULL AND game_date = ?)) ORDER BY id")
    .all(chatId, gameAt(chatId, gameDate)?.id ?? null, gameDate) as PaymentRow[];
}

export function canCollectPayment(chatId: number, gameDate: string, gameId?: number | null): boolean {
  if (gameId != null && gameById(chatId, gameId)?.scheduled_at !== gameDate) return false;
  if (isGameCancelled(chatId, gameDate)) return false;
  const session = getSessionForGame(chatId, gameDate, gameId ?? gameAt(chatId, gameDate)?.id);
  return !session || hasEnoughPlayers(session);
}

export function getRow(id: number): PaymentRow | undefined {
  return db().prepare("SELECT * FROM payments WHERE id = ?").get(id) as PaymentRow | undefined;
}

/** Строки учёта игры (создаются один раз — по основе на момент первого напоминания об оплате). */
export function ensureLedger(session: FootballSession): PaymentRow[] {
  if (!hasEnoughPlayers(session) || isGameCancelled(session.chatId, session.date)) return [];
  const gameId = session.gameId ?? ensureGameId(session.chatId, session.date, session.originalDate);
  const existing = ledgerRows(session.chatId, session.date);
  if (existing.length) return existing;
  const unit = getPayment(session.chatId).amount;
  const main = session.players.filter((p) => !p.isReserve);
  const byUser = new Map<number, typeof main>();
  for (const p of main) byUser.set(p.userId, [...(byUser.get(p.userId) ?? []), p]);
  const insert = db().prepare(
    "INSERT OR IGNORE INTO payments (chat_id, game_date, game_id, payer_id, payer_name, payer_profile, players, due, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  db().transaction(() => {
    rememberPaymentDestination(session.chatId, session.date);
    for (const [userId, players] of byUser) {
      const self = players.find((p) => p.profileName) ?? players[0];
      const name = self.profileName ? self.displayName : (self.addedByName ?? self.displayName);
      const profile = self.profileName ?? self.addedByFullName ?? self.addedByName ?? self.displayName;
      insert.run(session.chatId, session.date, gameId, userId, name, profile, JSON.stringify(players.map((p) => p.displayName)), players.length * unit, Date.now());
    }
  })();
  return ledgerRows(session.chatId, session.date);
}

type PaymentChange = Partial<Pick<PaymentRow, "status" | "paid" | "note" | "file_type" | "file_token">>;
type PaymentEventKind = "manual" | "receipt" | "undo";

export function updateRow(
  chatId: number, id: number, patch: PaymentChange,
  event: { actorId: number; kind: PaymentEventKind; undoOf?: number },
): number {
  const d = db();
  return d.transaction(() => {
    const row = getRow(id);
    if (!row || row.chat_id !== chatId) throw new Error("Payment row is outside the selected chat");
    const next = { ...row, ...patch };
    const at = Date.now();
    d.prepare("UPDATE payments SET status = ?, paid = ?, note = ?, file_type = ?, file_token = ?, updated_at = ? WHERE chat_id = ? AND id = ?")
      .run(next.status, next.paid, next.note, next.file_type, next.file_token, at, chatId, id);
    const result = d.prepare("INSERT INTO payment_events (chat_id, payment_id, actor_id, kind, before_status, before_paid, before_note, after_status, after_paid, at, undo_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(chatId, id, event.actorId, event.kind, row.status, row.paid, event.kind === "manual" ? row.note : null,
        next.status, next.paid, at, event.undoOf ?? null);
    return Number(result.lastInsertRowid);
  })();
}

interface PaymentEvent {
  id: number; payment_id: number; actor_id: number; kind: PaymentEventKind; before_status: PayStatus; before_paid: number;
  before_note: string | null; after_status: PayStatus; after_paid: number; at: number;
}

export function recentPaymentEvents(chatId: number) {
  return db().prepare("SELECT e.id, e.actor_id, e.kind, e.at, e.after_status, e.after_paid, p.game_date, p.payer_name FROM payment_events e JOIN payments p ON p.id = e.payment_id AND p.chat_id = e.chat_id WHERE e.chat_id = ? ORDER BY e.id DESC LIMIT 10")
    .all(chatId) as Array<Pick<PaymentEvent, "id" | "actor_id" | "kind" | "at" | "after_status" | "after_paid"> & Pick<PaymentRow, "game_date" | "payer_name">>;
}

export function undoPaymentMark(chatId: number, actorId: number, eventId: number): PaymentRow | undefined {
  const d = db();
  return d.transaction(() => {
    const event = d.prepare("SELECT * FROM payment_events WHERE chat_id = ? AND id = ? AND kind = 'manual'").get(chatId, eventId) as PaymentEvent | undefined;
    if (!event || !["unpaid", "review"].includes(event.before_status)) return;
    const row = getRow(event.payment_id);
    if (!row || row.chat_id !== chatId || row.status !== "manual" || row.paid !== event.after_paid ||
        row.updated_at !== event.at || !canCollectPayment(chatId, row.game_date, row.game_id)) return;
    const latest = d.prepare("SELECT id FROM payment_events WHERE chat_id = ? AND payment_id = ? ORDER BY id DESC LIMIT 1").get(chatId, row.id) as { id: number } | undefined;
    if (latest?.id !== event.id) return;
    updateRow(chatId, row.id, { status: event.before_status, paid: event.before_paid, note: event.before_note },
      { actorId, kind: "undo", undoOf: eventId });
    return row;
  }).immediate();
}

/** Строка участника в списке оплаты. Упоминаем только тех, от кого ещё ничего нет. */
function rowLine(r: PaymentRow): string {
  const players = JSON.parse(r.players) as string[];
  const who = players.length > 1 || players[0] !== r.payer_name ? ` (${players.map(escapeHtml).join(", ")})` : "";
  const name = escapeHtml(r.payer_name);
  switch (r.status) {
    case "paid":
    case "manual":
      return `✅ ${name} — ${r.due} ₽${who}`;
    case "review":
      return `⏳ ${name} — ${r.due} ₽${who} — чек на проверке`;
    default:
      return `❌ ${mention(r.payer_id, r.payer_profile)} — ${r.due} ₽${who}`;
  }
}

/** Сообщение «💰 Оплата» со списком (format: html). */
export function buildLedgerText(chatId: number, gameDate: string): string {
  const rows = ledgerRows(chatId, gameDate);
  return [
    paymentHeader(chatId, gameDate),
    paymentDetailsLine(chatId, gameDate),
    isCashPayment(chatId, gameDate)
      ? "После получения наличных администратор отметит оплату."
      : "📄 Чек (PDF) — сюда в чат или боту в личку, бот отметит оплату.",
    "",
    `Оплатили ${rows.filter(isSettled).length} из ${rows.length}:`,
    ...rows.map(rowLine),
  ].join("\n");
}

const msgKey = (chatId: number, gameDate: string) => `pay_msg:${chatId}:${gameDate}`;

const stableMsgKey = (chatId: number, gameId: number) => "pay_game:" + chatId + ":" + gameId;

export function setLedgerMessage(chatId: number, gameDate: string, mid: string): void {
  const d = db();
  d.transaction(() => {
    const put = d.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
    const value = JSON.stringify({ mid });
    put.run(stableMsgKey(chatId, ensureGameId(chatId, gameDate)), value);
    // Keep the date projection readable by the previous release.
    put.run(msgKey(chatId, gameDate), value);
  })();
}

/** Перерисовать сообщение «💰 Оплата» этой игры (после оплаты/отметки админом). */
export async function refreshLedgerMessage(chatId: number, gameDate: string): Promise<void> {
  if (!canCollectPayment(chatId, gameDate)) return;
  const mid = getLedgerMessageId(chatId, gameDate);
  if (!mid) return;
  await api
    .editMessage(chatId, mid, { text: buildLedgerText(chatId, gameDate), format: "html", attachments: [paymentDetailsKeyboard(chatId, gameDate)] })
    .catch((err) => console.warn("[payments] не удалось обновить список оплаты:", err instanceof Error ? err.message : err));
}

export function getLedgerMessageId(chatId: number, gameDate: string): string | undefined {
  const gameId = gameAt(chatId, gameDate)?.id;
  const pick = db().prepare("SELECT value FROM meta WHERE key = ?");
  const row = ((gameId && pick.get(stableMsgKey(chatId, gameId))) || pick.get(msgKey(chatId, gameDate))) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as { mid: string }).mid : undefined;
}

// ---- /должники и /оплатил ----

const MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];

export function paymentMonthLabel(date: Date): string {
  return MONTHS[date.getMonth()] + " " + date.getFullYear();
}

/** Месяц для /должники: «» — текущий, «9» / «сентябрь» — этот месяц (последний прошедший такой), «все» — все. */
export function parseMonth(arg: string | undefined, now = new Date()): { from: Date; to: Date; label: string } | "all" | null {
  const a = (arg ?? "").trim().toLowerCase();
  if (a === "все" || a === "all") return "all";
  let month = now.getMonth();
  if (a) {
    const n = Number(a);
    const byName = MONTHS.findIndex((m) => m.startsWith(a.slice(0, 3)));
    if (Number.isInteger(n) && n >= 1 && n <= 12) month = n - 1;
    else if (byName >= 0 && a.length >= 3) month = byName;
    else return null;
  }
  const year = month > now.getMonth() ? now.getFullYear() - 1 : now.getFullYear();
  return { from: new Date(year, month, 1), to: new Date(year, month + 1, 1), label: `${MONTHS[month]} ${year}` };
}

/** Должники: кто не оплатил (в т.ч. чек на проверке или не PDF), по дате игры. */
export function debtors(chatId: number, period: ReturnType<typeof parseMonth>): PaymentRow[] {
  const rows = db()
    .prepare(`SELECT p.* FROM payments p LEFT JOIN game_cancellations c
       ON c.chat_id = p.chat_id AND c.game_date = p.game_date
       WHERE p.chat_id = ? AND c.chat_id IS NULL AND p.status NOT IN ('paid', 'manual') ORDER BY p.game_date, p.id`)
    .all(chatId) as PaymentRow[];
  return rows.filter((r) => {
    if (!canCollectPayment(chatId, r.game_date, r.game_id)) return false;
    if (!period || period === "all") return true;
    const t = new Date(r.game_date).getTime();
    return t >= period.from.getTime() && t < period.to.getTime();
  });
}

/** «3. Денис (Денис Шатров) — 350 ₽ — 18.10 · чек на проверке» */
export function debtorLine(r: PaymentRow, i: number): string {
  const players = JSON.parse(r.players) as string[];
  const forWhom = players.length > 1 || players[0] !== r.payer_name ? `, за: ${players.join(", ")}` : "";
  const note =
    r.status === "review" ? ` · ⏳ чек на проверке${r.note ? `: ${r.note}` : ""}` : "";
  return `${i + 1}. ${r.payer_name} (${r.payer_profile}) — ${r.due} ₽${forWhom} — ${shortDate(r.game_date)}${note}`;
}
