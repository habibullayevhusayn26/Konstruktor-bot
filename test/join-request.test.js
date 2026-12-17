const test = require("node:test");
const assert = require("node:assert/strict");

const { BotConstructor } = require("../bot-constructor");
const registerJoinRequest = require("../bots/join-request");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    const value = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      if ("$exists" in cond && (value !== undefined) !== cond.$exists) return false;
      if ("$in" in cond && !cond.$in.includes(value)) return false;
      if ("$lte" in cond && !(value != null && value <= cond.$lte)) return false;
      if ("$gte" in cond && !(value != null && value >= cond.$gte)) return false;
      if ("$ne" in cond && value === cond.$ne) return false;
      return true;
    }
    if (Array.isArray(value)) return value.includes(cond);
    return value === cond;
  });
}

function fakeCollection() {
  const docs = new Map();
  const list = (filter) => [...docs.values()].filter((d) => matches(d, filter));
  return {
    docs,
    async findOne(filter) {
      return list(filter)[0] ? structuredClone(list(filter)[0]) : null;
    },
    async countDocuments(filter = {}) {
      return list(filter).length;
    },
    find(filter = {}) {
      let result = list(filter);
      const cursor = {
        sort(spec) {
          const [[key, dir]] = Object.entries(spec);
          result.sort((a, b) => (a[key] > b[key] ? dir : a[key] < b[key] ? -dir : 0));
          return cursor;
        },
        skip(n) { result = result.slice(n); return cursor; },
        limit(n) { result = result.slice(0, n); return cursor; },
        async toArray() { return result.map((d) => structuredClone(d)); },
      };
      return cursor;
    },
    async updateOne(filter, update, options = {}) {
      let doc = list(filter)[0];
      let upserted = false;
      if (!doc) {
        if (!options.upsert) return { matchedCount: 0, modifiedCount: 0 };
        doc = { _id: filter._id };
        Object.assign(doc, update.$setOnInsert || {});
        docs.set(doc._id, doc);
        upserted = true;
      }
      Object.assign(doc, update.$set || {});
      for (const [key, n] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + n;
      for (const [key, v] of Object.entries(update.$addToSet || {})) {
        doc[key] = Array.isArray(doc[key]) ? doc[key] : [];
        if (!doc[key].includes(v)) doc[key].push(v);
      }
      for (const [key, v] of Object.entries(update.$pull || {})) {
        if (Array.isArray(doc[key])) doc[key] = doc[key].filter((item) => item !== v);
      }
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: upserted ? 1 : 0 };
    },
    async updateMany(filter, update) {
      const found = list(filter);
      for (const doc of found) Object.assign(doc, update.$set || {});
      return { matchedCount: found.length, modifiedCount: found.length };
    },
    async deleteOne(filter) {
      const doc = list(filter)[0];
      if (doc) docs.delete(doc._id);
    },
    async deleteMany(filter) {
      for (const doc of list(filter)) docs.delete(doc._id);
    },
  };
}

const OWNER = 500;
const CHANNEL = { id: -100777, type: "channel", title: "Maxfiy kanal" };

function setup({ legacy = false, connect = true } = {}) {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const calls = [];
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "createChatInviteLink") return { invite_link: "https://t.me/+abc" };
    return { message_id: calls.length };
  };
  const db = {
    JoinChats: fakeCollection(),
    JoinRequests: fakeCollection(),
    JoinSettings: fakeCollection(),
  };
  if (!legacy) db.JoinSettings.docs.set("main", { _id: "main", multiUser: true });
  if (connect) {
    db.JoinChats.docs.set(CHANNEL.id, {
      _id: CHANNEL.id, title: CHANNEL.title, type: "channel", mode: "manual", delay: 0,
      notify: true, welcome: null, approved: 0, declined: 0, addedAt: new Date(), managers: [OWNER],
    });
  }
  const controls = registerJoinRequest(bot, {
    doc: { _id: 1, ownerId: OWNER, username: "zayavka_bot" },
    ...db,
  });
  return { bot, calls, db, controls };
}

