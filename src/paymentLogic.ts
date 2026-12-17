import * as api from "./maxApi";
import { NOT_ADMIN } from "./format";
import { canCollectPayment, debtorLine, debtors, getRow, parseMonth, paymentMonthLabel, paymentLedgerEnabled, ensureLedger, buildLedgerText, refreshLedgerMessage, setLedgerMessage, shortDate, updateRow, recentPaymentEvents, undoPaymentMark, PaymentRow } from "./paymentLedger";
import { isGameCancelled } from "./gameCancellations";
import { hasEnoughPlayers, MIN_GAME_PLAYERS, PLAYERS_PER_TEAM } from "./gameAttendance";
import { applyMaxPlayers, isChatAdmin } from "./sessionLogic";
import { getChatOptions, getMaxPlayers, getPayment, hasOwnPayment, setChatOptions, setMaxPlayers, setPayment } from "./settingsStore";
import { getSession } from "./store";
import { db } from "./db";
import { CASH_PAYMENT_TEXT, destinationText, getPaymentDestination, hasTransferDetails, isCashPayment, parsePaymentDestination, rememberPaymentDestination, setPaymentDestination } from "./paymentDetails";
import type { PaymentDestination } from "./paymentDetails";
import { paymentDetailsKeyboard } from "./keyboard";

/**
 * /оплата (только админ) — сумма с игрока и реквизиты этого чата для напоминаний об оплате:
 *   /оплата 350 Т-банк 89990000000 Екатерина
 * Хранится в базе, а не в репозитории (номер телефона). /оплата выкл / вкл — оплата в чате;
 * /оплата сброс — сумма и реквизиты по умолчанию из .env.
 */
export const PAYMENT_RE = /^\/(оплата|payment)(?:\s+([\s\S]+))?$/i;

export const PAYMENT_DESTINATION_RE = /^\/реквизиты(?:\s+([\s\S]+))?$/i;

const HELP = "Сумма с игрока — /оплата 350. Номер для перевода — /реквизиты.\n/оплата наличными или /оплата переводом — способ оплаты. /оплата выкл или /оплата вкл — переключить напоминания. /оплата сброс — вернуть сумму по умолчанию.";
export const PAYMENT_DESTINATION_INPUT = "Укажите телефон или номер карты. После | можно добавить банк и имя.";
const DESTINATION_HELP = `${PAYMENT_DESTINATION_INPUT}\nНапример /реквизиты +7 900 000-00-00 | Банк, Имя`;

export async function paymentDestinationCommand(chatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(chatId, userId))) return NOT_ADMIN;
  const text = arg?.trim();
  if (!text) {
    const current = getPaymentDestination(chatId);
    return current ? `Текущие реквизиты — ${destinationText(current, true)}.\n\n${DESTINATION_HELP}` : DESTINATION_HELP;
  }
  const destination = parsePaymentDestination(text);
  if (!destination) return DESTINATION_HELP;
  return savePaymentDestination(chatId, destination);
}

export function savePaymentDestination(chatId: number, destination: PaymentDestination): string {
  db().transaction(() => {
    setPaymentDestination(chatId, destination);
    setChatOptions(chatId, { receiptVerification: true });
  })();
  if (isCashPayment(chatId)) {
    return `✅ Реквизиты для перевода сохранены — ${destinationText(destination, true)}. Переключить способ оплаты — /оплата переводом.`;
  }
  return `✅ Реквизиты сохранены — ${destinationText(destination, true)}. Бот покажет их при оплате и использует для проверки PDF-чеков.`;
}

