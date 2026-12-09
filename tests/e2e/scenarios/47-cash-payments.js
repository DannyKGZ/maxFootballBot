const path = require("node:path");
const Database = require("better-sqlite3");
const { dmOf } = require("../harness");

module.exports = {
  name: "Наличные по чату, возврат к переводу и учёт оплаты по каждой игре",
  env: { CHAT_IDS: "-1,-2", PAYMENT_DETAILS: "", PAYMENT_HOURS_BEFORE: "2", TICK_INTERVAL_MS: "250" },
  async run(t) {
    const opts = chat => t.query("SELECT value FROM meta WHERE key = ?", `chat_opts:${chat}`)[0].value;
    const destination = () => t.query("SELECT value FROM meta WHERE key = 'payment_destination:-1'")[0]?.value;
    const ledger = date => t.query("SELECT status FROM payments WHERE chat_id = -1 AND game_date = ?", date)[0]?.status;
    const view = () => t.find(/^💰 Оплата за игру/);
    const seedGame = async (id, name, minutes) => {
      await t.stopBot();
      const date = new Date(Date.now() + minutes * 60_000).toISOString();
      const session = {
        chatId: -1, date, createdAt: Date.now(), messageId: null,
        players: [{ userId: id, displayName: name, profileName: name, isReserve: false, joinedAt: 0 }],
      };
      const db = new Database(path.join(t.dataDir, "bot.db"));
      db.prepare("INSERT OR REPLACE INTO sessions (chat_id, data) VALUES (-1, ?)").run(JSON.stringify(session));
      db.close();
      await t.startBot();
      await t.waitFor(() => t.query("SELECT 1 FROM meta WHERE key = ?", `pay_msg:-1:${date}`).length > 0);
      return date;
    };

    await t.say(1, "/реквизиты +7 (900) 111-22-33 | Т-Банк, Мария П.");
    await t.say(1, "/оплата 350");
    const original = destination();
    const otherChat = opts(-2);
    const transferGame = await seedGame(2, "Ruslan", 90);
    const transferMessage = view().mid;
    await t.say(2, "/оплата наличными");
    t.ok(!JSON.parse(opts(-1)).cashPayment && !!t.find(/Только для админов/), "способ оплаты меняет администратор");
    await t.say(1, "/оплата наличными");
    t.ok(JSON.parse(opts(-1)).cashPayment === true && opts(-2) === otherChat && destination() === original,
      "команда включает наличные только в своём чате и сохраняет реквизиты перевода");
    await t.click(2, t.mock.messages.get(transferMessage), "💳 Реквизиты");
    t.ok(t.toast().includes("+7 900 111-22-33"), "у открытого перевода сохраняется исходный номер");
    await t.sendFile(2, "receipt-350.pdf", "file", { chat: -1 });
    t.ok(ledger(transferGame) === "paid", "старый перевод можно подтвердить PDF после переключения на наличные");

    const cashGame = await seedGame(3, "Рома", 95);
    const cashMessage = view();
    t.ok(cashMessage.text.includes("💵 Оплата наличными") && !cashMessage.text.includes("+7")
      && !cashMessage.text.includes("PDF") && t.buttons(cashMessage).includes("💵 Наличные"),
    "новая оплата наличными показывает сумму и способ без реквизитов и запроса PDF");
    await t.sendFile(3, "receipt-350-b.pdf");
    t.ok(ledger(cashGame) === "unpaid" && !!t.find(/оплату отметит администратор/i, dmOf(3)), "PDF не засчитывается за наличные");
    await t.say(1, "/оплата переводом");
    await t.click(3, cashMessage, "💵 Наличные");
    t.ok(t.toast().includes("Оплата наличными"), "открытая игра сохраняет наличные после возврата к переводам");
    await t.say(1, "/должники все");
    t.ok(!!t.find(/1\. Рома/, -1), "наличные остаются в списке учёта после смены способа оплаты");
    await t.say(1, "/оплатил 1");
    t.ok(ledger(cashGame) === "manual" && t.mock.messages.get(cashMessage.mid).text.includes("Оплатили 1 из 1"),
      "админ отмечает наличные, после чего список обновляется");
    await seedGame(4, "Влад", 100);
    t.ok(view().text.includes("+7 900 111-22-33") && opts(-2) === otherChat,
      "следующая оплата снова показывает сохранённый номер, второй чат остался как был");
  },
};
