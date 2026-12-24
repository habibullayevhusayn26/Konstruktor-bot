const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const QRCode = require("qrcode");
const jsQR = require("jsqr");
const NodeID3 = require("node-id3");
const sharp = require("sharp");
const { BotConstructor } = require("../bot-constructor");
const {
  addCalendarMonth,
  BillingService,
  getBotMonthPaymentQuote,
  getBillingSettings,
  parseSampleBotUsername,
} = require("../billing");
const registerAdminPanel = require("../bots/admin-panel").registerAdminPanel;
const registerChannelFooter = require("../bots/channel-footer");
const registerQrGenerator = require("../bots/qr-generator");
const registerNicknameFont = require("../bots/nickname-font");
const registerWatermarkBot = require("../bots/watermark");
const { createWatermarkedImage } = require("../bots/watermark");
const registerFileEditor = require("../bots/file-editor");
const registerImageTextEditor = require("../bots/image-text-editor");
const { replaceTemplateTitle } = require("../bots/image-text-editor");
const registerSmmPanel = require("../bots/smm-panel");
const {
  isMp3,
  mp3Filename,
  prepareThumbnail,
  safeFilename,
  updateMp3Buffer,
} = require("../bots/file-editor");
const normalizeBotType = require("../bots/normalize-bot-type");
const {
  generatedFilePath,
  removeGeneratedBotFile,
  writeGeneratedBotFile,
} = require("../bots/generated-file");

test("SMM panel start sends a visible reply keyboard", async () => {
  const collection = {
    createIndex: async () => "index",
  };
  const bot = new BotConstructor("test-token");
  bot.config = { _id: 123456, ownerId: 77, welcome: "Nakrutka/SMM xush kelibsiz" };
  registerSmmPanel(bot, {
    SmmUsers: collection,
    SmmOrders: collection,
    SmmTopups: collection,
    Bots: collection,
  });

  const replies = [];
  bot.sendMessage = async (chatId, text, options) =>
    replies.push({ chatId, text, options });

  await bot.processUpdate({
    message: {
      chat: { id: 77, type: "private" },
      from: { id: 77 },
      text: "/start",
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "Nakrutka/SMM xush kelibsiz");
  assert.equal(replies[0].options.reply_markup.resize_keyboard, true);
  assert.equal(replies[0].options.reply_markup.keyboard[0][0].text, "🛒 Buyurtma berish");
});

test("SMM top-up receipt sends its Telegram file ID to admins", async () => {
  const collection = {
    createIndex: async () => "index",
    insertOne: async () => ({ insertedId: "topup-1" }),
  };
  const bot = new BotConstructor("test-token");
  bot.config = { _id: 123456, ownerId: 77 };
  registerSmmPanel(bot, {
    SmmUsers: collection,
    SmmOrders: collection,
    SmmTopups: collection,
    Bots: collection,
  });

  const replies = [];
  const apiCalls = [];
  bot.sendMessage = async (chatId, text, options) => {
    replies.push({ chatId, text, options });
  };
  bot.api = async (method, payload) => {
    apiCalls.push({ method, payload });
    return { message_id: 1 };
  };

  const chat = { id: 88, type: "private" };
  const from = { id: 88 };
  await bot.processUpdate({ message: { chat, from, text: "💳 Hisobni to‘ldirish" } });
  await bot.processUpdate({ message: { chat, from, text: "5000" } });
  await bot.processUpdate({
    message: { chat, from, photo: [{ file_id: "telegram-photo-id" }] },
  });

  assert.equal(apiCalls[0].method, "sendPhoto");
  assert.equal(apiCalls[0].payload.chat_id, 77);
  assert.equal(apiCalls[0].payload.photo, "telegram-photo-id");
  assert.match(replies.at(-1).text, /adminga yuborildi/);
});

test("SMM API keys map users to their separate bot balances", async () => {
  const userDocs = new Map();
  userDocs.set(88, { _id: 88, botId: 123456, balance: 100000 });
  userDocs.set(99, { _id: 99, botId: 123456, balance: 100000 });
  const orderDocs = [];
  const users = {
    createIndex: async () => "index",
    findOne: async (filter) => filter.smmApiKeyHash
      ? [...userDocs.values()].find((user) =>
          user.botId === filter.botId && user.smmApiKeyHash === filter.smmApiKeyHash) || null
      : userDocs.get(filter._id) || null,
    updateOne: async (filter, update) => {
      const exists = userDocs.has(filter._id);
      const current = userDocs.get(filter._id) || {};
      const next = {
        ...current,
        ...(exists ? {} : update.$setOnInsert),
        ...update.$set,
      };
      for (const field of Object.keys(update.$unset || {})) delete next[field];
      userDocs.set(filter._id, next);
      return { matchedCount: 1 };
    },
    findOneAndUpdate: async (filter, update) => {
      const current = userDocs.get(filter._id);
      if (!current || current.balance < filter.balance.$gte) return null;
      const updated = { ...current, balance: current.balance + update.$inc.balance };
      userDocs.set(filter._id, updated);
      return updated;
    },
  };
  const orders = {
    createIndex: async () => "index",
    insertOne: async (order) => {
      orderDocs.push(order);
      return { insertedId: orderDocs.length };
    },
    find: (filter) => ({
      toArray: async () => orderDocs.filter((order) =>
        order.botId === filter.botId &&
        order.userId === filter.userId &&
        filter.providerOrderId.$in.includes(order.providerOrderId)),
    }),
  };
  const topups = { createIndex: async () => "index" };
  const requests = [];
  const bot = new BotConstructor("test-token");
  bot.config = {
    _id: 123456,
    ownerId: 77,
    smmApiUrl: "https://prm4u.com/api/v2",
    smmApiKey: "OWNER_PROVIDER_KEY",
  };
  const controls = registerSmmPanel(bot, {
    SmmUsers: users,
    SmmOrders: orders,
    SmmTopups: topups,
    encryptSecret: (value) => `encrypted:${value}`,
    decryptSecret: (value) => value.replace(/^encrypted:/, ""),
    publicApiBaseUrl: "https://bots.example",
    fetch: async (url, options) => {
      const params = new URLSearchParams(options.body);
      const key = params.get("key");
      const action = params.get("action");
      requests.push({ url, key, action });
      const payload = action === "services"
        ? [{
            service: 101,
            name: "Provider service",
            category: "Category",
            rate: 0.0001,
            min: 100,
            max: 10000,
          }]
        : action === "status"
          ? { status: "Completed", start_count: 100, remains: 0 }
          : { order: `provider-order-${requests.filter((request) => request.action === "add").length}` };
      return { ok: true, json: async () => payload };
    },
  });
  const replies = [];
  bot.sendMessage = async (chatId, text, options) => {
    replies.push({ chatId, text, options });
    return { message_id: replies.length };
  };
  bot.api = async () => ({ message_id: 1 });

  const sendCallback = async (userId, data) => {
    const chat = { id: userId, type: "private" };
    await bot.processUpdate({
      callback_query: {
        id: `${userId}-${data}`,
        data,
        from: { id: userId },
        message: { chat, message_id: 1 },
      },
    });
  };
  const sendApiInfoRequest = async (userId) => {
    const chat = { id: userId, type: "private" };
    await bot.processUpdate({
      message: {
        chat,
        from: { id: userId },
        text: "🌐 API ma’lumotlari",
        message_id: 2,
      },
    });
  };
  const getApiKey = (userId) => {
    const message = replies.filter((reply) => reply.chatId === userId).at(-1).text;
    return message.match(/API key: (smm_[a-f\d]+)/)[1];
  };

  await sendApiInfoRequest(88);
  assert.match(replies.at(-1).text, /https:\/\/bots\.example\/api\/smm\/123456\/v2/);
  await sendCallback(88, "smmuserapi:generate");
  await sendApiInfoRequest(99);
  await sendCallback(99, "smmuserapi:generate");
  const keyA = getApiKey(88);
  const keyB = getApiKey(99);

  assert.notEqual(keyA, keyB);
  assert.notEqual(userDocs.get(88).smmApiKeyHash, keyA);
  assert.notEqual(userDocs.get(99).smmApiKeyHash, keyB);
  assert.deepEqual(await controls.handleApiRequest({ key: keyA, action: "balance" }), {
    balance: 100000,
    currency: "UZS",
  });
  assert.deepEqual(await controls.handleApiRequest({ key: keyB, action: "balance" }), {
    balance: 100000,
    currency: "UZS",
  });

  const catalog = await controls.handleApiRequest({ key: keyA, action: "services" });
  assert.equal(catalog[0].service, 101);
  const firstOrder = await controls.handleApiRequest({
    key: keyA,
    action: "add",
    service: "101",
    link: "https://example.com/a",
    quantity: "1000",
  });
  const secondOrder = await controls.handleApiRequest({
    key: keyB,
    action: "add",
    service: "101",
    link: "https://example.com/b",
    quantity: "1000",
  });

  assert.deepEqual(firstOrder, { order: "provider-order-1" });
  assert.deepEqual(secondOrder, { order: "provider-order-2" });
  assert.equal(userDocs.get(88).balance, 99998);
  assert.equal(userDocs.get(99).balance, 99998);
  assert.deepEqual(orderDocs.map((order) => order.userId), [88, 99]);
  assert.ok(requests.filter((request) => request.action === "add")
    .every((request) => request.url === "https://prm4u.com/api/v2" && request.key === "OWNER_PROVIDER_KEY"));
  assert.deepEqual(await controls.handleApiRequest({
    key: keyA,
    action: "status",
    order: "provider-order-1",
  }), {
    "provider-order-1": {
      charge: 2,
      start_count: 100,
      status: "Completed",
      remains: 0,
      currency: "UZS",
    },
  });
  assert.deepEqual(await controls.handleApiRequest({
    key: keyB,
    action: "status",
    order: "provider-order-1",
  }), { error: "Order not found." });
});

test("bot constructor dispatches messages, photos, callbacks and middleware", async () => {
  const bot = new BotConstructor("test-token");
  const seen = [];
  bot.use(async (ctx) => {
    if (ctx.from?.id === 99) ctx.handled = true;
  });
  bot.command("start", async () => seen.push("command"));
  bot.onText(/^hello$/, async () => seen.push("text"));
  bot.onPhoto(async () => seen.push("photo"));
  bot.onCallbackData(/^item:(\d+)$/, async (ctx, match) =>
    seen.push(`callback:${match[1]}`));
  bot.onUpdate("channel_post", async (ctx) =>
    seen.push(`channel:${ctx.message.text}`),
  );

  const message = {
    chat: { id: 1, type: "private" },
    from: { id: 1 },
    text: "/start",
  };
  await bot.processUpdate({ message });
  await bot.processUpdate({ message: { ...message, text: "hello" } });
  await bot.processUpdate({ message: { ...message, text: "", photo: [{ file_id: "p" }] } });
  await bot.processUpdate({
    callback_query: {
      id: "q",
      data: "item:42",
      from: message.from,
      message,
    },
  });
  await bot.processUpdate({ message: { ...message, from: { id: 99 }, text: "hello" } });
  await bot.processUpdate({
    channel_post: {
      chat: { id: -1001, type: "channel" },
      text: "new post",
    },
  });

  assert.deepEqual(seen, ["command", "text", "photo", "callback:42", "channel:new post"]);
});

test("a new slash command cancels template pending input before running", async () => {
  const bot = new BotConstructor("test-token");
  const seen = [];
  bot.templateControls = {
    cancelPending: async (ctx) => {
      seen.push(`cancel:${ctx.from.id}`);
      return true;
    },
  };
  bot.command("start", async (ctx) => seen.push(`start:${ctx.from.id}`));
  bot.command("xotira", async (ctx) => seen.push(`xotira:${ctx.from.id}`));

  await bot.processUpdate({
    message: { chat: { id: 1, type: "private" }, from: { id: 7 }, text: "/xotira" },
  });
  await bot.processUpdate({
    message: { chat: { id: 1, type: "private" }, from: { id: 7 }, text: "/start" },
  });

  assert.deepEqual(seen, ["cancel:7", "xotira:7", "cancel:7", "start:7"]);
});

test("polling subscribes to channel post updates", async () => {
  const bot = new BotConstructor("test-token");
  let pollingPayload;
  bot.api = async (_method, payload) => {
    pollingPayload = payload;
    bot.stop();
    return [];
  };

  await bot.launch();

  assert.ok(pollingPayload.allowed_updates.includes("channel_post"));
  assert.ok(pollingPayload.allowed_updates.includes("pre_checkout_query"));
});

test("Telegram Stars payment updates are dispatched and can be acknowledged", async () => {
  const bot = new BotConstructor("test-token");
  const calls = [];
  const payments = [];
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    return true;
  };
  bot.onUpdate("pre_checkout_query", async (ctx) => {
    await ctx.answerPreCheckout(true);
  });
  bot.onUpdate("successful_payment", async (ctx) => {
    payments.push(ctx.message.successful_payment.total_amount);
  });

  await bot.processUpdate({
    pre_checkout_query: {
      id: "checkout-1",
      from: { id: 8 },
      invoice_payload: "stars-payload",
      currency: "XTR",
      total_amount: 100,
    },
  });
  await bot.processUpdate({
    message: {
      chat: { id: 8, type: "private" },
      from: { id: 8 },
      successful_payment: { total_amount: 100 },
    },
  });

  assert.deepEqual(calls, [{
    method: "answerPreCheckoutQuery",
    payload: { pre_checkout_query_id: "checkout-1", ok: true },
  }]);
  assert.deepEqual(payments, [100]);
});

test("file uploads support a document thumbnail and MP3 metadata", async () => {
  const bot = new BotConstructor("test-token");
  const originalFetch = global.fetch;
  const uploads = [];
  global.fetch = async (url, options) => {
    uploads.push({ url, form: options.body });
    return {
      ok: true,
      json: async () => ({ ok: true, result: { message_id: uploads.length } }),
    };
  };
  try {
    await bot.sendDocument(7, Buffer.from("file"), "report.pdf", {
      caption: "Done",
      thumbnail: Buffer.from("jpeg"),
    });
    await bot.sendAudio(7, Buffer.from("audio"), "track.mp3", {
      title: "New title",
      performer: "New artist",
    });
  } finally {
    global.fetch = originalFetch;
  }

  assert.match(uploads[0].url, /\/sendDocument$/);
  assert.equal(uploads[0].form.get("document").name, "report.pdf");
  assert.equal(uploads[0].form.get("thumbnail").name, "thumbnail.jpg");
  assert.equal(uploads[0].form.get("caption"), "Done");
  assert.equal(uploads[0].form.get("parse_mode"), null);
  assert.match(uploads[1].url, /\/sendAudio$/);
  assert.equal(uploads[1].form.get("audio").name, "track.mp3");
  assert.equal(uploads[1].form.get("title"), "New title");
  assert.equal(uploads[1].form.get("performer"), "New artist");
});

test("bot emojis become premium custom emojis in text and buttons", async () => {
  const { EMOJI_IDS } = require("../bots/premium-emojis");
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot._apiRequest = async (method, payload) => { sent.push({ method, payload }); return { message_id: 1 }; };
  await bot.api("sendMessage", {
    chat_id: 1,
    text: "✅ Saqlandi",
    entities: [{ type: "bold", offset: 2, length: 8 }],
    reply_markup: { inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: "x" }]] },
  });
  const payload = sent[0].payload;
  assert.deepEqual(payload.entities, [
    { type: "custom_emoji", offset: 0, length: 1, custom_emoji_id: EMOJI_IDS["✅"] },
    { type: "bold", offset: 2, length: 8 },
  ]);
  assert.deepEqual(payload.reply_markup.inline_keyboard[0][0], {
    text: "Orqaga", callback_data: "x", icon_custom_emoji_id: EMOJI_IDS["⬅"],
  });

  await bot.api("sendMessage", { chat_id: 1, text: "<b>⭐️ Premium</b>", parse_mode: "HTML" });
  assert.equal(sent[1].payload.text, `<b><tg-emoji emoji-id="${EMOJI_IDS["⭐"]}">⭐️</tg-emoji> Premium</b>`);

  // Ro'yxatda yo'q emoji va kanal posti kontenti o'zgarmaydi.
  await bot.api("sendMessage", { chat_id: 1, text: "🌊 to'lqin" });
  assert.equal(sent[2].payload.entities, undefined);
  await bot.api("editMessageText", { chat_id: 1, message_id: 2, text: "✅ post", keepCustomEmoji: true });
  assert.equal(sent[3].payload.entities, undefined);
  assert.equal(sent[3].payload.keepCustomEmoji, undefined);
});

