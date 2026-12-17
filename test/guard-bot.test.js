"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { GuardDatabase } = require("../bots/guard/database");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");
const {
  createGuardBot,
  formatWelcome,
  groupKeyboard,
  hasBlockedWord,
  hasLink,
  isForwardedAdvertisement,
  isServiceMessage,
  panelKeyboard,
  parseBannedWords,
  validateFloodSettings,
} = require("../bots/guard-bot");
const { emojiButton, messageWithEmoji } = require("../bots/guard/emojis");

test("guard bot is available in the maker market and billing settings", () => {
  const settings = getBillingSettings();
  assert.equal(BOT_TYPES.guard.label, "Telegram Qorovul Bot");
  assert.deepEqual(settings.prices.guard, {
    initial: 10000,
    monthly: 1000,
    enabled: true,
  });
});

test("private admin panel has group selection, add-group, and settings navigation", () => {
  const groups = panelKeyboard([
    { chatId: "-100123", title: "Test group", owner: true },
  ], "guard_bot").inline_keyboard;
  assert.equal(groups[0][0].text, "Egasi · Test group");
  assert.equal(groups[0][0].style, "primary");
  assert.equal(groups[1][0].url, "https://t.me/guard_bot?startgroup=true");

  const settings = groupKeyboard({
    chatId: "-100123",
    captchaEnabled: true,
  }).inline_keyboard;
  assert.ok(settings.flat().some((button) => button.callback_data === "guard:groups"));
  assert.ok(settings.flat().every((button) => button.style));
});

test("guard SQLite storage isolates groups, admins, warnings, and daily stats", () => {
  const database = new GuardDatabase(new (require("better-sqlite3"))(":memory:"));
  try {
    const group = database.claimGroup(100, -1001, "Test group", 11);
    assert.equal(group.ownerId, 11);
    assert.equal(group.captchaEnabled, true);

    assert.throws(
      () => database.claimGroup(100, -1001, "Hijack", 22),
      /boshqa bot adminiga/,
    );
    database.addAdmin(100, -1001, 33, 11);
    assert.equal(database.canManageGroup(100, -1001, 33), true);
    assert.equal(database.canManageGroup(101, -1001, 33), false);
    assert.deepEqual(
      database.listGroups(100, 33).map((item) => item.chatId),
      ["-1001"],
    );

    database.incrementWarn(100, -1001, 44);
    database.incrementWarn(100, -1001, 44);
    assert.equal(database.getWarnCount(100, -1001, 44), 2);
    database.setCaptcha(100, -1001, 55, Date.now() + 60_000);
    assert.ok(database.getCaptcha(100, -1001, 55));
    assert.equal(database.listCaptchas(100).length, 1);
    database.clearCaptcha(100, -1001, 55);
    assert.equal(database.getCaptcha(100, -1001, 55), null);
    database.logEvent(100, -1001, 44, "ban");
    database.logEvent(100, -1001, 44, "mute");
    database.recordActivity(100, -1001, 44);
    database.recordActivity(100, -1001, 44);
    assert.deepEqual(database.getStats(100, -1001), {
      bans: 1,
      mutes: 1,
      kicks: 0,
      warnings: 0,
      dailyActivity: 2,
    });

    database.updateGroup(100, -1001, { bannedWords: ["reklama"], captchaEnabled: false });
    assert.deepEqual(database.getGroup(100, -1001).bannedWords, ["reklama"]);
    assert.equal(database.getGroup(100, -1001).captchaEnabled, false);
    database.deleteBot(100);
    assert.equal(database.getGroup(100, -1001), null);
  } finally {
    database.close();
  }
});

test("guard moderation parsers validate flood limits and banned words", () => {
  assert.deepEqual(parseBannedWords("spam, Reklama\nspam"), ["spam", "reklama"]);
  assert.throws(() => parseBannedWords("x".repeat(65)), /64/);
  assert.throws(() => parseBannedWords(Array(101).fill("spam").join(",")), /100/);
  assert.deepEqual(validateFloodSettings("8 / 12"), {
    floodLimit: 8,
    floodWindowSeconds: 12,
  });
  assert.throws(() => validateFloodSettings("2/10"), /3–30/);
  assert.equal(hasBlockedWord("Bu REKLAMA matni", ["reklama"]), true);
  assert.equal(hasBlockedWord("oddiy xabar", ["reklama"]), false);
});

