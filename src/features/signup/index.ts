import { getSession } from "../../store";
import { isSignupOpen } from "../../gameDays";
import { dmRemoveKeyboard, removeChoiceKeyboard } from "../../keyboard";
import * as api from "../../maxApi";
import { applySignup, SignupCommand, SignupOutcome } from "../../sessionLogic";
import type { ButtonAction, MaxUser } from "../../types";

type GroupAction = Extract<ButtonAction, { a: "join" | "leave" | "rm_pick" }>;
type PrivateAction = Extract<ButtonAction, { a: "join" | "leave" | "dm_rm" | "dm_rm_cancel" }>;

export function playerSignupMode(chatId: number, userId: number): "join" | "leave" | "choose" {
  const session = getSession(chatId);
  const own = session && isSignupOpen(session) ? session.players.filter(p => p.userId === userId).length : 0;
  return own > 1 ? "choose" : own === 1 ? "leave" : "join";
}

function selfCommand(action: { a: "join" | "leave" }): SignupCommand {
  return action.a === "join" ? { kind: "join", names: [] } : { kind: "leave", chooseMultiple: true };
}

async function replyInGroup(chatId: number, actor: MaxUser, outcome: SignupOutcome): Promise<void> {
  if (outcome.kind === "closed" || outcome.kind === "invalid") {
    await api.sendMessageToChat(chatId, { text: outcome.text });
  } else if (outcome.kind === "choose") {
    const session = getSession(chatId);
    if (!session) return;
    await api.sendMessageToChat(chatId, {
      text: "Кого убрать из записи?",
      attachments: [removeChoiceKeyboard(actor.user_id, outcome.names, chatId, session.createdAt)],
    });
  }
}

export async function handleGroupText(chatId: number, actor: MaxUser, text: string, eventId?: string): Promise<boolean> {
  const command: SignupCommand | null = text.startsWith("+")
    ? { kind: "join", names: text.split("+").map(s => s.trim()).filter(Boolean) }
    : text.startsWith("-") ? { kind: "leave", name: text.slice(1).trim() || undefined } : null;
  if (!command) return false;
  await replyInGroup(chatId, actor, await applySignup(chatId, actor, command, eventId));
  return true;
}

export async function handleGroupButton(chatId: number, actor: MaxUser, action: GroupAction, eventId: string): Promise<string | undefined> {
  if (action.a === "rm_pick" && (action.u !== actor.user_id || action.g !== chatId ||
      action.sessionCreatedAt !== getSession(chatId)?.createdAt)) return "Выбор устарел. Откройте свежий список.";
  const command = action.a === "rm_pick" ? { kind: "leave" as const, name: action.n, confirmed: true } : selfCommand(action);
  const outcome = await applySignup(chatId, actor, command, eventId);
  await replyInGroup(chatId, actor, outcome);
  return outcome.kind === "already" ? "Вы уже записаны" : undefined;
}

export async function handlePrivateButton(
  group: number, reply: number, actor: MaxUser, action: PrivateAction, dialogId?: string, eventId?: string, menuOrigin?: string,
): Promise<string> {
  if (action.a === "dm_rm" || action.a === "dm_rm_cancel") {
    if (action.u !== actor.user_id) return "Это не ваш выбор";
    if (dialogId) await api.deleteMessage(reply, dialogId).catch(() => undefined);
    if (action.a === "dm_rm_cancel") return "Отменено";
    if (action.panelChat !== group || action.sessionCreatedAt !== getSession(group)?.createdAt) {
      return "Выбор устарел. Откройте свежий список.";
    }
    const outcome = await applySignup(group, actor, { kind: "leave", name: action.n, confirmed: true }, eventId);
    return outcome.kind === "removed" || outcome.kind === "replayed"
      ? "Убрано из записи: " + action.n
      : "Не удалось: записи уже нет или игра началась (тогда менять состав может только админ)";
  }
  const outcome = await applySignup(group, actor, selfCommand(action), eventId);
  if (action.a === "join") {
    if (outcome.kind === "no_session") return "Сейчас записи нет — она откроется по расписанию";
    if (outcome.kind === "closed") return "🔒 Запись закрыта — игра уже началась";
    if (outcome.kind === "already") return "Вы уже записаны";
    return "✅ Вы записаны";
  }
  if (outcome.kind === "closed") return "🔒 Запись закрыта — игра началась, состав меняет админ";
  if (outcome.kind === "removed") return "➖ Убрано из записи: " + outcome.name;
  if (outcome.kind === "replayed") return "Запись уже обновлена";
  if (outcome.kind !== "choose") return "Вас нет в записи";
  const session = getSession(group);
  if (!session) return "Запись уже закрыта";
  await api.sendMessageToChat(reply, {
    text: "Кого убрать из записи?",
    attachments: [dmRemoveKeyboard(actor.user_id, outcome.names, group, session.createdAt, menuOrigin)],
  });
  return "Выберите ниже";
}