test("rejected premium emoji falls back to plain emoji and pauses premium", async () => {
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot._apiRequest = async (method, payload) => {
    sent.push(payload);
    if (payload.entities?.some((e) => e.type === "custom_emoji") || payload.reply_markup?.inline_keyboard?.[0]?.[0]?.icon_custom_emoji_id) {
      const error = new Error("Bad Request: ENTITY_TEXT_INVALID");
      error.error_code = 400;
      throw error;
    }
    return { message_id: 1 };
  };
  const original = console.warn;
  console.warn = () => {};
  try {
    await bot.api("sendMessage", {
      chat_id: 1, text: "✅ Tayyor",
      reply_markup: { inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: "x" }]] },
    });
  } finally {
    console.warn = original;
  }
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, "✅ Tayyor");
  assert.deepEqual(sent[1].reply_markup.inline_keyboard[0][0], { text: "⬅️ Orqaga", callback_data: "x" });
  await bot.api("sendMessage", { chat_id: 1, text: "✅ Yana" });
  assert.equal(sent.length, 3, "premium paused: no second failing attempt");
});

test("reply keyboard icons keep handlers working with the original button text", async () => {
  const bot = new BotConstructor("test-token", { disableLoading: true });
  bot._apiRequest = async () => ({ message_id: 1 });
  let received = null;
  bot.onText(/[\s\S]+/, async (ctx) => { received = ctx.text; });
  await bot.api("sendMessage", {
    chat_id: 1, text: "Menyu",
    reply_markup: { keyboard: [[{ text: "✍️ Matn o'rnatish" }]], resize_keyboard: true },
  });
  await bot.processUpdate({
    message: { message_id: 5, chat: { id: 1, type: "private" }, from: { id: 1 }, text: "Matn o'rnatish" },
  });
  assert.equal(received, "✍️ Matn o'rnatish");
});


test("file editor sanitizes names, prepares thumbnails, and writes MP3 tags", async () => {
  assert.equal(isMp3({ mime_type: "application/octet-stream" }, "song.bin", Buffer.from("ID3tag")), true);
  assert.equal(isMp3({ mime_type: "application/octet-stream" }, "song.bin", Buffer.from([0xff, 0xfb, 0x90, 0x64])), true);
  assert.equal(isMp3({ mime_type: "audio/mp4" }, "song.m4a", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])), false);
  assert.equal(isMp3({ mime_type: "audio/mpeg" }, "song.mp3", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70])), false);
  const mpegLikeBytes = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
  assert.equal(
    isMp3(
      { mime_type: "application/pdf" },
      "document.pdf",
      Buffer.concat([Buffer.from("%PDF-1.7\n"), mpegLikeBytes]),
    ),
    false,
  );
  assert.equal(
    isMp3(
      { mime_type: "image/png" },
      "picture.png",
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        mpegLikeBytes,
      ]),
    ),
    false,
  );
  assert.equal(mp3Filename("track.m4a"), "track.mp3");
  assert.equal(mp3Filename("track"), "track.mp3");
  assert.equal(safeFilename("new-track", "old-track.mp3", true), "new-track.mp3");
  assert.throws(() => safeFilename("../track.mp3", "old.mp3", true), /Fayl nomi/);
  assert.throws(() => safeFilename("track.txt", "old.mp3", true), /\.mp3/);

  const cover = await sharp({
    create: {
      width: 400,
      height: 300,
      channels: 3,
      background: "#4f46e5",
    },
  }).jpeg().toBuffer();
  const thumbnail = await prepareThumbnail(cover);
  const thumbnailMetadata = await sharp(thumbnail).metadata();
  assert.equal(thumbnailMetadata.format, "jpeg");
  assert.ok(thumbnailMetadata.width <= 320 && thumbnailMetadata.height <= 320);
  assert.ok(thumbnail.length <= 200 * 1024);

  const edited = updateMp3Buffer(Buffer.from("mp3 audio bytes"), {
    title: "New song",
    artist: "New artist",
    cover: thumbnail,
  });
  const tags = NodeID3.read(edited);
  assert.equal(tags.title, "New song");
  assert.equal(tags.artist, "New artist");
  assert.deepEqual(tags.image.imageBuffer, thumbnail);
});

test("file editor renames a document, adds a thumbnail, and sends it back", async () => {
  const bot = new BotConstructor("test-token");
  const source = Buffer.concat([
    Buffer.from("sample document bytes"),
    Buffer.from([0xff, 0xfb, 0x90, 0x64]),
  ]);
  const cover = await sharp({
    create: {
      width: 48,
      height: 48,
      channels: 3,
      background: "#f43f5e",
    },
  }).png().toBuffer();
  const sent = [];
  bot.api = async (method, payload) => {
    if (method === "getFile") {
      return {
        file_path: payload.file_id,
        file_size: payload.file_id === "source" ? source.length : cover.length,
      };
    }
    return true;
  };
  bot.downloadFile = async (filePath) => filePath === "source" ? source : cover;
  bot.sendDocument = async (...args) => sent.push(args);
  registerFileEditor(bot);
  const user = { id: 21 };
  const privateChat = { id: 21, type: "private" };
  const click = async (data, messageId) =>
    bot.processUpdate({
      callback_query: {
        id: `callback-${messageId}`,
        from: user,
        data,
        message: { chat: privateChat, message_id: messageId },
      },
    });

  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      document: {
        file_id: "source",
        file_name: "original.pdf",
        mime_type: "application/pdf",
        file_size: source.length,
      },
    },
  });
  await click("file:rename", 1);
  await bot.processUpdate({
    message: { chat: privateChat, from: user, text: "renamed.pdf" },
  });
  await click("file:thumbnail", 2);
  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      photo: [{ file_id: "cover", file_size: cover.length }],
    },
  });
  await click("file:send", 3);

  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], "renamed.pdf");
  assert.deepEqual(sent[0][1], source);
  assert.ok(Buffer.isBuffer(sent[0][3].thumbnail));
  assert.ok(sent[0][3].thumbnail.length <= 200 * 1024);
});

