const test = require("node:test");
const assert = require("node:assert/strict");
const sharp = require("sharp");

const { BotConstructor } = require("../bot-constructor");
const registerAiChat = require("../bots/ai-chat");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");

function matches(doc, filter) {
  return Object.entries(filter).every(([key, cond]) => {
    if (key === "$or") return cond.some((branch) => matches(doc, branch));
    if (key === "$and") return cond.every((branch) => matches(doc, branch));
    const value = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      return Object.entries(cond).every(([operator, expected]) => {
        if (operator === "$exists") return expected ? value !== undefined : value === undefined;
        if (operator === "$ne") return value !== expected;
        if (operator === "$lt") return value < expected;
        return true;
      });
    }
    return value === cond;
  });
}

function evaluateExpression(expression, doc) {
  if (typeof expression === "string" && expression.startsWith("$")) return doc[expression.slice(1)];
  if (!expression || typeof expression !== "object") return expression;
  if ("$cond" in expression) {
    const [condition, whenTrue, whenFalse] = expression.$cond;
    return evaluateExpression(condition, doc) ? evaluateExpression(whenTrue, doc) : evaluateExpression(whenFalse, doc);
  }
  if ("$eq" in expression) {
    const [left, right] = expression.$eq;
    return evaluateExpression(left, doc) === evaluateExpression(right, doc);
  }
  if ("$add" in expression) return expression.$add.reduce((sum, item) => sum + evaluateExpression(item, doc), 0);
  if ("$ifNull" in expression) {
    const [value, fallback] = expression.$ifNull;
    return evaluateExpression(value, doc) ?? evaluateExpression(fallback, doc);
  }
  return expression;
}

function fakeCollection() {
  const docs = new Map();
  const list = (filter) => [...docs.values()].filter((d) => matches(d, filter));
  return {
    docs,
    async findOne(filter) {
      const found = list(filter)[0];
      return found ? structuredClone(found) : null;
    },
    async countDocuments(filter = {}) {
      return list(filter).length;
    },
    async insertOne(doc) {
      docs.set(doc._id, structuredClone(doc));
    },
    async deleteOne(filter) {
      const found = list(filter)[0];
      if (found) docs.delete(found._id);
    },
    find(filter = {}) {
      let result = list(filter);
      const cursor = {
        sort(spec) {
          const [[key, dir]] = Object.entries(spec);
          result.sort((a, b) => (a[key] > b[key] ? dir : a[key] < b[key] ? -dir : 0));
          return cursor;
        },
        limit(n) { result = result.slice(0, n); return cursor; },
        async toArray() { return result.map((d) => structuredClone(d)); },
      };
      return cursor;
    },
    async updateOne(filter, update, options = {}) {
      let doc = list(filter)[0];
      let inserted = false;
      if (!doc) {
        if (!options.upsert) return { matchedCount: 0 };
        inserted = true;
        doc = { _id: filter._id, ...(update.$setOnInsert || {}) };
        docs.set(doc._id, doc);
      }
      if (Array.isArray(update)) {
        for (const stage of update) {
          for (const [key, value] of Object.entries(stage.$set || {})) {
            doc[key] = evaluateExpression(value, doc);
          }
        }
        return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
      }
      Object.assign(doc, update.$set || {});
      for (const [key, n] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + n;
      return { matchedCount: inserted ? 0 : 1, upsertedCount: inserted ? 1 : 0 };
    },
  };
}

const OWNER = 10;
const USER = 20;
const GOOD_KEY = "AIzaGoodKey1234567890123456789012345";
const SECOND_KEY = "AIzaSecondKey12345678901234567890123";
const BAD_KEY = "AIzaBadKey123456789012345678901234567";
const encryptTestSecret = (value) => `enc:${Buffer.from(value).toString("base64")}`;
const decryptTestSecret = (value) => Buffer.from(value.replace(/^enc:/, ""), "base64").toString();

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function setup({ gemini, cloudflare, web, publicApiBaseUrl = "", background = false, streaming = false, stickers = null } = {}) {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const calls = [];
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "getStickerSet" && stickers) return { stickers };
    if (method === "getFile") return { file_path: "media/test.bin", file_size: 32 };
    return { message_id: calls.length };
  };
  bot.downloadFile = async (filePath) => Buffer.from(`media:${filePath}`);
  bot.sendPhoto = async (chatId, photo, filename, options = {}) => {
    calls.push({ method: "sendPhoto", payload: { chat_id: chatId, photo, filename, ...options } });
    return { message_id: calls.length };
  };
  const requests = [];
  const fetchImpl = async (url, init) => {
    const key = init.headers["x-goog-api-key"];
    requests.push({ url, key, body: init.body instanceof FormData ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : null });
    if (/news\.google\.com|wikimedia\.org|wikipedia\.org|wikidata\.org|openverse\.org|staticflickr\.com/.test(url)) {
      return web ? web(url) : jsonResponse(404, {});
    }
    if (url.includes("cbu.uz/")) {
      return jsonResponse(200, [{ Ccy: "USD", Rate: "12540.00", Date: "21.12.2026" }]);
    }
    if (url.includes("api.cloudflare.com/client/v4/accounts/")) {
      return (cloudflare || (() => jsonResponse(200, { result: { image: "iVBORw0KGgo=" } })))(url, init);
    }
    if (url.includes("/models?")) {
      return key === BAD_KEY
        ? jsonResponse(400, { error: { message: "API key not valid", details: [{ reason: "API_KEY_INVALID" }] } })
        : jsonResponse(200, { models: [] });
    }
    return (gemini || (() => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: "**Salom!** Qanday yordam bera olaman?" }] } }],
      usageMetadata: { totalTokenCount: 12 },
    })))(key, url);
  };
  const db = { AiKeys: fakeCollection(), AiUsers: fakeCollection(), AiSettings: fakeCollection() };
  const controls = registerAiChat(bot, {
    doc: { _id: 1, ownerId: OWNER, username: "ai_bot" },
    ...db,
    encryptSecret: encryptTestSecret,
    decryptSecret: decryptTestSecret,
    fetchImpl,
    publicApiBaseUrl,
    background,
    streaming,
  });
  const say = (from, text) => bot.processUpdate({
    message: { message_id: Date.now() % 100000, chat: { id: from, type: "private" }, from: { id: from, first_name: `U${from}` }, text },
  });
  const press = (from, data) => bot.processUpdate({
    callback_query: { id: "cb", from: { id: from }, message: { chat: { id: from, type: "private" }, message_id: 5 }, data },
  });
  const sendMedia = (from, media) => bot.processUpdate({
    message: { message_id: Date.now() % 100000, chat: { id: from, type: "private" }, from: { id: from, first_name: `U${from}` }, ...media },
  });
  return { bot, calls, requests, db, controls, say, press, sendMedia };
}

async function addKeys(h, text) {
  await h.press(OWNER, "aik:add");
  await h.say(OWNER, text);
}

async function createUserApiKey(h) {
  await h.say(USER, "/api");
  await h.press(USER, "userapi:rotate");
  const message = h.calls
    .filter((call) => call.method === "sendMessage" && call.payload.chat_id === USER)
    .at(-1)?.payload.text || "";
  const apiKey = message.match(/API kalit: (kbai_[a-f0-9]{64})/)?.[1];
  assert.ok(apiKey, "user receives the newly created API key once");
  return apiKey;
}

