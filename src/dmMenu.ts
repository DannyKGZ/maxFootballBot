import * as actions from "./actions";
import * as api from "./maxApi";
import { userMenuKeyboard } from "./keyboard";
import { buildMvpRatingText } from "./messageFormatter";
import { setOwnNickname } from "./sessionLogic";
import { handlePrivateButton, playerSignupMode } from "./features/signup";
import { getMvpRating, getNickname, getSeasonStart } from "./settingsStore";
import { buildStatusText } from "./statusInfo";
import { chatChoiceRows, chatSwitchRow, chatTitle, dmTarget, setDmTarget, userChats } from "./dmTarget";
import { sendPanel, playerMenuMessage } from "./adminPanel";
import { ButtonAction, MaxUser } from "./types";

/**
 * Кнопки участника в личном чате с ботом (у админа они над его панелью):
 * записаться/убрать себя, статус, рейтинг MVP, инструкция. Действуют на запись
 * общего чата CHAT_ID; ответы приходят сюда же, в личку.
 */

const DM_USER_ACTIONS = new Set(["join", "leave", "show_status", "show_mvp", "help", "dm_rm", "dm_rm_cancel", "nick", "dm_chat", "dm_chat_set"]);

/** «/имя Руслан Большой» (в чате или в личке) — своё имя в списке. */
export const NICK_RE = /^\/(имя|name)(?:\s+([\s\S]+))?$/i;

// Кто после «✏️ Изменить имя» должен прислать новое имя: `${dmChatId}:${userId}`.
const awaitingNick = new Set<string>();

/** Ответ на /имя или на присланное после кнопки имя. */
async function applyNick(userId: number, name: string): Promise<string> {
  const error = await setOwnNickname(userId, name);
  return error ?? `✅ Готово! Теперь в списке вы — «${name.trim()}». Так бот будет записывать вас и дальше.`;
}

/** /имя Новое имя — из общего чата или лички. */
export async function nickCommand(userId: number, arg?: string): Promise<string> {
  if (!arg?.trim()) {
    const current = getNickname(userId);
    return `${current ? `Сейчас в списке вы — «${current}».` : "Своё имя ещё не задано — в списке ваше имя из профиля MAX."}\nЧтобы изменить: /имя Новое имя (например, /имя Руслан Большой).`;
  }
  return applyNick(userId, arg);
}

/** Текст в личке после «✏️ Изменить имя». true — это было новое имя. */
export async function handleAwaitedNick(dmChatId: number, userId: number, text: string): Promise<boolean> {
  const key = `${dmChatId}:${userId}`;
  if (!awaitingNick.has(key) || text.startsWith("/")) return false;
  awaitingNick.delete(key);
  await api.sendMessageToChat(dmChatId, { text: await applyNick(userId, text), attachments: [userMenuKeyboard(await chatSwitchRow(userId), playerSignupMode(await dmTarget(userId), userId))] });
  return true;
}

export function isDmUserAction(action: ButtonAction): boolean {
  return DM_USER_ACTIONS.has(action.a);
}

/** Возвращает текст всплывающего уведомления. */
export async function handleDmUserAction(
  dmChatId: number,
  user: MaxUser,
  action: ButtonAction,
  dialogMessageId?: string,
  eventId?: string,
  isAdminMenu = false,
): Promise<string> {
  const group = await dmTarget(user.user_id);
  if (!group) return "CHAT_IDS (CHAT_ID) не задан в .env";
  const menu = async () => userMenuKeyboard(await chatSwitchRow(user.user_id), playerSignupMode(group, user.user_id));
  const dropDialog = () => (dialogMessageId ? api.deleteMessage(dmChatId, dialogMessageId).catch(() => undefined) : undefined);

  switch (action.a) {
    case "join":
    case "leave":
    case "dm_rm":
    case "dm_rm_cancel": {
      const origin = action.a === "dm_rm" ? action.origin :
        !isAdminMenu && (action.a === "join" || action.a === "leave") ? dialogMessageId : undefined;
      const result = await handlePrivateButton(group, dmChatId, user, action, dialogMessageId, eventId, origin);
      if (origin && await dmTarget(user.user_id) === group) {
        await api.editMessage(dmChatId, origin, await playerMenuMessage(group, user.user_id)).catch(() => undefined);
      }
      return result;
    }
    case "show_status":
      await api.sendMessageToChat(dmChatId, { text: buildStatusText(group), attachments: [await menu()] });
      return "Статус ниже";
    case "show_mvp":
      await api.sendMessageToChat(dmChatId, {
        text: buildMvpRatingText(getMvpRating(group), getSeasonStart(group)),
        attachments: [await menu()],
      });
      return "Рейтинг ниже";
    case "help":
      return (await actions.sendHelp(group, user.user_id)).toast ?? "Готово";
    case "dm_chat":
      await api.sendMessageToChat(dmChatId, { text: "Каким чатом управлять отсюда?", attachments: [{ type: "inline_keyboard", payload: { buttons: await chatChoiceRows(user.user_id) } }] });
      return "Выберите чат";
    case "dm_chat_set": {
      if (!(await userChats(user.user_id)).includes(action.c)) return "Вы не состоите в этом чате";
      setDmTarget(user.user_id, action.c);
      await dropDialog();
      await sendPanel(dmChatId, user.user_id); // меню уже для выбранного чата
      return `Чат: ${await chatTitle(action.c)}`;
    }
    case "nick": {
      awaitingNick.add(`${dmChatId}:${user.user_id}`);
      const current = getNickname(user.user_id) ?? user.first_name;
      await api.sendMessageToChat(dmChatId, {
        text: `✏️ Сейчас в списке вы — «${current}».\nНапишите сообщением, как вас показывать (например, «Руслан Большой»). Можно менять сколько угодно раз.`,
      });
      return "Напишите новое имя";
    }
    default:
      return "Готово";
  }
}
