"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { BotConstructor } = require("../bot-constructor");
const { BOT_TYPES } = require("../bots/generated-file");
const {
  buildMiniAppUrl,
  buildPersonalChatPickerUrl,
  formatInterval,
  getDialogKind,
  makeAutoFooter,
  normalizePhoneNumber,
  parseInterval,
  purchasePremiumWithBalance,
  registerUserScheduler,
  validateWebAppInitData,
} = require("../bots/user-scheduler");

function signedInitData(botToken, userId, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams({
    auth_date: String(authDate),
    query_id: "query-1",
    user: JSON.stringify({ id: userId }),
    signature: "third-party-signature",
  });
  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

function copyUserRecord(record) {
  return {
    ...record,
    ...(record.userSchedule ? { userSchedule: { ...record.userSchedule } } : {}),
    ...(record.userAccount ? { userAccount: { ...record.userAccount } } : {}),
  };
}

function createUserSchedulerStore() {
  const records = new Map();
  const keyFor = ({ botId, userId }) => `${botId}:${userId}`;
  const collection = {
    async updateOne(filter, update, options = {}) {
      const key = keyFor(filter);
      let record = records.get(key);
      const inserted = !record;
      if (!record && !options.upsert) return { matchedCount: 0 };
      if (!record) record = { botId: filter.botId, userId: filter.userId };
      if (inserted && update.$setOnInsert) Object.assign(record, update.$setOnInsert);
      // "extraSchedules.id" kabi nuqtali yo'llar MongoDB'dagidek ishlaydi.
      const parentOf = (path) => path.split(".").slice(0, -1)
        .reduce((parent, key) => (parent[key] ||= {}), record);
      for (const [path, value] of Object.entries(update.$set || {})) {
        parentOf(path)[path.split(".").at(-1)] = value;
      }
      for (const path of Object.keys(update.$unset || {})) {
        delete parentOf(path)[path.split(".").at(-1)];
      }
      records.set(key, record);
      return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
    },
    async findOne(filter) {
      const record = records.get(keyFor(filter));
      return record ? copyUserRecord(record) : null;
    },
    find(filter) {
      return {
        toArray: async () => [...records.values()]
          .filter((record) =>
            record.botId === filter.botId &&
            (filter["userSchedule.enabled"] !== true || record.userSchedule?.enabled === true),
          )
          .map(copyUserRecord),
      };
    },
    async deleteMany(filter) {
      for (const [key, record] of records) {
        if (record.botId === filter.botId) records.delete(key);
      }
    },
  };
  return { collection, records };
}

function registerTestScheduler(bot, options) {
  const store = createUserSchedulerStore();
  const replies = options.replies || [];
  const callbackAnswers = options.callbackAnswers || [];
  const createSessionBot = options.createSessionBot || ((token, botOptions) => {
    const sessionBot = new BotConstructor(token, botOptions);
    sessionBot.sendMessage = async (chatId, text, sendOptions) => {
      replies.push({ chatId, text, options: sendOptions });
    };
    sessionBot.answerCallbackQuery = async (id, answerOptions) => {
      callbackAnswers.push({ id, options: answerOptions });
    };
    return sessionBot;
  });
  const runtime = registerUserScheduler(bot, {
    aiBatchDelayMs: 20,
    ...options,
    Bots: options.Bots || { updateOne: async () => ({ matchedCount: 1 }) },
    UserSchedulerUsers: store.collection,
    createSessionBot,
  });
  return { runtime, userRecords: store.records, replies, callbackAnswers };
}

async function waitForCondition(condition, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("user scheduler is registered as a generated bot type", () => {
  assert.equal(BOT_TYPES["user-scheduler"].module, "user-scheduler");
  assert.equal(BOT_TYPES["user-scheduler"].runtime, undefined);
  assert.equal(typeof require("../bots/user-scheduler"), "function");
});

test("User Bot disables the loading status without changing other bot defaults", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "..", "bot.js"), "utf8");
  assert.match(source, /disableLoading: doc\.type === "user-scheduler"/);
  assert.match(
    fs.readFileSync(path.join(__dirname, "..", "bot-constructor.js"), "utf8"),
    /if \(this\.options\.disableLoading\)/,
  );
});

test("user scheduler interval supports ten seconds to thirty days", () => {
  assert.equal(parseInterval("00:00:10"), 10);
  assert.equal(parseInterval("00:01:30"), 90);
  assert.equal(parseInterval("01:30"), 5_400);
  assert.equal(parseInterval("720:00:00"), 2_592_000);
  assert.equal(formatInterval(90), "00:01:30");
  assert.equal(formatInterval(5_400), "01:30:00");
  assert.throws(() => parseInterval("00:00:09"), /10 soniya/);
  assert.throws(() => parseInterval("720:00:01"), /30 kundan/);
  assert.throws(() => parseInterval("1h"), /soat:daqiqa/);
});

test("auto-message footer preserves base content and adds one blank line", () => {
  assert.equal(
    makeAutoFooter("habibullayev_28"),
    "\n\nXabar @habibullayev_28 orqali yuborildi!",
  );
  assert.equal(makeAutoFooter("@habibullayev_28"), "\n\nXabar @habibullayev_28 orqali yuborildi!");
  assert.equal(makeAutoFooter(""), "");
});

test("footer is embedded in original message and never sent separately", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /sendAutoFooterMessage\(/);
  assert.match(source, /buildTextSendParams\(schedule\.messageRef\.text/);
  assert.match(source, /text: captionParams\.message/);
});

test("footer uses the live bot username instead of a stale username", async () => {
  const bot = new BotConstructor("test-token");
  bot.api = async (method) => method === "getMe"
    ? { username: "live_bot_name" }
    : true;
  const { runtime } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77, username: "stale_bot_name" },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });
  await runtime.stop();
  assert.equal(makeAutoFooter("live_bot_name"), "\n\nXabar @live_bot_name orqali yuborildi!");
});

test("Premium purchase belongs to User Bot and not Konstruktor billing", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const userScheduler = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  const constructorBot = fs.readFileSync(
    path.join(__dirname, "..", "bot.js"),
    "utf8",
  );
  assert.match(userScheduler, /PREMIUM TARIF/);
  assert.match(userScheduler, /sendInvoice/);
  assert.match(userScheduler, /currency: "XTR"/);
  assert.doesNotMatch(constructorBot, /callback_data: "premium/);
  assert.doesNotMatch(constructorBot, /PREMIUM TARIF/);
});

test("User Bot Premium supports Stars, TolovAPI, and balance purchases", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const userScheduler = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  const adminPanel = fs.readFileSync(
    path.join(__dirname, "..", "bots", "admin-panel.js"),
    "utf8",
  );
  assert.match(userScheduler, /premium:buy:\(1\|3\|12\)/);
  assert.match(userScheduler, /sendPremiumInvoice/);
  assert.match(userScheduler, /currency: "XTR"/);
  assert.match(userScheduler, /successful_payment/);
  assert.match(userScheduler, /premium:autobuy/);
  assert.match(userScheduler, /premium:balance/);
  assert.match(userScheduler, /tolovPayments\.create/);
  assert.doesNotMatch(userScheduler, /premium:card|pendingCardPremium|pendingUniqueTopups|autoPaymentEnabled|HumoCardBot|CardXabarBot/);
  assert.match(adminPanel, /Premium sozlamalari/);
  assert.match(adminPanel, /premium-stars/);
  assert.match(adminPanel, /premium-tolov-prices/);
  assert.doesNotMatch(adminPanel, /premium-card|premium-auto|premium:auto-account|Avtotolov botlarini sozlash/);
});

test("admin can edit TolovAPI Premium prices while Stars purchase stays independent", async () => {
  const saved = [];
  const bot = new BotConstructor("test-token");
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    type: "user-scheduler",
    premiumSettings: { stars: { 1: 100, 3: 250, 12: 800 } },
  };
  bot.config = doc;
  const { registerAdminPanel } = require("../bots/admin-panel");
  registerAdminPanel(bot, {
    doc,
    Bots: {
      updateOne: async (_filter, update) => {
        saved.push(update.$set.premiumSettings);
        return { matchedCount: 1 };
      },
    },
    Subs: { countDocuments: async () => 0 },
  });
  const replies = [];
  bot.sendMessage = async (chatId, text) => replies.push({ chatId, text });
  bot.answerCallbackQuery = async () => ({});

  await bot.processUpdate({
    callback_query: {
      id: "open-premium",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 1 },
      data: "admin:premium:tolov",
    },
  });
  await bot.processUpdate({
    message: {
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "60000/150000/450000",
    },
  });

  assert.deepEqual(saved[0].tolovApiPrices, { 1: 60000, 3: 150000, 12: 450000 });
});

