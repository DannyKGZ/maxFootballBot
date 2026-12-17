const { GROUP, dmOf } = require("../harness");
const OTHER = -2;
const dm = { dm: true };

module.exports = {
  name: "Компактная админка: настройки и записи двух чатов не смешиваются",
  env: { CHAT_IDS: "-1,-2", CRON_SCHEDULE: "0 9 * * 1,5" },
  async run(t) {
    t.mock.state.chatAdmins = { [GROUP]: [1], [OTHER]: [1] };
    t.mock.state.chatMembers = { [GROUP]: [1, 2], [OTHER]: [1, 2] };
    await t.say(1, "/старт");
    await t.say(1, "/старт", { chat: OTHER });
    await t.say(2, "+");
    await t.say(2, "+", { chat: OTHER });
    const settings = () => JSON.stringify({
      meta: t.query("SELECT key,value FROM meta WHERE key NOT LIKE 'dm_target:%' ORDER BY key"),
      schedule: t.query("SELECT * FROM chat_schedule ORDER BY chat_id"),
      methods: t.query("SELECT * FROM game_payment_methods ORDER BY chat_id,game_date"),
    });
    const before = settings();
    await t.botStarted(1);
    let panel = t.find(/Панель администратора/, dmOf(1));
    await t.click(1, panel, "⚙️ Управление", dm);
    await t.click(1, panel, "‹ Главное меню", dm);
    await t.click(1, panel, "⏹ Закрыть запись", dm);
    const firstConfirm = t.find(/Закрыть её без открытия новой/, dmOf(1));
    await t.click(1, panel, "🔁 Чат", dm);
    await t.click(1, t.find(/Каким чатом управлять/, dmOf(1)), "Лига", dm);
    await t.click(1, firstConfirm, "Да, закрыть", dm);
    t.ok(/другого чата/.test(t.toast()), "старая карточка отклонена после переключения чата");
    t.ok(!t.roster().text.includes("— Запись закрыта —") && !t.find(/^Футбол в/, OTHER).text.includes("— Запись закрыта —"),
      "обе записи остались открыты");
    t.ok(settings() === before, "навигация не меняет настройки и способы оплаты");
    panel = t.find(/Панель администратора — Лига/, dmOf(1));
    await t.click(1, panel, "⏹ Закрыть запись", dm);
    await t.click(1, t.find(/Закрыть её без открытия новой/, dmOf(1)), "Да, закрыть", dm);
    t.ok(!t.roster().text.includes("— Запись закрыта —") && t.find(/^Футбол в/, OTHER).text.includes("— Запись закрыта —"),
      "новое подтверждение действует только на выбранный чат");
  },
};
