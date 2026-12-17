const path = require("node:path");
const Database = require("better-sqlite3");
const { dmOf } = require("../harness");

module.exports = {
  name: "Журнал оплаты: свежий список, атомарная отметка и точечный возврат долга",
  env: { CHAT_IDS: "-1,-2", PAYMENT_DETAILS: "" },
  async run(t) {
    await t.say(1, "/оплата наличными", { chat: -1 });
    t.mock.state.chatAdmins = { "-1": [1], "-2": [1] };
    t.mock.state.chatMembers = { "-1": [1, 2], "-2": [1] };
    const date = new Date(Date.now() - 3 * 86400_000).toISOString();
    const d = new Database(path.join(t.dataDir, "bot.db"));
    const insert = d.prepare("INSERT INTO payments (chat_id, game_date, payer_id, payer_name, payer_profile, players, due, status, paid, note, file_type, file_token) VALUES (-1, ?, ?, ?, ?, ?, 350, ?, ?, ?, ?, ?)");
    try {
      insert.run(date, 2, "Рома", "Рома", '["Рома"]', "review", 100, "неполный чек", "file", "saved-token");
      insert.run(date, 3, "Борис", "Борис", '["Борис"]', "unpaid", 0, null, null, null);
    } finally { d.close(); }
    const row = () => t.query("SELECT * FROM payments WHERE chat_id = -1 AND payer_id = 2")[0];
    const events = () => t.query("SELECT * FROM payment_events ORDER BY id");
    await t.say(1, "/оплатил 1", { chat: -1 });
    t.ok(/свежий список/.test(t.all(-1).pop().text) && row().status === "review", "без списка номер не применяется");
    await t.say(1, "/должники", { chat: -1 });
    await t.say(1, "/оплатил 1 99", { chat: -1 });
    t.ok(/Нет номера 99/.test(t.all(-1).pop().text) && events().length === 0 && row().paid === 100,
      "если один номер ошибочный, ничего из команды не меняется");
    await t.say(1, "/оплатил 1", { dm: true });
    t.ok(/свежий список/.test(t.all(dmOf(1)).pop().text) && row().status === "review", "номер из группы не применяется в личке");
    await t.stopBot();
    await t.startBot();
    await t.say(1, "/оплатил 1", { chat: -1 });
    t.ok(/свежий список/.test(t.all(-1).pop().text) && row().status === "review", "после рестарта старый номер недействителен");
    await t.say(1, "/должники", { chat: -1 });
    const changed = new Database(path.join(t.dataDir, "bot.db"));
    try {
      changed.prepare("UPDATE payments SET updated_at = ? WHERE chat_id = -1 AND payer_id = 2").run(Date.now());
    } finally { changed.close(); }
    await t.say(1, "/оплатил 1", { chat: -1 });
    t.ok(/Запись №1 изменилась/.test(t.all(-1).pop().text) && events().length === 0, "изменённая после показа запись не отмечается");
    await t.say(1, "/должники", { chat: -1 });
    await t.say(1, "/оплатил 1 1", { chat: -1 });
    const e = events()[0];
    t.ok(row().status === "manual" && e?.kind === "manual" && e?.actor_id === 1 && e?.before_paid === 100 &&
      events().length === 1 && t.all(-1).pop().text.includes("#" + e?.id),
      "одна отметка с автором, прежней суммой и стабильным номером");
    await t.say(1, "/оплатил 2", { chat: -1 });
    t.ok(/свежий список/.test(t.all(-1).pop().text) && events().length === 1, "после отметки нужно обновить список");
    await t.say(2, "/отменаоплаты " + e.id, { dm: true });
    t.ok(row().status === "manual" && events().length === 1, "не-админ чужую отметку не отменяет");
    await t.say(1, "/историяоплат", { dm: true });
    const history = t.all(dmOf(1)).pop().text;
    t.ok(history.includes("#" + e.id) && history.includes("отметка админа") && history.includes("админ 1") && !history.includes("saved-token"),
      "журнал виден админу в личке, без токена чека");
    const switchTo = async (label) => {
      await t.botStarted(1);
      await t.click(1, t.find(/Панель администратора/, dmOf(1)), "🔁 Чат", { dm: true });
      const choices = t.find(/Каким чатом управлять/, dmOf(1));
      await t.click(1, choices, label, { dm: true });
    };
    const firstChat = "Работяги";
    await switchTo("Лига");
    await t.say(1, "/историяоплат", { dm: true });
    t.ok(/нет событий/.test(t.all(dmOf(1)).pop().text), "в истории другого чата эта отметка не видна");
    await t.say(1, "/отменаоплаты #" + e.id, { dm: true });
    t.ok(row().status === "manual" && events().length === 1, "даже админ обоих чатов не может отменить отметку из другого выбранного чата");
    await switchTo(firstChat);
    await t.say(1, "/отменаоплаты #" + e.id, { dm: true });
    t.ok(row().status === "review" && row().paid === 100 && row().note === "неполный чек" && row().file_token === "saved-token" &&
      events()[1]?.undo_of === e.id, "отмена восстанавливает прежнее состояние, а чек не теряется");
    await t.say(1, "/отменаоплаты #" + e.id, { dm: true });
    t.ok(events().length === 2 && /Не могу отменить/.test(t.all(dmOf(1)).pop().text), "повторная отмена безопасна");
    await t.say(1, "/должники", { chat: -1 });
    t.ok(/Рома/.test(t.all(-1).pop().text) && /Борис/.test(t.all(-1).pop().text), "возвращённый долг снова показывается");
  },
};