test("admin stores TolovAPI credentials encrypted and deletes the submitted key message", async () => {
  const saved = [];
  const apiCalls = [];
  const replies = [];
  const bot = new BotConstructor("test-token");
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    type: "user-scheduler",
    premiumSettings: {},
  };
  bot.config = doc;
  const { registerAdminPanel } = require("../bots/admin-panel");
  registerAdminPanel(bot, {
    doc,
    Bots: {
      updateOne: async (_filter, update) => {
        saved.push(update.$set.premiumSettings);
        return { matchedCount: 1 };
      },
    },
    Subs: { countDocuments: async () => 0 },
    encryptSecret: () => "ciphertext-test",
  });
  bot.sendMessage = async (chatId, text) => {
    replies.push({ chatId, text });
    return { message_id: replies.length };
  };
  bot.answerCallbackQuery = async () => ({});
  bot.api = async (method, payload) => {
    apiCalls.push({ method, payload });
    return { message_id: apiCalls.length };
  };

  await bot.processUpdate({
    callback_query: {
      id: "set-shop-id",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 1 },
      data: "admin:premium:tolov:shop-id",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 10,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "12345",
    },
  });
  await bot.processUpdate({
    callback_query: {
      id: "set-shop-key",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 2 },
      data: "admin:premium:tolov:shop-key",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 11,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "secret-shop-key",
    },
  });

  assert.equal(saved[0].tolovApi.shopId, "12345");
  assert.equal(saved[1].tolovApi.shopId, "12345");
  assert.equal(saved[1].tolovApi.shopKeyEncrypted, "ciphertext-test");
  assert.doesNotMatch(JSON.stringify(saved), /secret-shop-key/);
  assert.ok(apiCalls.some(({ method, payload }) =>
    method === "deleteMessage" && payload.message_id === 11,
  ));
  assert.ok(replies.every(({ text }) => !text.includes("secret-shop-key")));
});

test("admin can find TolovAPI transaction details by transaction ID", async () => {
  const replies = [];
  const bot = new BotConstructor("test-token");
  const transactionId = "TXN-MIYV2S00-ABCDEF123456";
  const payment = {
    transactionId,
    userId: 701,
    purpose: "balance",
    requestedAmount: 1500,
    amount: 1501,
    status: "paid",
    paymentId: "provider-payment-1",
    orderId: "order-1",
    cardLast4: "8593",
    createdAt: new Date("2026-11-28T10:00:00.000Z"),
    expiresAt: new Date("2026-11-28T10:05:00.000Z"),
    paidAt: new Date("2026-11-28T10:01:00.000Z"),
  };
  const { registerAdminPanel } = require("../bots/admin-panel");
  registerAdminPanel(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      type: "user-scheduler",
    },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: { countDocuments: async () => 0 },
    UserSchedulerUsers: {
      findOne: async (filter) => {
        assert.deepEqual(filter, {
          botId: 123456,
          "tolovPaymentHistory.transactionId": transactionId,
        });
        return { userId: 701, tolovPaymentHistory: [payment] };
      },
    },
  });
  bot.sendMessage = async (_chatId, text) => {
    replies.push(text);
    return { message_id: replies.length };
  };
  bot.answerCallbackQuery = async () => ({});
  bot.api = async () => ({ message_id: 1 });

  await bot.processUpdate({
    callback_query: {
      id: "search-payment",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 1 },
      data: "admin:premium:tolov-search",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 2,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: transactionId,
    },
  });

  const details = replies.join("\n").replace(/\u00a0/g, " ");
  assert.match(details, /TolovAPI tranzaksiyasi/);
  assert.match(details, new RegExp(transactionId));
  assert.match(details, /To'langan/);
  assert.match(details, /Telegram ID: 701/);
  assert.match(details, /1 501 so'm/);
  assert.match(details, /provider-payment-1/);
  assert.match(details, /order-1/);
});

test("User Bot admin can search a user, set their balance, and change Premium", async () => {
  const replies = [];
  const updates = [];
  const runtimeUpdates = [];
  const records = new Map([
    ["123456:77", {
      botId: 123456,
      userId: 77,
      balance: 1200,
      premiumUntil: new Date("2026-01-01T00:00:00.000Z"),
    }],
    ["999:77", { botId: 999, userId: 77, balance: 8800 }],
  ]);
  const UserSchedulerUsers = {
    async findOne(filter) {
      const record = records.get(`${filter.botId}:${filter.userId}`);
      return record ? structuredClone(record) : null;
    },
    async updateOne(filter, update) {
      const key = `${filter.botId}:${filter.userId}`;
      const user = records.get(key);
      if (!user) return { matchedCount: 0 };
      if (Object.prototype.hasOwnProperty.call(filter, "balance") && user.balance !== filter.balance) {
        return { matchedCount: 0 };
      }
      if (update.$set) Object.assign(user, update.$set);
      if (update.$push) {
        for (const [field, value] of Object.entries(update.$push)) {
          if (!Array.isArray(user[field])) user[field] = [];
          user[field].push(value);
        }
      }
      updates.push({ filter, update });
      return { matchedCount: 1 };
    },
  };
  const bot = new BotConstructor("test-token");
  const { registerAdminPanel } = require("../bots/admin-panel");
  registerAdminPanel(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      type: "user-scheduler",
    },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: { countDocuments: async () => 0 },
    UserSchedulerUsers,
    onUserUpdated: async (userId, user) => runtimeUpdates.push({ userId, user }),
  });
  bot.sendMessage = async (_chatId, text) => {
    replies.push(text);
    return { message_id: replies.length };
  };
  bot.answerCallbackQuery = async () => ({});
  bot.api = async () => ({ message_id: 1 });

  await bot.processUpdate({
    callback_query: {
      id: "find-user",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 1 },
      data: "admin:user:search",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 2,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "77",
    },
  });
  assert.match(replies.at(-1), /Telegram ID: 77/);
  assert.match(replies.at(-1).replace(/\u00a0/g, " "), /Balans: 1 200 so'm/);

  await bot.processUpdate({
    callback_query: {
      id: "edit-balance",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 3 },
      data: "admin:user:balance:77",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 4,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "5000",
    },
  });
  assert.equal(records.get("123456:77").balance, 5000);
  assert.equal(records.get("123456:77").balanceAdminHistory[0].oldBalance, 1200);
  assert.equal(records.get("999:77").balance, 8800);

  await bot.processUpdate({
    callback_query: {
      id: "grant-premium",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 5 },
      data: "admin:user:premium:3:77",
    },
  });
  const premiumUntil = records.get("123456:77").premiumUntil;
  assert.ok(premiumUntil > new Date());
  assert.equal(records.get("123456:77").premiumAdminHistory[0].months, 3);

  await bot.processUpdate({
    callback_query: {
      id: "disable-premium",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 6 },
      data: "admin:user:premium:off:77",
    },
  });
  assert.ok(records.get("123456:77").premiumUntil <= new Date());
  assert.equal(records.get("123456:77").premium, false);
  assert.equal(updates.length, 3);
  assert.equal(runtimeUpdates.length, 3);
});

test("balance Premium purchase deducts atomically and preserves current expiry", async () => {
  const user = {
    botId: 123456,
    userId: 77,
    balance: 60000,
    premiumUntil: new Date("2026-12-15T00:00:00.000Z"),
    premiumHistory: [],
  };
  const UserSchedulerUsers = {
    async findOne() {
      return structuredClone(user);
    },
    async updateOne(filter, update) {
      if (user.balance < filter.balance.$gte) return { matchedCount: 0 };
      user.balance += update.$inc.balance;
      Object.assign(user, update.$set);
      user.premiumHistory.push(update.$push.premiumHistory);
      return { matchedCount: 1 };
    },
  };
  const now = new Date("2026-11-28T00:00:00.000Z");
  const result = await purchasePremiumWithBalance({
    UserSchedulerUsers,
    botId: 123456,
    userId: 77,
    months: 1,
    prices: { 1: 50000 },
    now,
  });

  assert.equal(result.status, "purchased");
  assert.equal(user.balance, 10000);
  assert.equal(result.premiumUntil.toISOString(), "2027-01-15T00:00:00.000Z");
  assert.equal(user.premiumHistory[0].method, "balance");

  const insufficient = await purchasePremiumWithBalance({
    UserSchedulerUsers,
    botId: 123456,
    userId: 77,
    months: 1,
    prices: { 1: 50000 },
    now,
  });
  assert.equal(insufficient.status, "insufficient");
  assert.equal(user.balance, 10000);
});

test("media caption fallback includes footer in the original media message", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.match(source, /userClient\.sendFile\(target/);
  assert.match(source, /caption: captionParams\.message/);
  assert.doesNotMatch(source, /premium_card:ok/);
  assert.doesNotMatch(source, /premium_card:no/);
});

