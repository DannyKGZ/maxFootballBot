import { gameEditRows } from "./gameEdit";
import { callbackButton, userMenuRows } from "./keyboard";
import { InlineKeyboardAttachment, KeyboardButton } from "./maxApi";
import { AdminPage, ButtonAction, FootballSession } from "./types";

export const adminPageTitle: Record<AdminPage, string> = {
  home: "Главное",
  mvp: "🏆 MVP · Голосование и рейтинг",
  manage: "⚙️ Управление · Расписание, роли и настройки",
  payments: "💳 Оплата · Реквизиты и чеки",
  player: "👤 Мои действия",
  help: "ℹ️ Помощь",
  game: "⚽ Игра",
  mvp_reset: "🧹 Сброс рейтинга MVP",
};

export function isAdminPage(page: unknown): page is AdminPage {
  return typeof page === "string" && Object.prototype.hasOwnProperty.call(adminPageTitle, page);
}

/** Кнопки только описывают экран. Настройки читаются выше, а меняются существующими командами. */
export function adminMenuKeyboard(group: number, page: AdminPage, switchRows: KeyboardButton[][], receipts: boolean, game?: FootballSession, cancelledToken?: string): InlineKeyboardAttachment {
  const btn = (label: string, action: ButtonAction) => callbackButton(label, { ...action, panelChat: group });
  const nav = (label: string, target: AdminPage) => btn(label, { a: "adm_menu", p: target, panelChat: group });
  const home = [nav("‹ Главное меню", "home")];
  const pages: Record<AdminPage, KeyboardButton[][]> = {
    home: [
      ...switchRows,
      [btn("🔄 Новая запись", { a: "admin_restart" }), btn("⏹ Закрыть запись", { a: "adm_close" })],
      [btn("✏️ Список игроков", { a: "adm_edit" }), btn("⚽ Дележка", { a: "adm_draft" })],
      ...(game ? [[nav("⚽ Игра", "game")]] : []),
      [nav("🏆 MVP", "mvp"), nav("⚙️ Управление", "manage")],
      [nav("💳 Оплата", "payments"), nav("👤 Мои действия", "player")],
      [nav("ℹ️ Помощь", "help")],
    ],
    mvp: [
      [btn("🗳 Начать голосование", { a: "adm_vote" }), btn("🏁 Итоги голосования", { a: "adm_finish" })],
      [btn("🏆 Рейтинг MVP", { a: "show_mvp" })],
      [btn("🔗 Объединить в рейтинге", { a: "adm_merge" })],
      [nav("🧹 Сброс рейтинга", "mvp_reset")], home,
    ],
    manage: [
      [btn("🗓 Расписание", { a: "adm_schedule" }), btn("⚙️ Настройки", { a: "adm_settings" })],
      [btn("🏆 Легенда", { a: "adm_legend" }), btn("👕 МанишкаНосец", { a: "adm_maniska" })], home,
    ],
    payments: [
      [btn("💳 Реквизиты", { a: "payment_details" })],
      ...(receipts ? [[btn("💰 Должники и чеки", { a: "adm_debtors" })]] : []), home,
    ],
    player: [...userMenuRows(group, game ? "admin-game" : undefined), ...(game ? [[nav("⚽ Изменить игру", "game")]] : []), home],
    game: [...(game ? gameEditRows(game, undefined, cancelledToken) : []), home],
    help: [[btn("ℹ️ Инструкция", { a: "help" }), btn("📬 Контакты", { a: "contacts" })], home],
    mvp_reset: [
      [btn("🧹 Сброс сезона MVP", { a: "adm_mvp_reset", s: "season" })],
      [btn("🗑 Сброс всего MVP", { a: "adm_mvp_reset", s: "all" })],
      [nav("‹ К разделу MVP", "mvp")], home,
    ],
  };
  return { type: "inline_keyboard", payload: { buttons: pages[page] } };
}