test("API settings hide the Render host and provide copy buttons for endpoint and key", async () => {
  const h = setup({ publicApiBaseUrl: "https://konstruktor-bot.onrender.com" });
  await h.say(USER, "/api");
  const settings = h.calls
    .filter((call) => call.method === "sendMessage" && call.payload.chat_id === USER)
    .at(-1).payload;
  assert.doesNotMatch(settings.text, /onrender\.com/i);
  const endpointButton = settings.reply_markup.inline_keyboard.flat()
    .find((button) => button.copy_text?.text.includes("onrender.com"));
  assert.equal(
    endpointButton.copy_text.text,
    "https://konstruktor-bot.onrender.com/api/ai/1/v1beta/models/gemini-3.5-flash-lite:generateContent",
  );

  await h.press(USER, "userapi:rotate");
  const issued = h.calls
    .filter((call) => call.method === "sendMessage" && call.payload.chat_id === USER)
    .at(-1).payload;
  assert.doesNotMatch(issued.text, /onrender\.com/i);
  assert.ok(issued.reply_markup.inline_keyboard.flat().some((button) => button.copy_text?.text.startsWith("kbai_")));
  assert.ok(issued.reply_markup.inline_keyboard.flat().some((button) => button.copy_text?.text.includes("onrender.com")));

  await h.say(USER, "/api");
  const reopened = h.calls
    .filter((call) => call.method === "sendMessage" && call.payload.chat_id === USER)
    .at(-1).payload;
  const key = issued.text.match(/API kalit: (kbai_[a-f0-9]{64})/)?.[1];
  assert.match(reopened.text, new RegExp(`API kalit: <code>${key}</code>`));
  assert.ok(reopened.reply_markup.inline_keyboard.flat().some((button) => button.copy_text?.text === key));
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiKeyEncrypted, encryptTestSecret(key));
});

test("ai-chat bot type is registered with a price", () => {
  assert.equal(BOT_TYPES["ai-chat"].module, "ai-chat");
  assert.equal(getBillingSettings({}).prices["ai-chat"].enabled, true);
});

test("owner adds unlimited Gemini keys from the admin panel; invalid ones are rejected", async () => {
  const h = setup();
  await addKeys(h, `${GOOD_KEY}\n${SECOND_KEY}\n${BAD_KEY}\n${GOOD_KEY}`);
  const keys = [...h.db.AiKeys.docs.values()];
  assert.equal(keys.length, 2);
  assert.ok(keys.every((key) => key.keyEncrypted.startsWith("enc:")), "keys are stored encrypted");
  assert.ok(keys.every((key) => !JSON.stringify(key).includes(`"${GOOD_KEY}"`)));
  assert.ok(h.calls.some((c) => c.method === "deleteMessage"), "message with the key is deleted");
  const report = h.calls.filter((c) => c.method === "sendMessage").pop().payload.text;
  assert.match(report, /Qo'shildi: <b>2<\/b>/);
  assert.match(report, /Yaroqsiz/);
});

test("non-owners cannot open the AI admin section", async () => {
  const h = setup();
  await h.press(USER, "aik:add");
  await h.say(USER, GOOD_KEY);
  assert.equal(h.db.AiKeys.docs.size, 0);
  assert.ok(h.calls.some((c) => c.method === "answerCallbackQuery" && c.payload.show_alert));
});

test("users chat with Gemini and history is kept between messages", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Salom");
  const answer = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).pop();
  assert.match(answer.payload.text, /<b>Salom!<\/b>/);
  assert.equal(answer.payload.parse_mode, "HTML");
  await h.say(USER, "Ikkinchi savol");
  const last = h.requests.filter((r) => r.url.includes("generateContent")).pop();
  assert.deepEqual(last.body.contents.map((c) => c.role), ["user", "model", "user"]);
  assert.equal(last.body.systemInstruction.parts[0].text.length > 0, true);
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.equal(user.total, 2);
  await h.say(USER, "/new");
  assert.deepEqual((await h.db.AiUsers.findOne({ _id: USER })).history, []);
});

test("AI Chat records new users on start, notifies the owner once, and includes them in stats", async () => {
  const h = setup();
  await h.say(USER, "/start");
  await h.say(USER, "/start");

  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.ok(user.firstAt instanceof Date);
  assert.equal(user.firstName, `U${USER}`);
  const notifications = h.calls.filter((call) =>
    call.method === "sendMessage" &&
    call.payload.chat_id === OWNER &&
    /AI Chat'ga yangi foydalanuvchi/.test(call.payload.text),
  );
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].payload.text, new RegExp(`Telegram ID: <code>${USER}</code>`));

  await h.press(OWNER, "aik:stats");
  const stats = h.calls.filter((call) => call.method === "editMessageText").at(-1)?.payload.text;
  assert.match(stats, /AI'dan foydalanganlar: <b>1<\/b>/);
});

test("current exchange-rate questions include live CBU context", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Bugun dollar kursi qancha?");
  const request = h.requests.filter((r) => r.url.includes("generateContent")).at(-1);
  const prompt = request.body.contents.at(-1).parts[0].text;
  assert.match(prompt, /Jonli internet ma'lumotlari/);
  assert.match(prompt, /1 USD = 12540\.00 UZS/);
  assert.ok(h.requests.some((r) => r.url.includes("cbu.uz")));
});

test("rate-limited keys rotate to the next key and invalid keys are disabled", async () => {
  const h = setup({
    gemini: (key) => key === GOOD_KEY
      ? jsonResponse(429, { error: { message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } })
      : jsonResponse(200, { candidates: [{ content: { parts: [{ text: "OK" }] } }] }),
  });
  await addKeys(h, `${GOOD_KEY}\n${SECOND_KEY}`);
  await h.say(USER, "Savol");
  const answer = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).pop();
  assert.equal(answer.payload.text, "OK");
  const keys = [...h.db.AiKeys.docs.values()];
  const limited = keys.find((k) => k.mask.startsWith("AIzaGo"));
  assert.ok(new Date(limited.cooldownUntil) > new Date(), "429 key is cooling down");

  const h2 = setup({
    gemini: () => jsonResponse(400, { error: { message: "API key expired", details: [{ reason: "API_KEY_INVALID" }] } }),
  });
  await addKeys(h2, GOOD_KEY);
  await h2.say(USER, "Savol");
  assert.equal([...h2.db.AiKeys.docs.values()][0].active, false);
  assert.ok(h2.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === OWNER && /token o'chirildi/.test(c.payload.text)));
});

test("API keys stay in priority order and move to the next key only after fallback", async () => {
  const h = setup({
    gemini: (key) => key === GOOD_KEY
      ? jsonResponse(429, { error: { message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } })
      : jsonResponse(200, { candidates: [{ content: { parts: [{ text: "Ikkinchi token javobi" }] } }] }),
  });
  await addKeys(h, `${GOOD_KEY}\n${SECOND_KEY}`);
  await h.say(USER, "Birinchi so'rov");

  const generationKeys = h.requests
    .filter((r) => r.url.includes("generateContent"))
    .map((r) => r.key);
  assert.equal(generationKeys.includes(GOOD_KEY), true);
  assert.equal(generationKeys.includes(SECOND_KEY), true);
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Ikkinchi token javobi/.test(c.payload.text)));

  h.requests.length = 0;
  await h.say(USER, "Ikkinchi so'rov");
  const secondGenerationKeys = h.requests
    .filter((r) => r.url.includes("generateContent"))
    .map((r) => r.key);
  assert.deepEqual(secondGenerationKeys, [SECOND_KEY]);
});

test("without keys users get a friendly message and the owner is alerted", async () => {
  const h = setup();
  await h.say(USER, "Salom");
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === USER && /sozlanmagan/.test(c.payload.text)));
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === OWNER && /token qo'shilmagan/.test(c.payload.text)));
});

test("daily limit stops extra requests", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.db.AiSettings.updateOne({ _id: "main" }, { $set: { dailyLimit: 1 } }, { upsert: true });
  await h.say(USER, "Bir");
  await h.say(USER, "Ikki");
  assert.equal(h.requests.filter((r) => r.url.includes("generateContent")).length, 1);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").pop().payload.text, /limit tugadi/);
});