test("connected account count drops when a user unlinks their Telegram account", async () => {
  const bot = new BotConstructor("test-token");
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    logOut: async () => {},
    disconnect: async () => {},
  };
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "owner" },
    },
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await runtime.start();
    assert.deepEqual(runtime.getConnectedAccounts(), []);

    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    assert.deepEqual(runtime.getConnectedAccounts(), [
      { userId: 77, accountId: "77", username: "owner" },
    ]);

    await bot.processUpdate({
      callback_query: {
        id: "unlink",
        data: "userbot:unlink-confirm",
        from: { id: 77 },
        message: {
          chat: { id: 77, type: "private" },
          message_id: 1,
        },
      },
    });
    assert.deepEqual(runtime.getConnectedAccounts(), []);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("MTProto AI listener is restricted to incoming private chats", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.match(source, /message\.peerId\?\.chatId/);
  assert.match(source, /sender\?\.bot === true/);
  assert.match(source, /NewMessage\(\{ incoming: true \}\)/);
});

test("each User Bot owner can set personal AI censorship", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.match(source, /AI senzura sozlamalari/);
  assert.match(source, /mode\.type === "ai-censorship"/);
  assert.match(source, /\$set: \{ aiCensorship: censorship \}/);
  assert.match(source, /Foydalanuvchi sensura va xavfsizlik sozlamasi/);
  assert.match(source, /aiCensorship/);
});

test("each User Bot owner can enable or disable their AI agent", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.match(source, /AI agentni yoqish/);
  assert.match(source, /AI agentni o‘chirish/);
  assert.match(source, /userbot:ai-toggle:on/);
  assert.match(source, /\$set: \{ aiEnabled: enabled \}/);
  assert.match(source, /if \(doc\.aiEnabled === false\) return null/);
  assert.match(source, /aiEnabled: record\.aiEnabled !== false/);
});

test("private-chat AI supports photos, voice messages, videos, and round videos", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler.js"),
    "utf8",
  );
  assert.match(source, /USERBOT_AI_PHOTO_MAX_BYTES/);
  assert.match(source, /USERBOT_AI_MEDIA_MAX_BYTES/);
  assert.match(source, /downloadMtprotoAiMedia/);
  assert.match(source, /downloadMedia\(message/);
  assert.match(source, /inlineData/);
  assert.match(source, /mimeType: media\.mimeType/);
  assert.match(source, /voice =/);
  assert.match(source, /videoNote =/);
  assert.match(source, /kind = "video"/);
});

test("preview shows the exact text before activation without sending to target chats", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    userSessionEncrypted: "encrypted-session",
    userAccount: { id: "77", username: "owner" },
    userSchedule: {
      message: "Preview matni",
      intervalSeconds: 600,
      chatIds: ["-100777"],
      enabled: false,
      nextRunAt: null,
    },
  };
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => [{
      isChannel: true,
      title: "Preview channel",
      entity: { className: "Channel", title: "Preview channel", broadcast: true },
    }],
    getEntity: async () => ({ className: "Channel", title: "Preview channel", broadcast: true }),
    getPeerId: async () => "-100777",
    disconnect: async () => {},
  };
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime } = registerTestScheduler(bot, {
    doc,
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await runtime.start();
    await bot.processUpdate({
      callback_query: {
        id: "preview",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:preview",
      },
    });
    assert.ok(replies.some((reply) => reply.text === "👀 XABAR KO'RINISHI:"));
    assert.ok(replies.some((reply) => reply.text.includes("Preview matni")));
    assert.match(replies.at(-1).text, /Tasdiqlasangiz/);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("Mini App URL requires HTTPS and preserves the configured path prefix", () => {
  assert.equal(
    buildMiniAppUrl("https://maker.example/base/", 123456),
    "https://maker.example/base/user-scheduler/app/123456",
  );
  assert.equal(buildMiniAppUrl("http://maker.example", 123456), null);
  assert.equal(buildMiniAppUrl("https://maker.example?key=value", 123456), null);
  assert.equal(
    buildPersonalChatPickerUrl("https://maker.example/base/", 123456),
    "https://maker.example/base/user-scheduler/chats/123456",
  );
});

test("Mini App login UI has every step and matches its script", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler", "mini-app.html"),
    "utf8",
  );
  const script = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler", "mini-app.js"),
    "utf8",
  );
  assert.match(html, /Telegram akkauntni ulash/);
  assert.match(html, /Login kodini kiriting/);
  assert.match(html, /Ikki bosqichli parol/);
  assert.match(html, /class="otp"/);
  assert.match(html, /<div class="steps glass"/);
  assert.doesNotMatch(html, /<span class="pre">\+998<\/span>/);
  assert.match(html, /placeholder="\+998 90 123 45 67"/);
  assert.match(html, /Ushbu akkaunt meniki va/);
  assert.match(html, /<a href="https:\/\/www\.habibullayev\.uz\/privacy\/bot-sessiyasi\/13dsjdo13" target="_blank" rel="noopener noreferrer">foydalanish shartlariga<\/a>/);
  assert.match(html, /\.consent a \{ color: var\(--accent\);/);
  assert.match(script, /otpCells/);
  assert.match(script, /phoneNumber/);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const [, id] of script.matchAll(/\$\("([^"]+)"\)/g)) assert.ok(ids.has(id), `#${id} sahifada yo'q`);
  for (const name of ["phone", "password", "email", "email-code"]) {
    for (const part of ["", "Form", "Group", "Status", "Btn"]) assert.ok(ids.has(name + part), `#${name}${part} sahifada yo'q`);
    assert.ok(ids.has(`v-${name}`));
  }
  // CSP sahifa ichidagi skriptni taqiqlaydi.
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)|\son\w+=/);
});

test("personal chat picker Mini App has a searchable list and selection controls", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler", "chat-picker.html"),
    "utf8",
  );
  const script = fs.readFileSync(
    path.join(__dirname, "..", "bots", "user-scheduler", "chat-picker.js"),
    "utf8",
  );
  assert.match(html, /Shaxsiy chatlarni tanlang/);
  assert.match(html, /id="search"/);
  assert.match(html, /id="selectVisible"/);
  assert.match(html, /id="saveBtn"/);
  assert.match(script, /private-chats/);
  assert.match(script, /select-private-chats/);
  assert.match(script, /textContent = target\.title/);
});

test("phone numbers with spaces are normalized before login", () => {
  assert.equal(normalizePhoneNumber("+998 90 123 45 67"), "+998901234567");
  assert.equal(normalizePhoneNumber("998 90-123-45-67"), "+998901234567");
  assert.equal(normalizePhoneNumber("+1 (415) 555 0123"), "+14155550123");
  assert.equal(normalizePhoneNumber("00 44 20 7946 0958"), "+442079460958");
  assert.equal(normalizePhoneNumber("+7 (495) 123-45-67"), "+74951234567");
});

test("Mini App initData verifies Telegram signatures, owner data, and freshness", () => {
  const token = "123456:bot-token";
  const now = Date.now();
  const valid = signedInitData(token, 77, Math.floor(now / 1000));
  assert.deepEqual(validateWebAppInitData(valid, token, now), { id: 77 });
  assert.throws(() => validateWebAppInitData(valid, "wrong-token", now), /noto'g'ri/);
  const changedSignature = new URLSearchParams(valid);
  changedSignature.set("signature", "changed");
  assert.throws(
    () => validateWebAppInitData(changedSignature.toString(), token, now),
    /noto'g'ri/,
  );

  const stale = signedInitData(token, 77, Math.floor(now / 1000) - 11 * 60);
  assert.throws(() => validateWebAppInitData(stale, token, now), /eskirgan/);
});

test("Mini App API isolates login status by signed-in Telegram user", async () => {
  const bot = new BotConstructor("test-token");
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77 },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });

  assert.deepEqual(
    await runtime.handleApiRequest("status", {
      initData: signedInitData(bot.token, 77),
    }),
    { phase: "idle", message: "Ulashga tayyor." },
  );
  assert.deepEqual(
    await runtime.handleApiRequest("status", {
      initData: signedInitData(bot.token, 88),
    }),
    { phase: "idle", message: "Ulashga tayyor." },
  );
  assert.ok(userRecords.has("123456:77"));
  assert.ok(userRecords.has("123456:88"));
  await assert.rejects(
    runtime.handleApiRequest("status", {
      initData: signedInitData("wrong-token", 88),
    }),
    { statusCode: 401 },
  );
  await runtime.stop();
});

test("groups and channels are selectable without admin rights, but not after leaving", () => {
  assert.equal(
    getDialogKind({
      isGroup: true,
      entity: { className: "Chat" },
    }),
    "groups",
  );
  assert.equal(
    getDialogKind({
      isChannel: true,
      entity: { className: "Channel", broadcast: true },
    }),
    "channels",
  );
  assert.equal(
    getDialogKind({
      isChannel: true,
      entity: { className: "Channel", broadcast: false, megagroup: true },
    }),
    "groups",
  );
  assert.equal(
    getDialogKind({
      isGroup: true,
      entity: { className: "Chat", left: true },
    }),
    null,
  );
  assert.equal(
    getDialogKind({ entity: { className: "User" } }),
    null,
  );
});

