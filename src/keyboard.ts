import { gameAt } from "./gameIdentity";
import { ButtonAction, VoteCandidate } from "./types";
import { InlineKeyboardAttachment, KeyboardButton } from "./maxApi";
import { progressBar } from "./messageFormatter";
import { isCashPayment } from "./paymentDetails";

function encodePayload(action: ButtonAction & { panelChat?: number }): string {
  return JSON.stringify(action);
}

export function decodePayload(payload: string | undefined): ButtonAction | null {
  if (!payload) return null;
  try {
    const action: unknown = JSON.parse(payload);
    if (!action || typeof action !== "object" || Array.isArray(action) || !("a" in action) || typeof action.a !== "string") {
      return null;
    }
    return action as ButtonAction;
  } catch {
    return null;
  }
}

export function callbackButton(text: string, action: ButtonAction & { panelChat?: number }): KeyboardButton {
  return { type: "callback", text, payload: encodePayload(action) };
}

export function paymentDetailsKeyboard(chatId: number, date: string): InlineKeyboardAttachment {
  const text = isCashPayment(chatId, date) ? "💵 Наличные" : "💳 Реквизиты";
  return {
    type: "inline_keyboard",
    payload: { buttons: [[callbackButton(text, { a: "payment_details", date, gameId: gameAt(chatId, date)?.id })]] },
  };
}

/** «Кого удалить из списка?» — по кнопке на каждую запись пользователя + «Отмена». */
export function removeChoiceKeyboard(userId: number, names: string[], group: number, sessionCreatedAt: number): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        ...names.map((n) => [callbackButton(n, { a: "rm_pick", u: userId, n, g: group, sessionCreatedAt })]),
        [callbackButton("Отмена", { a: "remove_no", u: userId })],
      ],
    },
  };
}

/** Общая клавиатура записи: «Игра» видна всем, остальное управление проверяет права. */
export function rosterKeyboard(session: { chatId: number; createdAt: number; date: string }): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [callbackButton("➕ Записаться", { a: "join" }), callbackButton("➖ Убрать себя", { a: "leave" })],
        [callbackButton("🏆 Рейтинг MVP", { a: "show_mvp" }), callbackButton("ℹ️ Инструкция", { a: "help" })],
        [callbackButton("⚽ Игра", { a: "game_open_group", g: session.chatId, sessionCreatedAt: session.createdAt, gameDate: session.date })],
      ],
    },
  };
}

/** Кнопки участника в личном чате с ботом — действуют на запись общего чата. */
export function userMenuRows(panelChat?: number, mode?: "join" | "leave" | "choose" | "admin-game"): KeyboardButton[][] {
  const btn = (label: string, action: ButtonAction) => callbackButton(label, panelChat === undefined ? action : { ...action, panelChat });
  return [
    [
      ...(mode === "leave" || mode === "choose" ? [] : [btn("➕ Записаться", { a: "join" })]),
      ...(mode === "join" || mode === "admin-game" ? [] : [btn(mode === "choose" ? "➖ Кого убрать?" : "➖ Убрать себя", { a: "leave" })]),
    ],
    [btn("📋 Статус", { a: "show_status" }), btn("🏆 Рейтинг MVP", { a: "show_mvp" })],
    [btn("✏️ Изменить имя", { a: "nick" })],
    [btn("💳 Реквизиты", { a: "payment_details" })],
  ];
}

/** Меню участника в личке: запись, статус, рейтинг, инструкция. */
export function userMenuKeyboard(extraRows: KeyboardButton[][] = [], mode?: "join" | "leave" | "choose"): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: { buttons: [...extraRows, ...userMenuRows(undefined, mode), [callbackButton("ℹ️ Инструкция", { a: "help" })], [callbackButton("📬 Контакты", { a: "contacts" })]] },
  };
}

/** «Кого убрать из записи?» в личке — по кнопке на каждую свою запись + «Отмена». */
export function dmRemoveKeyboard(userId: number, names: string[], group: number, sessionCreatedAt: number, origin?: string): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        ...names.map((n) => [callbackButton(`➖ ${n}`, { a: "dm_rm", u: userId, n, panelChat: group, sessionCreatedAt, origin })]),
        [callbackButton("Отмена", { a: "dm_rm_cancel", u: userId, panelChat: group })],
      ],
    },
  };
}

/** Подтверждение сброса рейтинга MVP — только для админа, который его запросил. */
export function mvpResetKeyboard(userId: number, scope: "season" | "all", groupInDm?: number): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [
          callbackButton(scope === "season" ? "Да, обнулить сезон" : "Да, обнулить всё", { a: "mvp_reset", u: userId, s: scope, panelChat: groupInDm, expiresAt: groupInDm === undefined ? undefined : Date.now() + 10 * 60_000 }),
          callbackButton("Нет", { a: "mvp_reset_no", u: userId }),
        ],
      ],
    },
  };
}

