const path = require("node:path");
const Database = require("better-sqlite3");

module.exports = {
  name: "Должники за текущий и прошлые месяцы: один список и сквозные номера",
  env: { CHAT_IDS: "-1,-2", PAYMENT_DETAILS: "" },
  async run(t) {
    await t.say(1, "/оплата наличными");
    const now = new Date();
    const date = (delta) => new Date(now.getFullYear(), now.getMonth() + delta, 10, 12).toISOString();
    const month = (delta) => new Intl.DateTimeFormat("ru-RU", { month: "long" }).format(new Date(date(delta)));
    const db = new Database(path.join(t.dataDir, "bot.db"));
    try {
      const insert = db.prepare("INSERT INTO payments (chat_id, game_date, payer_id, payer_name, payer_profile, players, due, status, paid) VALUES (?, ?, ?, ?, ?, ?, 350, ?, ?)");
      for (const [chat, delta, id, name, status, paid] of [
        [-1, -1, 2, "Прошлый", "unpaid", 0],
        [-1, 0, 3, "Текущий", "unpaid", 0],
        [-1, -1, 4, "Оплаченный", "manual", 350],
        [-1, 1, 5, "Будущий", "unpaid", 0],
        [-2, 0, 6, "Другой чат", "unpaid", 0],
      ]) insert.run(chat, date(delta), id, name, name, JSON.stringify([name]), status, paid);
    } finally { db.close(); }
    await t.say(1, "/должники", { chat: -1 });
    const text = t.all(-1).pop().text;
    t.ok(text.toLowerCase().includes(month(-1)) && text.toLowerCase().includes(month(0)), "оба месяца отдельными разделами", text);
    t.ok(/1\. Прошлый[\s\S]+2\. Текущий/.test(text) && !/Оплаченный|Будущий|Другой чат/.test(text),
      "сквозные номера без оплаченных, будущих и другого чата", text);
    await t.say(1, "/оплатил 2", { chat: -1 });
    const statuses = t.query("SELECT payer_id, status FROM payments WHERE chat_id = -1 ORDER BY payer_id");
    t.ok(statuses[0].status === "unpaid" && statuses[1].status === "manual", "номер 2 отмечает только показанную запись", statuses);
    await t.say(1, "/должники " + month(-1), { chat: -1 });
    t.ok(/1\. Прошлый/.test(t.all(-1).pop().text), "по-прежнему можно запросить только один месяц");
    await t.say(1, "/должники все", { chat: -1 });
    t.ok(/2\. Будущий/.test(t.all(-1).pop().text), "явное «все» сохраняет полный диапазон");
  },
};