/** Текст ответа админу. `groupChatId` — чат, чью оплату настраиваем. */
export async function paymentCommand(groupChatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const text = arg?.trim();
  const destination = getPaymentDestination(groupChatId);
  const cash = isCashPayment(groupChatId);
  const transferReady = hasTransferDetails(groupChatId);
  const detailsLabel = () => cash ? CASH_PAYMENT_TEXT : destination ? destinationText(destination, true) : getPayment(groupChatId).details;
  if (!text) {
    if (!getChatOptions(groupChatId).payment) return `💰 Оплата в этом чате выключена.\n\n${HELP}`;
    if (cash) return `${CASH_PAYMENT_TEXT} — ${getPayment(groupChatId).amount} ₽ с игрока.\n\n${HELP}`;
    const defaultLabel = !destination && !hasOwnPayment(groupChatId) ? " (по умолчанию из .env)" : "";
    return `Сейчас: ${getPayment(groupChatId).amount} ₽ с игрока на ${detailsLabel()}${defaultLabel}.\n\n${HELP}`;
  }
  if (/^(выкл|выключить|off)$/i.test(text)) {
    setChatOptions(groupChatId, { payment: false });
    return "💰 Оплата выключена: напоминаний и блока оплаты в составах нет. Включить: /оплата вкл";
  }
  if (/^наличными$/i.test(text)) {
    setChatOptions(groupChatId, { payment: true, cashPayment: true });
    return `✅ Наличными — ${getPayment(groupChatId).amount} ₽ с игрока. Для оплат, которые ещё не открыты.`;
  }
  if (/^переводом$/i.test(text)) {
    if (!transferReady) return "Сначала укажите номер для перевода командой /реквизиты.";
    setChatOptions(groupChatId, { payment: true, cashPayment: undefined });
    return "✅ Оплата переводом включена для оплат, которые ещё не открыты.";
  }
  if (/^(вкл|включить|on)$/i.test(text)) {
    if (!cash && !transferReady) return `Сначала задайте сумму и реквизиты.\n\n${HELP}`;
    setChatOptions(groupChatId, { payment: true });
    if (cash) return `✅ Оплата наличными включена — ${getPayment(groupChatId).amount} ₽ с игрока.`;
    return `💰 Оплата включена: ${getPayment(groupChatId).amount} ₽ с игрока на ${detailsLabel()}.`;
  }
  if (/^(сброс|reset)$/i.test(text)) {
    setPayment(groupChatId, null);
    if (cash) return `♻️ Сумма по умолчанию — ${getPayment(groupChatId).amount} ₽ с игрока наличными.`;
    return `♻️ Оплата снова по умолчанию: ${getPayment(groupChatId).amount} ₽ с игрока на ${detailsLabel()}.`;
  }
  const m = text.match(/^(\d{1,6})(?:\s*(?:₽|руб\.?|р\.?))?(?:\s+([\s\S]+))?$/i);
  if (!m) return `Не понял сумму.\n\n${HELP}`;
  if ((destination || cash) && m[2]) return `Для смены номера используйте /реквизиты. Сумма задаётся командой /оплата ${m[1]}.`;
  if (!cash && !m[2] && !transferReady) return `Сначала укажите номер командой /реквизиты.\n\n${HELP}`;
  const details = m[2]?.trim() ?? getPayment(groupChatId).details;
  if (details.length > 300) return "Слишком длинные реквизиты — не больше 300 символов.";
  setPayment(groupChatId, { amount: Number(m[1]), details });
  setChatOptions(groupChatId, { payment: true });
  if (cash) return `✅ ${m[1]} ₽ с игрока наличными.`;
  return `✅ Оплата этого чата: ${m[1]} ₽ с игрока на ${destination ? detailsLabel() : details}.`;
}

/**
 * /лимит (только админ) — сколько человек в основе у этого чата, дальше резерв:
 *   /лимит 15
 * Текущий список сразу пересчитывается. /лимит сброс — снова MAX_PLAYERS из .env.
 */
export const LIMIT_RE = /^\/(лимит|limit)(?:\s+([\s\S]+))?$/i;

export async function limitCommand(groupChatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const text = arg?.trim();
  if (!text) return `Сейчас в основе ${getMaxPlayers(groupChatId)} человек, дальше резерв.\nИзменить: /лимит 15; /лимит сброс — из .env.`;
  if (/^(сброс|reset)$/i.test(text)) setMaxPlayers(groupChatId, null);
  else {
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > 100) return "Укажите число от 1 до 100, например: /лимит 15";
    setMaxPlayers(groupChatId, n);
  }
  await applyMaxPlayers(groupChatId);
  return `✅ Основа: ${getMaxPlayers(groupChatId)}, дальше резерв. Список пересчитан.`;
}

export const MIN_PLAYERS_RE = /^\/минимум(?:\s+([\s\S]+))?$/i;

