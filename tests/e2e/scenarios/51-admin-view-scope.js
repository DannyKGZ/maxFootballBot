const { GROUP, dmOf } = require("../harness");
const OTHER = -2;
const dm = { dm: true };

module.exports = {
  name: "Вложенные экраны не переносят настройки и действия в другой чат",
  env: { CHAT_IDS: "-1,-2", CRON_SCHEDULE: "0 9 * * 1,5" },
  async run(t) {
    t.mock.state.chatAdmins = { [GROUP]: [1], [OTHER]: [1] };
    t.mock.state.chatMembers = { [GROUP]: [1, 2], [OTHER]: [1, 2] };
    await t.say(1, "/легенда вкл");
    await t.say(1, "/старт");
    await t.say(2, "+");
    await t.botStarted(1);
    const panel = t.find(/Панель администратора/, dmOf(1));
    await t.click(1, panel, "✏️ Список игроков", dm);
    const editor = t.find(/Список игроков — выберите/, dmOf(1));
    await t.say(1, "/настройки", dm);
    const settings = t.find(/^⚙️ Настройки/, dmOf(1));
    await t.say(1, "/легенда", dm);
    const roles = t.find(/^🏆 Легенда — сейчас/, dmOf(1));
    await t.click(1, panel, "⚙️ Управление", dm);
    await t.click(1, panel, "🗓 Расписание", dm);
    const schedule = t.find(/Выберите дни/, dmOf(1));
    const state = () => JSON.stringify({
      meta: t.query("SELECT key,value FROM meta WHERE key NOT LIKE 'dm_target:%' ORDER BY key"),
      times: t.query("SELECT * FROM chat_schedule ORDER BY chat_id"),
    });
    const before = state();
    await t.click(1, panel, "‹ Главное меню", dm);
    await t.click(1, panel, "🔁 Чат", dm);
    await t.click(1, t.find(/Каким чатом управлять/, dmOf(1)), "Лига", dm);

    for (const [view, label] of [[settings, "✅ 🏆 Легенда"], [roles, "Ruslan"],
        [editor, t.buttons(editor)[0]], [schedule, "Пн"]]) {
      await t.click(1, view, label, dm);
      t.ok(/другого чата/.test(t.toast()), "старый экран отклонён: " + label);
    }
    t.ok(state() === before, "настройки, роль и расписание обоих чатов не изменились");
    await t.say(1, "/настройки", dm);
    const fresh = t.find(/^⚙️ Настройки — Лига/, dmOf(1));
    const first = JSON.stringify(t.query("SELECT key,value FROM meta WHERE key LIKE '%:-1' ORDER BY key"));
    await t.click(1, fresh, "❌ 🏆 Легенда", dm);
    t.ok(t.toast() === "🏆 Легенда включена." &&
      JSON.stringify(t.query("SELECT key,value FROM meta WHERE key LIKE '%:-1' ORDER BY key")) === first,
      "актуальный экран меняет только настройки выбранного чата");
  },
};
