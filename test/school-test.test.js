const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { BotConstructor } = require("../bot-constructor");
const { getBillingSettings } = require("../billing");
const { BOT_TYPES } = require("../bots/generated-file");
const registerSchoolTest = require("../bots/school-test");
const { createCertificate } = require("../bots/school-test/certificate");
const { readQuestions } = require("../bots/school-test/gemini");
const { cleanName } = require("../bots/school-test/stamp");
const { BUILT_IN, GRADES, SUBJECTS, answerIsWrong, parseQuestions, questionKey } = require("../bots/school-test/questions");

const { normalizeName } = registerSchoolTest;
const OWNER = 500;
const PUPIL = 7;

const read = (doc, key) => key.split(".").reduce((value, part) => value?.[part], doc);
function write(doc, key, value) {
  const parts = key.split(".");
  const last = parts.pop();
  const target = parts.reduce((item, part) => (item[part] ||= {}), doc);
  if (value === undefined) delete target[last];
  else target[last] = value;
}

function fakeCollection() {
  const docs = [];
  const list = (filter = {}) => docs.filter((doc) => Object.entries(filter).every(([key, cond]) => {
    const value = read(doc, key);
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$in" in cond) return cond.$in.includes(value);
      if ("$ne" in cond) return (value ?? null) !== cond.$ne;
      return value >= cond.$gte;
    }
    return value === cond;
  }));
  const apply = (filter, update, upsert) => {
    let doc = list(filter)[0];
    if (!doc) {
      if (!upsert) return null;
      doc = { _id: filter._id, ...update.$setOnInsert };
      docs.push(doc);
    }
    for (const [key, value] of Object.entries(update.$set || {})) write(doc, key, structuredClone(value));
    for (const key of Object.keys(update.$unset || {})) write(doc, key, undefined);
    for (const [key, n] of Object.entries(update.$inc || {})) write(doc, key, (read(doc, key) || 0) + n);
    for (const [key, value] of Object.entries(update.$addToSet || {})) {
      write(doc, key, [...new Set([...(read(doc, key) || []), value])]);
    }
    return doc;
  };
  return {
    docs,
    findOne: async (filter) => structuredClone(list(filter)[0] || null),
    countDocuments: async (filter) => list(filter).length,
    find(filter) {
      let result = list(filter);
      return {
        sort(spec) {
          const [[key, dir]] = Object.entries(spec);
          result = [...result].sort((a, b) => (a[key] - b[key]) * dir);
          return this;
        },
        skip(n) { result = result.slice(n); return this; },
        limit(n) { result = result.slice(0, n); return this; },
        toArray: async () => structuredClone(result),
        async* [Symbol.asyncIterator]() { yield* structuredClone(result); },
      };
    },
    updateOne: async (filter, update, options = {}) => ({ modifiedCount: apply(filter, update, options.upsert) ? 1 : 0 }),
    findOneAndUpdate: async (filter, update, options) => structuredClone(apply(filter, update, options.upsert)),
    insertOne: async (doc) => {
      if (docs.some((item) => item._id === doc._id)) throw Object.assign(new Error("duplicate"), { code: 11000 });
      docs.push(structuredClone(doc));
    },
    updateMany: async (filter, update) => { for (const doc of list(filter)) Object.assign(doc, update.$set); },
    deleteMany: async (filter) => { for (const doc of list(filter)) docs.splice(docs.indexOf(doc), 1); },
    insertMany: async (items) => { docs.push(...structuredClone(items)); },
    deleteOne: async (filter) => { docs.splice(docs.indexOf(list(filter)[0]), 1); },
    createIndex: async () => {},
  };
}

const KEY = "AIzaSyTestKey_1234567890abcdef";