test("file editor sends PDF and PNG documents as documents, not MP3 audio", async () => {
  const mpegLikeBytes = Buffer.from([0xff, 0xfb, 0x90, 0x64]);
  const files = {
    pdf: Buffer.concat([Buffer.from("%PDF-1.7\n"), mpegLikeBytes]),
    png: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      mpegLikeBytes,
    ]),
  };
  const bot = new BotConstructor("test-token");
  const sentDocuments = [];
  const sentAudio = [];
  bot.api = async (method, payload) => {
    if (method !== "getFile") return { message_id: 1 };
    return {
      file_path: payload.file_id,
      file_size: files[payload.file_id].length,
    };
  };
  bot.downloadFile = async (filePath) => files[filePath];
  bot.sendDocument = async (...args) => sentDocuments.push(args);
  bot.sendAudio = async (...args) => sentAudio.push(args);
  registerFileEditor(bot);

  for (const [fileId, fileName, mimeType, userId] of [
    ["pdf", "document.pdf", "application/pdf", 25],
    ["png", "picture.png", "image/png", 26],
  ]) {
    const user = { id: userId };
    const chat = { id: userId, type: "private" };
    await bot.processUpdate({
      message: {
        chat,
        from: user,
        document: {
          file_id: fileId,
          file_name: fileName,
          mime_type: mimeType,
          file_size: files[fileId].length,
        },
      },
    });
    await bot.processUpdate({
      callback_query: {
        id: `send-${fileId}`,
        from: user,
        data: "file:send",
        message: { chat, message_id: userId },
      },
    });
  }

  assert.equal(sentDocuments.length, 2);
  assert.deepEqual(sentDocuments.map((args) => args[2]), ["document.pdf", "picture.png"]);
  assert.equal(sentAudio.length, 0);
});

test("file editor detects MP3 content and sends it with an MP3 filename", async () => {
  const bot = new BotConstructor("test-token");
  const source = Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000audio");
  const sent = [];
  bot.api = async (_method, payload) => ({
    file_path: payload.file_id,
    file_size: source.length,
  });
  bot.downloadFile = async () => source;
  bot.sendAudio = async (...args) => sent.push(args);
  registerFileEditor(bot);
  const user = { id: 22 };
  const privateChat = { id: 22, type: "private" };

  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      document: {
        file_id: "mp3-content",
        file_name: "track.m4a",
        mime_type: "application/octet-stream",
        file_size: source.length,
      },
    },
  });
  await bot.processUpdate({
    callback_query: {
      id: "send-mp3",
      from: user,
      data: "file:send",
      message: { chat: privateChat, message_id: 1 },
    },
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], "track.mp3");
  assert.deepEqual(sent[0][1], source);
});

test("file editor accepts image documents with generic MIME types as thumbnails", async () => {
  const bot = new BotConstructor("test-token");
  const source = Buffer.from("sample document bytes");
  const cover = await sharp({
    create: {
      width: 48,
      height: 48,
      channels: 3,
      background: "#f43f5e",
    },
  }).png().toBuffer();
  const files = { source, cover };
  const sent = [];
  bot.api = async (method, payload) => {
    if (method !== "getFile") return { message_id: 1 };
    return {
      file_path: payload.file_id,
      file_size: files[payload.file_id].length,
    };
  };
  bot.downloadFile = async (filePath) => files[filePath];
  bot.sendDocument = async (...args) => sent.push(args);
  registerFileEditor(bot);
  const user = { id: 23 };
  const privateChat = { id: 23, type: "private" };
  const click = async (data, messageId) =>
    bot.processUpdate({
      callback_query: {
        id: `generic-image-${messageId}`,
        from: user,
        data,
        message: { chat: privateChat, message_id: messageId },
      },
    });

  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      document: {
        file_id: "source",
        file_name: "original.pdf",
        mime_type: "application/pdf",
        file_size: source.length,
      },
    },
  });
  await click("file:thumbnail", 1);
  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      document: {
        file_id: "cover",
        file_name: "cover.bin",
        mime_type: "application/octet-stream",
        file_size: cover.length,
      },
    },
  });
  await click("file:send", 2);

  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], "original.pdf");
  assert.ok(Buffer.isBuffer(sent[0][3].thumbnail));
  assert.ok(sent[0][3].thumbnail.length <= 200 * 1024);
});

test("file editor converts non-MP3 audio to a real MP3 before sending", async () => {
  const sampleRate = 8000;
  const sampleCount = sampleRate / 2;
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    pcm.writeInt16LE(Math.round(Math.sin((index * 2 * Math.PI * 440) / sampleRate) * 8000), index * 2);
  }
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);

  const bot = new BotConstructor("test-token");
  const sent = [];
  bot.api = async (_method, payload) => ({
    file_path: payload.file_id,
    file_size: wav.length,
  });
  bot.downloadFile = async () => wav;
  bot.sendAudio = async (...args) => sent.push(args);
  registerFileEditor(bot);
  const user = { id: 24 };
  const privateChat = { id: 24, type: "private" };

  await bot.processUpdate({
    message: {
      chat: privateChat,
      from: user,
      audio: {
        file_id: "wav-audio",
        file_name: "track.wav",
        mime_type: "audio/wav",
        file_size: wav.length,
      },
    },
  });
  await bot.processUpdate({
    callback_query: {
      id: "send-converted",
      from: user,
      data: "file:send",
      message: { chat: privateChat, message_id: 1 },
    },
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], "track.mp3");
  assert.equal(sent[0][1].subarray(0, 3).toString("ascii"), "ID3");
});

test("billing defaults and calendar monthly due dates are correct", () => {
  const settings = getBillingSettings({
    prices: { qr: { enabled: false } },
    paymentInstructions: "Karta: 0000",
    sampleBots: { qr: "sample_qr_bot" },
  });
  assert.deepEqual(settings.prices.qr, {
    initial: 10000,
    monthly: 1000,
    enabled: false,
  });
  assert.deepEqual(settings.prices.watermark, {
    initial: 10000,
    monthly: 1000,
    enabled: true,
  });
  assert.deepEqual(settings.prices["file-editor"], {
    initial: 10000,
    monthly: 1000,
    enabled: true,
  });
  assert.deepEqual(settings.stars, { count: 100, amount: 25000 });
  assert.deepEqual(settings.prices["image-text"], {
    initial: 10000,
    monthly: 1000,
    enabled: true,
  });
  assert.equal(Object.hasOwn(settings.prices, "music"), false);
  assert.equal(Object.hasOwn(settings.sampleBots, "music"), false);
  assert.equal(settings.sampleBots.qr, "sample_qr_bot");
  assert.equal(settings.sampleBots.watermark, "");
  assert.equal(parseSampleBotUsername("@sample_bot"), "sample_bot");
  assert.equal(parseSampleBotUsername("https://t.me/sample_bot"), "sample_bot");
  assert.equal(parseSampleBotUsername("t.me/sample_bot"), "sample_bot");
  assert.equal(parseSampleBotUsername("/clear"), "");
  assert.equal(parseSampleBotUsername("https://example.com/sample_bot"), null);
  assert.equal(parseSampleBotUsername("bad name"), null);
  assert.equal(
    addCalendarMonth(new Date("2026-01-31T00:00:00.000Z")).toISOString(),
    "2026-02-28T00:00:00.000Z",
  );
});

test("bot prepayment quote includes an unpaid initial fee and extends paid time", () => {
  const quote = getBotMonthPaymentQuote(
    {
      initialFeePaid: false,
      trialEndsAt: new Date("2026-03-10T00:00:00.000Z"),
      pricing: { initial: 10000, monthly: 2000 },
    },
    3,
    new Date("2026-03-01T00:00:00.000Z"),
  );
  assert.equal(quote.amount, 16000);
  assert.equal(quote.initialFee, 10000);
  assert.equal(quote.nextBillingAt.toISOString(), "2026-06-10T00:00:00.000Z");

  const paidQuote = getBotMonthPaymentQuote(
    {
      initialFeePaid: true,
      nextBillingAt: new Date("2026-05-15T00:00:00.000Z"),
      pricing: { initial: 10000, monthly: 2000 },
    },
    3,
    new Date("2026-04-01T00:00:00.000Z"),
  );
  assert.equal(paidQuote.amount, 6000);
  assert.equal(paidQuote.nextBillingAt.toISOString(), "2026-08-15T00:00:00.000Z");
  assert.throws(
    () => getBotMonthPaymentQuote({ pricing: { initial: 10000, monthly: 2000 } }, 13),
    /1–12/,
  );
});