test("markdown answers become safe Telegram HTML and long answers are split", () => {
  const { markdownToHtml, splitMessage, trimHistory } = registerAiChat;
  assert.equal(markdownToHtml("**a** <b> `x<y` *i*"), "<b>a</b> &lt;b&gt; <code>x&lt;y</code> <i>i</i>");
  assert.equal(markdownToHtml("```js\nif (a < b) {}\n```"), "<pre>if (a &lt; b) {}</pre>");
  const parts = splitMessage("a".repeat(5000) + "\n\n" + "b".repeat(100));
  assert.ok(parts.every((part) => part.length <= 3900));
  assert.equal(parts.join("").replace(/\s/g, "").length, 5100);
  const history = trimHistory([{ role: "model", text: "x" }, { role: "user", text: "y" }]);
  assert.equal(history[0].role, "user");
});

test("AI chat strictly uses Gemini 3.5 Flash Lite", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.db.AiSettings.updateOne({ _id: "main" }, { $set: { model: "gemini-2.5-pro" } }, { upsert: true });
  await h.say(USER, "Salom");
  const generationRequests = h.requests.filter((r) => r.url.includes("generateContent"));
  assert.equal(generationRequests.length, 1);
  assert.ok(generationRequests[0].url.includes("gemini-3.5-flash-lite:generateContent"));
});

test("AI chat does not fall back when Gemini 3.5 Flash Lite is unavailable", async () => {
  const h = setup({
    gemini: (key, url) => url.includes("gemini-3.5-flash-lite:generateContent")
      ? jsonResponse(404, { error: { message: "Model is not available" } })
      : jsonResponse(200, { candidates: [{ content: { parts: [{ text: "Noto'g'ri fallback" }] } }] }),
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Salom");
  const generationRequests = h.requests.filter((r) => r.url.includes("generateContent"));
  assert.equal(generationRequests.length, 1);
  assert.ok(generationRequests[0].url.includes("gemini-3.5-flash-lite:generateContent"));
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && c.payload.chat_id === USER && /xatolik/.test(c.payload.text)));
});

test("AI chat accepts photos, voice messages, and videos", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);

  await h.sendMedia(USER, { photo: [{ file_id: "photo-small" }, { file_id: "photo-large" }], caption: "Bu rasmda nima bor?" });
  await h.sendMedia(USER, { voice: { file_id: "voice", mime_type: "audio/ogg" } });
  await h.sendMedia(USER, { video: { file_id: "video", mime_type: "video/mp4" }, caption: "Videoni tahlil qil" });

  const mediaRequests = h.requests.filter((r) => r.url.includes("generateContent"));
  assert.equal(mediaRequests.length, 3);
  assert.equal(mediaRequests[0].body.contents.at(-1).parts[0].inline_data.mime_type, "image/jpeg");
  assert.equal(mediaRequests[1].body.contents.at(-1).parts[0].inline_data.mime_type, "audio/ogg");
  assert.equal(mediaRequests[2].body.contents.at(-1).parts[0].inline_data.mime_type, "video/mp4");
});

test("new admin prompt replaces the old prompt and adds emoji/help policy", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);

  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { systemPrompt: "Eski ko'rsatkich: faqat rasmga javob ber." } },
    { upsert: true },
  );

  await h.press(OWNER, "aik:prompt");
  await h.say(OWNER, "Yangi ko'rsatkich: foydalanuvchiga barcha mavzularda professional yordam ber.");
  await h.say(USER, "Qanday yordam olsam bo'ladi?");

  const request = h.requests.filter((r) => r.url.includes("generateContent")).at(-1);
  const instruction = request.body.systemInstruction.parts[0].text;
  assert.match(instruction, /Yangi ko'rsatkich/);
  assert.doesNotMatch(instruction, /Eski ko'rsatkich/);
  assert.match(instruction, /emojilar ishlat/);
  assert.match(instruction, /Doimiy qoidalar/);
  assert.match(instruction, /LaTeX/);
  assert.match(instruction, /Oddiy, inson o'qiydigan matn/);
});

test("slash commands and ordinary text do not become pending admin prompt", async () => {
  const h = setup();
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { systemPrompt: "Mavjud ko'rsatkich." } },
    { upsert: true },
  );

  await h.press(OWNER, "aik:prompt");
  await h.say(OWNER, "/new");
  await h.say(OWNER, "Oddiy matn");

  const prompt = await h.db.AiSettings.findOne({ _id: "main" });
  assert.equal(prompt.systemPrompt, "Mavjud ko'rsatkich.");
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Yangi suhbat boshlandi/.test(c.payload.text)));
});

test("cancel clears pending admin prompt input", async () => {
  const h = setup();
  await h.press(OWNER, "aik:prompt");
  await h.say(OWNER, "/cancel");
  await h.say(OWNER, "Bu matn prompt bo'lmasligi kerak.");

  const prompt = await h.db.AiSettings.findOne({ _id: "main" });
  assert.equal(prompt, null);
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Kutilayotgan matn bekor qilindi/.test(c.payload.text)));
});

test("text sent after xotira command is not stored automatically", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "/xotira");
  await h.say(USER, "Mening ismim Ali");

  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.equal(user?.memory, undefined);
  assert.ok(h.requests.some((r) => r.url.includes("generateContent")));
});

test("AI memory assistant does not ask permission and applies marked save", async () => {
  const h = setup({
    gemini: () => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: "Xotiraga saqladim. [[MEMORY_SAVE:Husayn]]" }] } }],
    }),
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "/xotira");
  await h.say(USER, "Ismim Husayn");

  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.deepEqual(user.memory, ["Husayn"]);
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && !/saqlaysizmi|ruxsat|rozimisiz/i.test(c.payload.text)));
});

test("normal chat saves text after explicit saqlab qoy request", async () => {
  const h = setup();
  await h.say(USER, "Mening ismim Ali, buni xotiraga saqlab qo'y");
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.deepEqual(user.memory, ["Mening ismim Ali"]);
});

test("normal chat saves text prefixed by saqlab qoy", async () => {
  const h = setup();
  await h.say(USER, "saqlab qo'y mening sevimli rangim ko'k");
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.deepEqual(user.memory, ["mening sevimli rangim ko'k"]);
});

test("natural Uzbek image request with yasab ber is detected", async () => {
  const h = setup();
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "Menga mushukcha rasm yasab ber");
  assert.ok(h.requests.some((r) => r.url.includes("api.cloudflare.com/client/v4/accounts/")));
  assert.ok(h.calls.some((c) => c.method === "sendPhoto"));
});

test("16:9 image request is routed and uses landscape dimensions", async () => {
  const h = setup({
    cloudflare: async () => {
      const png = await sharp({
        create: { width: 32, height: 32, channels: 3, background: "#336699" },
      }).png().toBuffer();
      return jsonResponse(200, { result: { image: png.toString("base64") } });
    },
  });
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "16:9 o'lchamda tabiat rasmini yasab ber");
  const sent = h.calls.find((c) => c.method === "sendPhoto");
  assert.ok(sent);
  assert.match(sent.payload.caption, /1280×720/);
});

test("English app icon and avatar logo prompts are sent to image generation", async () => {
  const h = setup();
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, 'A modern, minimalist 3D app icon and avatar logo for "ASTRA AI", centered composition.');
  assert.ok(h.requests.some((r) => r.url.includes("@cf/black-forest-labs/flux-2-klein-4b")));
  assert.ok(h.calls.some((c) => c.method === "sendPhoto"));
});