const joinRequest = (userId, chat = CHANNEL) => ({
  chat_join_request: {
    chat,
    from: { id: userId, first_name: `User${userId}` },
    user_chat_id: userId,
    date: Math.floor(Date.now() / 1000),
  },
});
const callback = (data, from = OWNER) => ({
  callback_query: {
    id: "cb",
    from: { id: from },
    message: { chat: { id: from, type: "private" }, message_id: 9 },
    data,
  },
});

test("join-request bot type is registered with a price", () => {
  assert.equal(BOT_TYPES["join-request"].module, "join-request");
  assert.equal(getBillingSettings({}).prices["join-request"].enabled, true);
  assert.equal(BOT_TYPES.game, undefined);
});

test("bot asks Telegram for join request and member updates", () => {
  const { bot } = setup();
  assert.ok(bot.allowedUpdates().includes("chat_join_request"));
  assert.ok(bot.allowedUpdates().includes("my_chat_member"));
  assert.ok(!new BotConstructor("1:x").allowedUpdates().includes("chat_join_request"));
});

test("auto mode approves immediately and sends a welcome message", async () => {
  const { bot, calls, db } = setup();
  await db.JoinChats.updateOne({ _id: CHANNEL.id }, { $set: { title: "Maxfiy kanal", mode: "auto", delay: 0 } }, { upsert: true });
  await bot.processUpdate(joinRequest(42));
  assert.ok(calls.some((c) => c.method === "approveChatJoinRequest" && c.payload.user_id === 42));
  const welcome = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === 42);
  assert.match(welcome.payload.text, /User42/);
  assert.equal((await db.JoinRequests.findOne({ _id: `${CHANNEL.id}:42` })).status, "approved");
  assert.equal((await db.JoinChats.findOne({ _id: CHANNEL.id })).approved, 1);
});

test("manual mode notifies the owner and approves from the notification", async () => {
  const { bot, calls, db } = setup();
  await bot.processUpdate(joinRequest(43));
  assert.ok(!calls.some((c) => c.method === "approveChatJoinRequest"));
  const notice = calls.find((c) => c.method === "sendMessage" && c.payload.chat_id === OWNER);
  assert.match(notice.payload.text, /Yangi zayavka/);
  assert.equal(notice.payload.reply_markup.inline_keyboard[0][0].callback_data, `jr:ny:${CHANNEL.id}:43`);

  await bot.processUpdate(callback(`jr:ny:${CHANNEL.id}:43`));
  assert.ok(calls.some((c) => c.method === "approveChatJoinRequest" && c.payload.user_id === 43));
  assert.equal((await db.JoinRequests.findOne({ _id: `${CHANNEL.id}:43` })).status, "approved");

  // ikkinchi bosish qayta qabul qilmaydi
  const before = calls.filter((c) => c.method === "approveChatJoinRequest").length;
  await bot.processUpdate(callback(`jr:ny:${CHANNEL.id}:43`));
  assert.equal(calls.filter((c) => c.method === "approveChatJoinRequest").length, before);
});

test("non-admins cannot use the panel buttons", async () => {
  const { bot, calls } = setup();
  await bot.processUpdate(joinRequest(44));
  await bot.processUpdate(callback(`jr:ny:${CHANNEL.id}:44`, 999));
  assert.ok(!calls.some((c) => c.method === "approveChatJoinRequest"));
  assert.ok(calls.some((c) => c.method === "answerCallbackQuery" && c.payload.show_alert));
});

test("delayed auto approval runs from the due queue", async () => {
  const { bot, calls, db, controls } = setup();
  await db.JoinChats.updateOne({ _id: CHANNEL.id }, { $set: { title: "K", mode: "auto", delay: 30 } }, { upsert: true });
  await bot.processUpdate(joinRequest(45));
  assert.ok(!calls.some((c) => c.method === "approveChatJoinRequest"));
  await db.JoinRequests.updateOne({ _id: `${CHANNEL.id}:45` }, { $set: { dueAt: new Date(Date.now() - 1000) } });
  await controls.processDue();
  assert.ok(calls.some((c) => c.method === "approveChatJoinRequest" && c.payload.user_id === 45));
});

test("bulk approve processes every pending request", async () => {
  const { bot, calls } = setup();
  for (const id of [61, 62, 63]) await bot.processUpdate(joinRequest(id));
  await bot.processUpdate(callback(`jr:ba:${CHANNEL.id}`));
  const approved = calls.filter((c) => c.method === "approveChatJoinRequest").map((c) => c.payload.user_id);
  assert.deepEqual(approved.sort(), [61, 62, 63]);
});

