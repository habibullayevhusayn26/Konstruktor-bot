"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { BotConstructor } = require("../bot-constructor");
const { registerUserScheduler } = require("../bots/user-scheduler");
const { buildBusinessPrompt, extractLead, findPhones } = require("../bots/user-scheduler/ai-agent");
const { createStats } = require("../bots/user-scheduler/stats");

const USER = 77;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, label = "shart") {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Kutilgan holat bo'lmadi: ${label}`);
    await wait(5);
  }
}

function createStore(initial) {
  const record = { botId: 1, userId: USER, userSessionEncrypted: "session", userAccount: { id: String(USER) }, ...initial };
  const parentOf = (path) => path.split(".").slice(0, -1).reduce((parent, key) => (parent[key] ||= {}), record);
  return {
    record,
    async updateOne(_filter, update) {
      for (const [path, value] of Object.entries(update.$set || {})) parentOf(path)[path.split(".").at(-1)] = value;
      for (const path of Object.keys(update.$unset || {})) delete parentOf(path)[path.split(".").at(-1)];
      return { matchedCount: 1 };
    },
    findOne: async () => structuredClone(record),
    find: () => ({ toArray: async () => [structuredClone(record)] }),
    async deleteMany() {},
  };
}

/** Akkaunti ulangan User Bot: Gemini, Telegram client va baza soxta. */
async function setup(t, { record = {}, answer = () => "Javob", keys = [{ _id: "k", keyEncrypted: "k", active: true }], open = true } = {}) {
  const env = { ...process.env };
  const originalFetch = global.fetch;
  process.env.TELEGRAM_API_ID = "1";
  process.env.TELEGRAM_API_HASH = "hash";
  const store = createStore(record);
  const ctx = { store, requests: [], sent: [], replies: [], ownerMessages: [], invoked: [], outgoing: null, incoming: null, nextId: 1000 };
  global.fetch = async (_url, { body }) => {
    ctx.requests.push(JSON.parse(body));
    const result = await answer(ctx.requests.length);
    if (result?.status) {
      return { ok: false, status: result.status, headers: { get: () => null }, json: async () => ({ error: { message: result.message } }) };
    }
    return {
      ok: true, status: 200, headers: { get: () => null },
      json: async () => ({ candidates: [{ content: { parts: [{ text: result }] } }] }),
    };
  };
  const client = {
    connect: async () => {},
    disconnect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: USER, username: "owner" }),
    getEntity: async (id) => String(id).startsWith("-")
      ? { id, title: `Guruh ${id}`, megagroup: true, className: "Channel" }
      : { id, firstName: "Ali", username: "ali_test", className: "User" },
    getPeerId: async (entity) => String(entity.id),
    getDialogs: async () => [],
    addEventHandler(handler, event) {
      if (event.incoming) ctx.incoming = handler;
      else ctx.outgoing = handler;
    },
    async invoke(request) { ctx.invoked.push(request.className); },
    async sendMessage(peer, params) {
      if (ctx.failPeer && String(peer?.entity?.id) === ctx.failPeer) throw new Error("CHAT_WRITE_FORBIDDEN");
      const message = { id: ctx.nextId++ };
      ctx.sent.push({ peer, text: params.message, id: message.id });
      // Telegram o'zimiz yuborgan xabarni ham "chiquvchi" deb qaytarishi mumkin.
      if (peer?.userId) ctx.manual(peer.userId, message.id);
      return message;
    },
  };
  ctx.write = (text, { from = 88, id = ctx.nextId++, ...extra } = {}) =>
    ctx.incoming({ isPrivate: true, message: { id, peerId: { userId: from }, senderId: from, text, out: false, ...extra } });
  ctx.manual = (to, id = ctx.nextId++) =>
    ctx.outgoing({ isPrivate: true, message: { id, peerId: { userId: to }, text: "o'zim", out: true } });

  const bot = new BotConstructor("test-token");
  bot.sendMessage = async (chatId, text, options) => { ctx.ownerMessages.push({ chatId, text, options }); };
  bot.answerCallbackQuery = async () => true;
  const histories = new Map();
  const runtime = registerUserScheduler(bot, {
    aiBatchDelayMs: 30,
    doc: { _id: 1, ownerId: 500, username: "test_user_bot" },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    UserSchedulerUsers: store,
    AiKeys: { find: () => ({ toArray: async () => keys }), async updateOne() {} },
    AiUsers: {
      findOne: async ({ _id }) => histories.get(_id) || null,
      async updateOne({ _id }, update) { histories.set(_id, update.$set); },
      countDocuments: async () => histories.size,
    },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
    createSessionBot: (token, options) => {
      const session = new BotConstructor(token, options);
      session.sendMessage = async (chatId, text, sendOptions) => { ctx.replies.push({ chatId, text, options: sendOptions }); };
      session.answerCallbackQuery = async () => true;
      session.api = async () => ({});
      return session;
    },
  });
  t.after(async () => {
    await runtime.stop();
    global.fetch = originalFetch;
    for (const name of ["TELEGRAM_API_ID", "TELEGRAM_API_HASH"]) {
      if (env[name] === undefined) delete process.env[name];
      else process.env[name] = env[name];
    }
  });
  ctx.runtime = runtime;
  ctx.text = (text) => bot.processUpdate({
    message: { message_id: ctx.nextId++, chat: { id: USER, type: "private" }, from: { id: USER }, text },
  });
  ctx.click = (data) => bot.processUpdate({
    callback_query: { id: "c", from: { id: USER }, message: { chat: { id: USER, type: "private" }, message_id: 1 }, data },
  });
  ctx.buttons = () => ctx.replies.at(-1).options.reply_markup.inline_keyboard.flat();
  if (open) await ctx.text("/start");
  return ctx;
}