test("bot prepayment debits atomically and leaves bot unchanged when balance is short", async () => {
  const bot = {
    _id: 57,
    ownerId: 8,
    username: "prepaid_bot",
    initialFeePaid: true,
    billingStatus: "suspended",
    nextBillingAt: new Date("2026-03-01T00:00:00.000Z"),
    pricing: { initial: 10000, monthly: 2000 },
  };
  const transactions = [];
  let balance = 10000;
  const service = new BillingService({
    client: {
      startSession: () => ({
        withTransaction: async (operation) => operation(),
        endSession: async () => {},
      }),
    },
    Bots: {
      findOne: async () => ({ ...bot }),
      updateOne: async (_filter, update) => {
        Object.assign(bot, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete bot[key];
        return { matchedCount: 1 };
      },
    },
    Users: {
      findOne: async () => ({ balance }),
      updateOne: async (_filter, update) => {
        if (balance < -update.$inc.balance) return { matchedCount: 0 };
        balance += update.$inc.balance;
        return { matchedCount: 1 };
      },
    },
    BalanceTransactions: {
      findOne: async ({ reference }) =>
        transactions.find((entry) => entry.reference === reference) || null,
      insertOne: async (entry) => transactions.push(entry),
    },
  });
  const now = new Date("2026-04-01T00:00:00.000Z");
  const requestId = "123e4567-e89b-42d3-a456-426614174000";

  const result = await service.purchaseBotMonths(
    bot._id,
    bot.ownerId,
    3,
    now,
    requestId,
  );
  assert.equal(result.status, "charged");
  assert.equal(result.wasSuspended, true);
  assert.equal(result.quote.amount, 6000);
  assert.equal(balance, 4000);
  assert.equal(bot.billingStatus, "active");
  assert.equal(bot.nextBillingAt.toISOString(), "2026-07-01T00:00:00.000Z");
  assert.equal(transactions[0].amount, -6000);
  assert.equal(transactions[0].months, 3);

  const duplicate = await service.purchaseBotMonths(
    bot._id,
    bot.ownerId,
    3,
    now,
    requestId,
  );
  assert.equal(duplicate.status, "already_charged");
  assert.equal(balance, 4000);
  assert.equal(transactions.length, 1);

  balance = 1000;
  const before = bot.nextBillingAt;
  const insufficient = await service.purchaseBotMonths(bot._id, bot.ownerId, 2, now);
  assert.equal(insufficient.status, "insufficient");
  assert.equal(insufficient.balance, 1000);
  assert.equal(balance, 1000);
  assert.equal(bot.nextBillingAt, before);
  assert.equal(transactions.length, 1);
});

test("due bot billing debits the balance once or suspends on insufficient funds", async () => {
  const bot = {
    _id: 55,
    ownerId: 8,
    username: "trial_bot",
    trialEndsAt: new Date("2026-03-01T00:00:00.000Z"),
    initialFeePaid: false,
    billingStatus: "trial",
    pricing: { initial: 10000, monthly: 1000 },
  };
  const transactions = [];
  let balance = 12000;
  const service = new BillingService({
    client: {
      startSession: () => ({
        withTransaction: async (operation) => operation(),
        endSession: async () => {},
      }),
    },
    Bots: {
      findOne: async () => ({ ...bot }),
      updateOne: async (_filter, update) => {
        Object.assign(bot, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete bot[key];
        return { matchedCount: 1, modifiedCount: 1 };
      },
    },
    Users: {
      updateOne: async (_filter, update) => {
        if (balance < -update.$inc.balance) return { matchedCount: 0 };
        balance += update.$inc.balance;
        return { matchedCount: 1 };
      },
    },
    Topups: {},
    BalanceTransactions: {
      findOne: async ({ reference }) =>
        transactions.find((entry) => entry.reference === reference) || null,
      insertOne: async (entry) => transactions.push(entry),
    },
    PlatformSettings: {},
    stopChild: () => {},
    startChild: async () => {},
    notifyOwner: async () => {},
  });

  const charged = await service.chargeBot(
    bot._id,
    new Date("2026-03-01T00:00:00.000Z"),
  );
  assert.equal(charged.status, "charged");
  assert.equal(balance, 1000);
  assert.equal(bot.initialFeePaid, true);
  assert.equal(bot.nextBillingAt.toISOString(), "2026-04-01T00:00:00.000Z");
  assert.equal(transactions[0].amount, -11000);

  bot.nextBillingAt = new Date("2026-04-01T00:00:00.000Z");
  balance = 500;
  const suspended = await service.chargeBot(
    bot._id,
    new Date("2026-04-01T00:00:00.000Z"),
  );
  assert.equal(suspended.status, "suspended");
  assert.equal(bot.billingStatus, "suspended");
  assert.equal(balance, 500);
  assert.equal(transactions.length, 1);
});

test("billing skips bots whose type was removed from the maker", async () => {
  const service = new BillingService({
    Bots: {
      find: () => [{
        _id: 56,
        type: "music",
      }],
    },
  });
  let charged = false;
  service.chargeBot = async () => {
    charged = true;
  };

  const summary = await service.processDueBots();

  assert.equal(charged, false);
  assert.deepEqual(summary, { charged: 0, suspended: 0, resumed: 0 });
});

test("manual top-up approval credits the balance only once", async () => {
  const topup = {
    _id: "topup-1",
    ownerId: 8,
    method: "manual",
    status: "pending",
    amount: 25000,
  };
  let balance = 0;
  const entries = [];
  const service = new BillingService({
    client: {
      startSession: () => ({
        withTransaction: async (operation) => operation(),
        endSession: async () => {},
      }),
    },
    Bots: {},
    Users: {
      updateOne: async (_filter, update) => {
        balance += update.$inc.balance;
        return { matchedCount: 1 };
      },
    },
    Topups: {
      findOne: async () => topup.status === "pending" ? { ...topup } : null,
      updateOne: async (_filter, update) => {
        if (topup.status !== "pending") return { modifiedCount: 0 };
        Object.assign(topup, update.$set);
        return { modifiedCount: 1 };
      },
    },
    BalanceTransactions: {
      insertOne: async (entry) => entries.push(entry),
    },
    PlatformSettings: {},
  });

  const approved = await service.approveManualTopup(topup._id, 99);
  const duplicate = await service.approveManualTopup(topup._id, 99);

  assert.equal(approved.amount, 25000);
  assert.equal(duplicate, null);
  assert.equal(balance, 25000);
  assert.equal(entries.length, 1);
});

test("admin balance changes are recorded with the previous and new amount", async () => {
  const user = { _id: 8, balance: 1000 };
  const entries = [];
  const service = new BillingService({
    client: {
      startSession: () => ({
        withTransaction: async (operation) => operation(),
        endSession: async () => {},
      }),
    },
    Bots: {},
    Users: {
      findOne: async () => ({ ...user }),
      updateOne: async (_filter, update) => {
        Object.assign(user, update.$set);
        return { matchedCount: 1 };
      },
    },
    Topups: {},
    BalanceTransactions: {
      insertOne: async (entry) => entries.push(entry),
    },
    PlatformSettings: {},
  });

  const result = await service.setUserBalance(8, 5000, 99);

  assert.deepEqual(result, { oldBalance: 1000, balance: 5000 });
  assert.equal(entries[0].amount, 4000);
  assert.equal(entries[0].type, "admin_balance_adjustment");
  assert.equal(entries[0].adminId, 99);
  await assert.rejects(() => service.setUserBalance(8, -1, 99), /Balans/);
});

test("slow private-chat handlers show animated loading and remove it when done", async () => {
  const bot = new BotConstructor("test-token", {
    loadingDelay: 0,
    loadingInterval: 5,
  });
  const events = [];
  bot.sendMessage = async (_chatId, text) => {
    events.push({ type: "loading", text });
    return { message_id: 321 };
  };
  bot.editMessageText = async (_chatId, _messageId, text) => {
    events.push({ type: "frame", text });
  };
  bot.api = async (method) => {
    events.push({ type: method });
    return true;
  };
  bot.command("slow", async (ctx) => {
    ctx.loadingText = "Token tekshirilmoqda";
    await new Promise((resolve) => setTimeout(resolve, 80));
  });

  await bot.processUpdate({
    message: {
      chat: { id: 7, type: "private" },
      from: { id: 7 },
      text: "/slow",
    },
  });

  assert.ok(events.some((event) => event.type === "loading" && /Token tekshirilmoqda/.test(event.text)));
  assert.ok(events.some((event) => event.type === "frame" && /Token tekshirilmoqda\./.test(event.text)));
  assert.ok(events.some((event) => event.type === "deleteMessage"));
});

test("loading feedback can be disabled for a specific bot instance", async () => {
  const bot = new BotConstructor("test-token", {
    disableLoading: true,
    loadingDelay: 0,
  });
  const sentMessages = [];
  bot.sendMessage = async (...args) => sentMessages.push(args);
  bot.command("slow", async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  await bot.processUpdate({
    message: {
      chat: { id: 7, type: "private" },
      from: { id: 7 },
      text: "/slow",
    },
  });

  assert.deepEqual(sentMessages, []);
});

test("admin broadcast does not block the bot from handling new messages", async () => {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 456, ownerId: 77, username: "test_bot" };
  const replies = [];
  let releaseDelivery;
  let signalDeliveryStarted;
  let signalBroadcastFinished;
  const deliveryGate = new Promise((resolve) => {
    releaseDelivery = resolve;
  });
  const deliveryStarted = new Promise((resolve) => {
    signalDeliveryStarted = resolve;
  });
  const broadcastFinished = new Promise((resolve) => {
    signalBroadcastFinished = resolve;
  });

  bot.sendMessage = async (chatId, text) => {
    replies.push({ chatId, text });
    if (chatId === 88) {
      signalDeliveryStarted();
      await deliveryGate;
    }
    if (chatId === 77 && text.startsWith("Yuborildi:")) {
      signalBroadcastFinished();
    }
  };
  bot.editMessageText = async (_chatId, _messageId, text) => replies.push({ chatId: 77, text });
  bot.answerCallbackQuery = async () => true;
  registerAdminPanel(bot, {
    doc,
    Bots: {},
    Subs: { find: () => [{ userId: 88 }] },
  });

  try {
    await bot.processUpdate({
      callback_query: {
        id: "broadcast",
        from: { id: 77 },
        message: { chat: { id: 77, type: "private" }, message_id: 1 },
        data: "admin:broadcast",
      },
    });
    const broadcastUpdate = bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "Broadcast matni",
      },
    });
    await Promise.race([
      deliveryStarted,
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("Broadcast delivery did not start.")), 1_000),
      ),
    ]);

    const handlerReturned = await Promise.race([
      broadcastUpdate.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(handlerReturned, true);

    await bot.processUpdate({
      message: {
        chat: { id: 77, type: "private" },
        from: { id: 77 },
        text: "/admin",
      },
    });
    assert.ok(replies.some((reply) => reply.text.includes("admin paneli")));
  } finally {
    releaseDelivery();
  }

  await Promise.race([
    broadcastFinished,
    new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error("Broadcast did not finish.")), 1_000),
    ),
  ]);
  assert.ok(replies.some((reply) => reply.text.includes("Xabar yuborish boshlandi")));
});

test("slow channel-post handlers show loading privately to the bot owner", async () => {
  const bot = new BotConstructor("test-token", {
    loadingDelay: 0,
    loadingInterval: 5,
  });
  const loadingChats = [];
  bot.sendMessage = async (chatId) => {
    loadingChats.push(chatId);
    return { message_id: 654 };
  };
  bot.editMessageText = async () => {};
  bot.api = async () => true;
  bot.onUpdate("channel_post", async (ctx) => {
    ctx.loadingChatId = 42;
    ctx.loadingText = "Kanal posti yangilanmoqda";
    await new Promise((resolve) => setTimeout(resolve, 25));
  });

  await bot.processUpdate({
    channel_post: {
      chat: { id: -1001, type: "channel" },
      text: "new post",
    },
  });

  assert.deepEqual(loadingChats, [42]);
});

test("QR template generates a QR image and decodes a QR photo", async () => {
  const bot = new BotConstructor("test-token");
  const sentPhotos = [];
  const sentMessages = [];
  bot.sendPhoto = async (...args) => sentPhotos.push(args);
  bot.sendMessage = async (...args) => sentMessages.push(args);
  registerQrGenerator(bot);

  const message = {
    chat: { id: 7, type: "private" },
    from: { id: 7 },
    text: "https://example.com",
  };
  await bot.processUpdate({ message });
  assert.equal(sentPhotos.length, 1);
  assert.equal(sentPhotos[0][0], 7);
  assert.ok(Buffer.isBuffer(sentPhotos[0][1]));

  const qrImage = await QRCode.toBuffer("decoded QR content", { type: "png" });
  bot.api = async () => ({ file_path: "photos/test.png", file_size: qrImage.length });
  bot.downloadFile = async () => qrImage;
  await bot.processUpdate({
    message: {
      ...message,
      text: undefined,
      photo: [{ file_id: "photo" }],
    },
  });
  assert.match(sentMessages.at(-1)[1], /decoded QR content/);
});

test("plain QR stays scannable", async () => {
  const text = "https://example.com/qr-style-test";
  const image = await registerQrGenerator.createStyledQr(text);
  const { data, info } = await sharp(image)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const decoded = jsQR(new Uint8ClampedArray(data), info.width, info.height);
  assert.equal(decoded?.data, text);
  assert.equal(await registerQrGenerator.decodeQrImage(image), text);
});

test("nickname template returns several Unicode styles", async () => {
  const bot = new BotConstructor("test-token");
  let response;
  bot.sendMessage = async (_chatId, text, options) => {
    response = { text, options };
  };
  registerNicknameFont(bot);

  await bot.processUpdate({
    message: {
      chat: { id: 7, type: "private" },
      from: { id: 7 },
      text: "Ali_123 💙",
    },
  });

  assert.match(response.text, /17 xil nickname/);
  const buttons = response.options.reply_markup.inline_keyboard.flat();
  assert.equal(buttons.length, 17);
  assert.equal(new Set(buttons.map((button) => button.text)).size, 17);
  for (const button of buttons) {
    assert.deepEqual(button.copy_text, { text: button.text });
  }
  assert.ok(buttons.some((button) => button.text.includes("💙")));
});

test("nickname template rejects labels exceeding Telegram's button limit", async () => {
  const bot = new BotConstructor("test-token");
  let reply;
  bot.sendMessage = async (_chatId, text) => {
    reply = text;
  };
  registerNicknameFont(bot);

  await bot.processUpdate({
    message: {
      chat: { id: 7, type: "private" },
      from: { id: 7 },
      text: "x".repeat(33),
    },
  });

  assert.match(reply, /32 belgidan oshmasin/);
});