test("each private user gets an isolated panel and schedule", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const callbackAnswers = [];
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      userSchedule: { intervalMinutes: 60 },
    },
    replies,
    callbackAnswers,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });

  await bot.processUpdate({
    message: {
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "/start",
    },
  });
  await bot.processUpdate({
    message: {
      chat: { id: 88, type: "private" },
      from: { id: 88 },
      text: "/start",
    },
  });
  await bot.processUpdate({
    message: {
      chat: { id: 99, type: "group" },
      from: { id: 99 },
      text: "/start",
    },
  });
  await bot.processUpdate({
    callback_query: {
      id: "user-message-mode",
      from: { id: 88 },
      message: { chat: { id: 88, type: "private" }, message_id: 1 },
      data: "userbot:message",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 2,
      chat: { id: 88, type: "private" },
      from: { id: 88 },
      text: "user 88 message",
    },
  });

  assert.equal(replies.length, 5);
  assert.equal(callbackAnswers.length, 1);
  assert.match(replies[0].text, /USER BOT.*Asosiy menyu/);
  assert.match(replies[0].text, /Akkaunt:/);
  assert.equal(replies[0].options.parse_mode, "HTML");
  assert.deepEqual(
    replies[0].options.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)),
    [
      ["🤖 Auto xabar", "✉️ Shaxsiydan xabar"],
      ["🏢 Biznes ma'lumotlari", "📊 Statistika"],
      ["⭐ Premium tarif"],
      ["⚙️ Akkaunt"],
    ],
  );
  assert.match(replies[1].text, /USER BOT.*Asosiy menyu/);
  assert.deepEqual(
    replies[1].options.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)),
    [
      ["🤖 Auto xabar", "✉️ Shaxsiydan xabar"],
      ["🏢 Biznes ma'lumotlari", "📊 Statistika"],
      ["⭐ Premium tarif"],
      ["⚙️ Akkaunt"],
    ],
  );
  assert.equal(replies[2].chatId, 88);
  assert.match(replies[2].text, /Qaysi xabar takror yuborilsin/);
  assert.deepEqual(userRecords.get("123456:88").userSchedule.messageRef.messageIds, [2]);
  assert.equal(userRecords.get("123456:88").userSchedule.messageRef.description, "matn");
  assert.equal(userRecords.get("123456:77").userSchedule.message, undefined);
  await runtime.stop();
});

test("User Bot main, auto-message, and Premium menus use the requested layouts", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  bot.sendMessage = async (chatId, text, options) => {
    replies.push({ chatId, text, options });
  };
  bot.answerCallbackQuery = async () => true;
  const tolovPayments = {
    isConfigured: () => true,
    resume: async () => {},
    stop: () => {},
  };
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      premiumSettings: { stars: { 1: 100, 3: 250, 12: 800 } },
    },
    replies,
    tolovPayments,
  });

  try {
    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    const mainMenu = replies.at(-1);
    assert.match(mainMenu.text, /🤖 <b>USER BOT<\/b>  • Asosiy menyu/);
    assert.match(mainMenu.text, /<blockquote>/);
    assert.equal(mainMenu.options.parse_mode, "HTML");
    assert.deepEqual(
      mainMenu.options.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)),
      [
        ["🤖 Auto xabar", "✉️ Shaxsiydan xabar"],
        ["🏢 Biznes ma'lumotlari", "📊 Statistika"],
        ["⭐ Premium tarif"],
        ["⚙️ Akkaunt"],
      ],
    );
    assert.deepEqual(
      mainMenu.options.reply_markup.inline_keyboard.map((row) =>
        row.map((button) => button.style || "default"),
      ),
      [["primary", "primary"], ["primary", "primary"], ["success"], ["default"]],
    );

    await bot.processUpdate({
      callback_query: {
        id: "premium-layout",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "premium:show",
      },
    });
    const premiumMenu = replies.at(-1);
    assert.match(premiumMenu.text, /<b>PREMIUM TARIF<\/b>/);
    assert.match(premiumMenu.text, /<blockquote><b>Bepul<\/b>/);
    assert.match(premiumMenu.text, /<blockquote><b>Premium<\/b>/);
    assert.equal(premiumMenu.options.parse_mode, "HTML");
    assert.deepEqual(
      premiumMenu.options.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)),
      [
        ["⭐ 1 oy • 100", "⭐ 3 oy • 250", "⭐ 12 oy • 800"],
        ["💳 Avto to'lov", "💰 Balansdan"],
        ["📋 Tarifim", "🧾 To'lovlar"],
        ["⬅️ Asosiy menyu"],
      ],
    );
    assert.deepEqual(
      premiumMenu.options.reply_markup.inline_keyboard.map((row) =>
        row.map((button) => button.style || "default"),
      ),
      [
        ["primary", "primary", "primary"],
        ["success", "success"],
        ["default", "default"],
        ["default"],
      ],
    );

    await bot.processUpdate({
      callback_query: {
        id: "auto-layout",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 2 },
        data: "userbot:auto",
      },
    });
    const autoMenu = replies.at(-1);
    assert.match(autoMenu.text, /<b>AUTO XABAR<\/b>/);
    assert.match(autoMenu.text, /<blockquote>/);
    assert.equal(autoMenu.options.parse_mode, "HTML");
    assert.deepEqual(
      autoMenu.options.reply_markup.inline_keyboard.map((row) => row.map((button) => button.text)),
      [
        ["✅ Chatlar", "📨 Xabar"],
        ["⏱ Interval", "📅 Jadval"],
        ["🔁 Matn variantlari (0)"],
        ["🚀 Ko'rib chiqish va boshlash"],
        ["🗂 Jadvallar (1)"],
        ["⏸ To'xtatish", "🔙 Asosiy menyu"],
      ],
    );
    assert.deepEqual(
      autoMenu.options.reply_markup.inline_keyboard.map((row) =>
        row.map((button) => button.style || "default"),
      ),
      [
        ["primary", "primary"],
        ["primary", "primary"],
        ["primary"],
        ["success"],
        ["default"],
        ["danger", "default"],
      ],
    );
  } finally {
    await runtime.stop();
  }
});

