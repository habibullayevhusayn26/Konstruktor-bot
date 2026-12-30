const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { BotConstructor } = require("../bot-constructor");
const { getBillingSettings } = require("../billing");
const { BOT_TYPES } = require("../bots/generated-file");
const registerSchoolTest = require("../bots/school-test");
const { createCertificate } = require("../bots/school-test/certificate");
const { BUILT_IN, GRADES, SUBJECTS, parseQuestions } = require("../bots/school-test/questions");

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
    insertOne: async (doc) => { docs.push(structuredClone(doc)); },
    insertMany: async (items) => { docs.push(...structuredClone(items)); },
    deleteOne: async (filter) => { docs.splice(docs.indexOf(list(filter)[0]), 1); },
    createIndex: async () => {},
  };
}

function setup() {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const calls = [];
  bot.api = async (method, payload) => {
    calls.push({ method, ...payload });
    return { message_id: calls.length };
  };
  bot.sendPhoto = async (chatId, image, filename, options) => { calls.push({ method: "photo", chatId, image, filename, ...options }); };
  bot.sendDocument = async (chatId, file, filename, options) => { calls.push({ method: "document", chatId, file, filename, ...options }); };
  const db = {
    SchoolUsers: fakeCollection(),
    SchoolResults: fakeCollection(),
    SchoolQuestions: fakeCollection(),
    SchoolSettings: fakeCollection(),
  };
  const controls = registerSchoolTest(bot, { doc: { _id: 1, ownerId: OWNER, username: "maktab_test_bot" }, ...db });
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
  return { bot, calls, db, controls, say, press, last, session, answer };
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
  for (const q of BUILT_IN) {
    assert.equal(q.options.length, 4, q.text);
    assert.equal(new Set(q.options).size, 4, q.text);
    assert.ok(q.options.every((option) => option && option.length <= 80), q.text);
  }
});

test("arithmetic questions have the right answer", () => {
  let checked = 0;
  for (const q of BUILT_IN.filter((item) => item.subject === "math")) {
    const match = q.text.match(/(?:^|\. )([\d\s()+−×:]+) = \?$/);
    if (!match) continue;
    const expression = match[1].replace(/−/g, "-").replace(/×/g, "*").replace(/:/g, "/");
    assert.equal(Number(q.options[0]), Function(`return ${expression}`)(), q.text);
    checked++;
  }
  assert.ok(checked >= 40, `${checked} ta misol tekshirildi`);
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
  assert.equal((await sharp(photo.image).metadata()).width, 2480);

  await app.press("st:file:BT-2627-00001");
  assert.equal(app.calls.at(-1).method, "document");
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
    correct: 10, total: 10, percent: 100, number: "BT-2627-00001", date: new Date(), organization: "", signer: "", botUsername: "x",
  });
  const { width, height, format } = await sharp(image).metadata();
  assert.deepEqual([width, height, format], [2480, 1754, "jpeg"]);
});