test("image prompt preserves named objects and adds accuracy constraints", async () => {
  const h = setup();
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "menga cS2 aloqasi bor rasm yasab ber");
  const cfRequest = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
  assert.ok(cfRequest);
  const sentPrompt = cfRequest.body.prompt;
  assert.match(sentPrompt, /cS2/i);
  assert.match(sentPrompt, /Preserve exact named characters, objects, brands and abbreviations/);
  assert.match(sentPrompt, /Do not invent or replace them/);
});

test("image request dimensions are removed from prompt and applied to output", async () => {
  const h = setup({
    cloudflare: async () => {
      const png = await sharp({
        create: { width: 32, height: 32, channels: 3, background: "#336699" },
      }).png().toBuffer();
      return jsonResponse(200, { result: { image: png.toString("base64") } });
    },
  });
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "Menga mushukcha rasm yasab ber, o'lchami 120x80");
  const sent = h.calls.find((c) => c.method === "sendPhoto");
  assert.ok(sent);
  const metadata = await sharp(sent.payload.photo).metadata();
  assert.equal(metadata.width, 120);
  assert.equal(metadata.height, 80);
  assert.match(sent.payload.caption, /120×80/);
  const cloudflareRequest = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
  assert.doesNotMatch(JSON.stringify(cloudflareRequest?.body || {}), /120\s*[x×]\s*80|o['’]?lcham/i);
});

test("Cloudflare image generation uses the available FLUX model", async () => {
  const h = setup({
    cloudflare: async (_url, init) => {
      if (init.body instanceof FormData) return jsonResponse(404, { errors: [{ message: "No such model" }] });
      const body = JSON.parse(init.body);
      if ("num_steps" in body) return jsonResponse(400, { errors: [{ message: "Unsupported parameter" }] });
      assert.equal(body.steps, 8);
      return jsonResponse(200, { result: { image: "iVBORw0KGgo=" } });
    },
  });
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "Menga mushukcha rasm yasab ber");
  assert.ok(h.requests.some((r) => r.url.includes("@cf/black-forest-labs/flux-1-schnell")));
  assert.ok(h.calls.some((c) => c.method === "sendPhoto"));
});

test("image generation shows progress and never exposes Cloudflare errors", async () => {
  const h = setup({
    cloudflare: () => ({
      ok: false,
      status: 403,
      headers: { get: () => "application/json" },
      json: async () => ({ errors: [{ message: "Cloudflare account secret exposed" }] }),
    }),
  });
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "Menga mushukcha rasm yasab ber");
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Rasm yaratilmoqda/.test(c.payload.text)));
  const ownerErrorReplies = h.calls.filter((c) => c.method === "sendMessage" && /Cloudflare|Account|token|api/i.test(c.payload.text));
  assert.equal(ownerErrorReplies.length, 0);
});

test("AI prompt adapts tone and avoids robotic answers", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Nima deysan?");
  const request = h.requests.filter((r) => r.url.includes("generateContent")).at(-1);
  const prompt = request.body.systemInstruction.parts[0].text;
  assert.match(prompt, /insonona/);
  assert.match(prompt, /ohangiga moslash/);
  assert.match(prompt, /jahl/i);
});

test("owner configures Cloudflare and bot generates an image", async () => {
  const h = setup();
  await h.press(OWNER, "aik:cf");
  await h.say(OWNER, "1234567890abcdefghijkl");
  await h.say(OWNER, "cloudflare-token-1234567890");
  await h.say(USER, "Menga quyosh bot qo'rg'oni rasmini yarat");
  assert.ok(h.requests.some((r) => r.url.includes("api.cloudflare.com/client/v4/accounts/")));
  assert.ok(h.calls.some((c) => c.method === "sendPhoto" && c.payload.chat_id === USER));
});

test("admin manually sets separate request and image limits", async () => {
  const h = setup();
  await h.press(OWNER, "aik:limit");
  await h.say(OWNER, "37");
  assert.equal((await h.db.AiSettings.findOne({ _id: "main" })).dailyLimit, 37);

  await h.press(OWNER, "aik:imagelimit");
  await h.say(OWNER, "4");
  assert.equal((await h.db.AiSettings.findOne({ _id: "main" })).imageDailyLimit, 4);
});

test("image limit is separate and blocks image requests independently", async () => {
  const h = setup();
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { imageDailyLimit: 1, cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
  await h.say(USER, "Menga rasmni yarat: quyoshli bog'");
  await h.say(USER, "Menga rasmni yarat: tungi shahar");
  assert.equal(h.calls.filter((c) => c.method === "sendPhoto").length, 1);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1)?.payload.text || "", /rasm limiti tugadi/);
});

test("user API key calls Gemini and rotating it immediately invalidates the previous key", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  const oldKey = await createUserApiKey(h);
  const body = { contents: [{ role: "user", parts: [{ text: "Salom" }] }] };
  const result = await h.controls.handleApiRequest({ apiKey: oldKey, model: "gemini-2.0-flash", body });
  assert.equal(result.candidates[0].content.parts[0].text, "**Salom!** Qanday yordam bera olaman?");
  assert.ok(h.requests.some((request) => request.url.includes("/models/gemini-2.0-flash:generateContent")));
  assert.deepEqual(h.requests.filter((request) => request.url.includes("generateContent")).at(-1).body, body);
  assert.equal(JSON.stringify(await h.db.AiUsers.findOne({ _id: USER })).includes(oldKey), false);

  await h.press(USER, "userapi:rotate");
  await h.press(USER, "userapi:confirm");
  const newMessage = h.calls
    .filter((call) => call.method === "sendMessage" && call.payload.chat_id === USER)
    .at(-1)?.payload.text || "";
  const newKey = newMessage.match(/API kalit: (kbai_[a-f0-9]{64})/)?.[1];
  assert.ok(newKey && newKey !== oldKey);
  await assert.rejects(
    h.controls.handleApiRequest({ apiKey: oldKey, model: "gemini-2.0-flash", body }),
    (error) => error.statusCode === 401,
  );
  await h.controls.handleApiRequest({ apiKey: newKey, model: "gemini-2.0-flash", body });
});

test("user API requests have a separate atomic daily quota", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  const apiKey = await createUserApiKey(h);
  await h.db.AiUsers.updateOne({ _id: USER }, { $set: { apiDailyLimit: 1 } });
  const body = { contents: [{ role: "user", parts: [{ text: "API savol" }] }] };
  await h.controls.handleApiRequest({ apiKey, model: "gemini-2.0-flash", body });
  await assert.rejects(
    h.controls.handleApiRequest({ apiKey, model: "gemini-2.0-flash", body }),
    (error) => error.statusCode === 429 && error.apiStatus === "RESOURCE_EXHAUSTED",
  );
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiTodayCount, 1);
  await h.say(USER, "Oddiy chat limiti API limitidan alohida");
  assert.ok(h.calls.some((call) => call.method === "sendMessage" && call.payload.chat_id === USER && /Salom/.test(call.payload.text)));
});

test("API rejects invalid keys and does not charge quota when provider keys are unavailable", async () => {
  const h = setup();
  const apiKey = await createUserApiKey(h);
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiDailyLimit, 200);
  await assert.rejects(
    h.controls.handleApiRequest({ apiKey: "kbai_invalid", model: "gemini-2.0-flash", body: {} }),
    (error) => error.statusCode === 401,
  );
  await assert.rejects(
    h.controls.handleApiRequest({
      apiKey,
      model: "gemini-2.0-flash",
      body: { contents: [{ role: "user", parts: [{ text: "Test" }] }] },
    }),
    (error) => error.statusCode === 503,
  );
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiTodayCount, undefined);
});