test("expired requests are marked instead of failing forever", async () => {
  const { bot, calls, db } = setup();
  await bot.processUpdate(joinRequest(70));
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "approveChatJoinRequest") throw new Error("Bad Request: HIDE_REQUESTER_MISSING");
    return { message_id: 1 };
  };
  await bot.processUpdate(callback(`jr:ny:${CHANNEL.id}:70`));
  assert.equal((await db.JoinRequests.findOne({ _id: `${CHANNEL.id}:70` })).status, "expired");
});

test("bot promoted by the owner registers the chat", async () => {
  const { bot, calls, db } = setup();
  await bot.processUpdate({
    my_chat_member: {
      chat: CHANNEL,
      from: { id: OWNER },
      new_chat_member: { status: "administrator", can_invite_users: true },
    },
  });
  assert.equal((await db.JoinChats.findOne({ _id: CHANNEL.id })).mode, "manual");
  assert.ok(calls.some((c) => c.method === "sendMessage" && /administrator qilindi/.test(c.payload.text)));
});

test("owner panel opens on /start and lists pending requests", async () => {
  const { bot, calls } = setup();
  await bot.processUpdate(joinRequest(80));
  await bot.processUpdate({
    message: { message_id: 1, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "/start" },
  });
  const panel = calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === OWNER).pop();
  assert.match(panel.payload.text, /Kutilayotgan so'rovlar: <b>1<\/b>/);
  await bot.processUpdate(callback("jr:p:all:0"));
  const list = calls.filter((c) => c.method === "editMessageText").pop();
  assert.match(list.payload.text, /User80/);
});

test("export builds summary and safe CSV files", () => {
  const { buildExport } = registerJoinRequest;
  const created = new Date("2026-12-17T05:00:00Z");
  const requests = [
    { chatId: -1, userId: 1, firstName: "=HYPERLINK(1)", username: "a", status: "approved", createdAt: created, processedAt: new Date(created.getTime() + 120_000), processedBy: "auto" },
    { chatId: -1, userId: 2, firstName: 'Ali; "Vali"', status: "declined", createdAt: created, processedAt: created, processedBy: 500 },
    { chatId: -1, userId: 3, firstName: "Sardor", status: "pending", createdAt: created },
  ];
  const data = buildExport(requests, new Map([[-1, "Kanal"]]), { days: 0, scopeTitle: "Kanal" });
  assert.equal(data.counts.total, 3);
  assert.match(data.summary, /Qabul: <b>1<\/b>/);
  assert.match(data.summary, /Qabul ulushi: <b>50%<\/b>/);
  assert.match(data.summary, /2 daqiqa/);
  assert.ok(data.requestsCsv.startsWith("\uFEFF"));
  assert.match(data.requestsCsv, /;'=HYPERLINK\(1\);/);
  assert.match(data.requestsCsv, /"Ali; ""Vali""";/);
  assert.match(data.dailyCsv, /2026-12-17;Kanal;3;1;1;1;0;50/);
});

test("export button sends two CSV documents to the admin", async () => {
  const { bot } = setup();
  const docs = [];
  bot.sendDocument = async (chatId, buffer, filename, options) => {
    docs.push({ chatId, text: buffer.toString("utf8"), filename, options });
  };
  await bot.processUpdate(joinRequest(90));
  await bot.processUpdate(callback("jr:ex:all:0"));
  assert.equal(docs.length, 2);
  assert.equal(docs[0].chatId, OWNER);
  assert.match(docs[0].filename, /^zayavkalar_barcha_.*\.csv$/);
  assert.match(docs[0].text, /User90/);
  assert.match(docs[0].options.caption, /Jami so'rovlar: <b>1<\/b>/);
  assert.match(docs[1].filename, /^kunlik_statistika_/);
});

test("every user manages only their own chats", async () => {
  const { bot, calls, db } = setup();
  const OTHER = 600;
  const OTHER_GROUP = { id: -100888, type: "supergroup", title: "Boshqa guruh" };
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "getChat") return OTHER_GROUP;
    if (method === "getChatMember") {
      return payload.user_id === 1
        ? { status: "administrator", can_invite_users: true }
        : { status: "creator" };
    }
    return { message_id: calls.length };
  };

  // Boshqa foydalanuvchi o'z guruhini ulaydi.
  await bot.processUpdate({
    message: { message_id: 1, chat: { id: OTHER, type: "private" }, from: { id: OTHER }, chat_shared: { request_id: 4102, chat_id: OTHER_GROUP.id } },
  });
  assert.deepEqual((await db.JoinChats.findOne({ _id: OTHER_GROUP.id })).managers, [OTHER]);

  // Uning paneli faqat o'z guruhini ko'rsatadi.
  await bot.processUpdate(callback("jr:chats", OTHER));
  const list = calls.filter((c) => c.method === "editMessageText").pop();
  const titles = list.payload.reply_markup.inline_keyboard.flat().map((b) => b.text).join("|");
  assert.match(titles, /Boshqa guruh/);
  assert.doesNotMatch(titles, /Maxfiy kanal/);

  // Begona chatni boshqara olmaydi.
  await bot.processUpdate(joinRequest(91));
  await bot.processUpdate(callback(`jr:ny:${CHANNEL.id}:91`, OTHER));
  await bot.processUpdate(callback(`jr:m:${CHANNEL.id}:auto`, OTHER));
  assert.ok(!calls.some((c) => c.method === "approveChatJoinRequest"));
  assert.equal((await db.JoinChats.findOne({ _id: CHANNEL.id })).mode, "manual");

  // Zayavka xabari faqat o'sha chat boshqaruvchilariga boradi.
  await bot.processUpdate(joinRequest(92, OTHER_GROUP));
  const notices = calls.filter((c) => c.method === "sendMessage" && /Yangi zayavka/.test(c.payload.text));
  assert.deepEqual(notices.map((c) => c.payload.chat_id), [OWNER, OTHER]);
});