test("subscription gate blocks non-members and lets members continue", async () => {
  const bot = new BotConstructor("test-token");
  const doc = {
    _id: 456,
    ownerId: 123,
    username: "test_bot",
    requiredChannel: -1001,
    requiredChannelLink: "https://t.me/test_channel",
  };
  bot.config = doc;
  let status = "left";
  const replies = [];
  let handled = 0;
  let subscriberWrites = 0;
  let membershipChecks = 0;
  const Subs = { updateOne: async () => subscriberWrites++ };
  bot.api = async () => {
    membershipChecks++;
    return { status };
  };
  bot.sendMessage = async (_chatId, text, options) => replies.push({ text, options });
  require("../bots/admin-panel").registerSubscriptionGate(bot, { doc, Subs });
  bot.onText(/^hello$/, async () => handled++);

  const message = {
    chat: { id: 7, type: "private" },
    from: { id: 7 },
    text: "hello",
  };
  await bot.processUpdate({ message });
  assert.equal(handled, 0);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].options.reply_markup.inline_keyboard[0][0].url, doc.requiredChannelLink);

  status = "member";
  await bot.processUpdate({ message });
  await bot.processUpdate({ message });
  assert.equal(handled, 2);
  assert.equal(subscriberWrites, 1);
  assert.equal(membershipChecks, 2);
});

test("each bot instance gets the correct token-free JavaScript file", async () => {
  for (const [type, moduleName] of [
    ["smm", "smm-panel"],
    ["qr", "qr-generator"],
    ["nickname", "nickname-font"],
    ["footer", "channel-footer"],
    ["watermark", "watermark"],
    ["file-editor", "file-editor"],
    ["image-text", "image-text-editor"],
  ]) {
    const botId = 8_000_000_000_000 + Math.floor(Math.random() * 1_000_000);
    const doc = { _id: botId, type, token: "must-not-be-written" };
    const filePath = generatedFilePath(botId);
    try {
      await writeGeneratedBotFile(doc);
      const source = await fs.readFile(filePath, "utf8");
      const generated = require(filePath);
      assert.equal(generated.botId, botId);
      assert.equal(generated.register, require(`../bots/${moduleName}`));
      assert.doesNotMatch(source, /must-not-be-written/);
    } finally {
      await removeGeneratedBotFile(botId);
    }
  }
});

test("image text editor replaces only the sample title", async () => {
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot.sendPhoto = async (...args) => sent.push(args);
  bot.sendMessage = async () => ({ message_id: 1 });
  registerImageTextEditor(bot);
  const user = { id: 33 };
  const chat = { id: 33, type: "private" };

  await bot.processUpdate({
    message: {
      chat,
      from: user,
      text: "/start",
    },
  });
  for (const text of ["My Quantity", "My Product", "9001", "9:30", "88"]) {
    await bot.processUpdate({
      message: {
        chat,
        from: user,
        text,
      },
    });
  }

  assert.equal(sent.length, 2);
  assert.equal(sent[1][2], "edited-uzum.png");
  const original = await fs.readFile(path.join(__dirname, "..", "images", "uzum.png"));
  const [originalMetadata, resultMetadata] = await Promise.all([
    sharp(original).metadata(),
    sharp(sent[1][1]).metadata(),
  ]);
  assert.equal(resultMetadata.width, originalMetadata.width);
  assert.equal(resultMetadata.height, originalMetadata.height);

  const originalPhoneArea = await sharp(original)
    .extract({ left: 0, top: 600, width: 768, height: 1106 })
    .ensureAlpha()
    .raw()
    .toBuffer();
  const resultPhoneArea = await sharp(sent[1][1])
    .extract({ left: 0, top: 600, width: 768, height: 1106 })
    .ensureAlpha()
    .raw()
    .toBuffer();
  assert.equal(Buffer.compare(resultPhoneArea, originalPhoneArea), 0);
  await assert.rejects(replaceTemplateTitle("A".repeat(49)), /belgi/);
});

test("image text editor direct text is backward compatible", async () => {
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot.sendPhoto = async (...args) => sent.push(args);
  registerImageTextEditor(bot);
  const user = { id: 34 };
  const chat = { id: 34, type: "private" };

  await bot.processUpdate({
    message: {
      chat,
      from: user,
      text: "My New Title",
    },
  });

  assert.equal(sent.length, 1);
  assert.equal(sent[0][2], "edited-uzum.png");
  const original = await fs.readFile(path.join(__dirname, "..", "images", "uzum.png"));
  const [originalMetadata, resultMetadata] = await Promise.all([
    sharp(original).metadata(),
    sharp(sent[0][1]).metadata(),
  ]);
  assert.equal(resultMetadata.width, originalMetadata.width);
  assert.equal(resultMetadata.height, originalMetadata.height);

  const originalPhoneArea = await sharp(original)
    .extract({ left: 0, top: 600, width: 768, height: 1106 })
    .ensureAlpha()
    .raw()
    .toBuffer();
  const resultPhoneArea = await sharp(sent[0][1])
    .extract({ left: 0, top: 600, width: 768, height: 1106 })
    .ensureAlpha()
    .raw()
    .toBuffer();
  assert.equal(Buffer.compare(resultPhoneArea, originalPhoneArea), 0);
  await assert.rejects(replaceTemplateTitle("A".repeat(49)), /belgi/);
});

test("channel footer template appends to channel posts and preserves entities", async () => {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 456, ownerId: 123, username: "footer_bot" };
  const settings = {
    botId: doc._id,
    channelId: -1001,
    enabled: true,
    footer: {
      text: "Read more",
      entities: [{ type: "italic", offset: 0, length: 4 }],
    },
  };
  const edits = [];
  const Settings = {
    findOne: async (filter) => (filter.channelId === -1001 ? settings : null),
    updateOne: async () => {},
  };
  bot.api = async (method, payload) => {
    edits.push({ method, payload });
    return true;
  };
  registerChannelFooter(bot, { doc, Settings });

  await bot.processUpdate({
    channel_post: {
      chat: { id: -1001, type: "channel", title: "Test channel" },
      message_id: 7,
      text: "New post",
      entities: [{ type: "bold", offset: 0, length: 3 }],
      reply_markup: { inline_keyboard: [] },
    },
  });

  assert.equal(edits.length, 1);
  assert.equal(edits[0].method, "editMessageText");
  assert.equal(edits[0].payload.text, "New post\n\nRead more");
  assert.deepEqual(edits[0].payload.entities, [
    { type: "bold", offset: 0, length: 3 },
    { type: "italic", offset: 10, length: 4 },
  ]);
  assert.deepEqual(edits[0].payload.reply_markup, { inline_keyboard: [] });

  await bot.processUpdate({
    channel_post: {
      chat: { id: -1001, type: "channel", title: "Test channel" },
      message_id: 8,
      photo: [{ file_id: "photo" }],
      caption: "Photo caption",
      caption_entities: [{ type: "bold", offset: 0, length: 5 }],
    },
  });
  assert.equal(edits[1].method, "editMessageCaption");
  assert.equal(edits[1].payload.caption, "Photo caption\n\nRead more");
  assert.deepEqual(edits[1].payload.caption_entities, [
    { type: "bold", offset: 0, length: 5 },
    { type: "italic", offset: 15, length: 4 },
  ]);
});

test("channel footer owner can save formatted text and select an authorized channel", async () => {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 456, ownerId: 123, username: "footer_bot" };
  let settings = null;
  const updates = [];
  const replies = [];
  const Settings = {
    findOne: async (filter) => {
      if (filter.channelId) return null;
      return settings;
    },
    updateOne: async (_filter, update) => {
      updates.push(update);
      settings = {
        ...settings,
        ...update.$set,
      };
      if (update.$unset) {
        for (const key of Object.keys(update.$unset)) delete settings[key];
      }
    },
  };
  bot.api = async (method) => {
    if (method === "getChat") {
      return { id: -1001, type: "channel", title: "Test channel" };
    }
    if (method === "getChatMember") {
      return {
        status: "administrator",
        can_edit_messages: true,
      };
    }
    throw new Error(`Unexpected API method: ${method}`);
  };
  bot.sendMessage = async (_chatId, text, options) => replies.push({ text, options });
  const controls = registerChannelFooter(bot, { doc, Settings });

  await bot.processUpdate({
    message: {
      chat: { id: doc.ownerId, type: "private" },
      from: { id: doc.ownerId },
      text: "/start",
    },
  });
  const channelButton =
    replies[0].options.reply_markup.keyboard[0][1].request_chat;
  assert.equal(channelButton.chat_is_channel, true);
  assert.equal(channelButton.user_administrator_rights.can_promote_members, true);
  assert.equal(channelButton.bot_administrator_rights.can_edit_messages, true);

  await bot.processUpdate({
    message: {
      chat: { id: doc.ownerId, type: "private" },
      from: { id: doc.ownerId },
      text: "✍️ Matn o'rnatish",
    },
  });
  await bot.processUpdate({
    message: {
      chat: { id: doc.ownerId, type: "private" },
      from: { id: doc.ownerId },
      text: "Read this",
      entities: [{ type: "bold", offset: 0, length: 4 }],
    },
  });
  assert.deepEqual(settings.footer, {
    text: "Read this",
    entities: [{ type: "bold", offset: 0, length: 4 }],
  });

  await bot.processUpdate({
    message: {
      chat: { id: doc.ownerId, type: "private" },
      from: { id: doc.ownerId },
      chat_shared: { request_id: 1, chat_id: -1001 },
    },
  });
  assert.equal(settings.channelId, -1001);
  assert.equal(settings.channelTitle, "Test channel");
  assert.equal(replies.at(-1).text, "✅ Kanal ulandi: Test channel");

  settings.awaiting = true;
  assert.equal(await controls.cancelPending({ from: { id: doc.ownerId } }), true);
  assert.equal(settings.awaiting, false);
  assert.ok(updates.length >= 4);
});

test("watermark processing supports requested ratios, logo shapes, and positions", async () => {
  const image = await sharp({
    create: {
      width: 320,
      height: 240,
      channels: 3,
      background: "#ffffff",
    },
  }).png().toBuffer();
  const logo = await sharp({
    create: {
      width: 120,
      height: 80,
      channels: 3,
      background: "#e11d48",
    },
  }).png().toBuffer();

  const cases = [
    { size: "original", width: 320, height: 240, position: "topRight", shape: "original" },
    { size: "landscape", width: 1280, height: 720, position: "topLeft", shape: "square" },
    { size: "portrait", width: 720, height: 1280, position: "bottomCenter", shape: "round" },
    { size: "square", width: 1080, height: 1080, position: "topRight", shape: "round" },
    { size: "threeFour", width: 900, height: 1200, position: "bottomCenter", shape: "original" },
  ];

  for (const options of cases) {
    const output = await createWatermarkedImage({
      imageBuffer: image,
      logoBuffer: logo,
      ...options,
    });
    const metadata = await sharp(output).metadata();
    assert.equal(metadata.width, options.width);
    assert.equal(metadata.height, options.height);
    assert.equal(metadata.format, "jpeg");
  }
});

test("watermark logo size can be reduced or enlarged", async () => {
  const image = await sharp({
    create: {
      width: 320,
      height: 240,
      channels: 3,
      background: "#ffffff",
    },
  }).png().toBuffer();
  const logo = await sharp({
    create: {
      width: 80,
      height: 80,
      channels: 3,
      background: "#ef4444",
    },
  }).png().toBuffer();

  const countLogoPixels = async (logoScale) => {
    const result = await createWatermarkedImage({
      imageBuffer: image,
      logoBuffer: logo,
      shape: "square",
      position: "topLeft",
      logoScale,
    });
    const { data } = await sharp(result).raw().toBuffer({ resolveWithObject: true });
    let count = 0;
    for (let index = 0; index < data.length; index += 3) {
      if (data[index] - data[index + 1] > 70) count++;
    }
    return count;
  };

  const smallLogoPixels = await countLogoPixels("small");
  const largeLogoPixels = await countLogoPixels("xlarge");
  assert.ok(smallLogoPixels > 0);
  assert.ok(largeLogoPixels > smallLogoPixels * 5);
});