export function minPlayersText(chatId: number): string {
  return `👥 Для игры нужно ${MIN_GAME_PLAYERS} игроков в основе — две команды по ${PLAYERS_PER_TEAM}. Мест в основе этого чата: ${getMaxPlayers(chatId)}.`;
}

/**
 * /напоминания (только админ) — когда этот чат напоминает об оплате:
 *   /напоминания 0 2 — до игры ни разу, после игры через 1 и 2 часа.
 * /напоминания сброс — как в .env (PAYMENT_HOURS_BEFORE / PAYMENT_HOURS_AFTER).
 */
export const REMINDERS_RE = /^\/(напоминания|reminders)(?:\s+([\s\S]+))?$/i;

function remindersText(chatId: number): string {
  const o = getChatOptions(chatId);
  const before = o.paymentBefore > 0 ? `каждый час за ${o.paymentBefore} ч до игры` : "до игры — нет";
  const n = o.paymentAfter;
  const after = n > 0 ? `после игры — ${n} ${n % 10 >= 2 && n % 10 <= 4 && (n < 12 || n > 14) ? "раза" : "раз"} (каждый час)` : "после игры — нет";
  return `Напоминания об оплате: ${before}; ${after}.`;
}

export async function remindersCommand(groupChatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const text = arg?.trim();
  const help = "Изменить: /напоминания <часов до игры> <часов после игры>, например /напоминания 0 2. /напоминания сброс — как в .env.";
  if (!text) return `${remindersText(groupChatId)}\n${help}`;
  if (/^(сброс|reset)$/i.test(text)) {
    setChatOptions(groupChatId, { paymentBefore: undefined, paymentAfter: undefined });
    return `♻️ ${remindersText(groupChatId)}`;
  }
  const m = text.match(/^(\d{1,2})\s+(\d{1,2})$/);
  if (!m || Number(m[1]) > 12 || Number(m[2]) > 12) return `Не понял. ${help}`;
  setChatOptions(groupChatId, { paymentBefore: Number(m[1]), paymentAfter: Number(m[2]) });
  return `✅ ${remindersText(groupChatId)}`;
}

// ---- Учёт оплаты: /должники и /оплатил (только админ, чаты с проверкой чеков) ----

export const DEBTORS_RE = /^\/(должники|debtors)(?:\s+([\s\S]+))?$/i;
export const PAID_RE = /^\/(оплатил|paid)(?:\s+([\s\S]+))?$/i;

export const PAYMENT_HISTORY_RE = /^\/(историяоплат|paymenthistory)$/i;
export const PAYMENT_UNDO_RE = /^\/(отменаоплаты|paymentundo)(?:\s+([\s\S]+))?$/i;

type DisplayedPayment = Pick<PaymentRow, "id" | "payer_id" | "game_date" | "status" | "due" | "paid" | "updated_at">;
const SHOWN_TTL_MS = 10 * 60_000;
// Один показанный список на администратора и чат; номера из лички не применяются в группе.
const lastShown = new Map<string, { rows: DisplayedPayment[]; at: number; replyChatId: number }>();
const shownKey = (chatId: number, userId: number) => chatId + ":" + userId;
const freshListRequired = "Сначала запросите свежий список /должники здесь, затем укажите номер из него.";

function debtorsForDisplay(chatId: number, period: NonNullable<ReturnType<typeof parseMonth>>, includeHistory: boolean) {
  const rows = debtors(chatId, period);
  if (!includeHistory) return rows;
  const now = new Date();
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return rows.filter((row) => new Date(row.game_date) < nextMonth);
}