test("guard detects links and forwarded advertisements and formats welcome text", () => {
  assert.equal(hasLink({ text: "Reklama https://example.com" }), true);
  assert.equal(hasLink({ text: "link", entities: [{ type: "text_link" }] }), true);
  assert.equal(isForwardedAdvertisement({
    forward_origin: { type: "user" },
    text: "Kanalga obuna bo'ling https://t.me/example",
  }), true);
  assert.equal(isForwardedAdvertisement({
    forward_origin: { type: "user" },
    text: "Oddiy yangilik",
  }), false);
  assert.equal(
    formatWelcome("Salom, {name}! {group}", { first_name: "Ali" }, "Guruh"),
    "Salom, Ali! Guruh",
  );
});

test("group service messages are deleted while member joins still get a welcome", async () => {
  const deletedMessages = [];
  const welcomeMessages = [];
  const group = {
    title: "Test group",
    ownerId: 1,
    bannedWords: [],
    captchaEnabled: false,
    welcomeText: "Welcome, {name}",
    floodLimit: 5,
    floodWindowSeconds: 10,
    muteSeconds: 60,
  };
  const database = {
    getGroup: async () => group,
    listAdmins: async () => [],
    recordActivity: async () => {
      throw new Error("Service messages must not count as activity.");
    },
  };
  const runtime = createGuardBot("123456:TEST_TOKEN", { botId: 1, database });
  runtime.bot.botInfo = { id: 99, username: "guard_bot" };
  runtime.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "deleteMessage") {
      deletedMessages.push(payload);
      return { ok: true, result: true };
    }
    if (method === "sendMessage") {
      welcomeMessages.push(payload);
      return { ok: true, result: { message_id: welcomeMessages.length } };
    }
    return previous(method, payload, signal);
  });

  try {
    await runtime.bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        date: 1,
        chat: { id: -100123, type: "supergroup", title: "Test group" },
        from: { id: 1, is_bot: false, first_name: "Owner" },
        new_chat_members: [{ id: 20, is_bot: false, first_name: "Member" }],
      },
    });
    await runtime.bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        date: 2,
        chat: { id: -100123, type: "supergroup", title: "Test group" },
        from: { id: 1, is_bot: false, first_name: "Owner" },
        left_chat_member: { id: 20, is_bot: false, first_name: "Member" },
      },
    });

    assert.deepEqual(deletedMessages, [
      { chat_id: -100123, message_id: 10 },
      { chat_id: -100123, message_id: 11 },
    ]);
    assert.equal(welcomeMessages.length, 1);
    assert.match(welcomeMessages[0].text, /Welcome, Member/);
  } finally {
    runtime.cleanup();
  }
});

test("service message detector distinguishes group events from ordinary text", () => {
  assert.equal(isServiceMessage({ new_chat_members: [] }), true);
  assert.equal(isServiceMessage({ pinned_message: { message_id: 10 } }), true);
  assert.equal(isServiceMessage({ text: "ordinary message" }), false);
});

test("premium emoji placeholders fall back until numeric custom IDs are configured", () => {
  assert.deepEqual(messageWithEmoji("captcha", "Tasdiqlang"), {
    text: "✅ Tasdiqlang",
  });
  assert.deepEqual(emojiButton("captcha", "Tasdiqlash", "captcha:1:2", "success"), {
    text: "✅ Tasdiqlash",
    callback_data: "captcha:1:2",
    style: "success",
  });
});

test("welcome formatting keeps replacement patterns in names literal", () => {
  assert.equal(
    formatWelcome("Salom, {name}! {group}", { first_name: "$&$'" }, "G$1"),
    "Salom, $&$'! G$1",
  );
});

test("sqlite warnings can be reset after a ban", () => {
  const database = new GuardDatabase(new (require("better-sqlite3"))(":memory:"));
  try {
    database.claimGroup(100, -1001, "Test group", 11);
    database.incrementWarn(100, -1001, 44);
    database.incrementWarn(100, -1001, 44);
    assert.equal(database.resetWarn(100, -1001, 44), 0);
    assert.equal(database.getWarnCount(100, -1001, 44), 0);
    assert.equal(database.incrementWarn(100, -1001, 44), 1);
  } finally {
    database.close();
  }
});