const day = 24 * 60 * 60 * 1000;
const premium = { premiumUntil: new Date(Date.now() + 30 * day) };

test("consecutive messages get one answer and none is lost while AI is answering", async (t) => {
  let release;
  const bot = await setup(t, {
    record: premium,
    answer: (n) => n === 1 ? new Promise((resolve) => { release = () => resolve("Birinchi"); }) : "Ikkinchi",
  });
  await bot.write("Salom");
  await bot.write("narxi qancha?");
  await until(() => release, "birinchi so'rov");
  assert.match(bot.requests[0].contents.at(-1).parts[0].text, /^Salom\nnarxi qancha\?/);
  await bot.write("yetkazib berasizmi?"); // AI javob tayyorlayotganda keldi
  release();
  await until(() => bot.sent.length === 2, "ikkinchi javob");
  assert.equal(bot.requests.length, 2);
  assert.match(bot.requests[1].contents.at(-1).parts[0].text, /^yetkazib berasizmi\?/);
  assert.deepEqual(bot.sent.map((item) => item.text), ["Birinchi", "Ikkinchi"]);
});

test("AI pauses in a chat after the owner replies, but not after its own message", async (t) => {
  const bot = await setup(t, { record: premium });
  await bot.write("Salom");
  await until(() => bot.sent.length === 1, "javob");
  await bot.write("Yana savol"); // AI'ning o'z xabari pauza qo'ymasligi kerak
  await until(() => bot.sent.length === 2, "ikkinchi javob");

  await bot.write("Bormisiz?");
  await bot.manual(88); // egasi javobdan oldin o'zi yozdi
  await wait(80);
  await bot.write("Rahmat");
  await wait(80);
  assert.equal(bot.sent.length, 2, "pauzada AI jim");
  await bot.write("Salom", { from: 99 });
  await until(() => bot.sent.length === 3, "boshqa chat ishlaydi");

  for (let i = 0; i < 3; i++) await bot.click("userbot:ai-pause"); // 30 → 60 → 180 → o'chiq
  assert.equal(bot.store.record.aiPauseMinutes, 0);
  await bot.manual(88);
  await bot.write("Endi-chi?");
  await until(() => bot.sent.length === 4, "pauza o'chirilgan");
});