test("watermark bot accepts PNG documents and processes uploaded files", async () => {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 456, username: "watermark_bot" };
  const profiles = new Map();
  const logo = await sharp({
    create: {
      width: 40,
      height: 40,
      channels: 3,
      background: "#ef4444",
    },
  }).png().toBuffer();
  const photo = await sharp({
    create: {
      width: 100,
      height: 80,
      channels: 3,
      background: "#ffffff",
    },
  }).png().toBuffer();
  const sentPhotos = [];
  const replies = [];
  const edits = [];
  const WatermarkProfiles = {
    findOne: async ({ botId, userId }) => profiles.get(`${botId}:${userId}`) || null,
    updateOne: async ({ botId, userId }, update) => {
      const key = `${botId}:${userId}`;
      const profile = profiles.get(key) || {};
      Object.assign(profile, update.$setOnInsert, update.$set);
      for (const field of Object.keys(update.$unset || {})) delete profile[field];
      profiles.set(key, profile);
    },
  };
  bot.api = async (method, payload) => {
    if (method === "getFile") {
      return { file_path: payload.file_id === "logo" ? "logo.png" : "photo.png" };
    }
    if (method === "editMessageText") edits.push(payload);
    return true;
  };
  bot.downloadFile = async (filePath) => filePath === "logo.png" ? logo : photo;
  bot.sendMessage = async (_chatId, text, options) => replies.push({ text, options });
  bot.sendPhoto = async (...args) => sentPhotos.push(args);
  registerWatermarkBot(bot, { doc, WatermarkProfiles });

  const user = { id: 22 };
  const chat = { id: 22, type: "private" };
  const callback = async (data) => bot.processUpdate({
    callback_query: {
      id: data,
      data,
      from: user,
      message: { chat, message_id: 1 },
    },
  });

  await bot.processUpdate({
    message: { chat, from: user, text: "/start" },
  });
  assert.match(replies[0].text, /Watermark bot/);
  assert.deepEqual(
    replies[0].options.reply_markup.keyboard.flat().map((button) => button.text),
    ["📚 Shablonlar", "🖨 Pechat bosish"],
  );
  await bot.processUpdate({
    message: { chat, from: user, text: "Shablonlar" },
  });
  assert.ok(
    replies.at(-1).options.reply_markup.inline_keyboard.flat()
      .some((button) => button.callback_data === "wm:new-template"),
  );
  await callback("wm:new-template");
  assert.equal(profiles.get("456:22").awaiting, "template-name");
  await bot.processUpdate({
    message: { chat, from: user, text: "Namuna1" },
  });
  assert.equal(profiles.get("456:22").pendingTemplateName, "Namuna1");
  await bot.processUpdate({
    message: {
      chat,
      from: user,
      document: {
        file_id: "logo",
        mime_type: "application/octet-stream",
        file_name: "my-logo.png",
      },
    },
  });
  assert.ok(Buffer.isBuffer(profiles.get("456:22").templates[0].logo));
  assert.equal(profiles.get("456:22").awaiting, null);
  const firstTemplate = profiles.get("456:22").templates[0];
  assert.equal(firstTemplate.name, "Namuna1");

  await callback(`wm:manage:${firstTemplate.id}`);
  assert.match(edits.at(-1).text, /Namuna1 sozlamalari/);
  assert.deepEqual(
    edits.at(-1).reply_markup.inline_keyboard.flat().map((button) => button.callback_data),
    [
      `wm:template-logo:${firstTemplate.id}`,
      `wm:template-shape:${firstTemplate.id}`,
      `wm:template-scale:${firstTemplate.id}`,
      `wm:template-position:${firstTemplate.id}`,
      `wm:template-name:${firstTemplate.id}`,
      `wm:template-delete:${firstTemplate.id}`,
      "wm:templates",
    ],
  );
  await callback(`wm:template-name:${firstTemplate.id}`);
  await bot.processUpdate({
    message: { chat, from: user, text: "Brend logosi" },
  });
  assert.equal(
    profiles.get("456:22").templates[0].name,
    "Brend logosi",
  );
  await callback(`wm:template-shape:${firstTemplate.id}`);
  await callback(`wm:set-shape:${firstTemplate.id}:round`);
  await callback(`wm:template-position:${firstTemplate.id}`);
  await callback(`wm:set-position:${firstTemplate.id}:bottomCenter`);
  await callback(`wm:template-scale:${firstTemplate.id}`);
  assert.deepEqual(
    edits.at(-1).reply_markup.inline_keyboard[0].map((button) => button.text),
    ["8%", "10%", "20%", "30%"],
  );
  await callback(`wm:set-scale:${firstTemplate.id}:8`);

  await bot.processUpdate({
    message: { chat, from: user, text: "Shablonlar" },
  });
  await callback("wm:new-template");
  await bot.processUpdate({
    message: { chat, from: user, text: "Namuna2" },
  });
  assert.equal(profiles.get("456:22").pendingTemplateName, "Namuna2");
  await bot.processUpdate({
    message: {
      chat,
      from: user,
      document: {
        file_id: "logo",
        mime_type: "image/png",
        file_name: "second-logo.png",
      },
    },
  });
  const secondTemplate = profiles.get("456:22").templates.find(
    (template) => template.name === "Namuna2",
  );
  assert.ok(secondTemplate);
  const savedFirstTemplate = profiles.get("456:22").templates.find(
    (template) => template.id === firstTemplate.id,
  );
  assert.equal(savedFirstTemplate.shape, "round");
  assert.equal(savedFirstTemplate.position, "bottomCenter");
  assert.equal(savedFirstTemplate.logoScale, "8");
  await callback(`wm:manage:${secondTemplate.id}`);
  await callback(`wm:template-scale:${secondTemplate.id}`);
  await callback(`wm:set-scale:${secondTemplate.id}:20`);
  const savedTemplates = profiles.get("456:22").templates;
  assert.equal(savedTemplates.find((item) => item.id === firstTemplate.id).logoScale, "8");
  assert.equal(savedTemplates.find((item) => item.id === secondTemplate.id).logoScale, "20");

  await bot.processUpdate({
    message: {
      chat,
      from: user,
      document: {
        file_id: "photo",
        mime_type: "image/png",
        file_name: "image.png",
      },
    },
  });
  assert.match(replies.at(-1).text, /qaysi watermark shablonini/i);
  const useTemplateButton = replies.at(-1).options.reply_markup.inline_keyboard
    .flat()
    .find((button) => button.callback_data === `wm:use-template:${secondTemplate.id}`);
  assert.ok(useTemplateButton);
  await callback(useTemplateButton.callback_data);
  assert.equal(sentPhotos.length, 1);
  assert.match(sentPhotos[0][3].caption, /Namuna2/);

  await callback(`wm:template-delete:${secondTemplate.id}`);
  const confirmationButtons = edits.at(-1).reply_markup.inline_keyboard.flat();
  assert.ok(confirmationButtons.some(
    (button) => button.callback_data === `wm:confirm-delete:${secondTemplate.id}`,
  ));
  await callback(`wm:manage:${secondTemplate.id}`);
  assert.ok(profiles.get("456:22").templates.some(
    (template) => template.id === secondTemplate.id,
  ));
  await callback(`wm:template-delete:${secondTemplate.id}`);
  await callback(`wm:confirm-delete:${secondTemplate.id}`);
  assert.ok(!profiles.get("456:22").templates.some(
    (template) => template.id === secondTemplate.id,
  ));
  assert.ok(profiles.get("456:22").templates.some(
    (template) => template.id === firstTemplate.id,
  ));

  await bot.processUpdate({
    message: { chat, from: user, text: "Pechat bosish" },
  });
  const printTemplateButton = replies.at(-1).options.reply_markup.inline_keyboard
    .flat()
    .find((button) => button.callback_data === `wm:print-template:${firstTemplate.id}`);
  assert.ok(printTemplateButton);
  await callback(printTemplateButton.callback_data);
  await bot.processUpdate({
    message: {
      chat,
      from: user,
      document: {
        file_id: "photo",
        mime_type: "image/png",
        file_name: "image.png",
      },
    },
  });
  assert.equal(sentPhotos.length, 2);
  assert.match(sentPhotos[1][3].caption, /Brend logosi/);
  const outputMetadata = await sharp(sentPhotos[1][1]).metadata();
  assert.equal(outputMetadata.width, 100);
  assert.equal(outputMetadata.height, 80);
  assert.equal(profiles.get("456:22").awaiting, null);
});

test("legacy bot documents are migrated to QR, existing template choices stay unchanged", async () => {
  const updates = [];
  const Bots = {
    updateOne: async (filter, update) => updates.push({ filter, update }),
  };
  const legacyDoc = { _id: 11, type: "nickname", commands: [] };
  const currentNicknameDoc = { _id: 12, type: "nickname" };

  await normalizeBotType(legacyDoc, Bots);
  await normalizeBotType(currentNicknameDoc, Bots);

  assert.equal(legacyDoc.type, "qr");
  assert.equal("commands" in legacyDoc, false);
  assert.equal(currentNicknameDoc.type, "nickname");
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].update, {
    $set: { type: "qr" },
    $unset: { commands: "" },
  });
});

test("bot admin panel rejects non-owners and lets owner set channel", async () => {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 789, ownerId: 55, username: "admin_bot" };
  bot.config = doc;
  const updates = [];
  const replies = [];
  const edits = [];
  const sentMessages = [];
  let signalBroadcastFinished;
  const broadcastFinished = new Promise((resolve) => {
    signalBroadcastFinished = resolve;
  });
  const Bots = {
    updateOne: async (_filter, update) => updates.push(update),
  };
  const Subs = {
    countDocuments: async () => 0,
    find: () => ({
      [Symbol.asyncIterator]: async function* () {
        yield { userId: 101 };
        yield { userId: 102 };
      },
    }),
  };
  bot.api = async (method) => {
    if (method === "getChat") {
      return { id: -100123, title: "Test channel", username: "test_channel" };
    }
    if (method === "getChatMember") return { status: "administrator" };
    return true;
  };
  bot.sendMessage = async (chatId, text) => {
    replies.push(text);
    sentMessages.push({ chatId, text });
    if (chatId === 55 && text.startsWith("Yuborildi:")) signalBroadcastFinished();
  };
  bot.editMessageText = async (_chatId, _messageId, text) => edits.push(text);
  registerAdminPanel(bot, { doc, Bots, Subs });

  await bot.processUpdate({
    message: {
      chat: { id: 90, type: "private" },
      from: { id: 90 },
      text: "/admin",
    },
  });
  assert.match(replies[0], /faqat bot egasi/);

  await bot.processUpdate({
    message: {
      chat: { id: 55, type: "private" },
      from: { id: 55 },
      text: "/admin",
    },
  });
  assert.match(replies[1], /admin paneli/);

  const ownerMessage = {
    chat: { id: 55, type: "private" },
    from: { id: 55 },
    message_id: 1,
  };
  await bot.processUpdate({
    callback_query: {
      id: "stats",
      data: "admin:stats",
      from: ownerMessage.from,
      message: ownerMessage,
    },
  });
  assert.match(edits.at(-1), /Jami foydalanuvchi/);

  await bot.processUpdate({
    callback_query: {
      id: "welcome",
      data: "admin:welcome",
      from: ownerMessage.from,
      message: ownerMessage,
    },
  });
  await bot.processUpdate({
    message: { ...ownerMessage, text: "Yangi salomlashuv" },
  });
  assert.equal(bot.config.welcome, "Yangi salomlashuv");

  await bot.processUpdate({
    callback_query: {
      id: "broadcast",
      data: "admin:broadcast",
      from: ownerMessage.from,
      message: ownerMessage,
    },
  });
  await bot.processUpdate({
    message: { ...ownerMessage, text: "Sinov xabari" },
  });
  await Promise.race([
    broadcastFinished,
    new Promise((_resolve, reject) =>
      setTimeout(() => reject(new Error("Admin broadcast did not finish.")), 1_000),
    ),
  ]);
  assert.equal(sentMessages.filter((message) => message.chatId === 101 || message.chatId === 102).length, 2);

  await bot.processUpdate({
    callback_query: {
      id: "channel",
      data: "admin:channel",
      from: ownerMessage.from,
      message: ownerMessage,
    },
  });
  await bot.processUpdate({
    message: { ...ownerMessage, text: "@test_channel" },
  });

  assert.equal(bot.config.requiredChannel, -100123);
  assert.equal(bot.config.requiredChannelLink, "https://t.me/test_channel");
  assert.equal(updates.length, 2);
  assert.match(replies.at(-1), /Majburiy kanal sozlandi/);
  assert.ok(edits.length > 0);
});

