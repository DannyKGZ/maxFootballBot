module.exports = {
  name: "Отметка о выходе с упоминанием сохраняется после перезапуска и очистки MVP",
  async run(t) {
    await t.say(1, "/старт");
    for (const uid of [2, 3, 4, 5]) await t.say(uid, "+");
    await t.say(2, "-");
    const note = t.find(/^➖ Ruslan .*ушёл из записи/);
    t.ok(note?.format === "html" && note.text.includes('(@<a href="max://user/2">Ruslan</a>)'), "имя и нативное упоминание MAX", note?.text);
    t.ok(!t.lines(t.roster()).some((line) => line.includes("Ruslan")), "игрок больше не занимает место");
    await t.say(4, "+Гость");
    await t.say(4, "-Гость");
    const guest = t.find(/^➖ Гость убран из записи/);
    t.ok(guest && !guest.text.includes("max://user/"), "для гостя не подставляется аккаунт записавшего");
    await t.restartBot();
    await t.say(1, "/голосование");
    await t.click(4, t.find(/Голосование за MVP/), "Рома");
    await t.say(1, "/итоги");
    t.ok(!!t.find(/^🏆 MVP матча/) && !t.find(/Голосование за MVP/), "обычная очистка после голосования сработала");
    t.ok(t.find(/^➖ Ruslan .*ушёл из записи/)?.mid === note?.mid &&
      t.find(/^➖ Гость убран из записи/)?.mid === guest?.mid, "отметки о выходе остались с прежними ID");
  },
};