test("AI owner can set an individual API daily quota", async () => {
  const h = setup();
  await createUserApiKey(h);
  await h.press(OWNER, "aik:apiquota");
  await h.say(OWNER, String(USER));
  await h.press(OWNER, `aik:apilimit:${USER}`);
  await h.say(OWNER, "37");
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiDailyLimit, 37);
  assert.ok(h.calls.some((call) => call.method === "sendMessage" && /37 ta qilib saqlandi/.test(call.payload.text)));
});

test("xotira without text keeps normal AI chat available", async () => {
  const h = setup();
  await h.say(USER, "/xotira");
  const panel = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1);
  assert.match(panel.payload.text, /Siz haqingizda saqlab qolganlarim/);
});

test("xotira panel shows memories and forget-all button", async () => {
  const h = setup();
  await h.db.AiUsers.updateOne(
    { _id: USER },
    { $set: { memory: ["Ismim Husayn", "Sevimli rangim ko'k"] } },
    { upsert: true },
  );
  await h.say(USER, "/xotira");
  const panel = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1);
  assert.match(panel.payload.text, /Ismim Husayn/);
  assert.match(panel.payload.text, /Sevimli rangim ko'k/);
  assert.ok(panel.payload.reply_markup.inline_keyboard.flat().some((b) => b.text.includes("Hammasini unutish")));
});

test("asking the AI to collect personal data asks for it immediately", async () => {
  const h = setup();
  await h.say(USER, "Mendan ma'lumotlarimni so'ra");
  const reply = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1);
  assert.match(reply.payload.text, /Ismingiz va familiyangiz/);
  assert.match(reply.payload.text, /Yoshingiz/);
});

test("AI memory can list and delete entries with natural text", async () => {
  const h = setup();
  await h.say(USER, "saqla: mening ismim Ali");
  await h.say(USER, "saqla: men Toshkentda yashayman");
  await h.say(USER, "xotirani ko'r");
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /1\. mening ismim Ali/.test(c.payload.text)));

  await h.say(USER, "1-xotirani o'chir");
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.deepEqual(user.memory, ["men Toshkentda yashayman"]);
});

test("token panel shows today's usage and cooldown countdown", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.db.AiSettings.updateOne({ _id: "main" }, { $set: { dailyLimit: 10 } }, { upsert: true });
  const key = [...h.db.AiKeys.docs.values()][0];
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" }).format(new Date());
  await h.db.AiKeys.updateOne(
    { _id: key._id },
    { $set: { usesToday: 4, usesDay: today, cooldownUntil: new Date(Date.now() + 65_000) } },
  );
  await h.press(OWNER, `aik:k:${key._id}`);
  const panelText = h.calls.filter((c) => c.method === "editMessageText").at(-1)?.payload.text
    || h.calls.filter((c) => c.method === "sendMessage").at(-1)?.payload.text;
  assert.match(panelText || "", /Bugun: <b>4<\/b> so'rov/);
  assert.match(panelText || "", /Yana ishlaydi: <b>1 daqiqa \d+ soniya/);
});

test("questions containing 'saqlash' or device memory are answered, not stored", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Python'da faylni qanday saqlash mumkin");
  await h.say(USER, "Kompyuter xotirasini qanday tozalash mumkin");
  await h.say(USER, "Buni saqlab qo'ysam bo'ladimi?");
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.equal(user.memory, undefined);
  assert.equal(h.requests.filter((r) => r.url.includes("generateContent")).length, 3);
});

test("memory commands: clear without 'hamma', and delete without number asks which", async () => {
  const h = setup();
  await h.say(USER, "saqla: birinchi");
  await h.say(USER, "saqla: ikkinchi");
  await h.say(USER, "xotirani o'chir");
  assert.deepEqual((await h.db.AiUsers.findOne({ _id: USER })).memory, ["birinchi", "ikkinchi"]);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.text, /Qaysi birini/);
  await h.say(USER, "xotirani tozala");
  assert.deepEqual((await h.db.AiUsers.findOne({ _id: USER })).memory, []);
});

test("memory assistant numbers memories and never sends an empty answer", async () => {
  const h = setup({
    gemini: () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "[[MEMORY_DELETE:1]]" }] } }] }),
  });
  await addKeys(h, GOOD_KEY);
  await h.db.AiUsers.updateOne({ _id: USER }, { $set: { memory: ["eski", "yangi"] } }, { upsert: true });
  await h.say(USER, "/xotira");
  await h.say(USER, "eskisini unut");
  const request = h.requests.filter((r) => r.url.includes("generateContent")).at(-1);
  assert.match(request.body.systemInstruction.parts[0].text, /1\. eski\n2\. yangi/);
  assert.deepEqual((await h.db.AiUsers.findOne({ _id: USER })).memory, ["yangi"]);
  const last = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1);
  assert.match(last.payload.text, /Xotira yangilandi/);
});

test("changing facts are looked up on the web before answering", async () => {
  const answers = ["[[SEARCH:PSG Champions League titles]]", "PSJ 2 marta yutgan: 2025 va 2026."];
  const h = setup({
    gemini: () => jsonResponse(200, {
      candidates: [{ content: { parts: [{ text: answers.shift() }] } }], usageMetadata: { totalTokenCount: 10 },
    }),
    web: (url) => url.includes("news.google.com")
      ? { ok: true, status: 200, text: async () => "<rss><item><title>PSG win again &amp; celebrate</title><pubDate>Sat, 30 May 2026 07:00:00 GMT</pubDate></item></rss>" }
      : jsonResponse(200, { query: { pages: { 1: { index: 1, title: "2026 final", extract: "PSG won their second title." } } } }),
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Psg da nechta chempionlar ligasi bor");
  const [first, second] = h.requests.filter((r) => r.url.includes("generateContent")).map((r) => r.body);
  assert.match(first.systemInstruction.parts[0].text, /Bugungi sana: \d{4}-\d\d-\d\d/);
  assert.match(first.contents.at(-1).parts[0].text, /avval \[\[SEARCH/);
  assert.match(second.systemInstruction.parts[0].text, /Bugungi sana: \d{4}[\s\S]*bugungi sana holatiga ko'ra/);
  assert.match(second.contents.at(-1).parts[0].text, /PSG won their second title\.[\s\S]*2026-05-30: PSG win again & celebrate/);
  assert.doesNotMatch(second.contents.at(-1).parts[0].text, /Eslatma/);
  const sent = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER);
  assert.deepEqual(sent.map((c) => c.payload.text), ["PSJ 2 marta yutgan: 2025 va 2026."]);
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.equal(user.tokens, 20);
  assert.equal(user.history[0].text, "Psg da nechta chempionlar ligasi bor");
});

test("a failed web search is reported to the model and its marker never reaches the user", async () => {
  const h = setup({
    gemini: () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "[[SEARCH:x]]" }] } }] }),
    web: () => { throw new Error("offline"); },
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Hozirgi prezident kim");
  const bodies = h.requests.filter((r) => r.url.includes("generateContent")).map((r) => r.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[1].contents.at(-1).parts[0].text, /Hech narsa topilmadi/);
  const last = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1).payload.text;
  assert.doesNotMatch(last, /SEARCH/);
});

test("live search is not triggered by substrings like know/Ruby/Europe", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Do you know Ruby or Europe history");
  assert.equal(h.requests.some((r) => /wikipedia|news\.google|cbu\.uz/.test(r.url)), false);
  assert.doesNotMatch(h.requests.at(-1).body.contents.at(-1).parts[0].text, /Eslatma/);
  await h.say(USER, "Bugungi dollar kursi qancha");
  assert.ok(h.requests.some((r) => r.url.includes("cbu.uz")));
});

