import { db } from "./db";
import { getChatOptions, getPayment } from "./settingsStore";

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

export function getPaymentDestination(chatId: number, gameDate?: string): PaymentDestination | undefined {
  const saved = gameDate && db().prepare("SELECT destination AS value FROM game_payment_destinations WHERE chat_id = ? AND game_date = ?")
    .get(chatId, gameDate) as { value: string } | undefined;
  const row = saved || db().prepare("SELECT value FROM meta WHERE key = ?").get(destinationKey(chatId)) as { value: string } | undefined;
  return row ? JSON.parse(row.value) as PaymentDestination : undefined;
}

export function setPaymentDestination(chatId: number, value: PaymentDestination): void {
  db().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(destinationKey(chatId), JSON.stringify(value));
}

export function rememberPaymentDestination(chatId: number, gameDate: string): void {
  const destination = getPaymentDestination(chatId);
  if (destination) {
    db().prepare("INSERT OR IGNORE INTO game_payment_destinations (chat_id, game_date, destination) VALUES (?, ?, ?)")
      .run(chatId, gameDate, JSON.stringify(destination));
  }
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
  const destination = getPaymentDestination(chatId, gameDate);
  return destination ? destinationText(destination) : getPayment(chatId).details;
}

export function receiptDestination(chatId: number, gameDate?: string): ReceiptDestination | undefined {
  const options = getChatOptions(chatId);
  if (options.receiptVerification === false) return;
  return getPaymentDestination(chatId, gameDate) ?? options.receipts;
}
