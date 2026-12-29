const test = require("node:test");
const assert = require("node:assert/strict");

const { BotConstructor } = require("../bot-constructor");
const registerAiChat = require("../bots/ai-chat");
const { registerAdminPanel, registerSubscriptionGate } = require("../bots/admin-panel");
const { lengthProblem, normalizeUrl, render, toValues, unknownVariables } = require("../bots/broadcast-extras");

const OWNER = 10;
const ALI = 20;
const NONAME = 30;
const DAY = 86_400_000;

/** Mongo'ga o'xshash oddiy kolleksiya: faqat bot ishlatadigan amallar. */
function collection(initial = []) {
  const docs = initial.map((doc) => structuredClone(doc));
  const matches = (doc, filter) => Object.entries(filter).every(([key, cond]) => {
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$exists" in cond) return (doc[key] !== undefined) === cond.$exists;
      if ("$ne" in cond) return (doc[key] ?? null) !== cond.$ne;
      if ("$gt" in cond) return doc[key] > cond.$gt;
      throw new Error(`Noma'lum filtr: ${JSON.stringify(cond)}`);
    }
    return doc[key] === cond;
  });
  const find = (filter = {}) => docs.filter((doc) => matches(doc, filter)).map((doc) => structuredClone(doc));
  return {
    docs,
    findOne: async (filter) => find(filter)[0] || null,
    countDocuments: async (filter) => find(filter).length,
    find: (filter) => ({
      toArray: async () => find(filter),
      async* [Symbol.asyncIterator]() { yield* find(filter); },
    }),
    async updateOne(filter, update, options = {}) {
      let doc = docs.find((item) => matches(item, filter));
      const inserted = !doc && options.upsert;
      if (!doc && !inserted) return { matchedCount: 0, upsertedCount: 0 };
      if (inserted) docs.push(doc = { ...filter, ...update.$setOnInsert });
      Object.assign(doc, structuredClone(update.$set || {}));
      for (const [key, amount] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + amount;
      return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
    },
  };
}

function database() {
  return {
    Subs: collection([
      { botId: 1, userId: ALI, createdAt: new Date(Date.now() - 90 * DAY), lastActiveAt: new Date(Date.now() - 5 * DAY - 1000), firstName: "Ali <b>*_", username: "ali" },
      { botId: 1, userId: NONAME, createdAt: new Date(Date.now() - 3 * DAY - 1000) },
    ]),
    AiUsers: collection(), AiSettings: collection(), BroadcastButtons: collection(), BroadcastAnswers: collection(),
    AiKeys: collection([{ _id: "k", keyEncrypted: "key", active: true, mask: "k" }]),
  };
}

/** Bitta baza ustida qayta chaqirilsa, bot qayta yongani bo'ladi. */
function start(db, { failGemini = () => false } = {}) {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const doc = { _id: 1, ownerId: OWNER, username: "ai_bot", type: "ai-chat" };
  bot.config = doc;
  const calls = [];
  const prompts = [];
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    return { message_id: 1000 + calls.length };
  };
  const controls = registerAiChat(bot, {
    doc, ...db, background: false, streaming: false,
    fetchImpl: async (_url, init) => {
      if (failGemini()) return { ok: false, status: 400, json: async () => ({ error: { message: "bad" } }) };
      prompts.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "AI javobi" }] } }] }) };
    },
  });
  bot.templateControls = controls;
  registerSubscriptionGate(bot, { doc, Subs: db.Subs, freeAccess: controls.freeAccess });
  registerAdminPanel(bot, { doc, Bots: {}, ...db, onCancel: controls.cancelPending, broadcastTools: controls.broadcastTools });
  const names = { [OWNER]: "Husayn", [ALI]: "Ali" };
  const context = (id) => ({ chat: { id, type: "private" }, from: { id, first_name: names[id] || "" } });
  let messageId = 100;
  const h = {
    bot, calls, prompts, db,
    say: (text, from = OWNER, extra = {}) => bot.processUpdate({ message: { ...context(from), message_id: ++messageId, text, ...extra } }),
    media: (extra, from = OWNER) => bot.processUpdate({ message: { ...context(from), message_id: ++messageId, photo: [{ file_id: "f" }], ...extra } }),
    press: (data, from = OWNER) => bot.processUpdate({ callback_query: { id: "cb", data, from: context(from).from, message: { chat: context(from).chat, message_id: 5 } } }),
    to: (id, method) => calls.filter((call) => call.payload?.chat_id === id && (!method || call.method === method)).map((call) => call.payload),
    /** Oxirgi admin paneldagi tugmalar. */
    panel: () => calls.filter((call) => call.payload?.rich_message).at(-1).payload,
    editId: (label) => h.panel().reply_markup.inline_keyboard.flat().find((button) => button.text === label).callback_data.split(":").at(-1),
    async compose(text, extra) {
      await h.press("admin:broadcast");
      await h.press("admin:broadcast:skip_media");
      await h.say(text, OWNER, extra);
    },
    async addButton(name, type, ...inputs) {
      await h.press("admin:bx:add");
      await h.say(name);
      await h.press(`admin:bx:type:${type}`);
      for (const input of inputs) await h.say(input);
    },
    async send() {
      await h.press("admin:bx:next");
      await h.press("admin:broadcast:send");
      for (let index = 0; index < 200; index++) {
        const report = calls.find((call) => /Xabar yuborish tugadi/.test(call.payload?.rich_message?.html || ""));
        if (report) return report.payload;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Yuborish tugamadi");
    },
  };
  return h;
}

