import { NOT_ADMIN } from "./format";
import * as api from "./maxApi";
import { InlineKeyboardAttachment } from "./maxApi";
import { callbackButton } from "./keyboard";
import { chatTitle } from "./dmTarget";
import { toggleRole } from "./rolesLogic";
import { isChatAdmin } from "./sessionLogic";
import { ChatOptions, getChatOptions, getMaxPlayers, getPayment, setChatOptions } from "./settingsStore";
import { MIN_GAME_PLAYERS } from "./gameAttendance";
import { ButtonAction } from "./types";
import { destinationText, getPaymentDestination, hasTransferDetails, isCashPayment, paymentDetails, receiptDestination } from "./paymentDetails";

/**
 * ⚙️ Настройки чата (только админ): /настройки или кнопка в личке. Кнопки
 * включают/выключают функции чата и перебирают значения напоминаний и голосования.
 * Всё хранится в базе у каждого чата (settingsStore.ts → ChatOptions).
 */

export const SETTINGS_RE = /^\/(настройки|settings)$/i;
export const RECEIPTS_RE = /^\/(чеки|receipts)(?:\s+([\s\S]+))?$/i;

type Toggle = "legend" | "maniska" | "payment" | "receipts" | "mvpCongrats" | "sticky";
type Cycle = "reminderBefore" | "voteAutoStart" | "voteAutoClose";
type SettingsAction = Extract<ButtonAction, { a: "cfg" }>;

// Значения, которые перебирает кнопка (по кругу).
const CYCLES: Record<Cycle, number[]> = {
  reminderBefore: [0, 1, 2, 3, 4, 5, 6],
  voteAutoStart: [0, 30, 60, 90, 120],
  voteAutoClose: [0, 6, 12, 24, 48],
};

const mark = (on: boolean) => (on ? "✅" : "❌");
const minutes = (m: number) => (m % 60 === 0 ? `${m / 60} ч` : `${m} мин`);

function isOn(chatId: number, o: ChatOptions, key: Toggle): boolean {
  return key === "receipts" ? Boolean(receiptDestination(chatId)) : o[key];
}

function settingsText(chatId: number, title: string): string {
  const o = getChatOptions(chatId);
  const p = getPayment(chatId);
  const receipt = receiptDestination(chatId);
  const verification = receipt ? ("kind" in receipt ? destinationText(receipt, true) : `${receipt.phone}, ${receipt.recipient}`) : "выкл";
  const payment = o.payment
    ? `${p.amount} ₽ с игрока, ${paymentDetails(chatId)}; напоминания: ${o.paymentBefore ? `за ${o.paymentBefore} ч до игры` : "до игры нет"}, ${o.paymentAfter ? `${o.paymentAfter} ч после` : "после нет"}`
    : "выкл";
  return [
    `⚙️ Настройки — ${title}`,
    "",
    `🏆 Легенда (1-й в записи, легенда года): ${o.legend ? "вкл" : "выкл"}`,
    `👕 Манишки (манишкаНосец 2-й в записи): ${o.maniska ? "вкл" : "выкл"}`,
    `💰 Оплата: ${payment}`,
    `📄 Проверка PDF-чеков: ${verification}`,
    `🎉 Поздравления MVP: ${o.mvpCongrats ? "вкл" : "выкл"}`,
    `📌 Дележка и голосование внизу чата: ${o.sticky ? "вкл" : "выкл"}`,
    `⏰ Напоминание о составе: ${o.reminderBefore ? `за ${o.reminderBefore} ч до игры` : "нет"}`,
    `🗳 Голосование MVP: ${!o.mvpVoting ? "выключено" : o.voteAutoStart ? `через ${minutes(o.voteAutoStart)} после начала игры` : "вручную"}`,
    `⏱ Голосование закрывается: ${o.voteAutoClose ? `через ${o.voteAutoClose} ч` : "когда проголосуют все или вручную"}`,
    `👥 Основа: ${getMaxPlayers(chatId)} мест. Минимум для игры: ${MIN_GAME_PLAYERS} игроков.`,
    "",
    "Кнопки ниже включают и выключают. Команды: /реквизиты, /оплата 350, /напоминания 0 2, /лимит 15, /игры, /расписание.",
  ].join("\n");
}

function settingsKeyboard(chatId: number, replyChatId: number): InlineKeyboardAttachment {
  const btn = (text: string, action: SettingsAction) =>
    callbackButton(text, chatId === replyChatId ? action : { ...action, panelChat: chatId });
  const o = getChatOptions(chatId);
  const t = (key: Toggle, label: string) => btn(`${mark(isOn(chatId, o, key))} ${label}`, { a: "cfg", k: key });
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [t("legend", "🏆 Легенда"), t("maniska", "👕 Манишки")],
        [t("payment", "💰 Оплата"), t("receipts", "📄 Чеки")],
        [t("mvpCongrats", "🎉 Поздравления"), t("sticky", "📌 Внизу")],
        [
          btn(`⏰ ${o.reminderBefore ? `${o.reminderBefore} ч` : "нет"}`, { a: "cfg", k: "reminderBefore" }),
          btn(`🗳 ${o.voteAutoStart ? minutes(o.voteAutoStart) : "вручную"}`, { a: "cfg", k: "voteAutoStart" }),
          btn(`⏱ ${o.voteAutoClose ? `${o.voteAutoClose} ч` : "вручную"}`, { a: "cfg", k: "voteAutoClose" }),
        ],
      ],
    },
  };
}