test("owner is told once when the trial ends", async (t) => {
  const bot = await setup(t, { record: { aiTrialUntil: new Date(Date.now() + 300) } });
  const notices = () => bot.replies.filter((item) => /AI agent to'xtadi/.test(item.text));
  await until(() => notices().length === 1, "tugash xabari");
  assert.equal(notices()[0].options.reply_markup.inline_keyboard[0][0].callback_data, "premium:show");
  await bot.write("Salom");
  await wait(80);
  assert.equal(notices().length, 1);
  assert.equal(bot.requests.length, 0);
  await bot.click("userbot:account");
  assert.match(bot.replies.at(-1).text, /AI agent: to‘xtagan/);
});

test("bot owner is told about Gemini failures without repeats", async (t) => {
  const bot = await setup(t, { record: premium, answer: () => ({ status: 500, message: "internal" }) });
  await bot.write("Salom");
  await until(() => bot.ownerMessages.length === 1, "egasiga xabar");
  await bot.write("Salom", { from: 99 });
  await until(() => bot.requests.length === 2, "ikkinchi urinish");
  await wait(30);
  assert.equal(bot.ownerMessages.length, 1);
  assert.equal(bot.ownerMessages[0].chatId, 500);
  assert.match(bot.ownerMessages[0].text, /internal/);
});

test("a network or server failure moves on to the next key and typing is shown", async (t) => {
  const bot = await setup(t, {
    record: premium,
    keys: ["a", "b", "c"].map((id) => ({ _id: id, keyEncrypted: id, active: true })),
    answer: (n) => {
      if (n === 1) throw new Error("fetch failed");
      return n === 2 ? { status: 503, message: "overloaded" } : "Javob";
    },
  });
  await bot.write("Salom");
  await until(() => bot.sent.length === 1, "javob");
  assert.equal(bot.requests.length, 3);
  assert.deepEqual(bot.invoked, ["messages.SetTyping"]);
  assert.equal(bot.ownerMessages.length, 0);
});

test("business information is edited in the bot and given to AI", async (t) => {
  const bot = await setup(t, { record: premium });
  await bot.click("userbot:business");
  assert.ok(bot.buttons().some((button) => button.callback_data === "userbot:biz:prices"));
  await bot.click("userbot:biz-edit:prices");
  await bot.text("x".repeat(3001));
  assert.match(bot.replies.at(-1).text, /3000 belgidan oshmasin/);
  await bot.text("Pitsa — 65 000 so'm");
  assert.equal(bot.store.record.aiBusiness.prices, "Pitsa — 65 000 so'm");
  await bot.write("Pitsa qancha?");
  await until(() => bot.requests.length === 1, "so'rov");
  assert.match(bot.requests[0].systemInstruction.parts[0].text, /Mahsulot va narxlar:\nPitsa — 65 000 so'm/);
  await bot.click("userbot:biz-clear:prices");
  assert.deepEqual(bot.store.record.aiBusiness, {});
});

test("owner learns about orders and phone numbers; the marker never reaches the customer", async (t) => {
  const bot = await setup(t, {
    record: premium,
    answer: (n) => n === 1 ? "Qabul qilindi!\n[[LEAD: 2 ta <pitsa> buyurtma]]" : "Rahmat",
  });
  const leads = () => bot.replies.filter((item) => /Yangi mijoz/.test(item.text));
  await bot.write("2 ta pitsa kerak");
  await until(() => bot.sent.length === 1, "javob");
  assert.equal(bot.sent[0].text, "Qabul qilindi!");
  assert.equal(leads().length, 1);
  assert.match(leads()[0].text, /2 ta &lt;pitsa&gt; buyurtma/);
  assert.match(leads()[0].text, /https:\/\/t\.me\/ali_test/);

  await bot.write("raqamim 90 123 45 67");
  await until(() => bot.sent.length === 2, "ikkinchi javob");
  assert.equal(leads().length, 2);
  assert.match(leads()[1].text, /\+998901234567/);

  await bot.write("", { media: { className: "MessageMediaContact", firstName: "Vali", phoneNumber: "998935556677" } });
  await until(() => leads().length === 3, "kontakt");
  assert.match(leads()[2].text, /\+998935556677/);
});

test("several schedules run independently and extra ones need Premium", async (t) => {
  const due = (text, chat) => ({
    message: text, intervalSeconds: 600, chatIds: [chat], chatTitles: {}, enabled: true, nextRunAt: new Date(),
  });
  const bot = await setup(t, {
    record: { ...premium, userSchedule: due("Birinchi", "-1001"), extraSchedules: { s1: { ...due("Ikkinchi", "-1002"), name: "Aksiya" } } },
  });
  await until(() => bot.sent.length === 2, "ikki jadval");
  assert.deepEqual(bot.sent.map((item) => [String(item.peer.entity.id), item.text]), [["-1001", "Birinchi"], ["-1002", "Ikkinchi"]]);

  await bot.click("userbot:schedules");
  assert.ok(bot.buttons().some((button) => /Aksiya/.test(button.text) && button.callback_data === "userbot:auto:s1"));
  await bot.click("userbot:stop:s1");
  assert.equal(bot.store.record.extraSchedules.s1.enabled, false);
  assert.equal(bot.store.record.userSchedule.enabled, true, "boshqa jadval to'xtamaydi");

  await bot.click("userbot:interval:s1");
  await bot.click("userbot:auto"); // boshqa jadval ochilsa ham kiritish s1 ga tegishli
  await bot.text("01:00:00");
  assert.equal(bot.store.record.extraSchedules.s1.intervalSeconds, 3600);
  assert.equal(bot.store.record.userSchedule.intervalSeconds, 600);

  await bot.click("userbot:sched-new");
  assert.equal(Object.keys(bot.store.record.extraSchedules).length, 2);
  await bot.click("userbot:sched-delete-ok:s1");
  assert.equal(bot.store.record.extraSchedules.s1, undefined);
  await bot.click("userbot:activate:s1");
  assert.match(bot.replies.at(-1).text, /jadval o'chirilgan/);
});

test("free plan keeps one schedule and stops leftover extra ones", async (t) => {
  const bot = await setup(t, {
    record: { extraSchedules: { s1: { message: "x", intervalSeconds: 600, chatIds: ["-1002"], enabled: true, nextRunAt: new Date() } } },
  });
  await until(() => bot.store.record.extraSchedules.s1.enabled === false, "to'xtash");
  assert.equal(bot.sent.length, 0);
  await bot.click("userbot:sched-new");
  assert.match(bot.replies.at(-1).text, /Premium oling/);
  assert.equal(Object.keys(bot.store.record.extraSchedules).length, 1);
});

test("statistics show sends, failed chats and AI answers", async (t) => {
  const bot = await setup(t, { record: premium });
  bot.failPeer = "-1002";
  bot.store.record.userSchedule = null;
  await bot.write("Salom");
  await until(() => bot.sent.length === 1, "AI javobi");
  await bot.click("userbot:stats");
  const text = bot.replies.at(-1).text;
  assert.match(text, /AI javoblari: 1 \(1 kishiga\)/);
  assert.match(text, /xato bergan chat yo'q/);
  await bot.runtime.stop();
  assert.equal(bot.store.record.userStats.total.ai, 1, "to'xtaganda saqlanadi");
});

test("failed scheduled chats appear in statistics", async (t) => {
  const bot = await setup(t, { record: premium, open: false });
  bot.failPeer = "-1002";
  bot.store.record.userSchedule = {
    message: "Reklama", intervalSeconds: 600, chatIds: ["-1001", "-1002"], enabled: true, nextRunAt: new Date(),
  };
  await bot.text("/start");
  await until(() => bot.replies.some((item) => /ta chatga rejalashtirilgan xabar yuborilmadi/.test(item.text)), "xato xabari");
  await bot.click("userbot:stats");
  const text = bot.replies.at(-1).text;
  assert.match(text, /Yuborildi: 1\n❌ Xato: 1/);
  assert.match(text, /Guruh -1002 — 1 marta\n {2}CHAT_WRITE_FORBIDDEN/);
});

test("AI-only accounts reconnect after a server restart", async (t) => {
  const bot = await setup(t, { record: premium, open: false });
  await bot.runtime.start();
  await until(() => bot.runtime.getConnectedAccounts().length === 1, "qayta ulanish");
  await bot.write("Salom");
  await until(() => bot.sent.length === 1, "javob");
});

test("expired AI-only accounts are not reconnected", async (t) => {
  const bot = await setup(t, { record: { aiTrialUntil: new Date(Date.now() - day) }, open: false });
  await bot.runtime.start();
  await wait(50);
  assert.equal(bot.runtime.getConnectedAccounts().length, 0);
});

test("phone, lead and business helpers", () => {
  assert.deepEqual(findPhones("tel: +998 (90) 123-45-67"), ["998901234567"]);
  assert.deepEqual(findPhones("901234567 yoki 998 93 555 66 77"), ["998901234567", "998935556677"]);
  assert.deepEqual(findPhones("narxi 100 000 000 yoki 900000000 so'm, 2026-12-30, karta 8600 1234 5678 9012"), []);
  assert.deepEqual(extractLead("Xo'p [[lead: buyurtma"), { text: "Xo'p", lead: "buyurtma" });
  assert.deepEqual(extractLead("Oddiy javob"), { text: "Oddiy javob", lead: "" });
  assert.equal(buildBusinessPrompt({}), "");
});

test("statistics are saved in batches and old days are dropped", async () => {
  const saves = [];
  const days = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`2020-01-${String(i + 1).padStart(2, "0")}`, { sent: 1 }]));
  const stats = createStats({ days }, async (data) => { saves.push(data); });
  for (let i = 0; i < 5; i++) stats.add("sent");
  await stats.flush();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].total.sent, 5);
  assert.equal(Object.keys(saves[0].days).length, 30);
  assert.equal(stats.summary().today.sent, 5);
});
