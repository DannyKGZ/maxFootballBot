const path = require("node:path");
const Database = require("better-sqlite3");
const { dmOf } = require("../harness");

module.exports = {
  name: "Отключение MVP по чату, закрытие активного голосования и повторное включение",
  env: { CHAT_IDS: "-1,-2", VOTE_AUTO_START_MINUTES: "0.01", TICK_INTERVAL_MS: "250" },
  async run(t) {
    const active = chat => t.query("SELECT 1 FROM votes WHERE chat_id = ?", chat).length === 1;
    await t.say(1, "/старт");
    await t.say(2, "+");
    await t.say(3, "+");
    await t.say(1, "/голосование");
    await t.click(2, t.find(/^🏆 Голосование/), "Рома");
    const liveVote = t.find(/^🏆 Голосование/);
    const staleVote = structuredClone(liveVote);
    await t.say(3, "/голосование выкл");
    t.ok(active(-1) && !!t.find(/Только для админов/), "участник не может отключить MVP");

    await t.say(1, "/голосование выкл", { dm: true });
    t.ok(!active(-1) && t.buttons(t.mock.messages.get(liveVote.mid)).length === 0
      && !!t.find(/закрыто без подсчёта/, dmOf(1)) && t.mvpCount("Рома") === 0,
    "админ отключает MVP из лички, активный голос снимается без начисления рейтинга");
    await t.click(2, staleVote, "Рома");
    t.ok(/уже завершено/.test(t.toast()) && !active(-1), "старые кнопки больше не принимают голоса");
    await t.say(1, "/голосование");
    await t.say(2, "/голос");
    await t.say(1, "/итоги");
    t.ok(t.count(/Голосование за MVP выключено/) >= 4 && !active(-1) && !t.find(/^🏆 MVP матча/),
      "при выключенном MVP команды не открывают голосование и не начисляют результат");

    await t.say(1, "/манишкаНосец вкл");
    await t.stopBot();
    const db = new Database(path.join(t.dataDir, "bot.db"));
    const date = new Date(Date.now() - 10_000).toISOString();
    const players = ["Ruslan", "Рома"].map((displayName, i) => ({
      userId: i + 2, displayName, profileName: displayName, joinedAt: 0, isReserve: false,
    }));
    const insert = db.prepare("INSERT OR REPLACE INTO sessions (chat_id, data) VALUES (?, ?)");
    for (const chatId of [-1, -2]) insert.run(chatId, JSON.stringify({ chatId, date, players, createdAt: 0, messageId: null }));
    db.close();
    await t.startBot();
    await t.waitFor(() => active(-2) && !!t.find(/^👕 Кто забрал манишки/));
    t.ok(!active(-1) && active(-2) && !t.find(/^🏆 Голосование/),
      "после рестарта автоголосование отключено только в этом чате, кнопка манишек доступна");
    await t.say(1, "/голосование вкл");
    await t.say(1, "/голосование");
    t.ok(active(-1) && !!t.find(/^🏆 Голосование/), "после включения админ снова может запустить голосование");
  },
};