/** Gemini o'rnida: har so'rovda yangi savollar, ikkinchi so'rovda ularning yechimi. */
function fakeGemini({ status = 200, wrongAnswers = 0 } = {}) {
  const requests = [];
  let serial = 0;
  const reply = (body, code = 200) => ({ ok: code === 200, status: code, headers: new Headers(), json: async () => body });
  const fetchImpl = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url, key: init.headers["x-goog-api-key"], body });
    if (!body) return reply({ models: [] });
    if (status !== 200) return reply({ error: { message: "xato", status: "RESOURCE_EXHAUSTED" } }, status);
    const prompt = body.contents[0].parts[0].text;
    const data = prompt.startsWith("O'zbekiston")
      ? Array.from({ length: 30 }, () => {
          serial++;
          return { question: `AI savol ${serial}`, correct: `to'g'ri ${serial}`, wrong: ["bir", "ikki", "uch"] };
        })
      : prompt.split("\n\n").slice(1).map((block, i) => ({
          number: i + 1,
          option: i < wrongAnswers ? 0 : block.split("\n").findIndex((line) => line.includes("to'g'ri")),
        }));
    return reply({ candidates: [{ content: { parts: [{ text: JSON.stringify(data) }] } }] });
  };
  return { fetchImpl, requests };
}

function setup(gemini = fakeGemini()) {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const calls = [];
  const inline = { enabled: true };
  bot.api = async (method, payload) => {
    calls.push({ method, ...payload });
    if (method === "getMe") return { first_name: "Alobaho", supports_inline_queries: inline.enabled };
    return { message_id: calls.length };
  };
  bot.sendPhoto = async (chatId, image, filename, options) => { calls.push({ method: "photo", chatId, image, filename, ...options });
    return { photo: [{ file_id: "small" }, { file_id: "big" }] };
  };
  bot.sendDocument = async (chatId, file, filename, options) => { calls.push({ method: "document", chatId, file, filename, ...options }); };
  const db = {
    SchoolUsers: fakeCollection(),
    SchoolResults: fakeCollection(),
    SchoolQuestions: fakeCollection(),
    SchoolSettings: fakeCollection(),
    SchoolUsed: fakeCollection(),
    AiKeys: fakeCollection(),
  };
  const controls = registerSchoolTest(bot, { doc: { _id: 1, ownerId: OWNER, username: "maktab_test_bot" }, ...db,
    fetchImpl: gemini.fetchImpl,
    encryptSecret: (value) => `enc:${value}`,
    decryptSecret: (value) => value.slice(4),
  });
  const addKey = async () => {
    await press("sta:keyadd", OWNER);
    await say(KEY, OWNER);
  };
  const chat = (id) => ({ id, type: "private" });
  const say = (text, id = PUPIL) =>
    bot.processUpdate({ message: { message_id: 1, from: { id }, chat: chat(id), text } });
  const press = (data, id = PUPIL) =>
    bot.processUpdate({ callback_query: { id: "cb", from: { id }, message: { message_id: 9, chat: chat(id) }, data } });
  const pages = () => calls.filter((call) => ["sendMessage", "editMessageText"].includes(call.method));
  const last = () => pages().at(-1);
  const session = () => db.SchoolUsers.docs[0].session;
  const answer = async (right) => {
    const { id, index, items } = session();
    await press(`st:a:${id}:${index}:${right ? items[index].correct : (items[index].correct + 1) % items[index].options.length}`);
  };
  return { inline, bot, calls, db, controls, say, press, last, session, answer, addKey };
}

async function begin(app) {
  await app.press("st:start:2:math");
  await app.say("aliyev vali");
}

test("school-test bot type is registered with a price", () => {
  assert.equal(BOT_TYPES["school-test"].module, "school-test");
  assert.equal(getBillingSettings({}).prices["school-test"].enabled, true);
});

