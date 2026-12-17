import { ensureGameId, gameAt } from "./gameIdentity";
import { db } from "./db";
import { config } from "./config";
import { getChatOptions, getPayment, hasOwnPayment } from "./settingsStore";

export interface PaymentDestination {
  kind: "phone" | "card";
  number: string;
  label?: string;
}

export type ReceiptDestination = PaymentDestination | { phone: string; recipient: string };

export function normalizePhone(number: string): string | undefined {
  if (/^\d{10}$/.test(number)) return "7" + number;
  if (/^[78]\d{10}$/.test(number)) return "7" + number.slice(1);
}

export function parsePaymentDestination(text: string): PaymentDestination | undefined {
  const [raw, label, extra] = text.split("|").map((part) => part.trim());
  if (extra !== undefined || (label?.length ?? 0) > 100 || !/^\+?[\d\s()-]+$/.test(raw)) return;
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+") && !/^7\d{10}$/.test(digits)) return;
  const phone = normalizePhone(digits);
  if (phone) return { kind: "phone", number: phone, label };
  if (/^\d{13,19}$/.test(digits)) return { kind: "card", number: digits, label };
}

const destinationKey = (chatId: number) => `payment_destination:${chatId}`;
export const CASH_PAYMENT_TEXT = "💵 Оплата наличными";

export function isCashPayment(chatId: number, gameDate?: string): boolean {
  const cash = getChatOptions(chatId).cashPayment === true;
  if (!gameDate) return cash;
  const saved = db().prepare("SELECT method FROM game_payment_methods WHERE chat_id = ? AND (game_id = ? OR (game_id IS NULL AND game_date = ?))")
    .get(chatId, gameAt(chatId, gameDate)?.id ?? null, gameDate) as { method: "cash" | "transfer" } | undefined;
  if (saved) return saved.method === "cash";
  if (!cash) return false;

  // Оплаты, открытые до появления режима наличных, были переводами.
  return !db().prepare(`
    SELECT 1 FROM game_payment_destinations WHERE chat_id = @chatId AND game_date = @gameDate
    UNION ALL SELECT 1 FROM payments WHERE chat_id = @chatId AND game_date = @gameDate
    UNION ALL SELECT 1 FROM sessions WHERE chat_id = @chatId AND json_extract(data, '$.date') = @gameDate
      AND json_extract(data, '$.paymentMessageId') IS NOT NULL
    UNION ALL SELECT 1 FROM archived_sessions WHERE chat_id = @chatId AND json_extract(data, '$.date') = @gameDate
      AND json_extract(data, '$.paymentMessageId') IS NOT NULL
    LIMIT 1
  `).get({ chatId, gameDate });
}

export function getPaymentDestination(chatId: number, gameDate?: string): PaymentDestination | undefined {
  const saved = gameDate && db().prepare("SELECT destination AS value FROM game_payment_destinations WHERE chat_id = ? AND (game_id = ? OR (game_id IS NULL AND game_date = ?))")
    .get(chatId, gameAt(chatId, gameDate)?.id ?? null, gameDate) as { value: string } | undefined;
  const row = saved || db().prepare("SELECT value FROM meta WHERE key = ?").get(destinationKey(chatId)) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as PaymentDestination : undefined;
}

export function setPaymentDestination(chatId: number, value: PaymentDestination): void {
  db().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(destinationKey(chatId), JSON.stringify(value));
}

export function hasTransferDetails(chatId: number): boolean {
  if (getPaymentDestination(chatId) || process.env.PAYMENT_DETAILS) return true;
  return hasOwnPayment(chatId) && getPayment(chatId).details !== config.paymentDetails;
}

export function rememberPaymentDestination(chatId: number, gameDate: string): void {
  db().transaction(() => {
    const gameId = ensureGameId(chatId, gameDate);
    const cash = isCashPayment(chatId, gameDate);
    db().prepare("INSERT OR IGNORE INTO game_payment_methods (chat_id, game_date, game_id, method) VALUES (?, ?, ?, ?)")
      .run(chatId, gameDate, gameId, cash ? "cash" : "transfer");
    const destination = cash ? undefined : getPaymentDestination(chatId);
    if (destination) {
      db().prepare("INSERT OR IGNORE INTO game_payment_destinations (chat_id, game_date, game_id, destination) VALUES (?, ?, ?, ?)")
        .run(chatId, gameDate, gameId, JSON.stringify(destination));
    }
  })();
}

export function destinationText(destination: PaymentDestination, masked = false): string {
  const digits = destination.number;
  const number = masked ? `•••• ${digits.slice(-4)}`
    : destination.kind === "phone" ? `+7 ${digits.slice(1, 4)} ${digits.slice(4, 7)}-${digits.slice(7, 9)}-${digits.slice(9)}`
    : digits.match(/.{1,4}/g)!.join(" ");
  const method = destination.kind === "phone" ? "📱 По телефону" : "💳 На карту";
  return `${method} ${number}${destination.label ? ` · ${destination.label}` : ""}`;
}

export function paymentDetails(chatId: number, gameDate?: string): string {
  if (isCashPayment(chatId, gameDate)) return CASH_PAYMENT_TEXT;
  const destination = getPaymentDestination(chatId, gameDate);
  return destination ? destinationText(destination) : getPayment(chatId).details;
}

export function receiptDestination(chatId: number, gameDate?: string): ReceiptDestination | undefined {
  const options = getChatOptions(chatId);
  if (options.receiptVerification === false || isCashPayment(chatId, gameDate)) return;
  return getPaymentDestination(chatId, gameDate) ?? options.receipts;
}
