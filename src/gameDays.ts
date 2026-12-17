import { config } from "./config";
import { GameSlot, getGameSlots, getGameTime, loadSchedule } from "./settingsStore";
import { isGamePublicationSuppressed } from "./gameCancellations";

/**
 * День игры считается от расписания публикации: игра — на следующий день после
 * дня публикации, в GAME_TIME (или время из /описание). Расписание «Вт, Чт, Вс»
 * → игры в Ср, Пт, Пн. Если расписание не еженедельное (сложный cron) —
 * игра в GAME_DAY_OF_WEEK из .env.
 */

export interface WeeklyCron {
  days: number[]; // 0=вс … 6=сб
  hour: number;
  minute: number;
  second: number;
}

/** Разбор cron вида «[сек] мин час * * дни»; null — расписание не еженедельное. */
export function parseWeeklyCron(expression: string): WeeklyCron | null {
  const f = expression.trim().split(/\s+/);
  if (f.length !== 5 && f.length !== 6) return null;
  const [sec, min, hour, dom, mon, dow] = f.length === 6 ? f : ["0", ...f];
  if (dom !== "*" || mon !== "*" || ![sec, min, hour].every((x) => /^\d+$/.test(x))) return null;
  const days = dow.split(",").map(Number);
  if (!days.every((d) => Number.isInteger(d) && d >= 0 && d <= 7)) return null;
  return { days: [...new Set(days.map((d) => d % 7))], hour: Number(hour), minute: Number(min), second: Number(sec) };
}

/** Действующее расписание публикации: из /расписание, иначе CRON_SCHEDULE. */
export function effectiveScheduleCron(chatId: number): string {
  return loadSchedule(chatId)?.cron ?? config.cronSchedule;
}

/** Ближайший момент строго после `from` в день недели `day` и время «ЧЧ:ММ». */
function nextWeekly(from: Date, day: number, time: string): Date {
  const [hours, minutes] = time.split(":").map(Number);
  for (let add = 0; add <= 7; add++) {
    const d = new Date(from);
    d.setDate(d.getDate() + add);
    d.setHours(hours, minutes, 0, 0);
    if (d.getDay() === day && d.getTime() > from.getTime()) return d;
  }
  throw new Error("недостижимо: за 8 дней нужный день недели есть всегда");
}

const earliest = (dates: Date[]) => dates.reduce((a, b) => (b.getTime() < a.getTime() ? b : a));

/** Cron-выражения публикации по /игры: «0 0 12 * * 1» на каждую пару; null — /игры не настроены. */
export function slotCrons(chatId: number): string[] | null {
  const slots = getGameSlots(chatId);
  if (!slots) return null;
  return slots.map((s: GameSlot) => {
    const [h, m] = s.pubTime.split(":").map(Number);
    return `0 ${m} ${h} * * ${s.pub}`;
  });
}

/** Дни недели игр: из /игры, иначе следующий день после каждого дня публикации. */
export function gameWeekdays(chatId: number): number[] {
  const slots = getGameSlots(chatId);
  if (slots) return [...new Set(slots.map((s) => s.game))].sort((a, b) => a - b);
  const weekly = parseWeeklyCron(effectiveScheduleCron(chatId));
  if (!weekly) return [config.gameDayOfWeek];
  return [...new Set(weekly.days.map((d) => (d + 1) % 7))].sort((a, b) => a - b);
}

/** Ближайшая игра строго после `from`: ближайший игровой день, время игры. */
export function computeNextGameDate(chatId: number, from: Date = new Date()): Date {
  // /игры: у каждой игры своё время (Ср 21:20, Вс 20:20) — берём ближайшую.
  const slots = getGameSlots(chatId);
  if (slots) return earliest(slots.map((s) => nextWeekly(from, s.game, s.time)));
  const [hours, minutes] = getGameTime(chatId).split(":").map(Number);
  const days = gameWeekdays(chatId);
  for (let add = 0; add <= 7; add++) {
    const d = new Date(from);
    d.setDate(d.getDate() + add);
    d.setHours(hours, minutes, 0, 0);
    if (days.includes(d.getDay()) && d.getTime() > from.getTime()) return d;
  }
  throw new Error("не удалось вычислить дату игры"); // недостижимо: за 8 дней игровой день есть всегда
}

/** Когда бот сам опубликует следующую запись (для /статус); null — расписание не еженедельное. */
export function nextPublicationDate(chatId: number, from: Date = new Date()): Date | null {
  const slots = getGameSlots(chatId);
  if (slots) return earliest(slots.map((s) => nextWeekly(from, s.pub, s.pubTime)));
  const weekly = parseWeeklyCron(effectiveScheduleCron(chatId));
  if (!weekly) return null;
  for (let add = 0; add <= 7; add++) {
    const d = new Date(from);
    d.setDate(d.getDate() + add);
    d.setHours(weekly.hour, weekly.minute, weekly.second, 0);
    if (weekly.days.includes(d.getDay()) && d.getTime() > from.getTime()) return d;
  }
  return null;
}

export function nextPlayableGameDate(chatId: number, from: Date = new Date()): Date {
  let game = computeNextGameDate(chatId, from);
  while (isGamePublicationSuppressed(chatId, game.toISOString())) game = computeNextGameDate(chatId, game);
  return game;
}

export function gameAtPublication(chatId: number, publication: Date, slot?: GameSlot): Date {
  if (slot) return nextWeekly(publication, slot.game, slot.time);
  if (!parseWeeklyCron(effectiveScheduleCron(chatId))) return computeNextGameDate(chatId, publication);
  const [hour, minute] = getGameTime(chatId).split(":").map(Number);
  const game = new Date(publication);
  game.setDate(game.getDate() + 1);
  game.setHours(hour, minute, 0, 0);
  return game;
}

export function nextPlayablePublication(chatId: number, from: Date = new Date()): { publication: Date; game: Date } | null {
  const slots = getGameSlots(chatId);
  if (slots) {
    const upcoming = slots.map((slot) => {
      let publication = nextWeekly(from, slot.pub, slot.pubTime);
      let game = gameAtPublication(chatId, publication, slot);
      while (isGamePublicationSuppressed(chatId, game.toISOString())) {
        publication = nextWeekly(publication, slot.pub, slot.pubTime);
        game = gameAtPublication(chatId, publication, slot);
      }
      return { publication, game };
    });
    return upcoming.reduce((a, b) => b.publication < a.publication ? b : a);
  }
  for (let publication = nextPublicationDate(chatId, from); publication; publication = nextPublicationDate(chatId, publication)) {
    const game = gameAtPublication(chatId, publication);
    if (!isGamePublicationSuppressed(chatId, game.toISOString())) return { publication, game };
  }
  return null;
}

/** Запись принимает игроков до начала игры; после — закрыта (список фиксируется). */
export function isSignupOpen(session: { date: string; closedAt?: number }, now = Date.now()): boolean {
  return !session.closedAt && now < new Date(session.date).getTime();
}