export async function debtorsCommand(groupChatId: number, userId: number, arg?: string, replyChatId = groupChatId): Promise<string> {
  const key = shownKey(groupChatId, userId);
  lastShown.delete(key);
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  if (!paymentLedgerEnabled(groupChatId)) return "В этом чате учёт оплаты (проверка чеков) не включён.";
  const includeHistory = !arg?.trim();
  const period = includeHistory ? "all" : parseMonth(arg);
  if (period === null) return "Не понял месяц. Примеры: /должники, /должники 9, /должники сентябрь, /должники все.";
  const rows = debtorsForDisplay(groupChatId, period, includeHistory);
  const now = Date.now();
  for (const [k, snapshot] of lastShown) if (now - snapshot.at >= SHOWN_TTL_MS) lastShown.delete(k);
  lastShown.set(key, { rows: rows.map(({ id, payer_id, game_date, status, due, paid, updated_at }) =>
    ({ id, payer_id, game_date, status, due, paid, updated_at })), at: now, replyChatId });
  const title = period === "all" ? (includeHistory ? "по месяцам" : "все месяцы") : period.label;
  if (!rows.length) return "💰 Должников нет (" + title + ") 👍";
  const sum = rows.reduce((n, r) => n + r.due - r.paid, 0);
  const lines: string[] = [];
  let previousMonth = "";
  rows.forEach((row, i) => {
    const month = paymentMonthLabel(new Date(row.game_date));
    if (period === "all" && month !== previousMonth) {
      lines.push("", month[0].toUpperCase() + month.slice(1));
      previousMonth = month;
    }
    lines.push(debtorLine(row, i));
  });
  return [
    "💰 Должники — " + title + ": " + rows.length + ", на " + sum + " ₽",
    ...lines,
    "",
    "Отметить оплату: /оплатил <номер>, например /оплатил 1",
  ].join("\n");
}

export async function paidCommand(groupChatId: number, userId: number, arg?: string, replyChatId = groupChatId): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  if (!paymentLedgerEnabled(groupChatId)) return "В этом чате учёт оплаты (проверка чеков) не включён.";
  const values = (arg ?? "").split(/[\s,]+/).filter(Boolean);
  if (!values.length || values.some((s) => !/^\d+$/.test(s) || !Number.isSafeInteger(Number(s)) || Number(s) < 1)) {
    return "Укажите номер из /должники, например: /оплатил 5 (можно несколько: /оплатил 2 5)";
  }
  const key = shownKey(groupChatId, userId);
  const shown = lastShown.get(key);
  if (!shown || shown.replyChatId !== replyChatId || Date.now() - shown.at >= SHOWN_TTL_MS) return freshListRequired;
  const nums = [...new Set(values.map(Number))];
  const result = db().transaction(() => {
    const rows: PaymentRow[] = [];
    for (const n of nums) {
      const expected = shown.rows[n - 1];
      const row = expected && getRow(expected.id);
      if (!row || row.chat_id !== groupChatId) return { error: "Нет номера " + n + " в списке. Обновите /должники." } as const;
      if (isGameCancelled(groupChatId, row.game_date)) return { error: "Игра для оплаты №" + n + " отменена. Обновите /должники." } as const;
      if (!canCollectPayment(groupChatId, row.game_date, row.game_id)) return { error: "Для игры по оплате №" + n + " пока не набрался состав. Обновите /должники." } as const;
      if (row.status !== expected.status || row.updated_at !== expected.updated_at || row.due !== expected.due ||
          row.paid !== expected.paid || row.payer_id !== expected.payer_id || row.game_date !== expected.game_date ||
          (row.status !== "unpaid" && row.status !== "review")) return { error: "Запись №" + n + " изменилась. Обновите /должники." } as const;
      rows.push(row);
    }
    const done = rows.map((row) => {
      const id = updateRow(groupChatId, row.id, { status: "manual", paid: row.due, note: "отметил админ" },
        { actorId: userId, kind: "manual" });
      return row.payer_name + " (" + row.payer_profile + ") — " + row.due + " ₽ за " + shortDate(row.game_date) + " · #" + id;
    });
    return { done, games: [...new Set(rows.map((row) => row.game_date))] } as const;
  }).immediate();
  if ("error" in result && result.error) return result.error;
  if (!("done" in result) || !result.done || !result.games) return freshListRequired;
  lastShown.delete(key);
  for (const game of result.games) await refreshLedgerMessage(groupChatId, game);
  return "✅ Отмечено как оплачено:\n" + result.done.join("\n") +
    "\nПеред следующей отметкой обновите /должники. Отмена в личке: /отменаоплаты <номер отметки после #>.";
}