test("variables use the user's own value, a fallback, or disappear cleanly", () => {
  const values = toValues({ firstName: "Ali", username: "ali", lastActiveAt: new Date(Date.now() - 2.5 * DAY) });
  assert.equal(render("Salom, {ism}! {kun} kun. {username} t.me/{username}", [], values).text, "Salom, Ali! 2 kun. @ali t.me/ali");
  const empty = toValues({ firstName: null, username: undefined });
  assert.equal(render("Salom, {ism|do'stim}!", [], empty).text, "Salom, do'stim!");
  for (const [source, expected] of [
    ["Salom, {ism}!", "Salom!"], ["{ism}, salom", "salom"], ["Salom {ism} qalaysan", "Salom qalaysan"],
    ["Hey {username}", "Hey"], ["Hey @{username}!", "Hey!"], ["{ISM | do'st}, kel", "do'st, kel"], ["Salom {ism|}!", "Salom!"],
  ]) assert.equal(render(source, [], empty).text, expected);
  assert.equal(toValues({ firstName: "\u3164\u200B" }).ism, "");
  assert.deepEqual(unknownVariables("{ism} {nme} {kun|1} { a: 1 } {foo|bar}"), ["{nme}", "{foo|bar}"]);
});

test("bold, link and custom emoji stay on their words after a name is inserted", () => {
  const source = "Salom {ism|do'st}, yangilik 🎁 bu yerda";
  const at = (word, type) => ({ type, offset: source.indexOf(word), length: word.length });
  const entities = [at("{ism|do'st}", "bold"), at("yangilik", "italic"), { ...at("🎁", "custom_emoji"), custom_emoji_id: "1" }, { ...at("bu yerda", "text_link"), url: "https://a.uz" }];
  for (const ism of ["<b>*Zafar_😀&", "A", ""]) {
    const result = render(source, entities, { ism });
    assert.deepEqual(
      result.entities.map(({ offset, length }) => result.text.slice(offset, offset + length)),
      [ism || "do'st", "yangilik", "🎁", "bu yerda"],
    );
  }
});

test("links are normalised and unsafe ones refused; too long text is reported", () => {
  assert.equal(normalizeUrl("@kanal"), "https://t.me/kanal");
  assert.equal(normalizeUrl("sayt.uz/a"), "https://sayt.uz/a");
  for (const bad of ["javascript:alert(1)", "salom", "https://a b.uz", "ftp://a.uz"]) assert.equal(normalizeUrl(bad), "");
  assert.ok(lengthProblem({ isText: false, text: `{ism}${"a".repeat(1000)}` }));
  assert.equal(lengthProblem({ isText: false, text: "a".repeat(2000) }), "");
});

test("a plain message is still copied exactly as before", async () => {
  const h = start(database());
  await h.compose("Oddiy yangilik");
  await h.send();
  assert.deepEqual(h.to(ALI), [{ chat_id: ALI, from_chat_id: OWNER, message_id: 101 }]);
  assert.equal(h.to(NONAME, "copyMessage").length, 1);
});

