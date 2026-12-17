const path = require("node:path");
const Database = require("better-sqlite3");

module.exports = {
  name: "Постоянный ID: старая оплата и голосование переживают миграцию и рестарт",
  env: { CHAT_IDS: "-1,-2", PAYMENT_DETAILS: "" },
  async run(t) {
    await t.stopBot();
    const date = new Date(Date.now() - 3 * 3600000).toISOString();
    const snapshot = { payer: '["Рома"]', status: "manual", amount: 350, note: "история" };
    const game = chatId => ({
      chatId, date, createdAt: 12345, messageId: null, players: [], notified: ["pay-1"], closedAt: Date.now(),
    });
    const vote = { chatId: -1, gameDate: date, candidates: [], creditsByVoter: {}, voterNames: {},
      votes: [], messageId: null, rosterMessageId: null, createdAt: Date.now() };
    const d = new Database(path.join(t.dataDir, "bot.db"));
    try {
      // Re-create only the previous release's game-link schema in this temporary database.
      for (const table of ["payments", "game_payment_methods", "game_payment_destinations"]) {
        d.exec("DROP INDEX " + table + "_by_game");
        d.exec("ALTER TABLE " + table + " DROP COLUMN game_id");
      }
      d.exec("DROP TABLE football_games");
      const sess = d.prepare("INSERT OR REPLACE INTO sessions (chat_id, data) VALUES (?, ?)");
      sess.run(-1, JSON.stringify(game(-1)));
      sess.run(-2, JSON.stringify(game(-2)));
      d.prepare("INSERT OR REPLACE INTO votes (chat_id,data) VALUES (-1, ?)").run(JSON.stringify(vote));
      const pay = d.prepare("INSERT INTO payments (chat_id,game_date,payer_id,payer_name,payer_profile,players,due,paid,status,note) VALUES (?,?,2,'Рома','Рома',?,350,350,'manual','история')");
      pay.run(-1, date, snapshot.payer);
      pay.run(-2, date, snapshot.payer);
      d.prepare("INSERT INTO game_payment_methods (chat_id,game_date,method) VALUES (-1,?,'cash')").run(date);
      d.prepare("INSERT INTO game_payment_destinations (chat_id,game_date,destination) VALUES (-2,?,?)").run(date, '{"kind":"phone","number":"79000000000","label":"test"}');
    } finally { d.close(); }
    const session = chat => JSON.parse(t.query("SELECT data FROM sessions WHERE chat_id = ?", chat)[0].data);
    const payments = () => t.query("SELECT id,chat_id,game_id,game_date,paid,status,note FROM payments ORDER BY chat_id");
    const reg = () => t.query("SELECT id,chat_id,original_date,scheduled_at FROM football_games ORDER BY chat_id");
    await t.startBot();
    const a = session(-1), b = session(-2);
    t.ok(Number.isInteger(a.gameId) && Number.isInteger(b.gameId) && a.gameId !== b.gameId, "одинаковое время в двух чатах не объединяет игры");
    t.ok(payments().every(p => p.game_id === session(p.chat_id).gameId &&
      p.game_date === date && p.paid === snapshot.amount && p.status === snapshot.status && p.note === snapshot.note),
      "старые оплаты привязаны к ID без изменения сумм, дат и статусов");
    t.ok(JSON.parse(t.query("SELECT data FROM votes WHERE chat_id = -1")[0].data).gameId === a.gameId,
      "старое голосование привязано к ID активной игры");
    t.ok(t.query("SELECT game_id,method FROM game_payment_methods WHERE chat_id = -1")[0]?.game_id === a.gameId &&
      t.query("SELECT game_id FROM game_payment_destinations WHERE chat_id = -2")[0]?.game_id === b.gameId,
      "наличные и реквизиты привязаны в пределах своих чатов");
    t.ok(a.notified.join() === "pay-1", "отправленные напоминания не сбрасываются");
    const before = JSON.stringify([reg(), payments()]);
    await t.stopBot();
    await t.startBot();
    t.ok(before === JSON.stringify([reg(), payments()]) && session(-1).gameId === a.gameId, "повторный старт не дублирует игры или оплаты");
  },
};