export async function paymentHistoryCommand(groupChatId: number, userId: number): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const rows = recentPaymentEvents(groupChatId);
  if (!rows.length) return "В новом журнале оплат для этого чата пока нет событий.";
  const labels = { manual: "отметка админа", receipt: "чек", undo: "отмена отметки" };
  const statuses = { unpaid: "не оплачено", paid: "оплачено", review: "на проверке", manual: "оплачено вручную" };
  return ["💳 Последние изменения оплаты:", ...rows.map((event) =>
    "#" + event.id + " · " + event.payer_name + " · игра " + shortDate(event.game_date) + " · " +
    labels[event.kind] + " · " + statuses[event.after_status] + " · " + event.after_paid + " ₽" +
    " · " + new Date(event.at).toLocaleString("ru-RU") + (event.kind === "receipt" ? "" : " · админ " + event.actor_id))].join("\n");
}

export async function paymentUndoCommand(groupChatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const match = /^#?(\d+)$/.exec(arg?.trim() ?? "");
  const id = Number(match?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) return "Укажите номер отметки из /историяоплат, например /отменаоплаты 12.";
  const row = undoPaymentMark(groupChatId, userId, id);
  if (!row) return "Не могу отменить эту отметку: её нет в выбранном чате, она уже отменена или запись изменилась. Проверьте /историяоплат.";
  lastShown.delete(shownKey(groupChatId, userId));
  await refreshLedgerMessage(groupChatId, row.game_date);
  return "✅ Отметка #" + id + " отменена: " + row.payer_name + " · игра " + shortDate(row.game_date) + ".";
}

/**
 * Кнопка «💰 Должники и чеки» и /должники в личке админа: список, а под ним —
 * файлы чеков на ручной проверке (с номером из списка — для /оплатил).
 */
export async function sendDebtorsWithReceipts(groupChatId: number, dmChatId: number, userId: number, arg?: string): Promise<void> {
  await api.sendMessageToChat(dmChatId, { text: await debtorsCommand(groupChatId, userId, arg, dmChatId) });
  const shown = lastShown.get(shownKey(groupChatId, userId));
  if (!shown || !(await isChatAdmin(groupChatId, userId))) return;
  for (const [i, displayed] of shown.rows.entries()) {
    const row = getRow(displayed.id);
    if (row?.chat_id !== groupChatId || !row.file_token || row.status !== "review") continue;
    await api.sendMessageToChat(dmChatId, { text: `🧾 ${i + 1}. ${row.payer_name} — чек (${row.note ?? "на проверке"}):` });
    await api
      .sendMessageToChat(dmChatId, { attachments: [{ type: row.file_type ?? "file", payload: { token: row.file_token } } as never] })
  }
}

// Команда /оплата_список - ручной вызов списка должников
export const PAYMENT_LIST_RE = /^\/(оплата_список|payment_list)$/i;

export async function paymentListCommand(groupChatId: number, userId: number): Promise<void> {
  const s = getSession(groupChatId);
  if (!s) {
    await api.sendMessageToChat(groupChatId, { text: "Сейчас записи нет — никого нет в списке." });
    return;
  }
  
  if (!paymentLedgerEnabled(groupChatId, s.date)) {
    await api.sendMessageToChat(groupChatId, { text: "В этом чате учёт оплаты (проверка чеков) не включён." });
    return;
  }
  if (!hasEnoughPlayers(s)) {
    await api.sendMessageToChat(groupChatId, { text: `Оплата откроется, когда в основе будет минимум ${MIN_GAME_PLAYERS} игроков.` });
    return;
  }
  
  if (!s.draft || s.draft.stage !== "done") {
    await api.sendMessageToChat(groupChatId, { text: "Дележка ещё не завершена — список будет после /teams." });
    return;
  }
  
  // Инициализируем ledger если ещё не инициализирован
  ensureLedger(s);
  rememberPaymentDestination(groupChatId, s.date);
  
  // Отправляем сообщение со списком должников
  const text = buildLedgerText(groupChatId, s.date);
  const sent = await api.sendMessageToChat(groupChatId, {
    text, 
    format: "html",
    attachments: [paymentDetailsKeyboard(groupChatId, s.date)],
    notify: false 
  });
  if (isGameCancelled(groupChatId, s.date)) {
    await api.editMessage(groupChatId, sent.message.body.mid, { text: "🚫 Игра отменена.", attachments: [] })
      .catch((err) => console.warn("[payments] не удалось закрыть список отменённой игры:", err));
  } else {
    setLedgerMessage(groupChatId, s.date, sent.message.body.mid);
  }
}
