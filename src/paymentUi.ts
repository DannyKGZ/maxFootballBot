import { gameById } from "./gameIdentity";
import { chatTitle, dmTarget } from "./dmTarget";
import { NOT_ADMIN } from "./format";
import { callbackButton } from "./keyboard";
import * as api from "./maxApi";
import { hasTransferDetails, isCashPayment, parsePaymentDestination, paymentDetails } from "./paymentDetails";
import { canCollectPayment } from "./paymentLedger";
import { PAYMENT_DESTINATION_INPUT, PAYMENT_DESTINATION_RE, savePaymentDestination } from "./paymentLogic";
import { isChatAdmin } from "./sessionLogic";
import { getChatOptions } from "./settingsStore";
import { clearPendingAction, getPendingAction, setPendingAction } from "./store";
import type { ButtonAction } from "./types";

type PaymentAction = Extract<ButtonAction, { a: "payment_details" | "payment_replace" | "payment_replace_cancel" }>;

export function isPaymentAction(action: ButtonAction): action is PaymentAction {
  return action.a === "payment_details" || action.a === "payment_replace" || action.a === "payment_replace_cancel";
}

export async function handlePaymentAction(chatId: number, userId: number, dm: boolean, action: PaymentAction): Promise<string> {
  if (!dm) {
    if (action.a !== "payment_details" || !action.date || !Number.isFinite(Date.parse(action.date))) return "Откройте личное меню бота";
    const date = action.gameId === undefined ? action.date : gameById(chatId, action.gameId)?.scheduled_at;
    if (!date || !canCollectPayment(chatId, date, action.gameId)) return "Оплата за эту игру недоступна";
    return paymentDetails(chatId, date);
  }

  if (action.a === "payment_replace_cancel") {
    const pending = getPendingAction(chatId, userId);
    if (pending?.type !== "replace_payment_destination" || pending.createdAt !== action.prompt) return "Замена уже закрыта";
    clearPendingAction(chatId, userId);
    return "Замена отменена";
  }

  const group = await dmTarget(userId);
  if (!group) return "Выберите футбольный чат";
  if (action.a === "payment_details") {
    const admin = await isChatAdmin(group, userId);
    const configured = isCashPayment(group) || hasTransferDetails(group);
    const text = configured && (admin || getChatOptions(group).payment)
      ? paymentDetails(group)
      : "Реквизиты для оплаты пока недоступны.";
    await api.sendMessageToChat(chatId, {
      text: `💳 Реквизиты — ${await chatTitle(group)}\n\n${text}`,
      attachments: admin ? [{
        type: "inline_keyboard",
        payload: { buttons: [[callbackButton("✏️ Заменить реквизиты", { a: "payment_replace", group })]] },
      }] : [],
    });
    return "Реквизиты ниже";
  }

  if (action.group !== group) return "Чат сменился. Откройте его реквизиты заново";
  if (!(await isChatAdmin(group, userId))) return NOT_ADMIN;
  const createdAt = Date.now();
  await api.sendMessageToChat(chatId, {
    text: `✏️ Новые реквизиты — ${await chatTitle(group)}\n\n${PAYMENT_DESTINATION_INPUT}`,
    attachments: [{
      type: "inline_keyboard",
      payload: { buttons: [[callbackButton("Отмена", { a: "payment_replace_cancel", prompt: createdAt })]] },
    }],
  });
  setPendingAction({ type: "replace_payment_destination", chatId, userId, createdAt, targetChatId: group });
  return "Напишите новые реквизиты";
}

export async function handleAwaitedPayment(chatId: number, userId: number, text: string): Promise<boolean> {
  const pending = getPendingAction(chatId, userId);
  if (pending?.type !== "replace_payment_destination" || !pending.targetChatId) return false;
  if (text.startsWith("/")) {
    if (PAYMENT_DESTINATION_RE.test(text)) clearPendingAction(chatId, userId);
    return false;
  }
  const group = pending.targetChatId;
  let answer = PAYMENT_DESTINATION_INPUT;
  if (await dmTarget(userId) !== group) {
    clearPendingAction(chatId, userId);
    answer = "Чат сменился. Откройте его реквизиты заново.";
  } else if (!(await isChatAdmin(group, userId))) {
    clearPendingAction(chatId, userId);
    answer = NOT_ADMIN;
  } else {
    const destination = parsePaymentDestination(text);
    if (destination) {
      answer = savePaymentDestination(group, destination);
      clearPendingAction(chatId, userId);
    }
  }
  await api.sendMessageToChat(chatId, { text: answer });
  return true;
}