test("question bank covers every grade and subject without duplicates", () => {
  for (const grade of GRADES) {
    for (const subject of Object.keys(SUBJECTS)) {
      const set = BUILT_IN.filter((q) => q.grade === grade && q.subject === subject);
      assert.equal(set.length, 25, `${grade} ${subject}`);
    }
  }
  assert.equal(new Set(BUILT_IN.map((q) => q._id)).size, BUILT_IN.length);
  assert.equal(new Set(BUILT_IN.map(questionKey)).size, BUILT_IN.length);
  for (const q of BUILT_IN) {
    assert.equal(q.options.length, 4, q.text);
    assert.equal(new Set(q.options).size, 4, q.text);
    assert.ok(q.options.every((option) => option && option.length <= 80), q.text);
  }
});

test("arithmetic questions have the right answer", () => {
  for (const q of BUILT_IN.filter((item) => item.subject === "math")) assert.equal(answerIsWrong(q.text, q.options[0]), false, q.text);
  assert.equal(answerIsWrong("12 + 7 = ?", "18"), true);
  assert.equal(answerIsWrong("8000 − 3625 = ?", "4 375"), false);
});

test("names are normalized for the certificate", () => {
  assert.equal(normalizeName("  g`ulomova   o‘g‘iloy "), "G'ulomova O'g'iloy");
  assert.equal(normalizeName("ғуломова ўғилой"), "Ғуломова Ўғилой");
  for (const bad of ["Vali", "Ali 2", "=HYPER LINK(1)", "", "a;b c;d"]) assert.equal(normalizeName(bad), null, bad);
});