test("system prompt panel reports standart / maxsus / o'chirilgan correctly", async () => {
  const h = setup();
  const panelText = () => h.calls.filter((c) => c.method === "editMessageText").at(-1).payload.text;
  await h.press(OWNER, "aik:home");
  assert.match(panelText(), /Tizim ko'rsatmasi: <b>standart/);
  await h.press(OWNER, "aik:poff");
  assert.match(panelText(), /Tizim ko'rsatmasi: <b>o'chirilgan/);
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Salom");
  const prompt = h.requests.filter((r) => r.url.includes("generateContent")).at(-1).body.systemInstruction.parts[0].text;
  assert.doesNotMatch(prompt, /Sen foydali, aniq/);
  assert.match(prompt, /Doimiy qoidalar/);
});

test("API quota is refunded when every provider key fails", async () => {
  const h = setup({ gemini: () => jsonResponse(500, { error: { message: "server down" } }) });
  await addKeys(h, GOOD_KEY);
  const apiKey = await createUserApiKey(h);
  await assert.rejects(
    h.controls.handleApiRequest({ apiKey, model: "gemini-2.0-flash", body: { contents: [] } }),
    (error) => error.statusCode === 503,
  );
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).apiTodayCount, 0);
});

test("image-like text goes to normal chat when Cloudflare is not configured", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Menga mushukcha rasm yasab ber");
  assert.equal(h.calls.some((c) => c.method === "sendMessage" && /Rasm yaratilmoqda/.test(c.payload.text)), false);
  assert.ok(h.requests.some((r) => r.url.includes("generateContent")));
});

test("slow AI answers do not block the update loop", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = setup({
    background: true,
    gemini: async () => {
      await gate;
      return jsonResponse(200, { candidates: [{ content: { parts: [{ text: "Kechikkan javob" }] } }] });
    },
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Uzoq savol");
  await h.say(USER, "Ikkinchi savol");
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Oldingi so'rovingizga/.test(c.payload.text)));
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(h.calls.some((c) => c.method === "sendMessage" && /Kechikkan javob/.test(c.payload.text)));
});

test("markdown list bullets are not turned into italics", () => {
  const { markdownToHtml } = registerAiChat;
  assert.equal(markdownToHtml("* a * b\n* c"), "• a * b\n• c");
  assert.equal(markdownToHtml("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(markdownToHtml("bu *muhim* gap"), "bu <i>muhim</i> gap");
});

async function enableCloudflare(h) {
  await h.db.AiSettings.updateOne(
    { _id: "main" },
    { $set: { cloudflareAccountId: "1234567890abcdefghijkl", cloudflareApiTokenEncrypted: encryptTestSecret("cloud-token") } },
    { upsert: true },
  );
}

test("Uzbek image request is translated to an English prompt with the subject first", async () => {
  const h = setup({
    gemini: () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "\"A brown horse standing in a green meadow\"" }] } }] }),
  });
  await addKeys(h, GOOD_KEY);
  await enableCloudflare(h);
  await h.say(USER, "Otni rasmini chizib ber");
  const translate = h.requests.filter((r) => r.url.includes("generateContent")).at(-1);
  assert.equal(translate.body.contents[0].parts[0].text, "Otni rasmini chizib ber");
  assert.match(translate.body.systemInstruction.parts[0].text, /'ot' = horse/);
  const cf = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
  assert.match(cf.body.prompt, /^Real photograph: A brown horse standing in a green meadow\n/);
  assert.doesNotMatch(cf.body.prompt, /rasmini|chizib/);
});

test("without Gemini the image prompt falls back to the cleaned subject", async () => {
  const h = setup();
  await enableCloudflare(h);
  await h.say(USER, "Iltimos, tog'dagi oq otning suratini chizib bering");
  const cf = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
  assert.match(cf.body.prompt, /^Real photograph: tog'dagi oq otning\n/);
});

test("image requests without a subject ask what to draw", async () => {
  const h = setup();
  await enableCloudflare(h);
  await h.say(USER, "Rasm chizib ber");
  assert.equal(h.requests.some((r) => r.url.includes("api.cloudflare.com")), false);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.text, /Qanday rasm/);
});

test("FLUX is used first and SDXL only when FLUX fails", async () => {
  const used = [];
  const h = setup({
    cloudflare: (url) => {
      used.push(url.includes("flux") ? "flux" : "sdxl");
      return url.includes("flux")
        ? jsonResponse(500, { errors: [{ message: "flux down" }] })
        : jsonResponse(200, { result: { image: "iVBORw0KGgo=" } });
    },
  });
  await enableCloudflare(h);
  await h.say(USER, "Mushuk rasmini chizib ber");
  assert.deepEqual(used, ["flux", "flux", "sdxl"]);
  assert.equal(h.requests.find((r) => r.url.includes("stable-diffusion")).body.num_steps, 20);
  assert.ok(h.calls.some((c) => c.method === "sendPhoto"));

  used.length = 0;
  const ok = setup();
  await enableCloudflare(ok);
  await ok.say(USER, "Mushuk rasmini chizib ber");
  assert.equal(ok.requests.filter((r) => r.url.includes("stable-diffusion")).length, 0);
});

test("misspelled image requests still generate an image", async () => {
  for (const text of ["menga mushuk rasmini chiizb ber", "mushuk rasimni chizib ber", "mushuk rasmini chzib ber", "mushuk suratini yartib ber"]) {
    const h = setup();
    await enableCloudflare(h);
    await h.say(USER, text);
    const cf = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
    assert.ok(cf, text);
    assert.match(cf.body.prompt, /^Real photograph: mushuk\n/, text);
  }
});

test("words that merely resemble image commands stay in normal chat", async () => {
  for (const text of ["Rasmiyni tekshirib chiqib ber", "Bu rasmdan chiqib ketdim", "Bu surat haqida gapir, u yerda yashab yurganman"]) {
    const h = setup();
    await addKeys(h, GOOD_KEY);
    await enableCloudflare(h);
    await h.say(USER, text);
    assert.equal(h.requests.some((r) => r.url.includes("api.cloudflare.com")), false, text);
  }
});

test("AI recognises image requests the patterns miss and the marker is never shown", async () => {
  const h = setup({
    gemini: () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "[[IMAGE:a cute cat]]" }] } }] }),
  });
  await addKeys(h, GOOD_KEY);
  await enableCloudflare(h);
  await h.db.AiSettings.updateOne({ _id: "main" }, { $set: { imageDailyLimit: 1 } });
  await h.say(USER, "Мушук расмини чизиб бер");
  const cf = h.requests.filter((r) => r.url.includes("api.cloudflare.com"));
  assert.equal(cf.length, 1);
  assert.match(cf[0].body.prompt, /^Real photograph: a cute cat\n/);
  assert.equal(h.requests.filter((r) => r.url.includes("generateContent")).length, 1);
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).imageCount, 1);

  await h.say(USER, "Яна битта");
  assert.equal(h.calls.filter((c) => c.method === "sendPhoto").length, 1);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.text, /rasm limiti tugadi/);
  assert.equal(h.calls.some((c) => /\[\[IMAGE/.test(c.payload.text || "")), false);
});