test("everyone gets their own text; the admin first sees it with their own name", async () => {
  const h = start(database());
  await h.compose("Salom, {ism|do'stim}! {kun} kun", { entities: [{ type: "bold", offset: 7, length: 13 }] });
  await h.press("admin:broadcast:send"); // ko'rmasdan yuborib bo'lmaydi
  assert.equal(h.to(ALI).length, 0);
  assert.equal(h.to(OWNER, "sendMessage").at(-1).text, "Salom, Husayn! 0 kun");
  const report = await h.send();
  assert.match(report.rich_message.html, /Yuborildi/);
  const [ali] = h.to(ALI, "sendMessage");
  assert.equal(ali.text, "Salom, Ali <b>*_! 5 kun");
  assert.equal(ali.parse_mode, undefined);
  assert.deepEqual(ali.entities, [{ type: "bold", offset: 7, length: "Ali <b>*_".length }]);
  assert.equal(h.to(NONAME, "sendMessage")[0].text, "Salom, do'stim! 3 kun");
});

test("variables work under a photo and the photo caption alone is enough", async () => {
  const h = start(database());
  await h.press("admin:broadcast");
  await h.media({ caption: "Salom {ism}", caption_entities: [{ type: "italic", offset: 0, length: 5 }] });
  await h.press("admin:bx:caption");
  await h.addButton("Sayt", "url", "sayt.uz");
  await h.send();
  assert.deepEqual(h.to(ALI), [{
    chat_id: ALI, from_chat_id: OWNER, message_id: 101, caption: "Salom Ali <b>*_",
    caption_entities: [{ type: "italic", offset: 0, length: 5 }],
    reply_markup: { inline_keyboard: [[{ text: "Sayt", url: "https://sayt.uz" }]] },
  }]);
});

test("separate media and text arrive as one message, with or without variables", async () => {
  for (const [text, expected] of [["Yangi yil bilan!", "Yangi yil bilan!"], ["Salom {ism}", "Salom Ali <b>*_"]]) {
    const h = start(database());
    await h.press("admin:broadcast");
    await h.media({});
    await h.say("x".repeat(1025));
    assert.match(h.panel().rich_message.html, /1024 belgigacha/);
    await h.say("Eski matn");
    await h.press("admin:bx:text");
    await h.say(text, OWNER, { entities: [{ type: "bold", offset: 0, length: 5 }] });
    await h.press("admin:bx:next");
    assert.equal(h.to(OWNER, "copyMessage").length, 1);
    await h.send();
    assert.deepEqual(h.to(ALI), [{
      chat_id: ALI, from_chat_id: OWNER, message_id: 101, caption: expected,
      caption_entities: [{ type: "bold", offset: 0, length: 5 }],
    }]);
  }
});

test("sending stays near 20 per second when Telegram is slow, and a 429 pauses everyone", async () => {
  const h = start(database());
  for (let userId = 1000; userId < 1030; userId++) h.db.Subs.docs.push({ botId: 1, userId, lastActiveAt: new Date(), firstName: "U" });
  await h.compose("Salom {ism}");
  await h.press("admin:bx:next");
  const original = h.bot.api;
  const starts = [];
  let active = 0;
  let peak = 0;
  let limitedAt = 0;
  h.bot.api = async (method, payload) => {
    if (method !== "sendMessage") return original(method, payload);
    starts.push(Date.now());
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 250));
    active--;
    if (payload.chat_id === 1010 && !limitedAt) {
      limitedAt = Date.now();
      throw Object.assign(new Error("Too Many Requests"), { error_code: 429, parameters: { retry_after: 1 } });
    }
    return original(method, payload);
  };
  await h.press("admin:broadcast:send");
  while (!h.calls.some((call) => /Xabar yuborish tugadi/.test(call.payload?.rich_message?.html || ""))) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const ids = h.calls.filter((call) => call.method === "sendMessage" && call.payload.chat_id !== OWNER).map((call) => call.payload.chat_id);
  assert.equal(ids.length, 32);
  assert.equal(new Set(ids).size, 32); // hech kimga ikki marta bormaydi
  assert.ok(peak > 2 && peak <= 10, `parallel: ${peak}`);
  for (let index = 1; index < starts.length; index++) assert.ok(starts[index] - starts[index - 1] >= 40);
  assert.ok(!starts.some((at) => at > limitedAt + 5 && at < limitedAt + 1000));
  const total = starts.at(-1) - starts[0];
  console.log(`tezlik: ${(32 / ((total - 1100) / 1000)).toFixed(1)} ta/soniya`);
  assert.ok(total < 5000, `${total} ms`); // ketma-ket yuborilganda 9 soniyadan ko'p ketardi
});