/** /настройки — экран настроек с кнопками туда, откуда спросили. */
export async function settingsCommand(groupChatId: number, replyChatId: number, userId: number): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  await api.sendMessageToChat(replyChatId, { text: settingsText(groupChatId, await chatTitle(groupChatId)), attachments: [settingsKeyboard(groupChatId, replyChatId)] });
  return "";
}

export function isSettingsAction(action: ButtonAction): action is SettingsAction {
  return action.a === "cfg";
}

/** Нажатие кнопки настроек: меняем и перерисовываем экран. Возвращает текст уведомления. */
export async function handleSettingsAction(groupChatId: number, replyChatId: number, userId: number, action: SettingsAction, messageId?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const o = getChatOptions(groupChatId);
  const key = action.k;
  let toast: string;
  if (key === "legend" || key === "maniska") {
    toast = await toggleRole(groupChatId, key, !o[key]);
  } else if (key === "payment") {
    if (!o.payment && !isCashPayment(groupChatId) && !hasTransferDetails(groupChatId)) return "Сначала задайте номер командой /реквизиты.";
    setChatOptions(groupChatId, { payment: !o.payment });
    toast = o.payment ? "💰 Оплата выключена" : "💰 Оплата включена";
  } else if (key === "receipts") {
    if (isCashPayment(groupChatId)) return "Полученные наличные отмечает администратор.";
    const enabled = Boolean(receiptDestination(groupChatId));
    if (getPaymentDestination(groupChatId)) {
      setChatOptions(groupChatId, { receiptVerification: !enabled });
      toast = enabled ? "📄 Проверка чеков выключена" : "📄 Проверка чеков включена";
    } else {
      if (!enabled) return "Укажите номер командой /реквизиты.";
      setChatOptions(groupChatId, { receipts: undefined });
      toast = "📄 Проверка чеков выключена";
    }
  } else if (key === "mvpCongrats" || key === "sticky") {
    setChatOptions(groupChatId, { [key]: !o[key] });
    toast = o[key] ? "Выключено" : "Включено";
  } else if (Object.prototype.hasOwnProperty.call(CYCLES, key)) {
    const values = CYCLES[key as Cycle];
    const next = values[(values.indexOf(o[key as Cycle]) + 1) % values.length];
    setChatOptions(groupChatId, { [key]: next });
    toast = "Сохранено";
  } else {
    return "Неизвестная настройка";
  }
  if (messageId) {
    await api.editMessage(replyChatId, messageId, {
      text: settingsText(groupChatId, await chatTitle(groupChatId)),
      attachments: [settingsKeyboard(groupChatId, replyChatId)],
    }).catch((err) => console.warn("[settings] настройка сохранена, экран не обновился:", err));
  }
  return toast;
}

/**
 * /чеки (только админ) — проверка PDF-чеков об оплате: куда должны переводить.
 *   /чеки +7 (900) 111-22-33 Мария П. — включить; /чеки выкл — выключить.
 */
export async function receiptsCommand(groupChatId: number, userId: number, arg?: string): Promise<string> {
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const text = arg?.trim() ?? "";
  const destination = getPaymentDestination(groupChatId);
  if (destination) {
    if (/^(выкл|выключить|off)$/i.test(text)) {
      setChatOptions(groupChatId, { receiptVerification: false });
      return "📄 Проверка чеков выключена.";
    }
    if (/^(вкл|включить|on)$/i.test(text)) {
      setChatOptions(groupChatId, { receiptVerification: true });
      return "📄 Проверка чеков включена.";
    }
    if (text) return "Номер для оплаты и проверки чеков меняется командой /реквизиты.";
    return receiptDestination(groupChatId) ? `📄 Чеки проверяются — ${destinationText(destination, true)}.` : "📄 Проверка чеков выключена. Включить — /чеки вкл.";
  }
  const help = "Включить: /чеки +7 (900) 111-22-33 Мария П. — телефон и получатель, как в чеке. Выключить: /чеки выкл";
  const current = getChatOptions(groupChatId).receipts;
  if (!text) return `${current ? `📄 Чеки проверяются: ${current.phone}, ${current.recipient}.` : "📄 Проверка чеков выключена."}\n${help}`;
  if (/^(выкл|выключить|off)$/i.test(text)) {
    setChatOptions(groupChatId, { receipts: undefined });
    return "📄 Проверка чеков выключена.";
  }
  const m = text.match(/^(\+?[\d\s()-]{10,20}?)\s+(\p{L}[\s\S]{0,60})$/u);
  if (!m || m[1].replace(/\D/g, "").length < 10) return `Не понял. ${help}`;
  setChatOptions(groupChatId, { receipts: { phone: m[1].trim(), recipient: m[2].trim() } });
  return `✅ Чеки проверяются: перевод на ${m[1].trim()}, получатель ${m[2].trim()}. Сумма — записанные × ${getPayment(groupChatId).amount} ₽.`;
}
