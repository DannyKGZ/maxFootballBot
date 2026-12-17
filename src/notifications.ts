import { getChatOptions } from "./settingsStore";
import { isGameCancelled } from "./gameCancellations";
import { hasEnoughPlayers } from "./gameAttendance";
import { buildLedgerText, ensureLedger, paymentLedgerEnabled, setLedgerMessage } from "./paymentLedger";
import { config, isManagedChat } from "./config";
import * as api from "./maxApi";
import { buildPaymentText, buildReminderText } from "./messageFormatter";
import { getAllArchivedSessions, getAllSessions, getSessionForGame, setArchivedSession, setSession } from "./store";
import { FootballSession } from "./types";
import { rememberPaymentDestination } from "./paymentDetails";
import { paymentDetailsKeyboard } from "./keyboard";

/**
 * Уведомления по времени игры:
 *  - «reminder» — за REMINDER_HOURS_BEFORE ч: сколько человек в основе и резерве;
 *  - «pay-3…pay-1», «pay+1…pay+2» — оплата каждый час за PAYMENT_HOURS_BEFORE ч
 *    до игры и PAYMENT_HOURS_AFTER ч после, отдельным сообщением с упоминаниями.
 * Что уже отправлено, хранится в session.notified (в базе) — рестарт не даёт повторов.
 * Если бот был выключен, пропущенные уведомления не рассылаются пачкой:
 * отправляется только последнее, и только если оно опоздало не больше чем на час.
 */

const HOUR = 3_600_000;
const FRESH_MS = HOUR;

interface Slot {
  key: string;
  at: number;
  kind: "reminder" | "payment";
  phase?: "before" | "after";
  hours: number;
}

function slotsFor(session: FootballSession): Slot[] {
  const game = new Date(session.date).getTime();
  const slots: Slot[] = [];
  const opts = getChatOptions(session.chatId); // у каждого чата своё (⚙️ Настройки, /напоминания)
  if (opts.reminderBefore > 0) {
    slots.push({ key: "reminder", at: game - opts.reminderBefore * HOUR, kind: "reminder", hours: opts.reminderBefore });
  }
  if (!opts.payment || !hasEnoughPlayers(session)) return slots;
  for (let h = opts.paymentBefore; h >= 1; h--) {
    slots.push({ key: `pay-${h}`, at: game - h * HOUR, kind: "payment", phase: "before", hours: h });
  }
  for (let h = 1; h <= opts.paymentAfter; h++) {
    slots.push({ key: `pay+${h}`, at: game + h * HOUR, kind: "payment", phase: "after", hours: h });
  }
  return slots;
}

/** Какие слоты наступили (их отмечаем) и какие из них реально отправить. Чистая функция — для тестов. */
export function dueNotifications(session: FootballSession, now: number): { mark: string[]; send: Slot[] } {
  const notified = new Set(session.notified ?? []);
  if (session.reminderSent) notified.add("reminder");
  const game = new Date(session.date).getTime();
  const due = slotsFor(session).filter((s) => now >= s.at && !notified.has(s.key));
  const fresh = due.filter((s) => now - s.at <= FRESH_MS);

  const send: Slot[] = [];
  const reminder = fresh.find((s) => s.kind === "reminder");
  if (reminder && now < game) send.push(reminder);
  const payment = fresh.filter((s) => s.kind === "payment").pop(); // только самое свежее
  if (payment) send.push(payment);
  return { mark: due.map((s) => s.key), send };
}

async function notifySession(session: FootballSession, now: number, save: (s: FootballSession) => void) {
  if (session.players.length === 0 || isGameCancelled(session.chatId, session.date)) return;
  const date = session.date;
  const stillCurrent = () => session.date === date &&
    getSessionForGame(session.chatId, date, session.gameId) === session && !isGameCancelled(session.chatId, date);
  if (!stillCurrent()) return;
  const { mark, send } = dueNotifications(session, now);
  if (mark.length === 0) return;
  // Сначала отмечаем, потом отправляем: при сбое лучше пропустить одно, чем слать дважды.
  session.notified = [...new Set([...(session.notified ?? []), ...mark])];
  save(session);

  for (const slot of send) {
    if (!stillCurrent()) return;
    try {
      if (slot.kind === "reminder") {
        await api.sendMessageToChat(session.chatId, { text: buildReminderText(session) });
        continue;
      }
      if (!hasEnoughPlayers(session)) continue;
      // Для наличных и переводов с чеками ведём список оплаты.
      const ledger = paymentLedgerEnabled(session.chatId, session.date);
      if (ledger && !ensureLedger(session).some((r) => r.status === "unpaid")) continue; // все оплатили или прислали чек
      if (session.paymentMessageId) {
        // Прошлое напоминание об оплате заменяем новым, чтобы не копились.
        await api.deleteMessage(session.chatId, session.paymentMessageId).catch(() => undefined);
      }
      if (!stillCurrent() || !hasEnoughPlayers(session)) continue;
      rememberPaymentDestination(session.chatId, session.date);
      const res = await api.sendMessageToChat(session.chatId, {
        text: ledger ? buildLedgerText(session.chatId, session.date) : buildPaymentText(session, slot.phase!, slot.hours),
        format: "html",
        attachments: [paymentDetailsKeyboard(session.chatId, session.date)],
      });
      if (!stillCurrent() || !hasEnoughPlayers(session)) {
        await api.deleteMessage(session.chatId, res.message.body.mid).catch(() => undefined);
        continue;
      }
      session.paymentMessageId = res.message.body.mid;
      if (ledger) setLedgerMessage(session.chatId, session.date, res.message.body.mid);
      save(session);
    } catch (err) {
      console.error(`[notifications] не удалось отправить «${slot.key}» в чат ${session.chatId}:`, err);
    }
  }
}

/** Вызывается планировщиком периодически (TICK_INTERVAL_MS). */
export async function runNotifications(now = Date.now()): Promise<void> {
  for (const s of getAllSessions().filter((x) => isManagedChat(x.chatId))) await notifySession(s, now, setSession);
  // Игра прошла, а запись уже закрыта (например, открыли новую) — оплату после игры всё равно напоминаем.
  for (const s of getAllArchivedSessions().filter((x) => isManagedChat(x.chatId))) await notifySession(s, now, setArchivedSession);
}