test("personal messages can target selected or all private chats one message at a time", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const sentMessages = [];
  let releaseFirstSend;
  let signalFirstSend;
  let releaseDialogFetch;
  let signalDialogFetch;
  let blockNextSend = true;
  let blockNextDialogFetch = false;
  const firstSendGate = new Promise((resolve) => {
    releaseFirstSend = resolve;
  });
  const firstSendStarted = new Promise((resolve) => {
    signalFirstSend = resolve;
  });
  const dialogFetchGate = new Promise((resolve) => {
    releaseDialogFetch = resolve;
  });
  const dialogFetchStarted = new Promise((resolve) => {
    signalDialogFetch = resolve;
  });
  const friend = { className: "User", id: 501, firstName: "Friend" };
  const secondFriend = { className: "User", id: 503, firstName: "Second" };
  const group = { className: "Chat", id: 700, title: "Group" };
  let dialogFetches = 0;
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => {
      dialogFetches++;
      if (blockNextDialogFetch) {
        blockNextDialogFetch = false;
        signalDialogFetch();
        await dialogFetchGate;
      }
      return [
        { isUser: true, title: "Friend", entity: friend },
        { isUser: true, title: "Second", entity: secondFriend },
        { isUser: true, title: "Bot account", entity: { className: "User", id: 502, bot: true } },
        { isGroup: true, title: "Group", entity: group },
        { isUser: true, title: "My account", entity: { className: "User", id: 77 } },
      ];
    },
    getPeerId: async (entity) => String(entity.id),
    sendMessage: async (target, message) => {
      sentMessages.push({
        targetId: String(target.entity.id),
        message,
      });
      if (blockNextSend) {
        blockNextSend = false;
        signalFirstSend();
        await firstSendGate;
      }
    },
    disconnect: async () => {},
  };
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "owner" },
    },
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
    publicApiBaseUrl: "https://maker.example/base",
  });

  try {
    await runtime.start();
    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    await bot.processUpdate({
      callback_query: {
        id: "open-auto",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:auto",
      },
    });
    const autoButtons = replies.at(-1).options.reply_markup.inline_keyboard.flat();
    assert.ok(autoButtons.some((button) => button.text === "✅ Chatlar"));
    assert.ok(autoButtons.some((button) => button.text === "📨 Xabar"));
    assert.ok(autoButtons.some((button) => button.text === "⏱ Interval"));
    assert.ok(autoButtons.some((button) => button.text === "📅 Jadval"));
    assert.ok(autoButtons.some((button) => button.text === "🚀 Ko'rib chiqish va boshlash"));
    await bot.processUpdate({
      callback_query: {
        id: "open-schedule",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 2 },
        data: "userbot:schedule",
      },
    });
    assert.match(replies.at(-1).text, /📅 JADVAL/);
    assert.ok(
      replies.at(-1).options.reply_markup.inline_keyboard.flat()
        .some((button) => button.text === "👀 Ko'rib chiqish va boshlash"),
    );
    await bot.processUpdate({
      callback_query: {
        id: "open-account",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 3 },
        data: "userbot:account",
      },
    });
    assert.match(replies.at(-1).text, /Balans:/);
    assert.ok(
      replies.at(-1).options.reply_markup.inline_keyboard.flat()
        .some((button) => button.text === "💳 Balansni to'ldirish"),
    );
    const dialogFetchesBeforeMenu = dialogFetches;
    await bot.processUpdate({
      callback_query: {
        id: "open-private-picker",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:personal",
      },
    });
    assert.equal(dialogFetches, dialogFetchesBeforeMenu);
    assert.ok(replies.at(-1).options.reply_markup.inline_keyboard.flat()
      .some((button) => button.callback_data === "userbot:personal-all"));
    await bot.processUpdate({
      callback_query: {
        id: "select-private-chats",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 2 },
        data: "userbot:personal-select",
      },
    });
    const pickerButtons = replies.at(-1).options.reply_markup.inline_keyboard.flat();
    const openPicker = pickerButtons.find((button) => button.web_app);
    assert.equal(
      openPicker.web_app.url,
      "https://maker.example/base/user-scheduler/chats/123456",
    );
    const initData = signedInitData(bot.token, 77);
    const chatList = await runtime.handleApiRequest("private-chats", { initData });
    assert.deepEqual(
      chatList.targets.map((target) => target.peerId),
      ["501", "503"],
    );
    await assert.rejects(
      runtime.handleApiRequest("select-private-chats", {
        initData,
        peerIds: ["700"],
      }),
      { statusCode: 400 },
    );
    const selection = await runtime.handleApiRequest("select-private-chats", {
      initData,
      peerIds: ["501", "503"],
    });
    assert.equal(selection.selectedCount, 2);
    await bot.processUpdate({
      message: {
        message_id: 6,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "🦖 Tanlangan chatlarga salom",
        entities: [{
          type: "custom_emoji",
          offset: 0,
          length: 2,
          custom_emoji_id: "5260726538302660868",
        }],
      },
    });
    assert.equal(sentMessages.length, 0);
    assert.ok(replies.some((reply) => /2 ta shaxsiy chat tanlandi/.test(reply.text)));
    assert.match(replies.at(-1).text, /Qabul qiluvchilar: 2 ta/);
    const confirmation = bot.processUpdate({
      callback_query: {
        id: "confirm-selected",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 7 },
        data: "userbot:personal-send",
      },
    });
    await firstSendStarted;
    const confirmationReturned = await Promise.race([
      confirmation.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(confirmationReturned, true);
    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    assert.ok(replies.some((reply) =>
      reply.options?.reply_markup?.inline_keyboard.flat()
        .some((button) => button.text === "✉️ Shaxsiydan xabar"),
    ));
    releaseFirstSend();
    await waitForCondition(() => sentMessages.length >= 2);
    await waitForCondition(() =>
      replies.some((reply) => reply.text.includes("Shaxsiy xabar yuborish yakunlandi")),
    );
    assert.deepEqual(
      sentMessages.map((sent) => sent.targetId),
      ["501", "503"],
    );
    assert.ok(sentMessages.every((sent) => sent.message.message === "🦖 Tanlangan chatlarga salom"));
    const sentCustomEmoji = sentMessages[0].message.formattingEntities[0];
    assert.equal(sentCustomEmoji.className, "MessageEntityCustomEmoji");
    assert.equal(sentCustomEmoji.documentId.toString(), "5260726538302660868");

    await bot.processUpdate({
      callback_query: {
        id: "open-all-private",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 8 },
        data: "userbot:personal",
      },
    });
    const promptsBeforeAll = replies.filter((reply) =>
      reply.text.includes("Qabul qiluvchilar: 2 ta"),
    ).length;
    blockNextDialogFetch = true;
    const selectAllRequest = bot.processUpdate({
      callback_query: {
        id: "choose-all-private",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 9 },
        data: "userbot:personal-all",
      },
    });
    await dialogFetchStarted;
    const selectAllReturned = await Promise.race([
      selectAllRequest.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(selectAllReturned, true);
    await bot.processUpdate({
      callback_query: {
        id: "home-during-dialog-load",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 12 },
        data: "userbot:home",
      },
    });
    releaseDialogFetch();
    await waitForCondition(() =>
      replies.filter((reply) => reply.text.includes("Qabul qiluvchilar: 2 ta"))
        .length > promptsBeforeAll,
    );
    await bot.processUpdate({
      message: {
        message_id: 10,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "Barchaga salom",
      },
    });
    await bot.processUpdate({
      callback_query: {
        id: "confirm-all-private",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 11 },
        data: "userbot:personal-send",
      },
    });
    await waitForCondition(() => sentMessages.length >= 4);
    await waitForCondition(() =>
      replies.filter((reply) => reply.text.includes("Shaxsiy xabar yuborish yakunlandi")).length >= 2,
    );
    assert.deepEqual(
      sentMessages.map((sent) => sent.targetId),
      ["501", "503", "501", "503"],
    );
    assert.ok(sentMessages.slice(2).every((sent) => sent.message.message === "Barchaga salom"));
    assert.match(replies.at(-1).text, /Yuborildi: 2/);
  } finally {
    releaseFirstSend();
    releaseDialogFetch();
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("personal-send failures report the private chat and Telegram error", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const friend = { className: "User", id: 501, firstName: "Friend" };
  let getDialogsCalls = 0;
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner", premium: true }),
    getDialogs: async () => {
      getDialogsCalls++;
      return [{ isUser: true, title: "Friend", entity: friend }];
    },
    getPeerId: async (entity) => String(entity.id),
    sendMessage: async () => {
      const error = new Error("USER_PRIVACY_RESTRICTED");
      error.errorMessage = "USER_PRIVACY_RESTRICTED";
      throw error;
    },
    disconnect: async () => {},
  };
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "owner" },
    },
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await runtime.start();
    await bot.processUpdate({
      message: { chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/start" },
    });
    await bot.processUpdate({
      callback_query: {
        id: "open-private",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:personal",
      },
    });
    await bot.processUpdate({
      callback_query: {
        id: "select-all-private",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 2 },
        data: "userbot:personal-all",
      },
    });
    await waitForCondition(() =>
      replies.some((reply) => reply.text.includes("Qabul qiluvchilar: 1 ta")),
    );
    const callsBeforeText = getDialogsCalls;
    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "Sinov xabari",
      },
    });
    assert.equal(getDialogsCalls, callsBeforeText);
    await bot.processUpdate({
      callback_query: {
        id: "confirm-private-send",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 3 },
        data: "userbot:personal-send",
      },
    });
    await waitForCondition(() =>
      replies.some((reply) => reply.text.includes("USER_PRIVACY_RESTRICTED")),
    );
    const failureReply = replies.find((reply) =>
      reply.text.includes("USER_PRIVACY_RESTRICTED"),
    );
    assert.match(failureReply.text, /Friend: USER_PRIVACY_RESTRICTED/);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("legacy bot-owner account is migrated without sharing it with other users", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    userSessionEncrypted: "owner-encrypted-session",
    userAccount: { id: "77", username: "owner" },
  };
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    disconnect: async () => {},
  };
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc,
    replies,
    createTelegramClient: () => client,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });

  try {
    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    await bot.processUpdate({
      message: {
        chat: { id: 88, type: "private" },
        from: { id: 88 },
        text: "/start",
      },
    });

    assert.equal(userRecords.get("123456:77").userSessionEncrypted, "owner-encrypted-session");
    assert.equal(userRecords.get("123456:88").userSessionEncrypted, undefined);
    assert.match(replies[0].text, /Akkaunt:<\/b> @owner/);
    assert.match(replies[1].text, /Akkaunt:<\/b> ulangan emas/);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("user scheduler cancel hook clears a pending message input", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  let updates = 0;
  const { runtime } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77 },
    Bots: {
      updateOne: async () => {
        updates++;
        return { matchedCount: 1 };
      },
    },
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });
  const owner = { id: 77 };
  const privateChat = { id: 77, type: "private" };

  await bot.processUpdate({
    callback_query: {
      id: "callback-1",
      from: owner,
      message: { chat: privateChat, message_id: 1 },
      data: "userbot:message",
    },
  });
  assert.equal(await runtime.cancelPending(), true);
  await bot.processUpdate({
    message: { chat: privateChat, from: owner, text: "should not be stored" },
  });

  assert.equal(updates, 0);
  assert.match(replies[0].text, /Qaysi xabar takror yuborilsin/);
  await runtime.stop();
});

