const path = require("node:path");
const Database = require("better-sqlite3");
const { dmOf } = require("../harness");

module.exports = {
  name: "Единые реквизиты оплаты и PDF-чеков, смена номера между играми",
  env: { CHAT_IDS: "-1,-2", PAYMENT_DETAILS: "", PAYMENT_HOURS_BEFORE: "2", TICK_INTERVAL_MS: "300" },
  async run(t) {
    process.env.BOT_TOKEN = "test";
    const { recipientMatches, findAmount } = require("../../../dist/receiptLogic");
    const card = { kind: "card", number: "4111111111111111" };
    const phone = { kind: "phone", number: "79001112233" };
    t.ok(recipientMatches("Карта получателя\n4111 1111 1111 1111\nСумма 350 ₽", card)
      && !recipientMatches("Карта получателя 4111 **** **** 1111", card)
      && !recipientMatches("Карта отправителя 4111 1111 1111 1111", card),
    "проверяется полный номер карты получателя");
    t.ok(recipientMatches("Телефон получателя +7 (900)\n111-22-33\nПолучатель Мария П.", phone)
      && !recipientMatches("Телефон отправителя +7 (900) 111-22-33\nПолучатель Мария П.", phone),
    "телефон переносится на другую строку, телефон отправителя не засчитывается");
    t.ok(findAmount("Сумма перевода\n350 RUR") === 350, "сумма в чеке с обозначением RUR читается");

    await t.say(3, "/реквизиты +7 900 111-22-33", { chat: -2 });
    t.ok(!!t.find(/Только для админов/, -2), "номер может сохранить только админ");
    await t.say(1, "/реквизиты 1234", { chat: -2 });
    t.ok(!t.query("SELECT 1 FROM meta WHERE key LIKE 'payment_destination:%'").length, "неполный номер не сохранён");
    await t.say(1, "/реквизиты +7 (900) 111-22-33 | Т-Банк, Мария П.", { chat: -2 });
    await t.say(1, "/оплата 350", { chat: -2 });
    t.ok(!!t.find(/Реквизиты сохранены.*2233/, -2) && !!t.find(/350 ₽ с игрока/, -2)
      && t.query("SELECT count(*) AS n FROM meta WHERE key LIKE 'payment_destination:%'")[0].n === 1,
    "реквизиты и отдельная сумма сохранены только в выбранном чате");

    const seedGame = async (id, offset) => {
      await t.stopBot();
      const session = {
        chatId: -2, date: new Date(Date.now() + offset).toISOString(), createdAt: Date.now(), messageId: null,
        players: [{ userId: id, displayName: "Игрок", profileName: "Игрок", isReserve: false, joinedAt: 0 }],
      };
      const db = new Database(path.join(t.dataDir, "bot.db"));
      db.prepare("INSERT OR REPLACE INTO sessions (chat_id, data) VALUES (?, ?)").run(-2, JSON.stringify(session));
      db.close();
      await t.startBot();
      await t.waitFor(() => t.query("SELECT 1 FROM meta WHERE key = ?", `pay_msg:-2:${session.date}`).length > 0);
      return session.date;
    };
    const before = await seedGame(2, 90 * 60_000);
    const oldPayment = t.find(/^💰 Оплата за игру/, -2);
    t.ok(oldPayment?.text.includes("📱 По телефону +7 900 111-22-33 · Т-Банк, Мария П.")
      && t.buttons(oldPayment).includes("💳 Реквизиты"), "номер, подпись и кнопка показаны под оплатой");
    t.mock.state.chatMembers = { "-1": [2], "-2": [1, 2, 3] };
    const privateAction = { dm: true };
    await t.botStarted(3);
    await t.click(3, t.find(/^Чат: Лига/, dmOf(3)), "💳 Реквизиты", privateAction);
    const memberView = t.find(/^💳 Реквизиты/, dmOf(3));
    t.ok(memberView?.text.includes("+7 900 111-22-33") && t.buttons(memberView).length === 0, "участник видит актуальный номер, замена доступна админу");

    await t.botStarted(1);
    await t.click(1, t.find(/^⚙️ Панель администратора/, dmOf(1)), "💳 Оплата", privateAction);
    await t.click(1, t.find(/^⚙️ Панель администратора/, dmOf(1)), "💳 Реквизиты", privateAction);
    const adminView = t.find(/^💳 Реквизиты/, dmOf(1));
    await t.click(3, adminView, "✏️ Заменить", privateAction);
    t.ok(/Только для админов/.test(t.toast()), "права администратора проверяются при нажатии кнопки замены");
    await t.click(1, adminView, "✏️ Заменить", privateAction);
    const prompt = () => t.find(/^✏️ Новые реквизиты/, dmOf(1));
    await t.click(1, prompt(), "Отмена", privateAction);
    t.ok(t.toast() === "Замена отменена" && !t.query("SELECT 1 FROM pending_actions").length, "замену можно отменить");
    await t.click(1, adminView, "✏️ Заменить", privateAction);
    await t.say(1, "1234", privateAction);
    t.ok(t.query("SELECT 1 FROM pending_actions").length === 1 && !!t.find(/^Укажите телефон/, dmOf(1)),
      "при неполном номере бот просит повторить ввод");
    await t.restartBot();
    await t.say(1, "4111 1111 1111 1111 | Т-Банк, Мария П.", privateAction);
    t.ok(!!t.find(/^✅ Реквизиты сохранены.*1111/, dmOf(1)) && !t.query("SELECT 1 FROM pending_actions").length,
      "кнопка завершает замену номера в выбранном чате даже после перезапуска");
    await t.click(2, oldPayment, "💳 Реквизиты", { chat: -2 });
    t.ok(t.toast().includes("+7 900 111-22-33"), "кнопка под старой оплатой показывает закреплённый за игрой телефон");
    await t.sendFile(2, "receipt-350.pdf", "file", { chat: -2 });
    t.ok(t.query("SELECT status FROM payments WHERE game_date = ?", before)[0]?.status === "paid"
      && t.mock.messages.get(oldPayment.mid).text.includes("📱 По телефону +7 900")
      && t.buttons(t.mock.messages.get(oldPayment.mid)).includes("💳 Реквизиты"),
    "после смены номера PDF предыдущей игры проверяется по опубликованному телефону");

    const after = await seedGame(3, 95 * 60_000);
    t.ok(t.find(/^💰 Оплата за игру/, -2)?.text.includes("💳 На карту 4111 1111 1111 1111"),
      "новая игра показывает карту");
    await t.sendFile(3, "receipt-350-b.pdf", "file", { chat: -2 });
    t.ok(t.query("SELECT status, note FROM payments WHERE game_date = ?", after)[0]?.note === "получатель не совпадает",
      "старый телефон в чеке новой игры уходит на ручную проверку");
    await t.say(1, "/чеки выкл", { chat: -2 });
    await t.say(1, "/чеки вкл", { chat: -2 });
    t.ok(!!t.find(/^📄 Проверка чеков включена/, -2), "проверка по новым реквизитам управляется /чеки");
  },
};