test("the admin sees the variable list and is warned about an unknown one", async () => {
  const h = start(database());
  await h.press("admin:broadcast");
  await h.press("admin:broadcast:skip_media");
  for (const name of ["{ism}", "{username}", "{kun}", "{ism|do'stim}"]) assert.ok(h.panel().rich_message.html.includes(name));
  await h.say("Salom {imya}");
  assert.match(h.panel().rich_message.html, /Noma'lum o'zgaruvchi.*\{imya\}/);
  await h.press("admin:bx:next");
  assert.match(h.panel().rich_message.html, /Noma'lum o'zgaruvchi.*\{imya\}/);
  await h.press("admin:bx:text");
  await h.say("Salom {ism}");
  assert.doesNotMatch(h.panel().rich_message.html, /Noma'lum/);
});

test("buttons can be renamed, recoloured, moved, retargeted and deleted", async () => {
  const h = start(database());
  await h.compose("Matn");
  await h.addButton("A", "url", "https://a.uz");
  await h.addButton("B", "poll");
  await h.addButton("AI Plus", "section"); // pastki menyu nomi bilan bir xil nom ham saqlanadi
  await h.press("admin:bx:sec:limit");
  await h.say("Tez | https://tez.uz");
  const layout = () => h.panel().reply_markup.inline_keyboard
    .map((row) => row.filter((button) => button.callback_data.startsWith("admin:bx:b:")).map((button) => button.text))
    .filter((row) => row.length);
  assert.deepEqual(layout(), [["A"], ["B"], ["AI Plus"], ["Tez"]]);
  const [a, b, limit] = ["A", "B", "AI Plus"].map(h.editId);
  await h.press(`admin:bx:mv:${b}:beside`);
  await h.press(`admin:bx:mv:${b}:left`);
  assert.deepEqual(layout(), [["B", "A"], ["AI Plus"], ["Tez"]]);
  await h.press(`admin:bx:mv:${a}:down`);
  assert.deepEqual(layout(), [["AI Plus"], ["B", "A"], ["Tez"]]);
  await h.press(`admin:bx:mv:${b}:newrow`);
  assert.deepEqual(layout(), [["AI Plus"], ["A"], ["B"], ["Tez"]]);
  await h.press(`admin:bx:ren:${a}`);
  await h.say("Yangi nom");
  await h.press(`admin:bx:fn:${a}`);
  await h.press("admin:bx:type:reply");
  await h.say("Salom {ism}");
  await h.press(`admin:bx:c:${a}:danger`);
  await h.press(`admin:bx:del:${limit}`);
  assert.deepEqual(layout(), [["Yangi nom"], ["B"], ["Tez"]]);
  await h.press("admin:bx:view");
  const keyboard = h.to(OWNER, "sendMessage").at(-1).reply_markup.inline_keyboard;
  assert.deepEqual(keyboard[0], [{ text: "Yangi nom", callback_data: `bx:${a}`, style: "danger" }]);
  assert.deepEqual(keyboard[2], [{ text: "Tez", url: "https://tez.uz" }]);
  for (const button of keyboard.flat()) assert.ok(Buffer.byteLength(button.callback_data || "") <= 64);
  assert.equal(h.db.BroadcastButtons.docs.find((button) => button._id === a).url, undefined);
});

test("buttons keep working after a restart and are answered before anything else", async () => {
  const db = database();
  let h = start(db);
  await h.compose("Tanlang");
  await h.addButton("Matn", "reply", "Rahmat, {ism|do'stim}");
  await h.addButton("Limit", "section");
  await h.press("admin:bx:sec:limit");
  await h.addButton("Ha", "poll");
  await h.addButton("Yo'q", "poll");
  const [text, limit, yes, no] = ["Matn", "Limit", "Ha", "Yo'q"].map(h.editId);
  await h.press("admin:bx:next");
  await h.press(`bx:${yes}`); // sinov ovozi hisoblanmaydi
  assert.equal(db.BroadcastAnswers.docs.length, 0);
  const report = await h.send();
  const resultsButton = report.reply_markup.inline_keyboard[0][0].callback_data;

  h = start(db);
  await h.press(`bx:${text}`, ALI);
  assert.equal(h.calls[0].method, "answerCallbackQuery");
  assert.equal(h.to(ALI, "sendMessage").at(-1).text, "Rahmat, Ali");
  await h.press(`bx:${text}`, NONAME);
  assert.equal(h.to(NONAME, "sendMessage").at(-1).text, "Rahmat, do'stim");
  await h.press(`bx:${limit}`, ALI);
  assert.match(h.to(ALI, "sendRichMessage").at(-1).rich_message.html, /Bugungi limitingiz/);
  await h.press(`bx:${yes}`, ALI);
  assert.match(h.to(ALI, "sendMessage").at(-1).text, /Rahmat/);
  await h.press(`bx:${no}`, ALI);
  await h.press(`bx:${no}`, ALI);
  await h.press(`bx:${no}`, NONAME);
  assert.deepEqual(db.BroadcastAnswers.docs.map(({ userId, answer }) => [userId, answer]), [[ALI, "Yo'q"], [NONAME, "Yo'q"]]);
  await h.press(resultsButton);
  assert.match(h.panel().rich_message.html, /Yo'q: <b>2<\/b> \(100%\)/);
  await h.press("bx:unknown", ALI);
  assert.match(h.to(ALI, "sendMessage").at(-1).text, /endi ishlamaydi/);
});

test("an AI button sends the hidden instruction with the next message only, even after a restart", async () => {
  const db = database();
  let broken = false;
  let h = start(db);
  await h.compose("Test");
  await h.addButton("Boshlash", "ai", "Qaysi fan, {ism}?", "MAXFIY: 5 ta test tuz");
  const id = h.editId("Boshlash");
  // Admin yuborishdan oldin o'zi ham sinay oladi.
  await h.press("admin:bx:next");
  await h.press(`bx:${id}`);
  await h.say("Fizika");
  assert.match(h.prompts.at(-1).systemInstruction.parts[0].text, /MAXFIY/);
  await h.send();
  await h.press(`bx:${id}`, ALI);
  assert.equal(h.to(ALI, "sendMessage").at(-1).text, "Qaysi fan, Ali?");

  h = start(db, { failGemini: () => broken });
  broken = true;
  await h.say("Matematika", ALI);
  broken = false;
  await h.say("Matematika", ALI); // xatodan keyin ko'rsatma yo'qolmaydi
  const instruction = h.prompts.at(-1).systemInstruction.parts[0].text;
  assert.match(instruction, /MAXFIY: 5 ta test tuz/);
  assert.match(instruction, /Qaysi fan, Ali\?/);
  assert.equal(h.prompts.at(-1).contents.at(-1).parts[0].text, "Matematika");
  assert.ok(h.to(ALI).every((payload) => !JSON.stringify(payload).includes("MAXFIY")));
  await h.say("Oddiy savol", ALI);
  assert.doesNotMatch(h.prompts.at(-1).systemInstruction.parts[0].text, /MAXFIY/);

  await h.press(`bx:${id}`, ALI);
  await h.say("/cancel", ALI);
  await h.say("Yana oddiy", ALI);
  assert.doesNotMatch(h.prompts.at(-1).systemInstruction.parts[0].text, /MAXFIY/);
});

test("every private message updates the last activity time and the name", async () => {
  const h = start(database());
  await h.say("Salom", ALI);
  const subscriber = () => h.db.Subs.docs.find((doc) => doc.userId === ALI);
  assert.equal(subscriber().firstName, "Ali");
  const first = subscriber().lastActiveAt;
  assert.ok(Date.now() - first < 5000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await h.say("Yana", ALI);
  assert.ok(subscriber().lastActiveAt > first);
});

test("only the owner can edit, and old editor buttons do not hang", async () => {
  const h = start(database());
  await h.press("admin:bx:add", ALI);
  assert.equal(h.to(ALI).length, 0);
  await h.press("admin:bx:add");
  assert.match(h.panel().rich_message.html, /eskirgan/);
});

test("keepText leaves the admin's text alone but still decorates buttons", async () => {
  const bot = new BotConstructor("1:test");
  let sent;
  await bot._withPremium("sendMessage", {
    text: "🎁", keepText: true, reply_markup: { inline_keyboard: [[{ text: "🎁 Bonus", callback_data: "bx:1" }]] },
  }, async (payload) => { sent = payload; });
  assert.equal(sent.entities, undefined);
  assert.equal("keepText" in sent, false);
  assert.ok(sent.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id);
});