test("a regular user's /start opens their own empty panel", async () => {
  const { bot, calls } = setup();
  await bot.processUpdate({
    message: { message_id: 1, chat: { id: 700, type: "private" }, from: { id: 700 }, text: "/start" },
  });
  const panel = calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === 700).pop();
  assert.match(panel.payload.text, /Sizning kanal\/guruhlaringiz: <b>0<\/b>/);
});

test("disconnecting keeps the chat for its other managers", async () => {
  const { bot, db } = setup();
  await db.JoinChats.updateOne({ _id: CHANNEL.id }, { $addToSet: { managers: 600 } });
  await bot.processUpdate(joinRequest(93));
  await bot.processUpdate(callback(`jr:xo:${CHANNEL.id}`, 600));
  assert.deepEqual((await db.JoinChats.findOne({ _id: CHANNEL.id })).managers, [OWNER]);
  assert.ok(await db.JoinRequests.findOne({ _id: `${CHANNEL.id}:93` }));
  await bot.processUpdate(callback(`jr:xo:${CHANNEL.id}`, OWNER));
  assert.equal(await db.JoinChats.findOne({ _id: CHANNEL.id }), null);
  assert.equal(await db.JoinRequests.findOne({ _id: `${CHANNEL.id}:93` }), null);
});

test("legacy shared chats are migrated to the bot owner and old admins", async () => {
  const { bot, db, controls } = setup({ legacy: true, connect: false });
  db.JoinSettings.docs.set("main", { _id: "main", admins: [321] });
  db.JoinChats.docs.set(CHANNEL.id, { _id: CHANNEL.id, title: "Eski", mode: "manual", addedAt: new Date() });
  await controls.start();
  await controls.stop();
  assert.deepEqual((await db.JoinChats.findOne({ _id: CHANNEL.id })).managers, [OWNER, 321]);
  assert.equal((await db.JoinSettings.findOne({ _id: "main" })).multiUser, true);
  // Ko'chirishdan keyin paydo bo'lgan egasiz chat hech kimga biriktirilmaydi.
  await bot.processUpdate(joinRequest(94, { id: -100999, type: "channel", title: "Yangi" }));
  assert.equal((await db.JoinChats.findOne({ _id: -100999 })).managers, undefined);
});
