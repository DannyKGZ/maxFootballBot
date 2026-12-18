const path = require("node:path");
const Database = require("better-sqlite3");
const { dmOf } = require("../harness");
const dm = { dm: true };
const nextDay = (delta) => { const d = new Date(Date.now() + 3 * 3600000 + delta * 86400000); return d.toISOString().slice(0, 10); };
const label = (day) => day.split("-").reverse().join(".");
const toISO = (day, time) => new Date(day + "T" + time + ":00+03:00").toISOString();
const publicationDay = new Date(nextDay(6) + "T12:00:00+03:00").getUTCDay();

module.exports = {
  name: "Одна игра: изменение даты, времени и описания, права, отмена и восстановление",
  env: { CHAT_IDS: "-1,-2", CRON_SCHEDULE: "5 10 * * " + publicationDay },
  async run(t) {
    t.mock.state.chatAdmins = { "-1": [1], "-2": [1] };
    t.mock.state.chatMembers = { "-1": [1, 2, 4], "-2": [1, 4] };
    const get = chat => t.query("SELECT data FROM sessions WHERE chat_id = ?", chat)[0]?.data;
    const game = chat => JSON.parse(get(chat) || "null");
    const settings = () => JSON.stringify({
      // The periodic scheduler initializes season markers independently of admin actions.
      meta: t.query("SELECT key,value FROM meta WHERE key NOT LIKE 'dm_target:%' AND key NOT LIKE 'mvp_period:%' AND key NOT LIKE 'mvp_season_start:%' ORDER BY key"),
      schedule: t.query("SELECT * FROM chat_schedule ORDER BY chat_id"),
    });
    await t.say(1, "/старт", { chat: -1 });
    await t.say(2, "+", { chat: -1 });
    await t.say(1, "/старт", { chat: -2 });
    const original = toISO(nextDay(1), "20:00");
    await t.stopBot();
    const d = new Database(path.join(t.dataDir, "bot.db"));
    try {
      const current = game(-1);
      current.date = original;
      delete current.gameId;
      d.prepare("UPDATE sessions SET data = ? WHERE chat_id = -1").run(JSON.stringify(current));
    } finally { d.close(); }
    await t.startBot();
    const config = settings();
    const gameId = game(-1).gameId;
    const other = get(-2);
    const originalRoster = JSON.stringify(game(-1).players);
    const groupRoster = game(-1).messageId;
    await t.botStarted(4);
    t.ok(!t.buttons(t.find(/Бот записи/, dmOf(4))).includes("⚽ Игра") &&
      t.buttons(t.roster()).includes("⚽ Игра") && !t.buttons(t.roster()).some(b => b.includes("Изменить")), "в группе виден вход, но не управляющие кнопки; обычный игрок в личке не видит админку");

    await t.botStarted(1);
    const panel = t.find(/Панель администратора/, dmOf(1));
    await t.click(1, panel, "⚽ Игра", dm);
    await t.click(1, panel, "📝 Описание игры", dm);
    await t.say(1, "Вход со двора", dm);
    t.ok(game(-1).gameDescription === "Вход со двора" &&
      t.mock.messages.get(groupRoster).text.includes("Вход со двора"), "описание обновляет только эту карточку");

    const shared = t.mock.messages.get(groupRoster);
    await t.click(4, shared, "⚽ Игра");
    t.ok(/Только для админ/.test(t.toast()) && !t.find(/^⚽ Управление игрой/), "игрок не может открыть управление из группы");
    await t.click(1, shared, "⚽ Игра");
    const control = t.find(/^⚽ Управление игрой/);
    await t.click(4, control, "🕒 Изменить время");
    t.ok(/заново/.test(t.toast()), "чужие кнопки управления в группе не работают");
    await t.click(1, control, "🕒 Изменить время");
    const prompt = t.find(/^Игра .*\nНапишите новое время/);
    const linked = async (id, value, mid, type = "reply") => {
      const update = t.messageUpdate(id, value, false, -1);
      update.message.link = { type, message: { mid } };
      await t.post(update);
      await t.idle();
    };
    t.ok(prompt.text.includes("отдельным сообщением"), "подсказка разрешает отправить время без ответа");
    await t.say(4, "19:00");
    await t.say(1, "19:00 по Москве");
    await t.say(1, "19:00", { chat: -2 });
    await linked(1, "19:00", control.mid);
    await linked(1, "19:00", prompt.mid, "forward");
    await linked(4, "19:00", prompt.mid);
    await linked(1, "25:90", prompt.mid);
    t.ok(game(-1).date === original && get(-2) === other, "сообщения другого игрока или чата, пересылка, чужой ответ и неверный формат не меняют игру");
    await t.say(1, "19:00");
    t.ok(game(-1).date === toISO(nextDay(1), "19:00") && game(-1).messageId === groupRoster &&
      t.mock.messages.get(groupRoster).text.includes("19:00"), "сообщение без ответа меняет время в исходной карточке и базе");
    t.ok(t.all(-1).some(m => /^✅ Обновил карточку игры .*19:00/.test(m.text)),
      "бот явно подтверждает успешное обновление карточки");
    await t.say(1, "19:15");
    t.ok(game(-1).date === toISO(nextDay(1), "19:00"), "тот же запрос нельзя повторно применить сообщением без ответа");

    await t.click(1, t.mock.messages.get(groupRoster), "⚽ Игра");
    const freshControl = t.all(-1).filter(m => /^⚽ Управление игрой/.test(m.text)).pop();
    await t.click(1, freshControl, "🕒 Изменить время");
    const freshPrompt = t.all(-1).filter(m => /^Игра .*\nНапишите новое время/.test(m.text)).pop();
    await linked(1, "18:45", prompt.mid);
    t.ok(game(-1).date === toISO(nextDay(1), "19:00"), "ответ на старый вопрос не меняет игру");
    await linked(1, "21:35", freshPrompt.mid);
    t.ok(game(-1).date === toISO(nextDay(1), "21:35") &&
      t.mock.messages.get(groupRoster).text.includes("21:35"), "точный ответ по-прежнему меняет время в той же карточке");
    await t.click(1, t.mock.messages.get(groupRoster), "⚽ Игра");
    const hourControl = t.all(-1).filter(m => /^⚽ Управление игрой/.test(m.text)).pop();
    await t.click(1, hourControl, "🕒 Изменить время");
    const hourPrompt = t.all(-1).filter(m => /^Игра .*\nНапишите новое время/.test(m.text)).pop();
    await t.click(1, hourPrompt, "20 ч", { chat: -2 });
    t.ok(/заново/.test(t.toast()) && game(-1).date === toISO(nextDay(1), "21:35"),
      "час нельзя выбрать через другой чат");
    await t.click(1, hourPrompt, "20 ч");
    const minutePrompt = structuredClone(t.mock.messages.get(hourPrompt.mid));
    t.ok(minutePrompt.text.includes("20:__") && t.buttons(minutePrompt).includes(":20") && t.buttons(minutePrompt).includes(":30"),
      "после выбора часа доступны минуты, а сама игра пока не изменилась");
    await t.click(1, minutePrompt, "‹ Другой час");
    const hoursAgain = t.mock.messages.get(hourPrompt.mid);
    await t.click(1, hoursAgain, "21 ч");
    await t.click(1, minutePrompt, ":20");
    t.ok(/заново/.test(t.toast()) && game(-1).date === toISO(nextDay(1), "21:35"),
      "устаревшая кнопка минут не применяется к другому часу");
    const nowMinutes = t.mock.messages.get(hourPrompt.mid);
    await t.click(1, nowMinutes, "‹ Другой час");
    await t.click(1, t.mock.messages.get(hourPrompt.mid), "20 ч");
    const chooseMinute = t.mock.messages.get(hourPrompt.mid);
    await t.click(4, chooseMinute, ":20");
    t.ok(/заново/.test(t.toast()) && game(-1).date === toISO(nextDay(1), "21:35"),
      "другой участник не может применить выбранные минуты");
    await t.click(1, chooseMinute, ":20");
    t.ok(game(-1).date === toISO(nextDay(1), "20:20") && game(-1).messageId === groupRoster &&
      t.mock.messages.get(groupRoster).text.includes("20:20") &&
      t.all(-1).some(m => /^✅ Обновил карточку игры .*20:20/.test(m.text)),
      "кнопка минут применяет 20:20 в существующей карточке и подтверждает обновление");

    await t.click(1, panel, "📅 Изменить дату", dm);
    t.ok(/заново/.test(t.toast()), "старое меню не редактирует уже перенесённую игру");
    await t.click(1, panel, "‹ Главное меню", dm);
    await t.click(1, panel, "⚽ Игра", dm);
    await t.click(1, panel, "📅 Изменить дату", dm);
    const datePrompt = t.all(dmOf(1)).filter(m => /^Игра .*\nНапишите дату/.test(m.text)).pop();
    const dayButton = (days) => t.buttons(datePrompt).find(labelText => labelText.endsWith(label(nextDay(days)).slice(0, 5)));
    t.ok(t.buttons(datePrompt).length === 7 && t.buttons(datePrompt).every(x => /^[А-Яа-я]{2} \d{2}\.\d{2}$/.test(x)),
      "доступны семь ближайших будущих календарных дат с днями недели");
    const beforeConflict = get(-1);
    const beforeCard = t.mock.messages.get(groupRoster).text;
    await t.click(1, datePrompt, dayButton(6), dm);
    t.ok(/откроется запись на другую игру/.test(t.toast()) && get(-1) === beforeConflict &&
      t.mock.messages.get(groupRoster).text === beforeCard, "конфликтующая дата из кнопки отвергается без частичной записи");
    await t.say(1, label(nextDay(6)), dm);
    t.ok(/откроется запись на другую игру/.test(t.all(dmOf(1)).pop().text) && get(-1) === beforeConflict,
      "ручная дата проходит ту же проверку конфликтов");
    await t.click(1, datePrompt, dayButton(3), dm);
    t.ok(game(-1).date === toISO(nextDay(3), "20:20") && game(-1).gameId === gameId && game(-1).messageId === groupRoster &&
      JSON.stringify(game(-1).players) === originalRoster && get(-2) === other && settings() === config &&
      t.all(dmOf(1)).some(m => m.text.startsWith("✅ Обновил карточку игры " + label(nextDay(3)) + " в 20:20")),
      "кнопка даты сохраняет время, состав и карточку, подтверждает перенос и не затрагивает другой чат");
    await t.click(1, panel, "‹ Главное меню", dm);
    await t.click(1, panel, "⚽ Игра", dm);
    await t.click(1, panel, "📅 Изменить дату", dm);
    await t.say(1, label(nextDay(2)), dm);
    const moved = toISO(nextDay(2), "20:20");
    t.ok(game(-1).date === moved && game(-1).gameId === gameId && game(-1).messageId === groupRoster &&
      JSON.stringify(game(-1).players) === originalRoster && get(-2) === other && settings() === config, "перенос сохраняет состав, карточку, настройки и второй чат");
    const identity = t.query("SELECT original_date, scheduled_at FROM football_games WHERE chat_id = -1 AND id = ?", gameId)[0];
    t.ok(Number.isInteger(gameId) && identity?.original_date === original && identity?.scheduled_at === moved,
      "оба переноса используют один ID и только обновляют дату");
    await t.stopBot();
    await t.startBot();
    t.ok(game(-1).gameId === gameId && game(-1).date === moved, "ID и новая дата сохраняются после рестарта");
    const move = t.query("SELECT original_date,moved_date FROM game_moves WHERE chat_id = -1")[0];
    t.ok(move?.original_date === original && move?.moved_date === moved, "исходная публикация подавляется после двух переносов");

    await t.click(1, panel, "‹ Главное меню", dm);
    await t.click(1, panel, "⚽ Игра", dm);
    const paydb = new Database(path.join(t.dataDir, "bot.db"));
    try {
      paydb.prepare("INSERT INTO payments (chat_id,game_id,game_date,payer_id,payer_name,payer_profile,players,due,paid,status) VALUES (-1,?,?,2,'Рома','Рома','[]',350,350,'paid')").run(gameId, moved);
    } finally { paydb.close(); }
    await t.click(1, panel, "🕒 Изменить время", dm);
    await t.say(1, "22:15", dm);
    t.ok(/Оплата или голосование уже открыты/.test(t.all(dmOf(1)).pop().text) && game(-1).date === moved &&
      t.query("SELECT game_id,paid FROM payments WHERE chat_id = -1")[0]?.paid === 350,
      "если оплата уже началась, перенос блокируется без изменения платежей");
    await t.click(1, panel, "🚫 Отменить игру", dm);
    const confirmation = t.find(/^Отменить только игру/, dmOf(1));
    t.ok(confirmation && game(-1).date === moved, "отмена требует отдельного подтверждения");
    await t.click(1, confirmation, "Да, отменить эту игру", dm);
    t.ok(!get(-1) && get(-2) === other && settings() === config &&
      t.query("SELECT game_date FROM game_cancellations WHERE chat_id = -1")[0]?.game_date === moved,
      "отменён только выбранный перенесённый матч");
    await t.click(1, confirmation, "Да, отменить эту игру", dm);
    t.ok(/заново/.test(t.toast()), "повторное подтверждение ничего не меняет");
    let cancelledCard = t.mock.messages.get(groupRoster);
    t.ok(/отменена/.test(cancelledCard.text) && t.buttons(cancelledCard).join() === "⚽ Игра",
      "отменённая карточка сохраняет состав, но не предлагает записаться");
    await t.say(4, "+", { chat: -1 });
    t.ok(!get(-1), "запись закрыта во время отмены");
    await t.stopBot();
    await t.startBot();
    cancelledCard = t.mock.messages.get(groupRoster);
    await t.click(4, cancelledCard, "⚽ Игра");
    t.ok(/Только для админ/.test(t.toast()), "игрок не может открыть восстановление из группы");
    await t.click(1, cancelledCard, "⚽ Игра");
    const restorePanel = t.all(-1).filter(m => /^⚽ Управление игрой/.test(m.text)).pop();
    t.ok(t.buttons(restorePanel).join() === "↩️ Вернуть игру", "у отменённой игры есть только восстановление");
    await t.click(4, restorePanel, "↩️ Вернуть игру");
    t.ok(!get(-1) && /заново/.test(t.toast()), "чужая кнопка восстановления недействительна");
    t.mock.state.chatAdmins["-1"] = [];
    await t.click(1, restorePanel, "↩️ Вернуть игру");
    t.ok(!get(-1) && /Только для админ/.test(t.toast()), "смена прав проверяется при нажатии, даже если админ другого чата");
    t.mock.state.chatAdmins["-1"] = [1];
    await t.click(1, restorePanel, "↩️ Вернуть игру");
    t.ok(game(-1)?.gameId === gameId && game(-1)?.messageId === groupRoster &&
      game(-1)?.date === moved && JSON.stringify(game(-1).players) === originalRoster,
      "после рестарта вернулась та же игра, дата, карточка и состав");
    t.ok(t.buttons(t.mock.messages.get(groupRoster)).includes("⚽ Игра") &&
      !/отменена/.test(t.mock.messages.get(groupRoster).text), "восстановление возвращает обычную карточку с кнопками записи");
    t.ok(settings() === config && get(-2) === other && t.query("SELECT paid FROM payments WHERE chat_id = -1")[0]?.paid === 350,
      "другой чат, настройки, расписание и оплаты не изменились");
    await t.click(1, confirmation, "Да, отменить эту игру", dm);
    t.ok(game(-1)?.gameId === gameId && /заново/.test(t.toast()), "старое подтверждение отмены не отменяет восстановленную игру");
    await t.say(4, "+", { chat: -1 });
    t.ok(game(-1)?.players.some(player => player.userId === 4), "после восстановления игрок снова может записаться");

    const rosterAfterJoin = game(-1).messageId;
    await t.click(1, t.mock.messages.get(rosterAfterJoin), "⚽ Игра");
    const activePanel = t.all(-1).filter(m => /^⚽ Управление игрой/.test(m.text)).pop();
    await t.click(1, activePanel, "🚫 Отменить игру");
    await t.click(1, t.all(-1).filter(m => /^Отменить только игру/.test(m.text)).pop(), "Да, отменить эту игру");
    await t.click(1, restorePanel, "↩️ Вернуть игру");
    t.ok(!get(-1) && /устарела/.test(t.toast()), "старое восстановление не действует после второй отмены");
    await t.click(1, t.mock.messages.get(rosterAfterJoin), "⚽ Игра");
    const newerRestorePanel = t.all(-1).filter(m => /^⚽ Управление игрой/.test(m.text)).pop();
    await t.say(1, "/старт", { chat: -1 });
    const newGame = get(-1);
    await t.click(1, newerRestorePanel, "↩️ Вернуть игру");
    t.ok(Boolean(newGame) && get(-1) === newGame && /другая запись/.test(t.toast()),
      "восстановление не вытесняет другую игру в том же чате");

    const past = new Database(path.join(t.dataDir, "bot.db"));
    try {
      past.prepare("UPDATE cancelled_game_sessions SET starts_at = ? WHERE chat_id = -1").run(Date.now() - 1);
    } finally { past.close(); }
    await t.click(1, newerRestorePanel, "↩️ Вернуть игру");
    t.ok(get(-1) === newGame && /уже началась/.test(t.toast()), "просроченная игра не восстанавливается");

  },
};