test("AI is told not to draw ASCII art when images are disabled", async () => {
  const h = setup();
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "mushuk rasmini chizib ber");
  const prompt = h.requests.filter((r) => r.url.includes("generateContent")).at(-1).body.systemInstruction.parts[0].text;
  assert.match(prompt, /yoqilmagan/);
  assert.doesNotMatch(prompt, /\[\[IMAGE:/);
});

async function searchWeb() {
  const make = (color) => sharp(Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" fill="${color}"/><circle cx="4" cy="4" r="3"/></svg>`,
  )).png().toBuffer();
  const files = { wrong: await make("#ff0000"), right: await make("#00ff00") };
  return (url) => {
    if (url.includes("en.wikipedia.org/w/api.php")) {
      return jsonResponse(200, { query: { pages: { 1: {
        index: 1, title: "GitHub", pageimage: "Wrong.png", thumbnail: { source: "https://upload.wikimedia.org/wrong.png" },
      } } } });
    }
    if (url.includes("commons.wikimedia.org/w/api.php")) {
      return jsonResponse(200, { query: { pages: { 2: {
        index: 1, title: "File:GitHub logo.svg",
        imageinfo: [{
          mime: "image/svg+xml", thumburl: "https://upload.wikimedia.org/right.png",
          descriptionurl: "https://commons.wikimedia.org/wiki/File:GitHub_logo.svg",
          extmetadata: { Artist: { value: "<a href='x'>GitHub</a>" }, LicenseShortName: { value: "Public domain" } },
        }],
      } } } });
    }
    const file = files[url.match(/(wrong|right)\.png/)?.[1]];
    return file ? { ok: true, status: 200, arrayBuffer: async () => file } : jsonResponse(404, {});
  };
}

const geminiReplies = (...texts) => () =>
  jsonResponse(200, { candidates: [{ content: { parts: [{ text: texts.length > 1 ? texts.shift() : texts[0] }] } }] });

test("'yubor' finds a real picture online and sends the one the AI picked", async () => {
  const h = setup({ web: await searchWeb(), gemini: geminiReplies("GitHub logo", "2") });
  await addKeys(h, GOOD_KEY);
  await enableCloudflare(h);
  await h.say(USER, "salom github logosini rasmini yubor");
  assert.equal(h.requests.some((r) => r.url.includes("api.cloudflare.com")), false);
  assert.ok(h.requests.some((r) => r.url.includes("commons.wikimedia.org") && /gsrsearch=GitHub\+logo/.test(r.url)));
  const sent = h.calls.find((c) => c.method === "sendPhoto");
  const { channels } = await sharp(sent.payload.photo).stats();
  assert.ok(channels[1].mean > 200 && channels[0].mean < 60, "the green (second) candidate is sent");
  assert.match(sent.payload.caption, /GitHub logo/);
  assert.match(sent.payload.caption, /href="https:\/\/commons\.wikimedia\.org\/wiki\/File:GitHub_logo\.svg">Manba<\/a>: GitHub, Public domain/);
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).imageCount, 1);
});

test("find verbs search the web while create verbs generate", async () => {
  const web = await searchWeb();
  for (const [text, searched] of [
    ["mushuk rasmini topib ber", true],
    ["Registon rasmini ko'rsat", true],
    ["send me a picture of a cat", true],
    ["github logosini yasab ber", false],
    ["mushuk rasmini chizib yubor", false],
  ]) {
    const h = setup({ web });
    await enableCloudflare(h);
    await h.say(USER, text);
    assert.equal(h.requests.some((r) => r.url.includes("wikipedia.org")), searched, text);
    assert.equal(h.requests.some((r) => r.url.includes("api.cloudflare.com")), !searched, text);
    // Gemini'siz nomi mos kelmagan rasm yuborilmaydi.
    assert.equal(h.calls.some((c) => c.method === "sendPhoto"), !searched, text);
  }
  for (const text of ["Rasmdagi matnni yozib yubor", "Rasmiy xat yozib ber", "Logo qanday topiladi?"]) {
    const h = setup({ web });
    await addKeys(h, GOOD_KEY);
    await h.say(USER, text);
    assert.equal(h.calls.some((c) => c.method === "sendPhoto"), false, text);
  }
});

test("image search reports when nothing fits instead of sending a wrong picture", async () => {
  const h = setup({ web: await searchWeb(), gemini: geminiReplies("rare thing", "0") });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "noyob narsa rasmini topib ber");
  assert.equal(h.calls.some((c) => c.method === "sendPhoto"), false);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.text, /mos rasm topilmadi/);
  assert.equal((await h.db.AiUsers.findOne({ _id: USER })).imageCount, undefined);
});

test("AI can request a web image with its marker and the image limit applies", async () => {
  const h = setup({ web: await searchWeb(), gemini: geminiReplies("[[FIND_IMAGE:GitHub logo]]", "1") });
  await addKeys(h, GOOD_KEY);
  await h.db.AiSettings.updateOne({ _id: "main" }, { $set: { imageDailyLimit: 1 } }, { upsert: true });
  await h.say(USER, "Гитхаб логосини юбор");
  assert.equal(h.calls.filter((c) => c.method === "sendPhoto").length, 1);
  await h.say(USER, "github logosini yubor");
  assert.equal(h.calls.filter((c) => c.method === "sendPhoto").length, 1);
  assert.match(h.calls.filter((c) => c.method === "sendMessage").at(-1).payload.text, /rasm limiti tugadi/);
});

test("white transparent logos get a dark background and busy search is retried", async () => {
  const { findImage } = require("../bots/image-search");
  const logo = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="60"><circle cx="30" cy="30" r="20" fill="#fff"/></svg>');
  let commonsCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes("commons.wikimedia.org/w/api.php")) {
      commonsCalls++;
      return jsonResponse(200, commonsCalls === 1
        ? { error: { code: "cirrussearch-too-busy-error" } }
        : { query: { pages: { 1: { index: 1, title: "File:Logo.svg", imageinfo: [{ mime: "image/svg+xml", thumburl: "https://upload.wikimedia.org/logo.svg" }] } } } });
    }
    if (url.endsWith("logo.svg")) return { ok: true, status: 200, arrayBuffer: async () => logo };
    return jsonResponse(200, {});
  };
  const found = await findImage(fetchImpl, "logo", (candidates) => candidates[0]);
  assert.equal(commonsCalls, 2);
  const { channels } = await sharp(found.image).stats();
  assert.ok(channels[0].min < 60 && channels[0].max > 240);
});

test("ChatGPT logo search uses the official current logo and drops the word 'logo' for Wikipedia", async () => {
  const { findImage } = require("../bots/image-search");
  const urls = [];
  const claim = (value, rank, ended) => ({ rank, mainsnak: { datavalue: { value } }, ...(ended ? { qualifiers: { P582: [{}] } } : {}) });
  const png = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="9"/></svg>')).png().toBuffer();
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes("wbsearchentities")) return jsonResponse(200, { search: [{ id: "Q1", label: "ChatGPT" }] });
    if (url.includes("wbgetentities")) {
      return jsonResponse(200, { entities: { Q1: { claims: { P154: [claim("Old.svg", "normal", true), claim("New logo.svg", "normal")] } } } });
    }
    if (url.includes("Special:FilePath")) return { ok: true, status: 200, arrayBuffer: async () => png };
    return jsonResponse(200, {});
  };
  const found = await findImage(fetchImpl, "ChatGPT logo", (candidates) => candidates[0]);
  assert.equal(found.title, "ChatGPT logo");
  assert.equal(found.pageUrl, "https://commons.wikimedia.org/wiki/File:New%20logo.svg");
  assert.ok(urls.some((url) => url.includes("en.wikipedia.org") && /gsrsearch=ChatGPT&/.test(url)));
  urls.length = 0;
  await findImage(fetchImpl, "white horse", () => null);
  assert.equal(urls.some((url) => url.includes("wikidata.org")), false);
});