/** Подтверждение опасного действия в личке админа: [Да] [Нет]. */
export function adminConfirmKeyboard(userId: number, op: "restart" | "close", panelChat: number, sessionCreatedAt: number): InlineKeyboardAttachment {
  const yes = op === "restart" ? "Да, начать новую" : "Да, закрыть";
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [callbackButton(yes, { a: "dm_ok", u: userId, op, panelChat, sessionCreatedAt, expiresAt: Date.now() + 10 * 60_000 }), callbackButton("Нет", { a: "dm_cancel", u: userId })],
      ],
    },
  };
}

/** «Уже идёт запись на N человек, точно начать новую?» [Да] [Нет] — только админу */
export function confirmRestartKeyboard(adminUserId: number): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [
          callbackButton("Да, начать новую", { a: "restart_yes", u: adminUserId }),
          callbackButton("Нет, оставить", { a: "restart_no", u: adminUserId }),
        ],
      ],
    },
  };
}

/** «Точно закрыть запись на N человек без открытия новой?» [Да] [Нет] — только админу */
export function confirmCloseKeyboard(adminUserId: number): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        [
          callbackButton("Да, закрыть", { a: "close_yes", u: adminUserId }),
          callbackButton("Нет, оставить", { a: "close_no", u: adminUserId }),
        ],
      ],
    },
  };
}

/** Кнопка на каждого кандидата — по одной в строке; у кого есть голоса, на кнопке счётчик: "Валера · 3". */
export function voteCandidatesKeyboard(
  candidates: VoteCandidate[],
  counts: Record<number, number> = {},
  total = 0,
): InlineKeyboardAttachment {
  // Счёт прямо на кнопках: «Витя ▰▰▱▱▱▱▱▱▱▱ 2» — шкала из всех голосов основы.
  return {
    type: "inline_keyboard",
    payload: {
      buttons: candidates.map((c) => {
        const n = counts[c.index] || 0;
        // Прогресс-бар — только у тех, за кого уже голосовали; остальные — просто имя.
        return [callbackButton(n > 0 ? `${c.displayName} ${progressBar(n, total)} ${n}` : c.displayName, { a: "mvp_vote", c: c.index })];
      }),
    },
  };
}

// ---- Диалог настройки расписания ----

// Порядок кнопок — с понедельника; value — номер дня как в cron (0=вс).
const DAY_BUTTONS = [
  { label: "Пн", value: 1 },
  { label: "Вт", value: 2 },
  { label: "Ср", value: 3 },
  { label: "Чт", value: 4 },
  { label: "Пт", value: 5 },
  { label: "Сб", value: 6 },
  { label: "Вс", value: 0 },
];

const TIME_CHOICES = ["09:00", "10:00", "12:00", "18:00", "19:00", "20:00", "21:00"];

/** Кнопки-переключатели дней недели: выбранные помечены ✅. */
export function scheduleDaysKeyboard(userId: number, selected: number[]): InlineKeyboardAttachment {
  const dayButtons = DAY_BUTTONS.map((d) =>
    callbackButton(`${selected.includes(d.value) ? "✅ " : ""}${d.label}`, {
      a: "sch_day",
      u: userId,
      d: d.value,
    }),
  );
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        dayButtons.slice(0, 4),
        dayButtons.slice(4),
        [
          callbackButton("Готово ➡️", { a: "sch_days_ok", u: userId }),
          callbackButton("Отмена", { a: "sch_cancel", u: userId }),
        ],
        [callbackButton("♻️ Сбросить расписание", { a: "sch_reset", u: userId })],
      ],
    },
  };
}

/** Популярные варианты времени + ручной ввод. */
export function scheduleTimeKeyboard(userId: number): InlineKeyboardAttachment {
  const timeButtons = TIME_CHOICES.map((t) => callbackButton(t, { a: "sch_time", u: userId, t }));
  return {
    type: "inline_keyboard",
    payload: {
      buttons: [
        timeButtons.slice(0, 3),
        timeButtons.slice(3, 6),
        [timeButtons[6], callbackButton("Другое время", { a: "sch_time_custom", u: userId })],
        [callbackButton("Отмена", { a: "sch_cancel", u: userId })],
      ],
    },
  };
}

/** Только «Отмена» — на шаге ручного ввода времени. */
export function scheduleCancelKeyboard(userId: number): InlineKeyboardAttachment {
  return {
    type: "inline_keyboard",
    payload: { buttons: [[callbackButton("Отмена", { a: "sch_cancel", u: userId })]] },
  };
}