test("pupil enters a name, passes the test and gets a certificate", async () => {
  const app = setup();
  await app.say("/start");
  assert.equal(app.last().reply_markup.inline_keyboard.flat().filter((b) => /^st:grade/.test(b.callback_data)).length, 4);
  await app.press("st:start:2:math");
  assert.match(app.last().text, /ism va familiyasini/);
  await app.say("Vali");
  assert.match(app.last().text, /to'liq/);
  await app.say("aliyev vali");
  assert.match(app.last().text, /1\/10-savol/);

  const first = app.session();
  const correct = first.items[0].correct;
  await app.answer(true);
  await app.press(`st:a:${first.id}:0:${correct}`); // ikki marta bosish hisoblanmaydi
  assert.equal(app.session().index, 1);
  for (let i = 1; i < 10; i++) await app.answer(i !== 5);

  const [result] = app.db.SchoolResults.docs;
  assert.deepEqual(
    [result.name, result.correct, result.percent, result.passed, result.certificate],
    ["Aliyev Vali", 9, 90, true, "BT-2627-00001"],
  );
  assert.equal(app.session(), undefined);
  const photo = app.calls.find((call) => call.method === "photo");
  assert.equal((await sharp(photo.image).metadata()).width, 1600);
  assert.ok(photo.image.length < 250_000, `${photo.image.length} bayt`);
  await app.press("st:cert:BT-2627-00001"); // qayta chizilmaydi, saqlangan rasm ketadi
  assert.equal(app.calls.filter((call) => call.method === "photo").length, 1);
  assert.equal(app.calls.find((call) => call.method === "sendPhoto").photo, "big");

  await app.press("st:file:BT-2627-00001");
  assert.equal(app.calls.at(-1).method, "document");
  assert.equal((await sharp(app.calls.at(-1).file).metadata()).width, 2480);
  await app.press("st:file:BT-2627-00001", 8); // birovning sertifikati berilmaydi
  assert.equal(app.calls.filter((call) => call.method === "document").length, 1);
});

test("a low score gives no certificate", async () => {
  const app = setup();
  await begin(app);
  for (let i = 0; i < 10; i++) await app.answer(i < 5);
  assert.equal(app.db.SchoolResults.docs[0].certificate, null);
  assert.match(app.last().text, /kamida 60%/);
  assert.ok(app.last().text.length < 4096);
  assert.equal(app.calls.some((call) => call.method === "photo"), false);
});

test("an interrupted test can be resumed", async () => {
  const app = setup();
  await begin(app);
  await app.answer(true);
  await app.say("/start");
  assert.equal(app.last().reply_markup.inline_keyboard[0][0].callback_data, "st:resume");
  await app.press("st:resume");
  assert.match(app.last().text, /2\/10-savol/);
});

test("admin panel is closed to pupils", async () => {
  const app = setup();
  await app.press("sta:home");
  assert.equal(app.calls.length, 1);
  assert.match(app.calls[0].text, /faqat bot egasi/);
});

test("owner adds, hides, restores and deletes questions", async () => {
  const app = setup();
  await app.press("sta:add:1:math", OWNER);
  await app.say("1 + 1 = ?\n+2\n-3\n\nXato savol\n-1", OWNER);
  assert.match(app.last().text, /Qo'shildi: 1 ta[\s\S]*2-savol/);
  const [custom] = app.db.SchoolQuestions.docs;
  assert.deepEqual([custom.grade, custom.subject, custom.options], [1, "math", ["2", "3"]]);

  await app.press("sta:list:1:math:0", OWNER);
  const list = app.last();
  assert.match(list.text, /26 ta/);
  assert.ok(list.reply_markup.inline_keyboard.flat().every((b) => Buffer.byteLength(b.callback_data) <= 64));
  await app.press(`sta:del:${custom._id}:0`, OWNER);
  assert.equal(app.db.SchoolQuestions.docs.length, 1, "avval tasdiq so'raladi");
  await app.press(`sta:delyes:${custom._id}:0`, OWNER);
  assert.equal(app.db.SchoolQuestions.docs.length, 0);

  const builtIn = BUILT_IN.find((q) => q.grade === 1 && q.subject === "math");
  await app.press(`sta:del:${builtIn._id}:0`, OWNER);
  assert.match(app.last().text, /24 ta/);
  await app.press("sta:restore", OWNER);
  await app.press("sta:list:1:math:0", OWNER);
  assert.match(app.last().text, /25 ta/);
});

test("owner settings, certificate search and CSV work", async () => {
  const app = setup();
  await app.press("sta:count:5", OWNER);
  await app.press("sta:pass:0", OWNER);
  await app.press("sta:org", OWNER);
  await app.say("12-maktab", OWNER);
  assert.match(app.last().text, /5 ta[\s\S]*hammaga[\s\S]*12-maktab/);

  await app.press("st:start:4:uzbek");
  await app.say("Karimova Lola");
  for (let i = 0; i < 5; i++) await app.answer(false);
  assert.equal(app.db.SchoolResults.docs[0].certificate, "BT-2627-00001");

  await app.press("sta:find", OWNER);
  await app.say("bt-2627-99999", OWNER);
  assert.match(app.last().text, /berilmagan/);
  await app.say("bt-2627-00001", OWNER);
  assert.match(app.last().text, /haqiqiy[\s\S]*Karimova Lola/);
  await app.press("sta:csv", OWNER);
  assert.match(app.calls.at(-1).file.toString("utf8"), /Karimova Lola;4;Ona tili;0;5;0;BT-2627-00001/);
  for (const page of ["home", "results:0", "questions", "settings"]) await app.press(`sta:${page}`, OWNER);
  await app.press("sta:sample", OWNER);
  assert.equal(app.calls.at(-1).filename, "namuna.jpg");
});

test("question parser reports bad blocks", () => {
  const { questions, errors } = parseQuestions("A?\r\n+1\r\n-2\r\n\r\nB?\r\n+1\r\n+2\r\n\r\nC?\r\n+x\r\n-X");
  assert.deepEqual(questions, [{ text: "A?", options: ["1", "2"] }]);
  assert.equal(errors.length, 2);
});

test("certificate fits a very long name", async () => {
  const image = await createCertificate({
    name: "Abdurahmonova-Muhammadjonova Gulchehraxon Qizi", grade: 1, subject: "ingliz tili", schoolYear: "2026–2027",
    correct: 10, total: 10, percent: 100, number: "BT-2627-00001", date: new Date(), organization: "", botName: "🎓", botUsername: "x",
  }, { print: true });
  const { width, height, format } = await sharp(image).metadata();
  assert.deepEqual([width, height, format], [2480, 1754, "jpeg"]);
});

test("answers are shown as uniform buttons", async () => {
  const app = setup();
  await begin(app);
  const { items: [item] } = app.session();
  const buttons = app.last().reply_markup.inline_keyboard.flat().filter((b) => b.callback_data.startsWith("st:a:"));
  assert.deepEqual(buttons.map((b) => b.text), item.options);
  assert.ok(buttons.every((b) => b.style === "primary"));
});

test("Gemini writes the questions and no question is given twice", async () => {
  const gemini = fakeGemini({ wrongAnswers: 3 });
  const app = setup(gemini);
  await app.addKey();
  assert.equal(app.db.AiKeys.docs[0].keyEncrypted, `enc:${KEY}`);
  assert.ok(app.calls.some((call) => call.method === "deleteMessage"));
  assert.equal(app.calls.some((call) => String(call.text).includes(KEY)), false);

  const pupils = [101, 102, 103, 104, 105, 106];
  await Promise.all(pupils.map(async (id) => {
    await app.say("/start", id);
    await app.press("st:start:3:english", id);
    await app.say("Aliyev Vali", id);
  }));
  const given = app.db.SchoolUsers.docs.flatMap((user) => user.session.items.map((item) => item.text));
  assert.equal(given.length, 60);
  assert.equal(new Set(given).size, 60);
  assert.ok(given.every((text) => text.startsWith("AI savol")), "tayyor savoldan oldin Gemini savollari beriladi");
  assert.equal(given.includes("AI savol 1"), false, "ikkinchi yechim mos kelmagan savol berilmaydi");
  assert.ok(gemini.requests.filter((r) => r.body).every((r) => r.url.includes("gemini-3.5-flash-lite:generateContent")));
  await app.controls.stop();
});

test("without Gemini ready questions are used once, then the owner is told", async () => {
  const app = setup();
  const given = [];
  for (const id of [101, 102]) {
    await app.press("st:start:1:math", id);
    await app.say("Aliyev Vali", id);
    given.push(...app.db.SchoolUsers.docs.find((user) => user._id === id).session.items.map((item) => item.text));
  }
  assert.equal(new Set(given).size, 20);
  await app.press("st:start:1:math", 103);
  await app.say("Aliyev Vali", 103);
  assert.match(app.last().text, /tayyor emas/);
  assert.equal(app.db.SchoolUsed.docs.length, 20, "boshlanmagan testning savollari bo'shatiladi");
  assert.ok(app.calls.some((call) => call.chat_id === OWNER && /yangi savol qolmadi/.test(call.text)));
});

test("a rate-limited key rests and ready questions are used", async () => {
  const app = setup(fakeGemini({ status: 429 }));
  await app.addKey();
  await begin(app);
  assert.equal(app.session().items.length, 10);
  assert.ok(app.db.AiKeys.docs[0].cooldownUntil > new Date());
  await app.press("sta:keys", OWNER);
  assert.match(app.last().text, /⏳ kutmoqda[\s\S]*Limit tugagan/);
  const id = app.db.AiKeys.docs[0]._id;
  await app.press(`sta:keydel:${id}`, OWNER);
  await app.press(`sta:keydelyes:${id}`, OWNER);
  assert.equal(app.db.AiKeys.docs.length, 0);
});

test("restarting the same test keeps its questions and the daily limit works", async () => {
  const app = setup();
  await app.press("sta:daily:3", OWNER);
  await begin(app);
  const { id } = app.session();
  await app.press("st:start:2:math");
  assert.equal(app.session().id, id);
  await app.press("st:start:2:english");
  await app.press("st:start:2:uzbek");
  await app.press("st:start:3:math");
  assert.match(app.last().text, /Bugun 3 ta test/);
});

test("malformed Gemini questions are dropped", () => {
  const good = { question: "4 * 5 = ?", correct: "20", wrong: ["9", "25", "15"] };
  assert.deepEqual(readQuestions([
    good,
    { ...good, correct: "21" },
    { ...good, wrong: ["20", "1", "2"] },
    { ...good, wrong: ["1"] },
    { question: "", correct: "a", wrong: ["b", "c", "d"] },
    null,
  ], "math"), [{ text: "4 × 5 = ?", options: ["20", "9", "25", "15"] }]);
});

test("the certificate is stamped with the bot name and username", async () => {
  const app = setup();
  const api = app.bot.api;
  app.bot.api = async (method, payload) => (method === "getMe" ? { first_name: "Bilimdon Bot" } : api(method, payload));
  await app.press("sta:sample", OWNER);
  // Pechat o'rnida (imzo joyi) ko'k siyoh bo'lishi kerak.
  const { data, info } = await sharp(app.calls.at(-1).image)
    .extract({ left: 394, top: 829, width: 219, height: 219 }).raw().toBuffer({ resolveWithObject: true });
  let blue = 0;
  for (let i = 0; i < data.length; i += info.channels) if (data[i + 2] - data[i] > 60) blue++;
  assert.ok(blue / (219 * 219) > 0.05, `ko'k piksellar: ${blue}`);
  const background = await sharp(app.calls.at(-1).image).extract({ left: 700, top: 330, width: 1, height: 1 }).raw().toBuffer();
  [255, 251, 240].forEach((value, i) => assert.ok(Math.abs(background[i] - value) <= 3, `fon rangi: ${[...background]}`));
  assert.equal(cleanName("🎓 Bilimdon <Bot> O'quv"), "Bilimdon Bot O'quv");
});

test("the certificate can be shared to any chat as a picture", async () => {
  const app = setup();
  await begin(app);
  for (let i = 0; i < 10; i++) await app.answer(true);
  const photo = app.calls.find((call) => call.method === "photo");
  assert.match(photo.caption, /sizning sertifikatingiz/);
  const [[share]] = photo.reply_markup.inline_keyboard;
  assert.equal(share.switch_inline_query_chosen_chat.query, "BT-2627-00001");
  assert.ok(app.bot.allowedUpdates().includes("inline_query"));

  const ask = async (id, query) => {
    await app.bot.processUpdate({ inline_query: { id: "iq", from: { id }, query } });
    return app.calls.at(-1);
  };
  const { results: [shared], is_personal } = await ask(PUPIL, "BT-2627-00001");
  assert.equal(is_personal, true);
  assert.equal(shared.photo_file_id, "big");
  assert.match(shared.caption, /Aliyev Vali[\s\S]*https:\/\/t\.me\/maktab_test_bot/);
  assert.equal((await ask(PUPIL, "")).results.length, 1);
  const foreign = await ask(8, "BT-2627-00001"); // birovning sertifikati ko'rinmaydi
  assert.deepEqual([foreign.results.length, foreign.button.start_parameter], [0, "sertifikat"]);
});

test("sharing falls back to a link while inline mode is off", async () => {
  const app = setup();
  app.inline.enabled = false;
  await begin(app);
  for (let i = 0; i < 10; i++) await app.answer(true);
  const [[share]] = app.calls.find((call) => call.method === "photo").reply_markup.inline_keyboard;
  assert.match(share.url, /^https:\/\/t\.me\/share\/url\?url=https%3A%2F%2Ft\.me%2Fmaktab_test_bot&text=/);
  await app.press("sta:settings", OWNER);
  assert.match(app.last().text, /setinline/);
  app.inline.enabled = true; // yoqilgach qayta ishga tushirish shart emas
  await app.press("sta:settings", OWNER);
  assert.match(app.last().text, /rasmi bilan ✅/);
});
