import { playerSignupMode } from "./features/signup";
import { isSignupOpen } from "./gameDays";
import { dateFull, timeHM } from "./format";
import { adminMenuKeyboard, adminPageTitle, isAdminPage } from "./adminMenu";
import { paymentLedgerEnabled } from "./paymentLedger";
import { sendDebtorsWithReceipts } from "./paymentLogic";
import { config } from "./config";
import * as api from "./maxApi";
import { adminConfirmKeyboard, userMenuKeyboard } from "./keyboard";
import { buildAdminHelpParts, buildUserWelcome } from "./helpInfo";
import * as actions from "./actions";
import { chatSwitchRow, chatTitle, dmTarget } from "./dmTarget";
import { openEditor } from "./rosterEdit";
import { draftCommand } from "./draftLogic";
import * as scheduleLogic from "./scheduleLogic";
import * as sessionLogic from "./sessionLogic";
import { getSession, getCancelledGameSession, getVoteSession } from "./store";
import { AdminPage, ButtonAction, FootballSession } from "./types";
import * as voteLogic from "./voteLogic";
import { getMvpRating } from "./settingsStore";
import { settingsCommand } from "./chatSettings";

/**
 * Панель администратора в личном чате с ботом. В групповом чате MAX
 * инлайн-кнопки видят все, поэтому админские кнопки показываются только тут:
 * админ пишет боту в личку, получает панель, а действия выполняются в группе
 * (CHAT_ID из .env). Права проверяются у MAX при каждом нажатии.
 */

// Чат, которым управляют из лички, — свой у каждого (см. dmTarget.ts).

async function statusText(group: number, page: AdminPage): Promise<string> {
  const session = getSession(group);
  const vote = getVoteSession(group);
  const signup = session ? (session.closedAt ? "закрыта" : "открыта") + " · игроков: " + session.players.length : "нет активной записи";
  const voting = vote ? `идёт, голосов ${vote.votes.length}` : "нет";
  const heading = "⚙️ Панель администратора — " + await chatTitle(group);
  if (page === "game") {
    if (!session || !isSignupOpen(session)) return heading + "\n\n⚽ Нет активной будущей игры.";
    const date = new Date(session.date);
    return heading + "\n\n⚽ " + dateFull(date) + " в " + timeHM(date) +
      (session.gameDescription ? "\n" + session.gameDescription : "") +
      "\nИзменения действуют только для этой игры.";
  }
  return page === "home" ? heading + "\nЗапись: " + signup + "\nГолосование: " + voting : heading + "\n\n" + adminPageTitle[page];
}

/** Показывает панель в личке; не-админу — отказ. */
export async function sendPanel(dmChatId: number, userId: number): Promise<void> {
  const group = await dmTarget(userId);
  if (!group) {
    await api.sendMessageToChat(dmChatId, { text: "CHAT_IDS (CHAT_ID) не задан в .env — не знаю, каким чатом управлять." });
    return;
  }
  if (!(await sessionLogic.isChatAdmin(group, userId))) {
    await api.sendMessageToChat(dmChatId, await playerMenuMessage(group, userId));
    return;
  }
  await api.sendMessageToChat(dmChatId, await panelMessage(group, userId, "home"));
}

export async function playerMenuMessage(group: number, userId: number): Promise<api.NewMessageBody> {
  const header = config.chatIds.length > 1 ? "Чат: " + await chatTitle(group) + "\n\n" : "";
  return { text: header + buildUserWelcome(group, userId),
    attachments: [userMenuKeyboard(await chatSwitchRow(userId), playerSignupMode(group, userId))] };
}

async function panelMessage(group: number, userId: number, page: AdminPage): Promise<api.NewMessageBody> {
  const switchRows = page === "home" ? await chatSwitchRow(userId) : [];
  const game = getSession(group);
  const active = game && isSignupOpen(game) ? game : undefined;
  const cancelled = active ? undefined : getCancelledGameSession(group);
  return {
    text: await statusText(group, page),
    attachments: [adminMenuKeyboard(group, page, switchRows, paymentLedgerEnabled(group), active ?? cancelled?.session, cancelled?.token)],
  };
}

/** Навигация обновляет исходную панель и не меняет ни одной настройки. */
export async function navigatePanel(group: number, userId: number, page: unknown): Promise<api.NewMessageBody | null> {
  if (!isAdminPage(page) || !(await sessionLogic.isChatAdmin(group, userId))) return null;
  return panelMessage(group, userId, page);
}

/** Опасное действие при непустой записи — спрашиваем в личке, а не в группе. */
async function askConfirm(dmChatId: number, userId: number, op: "restart" | "close", session: FootballSession) {
  const players = session.players.length;
  const text =
    op === "restart"
      ? `В записи ${players} чел. Начать новую? Старая запись закроется.`
      : `В записи ${players} чел. Закрыть её без открытия новой?`;
  await api.sendMessageToChat(dmChatId, { text: (await chatTitle(session.chatId)) + "\n" + text, attachments: [adminConfirmKeyboard(userId, op, session.chatId, session.createdAt)] });
}

/**
 * Нажатие кнопки в личке админа. Возвращает текст всплывающего уведомления.
 * `dialogMessageId` — сообщение с кнопками (удаляем после подтверждения/отмены).
 */