test("User Bot stats include currently connected account count", async () => {
  const bot = new BotConstructor("test-token");
  const edits = [];
  bot.sendMessage = async () => ({});
  bot.editMessageText = async (_chatId, _messageId, text) => edits.push(text);
  bot.answerCallbackQuery = async () => ({});
  registerAdminPanel(bot, {
    doc: {
      _id: 789,
      ownerId: 55,
      username: "user_bot",
      type: "user-scheduler",
    },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: {
      countDocuments: async (filter) =>
        filter.createdAt ? 2 : 12,
    },
    onGetConnectedAccounts: async () => [
      { userId: 77, accountId: "12345", username: "test_user" },
      { userId: 88, accountId: "54321", username: "<invalid>" },
    ],
  });

  await bot.processUpdate({
    callback_query: {
      id: "stats",
      data: "admin:stats",
      from: { id: 55 },
      message: {
        chat: { id: 55, type: "private" },
        message_id: 1,
      },
    },
  });

  assert.match(edits.at(-1), /Jami foydalanuvchi: 12/);
  assert.match(edits.at(-1), /Bugun qo'shilgan: 2/);
  assert.match(edits.at(-1), /Hozir ulangan akkauntlar: 2/);
  assert.match(edits.at(-1), /Foydalanuvchi ID 77 → @test_user \(akkaunt ID: 12345\)/);
  assert.match(edits.at(-1), /Foydalanuvchi ID 88 → Telegram ID 54321 \(akkaunt ID: 54321\)/);
});

test("constructor main menu no longer includes a Premium section", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(
    path.join(__dirname, "..", "bot.js"),
    "utf8",
  );
  assert.doesNotMatch(source, /PREMIUM TARIF/);
  assert.doesNotMatch(source, /premium:buy:\(1\|3\|12\)/);
});

test("non-owner users can cancel their own User Bot input", async () => {
  const bot = new BotConstructor("test-token");
  const cancelledUsers = [];
  const replies = [];
  bot.sendMessage = async (_chatId, text) => replies.push(text);
  registerAdminPanel(bot, {
    doc: { _id: 789, ownerId: 55, username: "user_bot", type: "user-scheduler" },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: { countDocuments: async () => 0 },
    onCancel: async (ctx) => {
      cancelledUsers.push(ctx.from.id);
      return true;
    },
  });

  await bot.processUpdate({
    message: {
      chat: { id: 90, type: "private" },
      from: { id: 90 },
      text: "/cancel",
    },
  });

  assert.deepEqual(cancelledUsers, [90]);
  assert.deepEqual(replies, ["Amal bekor qilindi."]);
});

test("SMM API keeps the charge when the provider accepted the order", async () => {
  const crypto = require("node:crypto");
  const key = "smm_test_key";
  const user = {
    _id: 5,
    botId: 321,
    balance: 100000,
    smmApiKeyHash: crypto.createHash("sha256").update(key).digest("hex"),
  };
  const users = {
    createIndex: async () => "index",
    findOne: async (filter) => (filter.smmApiKeyHash === user.smmApiKeyHash || filter._id === user._id ? { ...user } : null),
    updateOne: async (filter, update) => {
      if (filter._id !== user._id) return { matchedCount: 0 };
      user.balance += update.$inc?.balance || 0;
      return { matchedCount: 1 };
    },
    findOneAndUpdate: async (filter, update) => {
      if (filter._id !== user._id || user.balance < filter.balance.$gte) return null;
      user.balance += update.$inc.balance;
      return { ...user };
    },
  };
  let providerOrder = { order: 777 };
  const bot = new BotConstructor("test-token");
  bot.config = { _id: 321, ownerId: 1, smmApiUrl: "https://provider.example/api/v2", smmApiKey: "PROVIDER" };
  bot.api = async () => ({ message_id: 1 });
  const controls = registerSmmPanel(bot, {
    SmmUsers: users,
    SmmOrders: {
      createIndex: async () => "index",
      insertOne: async () => { throw new Error("db down"); },
    },
    SmmTopups: { createIndex: async () => "index" },
    fetch: async (_url, options) => {
      const action = new URLSearchParams(options.body).get("action");
      const payload = action === "services"
        ? [{ service: 1, name: "Likes", category: "IG", rate: 1, min: 10, max: 1000 }]
        : providerOrder;
      return { ok: true, json: async () => payload };
    },
  });
  const originalError = console.error;
  console.error = () => {};
  try {
    const before = user.balance;
    const ok = await controls.handleApiRequest({ key, action: "add", service: 1, link: "https://x.com/p", quantity: 100 });
    assert.equal(ok.order, 777);
    assert.ok(user.balance < before, "charge must stay when the provider accepted the order");

    providerOrder = {};
    const afterFirst = user.balance;
    const failed = await controls.handleApiRequest({ key, action: "add", service: 1, link: "https://x.com/p", quantity: 100 });
    assert.match(failed.error, /buyurtma raqamini qaytarmadi/);
    assert.equal(user.balance, afterFirst, "charge must be refunded when no order was created");
  } finally {
    console.error = originalError;
  }
});

test("unknown callback buttons are answered instead of spinning forever", async () => {
  const bot = new BotConstructor("test-token", { disableLoading: true });
  const calls = [];
  bot._apiRequest = async (method, payload) => { calls.push({ method, payload }); return true; };
  bot.onCallbackData(/^known$/, async (ctx) => ctx.answer());
  await bot.processUpdate({
    callback_query: { id: "q1", data: "stale:button", from: { id: 1 }, message: { chat: { id: 1, type: "private" }, message_id: 1 } },
  });
  const answer = calls.find((call) => call.method === "answerCallbackQuery");
  assert.equal(answer.payload.callback_query_id, "q1");
  assert.match(answer.payload.text, /eskirgan/);
});

test("child admin panel opens sections and returns to the main menu", async () => {
  const bot = new BotConstructor("test-token", { disableLoading: true });
  const doc = { _id: 11, ownerId: 55, username: "demo_bot", requiredChannels: [{ chatId: -1, title: "Kanal", link: "https://t.me/kanal" }] };
  bot.config = doc;
  const edits = [];
  bot.editMessageText = async (_chat, _id, text, options) => edits.push({ text, options });
  bot.sendMessage = async () => ({ message_id: 1 });
  bot.answerCallbackQuery = async () => true;
  registerAdminPanel(bot, {
    doc,
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: { countDocuments: async (filter) => (filter.createdAt ? 1 : 5) },
  });
  const press = (data) => bot.processUpdate({
    callback_query: { id: data, data, from: { id: 55 }, message: { chat: { id: 55, type: "private" }, message_id: 3 } },
  });

  await press("admin:channels");
  const channels = edits.at(-1);
  assert.match(channels.text, /Majburiy obuna/);
  assert.equal(channels.options.reply_markup.inline_keyboard[0][0].url, "https://t.me/kanal");
  assert.equal(channels.options.reply_markup.inline_keyboard.at(-1)[0].callback_data, "admin:home");

  await press("admin:stats");
  assert.match(edits.at(-1).text, /Oxirgi 7 kun: 1/);

  await press("admin:home");
  assert.match(edits.at(-1).text, /Foydalanuvchilar: 5 \(bugun \+1\)/);
  const main = edits.at(-1).options.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(main.includes("admin:channels") && main.includes("admin:broadcast") && main.includes("admin:welcome"));
});

test("nickname styles use the real Unicode letters for reserved code points", () => {
  const { createNicknameVariants } = require("../bots/nickname-font");
  const byName = Object.fromEntries(
    createNicknameVariants("HhBCRZ").map(({ name, value }) => [name, value]),
  );
  assert.equal(byName.Italic, "𝐻ℎ𝐵𝐶𝑅𝑍");
  assert.equal(byName["Double-struck"], "ℍ𝕙𝔹ℂℝℤ");
  assert.equal(byName.Script, "ℋ𝒽ℬ𝒞ℛ𝒵");
  assert.equal(byName.Fraktur, "ℌ𝔥𝔅ℭℜℨ");
});

function footerHarness(settingsInit = {}) {
  const bot = new BotConstructor("test-token");
  const doc = { _id: 456, ownerId: 123, username: "footer_bot" };
  let settings = { botId: 456, ...settingsInit };
  const api = [];
  const Settings = {
    findOne: async () => settings,
    updateOne: async (_filter, update) => {
      settings = { ...settings, ...update.$set };
      for (const key of Object.keys(update.$unset || {})) delete settings[key];
    },
  };
  bot.api = async (method, payload) => {
    api.push({ method, payload });
    return { message_id: api.length };
  };
  registerChannelFooter(bot, { doc, Settings });
  return { bot, doc, api, get settings() { return settings; } };
}

test("channel footer does not save menu buttons or commands as footer text", async () => {
  const h = footerHarness({ awaiting: true });
  const send = (text) => h.bot.processUpdate({
    message: { chat: { id: 123, type: "private" }, from: { id: 123 }, text },
  });
  await send("👁 Ko'rish");
  assert.equal(h.settings.footer, undefined);
  assert.equal(h.settings.awaiting, false);
  h.settings.awaiting = true;
  await send("/help");
  assert.equal(h.settings.footer, undefined);
  assert.equal(h.settings.awaiting, false);
});

test("channel footer keeps the post's own link preview", async () => {
  const h = footerHarness({ channelId: -1001, footer: { text: "Footer", entities: [] } });
  await h.bot.processUpdate({
    channel_post: {
      message_id: 5,
      chat: { id: -1001, type: "channel", title: "C" },
      text: "See https://example.com",
      entities: [{ type: "url", offset: 4, length: 19 }],
    },
  });
  const linkEdit = h.api.find((call) => call.method === "editMessageText");
  assert.equal(linkEdit.payload.link_preview_options, undefined);

  await h.bot.processUpdate({
    channel_post: { message_id: 6, chat: { id: -1001, type: "channel", title: "C" }, text: "Plain" },
  });
  const plainEdit = h.api.filter((call) => call.method === "editMessageText").at(-1);
  assert.deepEqual(plainEdit.payload.link_preview_options, { is_disabled: true });
});

test("watermark menu buttons cancel template naming instead of becoming a name", async () => {
  const bot = new BotConstructor("test-token");
  const profiles = new Map([["456:22", { botId: 456, userId: 22, awaiting: "template-name", pendingTemplateId: "abc" }]]);
  const replies = [];
  const WatermarkProfiles = {
    findOne: async ({ botId, userId }) => profiles.get(`${botId}:${userId}`) || null,
    updateOne: async ({ botId, userId }, update) => {
      const profile = profiles.get(`${botId}:${userId}`) || {};
      Object.assign(profile, update.$setOnInsert, update.$set);
      for (const field of Object.keys(update.$unset || {})) delete profile[field];
      profiles.set(`${botId}:${userId}`, profile);
    },
  };
  bot.api = async () => true;
  bot.sendMessage = async (_chatId, text, options) => replies.push({ text, options });
  registerWatermarkBot(bot, { doc: { _id: 456 }, WatermarkProfiles });
  await bot.processUpdate({
    message: { chat: { id: 22, type: "private" }, from: { id: 22 }, text: "📚 Shablonlar" },
  });
  const profile = profiles.get("456:22");
  assert.equal(profile.awaiting, null);
  assert.equal(profile.pendingTemplateName, undefined);
  assert.equal(replies.at(-1).text, "Shablonlar ro'yxati:");
});