test("user scheduler stores media and forwarding details from the submitted Telegram message", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77 },
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });
  const owner = { id: 77 };
  const privateChat = { id: 77, type: "private" };

  await bot.processUpdate({
    callback_query: {
      id: "message-mode",
      from: owner,
      message: { chat: privateChat, message_id: 1 },
      data: "userbot:message",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 23,
      chat: privateChat,
      from: owner,
      photo: [{ file_id: "photo" }],
      caption: "caption",
      forward_origin: { type: "user", sender_user: { id: 99 } },
    },
  });

  assert.deepEqual(userRecords.get("123456:77").userSchedule.messageRef, {
    messageIds: [23],
    forwarded: true,
    description: "rasm",
    text: "caption",
    entities: [],
    replyMarkup: null,
  });
  assert.equal(userRecords.get("123456:77").userSchedule.message, "");
  assert.match(replies[1].text, /Xabar jadval uchun saqlandi/);
  await runtime.stop();
});

test("user scheduler collects media album messages before saving the reference", async () => {
  const bot = new BotConstructor("test-token");
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77 },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
  });
  const owner = { id: 77 };
  const privateChat = { id: 77, type: "private" };

  await bot.processUpdate({
    callback_query: {
      id: "album-mode",
      from: owner,
      message: { chat: privateChat, message_id: 1 },
      data: "userbot:message",
    },
  });
  for (const messageId of [30, 31]) {
    await bot.processUpdate({
      message: {
        message_id: messageId,
        media_group_id: "album-1",
        chat: privateChat,
        from: owner,
        photo: [{ file_id: `photo-${messageId}` }],
      },
    });
  }
  await runtime.stop();

  assert.deepEqual(userRecords.get("123456:77").userSchedule.messageRef.messageIds, [30, 31]);
  assert.equal(userRecords.get("123456:77").userSchedule.messageRef.description, "rasm");
});