function moderationHarness({ adminIds = [], failMethods = [] } = {}) {
  const calls = [];
  const replies = [];
  const warns = new Map();
  const group = {
    title: "Test group", ownerId: 1, bannedWords: [], captchaEnabled: false,
    welcomeText: "Hi", floodLimit: 5, floodWindowSeconds: 10, muteSeconds: 60,
  };
  const database = {
    getGroup: async () => group,
    listAdmins: async () => [],
    canManageGroup: async (botId, chatId, userId) => userId === 1,
    incrementWarn: async (botId, chatId, userId) => {
      warns.set(userId, (warns.get(userId) || 0) + 1);
      return warns.get(userId);
    },
    resetWarn: async (botId, chatId, userId) => { warns.delete(userId); return 0; },
    logEvent: async () => {},
    recordActivity: async () => {},
  };
  const runtime = createGuardBot("123456:TEST_TOKEN", { botId: 1, database });
  runtime.bot.botInfo = { id: 99, username: "guard_bot", is_bot: true, first_name: "G" };
  runtime.bot.api.config.use(async (previous, method, payload) => {
    calls.push(method);
    if (failMethods.includes(method)) throw new Error(`${method} failed`);
    if (method === "sendMessage") {
      replies.push(payload.text);
      return { ok: true, result: { message_id: replies.length } };
    }
    if (method === "getChatMember") {
      const status = payload.user_id === 1 ? "creator"
        : adminIds.includes(payload.user_id) ? "administrator" : "member";
      return { ok: true, result: { status, user: { id: payload.user_id } } };
    }
    return { ok: true, result: true };
  });
  let updateId = 0;
  const send = (text, target = { id: 20, is_bot: false, first_name: "Spammer" }) =>
    runtime.bot.handleUpdate({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        date: 1,
        chat: { id: -100123, type: "supergroup", title: "Test group" },
        from: { id: 1, is_bot: false, first_name: "Owner" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }],
        reply_to_message: {
          message_id: 500, date: 1, chat: { id: -100123, type: "supergroup" }, from: target, text: "x",
        },
      },
    });
  return { runtime, calls, replies, warns, send };
}

test("third warning bans and resets the counter so an unbanned user starts fresh", async () => {
  const h = moderationHarness();
  try {
    await h.send("/warn");
    await h.send("/warn");
    await h.send("/warn");
    assert.ok(h.calls.includes("banChatMember"));
    assert.equal(h.warns.has(20), false);
    await h.send("/warn");
    assert.equal(h.warns.get(20), 1);
    assert.match(h.replies.at(-1), /1\/3/);
  } finally {
    h.runtime.cleanup();
  }
});

test("moderation commands refuse to target chat admins", async () => {
  const h = moderationHarness({ adminIds: [30] });
  try {
    for (const command of ["/ban", "/kick", "/mute", "/warn"]) {
      await h.send(command, { id: 30, is_bot: false, first_name: "Admin" });
    }
    assert.equal(h.calls.includes("banChatMember"), false);
    assert.equal(h.calls.includes("restrictChatMember"), false);
    assert.equal(h.warns.size, 0);
    assert.equal(h.replies.filter((text) => /adminlariga/.test(text)).length, 4);
  } finally {
    h.runtime.cleanup();
  }
});

test("failed Telegram moderation calls are reported to the moderator", async () => {
  const h = moderationHarness({ failMethods: ["banChatMember"] });
  try {
    await h.send("/ban");
    assert.match(h.replies.at(-1), /ban qilinmadi/);
  } finally {
    h.runtime.cleanup();
  }
});

test("guard premium transformer decorates payloads and falls back on rejection", async () => {
  const { createPremiumTransformer, EMOJI_IDS } = require("../bots/premium-emojis");
  const sent = [];
  let reject = false;
  const previous = async (method, payload) => {
    sent.push(payload);
    return reject && payload.entities?.length
      ? { ok: false, error_code: 400, description: "ENTITY_TEXT_INVALID" }
      : { ok: true, result: true };
  };
  const transformer = createPremiumTransformer({ onFallback: () => {} });
  const payload = {
    chat_id: 1, text: "✅ Tasdiqlandi",
    reply_markup: { inline_keyboard: [[{ text: "❌ Bekor", callback_data: "x" }]] },
  };
  await transformer(previous, "sendMessage", payload);
  assert.equal(sent[0].entities[0].custom_emoji_id, EMOJI_IDS["✅"]);
  assert.deepEqual(sent[0].reply_markup.inline_keyboard[0][0], {
    text: "Bekor", callback_data: "x", style: "danger", icon_custom_emoji_id: EMOJI_IDS["❌"],
  });

  reject = true;
  const fresh = createPremiumTransformer({ onFallback: () => {} });
  const response = await fresh(previous, "sendMessage", payload);
  assert.equal(response.ok, true);
  assert.equal(sent.at(-1).entities, undefined);
  assert.equal(sent.at(-1).reply_markup.inline_keyboard[0][0].text, "❌ Bekor");
});
