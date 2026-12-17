const { dmOf } = require("../harness");
const dm = { dm: true };

module.exports = {
  name: "Одна запись для текста и кнопок, устаревший выбор не снимает друга",
  async run(t) {
    await t.say(1, "/старт");
    await t.say(2, "+");
    await t.botStarted(2);
    const menu = t.find(/Бот записи/, dmOf(2));
    t.ok(t.buttons(menu).includes("➖ Убрать себя") && !t.buttons(menu).includes("➕ Записаться"),
      "групповая команда и кнопка в личке проверяют одну запись");
    await t.click(2, t.roster(), "➖ Убрать себя");
    t.ok(t.lines(t.roster()).length === 0, "групповая кнопка освобождает место");
    await t.botStarted(2);
    const fresh = t.find(/Бот записи/, dmOf(2));
    await t.click(2, fresh, "➕ Записаться", dm);
    t.ok(t.toast() === "✅ Вы записаны" && t.lines(t.roster()).length === 1,
      "кнопка в личке возвращает игрока в тот же список");
    await t.say(2, "-");
    await t.say(2, "+Друг +Гость");
    await t.click(2, fresh, "➖ Убрать себя", dm);
    const choose = t.find(/Кого убрать из записи/, dmOf(2));
    await t.say(2, "-Друг");
    await t.click(2, choose, "➖ Друг", dm);
    t.ok(/Не удалось/.test(t.toast()) && t.lines(t.roster()).join("|") === "1. Гость",
      "старый выбор не снимает оставшегося игрока");
  },
};