test("native chat picker accepts a shared group outside the recent dialog list", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    userSessionEncrypted: "encrypted-session",
    userAccount: { id: "77" },
    requiredChannels: [{
      chatId: "-100777",
      title: "Required public channel",
      link: "https://t.me/required_channel",
    }],
  };
  const group = { className: "Chat", title: "Shared group" };
  let joinedRequiredChannel = 0;
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => [],
    getEntity: async (id) => {
      assert.equal(String(id), "-100777");
      return group;
    },
    getPeerId: async () => "peer-777",
    joinChannel: async () => {
      joinedRequiredChannel++;
      return [];
    },
    disconnect: async () => {},
  };
  bot.sendMessage = async (chatId, text, options) => {
    replies.push({ chatId, text, options });
  };
  bot.answerCallbackQuery = async () => ({});
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc,
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await runtime.start();
    await bot.processUpdate({
      callback_query: {
        id: "select-chat",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:chats",
      },
    });
    const keyboard = replies[0].options.reply_markup.keyboard;
    assert.ok(keyboard[0][0].request_chat);
    assert.ok(keyboard[0][1].request_chat);
    assert.equal(keyboard[0][0].request_chat.chat_is_channel, false);
    assert.equal(keyboard[0][1].request_chat.chat_is_channel, true);
    assert.equal(joinedRequiredChannel, 1);

    await bot.processUpdate({
      message: {
        message_id: 2,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        chat_shared: {
          request_id: keyboard[0][0].request_chat.request_id,
          chat_id: -100777,
          title: "Shared group",
        },
      },
    });
    assert.deepEqual(userRecords.get("123456:77").userSchedule.chatIds, ["peer-777"]);
    assert.ok(replies.some((reply) => /Chat jadvalga qo'shildi|Chat jadvaldan/.test(reply.text)));
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("selected chat can be removed and chat share buttons remain active", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  const doc = {
    _id: 123456,
    ownerId: 77,
    username: "test_user_bot",
    userSessionEncrypted: "encrypted-session",
    userAccount: { id: "77", username: "owner" },
  };
  const channel = { className: "Channel", title: "Test channel", broadcast: true };
  let joinCalls = 0;
  let dialogFetchCalls = 0;
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => {
      dialogFetchCalls++;
      return [{ isChannel: true, title: "Test channel", entity: channel }];
    },
    getEntity: async () => channel,
    getPeerId: async () => "-100777",
    joinChannel: async () => {
      joinCalls++;
      return [];
    },
    disconnect: async () => {},
  };
  bot.sendMessage = async (chatId, text, options) => replies.push({ chatId, text, options });
  bot.answerCallbackQuery = async () => ({});
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc,
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await bot.processUpdate({
      callback_query: {
        id: "open-picker",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:chats",
      },
    });
    assert.equal(dialogFetchCalls, 0);
    const pickerReply = replies.find((reply) => reply.options?.reply_markup?.keyboard);
    assert.ok(pickerReply);
    assert.ok(pickerReply.options.reply_markup.keyboard[0][0].request_chat);
    assert.ok(pickerReply.options.reply_markup.keyboard[0][1].request_chat);

    await bot.processUpdate({
      message: {
        message_id: 2,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        chat_shared: {
          request_id: pickerReply.options.reply_markup.keyboard[0][1].request_chat.request_id,
          chat_id: -100777,
          title: "Test channel",
        },
      },
    });
    assert.deepEqual(
      userRecords.get("123456:77").userSchedule.chatIds,
      ["-100777"],
    );
    assert.equal(joinCalls, 0);
    assert.equal(
      userRecords.get("123456:77").userSchedule.chatTitles["-100777"],
      "Test channel",
    );
    const latestPickerReply = replies.filter((reply) =>
      reply.options?.reply_markup?.keyboard,
    ).at(-1);
    assert.ok(latestPickerReply.options.reply_markup.keyboard[0][0].request_chat);
    assert.ok(latestPickerReply.options.reply_markup.keyboard[0][1].request_chat);

    await bot.processUpdate({
      callback_query: {
        id: "remove-chat",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 3 },
        data: "userbot:chat-remove:-100777",
      },
    });
    assert.deepEqual(userRecords.get("123456:77").userSchedule.chatIds, []);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("text schedules send directly even if source MTProto copy validation fails", async () => {
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  try {
    const bot = new BotConstructor("test-token");
    const doc = {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77" },
      userSchedule: {
        messageRef: {
          messageIds: [42],
          mtprotoMessageIds: [999],
          forwarded: false,
          description: "matn",
          text: "🦖 Oddiy matn xabari",
          entities: [{
            type: "custom_emoji",
            offset: 0,
            length: 2,
            custom_emoji_id: "5260726538302660868",
          }],
        },
        intervalSeconds: 600,
        chatIds: ["peer-1"],
        enabled: true,
        nextRunAt: new Date(Date.now() - 1_000),
      },
    };
    let sendResolve;
    const sendCalled = new Promise((resolve) => { sendResolve = resolve; });
    const groupEntity = { className: "Chat", title: "Group" };
    const sent = [];
    const client = {
      connect: async () => {},
      checkAuthorization: async () => true,
      getMe: async () => ({ id: 77, username: "owner" }),
      getDialogs: async () => [{ isGroup: true, title: "Group", entity: groupEntity }],
      getEntity: async () => ({ className: "User", username: "test_user_bot" }),
      getPeerId: async () => "peer-1",
      getMessages: async () => {
        throw new Error("provided message id is invalid");
      },
      sendMessage: async (target, params) => {
        sent.push({ target, params });
        sendResolve();
        return { id: 1 };
      },
      disconnect: async () => {},
    };
    const { runtime } = registerTestScheduler(bot, {
      doc,
      encryptSecret: (value) => value,
      decryptSecret: (value) => value,
      createTelegramClient: () => client,
      createSessionBot: (token, botOptions) => {
        const sessionBot = new BotConstructor(token, botOptions);
        sessionBot.api = async (method) =>
          method === "getMe" ? { username: "test_user_bot" } : true;
        sessionBot.sendMessage = async () => ({ message_id: 1 });
        sessionBot.answerCallbackQuery = async () => true;
        return sessionBot;
      },
    });

    await runtime.start();
    await sendCalled;
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0].params.message,
      "🦖 Oddiy matn xabari\n\nXabar @test_user_bot orqali yuborildi!",
    );
    const customEmoji = sent[0].params.formattingEntities.find(
      (entity) => entity.className === "MessageEntityCustomEmoji",
    );
    assert.ok(customEmoji);
    assert.equal(customEmoji.documentId.toString(), "5260726538302660868");
    await runtime.stop();
  } finally {
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("User Bot admin panel stores multiple Gemini API keys without replacing existing keys", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  bot.sendMessage = async (chatId, text, options) => {
    replies.push({ chatId, text, options });
  };
  bot.api = async (method, payload) => {
    if (method === "sendMessage") replies.push({ chatId: payload.chat_id, text: payload.text, options: payload });
    return { message_id: 1 };
  };
  const aiKeys = {
    docs: [],
    async findOne(filter) {
      return this.docs.find((doc) =>
        Object.entries(filter).every(([key, value]) => doc[key] === value),
      ) || null;
    },
    find() {
      return { toArray: async () => this.docs.slice() };
    },
    async countDocuments() { return this.docs.length; },
    async insertOne(doc) { this.docs.push(doc); },
    async deleteOne(filter) {
      this.docs = this.docs.filter((doc) => doc._id !== filter._id);
    },
    async deleteMany() { this.docs = []; },
  };
  const { runtime } = registerTestScheduler(bot, {
    doc: { _id: 123456, ownerId: 77, username: "test_user_bot" },
    AiKeys: aiKeys,
    encryptSecret: (value) => `encrypted:${value}`,
    decryptSecret: (value) => value.replace(/^encrypted:/, ""),
  });

  await bot.processUpdate({
    callback_query: {
      id: "ai-key",
      from: { id: 77 },
      message: { chat: { id: 77, type: "private" }, message_id: 1 },
      data: "userbot:ai:key",
    },
  });
  await bot.processUpdate({
    message: {
      message_id: 2,
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: [
        "AQ.AbwTestKey_123456789012345678901234567890",
        "AQ.AbwTestKey_123456789012345678901234567891",
        "AQ.AbwTestKey_123456789012345678901234567890",
      ].join("\n"),
    },
  });

  assert.equal(aiKeys.docs.length, 2);
  assert.equal(aiKeys.docs[0].keyEncrypted, "encrypted:AQ.AbwTestKey_123456789012345678901234567890");
  assert.equal(aiKeys.docs[1].keyEncrypted, "encrypted:AQ.AbwTestKey_123456789012345678901234567891");
  assert.ok(aiKeys.docs.every((key) => key.hash && key.mask && key.active));
  assert.ok(replies.some(({ text }) => /Qo‘shildi: 2/.test(text) && /Oldin bor: 1/.test(text)));
  assert.ok(replies.some(({ text }) => /Bugun: 0 so‘rov/.test(text) && /Google API aniq quota/.test(text)));
  await runtime.stop();
});

test("User Bot AI falls back to another Gemini key after a rate limit", async () => {
  const bot = new BotConstructor("test-token");
  const originalFetch = global.fetch;
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const handlers = [];
  const sentMessages = [];
  const requestBodies = [];
  const keyDocs = [
    { _id: "key-one", keyEncrypted: "encrypted:first-key", active: true, priority: 1 },
    { _id: "key-two", keyEncrypted: "encrypted:second-key", active: true, priority: 2 },
  ];
  const aiKeys = {
    find(filter) {
      return {
        toArray: async () => keyDocs.filter((key) =>
          Object.entries(filter).every(([name, value]) => key[name] === value),
        ),
      };
    },
    async updateOne(filter, update) {
      const key = keyDocs.find((item) => item._id === filter._id);
      if (!key) return;
      if (filter.usesDay?.$ne && key.usesDay === filter.usesDay.$ne) return;
      Object.assign(key, update.$set || {});
      for (const [field, value] of Object.entries(update.$inc || {})) {
        key[field] = (Number(key[field]) || 0) + value;
      }
    },
  };
  const aiUsers = {
    async findOne() { return null; },
    async updateOne() {},
  };
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    addEventHandler(handler) { handlers.push(handler); },
    sendMessage: async (peer, params) => sentMessages.push({ peer, params }),
    disconnect: async () => {},
  };
  let fetchCalls = 0;
  global.fetch = async (_url, options) => {
    fetchCalls += 1;
    requestBodies.push(JSON.parse(options.body));
    if (fetchCalls === 1) {
      assert.equal(options.headers["x-goog-api-key"], "first-key");
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => name === "retry-after" ? "2" : null },
        json: async () => ({ error: { message: "rate limited" } }),
      };
    }
    assert.equal(options.headers["x-goog-api-key"], "second-key");
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "AI reply" }] } }],
        usageMetadata: { totalTokenCount: 11 },
      }),
    };
  };
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "owner" },
    },
    AiKeys: aiKeys,
    AiUsers: aiUsers,
    encryptSecret: (value) => `encrypted:${value}`,
    decryptSecret: (value) => value.replace(/^encrypted:/, ""),
    createTelegramClient: () => client,
  });

  try {
    await bot.processUpdate({
      message: {
        message_id: 1,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    await waitForCondition(() => handlers.length > 0);
    await handlers[handlers.length - 1]({
      chatId: 88,
      isPrivate: true,
      message: {
        peerId: { userId: 88 },
        senderId: 88,
        text: "Hello",
        out: false,
      },
    });
    await waitForCondition(() => sentMessages.length > 0);
    assert.equal(fetchCalls, 2);
    assert.equal(keyDocs[0].fails, 1);
    assert.ok(new Date(keyDocs[0].cooldownUntil) > new Date());
    assert.equal(keyDocs[1].uses, 1);
    assert.equal(keyDocs[1].usesToday, 1);
    assert.equal(keyDocs[1].tokensToday, 11);
    assert.equal(sentMessages[0].params.message, "AI reply");
    const systemInstruction = requestBodies[0].systemInstruction.parts[0].text;
    assert.match(systemInstruction, /Joriy Toshkent vaqti: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \(Asia\/Tashkent, UTC\+05:00\)/);
    assert.match(systemInstruction, /24 soatlik HH:mm format/);
    assert.match(systemInstruction, /Sensura sozlamasi joriy vaqt yoki timezone ma'lumotini o'zgartirmaydi/);
  } finally {
    global.fetch = originalFetch;
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("User Bot AI replies after a different Telegram account is linked", async () => {
  const bot = new BotConstructor("test-token");
  const originalFetch = global.fetch;
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({ candidates: [{ content: { parts: [{ text: "AI reply" }] } }] }),
  });
  const makeClient = (id) => {
    const client = {
      handlers: [],
      sent: [],
      dialogsLoaded: false,
      session: { save: () => `session-${id}` },
      connect: async () => {},
      checkAuthorization: async () => true,
      getMe: async () => ({ id, username: `account_${id}` }),
      signInUser: async () => ({ id, username: `account_${id}` }),
      addEventHandler(handler) { client.handlers.push(handler); },
      // Yangi sessiyada suhbatdosh faqat dialoglar yuklangach topiladi.
      getInputEntity: async (peer) => {
        if (!client.dialogsLoaded) throw new Error("Could not find the input entity");
        return { inputUserId: peer.userId };
      },
      getDialogs: async () => { client.dialogsLoaded = true; return []; },
      sendMessage: async (peer, params) => { client.sent.push({ peer, params }); },
      logOut: async () => {},
      disconnect: async () => {},
    };
    return client;
  };
  const first = makeClient(77);
  const second = makeClient(99);
  const clients = [first, second];
  const histories = new Map();
  const { runtime } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "account_77" },
    },
    AiKeys: {
      find: () => ({ toArray: async () => [{ _id: "key", keyEncrypted: "key", active: true }] }),
      async updateOne() {},
    },
    AiUsers: {
      async findOne({ _id }) { return histories.get(_id) || null; },
      async updateOne({ _id }, update) { histories.set(_id, { ...update.$set }); },
    },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => clients.shift(),
  });
  const incoming = (client, senderId) => client.handlers.at(-1)({
    chatId: senderId,
    isPrivate: true,
    message: { peerId: { userId: senderId }, senderId, text: "Salom", out: false },
  });

  try {
    await bot.processUpdate({
      message: { message_id: 1, chat: { id: 77, type: "private" }, from: { id: 77 }, text: "/start" },
    });
    await waitForCondition(() => first.handlers.length === 2);
    incoming(first, 88);
    await waitForCondition(() => histories.size === 1);
    await bot.processUpdate({
      callback_query: {
        id: "unlink",
        data: "userbot:unlink-confirm",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
      },
    });
    const initData = signedInitData("test-token", 77);
    await runtime.handleApiRequest("start", { initData, consent: true, phoneNumber: "+998901234567" });
    await waitForCondition(() => runtime.getConnectedAccounts()[0]?.accountId === "99");
    assert.equal(second.handlers.length, 2, "yangi akkauntga tinglovchilar ulanishi kerak");

    incoming(second, 88);
    await waitForCondition(() => second.sent.length === 1);
    assert.deepEqual(second.sent[0], { peer: { inputUserId: 88 }, params: { message: "AI reply" } });
    await waitForCondition(() => histories.size === 2);
    // Bir odamning ikki akkaunt bilan suhbati alohida saqlanadi.
    assert.deepEqual([...histories.keys()], ["mtproto:77:88:88", "mtproto:99:88:88"]);
    assert.equal(histories.get("mtproto:99:88:88").history.length, 2);

    // Bot egasining boshqa akkaunti ulangan akkauntga yozsa ham javob beriladi.
    incoming(second, 77);
    await waitForCondition(() => second.sent.length === 2);

    // Ulangan akkauntning o'ziga yozgan xabariga javob berilmaydi.
    incoming(second, 99);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(second.sent.length, 2);
  } finally {
    global.fetch = originalFetch;
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("User Bot AI can exclude a selected private contact from replies", async () => {
  const bot = new BotConstructor("test-token");
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  const originalFetch = global.fetch;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const replies = [];
  const handlers = [];
  let fetchCalls = 0;
  const contact = {
    className: "User",
    id: 88,
    username: "contact_user",
    firstName: "Contact",
    bot: false,
  };
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => [{ isUser: true, entity: contact, title: "Contact Person" }],
    invoke: async () => ({ users: [contact] }),
    getPeerId: async (entity) => String(entity.id),
    getEntity: async (username) => username === "another_user"
      ? { ...contact, id: 99, username: "another_user", firstName: "Another" }
      : contact,
    addEventHandler(handler) { handlers.push(handler); },
    sendMessage: async () => {},
    disconnect: async () => {},
  };
  const aiKeys = {
    async findOne() { return null; },
    find() { return { toArray: async () => [] }; },
  };
  global.fetch = async () => {
    fetchCalls += 1;
    throw new Error("Excluded user should not call Gemini.");
  };
  const { runtime, userRecords } = registerTestScheduler(bot, {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77", username: "owner" },
    },
    replies,
    AiKeys: aiKeys,
    AiUsers: { async findOne() { return null; }, async updateOne() {} },
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
  });

  try {
    await bot.processUpdate({
      message: {
        message_id: 1,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/start",
      },
    });
    await waitForCondition(() => handlers.length > 0);
    await bot.processUpdate({
      callback_query: {
        id: "exclude-contact-list",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "userbot:ai-exclude-contacts:0",
      },
    });
    assert.ok(replies.some((reply) =>
      reply.options.reply_markup.inline_keyboard
        .flat()
        .some((button) => /Contact/.test(button.text)),
    ), JSON.stringify(replies));
    await bot.processUpdate({
      callback_query: {
        id: "exclude-contact",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 2 },
        data: "userbot:ai-exclude-toggle:0:0",
      },
    });
    assert.equal(userRecords.get("123456:77").aiExcludedChats[0].userId, "88");
    await bot.processUpdate({
      callback_query: {
        id: "exclude-by-username",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 3 },
        data: "userbot:ai-exclude-username",
      },
    });
    await bot.processUpdate({
      message: {
        message_id: 4,
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "@another_user",
      },
    });
    assert.deepEqual(
      userRecords.get("123456:77").aiExcludedChats.map((chat) => chat.userId),
      ["88", "99"],
    );

    await handlers[handlers.length - 1]({
      chatId: 88,
      isPrivate: true,
      message: {
        peerId: { userId: 88 },
        senderId: 88,
        text: "Hello",
        out: false,
      },
    });
    await handlers[handlers.length - 1]({
      chatId: 99,
      isPrivate: true,
      message: {
        peerId: { userId: 99 },
        senderId: 99,
        text: "Hello again",
        out: false,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(fetchCalls, 0);
  } finally {
    global.fetch = originalFetch;
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});


test("scheduled-send failures identify the selected chat and Telegram error", async () => {
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";
  const replies = [];
  const client = {
    connect: async () => {},
    checkAuthorization: async () => true,
    getMe: async () => ({ id: 77, username: "owner" }),
    getDialogs: async () => [{
      isGroup: true,
      title: "Test group",
      entity: { className: "Chat", title: "Test group" },
    }],
    getPeerId: async () => "peer-1",
    sendMessage: async () => {
      const error = new Error("CHAT_WRITE_FORBIDDEN");
      error.errorMessage = "CHAT_WRITE_FORBIDDEN";
      throw error;
    },
    disconnect: async () => {},
  };
  const { runtime } = registerTestScheduler(new BotConstructor("test-token"), {
    doc: {
      _id: 123456,
      ownerId: 77,
      username: "test_user_bot",
      userSessionEncrypted: "encrypted-session",
      userAccount: { id: "77" },
      userSchedule: {
        message: "Sinov xabari",
        intervalSeconds: 600,
        chatIds: ["peer-1"],
        chatTitles: { "peer-1": "Test group" },
        enabled: true,
        nextRunAt: new Date(Date.now() - 1_000),
      },
    },
    replies,
    encryptSecret: (value) => value,
    decryptSecret: (value) => value,
    createTelegramClient: () => client,
    createSessionBot: (token, botOptions) => {
      const sessionBot = new BotConstructor(token, botOptions);
      sessionBot.api = async (method) =>
        method === "getMe" ? { username: "test_user_bot" } : true;
      sessionBot.sendMessage = async (chatId, text, options) => {
        replies.push({ chatId, text, options });
      };
      sessionBot.answerCallbackQuery = async () => true;
      return sessionBot;
    },
  });

  try {
    await runtime.start();
    await waitForCondition(() =>
      replies.some((reply) => reply.text.includes("CHAT_WRITE_FORBIDDEN")),
    );
    const failureReply = replies.find((reply) => reply.text.includes("CHAT_WRITE_FORBIDDEN"));
    assert.match(failureReply.text, /Test group: CHAT_WRITE_FORBIDDEN/);
  } finally {
    await runtime.stop();
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});

test("scheduled messages copy owner forwards and preserve third-party forwards", async (t) => {
  const oldApiId = process.env.TELEGRAM_API_ID;
  const oldApiHash = process.env.TELEGRAM_API_HASH;
  process.env.TELEGRAM_API_ID = "12345";
  process.env.TELEGRAM_API_HASH = "test-api-hash";

  try {
    for (const forwarded of [false, true]) {
      await t.test(forwarded ? "third-party forward" : "owner-authored forward", async () => {
        const bot = new BotConstructor("test-token");
        const doc = {
          _id: 123456,
          ownerId: 77,
          username: "test_user_bot",
          userSessionEncrypted: "encrypted-session",
          userAccount: { id: "77" },
          userSchedule: {
            message: "",
            messageRef: { messageIds: [42], forwarded, description: "video" },
            intervalSeconds: 600,
            chatIds: ["peer-1"],
            enabled: true,
            nextRunAt: new Date(Date.now() - 1_000),
          },
        };
        let sendResolve;
        let sendTimer;
        const sendCalled = new Promise((resolve, reject) => {
          sendResolve = resolve;
          sendTimer = setTimeout(() => reject(new Error("Scheduled send timed out")), 2_000);
        });
        const calls = [];
        const fallbackFiles = [];
        const groupEntity = { className: "Chat", title: "Group" };
        const client = {
          connect: async () => {},
          checkAuthorization: async () => true,
          getMe: async () => ({ id: 77, username: "owner" }),
          getDialogs: async () => [{ isGroup: true, title: "Group", entity: groupEntity }],
          getEntity: async () => ({ className: "User", username: "test_user_bot" }),
          getPeerId: async () => "peer-1",
          getMessages: async () => [{ id: 42, media: { id: "source-media" } }],
          editMessage: async () => {
            throw new Error("ENTITY_BOUNDS_INVALID");
          },
          sendFile: async (target, params) => fallbackFiles.push({ target, params }),
          copyMessages: async (...args) => {
            calls.push({ method: "copy", args });
            clearTimeout(sendTimer);
            sendResolve();
            return [{ id: 1 }];
          },
          forwardMessages: async (...args) => {
            calls.push({ method: "forward", args });
            clearTimeout(sendTimer);
            sendResolve();
            return [{ id: 1 }];
          },
          disconnect: async () => {},
        };
        const { runtime } = registerTestScheduler(bot, {
          doc,
          encryptSecret: (value) => value,
          decryptSecret: (value) => value,
          createTelegramClient: () => client,
          createSessionBot: (token, botOptions) => {
            const sessionBot = new BotConstructor(token, botOptions);
            sessionBot.api = async (method) =>
              method === "getMe" ? { username: "test_user_bot" } : true;
            sessionBot.sendMessage = async () => ({ message_id: 1 });
            sessionBot.answerCallbackQuery = async () => true;
            return sessionBot;
          },
        });

        try {
          await runtime.start();
          await sendCalled;
          assert.equal(calls.length, 1);
          assert.equal(calls[0].method, forwarded ? "forward" : "copy");
          await waitForCondition(() => fallbackFiles.length === 1);
          assert.equal(fallbackFiles.length, 1);
          assert.deepEqual(fallbackFiles[0].params.file, { id: "source-media" });
          assert.deepEqual(calls[0].args[1], {
            messages: [42],
            fromPeer: { className: "User", username: "test_user_bot" },
          });
        } finally {
          clearTimeout(sendTimer);
          await runtime.stop();
        }
      });
    }
  } finally {
    if (oldApiId === undefined) delete process.env.TELEGRAM_API_ID;
    else process.env.TELEGRAM_API_ID = oldApiId;
    if (oldApiHash === undefined) delete process.env.TELEGRAM_API_HASH;
    else process.env.TELEGRAM_API_HASH = oldApiHash;
  }
});
