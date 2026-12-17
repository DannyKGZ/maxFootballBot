import { dateFull } from "./format";
import { NOT_ADMIN } from "./format";
import * as api from "./maxApi";
import { InlineKeyboardAttachment, KeyboardButton } from "./maxApi";
import { db } from "./db";
import { applyRoleChange, isChatAdmin } from "./sessionLogic";
import { RoleHolder, RoleKind, getChatOptions, getNickname, getRole, isRoleHolderEntry, legendUntil, setChatOptions, setRole } from "./settingsStore";
import { getArchivedSession, getSession } from "./store";
import { callbackButton } from "./keyboard";
import { ButtonAction, FootballSession, MaxChatMember, Player } from "./types";
import { fullName } from "./messageFormatter";

/**
 * Роли чата — их носителя бот сам записывает в каждую новую запись:
 *  - 🏆 Легенда — всегда 1-й в списке, ровно год с назначения, одна на чат;
 *  - 👕 манишкаНосец — у кого манишки, всегда 2-й (после легенды), один на чат.
 * Назначает админ: /легенда, /манишкаНосец (или кнопки в панели) — выбор игрока
 * кнопками. МанишкаНосца после игры может отметить и сам игрок: под
 * голосованием за MVP есть кнопка «👕 Я забрал манишки» (потом на ней имя забравшего).
 * Из записи носитель удаляется как обычно — сам («-») или админом.
 */

export const LEGEND_RE = /^\/(легенда|legend)(?:\s+([\s\S]+))?$/i;
export const MANISKA_RE = /^\/(манишка\s*носец|манишканосец|манишки|манишка|maniska)(?:\s+([\s\S]+))?$/i;

const TITLE: Record<RoleKind, string> = { legend: "🏆 Легенда", maniska: "👕 манишкаНосец" };

const btn = (text: string, action: ButtonAction): KeyboardButton => ({ type: "callback", text, payload: JSON.stringify(action) });
const kb = (rows: KeyboardButton[][]): InlineKeyboardAttachment => ({ type: "inline_keyboard", payload: { buttons: rows } });
const fmtDate = dateFull;

function holderText(chatId: number, kind: RoleKind): string {
  const h = getRole(chatId, kind);
  if (!h) return "никто";
  return kind === "legend" ? `${h.displayName} (до ${fmtDate(legendUntil(h))})` : h.displayName;
}

/**
 * Кого можно назначить манишкаНосцем: записавшиеся на игру (и сами, и друзьями) —
 * в текущей записи, а если её нет — в прошлой.
 */