test("buttons get a color matching their function", async () => {
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot._apiRequest = async (method, payload) => { sent.push(payload); return { message_id: 1 }; };
  await bot.api("sendMessage", {
    chat_id: 1,
    text: "Tanlang",
    reply_markup: {
      inline_keyboard: [
        [{ text: "✅ Qabul qilish", callback_data: "a" }, { text: "❌ Rad etish", callback_data: "b" }],
        [{ text: "📢 Kanallar", callback_data: "c" }, { text: "1/3", callback_data: "d" }],
        [{ text: "⬅️ Orqaga", callback_data: "e" }, { text: "Bekor qilish", callback_data: "f" }],
        [{ text: "🔄 Yangilash", callback_data: "g", style: "success" }],
      ],
    },
  });
  const styles = sent[0].reply_markup.inline_keyboard.flat().map((button) => button.style ?? null);
  assert.deepEqual(styles, ["success", "danger", "primary", null, null, "danger", "success"]);
});

test("'message is not modified' never downgrades premium emoji to plain", async () => {
  const bot = new BotConstructor("test-token");
  const sent = [];
  bot._apiRequest = async (method, payload) => {
    sent.push(payload);
    const error = new Error("Bad Request: message is not modified: specified new message content and reply markup are exactly the same");
    error.error_code = 400;
    throw error;
  };
  await assert.rejects(
    bot.api("editMessageText", { chat_id: 1, message_id: 2, text: "📊 Statistika" }),
    /not modified/,
  );
  assert.equal(sent.length, 1, "no plain retry");
  assert.equal(bot.premiumBlockedUntil, 0, "premium stays enabled");
  bot._apiRequest = async (method, payload) => { sent.push(payload); return true; };
  await bot.api("sendMessage", { chat_id: 1, text: "✅ Tayyor" });
  assert.equal(sent.at(-1).entities[0].type, "custom_emoji");
});

test("/cancel confirms input already cleared by the constructor's cancelPending", async () => {
  const bot = new BotConstructor("test-token");
  const replies = [];
  bot.sendMessage = async (_chatId, text) => replies.push(text);
  const pending = new Set([90]);
  const cancelPending = async (ctx) => pending.delete(ctx.from.id);
  bot.templateControls = { cancelPending };
  registerAdminPanel(bot, {
    doc: { _id: 790, ownerId: 55, username: "ai_bot", type: "ai-chat" },
    Bots: { updateOne: async () => ({ matchedCount: 1 }) },
    Subs: { countDocuments: async () => 0 },
    onCancel: cancelPending,
  });
  const send = () => bot.processUpdate({
    message: { chat: { id: 90, type: "private" }, from: { id: 90 }, text: "/cancel" },
  });

  await send();
  await send();
  assert.deepEqual(replies, ["Amal bekor qilindi.", "Bekor qilinadigan amal yo'q."]);
});

test("AI Chat and User Bot record new users for statistics", async () => {
  const { registerSubscriptionGate } = require("../bots/admin-panel");
  for (const [type, expectedNotices] of [["ai-chat", 0], ["user-scheduler", 1]]) {
    const bot = new BotConstructor("test-token");
    const doc = { _id: 457, ownerId: 1, username: "stat_bot", type };
    bot.config = doc;
    const saved = new Map();
    const notices = [];
    let handled = 0;
    bot.sendMessage = async (chatId, text) => notices.push({ chatId, text });
    registerSubscriptionGate(bot, {
      doc,
      Subs: {
        updateOne: async ({ botId, userId }, update) => {
          const isNew = !saved.has(userId);
          if (isNew) saved.set(userId, { botId, ...update.$setOnInsert });
          return { upsertedCount: isNew ? 1 : 0 };
        },
      },
    });
    bot.onText(/^salom$/, async () => handled++);
    const send = (id, chatType = "private") => bot.processUpdate({
      message: { chat: { id, type: chatType }, from: { id }, text: "salom" },
    });
    await send(7);
    await send(7);
    await send(8, "group");
    assert.deepEqual([...saved.keys()], [7], type);
    assert.equal(saved.get(7).botId, 457);
    assert.ok(saved.get(7).createdAt instanceof Date);
    assert.equal(notices.length, expectedNotices, type);
    assert.equal(handled, 3);
  }
});

test("missed users are restored to statistics with their first-use date", async () => {
  const { backfillSubscribers } = require("../bots/admin-panel");
  const firstAt = new Date("2026-12-23T10:00:00Z");
  let operations = [];
  const Subs = { bulkWrite: async (list) => { operations = list; return { upsertedCount: list.length }; } };
  const source = (list) => ({ find: () => ({ toArray: async () => list }) });

  assert.equal(await backfillSubscribers({
    doc: { _id: 5, type: "ai-chat" }, Subs, AiUsers: source([{ _id: 70, firstAt }]),
  }), 1);
  assert.deepEqual(operations[0].updateOne, {
    filter: { botId: 5, userId: 70 },
    update: { $setOnInsert: { createdAt: firstAt } },
    upsert: true,
  });
  assert.equal(await backfillSubscribers({
    doc: { _id: 6, type: "user-scheduler" }, Subs, UserSchedulerUsers: source([{ userId: 71, createdAt: firstAt }]),
  }), 1);
  assert.equal(operations[0].updateOne.filter.userId, 71);
  assert.equal(await backfillSubscribers({ doc: { _id: 7, type: "qr" }, Subs }), 0);
});

test("required subscription is enforced in AI Chat and User Bot without blocking groups or payments", async () => {
  const { registerSubscriptionGate } = require("../bots/admin-panel");
  for (const type of ["ai-chat", "user-scheduler"]) {
    const bot = new BotConstructor("test-token", { disableLoading: true });
    const doc = {
      _id: 458, ownerId: 1, username: "gate_bot", type,
      requiredChannels: [{ chatId: -1001, title: "Kanal", link: "https://t.me/test_channel" }],
    };
    bot.config = doc;
    let status = "left";
    let handled = 0;
    let payments = 0;
    const saved = new Set();
    const replies = [];
    bot.api = async (method) => (method === "getChatMember" ? { status } : { message_id: 1 });
    bot.sendMessage = async (chatId, text, options) => replies.push({ chatId, text, options });
    registerSubscriptionGate(bot, {
      doc,
      Subs: {
        updateOne: async ({ userId }) => {
          const upsertedCount = saved.has(userId) ? 0 : 1;
          saved.add(userId);
          return { upsertedCount };
        },
      },
    });
    bot.onText(/^salom$/, async () => handled++);
    bot.onUpdate("pre_checkout_query", async () => payments++);
    bot.onUpdate("successful_payment", async () => payments++);
    const send = (id, chat = { id, type: "private" }, extra = { text: "salom" }) =>
      bot.processUpdate({ message: { chat, from: { id }, ...extra } });

    await send(7);
    assert.equal(handled, 0, type);
    assert.ok(saved.has(7));
    const gate = replies.filter((reply) => reply.chatId === 7);
    assert.equal(gate.length, 1);
    assert.equal(gate[0].options.reply_markup.inline_keyboard[0][0].url, "https://t.me/test_channel");

    await send(7, { id: -5, type: "supergroup" });
    assert.equal(handled, 1);
    await send(1);
    assert.equal(handled, 2);

    await bot.processUpdate({ pre_checkout_query: { id: "q", from: { id: 7 } } });
    await send(7, undefined, { successful_payment: {} });
    assert.equal(payments, 2);

    status = "member";
    await send(7);
    assert.equal(handled, 3);
  }
});

function broadcastHarness({ failures = {} } = {}) {
  const bot = new BotConstructor("test-token", { disableLoading: true });
  const doc = {
    _id: 460, ownerId: 55, username: "ai_bot", type: "ai-chat",
    requiredChannels: [{ chatId: -1001, title: "Kanal", link: "https://t.me/test_channel" }],
  };
  bot.config = doc;
  const calls = [];
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "getChatMember") return { status: "left" };
    if (method === "copyMessage" && failures[payload.chat_id]?.length) throw failures[payload.chat_id].shift();
    if (method === "sendMessage" && /^Yuborildi:/.test(payload.text)) finish(payload.text);
    return { message_id: calls.length };
  };
  const deleted = [];
  registerAdminPanel(bot, {
    doc,
    Bots: {},
    Subs: { find: () => [{ userId: 101 }, { userId: 102 }], deleteOne: async (filter) => deleted.push(filter) },
  });
  const base = { chat: { id: 55, type: "private" }, from: { id: 55 } };
  return {
    calls,
    deleted,
    finished,
    press: (data) => bot.processUpdate({ callback_query: { id: "c", data, from: base.from, message: { ...base, message_id: 1 } } }),
    say: (text, message_id = 7) => bot.processUpdate({ message: { ...base, message_id, text } }),
    lastText: () => calls.filter((c) => c.method === "sendMessage").at(-1).payload.text,
  };
}

test("broadcast can be sent without a link button and reaches users who left the channel", async () => {
  const h = broadcastHarness();
  await h.press("admin:broadcast");
  await h.press("admin:broadcast:skip_media");
  await h.say("Yangilik!");
  const controls = h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.reply_markup.inline_keyboard.flat();
  assert.ok(controls.some((button) => button.callback_data === "admin:broadcast:send"));
  await h.press("admin:broadcast:send");
  assert.match(await h.finished, /^Yuborildi: 2\nXatolar: 0$/);
  assert.deepEqual(h.calls.filter((c) => c.method === "copyMessage").map((c) => c.payload.chat_id), [101, 102]);
  assert.deepEqual(h.deleted, []);
});

test("broadcast send works right after adding a link button", async () => {
  const h = broadcastHarness();
  await h.press("admin:broadcast");
  await h.press("admin:broadcast:skip_media");
  await h.say("Yangilik!");
  await h.press("admin:broadcast:style:success");
  await h.say("Ochish | https://example.com");
  await h.press("admin:broadcast:preview");
  await h.say("Yana | https://example.org");
  await h.press("admin:broadcast:send");
  await h.finished;
  const sent = h.calls.filter((c) => c.method === "copyMessage" && c.payload.chat_id === 101);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].payload.reply_markup.inline_keyboard, [
    [{ text: "Ochish", url: "https://example.com", style: "success" }],
    [{ text: "Yana", url: "https://example.org", style: "success" }],
  ]);
});

test("broadcast retries rate limits and reports blocked users; stale buttons answer", async () => {
  const fail = (error_code, message, parameters) => Object.assign(new Error(message), { error_code, parameters });
  const h = broadcastHarness({
    failures: { 101: [fail(429, "Too Many Requests", { retry_after: 0 })], 102: [fail(403, "bot was blocked by the user")] },
  });
  await h.press("admin:broadcast:send");
  assert.match(h.lastText(), /eskirgan/);
  await h.press("admin:broadcast");
  await h.press("admin:broadcast:skip_media");
  await h.say("Yangilik!");
  await h.press("admin:broadcast:send");
  assert.equal(await h.finished, "Yuborildi: 1\nXatolar: 0\nBotni bloklaganlar: 1");
});
