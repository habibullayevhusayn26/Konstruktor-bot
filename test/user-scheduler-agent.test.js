"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { BotConstructor } = require("../bot-constructor");
const { registerUserScheduler } = require("../bots/user-scheduler");
const { buildBusinessPrompt, extractLead, findPhones } = require("../bots/user-scheduler/ai-agent");
const { createStats } = require("../bots/user-scheduler/stats");

const {
  isAiWorkingTime, minGapSeconds, nextSendAt, normalizeSendTimes, parseHoursRange,
} = require("../bots/user-scheduler/time-rules");

const crypto = require("node:crypto");

const USER = 77;

function initDataFor(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) });
  const check = [...params].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update("test-token").digest();
  params.set("hash", crypto.createHmac("sha256", secret).update(check).digest("hex"));
  return params.toString();
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition, label = "shart", timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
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
async function setup(t, { record = {}, answer = () => "Javob", keys = [{ _id: "k", keyEncrypted: "k", active: true }], open = true, dialogs = [] } = {}) {
  const env = { ...process.env };
  const originalFetch = global.fetch;
  process.env.TELEGRAM_API_ID = "1";
  process.env.TELEGRAM_API_HASH = "hash";
  const store = createStore(record);
  const ctx = { store, requests: [], sent: [], replies: [], ownerMessages: [], invoked: [], source: [], contacts: [], apiCalls: [], outgoing: null, incoming: null, nextId: 1000 };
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
    getDialogs: async () => dialogs,
    addEventHandler(handler, event) {
      if (event.incoming) ctx.incoming = handler;
      else ctx.outgoing = handler;
    },
    async getMessages(_peer, { ids }) { return ids ? ctx.source.filter((item) => ids.includes(item.id)) : [...ctx.source].reverse(); },
    async copyMessages(dialog, { messages }) {
      return messages.map((id) => {
        ctx.sent.push({ peer: dialog, copied: id });
        return { id: ctx.nextId++ };
      });
    },
    async forwardMessages(dialog, { messages }) {
      return messages.map((id) => {
        ctx.sent.push({ peer: dialog, forwarded: id });
        return { id: ctx.nextId++ };
      });
    },
    async invoke(request) {
      if (request.className === "contacts.GetContacts") {
        if (ctx.contacts instanceof Error) throw ctx.contacts;
        return { users: ctx.contacts };
      }
      ctx.invoked.push(request.className);
    },
    async sendMessage(peer, params) {
      if (ctx.blockedPeers?.includes(String(peer?.entity?.id))) {
        ctx.attempts = (ctx.attempts || 0) + 1;
        throw new Error("USER_BANNED_IN_CHANNEL");
      }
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
    publicApiBaseUrl: "https://bots.example",
    createSessionBot: (token, options) => {
      const session = new BotConstructor(token, options);
      session.sendMessage = async (chatId, text, sendOptions) => { ctx.replies.push({ chatId, text, options: sendOptions }); };
      session.answerCallbackQuery = async () => true;
      session.api = async (method, payload) => { ctx.apiCalls.push({ method, payload }); return {}; };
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
  ctx.send = (message) => bot.processUpdate({
    message: { message_id: ctx.nextId++, chat: { id: USER, type: "private" }, from: { id: USER }, ...message },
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

const tashkent = (value) => Date.parse(`${value}:00+05:00`);

test("AI working hours cover days off and shifts past midnight", () => {
  const office = { mode: "outside", from: "09:00", to: "18:00", days: [1, 2, 3, 4, 5] };
  assert.equal(isAiWorkingTime(office, tashkent("2026-12-28T10:00")), false, "dushanba, ish payti");
  assert.equal(isAiWorkingTime(office, tashkent("2026-12-28T18:00")), true);
  assert.equal(isAiWorkingTime(office, tashkent("2026-12-27T10:00")), true, "yakshanba");
  const night = { mode: "inside", from: "20:00", to: "02:00", days: [7] };
  assert.equal(isAiWorkingTime(night, tashkent("2026-12-28T01:00")), true, "yakshanbadan boshlangan");
  assert.equal(isAiWorkingTime(night, tashkent("2026-12-29T01:00")), false);
  assert.equal(isAiWorkingTime(null), true);
  assert.deepEqual(parseHoursRange("9:00 - 18.30"), { from: "09:00", to: "18:30" });
  assert.throws(() => parseHoursRange("25:00-18:00"));
});

test("exact send times are validated and the next one is found", () => {
  const now = tashkent("2026-12-28T09:00"); // dushanba
  const times = normalizeSendTimes({ weekly: [{ days: [5, 1], time: "9:00" }], dates: ["2026-12-29 15:00"] }, now);
  assert.equal(nextSendAt(times, now).getTime(), tashkent("2026-12-29T15:00"));
  assert.equal(nextSendAt(times, tashkent("2026-12-29T15:00")).getTime(), tashkent("2027-01-01T09:00"));
  assert.equal(nextSendAt({ weekly: times.weekly, dates: [] }, tashkent("2027-01-01T09:00")).getTime(), tashkent("2027-01-04T09:00"));
  assert.equal(normalizeSendTimes({ dates: ["2026-12-27 15:00"] }, now), null, "o'tgan sana");
  assert.equal(normalizeSendTimes({ dates: ["2027-02-31 15:00"] }, now), null);
  assert.equal(normalizeSendTimes({ weekly: [{ days: [1], time: "24:10" }] }, now), null);
  const gap = (weekly, dates) => minGapSeconds(normalizeSendTimes({ weekly, dates }, now), now);
  assert.equal(gap([{ days: [7], time: "23:58" }, { days: [1], time: "00:03" }]), 300);
  assert.equal(gap([{ days: [2], time: "15:05" }], ["2026-12-29 15:00"]), 300);
  assert.equal(gap([{ days: [1], time: "09:00" }]), Infinity);
});

test("AI stays silent outside the chosen hours", async (t) => {
  const bot = await setup(t, { record: premium });
  await bot.click("userbot:ai-hours-mode:outside");
  const now = new Date(Date.now() + 5 * 60 * 60_000);
  const at = (hours) => new Date(now.getTime() + hours * 60 * 60_000).toISOString().slice(11, 16);
  await bot.click("userbot:ai-hours-edit");
  await bot.text(`${at(-2)}-${at(2)}`); // hozir ish vaqti
  assert.equal(bot.store.record.aiHours.from, at(-2));
  await bot.write("Salom");
  await wait(80);
  assert.equal(bot.requests.length, 0);
  await bot.click("userbot:ai-hours-mode:inside");
  await bot.write("Salom");
  await until(() => bot.sent.length === 1, "javob");
});

const mainSchedule = (extra = {}) => ({
  message: "Reklama", intervalSeconds: 600, chatIds: ["-1001"], chatTitles: {}, enabled: false, nextRunAt: null, ...extra,
});

test("the user explains send times in words and AI turns them into a running schedule", async (t) => {
  const answers = [
    '{"action":"ask","text":"Soat nechada?"}',
    '```json\n{"action":"times","schedule":0,"weekly":[{"days":[1,5],"time":"18:00"}]}\n```',
    '{"action":"stop","schedule":0}',
    '{"action":"none"}',
    '{"action":"times","schedule":0,"weekly":[{"days":[1],"time":"26:00"}]}',
  ];
  const bot = await setup(t, { record: { ...premium, userSchedule: mainSchedule() }, answer: (n) => answers[n - 1] });
  await bot.text("dushanba va juma yubor");
  assert.equal(bot.replies.at(-1).text, "Soat nechada?");
  await bot.text("kechki 6 da");
  assert.equal(bot.requests[1].contents.length, 3, "oldingi savol esda");
  const saved = () => bot.store.record.userSchedule;
  assert.deepEqual(saved().sendTimes, { weekly: [{ time: "18:00", days: [1, 5] }], dates: [] });
  assert.equal(saved().enabled, true);
  assert.ok(new Date(saved().nextRunAt) > new Date());
  assert.match(bot.replies.at(-1).text, /Du, Ju 18:00/);
  assert.equal(bot.sent.length, 0, "darhol yuborilmaydi");
  await bot.text("to'xtat");
  assert.equal(saved().enabled, false);
  await bot.text("bugun havo qanday?");
  assert.match(bot.replies.at(-1).text, /Post vaqtini yozsangiz/);
  await bot.text("dushanba 26 da");
  assert.match(bot.replies.at(-1).text, /aniq tushunmadim/);
  assert.equal(saved().sendTimes.weekly[0].time, "18:00", "noto'g'ri javob saqlanmaydi");
  await bot.text("123456");
  assert.equal(bot.requests.length, 5, "kod AI'ga yuborilmaydi");
});

test("send times without a chosen chat are saved but not started; free plan keeps a 10 minute gap", async (t) => {
  const answers = [
    '{"action":"times","weekly":[{"days":[1],"time":"18:00"}]}',
    '{"action":"times","weekly":[{"days":[1],"time":"18:00"},{"days":[1],"time":"18:05"}]}',
  ];
  const bot = await setup(t, { record: { userSchedule: mainSchedule({ chatIds: [] }) }, answer: (n) => answers[n - 1] });
  await bot.text("dushanba 18:00 da");
  assert.match(bot.replies.at(-1).text, /Hali ishga tushmadi: Kamida bitta guruh/);
  assert.equal(bot.store.record.userSchedule.enabled, false);
  await bot.text("18:05 da ham");
  assert.match(bot.replies.at(-1).text, /kamida 10 daqiqa/);
  assert.equal(bot.store.record.userSchedule.sendTimes.weekly.length, 1);
});

test("a restricted account stops its schedule, a single blocking group does not", async (t) => {
  const userSchedule = mainSchedule({ chatIds: ["-1001", "-1002", "-1003", "-1004"] });
  const bot = await setup(t, { record: { ...premium, userSchedule } });
  const runNow = async (blockedPeers) => {
    Object.assign(bot, { blockedPeers, attempts: 0 });
    await bot.click("userbot:activate");
  };
  await runNow(["-1001"]);
  await until(() => bot.store.record.userSchedule.lastResult?.sent === 3, "bitta guruh bloklagan", 15_000);
  await until(() => bot.replies.concat(bot.ownerMessages).some(({ text }) => /yozish taqiqlangan/.test(text)), "xabar");
  assert.equal(bot.store.record.userSchedule.enabled, true);

  await bot.click("userbot:stop");
  await runNow(["-1001", "-1002", "-1003", "-1004"]);
  await until(() => bot.store.record.userSchedule.lastResult.sent === 0, "akkaunt cheklangan", 15_000);
  await until(() => bot.replies.concat(bot.ownerMessages).some(({ text }) => /@SpamBot/.test(text)), "tushuntirish");
  assert.equal(bot.store.record.userSchedule.enabled, false);
  assert.equal(bot.store.record.userSchedule.nextRunAt, null);
  assert.equal(bot.attempts, 3, "to'rtinchi chatga urinilmaydi");
});

test("a one-time post is sent once, a badly delayed one is skipped", async (t) => {
  const due = (ms) => {
    const date = new Date(Date.now() - ms).toISOString();
    return mainSchedule({ enabled: true, nextRunAt: date, sendTimes: { weekly: [], dates: [date] } });
  };
  const bot = await setup(t, {
    record: { ...premium, userSchedule: due(1000), extraSchedules: { s1: { ...due(2 * 60 * 60_000), message: "Kechikkan" } } },
  });
  await until(() => bot.store.record.extraSchedules.s1.enabled === false, "kechikkan jadval");
  await until(() => bot.store.record.userSchedule.enabled === false, "tugagan jadval");
  assert.deepEqual(bot.sent.map((item) => item.text), ["Reklama"]);
  assert.ok(bot.replies.some((item) => /yuborilmadi: bot o'sha payt/.test(item.text)));
});

test("message variants are added in a row, sent in turn and can be removed", async (t) => {
  const bot = await setup(t, { record: { ...premium, userSchedule: mainSchedule() } });
  const saved = () => bot.store.record.userSchedule;
  await bot.click("userbot:variant-add");
  await bot.text("Ikkinchi matn");
  await bot.text("Uchinchi matn");
  await bot.click("userbot:variants");
  assert.equal(saved().variants.length, 2);
  assert.match(bot.replies.at(-1).text, /1\. Reklama\n2\. Ikkinchi matn\n3\. Uchinchi matn/);
  assert.equal(bot.requests.length, 0);
  for (let round = 1; round <= 4; round++) {
    await bot.click("userbot:activate");
    await until(() => bot.sent.length === round && saved().lastResult && saved().variantIndex === round % 3, `${round}-yuborish`);
    await bot.click("userbot:stop");
    await wait(20);
  }
  assert.deepEqual(bot.sent.map((item) => item.text), ["Reklama", "Ikkinchi matn", "Uchinchi matn", "Reklama"]);
  await bot.click("userbot:variant-remove:0");
  assert.equal(saved().messageRef.text, "Ikkinchi matn");
  assert.equal(saved().variants.length, 1);
  await bot.click(`userbot:variant-remove:${saved().variants[0].messageIds[0]}`);
  assert.equal(saved().variants.length, 0);
});

test("premium emojis stay premium in the variants list and are never cut in half", async (t) => {
  const text = "👆 a<b " + "x".repeat(52) + "👍 oxiri"; // 👍 60-belgida turadi
  const emoji = (offset, id) => ({ type: "custom_emoji", offset, length: 2, custom_emoji_id: id });
  const bot = await setup(t, {
    record: { ...premium, userSchedule: mainSchedule({
      message: "",
      messageRef: { messageIds: [5], forwarded: false, description: "matn", text, entities: [emoji(0, "111"), emoji(59, "222")] },
    }) },
  });
  assert.equal(text.indexOf("👍"), 59);
  await bot.click("userbot:variants");
  const shown = bot.replies.at(-1).text;
  assert.ok(shown.endsWith(`1. <tg-emoji emoji-id="111">👆</tg-emoji> a&lt;b ${"x".repeat(52)}…`), shown);
});

const people = [88, 99].map((id) => ({ isUser: true, title: `Odam ${id}`, entity: { id, className: "User", firstName: `Odam ${id}` } }));
const personalSent = (bot) => bot.sent.map((item) => [item.peer.entity.id, item.text]);

test("a message to all private chats is scheduled in words, listed and can be cancelled", async (t) => {
  const answers = [
    '{"action":"ask","text":"Soat nechada?"}',
    '{"action":"times","dates":["2020-01-01 10:00"]}',
    () => JSON.stringify({ action: "times", dates: [new Date(Date.now() + 29 * 60 * 60_000).toISOString().slice(0, 16).replace("T", " ")] }),
    '{"action":"personal"}',
  ];
  const bot = await setup(t, {
    record: premium, dialogs: people,
    answer: (n) => (typeof answers[n - 1] === "function" ? answers[n - 1]() : answers[n - 1]),
  });
  const plans = () => Object.entries(bot.store.record.personalPlans || {});
  await bot.click("userbot:personal-all");
  await until(() => /Qabul qiluvchilar: 2 ta/.test(bot.replies.at(-1).text), "xabar so'raldi");
  await bot.text("Bayram muborak!");
  assert.ok(bot.buttons().some((button) => button.callback_data === "userbot:personal-later"));
  await bot.click("userbot:personal-later");
  await bot.text("ertaga");
  assert.equal(bot.replies.at(-1).text, "Soat nechada?");
  await bot.text("kecha 10 da");
  assert.match(bot.replies.at(-1).text, /o'tib ketgan/);
  assert.equal(plans().length, 0);
  await bot.text("ertaga 10 da");
  assert.match(bot.replies.at(-1).text, /Xabar rejalashtirildi[\s\S]*2 ta shaxsiy chat/);
  assert.equal(plans().length, 1);
  assert.deepEqual(plans()[0][1].peerIds, ["88", "99"]);
  assert.equal(bot.sent.length, 0);
  await bot.click("userbot:personal-plans");
  assert.match(bot.replies.at(-1).text, /Bayram muborak!/);
  await bot.click(`userbot:personal-plan-cancel:${plans()[0][0]}`);
  assert.equal(plans().length, 0);
  await bot.text("lichkadagi hammaga ertaga yubor");
  assert.match(bot.replies.at(-1).text, /SHAXSIY XABAR/);
});

test("a due private message is sent once after a restart and a badly delayed one is skipped", async (t) => {
  const plan = (text, agoMs) => ({ text, entities: [], peerIds: ["88", "99"], at: new Date(Date.now() - agoMs).toISOString() });
  const bot = await setup(t, {
    dialogs: people, open: false,
    // AI muddati tugagan: akkauntni faqat reja qayta ulaydi.
    record: { aiTrialUntil: new Date(Date.now() - day), personalPlans: { p1: plan("Aksiya", 1000), p2: plan("Eski", 2 * 60 * 60_000) } },
  });
  await bot.runtime.start();
  await until(() => bot.replies.some((item) => /yuborish yakunlandi/.test(item.text)), "hisobot");
  assert.deepEqual(personalSent(bot), [[88, "Aksiya"], [99, "Aksiya"]]);
  assert.deepEqual(bot.store.record.personalPlans, {});
  assert.ok(bot.replies.some((item) => /yuborilmadi: bot o'sha payt/.test(item.text)));
});

const askedForMessage = (bot, count) =>
  until(() => new RegExp(`Qabul qiluvchilar: ${count} ta`).test(bot.replies.at(-1).text), "xabar so'raldi");
const deliveries = (bot) => bot.sent.map(({ peer, copied, forwarded, text }) => [peer.entity.id, copied ?? forwarded ?? text]);

test("private messages keep media, captions, albums and rich formatting by copying the original", async (t) => {
  const bot = await setup(t, { record: premium, dialogs: people });
  const date = 1_800_000_000;
  const media = { className: "MessageMediaDocument" };
  bot.source = [
    { id: 4, out: true, date, message: "Boshqa izoh", media },
    { id: 5, out: true, date, message: "Aksiya 🔥", media },
    { id: 6, out: false, date, message: "Aksiya 🔥", media }, // botning o'z javobi
    { id: 7, out: true, date: date + 5, message: "Albom", media, groupedId: 1n },
    { id: 8, out: true, date: date + 5, message: "", media, groupedId: 1n },
    { id: 9, out: true, date: date + 9, message: "", richMessage: {} },
  ];
  const sendAll = async (messages) => {
    bot.sent.length = 0;
    await bot.click("userbot:personal-all");
    await askedForMessage(bot, 2);
    for (const message of messages) await bot.send(message);
    await until(() => /XABAR KO'RINISHI/.test(bot.replies.at(-1).text), "ko'rinish");
    await bot.click("userbot:personal-send");
    await until(() => /yuborish yakunlandi/.test(bot.replies.at(-1).text), "hisobot");
  };
  await sendAll([{ date, video: {}, caption: "Aksiya 🔥" }]);
  assert.deepEqual(deliveries(bot), [[88, 5], [99, 5]]);
  assert.equal(bot.apiCalls.filter((call) => call.method === "copyMessage").length, 1);

  await sendAll([
    { date: date + 5, photo: [{}], caption: "Albom", media_group_id: "1" },
    { date: date + 5, photo: [{}], media_group_id: "1" },
  ]);
  assert.deepEqual(deliveries(bot), [[88, 7], [88, 8], [99, 7], [99, 8]]);

  await sendAll([{ date: date + 9, rich_message: {}, forward_origin: { type: "channel" } }]);
  assert.deepEqual(bot.sent.map((item) => item.forwarded), [9, 9]);
});

test("a private media message that cannot be matched for certain is never sent", async (t) => {
  const bot = await setup(t, { record: premium, dialogs: people });
  const media = { className: "MessageMediaPhoto" };
  bot.source = [1, 2].map((id) => ({ id, out: true, date: 100, message: "", media }));
  await bot.click("userbot:personal-all");
  await askedForMessage(bot, 2);
  await bot.send({ date: 100, photo: [{}] });
  assert.match(bot.replies.at(-1).text, /aniq topib bo'lmadi/);
  await bot.click("userbot:personal-send");
  assert.equal(bot.sent.length, 0);
});

test("excluded chats are skipped when sending to everyone, also in scheduled messages", async (t) => {
  const bot = await setup(t, {
    record: { ...premium, personalPlans: {
      p1: { text: "Reja", entities: [], peerIds: ["88", "99"], all: true, at: new Date(Date.now() + 400).toISOString() },
    } },
    dialogs: people,
  });
  const initData = initDataFor(USER);
  await bot.click("userbot:personal-all");
  await askedForMessage(bot, 2);
  assert.ok(bot.buttons().some((button) => button.web_app?.url.endsWith("/user-scheduler/chats/1?mode=exclude")));
  assert.deepEqual(await bot.runtime.handleApiRequest("exclude-private-chats", { initData, peerIds: ["88", "12345"] }), { excludedCount: 1 });
  await askedForMessage(bot, 1);
  assert.deepEqual((await bot.runtime.handleApiRequest("private-chats", { initData })).excludedPeerIds, ["88"]);
  await until(() => bot.replies.some((item) => /yuborish yakunlandi/.test(item.text)), "reja");
  assert.deepEqual(deliveries(bot), [[99, "Reja"]]);
  await bot.text("Salom");
  await bot.click("userbot:personal-send");
  await until(() => bot.sent.length === 2, "yuborildi");
  assert.deepEqual(deliveries(bot)[1], [99, "Salom"]);
  await bot.runtime.handleApiRequest("exclude-private-chats", { initData, peerIds: [] });
  assert.deepEqual(bot.store.record.personalExcluded, []);
});

test("contacts without a chat can be excluded and survive a failed contacts request", async (t) => {
  const bot = await setup(t, { record: premium, dialogs: people });
  const initData = initDataFor(USER);
  const api = (action, body) => bot.runtime.handleApiRequest(action, { initData, ...body });
  bot.contacts = [
    { id: 501, className: "User", firstName: "Vali" },
    { id: 99, className: "User", firstName: "Anvar" },
    { id: 502, className: "User", firstName: "Bot", bot: true },
    { id: USER, className: "User", firstName: "O'zim" },
  ];
  assert.equal((await api("private-chats")).contacts, undefined);
  assert.deepEqual((await api("private-chats", { contacts: true })).contacts, [
    { peerId: "99", title: "Anvar" }, { peerId: "501", title: "Vali" },
  ]);
  assert.deepEqual(await api("exclude-private-chats", { peerIds: ["99", "501", "502"] }), { excludedCount: 2 });
  assert.match(bot.replies.at(-1).text, /2 kishi[\s\S]*1 ta chatga/);
  bot.contacts = new Error("FLOOD");
  assert.deepEqual((await api("private-chats", { contacts: true })).contacts, []);
  await api("exclude-private-chats", { peerIds: ["501"] });
  assert.deepEqual(bot.store.record.personalExcluded, ["501"]);
});