test("token list shows usage order, clear statuses and a warning when nothing works", async () => {
  const h = setup();
  const panel = () => h.calls.filter((c) => c.method === "editMessageText").at(-1).payload;
  await h.press(OWNER, "aik:keys:0");
  assert.match(panel().text, /Hali token qo'shilmagan/);
  await addKeys(h, `${GOOD_KEY}\n${SECOND_KEY}`);
  const [first, second] = [...h.db.AiKeys.docs.values()];
  await h.db.AiKeys.updateOne({ _id: first._id }, { $set: { priority: 2 } });
  await h.db.AiKeys.updateOne({ _id: second._id }, {
    $set: { priority: 1, active: false, disabledReason: "API key not valid. Please pass a valid API key." },
  });
  await h.press(OWNER, "aik:keys:0");
  assert.match(panel().text, /1\.<\/b> 🔴[\s\S]*2\.<\/b> 🟢/);
  assert.doesNotMatch(panel().text, /ishlaydigan token yo'q/);

  await h.press(OWNER, `aik:k:${second._id}`);
  assert.match(panel().text, /Google bu tokenni yaroqsiz deb topdi/);
  assert.doesNotMatch(panel().text, /API key not valid/);

  await h.press(OWNER, `aik:del:${first._id}`);
  assert.match(panel().text, /oxirgi yoqilgan token/);
  await h.press(OWNER, `aik:off:${first._id}`);
  assert.match(panel().text, /Yoqish/);
  await h.press(OWNER, "aik:keys:0");
  assert.match(panel().text, /ishlaydigan token yo'q/);
});

test("cancelling token input returns to the list and later text is not treated as a token", async () => {
  const h = setup();
  await h.press(OWNER, "aik:add");
  await h.press(OWNER, "aik:keys:0");
  await h.say(OWNER, GOOD_KEY);
  assert.equal(h.db.AiKeys.docs.size, 0);
});

const sse = (chunks, delay = 0) => ({
  ok: true,
  status: 200,
  body: (async function* () {
    const encoder = new TextEncoder();
    for (const text of chunks) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const bytes = encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { totalTokenCount: 9 } })}\r\n\r\n`);
      // Bo'lak istalgan joydan, hatto harf o'rtasidan uzilishi mumkin.
      yield bytes.slice(0, 50);
      yield bytes.slice(50);
    }
  })(),
});

test("answers appear while being written and end as one complete message", async () => {
  const first = "Oʻzbekiston haqida batafsil maʼlumot: bu Markaziy Osiyodagi mamlakat, poytaxti Toshkent. ";
  const h = setup({ streaming: true, gemini: () => sse([first, "**Tarixi** juda boy.", " [[STICKER:😂]]"], 30) });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "O'zbekiston haqida gapir");
  assert.ok(h.requests.some((r) => r.url.includes(":streamGenerateContent?alt=sse")));
  const sent = h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER);
  assert.equal(sent.length, 1);
  assert.match(sent[0].payload.text, /^Oʻzbekiston haqida.* …$/);
  const final = h.calls.filter((c) => c.method === "editMessageText").at(-1).payload.text;
  assert.equal(final, `${first}<b>Tarixi</b> juda boy.`);
  const user = await h.db.AiUsers.findOne({ _id: USER });
  assert.equal(user.history.at(-1).text, `${first}**Tarixi** juda boy.`);
  assert.equal(user.tokens, 9);
});

test("a broken stream removes the partial message and never leaves it hanging", async () => {
  const h = setup({
    streaming: true,
    gemini: () => ({
      ok: true,
      status: 200,
      body: (async function* () {
        yield* sse(["Bu yetarlicha uzun boshlanish matni, foydalanuvchi uni ko'rib ulguradi, albatta."]).body;
        await new Promise((resolve) => setTimeout(resolve, 40));
        throw new Error("socket hang up");
      })(),
    }),
  });
  await addKeys(h, GOOD_KEY);
  await h.say(USER, "Savol");
  assert.ok(h.calls.some((c) => c.method === "deleteMessage" && c.payload.chat_id === USER));
  assert.match(h.calls.filter((c) => c.method === "sendMessage" && c.payload.chat_id === USER).at(-1).payload.text, /qayta yozing/);
});

test("stickers are sent in warm chats, not too often, and can be turned off", async () => {
  const h = setup({
    stickers: [{ emoji: "👋", file_id: "wave" }, { emoji: "❤️", file_id: "heart" }],
    gemini: () => jsonResponse(200, { candidates: [{ content: { parts: [{ text: "Salom! [[STICKER:❤]]" }] } }] }),
  });
  await addKeys(h, GOOD_KEY);
  await h.say(OWNER, "salom"); // birinchi javob to'plamni fonda yuklaydi
  const sent = () => h.calls.filter((c) => c.method === "sendSticker");
  await h.say(USER, "salom");
  assert.deepEqual(sent().map((c) => c.payload), [{ chat_id: USER, sticker: "heart" }]);
  await h.say(USER, "qalaysan");
  assert.equal(sent().length, 1);
  assert.equal(h.calls.some((c) => /STICKER/.test(c.payload.text || "")), false);
  await h.press(OWNER, "aik:stickeroff");
  for (let i = 0; i < 4; i++) await h.say(USER, "yana salom");
  assert.equal(sent().length, 1);
  assert.equal((await h.db.AiSettings.findOne({ _id: "main" })).stickerSet, "");
});

test("owner picks a sticker set by sending one of its stickers", async () => {
  const h = setup({ stickers: [{ emoji: "🔥", file_id: "fire" }] });
  await h.press(OWNER, "aik:stickers");
  await h.sendMedia(OWNER, { sticker: { file_id: "x", set_name: "MyPack" } });
  assert.equal((await h.db.AiSettings.findOne({ _id: "main" })).stickerSet, "MyPack");
});

test("images are generated by the better model in the requested shape", async () => {
  const h = setup();
  await enableCloudflare(h);
  await h.say(USER, "Mushuk rasmini chizib ber");
  const [request, ...others] = h.requests.filter((r) => r.url.includes("api.cloudflare.com"));
  assert.match(request.url, /flux-2-klein-4b$/);
  assert.deepEqual([request.body.width, request.body.height], ["1024", "1024"]);
  assert.equal(others.length, 0);
  const wide = setup();
  await enableCloudflare(wide);
  await wide.say(USER, "16:9 o'lchamda tog' rasmini chizib ber");
  const { body } = wide.requests.find((r) => r.url.includes("api.cloudflare.com"));
  assert.deepEqual([body.width, body.height], ["1360", "768"]);
});

test("images are realistic photos unless the user asks for an art style", async () => {
  const promptFor = async (text) => {
    const h = setup();
    await enableCloudflare(h);
    await h.say(USER, text);
    const cf = h.requests.find((r) => r.url.includes("api.cloudflare.com"));
    assert.ok(cf, text);
    return cf.body.prompt;
  };
  for (const text of [
    "menga choyxonada choy ichib otirgan bobo rasmini yasab ber",
    "yomgirda soyabon kotarib ketayotgan qiz rasmini chizib ber",
    "tandirdan yangi uzilgan issiq non rasmini yasab ber",
    "qishloqda qor yoqqan ertalab rasmini yarat",
    "bozorda meva sotayotgan ayol rasmini chizb ber",
    "divanda uxlab yotgan mushuk rasmini chiizb ber",
    "toshkentda kechqurun tirband yol rasmini yasab ber",
    "toy dasturxoni osh bilan rasmini yasab ber",
    "16:9 togda chodir va gulxan rasmini yasab ber",
  ]) assert.match(await promptFor(text), /^Real photograph: [\s\S]*unretouched smartphone snapshot/, text);
  assert.match(await promptFor("menga choyxonada choy ichib otirgan bobo rasmini yasab ber"), /Candid moment/);
  assert.doesNotMatch(await promptFor("16:9 togda chodir va gulxan rasmini yasab ber"), /person|Candid/);
  for (const text of ["multik uslubida mushuk rasmini chizib ber", "anime qiz rasmini yasab ber", "kafe uchun logo yasab ber"]) {
    assert.doesNotMatch(await promptFor(text), /photo/i, text);
  }
});
