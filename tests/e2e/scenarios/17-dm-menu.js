const { dmOf, GROUP } = require("../harness");

module.exports = {
  name: "Личка с ботом: приветствие и кнопки участника",
  async run(t) {
    const USER_MENU = "➕ Записаться|📋 Статус|🏆 Рейтинг MVP|✏️ Изменить имя|💳 Реквизиты|ℹ️ Инструкция|📬 Контакты";
    await t.botStarted(4);
    const menu = t.find(/^👋 Бот записи/, dmOf(4));
    t.ok(!!menu && t.buttons(menu).join("|") === USER_MENU, "участник открыл бота — приветствие с кнопками", menu && t.buttons(menu));
    await t.click(4, menu, "➕ Записаться", { dm: true });
    t.ok(t.toast().includes("Сейчас записи нет"), "записи нет — понятное уведомление");

    await t.say(1, "/старт");
    await t.click(4, menu, "➕ Записаться", { dm: true });
    t.ok(t.toast() === "✅ Вы записаны" && t.lines(t.roster()).join("|") === "1. Влад", "«Записаться» из лички — запись в общем чате", t.lines(t.roster()));
    t.ok(!t.buttons(menu).includes("➕ Записаться") && t.buttons(menu).includes("➖ Убрать себя"), "после записи кнопка меняется");
    t.ok(!t.find(/Хотите записать другого/, GROUP), "в общий чат лишних вопросов не уходит");

    await t.say(4, "+Друг Влада");
    await t.click(4, menu, "➖ Убрать себя", { dm: true });
    const firstPick = t.find(/Кого убрать из записи/, dmOf(4));
    t.ok(firstPick && t.buttons(firstPick).some(b => b === "➖ Влад"), "если записан сам и друг, сначала предлагает выбор");
    await t.click(4, firstPick, "➖ Влад", { dm: true });
    t.ok(t.lines(t.roster()).join("|") === "1. Друг Влада", "после выбора снимается только Влад");
    t.ok(!!t.find(/^➖ Влад \(@<a href="max:\/\/user\/4">Влад<\/a>\) ушёл из записи$/, GROUP), "в чате — кто ушёл");
    await t.say(4, "+Брат Влада");
    await t.click(4, menu, "➖ Убрать себя", { dm: true });
    const pick = t.find(/Кого убрать из записи\?/, dmOf(4));
    t.ok(pick && t.buttons(pick).join("|") === "➖ Друг Влада|➖ Брат Влада|Отмена", "сам не записан, записал двоих — выбор", pick && t.buttons(pick));
    await t.click(4, pick, "➖ Брат Влада", { dm: true });
    t.ok(t.toast() === "Убрано из записи: Брат Влада" && !t.find(/Кого убрать из записи\?/, dmOf(4)), "выбранный убран, вопрос удалён");

    await t.click(4, menu, "📋 Статус", { dm: true });
    const st = t.find(/^📋 (Игра |Записи нет)/, dmOf(4));
    t.ok(st && st.text.includes("Основа 1/") && t.buttons(st).join("|") === USER_MENU.replace("➕ Записаться", "➖ Убрать себя"), "«Статус» — в личку, с кнопками меню");
    await t.click(4, menu, "🏆 Рейтинг MVP", { dm: true });
    t.ok(!!t.find(/Рейтинг MVP/, dmOf(4)), "«Рейтинг MVP» — в личку");
    await t.click(4, menu, "ℹ️ Инструкция", { dm: true });
    t.ok(t.helpDm(4).startsWith("ℹ️ Как пользоваться"), "«Инструкция» — инструкция участника");
    t.ok(!t.all(GROUP).some((m) => /^(📋|🏆 Рейтинг|ℹ️|👋)/.test(m.text)), "ответы из лички не попадают в общий чат");

    await t.click(4, menu, "➖ Убрать себя", { dm: true });
    t.ok(t.lines(t.roster()).length === 0, "одна запись — убрана сразу");
  },
};