export async function handlePanelAction(
  dmChatId: number,
  userId: number,
  action: ButtonAction,
  dialogMessageId?: string,
): Promise<string> {
  const group = await dmTarget(userId);
  if (!group) return "CHAT_IDS (CHAT_ID) не задан в .env";
  if (!(await sessionLogic.isChatAdmin(group, userId))) return "Только для администраторов чата";

  const session = getSession(group);
  const dropDialog = async () => {
    if (!dialogMessageId) return;
    try {
      await api.deleteMessage(dmChatId, dialogMessageId);
    } catch (err) {
      console.error("[adminPanel] не удалось удалить сообщение подтверждения:", err);
    }
  };

  switch (action.a) {
    case "admin_restart":
      if (session?.players.length) {
        await askConfirm(dmChatId, userId, "restart", session);
        return "Подтвердите ниже";
      }
      await sessionLogic.handleRestartYes(group, userId);
      return "Новая запись опубликована";

    case "adm_close":
      if (!session) return "Сейчас нет активной записи";
      if (session.players.length) {
        await askConfirm(dmChatId, userId, "close", session);
        return "Подтвердите ниже";
      }
      await sessionLogic.handleCloseYes(group, userId);
      return "Запись закрыта";

    case "dm_ok":
      if (action.u !== userId || action.panelChat !== group || !session || session.closedAt || session.createdAt !== action.sessionCreatedAt ||
          !Number.isFinite(action.expiresAt) || action.expiresAt <= Date.now() ||
          (action.op !== "restart" && action.op !== "close")) return "Подтверждение устарело. Откройте панель заново.";
      await dropDialog();
      if (action.op === "restart") {
        await sessionLogic.handleRestartYes(group, userId);
        return "Новая запись опубликована";
      }
      await sessionLogic.handleCloseYes(group, userId);
      return "Запись закрыта";

    case "dm_cancel":
      if (action.u !== userId) return "Это не ваше подтверждение";
      await dropDialog();
      return "Отменено";

    case "adm_vote": {
      const outcome = await voteLogic.startVote(group, userId);
      if (outcome === "disabled") return voteLogic.MVP_DISABLED;
      if (outcome === "no_session") return "Нет записи с игроками для голосования";
      if (outcome === "not_enough_players") return voteLogic.MVP_NEEDS_PLAYERS;
      if (outcome === "already_active") return "Голосование уже идёт";
      return "Голосование опубликовано в чате";
    }

    case "adm_finish": {
      const outcome = await voteLogic.finishVote(group, userId);
      if (outcome === "disabled") return voteLogic.MVP_DISABLED;
      if (outcome === "no_vote") return "Сейчас нет активного голосования";
      if (outcome === "not_enough_players") return voteLogic.MVP_NEEDS_PLAYERS;
      return "Итоги опубликованы, MVP засчитан";
    }

    case "help":
      // Разделами: целиком инструкция админа не влезает в лимит MAX (4000 символов).
      for (const text of buildAdminHelpParts(group, userId)) {
        await api.sendMessageToChat(dmChatId, { text });
      }
      return "Инструкция ниже";

    case "adm_mvp_reset":
      return (await actions.requestMvpReset(group, dmChatId, userId, action.s)).toast ?? "Готово";

    case "mvp_reset":
      if (action.u !== userId || action.panelChat !== group || action.expiresAt === undefined ||
          !Number.isFinite(action.expiresAt) || action.expiresAt <= Date.now() ||
          (action.s !== "season" && action.s !== "all")) return "Подтверждение устарело. Откройте панель заново.";
      await dropDialog();
      return (await actions.confirmMvpReset(group, userId, action.s)).toast ?? "Готово";

    case "mvp_reset_no":
      if (action.u !== userId) return "Это не ваше подтверждение";
      await dropDialog();
      return "Отменено";

    case "adm_draft": {
      const reply = await draftCommand(group, userId);
      return reply || "Дележка открыта в общем чате — выберите капитанов там";
    }

    case "adm_edit":
      await openEditor(dmChatId, group);
      return "Редактор списка ниже";

    case "adm_settings":
      return (await settingsCommand(group, dmChatId, userId)) || "Настройки ниже";

    case "adm_debtors":
      await sendDebtorsWithReceipts(group, dmChatId, userId);
      return "Список ниже";

    case "adm_merge": {
      const names = getMvpRating(group).map((e) => `${e.name} — ${e.count} (сезон: ${e.season})`);
      await api.sendMessageToChat(dmChatId, {
        text: [
          "Если один игрок попал в рейтинг под разными именами, объедините их.",
          "Напишите сюда: /объединить Рус = Ruslan",
          "(имя слева исчезнет, его MVP прибавятся к имени справа; будущие победы «Рус» тоже пойдут к «Ruslan»)",
          "",
          names.length ? "Сейчас в рейтинге:\n" + names.join("\n") : "Рейтинг пока пуст.",
        ].join("\n"),
      });
      return "Подсказка ниже";
    }

    case "adm_schedule":
      await scheduleLogic.startScheduleDialog(dmChatId, userId, group);
      return "Выберите дни ниже";

    default:
      return "Эта кнопка работает в общем чате";
  }
}