function candidates(chatId: number): Player[] {
  const session = getSession(chatId) ?? getArchivedSession(chatId);
  const seen = new Set<string>();
  const out: Player[] = [];
  for (const p of session?.players ?? []) {
    const key = p.profileName ? `${p.userId}` : `${p.userId}:${p.displayName.trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

/** Легенда — любой участник чата (без ботов и удалённых), по алфавиту. */
async function memberCandidates(chatId: number): Promise<MaxChatMember[]> {
  const members = await api.listChatMembers(chatId);
  return members.sort((a, b) => fullName(a).localeCompare(fullName(b), "ru"));
}

export const holderFromMember = (m: MaxChatMember): RoleHolder => ({
  userId: m.user_id,
  self: true,
  displayName: getNickname(m.user_id) ?? ((m.first_name ?? "").trim() || fullName(m)),
  lastName: m.last_name?.trim() || undefined,
  profileName: fullName(m),
  since: Date.now(),
});

const MEMBERS_PER_PAGE = 30; // 10 рядов по 3 кнопки
const short = (s: string) => (s.length > 22 ? `${s.slice(0, 21)}…` : s);

/** Сообщение выбора игрока для роли; строка — ошибка. */
async function choiceView(groupChatId: number, kind: RoleKind, page = 0, privateView = false): Promise<{ text: string; attachments: InlineKeyboardAttachment[] } | string> {
  const scoped = (text: string, action: ButtonAction): KeyboardButton =>
    callbackButton(text, privateView ? { ...action, panelChat: groupChatId } : action);
  const current = getRole(groupChatId, kind);
  const cmd = kind === "legend" ? "легенда" : "манишкаНосец";
  let rows: KeyboardButton[][];
  let where: string;
  if (kind === "legend") {
    const members = await memberCandidates(groupChatId);
    if (!members.length) return "Не удалось получить список участников чата.";
    const pages = Math.ceil(members.length / MEMBERS_PER_PAGE);
    const pg = Math.min(Math.max(0, page), pages - 1);
    const slice = members.slice(pg * MEMBERS_PER_PAGE, (pg + 1) * MEMBERS_PER_PAGE);
    const buttons = slice.map((m) =>
      scoped(`${current?.self !== false && current?.userId === m.user_id ? "✅ " : ""}${short(fullName(m))}`, { a: "role_pick", r: kind, p: m.user_id, m: 1 }),
    );
    rows = [];
    for (let i = 0; i < buttons.length; i += 3) rows.push(buttons.slice(i, i + 3));
    if (pages > 1) {
      const nav: KeyboardButton[] = [];
      if (pg > 0) nav.push(scoped("◀️ Назад", { a: "role_page", r: kind, pg: pg - 1 }));
      nav.push(scoped(`${pg + 1} / ${pages}`, { a: "role_page", r: kind, pg }));
      if (pg < pages - 1) nav.push(scoped("Дальше ▶️", { a: "role_page", r: kind, pg: pg + 1 }));
      rows.push(nav);
    }
    where = `участники чата, ${members.length}`;
  } else {
    const list = candidates(groupChatId);
    if (!list.length) return `В записи никого. Укажите имя: /${cmd} Володя. Сейчас ${TITLE[kind]} — ${holderText(groupChatId, kind)}.`;
    rows = list.map((p) => [
      scoped(`${isRoleHolderEntry(p, current) ? "✅ " : ""}${p.displayName}${p.profileName ? "" : ` (записывает ${p.addedByName ?? "друг"})`}`, {
        a: "role_pick",
        r: kind,
        p: p.userId,
        ...(p.profileName ? {} : { n: p.displayName }),
      }),
    ]);
    where = "записавшиеся";
  }
  if (current) rows.push([scoped("✖️ Снять роль", { a: "role_off", r: kind })]);
  rows.push([scoped("Отмена", { a: "role_cancel" })]);
  const about = kind === "legend" ? "Всегда 1-й в записи, на год." : "Всегда 2-й в записи.";
  return {
    text: `${TITLE[kind]} — сейчас: ${holderText(groupChatId, kind)}. ${about}\nВыберите (${where}) или /${cmd} Имя.`,
    attachments: [kb(rows)],
  };
}

const holderFrom = (p: Player): RoleHolder =>
  p.profileName
    ? { userId: p.userId, self: true, displayName: p.displayName, lastName: p.lastName, profileName: p.profileName, since: Date.now() }
    : {
        userId: p.userId,
        self: false,
        displayName: p.displayName,
        profileName: p.addedByFullName ?? p.addedByName ?? p.displayName,
        addedByName: p.addedByName,
        since: Date.now(),
      };

type Sender = { user_id: number; first_name: string; last_name?: string; name?: string };

/** Назначить/снять роль и поправить открытую запись. */
export async function assign(chatId: number, kind: RoleKind, holder: RoleHolder | null): Promise<void> {
  const previous = getRole(chatId, kind);
  setRole(chatId, kind, holder);
  // Легенда может и сам забрать манишки: роли не мешают друг другу, в списке он один раз — 1-м.
  await applyRoleChange(chatId, kind, previous);
}

const OFF_TEXT: Record<RoleKind, string> = {
  legend: "🏆 Легенда в этом чате выключена. Включить: /легенда вкл",
  maniska: "👕 Манишки выключены. Включить: /манишкаНосец вкл",
};

/** Включить/выключить роль в чате (⚙️ Настройки, «/легенда выкл»). Выключили — пометка уходит из открытой записи. */
export async function toggleRole(chatId: number, kind: RoleKind, on: boolean): Promise<string> {
  const before = getRole(chatId, kind);
  setChatOptions(chatId, { [kind]: on });
  await applyRoleChange(chatId, kind, before);
  if (kind === "legend") {
    return on ? "🏆 Легенда включена." : "🏆 Легенда выключена: никто не записывается 1-м, легенду года не назначаем. Включить: /легенда вкл";
  }
  return on ? "👕 Манишки включены." : "👕 Манишки выключены: манишкаНосец не записывается, кнопки после игры нет. Включить: /манишкаНосец вкл";
}

/**
 * /легенда, /манишкаНосец (только админ). `groupChatId` — чат, чью роль меняем;
 * `replyChatId` — куда прислать выбор (сам чат или личка админа). Пусто — выбор уже отправлен.
 */
export async function roleCommand(
  groupChatId: number,
  replyChatId: number,
  sender: Sender,
  kind: RoleKind,
  arg?: string,
): Promise<string> {
  const userId = sender.user_id;
  if (!(await isChatAdmin(groupChatId, userId))) return NOT_ADMIN;
  const text = arg?.trim() ?? "";
  if (/^(выкл|выключить|off|вкл|включить|on)$/i.test(text)) return toggleRole(groupChatId, kind, /^(вкл|включить|on)$/i.test(text));
  if (!getChatOptions(groupChatId)[kind]) return OFF_TEXT[kind];
  if (/^(сброс|снять|reset)$/i.test(text)) {
    await assign(groupChatId, kind, null);
    return `${TITLE[kind]}: роль снята.`;
  }
  if (text) {
    // «/манишкаНосец Володя»: игрок из списков — его; иначе записываем от имени админа (как «+Володя»).
    if (text.length > 40 || !/\p{L}/u.test(text)) return "Имя — до 40 символов и хотя бы одна буква.";
    const lower = text.toLowerCase();
    const member =
      kind === "legend"
        ? (await memberCandidates(groupChatId).catch(() => [])).filter((m) => fullName(m).toLowerCase() === lower || (m.first_name ?? "").trim().toLowerCase() === lower)
        : [];
    const found = candidates(groupChatId).find((p) => p.displayName.trim().toLowerCase() === lower);
    const holder: RoleHolder =
      member.length === 1
        ? holderFromMember(member[0])
        : found
          ? holderFrom(found)
          : { userId, self: false, displayName: text, profileName: sender.name || sender.first_name, addedByName: sender.first_name.trim(), since: Date.now() };
    await assign(groupChatId, kind, holder);
    return `✅ ${TITLE[kind]}: ${holderText(groupChatId, kind)}.${holder.self !== false || found ? "" : ` Записывать его будет ${sender.first_name.trim()} (как «+${text}»).`}`;
  }
  const view = await choiceView(groupChatId, kind, 0, groupChatId !== replyChatId);
  if (typeof view === "string") return view;
  await api.sendMessageToChat(replyChatId, view);
  return "";
}

// ---- Кнопка «👕 Я забрал манишки» после игры ----

interface ManiskaPrompt {
  messageId: string;
  eligible: number[]; // кто играл (основа) — только они могут нажать
  takenBy?: number;
  previous?: RoleHolder | null; // кто был манишкаНосцем до нажатия — вернём при «Я ошибся»
}

const promptKey = (chatId: number) => `maniska_prompt:${chatId}`;

function loadPrompt(chatId: number): ManiskaPrompt | null {
  const row = db().prepare("SELECT value FROM meta WHERE key = ?").get(promptKey(chatId)) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as ManiskaPrompt) : null;
}

function savePrompt(chatId: number, p: ManiskaPrompt): void {
  db().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(promptKey(chatId), JSON.stringify(p));
}

/** Сообщение с кнопкой «Я забрал манишки» — не удаляется при очистке чата после итогов MVP. */
export function maniskaPromptMessageId(chatId: number): string | undefined {
  return loadPrompt(chatId)?.messageId;
}

/**
 * «👕 Кто забрал манишки?» с одной кнопкой. Кнопку MAX показывает всем одинаково,
 * поэтому после нажатия на ней — имя забравшего; его повторное нажатие = «я ошибся».
 */
function promptView(chatId: number, p: ManiskaPrompt): { text: string; attachments: InlineKeyboardAttachment[] } {
  const button =
    p.takenBy !== undefined
      ? btn(`👕 ${getRole(chatId, "maniska")?.displayName ?? "игрок"}`, { a: "mnk_undo" })
      : btn("👕 Я забрал манишки", { a: "mnk_take" });
  return { text: "👕 Кто забрал манишки?", attachments: [kb([[button]])] };
}

/** После игры (вместе с голосованием за MVP): кнопка для манишкаНосца. */
export async function postManiskaPrompt(game: FootballSession): Promise<void> {
  if (!getChatOptions(game.chatId).maniska) return; // манишки в этом чате выключены
  const prompt: ManiskaPrompt = { messageId: "", eligible: [...new Set(game.players.filter((p) => !p.isReserve).map((p) => p.userId))] };
  const res = await api.sendMessageToChat(game.chatId, promptView(game.chatId, prompt));
  prompt.messageId = res.message.body.mid;
  savePrompt(game.chatId, prompt);
}

async function refreshPrompt(chatId: number, p: ManiskaPrompt): Promise<void> {
  savePrompt(chatId, p);
  await api.editMessage(chatId, p.messageId, promptView(chatId, p)).catch(() => undefined);
}

function playerOf(chatId: number, userId: number): Player | undefined {
  for (const s of [getSession(chatId), getArchivedSession(chatId)]) {
    const p = s?.players.find((x) => x.userId === userId && x.profileName);
    if (p) return p;
  }
  return undefined;
}

export function isRoleAction(action: ButtonAction): boolean {
  return ["adm_legend", "adm_maniska", "role_pick", "role_page", "role_off", "role_cancel", "mnk_take", "mnk_undo"].includes(action.a);
}

/**
 * Нажатия кнопок ролей → текст всплывающего уведомления. `groupChatId` — чат,
 * чьи роли меняем (для лички — выбранный человеком чат); `messageChatId` и
 * `messageId` — где сообщение с кнопками.
 */
export async function handleRoleAction(
  groupChatId: number,
  messageChatId: number,
  messageId: string | undefined,
  user: { user_id: number; first_name: string; last_name?: string; name?: string },
  action: ButtonAction,
): Promise<string> {
  const userId = user.user_id;
  switch (action.a) {
    case "adm_legend":
    case "adm_maniska": {
      const reply = await roleCommand(groupChatId, messageChatId, user, action.a === "adm_legend" ? "legend" : "maniska");
      return reply || "Выберите игрока";
    }
    case "role_page": {
      if (!(await isChatAdmin(groupChatId, userId))) return "Только для администраторов";
      const view = await choiceView(groupChatId, action.r, action.pg, groupChatId !== messageChatId);
      if (typeof view === "string") return view;
      if (messageId) await api.editMessage(messageChatId, messageId, view).catch(() => undefined);
      return `Страница ${action.pg + 1}`;
    }
    case "role_cancel":
      if (!(await isChatAdmin(groupChatId, userId))) return "Только для администраторов";
      if (messageId) await api.deleteMessage(messageChatId, messageId).catch(() => undefined);
      return "Отменено";
    case "role_off":
    case "role_pick": {
      if (!(await isChatAdmin(groupChatId, userId))) return "Назначает только админ";
      const kind = action.r;
      let holder: RoleHolder | null = null;
      if (action.a === "role_pick") {
        if (action.m) {
          const m = await api.getChatMember(groupChatId, action.p).catch(() => null);
          if (!m) return "Этого участника уже нет в чате";
          holder = holderFromMember(m);
        } else {
          const p = action.n
            ? candidates(groupChatId).find((x) => x.userId === action.p && !x.profileName && x.displayName === action.n)
            : playerOf(groupChatId, action.p);
          if (!p) return "Этого игрока уже нет в записи";
          holder = holderFrom(p);
        }
      }
      await assign(groupChatId, kind, holder);
      const done = holder
        ? `✅ ${TITLE[kind]}: ${holderText(groupChatId, kind)}. ${kind === "legend" ? "1-й" : "2-й"} в записи.`
        : `${TITLE[kind]}: роль снята.`;
      if (messageId) await api.editMessage(messageChatId, messageId, { text: done, attachments: [] }).catch(() => undefined);
      return holder ? `${TITLE[kind]} — ${holder.displayName}` : "Роль снята";
    }
    case "mnk_take": {
      const p = loadPrompt(groupChatId);
      if (!p || p.messageId !== messageId) return "Эта кнопка уже не действует";
      if (p.takenBy !== undefined) {
        return p.takenBy === userId ? "Манишки уже у вас" : `Манишки уже забрал ${getRole(groupChatId, "maniska")?.displayName ?? "другой игрок"}`;
      }
      if (!p.eligible.includes(userId)) return "Нажать может только тот, кто играл";
      const player = playerOf(groupChatId, userId);
      const holder: RoleHolder = player
        ? holderFrom(player)
        : { userId, displayName: user.first_name.trim(), lastName: user.last_name?.trim() || undefined, profileName: user.name ?? user.first_name, since: Date.now() };
      p.previous = getRole(groupChatId, "maniska");
      p.takenBy = userId;
      await assign(groupChatId, "maniska", holder);
      await refreshPrompt(groupChatId, p);
      return "👕 Манишки у вас — в следующей записи вы 2-й. Ошиблись — нажмите ещё раз";
    }
    case "mnk_undo": {
      const p = loadPrompt(groupChatId);
      if (!p || p.messageId !== messageId || p.takenBy === undefined) return "Эта кнопка уже не действует";
      // Кнопка с именем: забравший нажимает — отмена («я ошибся»); остальным — кто забрал.
      if (p.takenBy !== userId) return `Манишки забрал ${getRole(groupChatId, "maniska")?.displayName ?? "другой игрок"}`;
      const previous = p.previous ?? null;
      delete p.takenBy;
      delete p.previous;
      await assign(groupChatId, "maniska", previous);
      await refreshPrompt(groupChatId, p);
      return "Отменено";
    }
  }
  return "Готово";
}
