"use strict";

const crypto = require("node:crypto");
const { Api, TelegramClient } = require("teleproto");
const { StringSession } = require("teleproto/sessions");
const { NewMessage } = require("teleproto/events");
const { BotConstructor } = require("../bot-constructor");
const { createTolovApi } = require("./user-scheduler/tolov-api");
const { addPremiumMonths, createTolovPaymentService } = require("./user-scheduler/tolov-payments");
const {
  BUSINESS_FIELDS,
  BUSINESS_FIELD_MAX,
  LEAD_PROMPT,
  buildBusinessPrompt,
  extractLead,
  findPhones,
} = require("./user-scheduler/ai-agent");
const { createStats, tashkentDay } = require("./user-scheduler/stats");
const {
  AI_HOURS_MODES,
  ALL_DAYS,
  DAY_NAMES,
  buildOnceTimePrompt,
  buildSendTimesPrompt,
  formatDays,
  formatMoment,
  formatSendTimes,
  getAiHours,
  hasSendTimes,
  isAiWorkingTime,
  minGapSeconds,
  nextSendAt,
  normalizeSendTimes,
  parseHoursRange,
  parseSendTimesAnswer,
} = require("./user-scheduler/time-rules");
const {
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  TARIFF_NAMES,
  chatsText,
  durationText,
  getTariffLimits,
  parseInterval,
} = require("./user-scheduler/tariff-limits");

const DIALOG_LIMIT = 500;
const PRIVATE_CHAT_PAGE_SIZE = 10;
const RUNNER_INTERVAL_MS = 15_000;
const TARGET_SEND_DELAY_MS = 1_000;
const LOGIN_TIMEOUT_MS = 8 * 60_000;
const LOGIN_DATA_MAX_AGE_SECONDS = 10 * 60;
const LOGIN_START_WINDOW_MS = 60 * 60_000;
const MAX_LOGIN_STARTS_PER_HOUR = 5;
const MAX_CREDENTIAL_ATTEMPTS = 5;
const ALBUM_CAPTURE_DELAY_MS = 750;
const PREMIUM_PLANS = Object.freeze({
  1: Object.freeze({ months: 1, stars: 100, label: "1 oy" }),
  3: Object.freeze({ months: 3, stars: 250, label: "3 oy" }),
  12: Object.freeze({ months: 12, stars: 800, label: "12 oy" }),
});
const DEFAULT_TOLOV_PRICES = Object.freeze({ 1: 50000, 3: 120000, 12: 400000 });
const USERBOT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const USERBOT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const USERBOT_AI_PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const USERBOT_AI_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const AI_BATCH_DELAY_MS = 1_200; // shuncha jimlikdan keyin yig'ilgan xabarlarga bitta javob beriladi
const AI_BATCH_MAX_WAIT_MS = 6_000;
const AI_TEXT_TIMEOUT_MS = 20_000; // Gemini osilib qolsa, keyingi kalitga o'tiladi
const AI_MEDIA_TIMEOUT_MS = 60_000;
const AI_PAUSE_OPTIONS = [0, 15, 30, 60, 180]; // daqiqa
const AI_PAUSE_DEFAULT = 30;
const LEAD_REPEAT_MS = 30 * 60 * 1000;
const MAIN_SCHEDULE = "main";
const SCHEDULE_NAME_MAX = 30;
const MAX_PERSONAL_EXCLUDED = 5_000;
const SOURCE_LOOKUP_DELAYS_MS = [300, 700, 1_500];
const MEDIA_FIELDS = ["photo", "video", "animation", "document", "audio", "voice", "video_note", "sticker"];
const ONCE_TIME_EXAMPLES = "«ertaga 10:00 da», «31-dekabr kechki 8 da», «2 soatdan keyin»";
// Telegram akkauntga yozishni taqiqlagan: ko'pincha spam cheklovi, ba'zan guruh admini bloklagan.
const ACCOUNT_BLOCK_ERROR = /USER_BANNED_IN_CHANNEL|PEER_FLOOD/;
const ACCOUNT_BLOCK_GIVE_UP = 3; // birorta xabar ketmay shuncha rad javobi kelsa, qolgan chatlar sinalmaydi
const LATE_SEND_MS = 60 * 60_000; // aniq vaqtdan shuncha kechikkan post yuborilmaydi
const TIME_TALK_TTL_MS = 10 * 60_000;
const TIME_TALK_MAX_CHARS = 500;
const TIME_TALK_PER_DAY = 50;
const TIME_EXAMPLES = "«har kuni 09:00 da yubor», «dushanba va juma kechki 6 da», «ertaga 15:00 da bir marta»";
// Bu amallar tugmasida jadval ID'si bo'ladi; ID yo'q bo'lsa, asosiy jadval.
const SCHEDULE_ACTIONS = new Set([
  "auto", "chats", "message", "interval", "schedule", "preview", "activate", "stop",
  "chat-remove", "sched-rename", "sched-delete", "sched-delete-ok",
  "variants", "variant-add", "variant-remove",
]);

function formatTashkentDateTime(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Tashkent",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function getTolovPremiumPrices(settings) {
  const saved = settings?.tolovApiPrices || settings?.card || {};
  return {
    1: Number(saved[1]) || DEFAULT_TOLOV_PRICES[1],
    3: Number(saved[3]) || DEFAULT_TOLOV_PRICES[3],
    12: Number(saved[12]) || DEFAULT_TOLOV_PRICES[12],
  };
}

async function purchasePremiumWithBalance({
  UserSchedulerUsers,
  botId,
  userId,
  months,
  prices,
  now = new Date(),
}) {
  const plan = PREMIUM_PLANS[months];
  const amount = Number(prices?.[months]);
  if (!plan || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error("Premium narxi yoki muddati noto'g'ri.");
  }
  // Optimistik qulf: premiumUntil o'qilgandan beri o'zgargan bo'lsa (parallel
  // xarid), qayta o'qiymiz — aks holda bir xarid boshqasining muddatini yutib yuboradi.
  for (let attempt = 0; attempt < 3; attempt++) {
    const user = await UserSchedulerUsers.findOne({ botId, userId });
    const currentBalance = Number(user?.balance) || 0;
    if (currentBalance < amount) {
      return { status: "insufficient", amount, currentBalance };
    }
    const currentUntil = user?.premiumUntil instanceof Date
      ? user.premiumUntil
      : user?.premiumUntil
        ? new Date(user.premiumUntil)
        : null;
    const start = currentUntil && currentUntil > now ? currentUntil : now;
    const premiumUntil = addPremiumMonths(start, plan.months);
    const result = await UserSchedulerUsers.updateOne(
      {
        botId,
        userId,
        balance: { $gte: amount },
        premiumUntil: user?.premiumUntil ?? null,
      },
      {
        $set: { premium: true, premiumUntil, premiumPlan: plan.label },
        $inc: { balance: -amount },
        $push: {
          premiumHistory: {
            plan: plan.label,
            amount,
            method: "balance",
            paidAt: now,
          },
        },
      },
    );
    if (result.matchedCount !== 1) continue;
    return {
      status: "purchased",
      amount,
      premiumUntil,
      user: await UserSchedulerUsers.findOne({ botId, userId }),
    };
  }
  const latest = await UserSchedulerUsers.findOne({ botId, userId });
  return { status: "insufficient", amount, currentBalance: Number(latest?.balance) || 0 };
}

function getTolovPaymentReply(result) {
  if (result.status === "amount_busy") {
    const suggestedAmount = Number(result.suggestedAmount).toLocaleString("uz-UZ");
    const requestedAmount = Number(result.requestedAmount).toLocaleString("uz-UZ");
    return {
      text: `Bu summa hozir band. Siz so'ragan summa: ${requestedAmount} so'm.\n` +
        `TolovAPI taklif qilgan aniq summa: ${suggestedAmount} so'm.\n` +
        `Davom etsangiz, aynan ${suggestedAmount} so'm yuborishingiz kerak. Tasdiqlashdan oldin tekshiring.`,
      reply_markup: {
        inline_keyboard: [[
          { text: "✅ Shu summada davom etish", callback_data: "userbot:tolov-confirm", style: "success" },
          { text: "❌ Bekor qilish", callback_data: "userbot:tolov-cancel", style: "danger" },
        ]],
      },
    };
  }
  if (result.status === "created" || result.status === "existing") {
    const payment = result.payment;
    const expiresAt = new Date(payment.expiresAt);
    const expiryText = Number.isFinite(expiresAt.getTime())
      ? expiresAt.toLocaleTimeString("uz-UZ", {
          timeZone: "Asia/Tashkent",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        })
      : "5 daqiqa ichida";
    return {
      text: `💳 To'lov 5 daqiqa ichida amalga oshirilishi kerak.\n\n` +
        `Tranzaksiya ID: ${payment.transactionId || "—"}\n` +
        `Karta: ${payment.cardNumber}\n` +
        `Summa: ${Number(payment.amount).toLocaleString("uz-UZ")} so'm\n` +
        `Amal qilish muddati: ${expiryText} (Toshkent vaqti)\n\n` +
        `⚠️ Kartaga aynan ${Number(payment.amount).toLocaleString("uz-UZ")} so'm yuboring. Boshqa summa bilan to'lov avtomatik aniqlanmasligi mumkin.\n\n` +
        "To'lov tasdiqlangach, balans yoki Premium avtomatik yangilanadi.",
      reply_markup: {
        inline_keyboard: [[{
          text: "❌ To'lovni bekor qilish",
          callback_data: "userbot:tolov-cancel",
          style: "danger",
        }]],
      },
    };
  }
  if (result.status === "pending") {
    return {
      text: `To'lov hali kutilmoqda.\nTranzaksiya ID: ${result.payment.transactionId || "—"}\n` +
        `Kartaga aynan ${Number(result.payment.amount).toLocaleString("uz-UZ")} so'm yuboring.`,
      reply_markup: {
        inline_keyboard: [[{
          text: "❌ To'lovni bekor qilish",
          callback_data: "userbot:tolov-cancel",
          style: "danger",
        }]],
      },
    };
  }
  if (["cancelled", "cancel", "expired"].includes(result.status)) {
    return { text: "To'lov bekor qilindi. Istasangiz, yangidan boshlang." };
  }
  return { text: "Hozircha kutayotgan TolovAPI to'lovi yo'q." };
}

const EMPTY_SCHEDULE = Object.freeze({
  message: "",
  intervalSeconds: MIN_INTERVAL_SECONDS,
  chatIds: [],
  chatTitles: {},
  enabled: false,
  nextRunAt: null,
  lastSentAt: null,
});

function getDialogKind(dialog) {
  const entity = dialog?.entity;
  if (!entity || entity.left) return null;
  if (dialog.isChannel && entity.broadcast) return "channels";
  if (dialog.isGroup || dialog.isChannel) return "groups";
  return null;
}

function formatInterval(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return [
    String(hours).padStart(2, "0"),
    String(minutes).padStart(2, "0"),
    String(rest).padStart(2, "0"),
  ].join(":");
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
  })[character]);
}

/** Matnning qisqa HTML ko'rinishi: premium emojilar saqlanadi, o'rtasidan kesilmaydi. */
function shortHtml(text, entities, limit) {
  const emojis = (Array.isArray(entities) ? entities : [])
    .filter((entity) => entity?.type === "custom_emoji" && /^\d+$/.test(String(entity.custom_emoji_id)))
    .sort((left, right) => left.offset - right.offset);
  let end = text.length > limit ? limit : text.length;
  const cut = emojis.find((entity) => entity.offset < end && entity.offset + entity.length > end);
  if (cut) end = cut.offset;
  else if (/[\uD800-\uDBFF]/.test(text[end - 1] || "")) end -= 1;
  const plain = (from, to) => escapeHtml(text.slice(from, to).replace(/\s+/g, " "));
  let html = "";
  let position = 0;
  for (const { offset, length, custom_emoji_id: id } of emojis) {
    if (offset < position || offset + length > end) continue;
    html += `${plain(position, offset)}<tg-emoji emoji-id="${id}">${plain(offset, offset + length)}</tg-emoji>`;
    position = offset + length;
  }
  return `${html}${plain(position, end)}${end < text.length ? "…" : ""}`.trim();
}

function formatTargetFailure(target, error) {
  const title = String(target.title || target.peerId || "Noma'lum chat")
    .replace(/\s+/g, " ")
    .slice(0, 80);
  const detail = String(
    error?.errorMessage || error?.description || error?.message || error?.name || "Noma'lum xato",
  ).replace(/\s+/g, " ").slice(0, 200);
  return `• ${title}: ${detail}`;
}

function makeAutoFooter(username) {
  const normalizedUsername = String(username || "").replace(/^@/, "");
  return normalizedUsername
    ? `\n\nXabar @${normalizedUsername} orqali yuborildi!`
    : "";
}

function createTelegramClient(session, apiId, apiHash) {
  return new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 5,
    floodSleepThreshold: 60,
  });
}

function httpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function normalizePhoneNumber(value) {
  let normalized = String(value || "").replace(/[^\d+]/g, "");
  normalized = normalized.replace(/(?!^)\+/g, "");
  if (normalized.startsWith("00")) normalized = `+${normalized.slice(2)}`;
  if (/^\d{9,15}$/.test(normalized)) normalized = `+${normalized}`;
  return normalized;
}

function buildMiniAppUrl(publicApiBaseUrl, botId) {
  if (!publicApiBaseUrl) return null;
  let url;
  try {
    url = new URL(publicApiBaseUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/user-scheduler/app/${botId}`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function buildPersonalChatPickerUrl(publicApiBaseUrl, botId) {
  const url = buildMiniAppUrl(publicApiBaseUrl, botId);
  return url?.replace("/user-scheduler/app/", "/user-scheduler/chats/") || null;
}

function validateWebAppInitData(initData, botToken, now = Date.now()) {
  if (typeof initData !== "string" || initData.length > 16_384 || !botToken) {
    throw httpError("Telegram Mini App tasdiqlash ma'lumoti yo'q yoki noto'g'ri.", 401);
  }
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") || "";
  if (!/^[a-f0-9]{64}$/i.test(hash)) {
    throw httpError("Telegram Mini App tasdiqlash ma'lumoti noto'g'ri.", 401);
  }
  const authDate = Number(params.get("auth_date"));
  const nowSeconds = Math.floor(now / 1000);
  if (
    !Number.isSafeInteger(authDate) ||
    authDate < nowSeconds - LOGIN_DATA_MAX_AGE_SECONDS ||
    authDate > nowSeconds + 60
  ) {
    throw httpError("Mini App sessiyasi eskirgan. Ilovani qayta oching.", 401);
  }

  const dataCheckString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const suppliedHash = Buffer.from(hash, "hex");
  if (
    suppliedHash.length !== expectedHash.length ||
    !crypto.timingSafeEqual(suppliedHash, expectedHash)
  ) {
    throw httpError("Telegram Mini App tasdiqlash ma'lumoti noto'g'ri.", 401);
  }

  let user;
  try {
    user = JSON.parse(params.get("user") || "null");
  } catch {
    throw httpError("Telegram foydalanuvchisi ma'lumoti noto'g'ri.", 401);
  }
  if (!Number.isSafeInteger(user?.id)) {
    throw httpError("Telegram foydalanuvchisi ma'lumoti noto'g'ri.", 401);
  }
  return user;
}

function registerUserSchedulerSession(bot, options) {
  const {
    doc,
    Bots,
    encryptSecret,
    decryptSecret,
    publicApiBaseUrl,
    tolovPayments,
    AiKeys,
    AiUsers,
  } = options;
  const makeTelegramClient = options.createTelegramClient || createTelegramClient;
  const ownerId = doc.ownerId;
  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH || "";
  const miniAppUrl = buildMiniAppUrl(publicApiBaseUrl, doc._id);
  const personalChatPickerUrl = buildPersonalChatPickerUrl(publicApiBaseUrl, doc._id);
  const inputModes = new Map();
  const selectedPersonalPeerIds = new Set();
  const chatShareRequests = new Map();
  const loginStarts = [];
  let userClient = null;
  let sourceBotPeer = null;
  let footerUsername = String(doc.username || "").replace(/^@/, "");
  let chatPickerActive = false;
  let pendingAlbum = null;
  const mtprotoMessageRefs = new Map();
  // Tinglovchi qaysi clientga ulangani: akkaunt almashsa, yangisiga qayta ulanadi.
  let sourceListenerClient = null;
  let aiListenerClient = null;
  let loginAttempt = null;
  let schedulerTimer = null;
  let sending = false;
  let sendCompletion = null;
  let personalSendCompletion = null;
  let stopping = false;
  let personalTargetsCache = null;
  let personalTargetsCacheAt = 0;
  let pendingPersonalSend = null;
  let sendingPersonalMessage = false;
  let activeScheduleId = MAIN_SCHEDULE;
  const aiBatchDelayMs = options.aiBatchDelayMs ?? AI_BATCH_DELAY_MS;
  const aiBatches = new Map(); // chat ID -> javob kutayotgan xabarlar
  const pausedAiChats = new Map(); // chat ID -> AI shu vaqtgacha jim turadi
  const ownSends = new Map(); // chat ID -> hozir bot yuborayotgan xabar
  const ownMessageIds = new Set(); // bot yuborgan, egasi yozmagan xabarlar
  const leadNotices = new Map();
  let aiAccessTimer = null;
  let timeTalk = { at: 0, turns: [], day: "", count: 0, busy: false };
  const stats = createStats(doc.userStats, (userStats) =>
    Bots.updateOne({ _id: doc._id, ownerId }, { $set: { userStats } }));

  const isOwnerPrivateChat = (ctx) =>
    ctx.chat?.type === "private" && ctx.from?.id === ownerId;

  /** Hozirgi tarif qoidalari. Egasi o'zgartirsa, ishlab turgan sessiyada ham darhol yangilanadi. */
  const tariffLimits = () => getTariffLimits(options.getPremiumSettings());
  const limits = () => tariffLimits()[doc.premium ? "premium" : "free"];
  const tariffName = () => TARIFF_NAMES[doc.premium ? "premium" : "free"];
  const describeTariff = (tariff) => {
    const { chats, intervalSeconds } = tariffLimits()[tariff];
    return `${chatsText(chats)}, ${durationText(intervalSeconds)} interval`;
  };
  const premiumButton = () => ({
    inline_keyboard: [[{ text: "⭐ Premium tarif", callback_data: "premium:show", style: "success" }]],
  });

  const scheduleIds = () => [MAIN_SCHEDULE, ...Object.keys(doc.extraSchedules || {})];
  const scheduleExists = (id) => id === MAIN_SCHEDULE || Boolean(doc.extraSchedules?.[id]);
  const savedScheduleOf = (id) => (id === MAIN_SCHEDULE ? doc.userSchedule : doc.extraSchedules?.[id]) || {};
  const scheduleName = (id = activeScheduleId) =>
    savedScheduleOf(id).name || (id === MAIN_SCHEDULE ? "Asosiy jadval" : "Jadval");
  const hasEnabledSchedule = () => scheduleIds().some((id) => getSchedule(id).enabled);
  /** Shaxsiy chatlarga keyinroq yuboriladigan xabarlar, vaqti bo'yicha. */
  const personalPlans = () => Object.entries(doc.personalPlans || {})
    .map(([id, plan]) => ({ ...plan, id }))
    .sort((left, right) => new Date(left.at) - new Date(right.at));
  const hasPlannedWork = () => hasEnabledSchedule() || personalPlans().length > 0;
  /** Tanlangan jadvalga tegishli tugma ma'lumoti. */
  const scheduleData = (action, id = activeScheduleId) =>
    id === MAIN_SCHEDULE ? `userbot:${action}` : `userbot:${action}:${id}`;

  const getSchedule = (id = activeScheduleId) => {
    const { intervalMinutes, ...savedSchedule } = savedScheduleOf(id);
    const savedSeconds =
      savedSchedule.intervalSeconds == null ? NaN : Number(savedSchedule.intervalSeconds);
    const legacyMinutes = intervalMinutes == null ? NaN : Number(intervalMinutes);
    return {
      ...EMPTY_SCHEDULE,
      ...savedSchedule,
      intervalSeconds: Number.isInteger(savedSeconds)
        ? savedSeconds
        : Number.isInteger(legacyMinutes)
          ? legacyMinutes * 60
          : MIN_INTERVAL_SECONDS,
      chatIds: Array.isArray(savedSchedule.chatIds) ? savedSchedule.chatIds : [],
      chatTitles:
        savedSchedule.chatTitles &&
        typeof savedSchedule.chatTitles === "object" &&
        !Array.isArray(savedSchedule.chatTitles)
          ? savedSchedule.chatTitles
          : {},
    };
  };

  async function saveSchedule(changes, id = activeScheduleId) {
    if (!scheduleExists(id)) throw new Error("Bu jadval o'chirilgan.");
    const schedule = { ...getSchedule(id), ...changes };
    const result = await Bots.updateOne(
      { _id: doc._id, ownerId },
      { $set: { [id === MAIN_SCHEDULE ? "userSchedule" : `extraSchedules.${id}`]: schedule } },
    );
    if (result?.matchedCount !== 1) {
      throw new Error("User Bot bazada topilmadi yoki jadval saqlanmadi.");
    }
    if (id === MAIN_SCHEDULE) doc.userSchedule = schedule;
    else if (scheduleExists(id)) doc.extraSchedules[id] = schedule;
    return schedule;
  }

  /** Jadvalning barcha matnlari: asosiy xabar va variantlar. Ular navbat bilan yuboriladi. */
  function scheduleMessages(schedule) {
    const { message, messageRef, variants } = schedule;
    return [
      ...(hasScheduleMessage(schedule) ? [{ message, messageRef }] : []),
      ...(Array.isArray(variants) ? variants : []).filter(isValidMessageRef).map((ref) => ({ message: "", messageRef: ref })),
    ];
  }

  /** Variantning ro'yxatdagi HTML ko'rinishi. */
  function describeVariant({ message, messageRef }) {
    const text = shortHtml(String(messageRef?.text || message || ""), messageRef?.entities, 60);
    const kind = messageRef?.description || "matn";
    return [kind === "matn" && text ? "" : `[${kind}]`, text].filter(Boolean).join(" ");
  }

  const timingText = (schedule) => hasSendTimes(schedule.sendTimes)
    ? formatSendTimes(schedule.sendTimes)
    : formatInterval(Number(schedule.intervalSeconds) || MIN_INTERVAL_SECONDS);
  const timingLabel = (schedule) => (hasSendTimes(schedule.sendTimes) ? "Vaqti" : "Interval");

  /** Vaqt sozlamasidagi xato matni; hammasi joyida bo'lsa bo'sh. */
  function timingProblem(schedule) {
    const minimum = limits().intervalSeconds;
    if (hasSendTimes(schedule.sendTimes)) {
      if (!nextSendAt(schedule.sendTimes)) return "Belgilangan sana o'tib ketgan. Yangi vaqtni shu chatga yozing.";
      return minGapSeconds(schedule.sendTimes) < minimum
        ? `${tariffName()} tarifda yuborishlar orasi kamida ${durationText(minimum)} bo'lsin.`
        : "";
    }
    const seconds = Number(schedule.intervalSeconds);
    if (Number.isInteger(seconds) && seconds >= minimum && seconds <= MAX_INTERVAL_SECONDS) return "";
    return `${tariffName()} tarifda eng qisqa interval — ${durationText(minimum)}.`;
  }

  async function createSchedule() {
    const id = `s${crypto.randomBytes(4).toString("hex")}`;
    const schedule = { ...EMPTY_SCHEDULE, intervalSeconds: Math.max(600, limits().intervalSeconds), name: `Jadval ${scheduleIds().length + 1}` };
    await Bots.updateOne({ _id: doc._id, ownerId }, { $set: { [`extraSchedules.${id}`]: schedule } });
    doc.extraSchedules = { ...doc.extraSchedules, [id]: schedule };
    activeScheduleId = id;
  }

  async function deleteSchedule(id) {
    await Bots.updateOne({ _id: doc._id, ownerId }, { $unset: { [`extraSchedules.${id}`]: "" } });
    delete doc.extraSchedules[id];
    activeScheduleId = MAIN_SCHEDULE;
    startScheduler();
  }

  async function notifyOwner(text, extra = {}) {
    try {
      await bot.sendMessage(ownerId, text, extra);
    } catch (error) {
      console.error(`User scheduler ${doc._id} egasiga xabar yuborilmadi:`, error.message);
    }
  }

  function panelKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: "🤖 Auto xabar", callback_data: "userbot:auto", style: "primary" },
          { text: "✉️ Shaxsiydan xabar", callback_data: "userbot:personal", style: "primary" },
        ],
        [
          { text: "🏢 Biznes ma'lumotlari", callback_data: "userbot:business", style: "primary" },
          { text: "📊 Statistika", callback_data: "userbot:stats", style: "primary" },
        ],
        [{ text: "⭐ Premium tarif", callback_data: "premium:show", style: "success" }],
        [{ text: "⚙️ Akkaunt", callback_data: "userbot:account" }],
      ],
    };
  }

  function autoPanelKeyboard() {
    return {
      inline_keyboard: [
        [
          { text: "✅ Chatlar", callback_data: scheduleData("chats"), style: "primary" },
          { text: "📨 Xabar", callback_data: scheduleData("message"), style: "primary" },
        ],
        [
          { text: "⏱ Interval", callback_data: scheduleData("interval"), style: "primary" },
          { text: "📅 Jadval", callback_data: scheduleData("schedule"), style: "primary" },
        ],
        [{
          text: `🔁 Matn variantlari (${scheduleMessages(getSchedule()).length})`,
          callback_data: scheduleData("variants"),
          style: "primary",
        }],
        [{ text: "🚀 Ko'rib chiqish va boshlash", callback_data: scheduleData("preview"), style: "success" }],
        [{ text: `🗂 Jadvallar (${scheduleIds().length})`, callback_data: "userbot:schedules" }],
        [
          { text: "⏸ To'xtatish", callback_data: scheduleData("stop"), style: "danger" },
          { text: "🔙 Asosiy menyu", callback_data: "userbot:home" },
        ],
      ],
    };
  }

  function accountPanelKeyboard() {
    const accountButton = userClient
      ? { text: "🔓 Akkauntni uzish", callback_data: "userbot:unlink", style: "danger" }
      : {
          text: "🔐 Sessiya orqali akkauntni ulash",
          ...(miniAppUrl
            ? { web_app: { url: miniAppUrl } }
            : { callback_data: "userbot:connect" }),
          style: "primary",
        };
    return {
      inline_keyboard: [
        [accountButton],
        [
          doc.aiEnabled === false
            ? { text: "🟢 AI agentni yoqish", callback_data: "userbot:ai-toggle:on", style: "success" }
            : { text: "🔴 AI agentni o‘chirish", callback_data: "userbot:ai-toggle:off", style: "danger" },
        ],
        [{ text: "🕘 AI ish vaqti", callback_data: "userbot:ai-hours", style: "primary" }],
        [{ text: "🛡 AI senzura sozlamalari", callback_data: "userbot:ai-censor", style: "primary" }],
        [{ text: "🚫 AI javob bermaydigan chatlar", callback_data: "userbot:ai-exclude" }],
        [{
          text: `✋ O‘zim yozsam, AI jim: ${aiPauseMinutes() ? formatInterval(aiPauseMinutes() * 60) : "o‘chiq"}`,
          callback_data: "userbot:ai-pause",
        }],
        [{
          text: `🔔 Mijoz haqida xabar: ${doc.aiLeadNotify === false ? "o‘chiq" : "yoqilgan"}`,
          callback_data: "userbot:ai-leads",
        }],
        [{ text: "💳 Balansni to'ldirish", callback_data: "userbot:balance", style: "success" }],
        [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
      ],
    };
  }

  async function showPanel(ctx, edit = false, extraText = "") {
    const account = doc.userAccount?.username
      ? `@${doc.userAccount.username}`
      : userClient
        ? "Telegram akkaunt"
        : "ulangan emas";
    const text =
      `${extraText ? `${escapeHtml(extraText)}\n\n` : ""}` +
      `🤖 <b>USER BOT</b>  • Asosiy menyu\n\n` +
      `<blockquote>` +
      `👤 <b>Akkaunt:</b> ${escapeHtml(account)}\n` +
      `🆔 <b>ID:</b> ${ownerId}\n` +
      `⭐ <b>Tarif:</b> ${doc.premium ? "Premium" : "Bepul"}\n` +
      `🤖 <b>AI agent:</b> ${aiStatusText()}\n` +
      `💰 <b>Balans:</b> ${(Number(doc.balance) || 0).toLocaleString("uz-UZ")} so'm` +
      `</blockquote>\n\n` +
      `👇 <i>Kerakli bo'limni tanlang:</i>`;
    const markup = panelKeyboard();
    if (edit && typeof ctx.edit === "function") {
      await ctx.edit(text, { parse_mode: "HTML", reply_markup: markup });
    } else {
      await ctx.reply(text, { parse_mode: "HTML", reply_markup: markup });
    }
  }

  async function showAutoPanel(ctx) {
    const schedule = getSchedule();
    const text =
      `🤖 <b>AUTO XABAR</b>\n\n` +
      `<blockquote>` +
      `🗂 <b>Jadval:</b> ${escapeHtml(scheduleName())}\n` +
      `✅ <b>Chatlar:</b> ${schedule.chatIds.length} ta tanlangan\n` +
      `📨 <b>Xabar turi:</b> ${hasScheduleMessage(schedule) ? "Tanlangan" : "Tanlanmagan"}\n` +
      `⏱ <b>${timingLabel(schedule)}:</b> ${escapeHtml(timingText(schedule))}\n` +
      `${schedule.enabled ? "🟢" : "🔴"} <b>Holat:</b> ${schedule.enabled ? "Ishlayapti" : "To'xtatilgan"}\n` +
      `⏭ <b>Keyingi yuborish:</b> ${schedule.nextRunAt
        ? new Date(schedule.nextRunAt).toLocaleString("uz-UZ", { timeZone: "Asia/Tashkent" })
        : "Belgilanmagan"}`;
    const hint = AiKeys ? `\n\n💬 Aniq vaqt kerak bo'lsa, shu chatga oddiy qilib yozing: ${TIME_EXAMPLES}.` : "";
    await ctx.reply(`${text}</blockquote>${hint}`, {
      parse_mode: "HTML",
      reply_markup: autoPanelKeyboard(),
    });
  }

  async function showSchedule(ctx) {
    const schedule = getSchedule();
    const message = isValidMessageRef(schedule.messageRef)
      ? schedule.messageRef.description || "xabar"
      : typeof schedule.message === "string" && schedule.message.trim()
        ? "matn"
        : "tanlanmagan";
    await ctx.reply(
      `📅 JADVAL: ${scheduleName()}\n\n` +
        `Holati: ${schedule.enabled ? "🟢 Faol" : "🔴 To'xtatilgan"}\n` +
        `Chatlar: ${schedule.chatIds.length} ta\n` +
        `Xabar: ${message}\n` +
        `${timingLabel(schedule)}: ${timingText(schedule)}\n` +
        `Matn variantlari: ${scheduleMessages(schedule).length} ta\n` +
        `Keyingi yuborish: ${schedule.nextRunAt
          ? new Date(schedule.nextRunAt).toLocaleString("uz-UZ", { timeZone: "Asia/Tashkent" })
          : "Belgilanmagan"}`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "👀 Ko'rib chiqish va boshlash", callback_data: scheduleData("preview"), style: "success" }],
            [{ text: "⏸ To'xtatish", callback_data: scheduleData("stop"), style: "danger" }],
            [{ text: "⬅️ Auto xabar", callback_data: scheduleData("auto") }],
          ],
        },
      },
    );
  }

  async function showSchedules(ctx) {
    const rows = scheduleIds().map((id) => {
      const schedule = getSchedule(id);
      return [{
        text: `${schedule.enabled ? "🟢" : "🔴"} ${scheduleName(id)} · ${schedule.chatIds.length} chat · ${hasSendTimes(schedule.sendTimes) ? "aniq vaqtda" : timingText(schedule)}`,
        callback_data: scheduleData("auto", id),
        style: "primary",
      }];
    });
    const extra = activeScheduleId === MAIN_SCHEDULE
      ? []
      : [{ text: "🗑 O'chirish", callback_data: scheduleData("sched-delete"), style: "danger" }];
    await ctx.reply(
      `🗂 <b>JADVALLAR</b>\n\nHar bir jadvalning o'z xabari, chatlari va intervali bor. ` +
        `Ochish uchun jadvalni bosing.\n\n✏️ Hozir tanlangan: <b>${escapeHtml(scheduleName())}</b>` +
        (doc.premium ? "" : `\n\n⭐ Bepul tarifda ${tariffLimits().free.schedules} ta jadval ishlaydi, Premium'da ${tariffLimits().premium.schedules} tagacha.`),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            ...rows,
            [{ text: "➕ Yangi jadval", callback_data: "userbot:sched-new", style: "success" }],
            [{ text: "✏️ Nomini o'zgartirish", callback_data: scheduleData("sched-rename") }, ...extra],
            [{ text: "⬅️ Auto xabar", callback_data: scheduleData("auto") }],
          ],
        },
      },
    );
  }

  async function showVariants(ctx) {
    const messages = scheduleMessages(getSchedule());
    const removable = messages.length > 1;
    await ctx.reply(
      `🔁 <b>MATN VARIANTLARI</b>\n🗂 ${escapeHtml(scheduleName())}\n\n` +
        "Har yuborishda navbatdagi variant chiqadi: bir xil post takrorlanavermaydi.\n\n" +
        (messages.length
          ? messages.map((item, index) => `${index + 1}. ${describeVariant(item)}`).join("\n")
          : "Hali xabar qo'shilmagan."),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            ...(removable ? messages.map(({ messageRef }, index) => [{
              text: `🗑 ${index + 1}-variantni o'chirish`,
              callback_data: scheduleData(`variant-remove:${messageRef?.messageIds?.[0] || 0}`),
              style: "danger",
            }]) : []),
            ...(messages.length < limits().variants
              ? [[{ text: "➕ Variant qo'shish", callback_data: scheduleData("variant-add"), style: "success" }]]
              : []),
            [{ text: "⬅️ Auto xabar", callback_data: scheduleData("auto") }],
          ],
        },
      },
    );
  }

  async function removeVariant(messageId) {
    const messages = scheduleMessages(getSchedule());
    const left = messages.filter(({ messageRef }) => (messageRef?.messageIds?.[0] || 0) !== messageId);
    if (left.length === messages.length || !left.length) return;
    const [{ message, messageRef }, ...rest] = left;
    await saveSchedule({
      message: message || "",
      messageRef: messageRef || null,
      variants: rest.map((item) => item.messageRef),
      variantIndex: 0,
    });
  }

  function aiHoursText() {
    const { mode, from, to, days } = getAiHours(doc.aiHours);
    return mode === "always" ? AI_HOURS_MODES.always : `${AI_HOURS_MODES[mode]} (${formatDays(days)} ${from}–${to})`;
  }

  async function saveAiHours(changes) {
    const aiHours = { ...getAiHours(doc.aiHours), ...changes };
    await Bots.updateOne({}, { $set: { aiHours } });
    doc.aiHours = aiHours;
  }

  async function showAiHours(ctx) {
    const { mode, from, to, days } = getAiHours(doc.aiHours);
    const dayButtons = ALL_DAYS.map((day) => ({
      text: `${days.includes(day) ? "✅" : "▫️"} ${DAY_NAMES[day - 1]}`,
      callback_data: `userbot:ai-hours-day:${day}`,
    }));
    await ctx.reply(
      `🕘 <b>AI ISH VAQTI</b>\n\n` +
        `AI javob beradi: <b>${AI_HOURS_MODES[mode]}</b>\n` +
        `Ish vaqtingiz: <b>${formatDays(days)}, ${from}–${to}</b> (Toshkent vaqti)\n` +
        `Hozir: ${isAiWorkingTime(doc.aiHours) ? "🟢 AI javob beradi" : "🌙 AI jim turadi"}\n\n` +
        "«Ish vaqtidan tashqari» tanlansa, ish paytida o'zingiz javob berasiz, qolgan vaqtda va dam olish kunlari AI javob beradi.",
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            ...Object.entries(AI_HOURS_MODES).map(([value, label]) => [{
              text: `${value === mode ? "🔘" : "⚪️"} ${label[0].toUpperCase()}${label.slice(1)}`,
              callback_data: `userbot:ai-hours-mode:${value}`,
              style: value === mode ? "success" : "primary",
            }]),
            [{ text: `✏️ Ish soatlari: ${from}–${to}`, callback_data: "userbot:ai-hours-edit" }],
            dayButtons.slice(0, 4),
            dayButtons.slice(4),
            [{ text: "⬅️ Akkaunt", callback_data: "userbot:account" }],
          ],
        },
      },
    );
  }

  async function showBusiness(ctx) {
    const business = doc.aiBusiness || {};
    await ctx.reply(
      `🏢 <b>BIZNES MA'LUMOTLARI</b>\n\n` +
        `AI agent mijozlarga narx, manzil va ish vaqti haqida shu ma'lumotlarga tayanib javob beradi. ` +
        `✅ — to'ldirilgan bo'lim.\n\nTo'ldirish yoki o'zgartirish uchun bo'limni tanlang:`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            ...Object.entries(BUSINESS_FIELDS).map(([field, { label }]) => [{
              text: `${label}${business[field] ? " ✅" : ""}`,
              callback_data: `userbot:biz:${field}`,
              style: "primary",
            }]),
            [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function showBusinessField(ctx, field) {
    const value = doc.aiBusiness?.[field];
    await ctx.reply(
      `${BUSINESS_FIELDS[field].label}\n\n${value || "Hali kiritilmagan."}`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: value ? "✏️ O'zgartirish" : "✏️ Kiritish", callback_data: `userbot:biz-edit:${field}`, style: "primary" }],
            ...(value ? [[{ text: "🗑 Tozalash", callback_data: `userbot:biz-clear:${field}`, style: "danger" }]] : []),
            [{ text: "⬅️ Biznes ma'lumotlari", callback_data: "userbot:business" }],
          ],
        },
      },
    );
  }

  async function saveBusinessField(field, value) {
    const business = { ...doc.aiBusiness };
    if (value) business[field] = value;
    else delete business[field];
    await Bots.updateOne({}, { $set: { aiBusiness: business } });
    doc.aiBusiness = business;
  }

  async function showStats(ctx) {
    const { today, week, total, failedChats } = stats.summary();
    let people = null;
    if (typeof AiUsers?.countDocuments === "function") {
      const account = { _id: { $regex: `^mtproto:${Number(doc.userAccount?.id || ownerId)}:` } };
      const dayStart = new Date(`${tashkentDay()}T00:00:00+05:00`);
      people = await Promise.all([
        AiUsers.countDocuments({ ...account, lastAt: { $gte: dayStart } }),
        AiUsers.countDocuments({ ...account, lastAt: { $gte: new Date(dayStart.getTime() - 6 * 24 * HOUR_MS) } }),
        AiUsers.countDocuments(account),
      ]);
    }
    const block = (title, item, count) =>
      `<b>${title}</b>\n<blockquote>📨 Yuborildi: ${item.sent}\n❌ Xato: ${item.failed}\n` +
      `🤖 AI javoblari: ${item.ai}${count == null ? "" : ` (${count} kishiga)`}\n🔔 Mijozlar: ${item.leads}</blockquote>`;
    const errors = failedChats.slice(0, 10).map((chat) =>
      `• ${escapeHtml(chat.title)} — ${chat.count} marta\n  ${escapeHtml(chat.reason)} (${formatTashkentDateTime(new Date(chat.at)).slice(5, 16)})`);
    await ctx.reply(
      `📊 <b>STATISTIKA</b>\n\n` +
        [block("Bugun", today, people?.[0]), block("Oxirgi 7 kun", week, people?.[1]), block("Jami", total, people?.[2])].join("\n") +
        (errors.length
          ? `\n\n⚠️ <b>Xato bergan chatlar (7 kun)</b>\n${errors.join("\n")}`
          : "\n\n✅ Oxirgi 7 kunda xato bergan chat yo'q."),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔄 Yangilash", callback_data: "userbot:stats" }],
            [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function showAccountPanel(ctx) {
    const account = doc.userAccount?.username
      ? `@${doc.userAccount.username}`
      : userClient
        ? "Telegram akkaunt ulangan"
        : "Akkaunt ulanmagan";
    const censorship = typeof doc.aiCensorship === "string" ? doc.aiCensorship.trim() : "";
    const excludedCount = Array.isArray(doc.aiExcludedChats) ? doc.aiExcludedChats.length : 0;
    await ctx.reply(
      `⚙️ AKKAUNT\n\n` +
        `👤 Holati: ${account}\n` +
        `🆔 Telegram ID: ${ownerId}\n` +
        `💰 Balans: ${(Number(doc.balance) || 0).toLocaleString("uz-UZ")} so'm\n` +
        `🤖 AI agent: ${aiStatusText()}\n` +
        `🕘 AI ish vaqti: ${aiHoursText()}\n` +
        `🛡 AI senzura: ${censorship ? "sozlangan" : "standart"}\n` +
        `🚫 AI javob bermaydigan chatlar: ${excludedCount} ta`,
      { reply_markup: accountPanelKeyboard() },
    );
  }

  function getAiExcludedChats() {
    return Array.isArray(doc.aiExcludedChats)
      ? doc.aiExcludedChats.filter((chat) => chat && /^\d+$/.test(String(chat.userId)))
      : [];
  }

  async function saveAiExcludedChats(chats) {
    const result = await Bots.updateOne(
      {},
      { $set: { aiExcludedChats: chats } },
    );
    if (result?.matchedCount !== 1) {
      throw new Error("AI chat cheklovlarini saqlab bo'lmadi.");
    }
    doc.aiExcludedChats = chats;
  }

  async function showAiExcludedChats(ctx, requestedPage = 0) {
    const excludedChats = getAiExcludedChats();
    const pageCount = Math.max(1, Math.ceil(excludedChats.length / PRIVATE_CHAT_PAGE_SIZE));
    const page = Math.max(0, Math.min(Number(requestedPage) || 0, pageCount - 1));
    const visibleChats = excludedChats.slice(
      page * PRIVATE_CHAT_PAGE_SIZE,
      (page + 1) * PRIVATE_CHAT_PAGE_SIZE,
    );
    const rows = [
      [{ text: "➕ Username orqali qo‘shish", callback_data: "userbot:ai-exclude-username" }],
      [{ text: "👥 Kontaktlarimdan tanlash", callback_data: "userbot:ai-exclude-contacts:0" }],
    ];
    if (excludedChats.length) {
      rows.push(...visibleChats.map((chat, index) => [{
        text: `✅ Ruxsat berish: ${(chat.title || (chat.username ? `@${chat.username}` : chat.userId)).slice(0, 35)}`,
        callback_data: `userbot:ai-exclude-remove:${page * PRIVATE_CHAT_PAGE_SIZE + index}`,
      }]));
      if (pageCount > 1) {
        rows.push([
          ...(page > 0
            ? [{ text: "⬅️ Oldingi", callback_data: `userbot:ai-exclude-list:${page - 1}` }]
            : []),
          { text: `${page + 1}/${pageCount}`, callback_data: "userbot:ai-exclude" },
          ...(page + 1 < pageCount
            ? [{ text: "Keyingi ➡️", callback_data: `userbot:ai-exclude-list:${page + 1}` }]
            : []),
        ]);
      }
      rows.push([{
        text: "🗑 Barcha cheklovlarni olib tashlash",
        callback_data: "userbot:ai-exclude-clear",
        style: "danger",
      }]);
    }
    rows.push([{ text: "⬅️ Akkaunt", callback_data: "userbot:account" }]);
    await ctx.reply(
      `🚫 <b>AI javob bermaydigan chatlar</b>\n\n` +
      `Cheklangan: <b>${excludedChats.length}</b> ta · Sahifa ${page + 1}/${pageCount}.\n` +
        "Username yuboring yoki ulangan akkaunt kontaktlari/shaxsiy chatlari ro‘yxatidan tanlang. Cheklov faqat AI javobini to‘xtatadi, xabarni o‘chirmaydi.",
      { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } },
    );
  }

  async function showAiExcludedContacts(ctx, requestedPage = 0) {
    if (!userClient) {
      await ctx.reply("Avval Akkaunt bo‘limidan Telegram akkauntingizni ulang.");
      return;
    }
    const response = await userClient.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) }));
    const ownId = String(doc.userAccount?.id || ownerId);
    const contacts = Array.isArray(response?.users) ? response.users : [];
    const targets = [];
    for (const entity of contacts) {
      if (
        entity?.className !== "User" ||
        entity.bot ||
        entity.deleted ||
        String(entity.id) === ownId
      ) continue;
      const peerId = String(await userClient.getPeerId(entity, true));
      const title = [entity.firstName, entity.lastName].filter(Boolean).join(" ") ||
        (entity.username ? `@${entity.username}` : `Telegram ID ${entity.id}`);
      targets.push({
        peerId,
        title,
        dialog: { entity, title, isUser: true },
      });
    }
    targets.sort((left, right) => left.title.localeCompare(right.title));
    if (!targets.length) {
      await ctx.reply("Telegram kontaktlaringizda tanlash uchun foydalanuvchi topilmadi.");
      return;
    }
    const pageCount = Math.ceil(targets.length / PRIVATE_CHAT_PAGE_SIZE);
    const page = Math.max(0, Math.min(Number(requestedPage) || 0, pageCount - 1));
    const currentPage = targets.slice(
      page * PRIVATE_CHAT_PAGE_SIZE,
      (page + 1) * PRIVATE_CHAT_PAGE_SIZE,
    );
    const excludedIds = new Set(getAiExcludedChats().map((chat) => String(chat.userId)));
    const rows = currentPage.map((target, index) => [{
      text: `${excludedIds.has(String(target.dialog.entity.id)) ? "🚫" : "👤"} ${target.title.slice(0, 38)}`,
      callback_data: `userbot:ai-exclude-toggle:${page}:${index}`,
    }]);
    if (pageCount > 1) {
      rows.push([
        ...(page > 0
          ? [{ text: "⬅️ Oldingi", callback_data: `userbot:ai-exclude-contacts:${page - 1}` }]
          : []),
        { text: `${page + 1}/${pageCount}`, callback_data: "userbot:ai-exclude" },
        ...(page + 1 < pageCount
          ? [{ text: "Keyingi ➡️", callback_data: `userbot:ai-exclude-contacts:${page + 1}` }]
          : []),
      ]);
    }
    rows.push([{ text: "⬅️ Cheklovlar", callback_data: "userbot:ai-exclude" }]);
    await ctx.reply(
      `👥 <b>Telegram kontaktlari</b>\n` +
        `🚫 belgilanganlar AI javobidan chetlatilgan. Sahifa ${page + 1}/${pageCount}.`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } },
    );
  }

  async function toggleAiExcludedContact(ctx, page, index) {
    const response = await userClient.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) }));
    const ownId = String(doc.userAccount?.id || ownerId);
    const contacts = (Array.isArray(response?.users) ? response.users : [])
      .filter((entity) =>
        entity?.className === "User" &&
        !entity.bot &&
        !entity.deleted &&
        String(entity.id) !== ownId,
      )
      .map((entity) => ({
        title: [entity.firstName, entity.lastName].filter(Boolean).join(" ") ||
          (entity.username ? `@${entity.username}` : `Telegram ID ${entity.id}`),
        dialog: { entity },
      }))
      .sort((left, right) => left.title.localeCompare(right.title));
    const targets = contacts;
    const target = targets[page * PRIVATE_CHAT_PAGE_SIZE + index];
    if (!target) throw new Error("Tanlangan kontakt endi ro‘yxatda yo‘q.");
    const userId = String(target.dialog.entity.id);
    const excluded = getAiExcludedChats();
    const existingIndex = excluded.findIndex((chat) => String(chat.userId) === userId);
    if (existingIndex >= 0) {
      excluded.splice(existingIndex, 1);
    } else {
      excluded.push({
        userId,
        username: target.dialog.entity.username || "",
        title: target.title,
      });
    }
    await saveAiExcludedChats(excluded);
    await showAiExcludedContacts(ctx, page);
  }

  async function addAiExcludedUsernames(value) {
    if (!userClient) throw new Error("Username bo‘yicha topish uchun avval Telegram akkauntingizni ulang.");
    const usernames = value.split(/[\s,;]+/).map((item) => item.replace(/^@/, "").trim()).filter(Boolean);
    if (!usernames.length || usernames.some((username) => !/^[A-Za-z0-9_]{5,32}$/.test(username))) {
      throw new Error("Username noto‘g‘ri. Masalan: @username");
    }
    const excluded = getAiExcludedChats();
    let added = 0;
    let alreadyExcluded = 0;
    for (const username of usernames) {
      const entity = await userClient.getEntity(username);
      if (!entity || entity.className !== "User" || entity.bot || entity.deleted) {
        throw new Error(`@${username} shaxsiy foydalanuvchisi topilmadi.`);
      }
      if (String(entity.id) === String(doc.userAccount?.id || ownerId)) {
        throw new Error("O‘z akkauntingizni AI chekloviga qo‘shib bo‘lmaydi.");
      }
      if (excluded.some((chat) => String(chat.userId) === String(entity.id))) {
        alreadyExcluded += 1;
        continue;
      }
      excluded.push({
        userId: String(entity.id),
        username: entity.username || username,
        title: [entity.firstName, entity.lastName].filter(Boolean).join(" ") || `@${username}`,
      });
      added += 1;
    }
    await saveAiExcludedChats(excluded);
    return { added, alreadyExcluded };
  }

  async function availablePrivateTargets({ refresh = false } = {}) {
    if (!userClient) return [];
    if (
      !refresh &&
      personalTargetsCache &&
      Date.now() - personalTargetsCacheAt < 60_000
    ) return personalTargetsCache;
    const dialogs = await userClient.getDialogs({});
    const ownId = String(doc.userAccount?.id || ownerId);
    const targets = [];
    for (const dialog of dialogs) {
      const entity = dialog?.entity;
      if (
        !entity ||
        (!dialog.isUser && entity.className !== "User") ||
        entity.bot ||
        entity.deleted ||
        String(entity.id) === ownId
      ) continue;
      const peerId = String(await userClient.getPeerId(entity, true));
      if (peerId === ownId) continue;
      const title = dialog.title ||
        [entity.firstName, entity.lastName].filter(Boolean).join(" ") ||
        (entity.username ? `@${entity.username}` : "Shaxsiy chat");
      targets.push({ peerId, title, dialog });
    }
    personalTargetsCache = targets;
    personalTargetsCacheAt = Date.now();
    return personalTargetsCache;
  }

  const personalExcluded = () => new Set(Array.isArray(doc.personalExcluded) ? doc.personalExcluded : []);

  /** «Barchasiga» yuborishda chetlab o'tiladigan chatlarni tanlash tugmasi. */
  function personalExcludeRow() {
    if (!personalChatPickerUrl) return [];
    const count = personalExcluded().size;
    return [[{
      text: `🚫 Istisnolar${count ? ` (${count})` : ""}`,
      web_app: { url: `${personalChatPickerUrl}?mode=exclude` },
    }]];
  }

  async function showPersonalMenu(ctx) {
    if (!userClient) {
      await ctx.reply("Avval Akkaunt bo'limida shaxsiy Telegram akkauntingizni ulang.", {
        reply_markup: panelKeyboard(),
      });
      return;
    }
    await ctx.reply(
      `👤 SHAXSIY XABAR\n\n` +
        `Bir xabarni tanlangan chatlarga yoki barcha shaxsiy chatlarga yuborishingiz mumkin. Yuborishdan oldin xabar va qabul qiluvchilar soni tasdiqlanadi.` +
        (personalExcluded().size ? `\n\n🚫 Istisno: ${personalExcluded().size} kishi. «Barcha shaxsiy chatlarga» yuborishda ularga xabar bormaydi.` : ""),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "📨 Barcha shaxsiy chatlarga", callback_data: "userbot:personal-all", style: "primary" }],
            [{ text: "👥 Chatlarni tanlash", callback_data: "userbot:personal-select", style: "primary" }],
            ...personalExcludeRow(),
            ...(personalPlans().length
              ? [[{ text: `🕘 Rejalashtirilganlar (${personalPlans().length})`, callback_data: "userbot:personal-plans", style: "primary" }]]
              : []),
            [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function showPersonalChatPicker(ctx) {
    if (!personalChatPickerUrl) {
      await ctx.reply("Chat tanlash oynasini ochib bo'lmadi: Mini App uchun HTTPS manzil sozlanmagan.");
      return;
    }
    await ctx.reply(
      "Shaxsiy chatlarni alohida oynada tanlash uchun tugmani bosing.",
      {
        reply_markup: {
          inline_keyboard: [
            [{
              text: "👥 Chatlar ro'yxatini ochish",
              web_app: { url: personalChatPickerUrl },
              style: "primary",
            }],
            [{ text: "⬅️ Orqaga", callback_data: "userbot:personal" }],
          ],
        },
      },
    );
  }

  async function showPrivateTargets(ctx, requestedPage = 0) {
    if (!userClient) {
      await ctx.reply("Avval Akkaunt bo'limida shaxsiy Telegram akkauntingizni ulang.", {
        reply_markup: panelKeyboard(),
      });
      return;
    }
    const targets = await availablePrivateTargets();
    if (!targets.length) {
      await ctx.reply("Akkauntingizda tanlash uchun mavjud shaxsiy chat topilmadi.", {
        reply_markup: {
          inline_keyboard: [[{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }]],
        },
      });
      return;
    }
    const pageCount = Math.ceil(targets.length / PRIVATE_CHAT_PAGE_SIZE);
    const page = Math.max(0, Math.min(Number(requestedPage) || 0, pageCount - 1));
    const pageTargets = targets.slice(
      page * PRIVATE_CHAT_PAGE_SIZE,
      (page + 1) * PRIVATE_CHAT_PAGE_SIZE,
    );
    const rows = pageTargets.map((target) => [{
      text: `${selectedPersonalPeerIds.has(target.peerId) ? "✅" : "👤"} ${target.title.slice(0, 40)}`,
      callback_data: `userbot:personal-toggle:${target.peerId}:${page}`,
      style: "primary",
    }]);
    if (pageCount > 1) {
      rows.push([
        ...(page > 0
          ? [{ text: "⬅️ Oldingi", callback_data: `userbot:personal-page:${page - 1}` }]
          : []),
        { text: `${page + 1}/${pageCount}`, callback_data: "userbot:personal" },
        ...(page + 1 < pageCount
          ? [{ text: "Keyingi ➡️", callback_data: `userbot:personal-page:${page + 1}` }]
          : []),
      ]);
    }
    if (selectedPersonalPeerIds.size) {
      rows.push([{
        text: `📨 Tanlanganlarga yuborish (${selectedPersonalPeerIds.size})`,
        callback_data: "userbot:personal-compose",
        style: "success",
      }]);
    }
    rows.push([{
      text: `📨 Barchasiga yuborish (${targets.length})`,
      callback_data: "userbot:personal-all",
      style: "primary",
    }]);
    rows.push([{ text: "⬅️ Orqaga", callback_data: "userbot:personal" }]);
    await ctx.reply(
      `👤 SHAXSIY CHATLARNI TANLANG\n\n✅ bilan belgilangan chatlarga xabar yuboriladi. Guruhlar, kanallar, botlar va o'zingizning akkauntingiz chiqarib tashlangan.`,
      { reply_markup: { inline_keyboard: rows } },
    );
  }

  async function togglePrivateTarget(ctx, peerId, page) {
    const target = (await availablePrivateTargets()).find((item) => item.peerId === peerId);
    if (!target) {
      await ctx.reply("Bu shaxsiy chat akkauntingiz ro'yxatida topilmadi.");
      return;
    }
    if (selectedPersonalPeerIds.has(peerId)) selectedPersonalPeerIds.delete(peerId);
    else selectedPersonalPeerIds.add(peerId);
    await showPrivateTargets(ctx, page);
  }

  const PERSONAL_MESSAGE_HINT =
    "Endi yuboriladigan xabarni shu chatga yuboring: matn, rasm, video, fayl, albom yoki Telegramning yangi formatidagi xabar. " +
    "Premium emoji, formatlash va izohlar o'zgarmasdan boradi. Yuborishdan oldin ko'rib chiqib, alohida tasdiqlaysiz.";

  async function askPersonalMessage(reply, count, all) {
    const excluded = all ? personalExcluded().size : 0;
    await reply(
      `👥 Qabul qiluvchilar: ${count} ta shaxsiy chat${excluded ? ` (🚫 istisno: ${excluded} ta)` : ""}\n\n${PERSONAL_MESSAGE_HINT}`,
      {
        reply_markup: {
          inline_keyboard: [
            ...(all ? personalExcludeRow() : []),
            [{ text: "Bekor qilish", callback_data: "userbot:cancel-input", style: "danger" }],
          ],
        },
      },
    );
  }

  /** Akkaunt kontaktlari, yozishmasi yo'qlari ham. O'qib bo'lmasa, tanlash oynasi chatlar bilan ishlayveradi. */
  async function personalContacts() {
    try {
      const response = await userClient.invoke(new Api.contacts.GetContacts({ hash: BigInt(0) }));
      const ownId = String(doc.userAccount?.id || ownerId);
      const contacts = [];
      for (const entity of Array.isArray(response?.users) ? response.users : []) {
        if (entity?.className !== "User" || entity.bot || entity.deleted || String(entity.id) === ownId) continue;
        contacts.push({
          peerId: String(await userClient.getPeerId(entity, true)),
          title: [entity.firstName, entity.lastName].filter(Boolean).join(" ") ||
            (entity.username ? `@${entity.username}` : `Telegram ID ${entity.id}`),
        });
      }
      return contacts.sort((left, right) => left.title.localeCompare(right.title));
    } catch (error) {
      console.error(`User scheduler ${doc._id} kontaktlarni o'qiy olmadi:`, error?.errorMessage || error.message);
      return [];
    }
  }

  async function savePersonalExclusions(peerIds, targets) {
    const result = await Bots.updateOne({ _id: doc._id, ownerId }, { $set: { personalExcluded: peerIds } });
    if (result?.matchedCount !== 1) throw httpError("Istisnolarni saqlab bo'lmadi.", 500);
    doc.personalExcluded = peerIds;
    const reply = (text, extra) => bot.sendMessage(ownerId, text, extra);
    const mode = inputModes.get(ownerId);
    const included = targets.map((target) => target.peerId).filter((peerId) => !peerIds.includes(peerId));
    if (mode?.type === "personal-message" && mode.all && included.length) {
      mode.peerIds = included;
      await askPersonalMessage(reply, included.length, true);
      return;
    }
    if (mode?.type === "personal-message" && mode.all) inputModes.delete(ownerId);
    await reply(
      `🚫 Istisno: ${peerIds.length} kishi.\n«Barcha shaxsiy chatlarga» yuborilsa, xabar ${included.length} ta chatga boradi.`,
      { reply_markup: { inline_keyboard: [[{ text: "✉️ Shaxsiydan xabar", callback_data: "userbot:personal", style: "primary" }]] } },
    );
  }

  /** Yuboriladigan xabar tayyor: aynan qanday ketishini ko'rsatib, tasdiq so'raydi. */
  async function preparePersonalMessage(ctx, mode, messages) {
    const [first] = messages;
    const text = messages.length === 1 && typeof first.text === "string" ? first.text : "";
    const ids = await findSourceIds(messages);
    if (inputModes.get(ownerId) !== mode) return; // qidirilayotganda bekor qilingan
    if (!ids && !text.trim()) {
      const otherAccount = doc.userAccount?.id && String(doc.userAccount.id) !== String(ownerId);
      await ctx.reply(otherAccount
        ? "Bu xabarni o'zgarmasdan yuborish uchun uni ulangan akkauntning o'zidan shu botga yuboring. Hozir boshqa akkauntdan yozyapsiz; bunda faqat matn yuborsa bo'ladi."
        : "Bu xabarni akkauntingizdan aniq topib bo'lmadi, shuning uchun yuborilmaydi. Uni qayta yuboring.");
      return;
    }
    if (!ids && text.length > 4096) {
      await ctx.reply("Xabar 4096 belgidan oshmasin. Qisqartirib qayta yuboring.");
      return;
    }
    const { peerIds } = mode;
    const captioned = messages.find((message) => message.caption) || first;
    const shown = text || captioned.caption || "";
    const rawEntities = captioned.entities || captioned.caption_entities || [];
    const description = messages.length > 1 ? `albom, ${messages.length} ta` : describeTelegramMessage(first);
    inputModes.delete(ownerId);
    pendingPersonalSend = {
      peerIds,
      all: mode.all === true,
      text: shown,
      description,
      source: ids ? { ids, forwarded: isForwardedFromAnotherUser(first) } : null,
      missing: 0,
      rawEntities,
    };
    const heading = `📨 XABAR KO'RINISHI\n\nQabul qiluvchilar: ${peerIds.length} ta shaxsiy chat\n\n`;
    let preview = shown.length > 300 ? `${shown.slice(0, 300)}…` : shown;
    // Formatlash va premium emojilar ko'rinishda ham yuboriladigan xabardagidek chiqadi.
    let previewEntities = rawEntities
      .filter((entity) => entity.offset + entity.length <= Math.min(shown.length, 300))
      .map((entity) => ({ ...entity, offset: entity.offset + heading.length }));
    if (description !== "matn") {
      preview = `⬆️ Yuqoridagi xabar (${description}) o'zgarmasdan yuboriladi.`;
      previewEntities = [];
      const messageIds = messages.map((message) => message.message_id);
      await bot.api(messageIds.length > 1 ? "copyMessages" : "copyMessage", {
        chat_id: ownerId,
        from_chat_id: ownerId,
        ...(messageIds.length > 1 ? { message_ids: messageIds } : { message_id: messageIds[0] }),
      }).catch((error) => {
        console.error(`User scheduler ${doc._id} shaxsiy xabarni ko'rsata olmadi:`, error.message);
        preview = `Siz yuborgan xabar (${description}) o'zgarmasdan yuboriladi.`;
      });
    }
    await ctx.reply(
      `${heading}${preview}\n\nBitta xabar har bir tanlangan chatga ketma-ket yuboriladi.`,
      {
        ...(previewEntities.length ? { entities: previewEntities } : {}),
        reply_markup: {
          inline_keyboard: [
            [{ text: "✅ Tasdiqlash va yuborish", callback_data: "userbot:personal-send", style: "success" }],
            ...(AiKeys ? [[{ text: "🕘 Keyinroq yuborish", callback_data: "userbot:personal-later", style: "primary" }]] : []),
            [{ text: "❌ Bekor qilish", callback_data: "userbot:personal-send-cancel", style: "danger" }],
          ],
        },
      },
    );
  }

  /** Xabarni o'zgarmasdan yuboradigan funksiya; manba o'chirilgan bo'lsa, oddiy matn qayta teriladi. */
  async function personalSender(message) {
    const { source, text } = message;
    if (source) {
      const peer = await getSourceBotPeer();
      const found = await userClient.getMessages(peer, { ids: source.ids });
      const exists = source.ids.every((id) =>
        (Array.isArray(found) ? found : []).some((item) => item?.id === id && item.className !== "MessageEmpty"));
      if (exists) {
        const params = { messages: source.ids, fromPeer: peer };
        return async (dialog) => {
          const sent = source.forwarded
            ? await userClient.forwardMessages(dialog, params)
            : await userClient.copyMessages(dialog, params);
          if (!Array.isArray(sent) || sent.length !== source.ids.length || sent.some((item) => !item)) {
            throw new Error("Telegram xabar yuborilganini tasdiqlamadi.");
          }
          return sent;
        };
      }
      if ((message.description || "matn") !== "matn" || !text) return null;
    }
    const formattingEntities = convertFormattingEntities(message.rawEntities);
    return (dialog) => userClient.sendMessage(dialog, { message: text, formattingEntities });
  }

  async function promptPersonalMessage(ctx, requestedPeerIds, availableTargets = null, all = false) {
    if (!userClient) {
      await ctx.reply("Avval Akkaunt bo'limida shaxsiy Telegram akkauntingizni ulang.");
      return;
    }
    if (!requestedPeerIds.length) {
      await ctx.reply("Avval yuboriladigan shaxsiy chatlarni tanlang.");
      return;
    }
    const targets = availableTargets || await availablePrivateTargets({ refresh: true });
    const targetsById = new Map(targets.map((target) => [target.peerId, target]));
    const peerIds = [...new Set(requestedPeerIds)].filter((peerId) => targetsById.has(peerId));
    if (!peerIds.length || peerIds.length !== new Set(requestedPeerIds).size) {
      selectedPersonalPeerIds.clear();
      await ctx.reply("Tanlangan shaxsiy chatlardan ayrimlari endi mavjud emas. Chatlar ro'yxatini yangilang.");
      await showPersonalMenu(ctx);
      return;
    }
    inputModes.set(ownerId, {
      type: "personal-message",
      peerIds,
      all,
      titles: peerIds.map((peerId) => targetsById.get(peerId).title),
    });
    await askPersonalMessage((text, extra) => ctx.reply(text, extra), peerIds.length, all);
  }

  async function confirmPersonalSend(ctx) {
    if (sendingPersonalMessage) {
      await ctx.reply("Shaxsiy xabarlar hozir yuborilmoqda. Tugashini kuting.");
      return;
    }
    if (!pendingPersonalSend) {
      await ctx.reply("Tasdiqlash uchun kutilayotgan shaxsiy xabar topilmadi.");
      return;
    }
    if (!userClient) {
      pendingPersonalSend = null;
      await ctx.reply("Telegram akkaunt ulanmagan. Akkaunt bo'limidan qayta ulang.");
      return;
    }

    const message = pendingPersonalSend;
    pendingPersonalSend = null;
    selectedPersonalPeerIds.clear();
    await sendPersonalMessage(message, () => ctx.reply("Shaxsiy xabarlarni yuborish boshlandi."));
  }

  /** prepare tugagach, xabarlar fonda yuboriladi; prepare xato bersa, hech narsa yuborilmaydi. */
  async function sendPersonalMessage(message, prepare) {
    sendingPersonalMessage = true;
    let completePersonalSend;
    personalSendCompletion = new Promise((resolve) => {
      completePersonalSend = resolve;
    });
    try {
      await prepare();
    } catch (error) {
      sendingPersonalMessage = false;
      personalSendCompletion = null;
      completePersonalSend();
      throw error;
    }

    void (async () => {
      let sent = 0;
      let failed = 0;
      const failures = [];
      let notAttempted = 0;
      try {
        const targets = await availablePrivateTargets({ refresh: true });
        const targetsById = new Map(targets.map((target) => [target.peerId, target]));
        // Istisno reja tuzilgandan keyin qo'shilgan bo'lsa ham hisobga olinadi.
        const excluded = message.all ? personalExcluded() : new Set();
        const recipients = message.peerIds
          .filter((peerId) => !excluded.has(peerId))
          .map((peerId) => targetsById.get(peerId))
          .filter(Boolean);
        notAttempted = (Number(message.missing) || 0) + message.peerIds.length - recipients.length;
        if (!recipients.length) {
          await notifyOwner("Tanlangan shaxsiy chatlar endi mavjud emas. Yuborish bekor qilindi.");
          return;
        }

        const send = await personalSender(message);
        if (!send) {
          await notifyOwner("Shaxsiy xabar yuborilmadi: manba xabar bot chatidan o'chirilgan. Xabarni qayta yuboring.");
          return;
        }

        for (let index = 0; index < recipients.length; index++) {
          if (index > 0) {
            await new Promise((resolve) => setTimeout(resolve, TARGET_SEND_DELAY_MS));
          }
          const target = recipients[index];
          try {
            await sendAsBot(target.dialog.entity?.id ?? target.peerId, () => send(target.dialog));
            sent++;
            stats.add("sent");
          } catch (error) {
            failed++;
            const detail = formatTargetFailure(target, error);
            stats.addFailure(
              { id: target.peerId, title: target.title },
              error?.errorMessage || error?.message || "Noma'lum xato",
            );
            if (failures.length < 3) failures.push(detail);
            console.error(
              `User scheduler ${doc._id} shaxsiy chat ${target.peerId} ga xabar yubora olmadi:`,
              error?.errorMessage || error?.message || error?.name || "Noma'lum xato",
            );
            if (/FLOOD_WAIT|SLOWMODE_WAIT|TOO_MANY_REQUESTS/i.test(detail)) {
              notAttempted += recipients.length - index - 1;
              break;
            }
          }
        }
        await notifyOwner(
          `Shaxsiy xabar yuborish yakunlandi.\n✅ Yuborildi: ${sent}\n❌ Xato: ${failed}\n⏭ O'tkazib yuborildi: ${notAttempted}` +
            (failures.length ? `\n\nXato tafsilotlari:\n${failures.join("\n")}` : ""),
          { reply_markup: panelKeyboard() },
        );
      } catch (error) {
        console.error(`User scheduler ${doc._id} shaxsiy xabar yuborish jarayoni xatolandi:`, error.message);
        await notifyOwner("Shaxsiy xabar yuborishda xatolik yuz berdi. Akkaunt holatini tekshiring.");
      } finally {
        sendingPersonalMessage = false;
        completePersonalSend();
        personalSendCompletion = null;
      }
    })();
  }

  async function deletePersonalPlan(id) {
    await Bots.updateOne({ _id: doc._id, ownerId }, { $unset: { [`personalPlans.${id}`]: "" } });
    delete doc.personalPlans[id];
  }

  async function runDuePersonalPlan() {
    if (stopping || sendingPersonalMessage || !userClient) return;
    const plan = personalPlans().find(({ at }) => new Date(at).getTime() <= Date.now());
    if (!plan) return;
    const about = `${formatMoment(plan.at)} ga rejalashtirilgan shaxsiy xabar`;
    if (Date.now() - new Date(plan.at).getTime() > LATE_SEND_MS) {
      await deletePersonalPlan(plan.id);
      await notifyOwner(`⏰ ${about} yuborilmadi: bot o'sha payt ishlamayotgan edi. Kerak bo'lsa, qayta yuboring.`);
      return;
    }
    await sendPersonalMessage(
      { ...plan, missing: 0, rawEntities: plan.entities },
      async () => {
        // Avval o'chiriladi: server shu payt o'chib yonsa ham, odamlarga ikki marta ketmaydi.
        await deletePersonalPlan(plan.id);
        await notifyOwner(`🕘 ${about} yuborilmoqda: ${plan.peerIds.length} ta chat.`);
      },
    );
  }

  async function promptPersonalTime(ctx) {
    if (!pendingPersonalSend) {
      await ctx.reply("Kutilayotgan shaxsiy xabar topilmadi. Xabarni qayta yozing.");
      return;
    }
    if (personalPlans().length >= limits().plans) {
      throw new Error(`${tariffName()} tarifda ko'pi bilan ${limits().plans} ta xabarni rejalashtirish mumkin.`);
    }
    inputModes.set(ownerId, { type: "personal-time", message: pendingPersonalSend, turns: [] });
    pendingPersonalSend = null;
    await ctx.reply(`🕘 Qachon yuborilsin? Oddiy qilib yozing: ${ONCE_TIME_EXAMPLES}.\n/cancel — bekor qilish.`);
  }

  async function handlePersonalTime(ctx, mode, value) {
    const retry = `Vaqtni tushunmadim yoki u o'tib ketgan. Masalan: ${ONCE_TIME_EXAMPLES}.`;
    if (value.length > TIME_TALK_MAX_CHARS) {
      await ctx.reply(retry);
      return;
    }
    const turns = [...mode.turns, { role: "user", parts: [{ text: value }] }];
    const answer = await askTimeAi(ctx, turns, buildOnceTimePrompt());
    // AI o'ylayotganda foydalanuvchi bekor qilgan bo'lishi mumkin.
    if (!answer || inputModes.get(ownerId) !== mode) return;
    mode.turns = [...turns, { role: "model", parts: [{ text: JSON.stringify(answer) }] }].slice(-6);
    if (answer.action === "ask" && typeof answer.text === "string" && answer.text.trim()) {
      await ctx.reply(answer.text.trim().slice(0, 500));
      return;
    }
    const times = answer.action === "times" ? normalizeSendTimes({ dates: answer.dates }) : null;
    if (times?.dates.length !== 1) {
      await ctx.reply(retry);
      return;
    }
    const id = `p${crypto.randomBytes(4).toString("hex")}`;
    const { text, rawEntities, peerIds, all, source, description } = mode.message;
    const plan = { text, entities: rawEntities, peerIds, all, source, description, at: times.dates[0] };
    const result = await Bots.updateOne({ _id: doc._id, ownerId }, { $set: { [`personalPlans.${id}`]: plan } });
    if (result?.matchedCount !== 1) throw new Error("Rejani saqlab bo'lmadi. Qayta urinib ko'ring.");
    doc.personalPlans = { ...doc.personalPlans, [id]: plan };
    inputModes.delete(ownerId);
    selectedPersonalPeerIds.clear();
    startScheduler();
    await ctx.reply(
      `✅ Xabar rejalashtirildi.\n\n🕘 ${formatMoment(plan.at)} (Toshkent vaqti)\n👥 Qabul qiluvchilar: ${peerIds.length} ta shaxsiy chat\n\n` +
        "Bir marta yuboriladi." + (source ? " Yuborilguncha manba xabarni shu chatdan o'chirmang." : ""),
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "❌ Bekor qilish", callback_data: `userbot:personal-plan-cancel:${id}`, style: "danger" }],
            [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function showPersonalPlans(ctx) {
    const plans = personalPlans();
    await ctx.reply(
      `🕘 <b>REJALASHTIRILGAN SHAXSIY XABARLAR</b>\n\n` +
        (plans.length
          ? plans.map(({ at, peerIds, ...content }, index) =>
              `${index + 1}. <b>${formatMoment(at)}</b> · ${peerIds.length} ta chat\n${describeVariant({ messageRef: content })}`).join("\n\n")
          : "Hozircha rejalashtirilgan xabar yo'q."),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            ...plans.map(({ id, at }, index) => [{
              text: `❌ ${index + 1}. ${formatMoment(at)} — bekor qilish`,
              callback_data: `userbot:personal-plan-cancel:${id}`,
              style: "danger",
            }]),
            [{ text: "⬅️ Orqaga", callback_data: "userbot:personal" }],
          ],
        },
      },
    );
  }

  async function availableTargets(kind, client = userClient) {
    if (!client) return [];
    const dialogs = await client.getDialogs({ limit: DIALOG_LIMIT });
    const targets = [];
    for (const dialog of dialogs) {
      const dialogKind = getDialogKind(dialog);
      if (!dialogKind || (kind && dialogKind !== kind)) continue;
      const peerId = await client.getPeerId(dialog.entity, true);
      targets.push({
        peerId: String(peerId),
        title: dialog.title || dialog.entity.title || "Nomsiz chat",
        kind: dialogKind,
        joined: true,
        dialog,
      });
    }
    return targets;
  }

  async function resolveTarget(peerId) {
    const entity = await userClient.getEntity(peerId);
    if (!entity || entity.left || entity.kicked) return null;
    const kind = entity.broadcast
      ? "channels"
      : entity.megagroup || entity.className === "Chat"
        ? "groups"
        : null;
    if (!kind) return null;
    const resolvedPeerId = String(await userClient.getPeerId(entity, true));
    return {
      peerId: resolvedPeerId,
      title: entity.title || "Nomsiz chat",
      kind,
      joined: false,
      dialog: {
        entity,
        title: entity.title,
        isGroup: kind === "groups" && entity.className === "Chat",
        isChannel: entity.className === "Channel",
      },
    };
  }

  async function ensureTargetMembership(target) {
    if (!userClient || !target) return true;
    if (target.joined) return true;
    const entity = target.dialog?.entity || target.dialog;
    const canJoinDirectly =
      typeof userClient.joinChannel === "function" &&
      (
        entity?.className === "Channel" ||
        entity?.broadcast ||
        entity?.megagroup
      );
    if (!canJoinDirectly) return true;
    try {
      await userClient.joinChannel(entity);
      return true;
    } catch (error) {
      const code = error?.errorMessage || error?.message || "";
      if (/already|CHAT_INVITE_ALREADY|USER_ALREADY_PARTICIPANT/i.test(code)) return true;
      console.error(
        `User scheduler ${doc._id} ${target.peerId} chatiga avtomatik qo'shila olmadi: ${code}`,
      );
      return code || false;
    }
  }

  async function ensureRequiredSubscriptions() {
    if (!userClient) return { joined: 0, failed: [] };
    const requiredChannels = Array.isArray(doc.requiredChannels)
      ? doc.requiredChannels
      : doc.requiredChannel
        ? [{
            chatId: doc.requiredChannel,
            title: doc.requiredChannelTitle,
            link: doc.requiredChannelLink,
          }]
        : [];
    let joined = 0;
    const failed = [];
    for (const required of requiredChannels) {
      try {
        const privateInvite =
          typeof required.link === "string" &&
          (/t\.me\/\+(?:[^/?#]+)/i.test(required.link) ||
           /t\.me\/joinchat\//i.test(required.link));
        if (privateInvite && typeof userClient.importChatInvite === "function") {
          await userClient.importChatInvite(required.link);
          joined++;
          continue;
        }
        if (typeof userClient.joinChannel === "function") {
          const entity = await userClient.getEntity(required.chatId);
          await userClient.joinChannel(entity);
          joined++;
          continue;
        }
        failed.push(required.title || String(required.chatId));
      } catch (error) {
        const code = error?.errorMessage || error?.message || "";
        if (/already|CHAT_INVITE_ALREADY|USER_ALREADY_PARTICIPANT/i.test(code)) {
          joined++;
        } else {
          failed.push(required.title || String(required.chatId));
          console.error(
            `User scheduler ${doc._id} majburiy obuna ${required.title || required.chatId} ga qo‘shilmadi: ${code}`,
          );
        }
      }
    }
    return { joined, failed };
  }

  async function resolveSelectedTargets(selectedIds) {
    const targets = await availableTargets();
    const byId = new Map(targets.map((target) => [target.peerId, target]));
    const resolved = [];
    for (const id of selectedIds) {
      let target = byId.get(id);
      if (!target) target = await resolveTarget(id);
      if (target) resolved.push(target);
    }
    return resolved;
  }

  function clearChatShareRequests() {
    for (const request of chatShareRequests.values()) clearTimeout(request.timer);
    chatShareRequests.clear();
  }

  function makeChatShareButton(kind) {
    let requestId;
    do {
      requestId = crypto.randomInt(1, 0x7fffffff);
    } while (chatShareRequests.has(requestId));
    const timer = setTimeout(() => chatShareRequests.delete(requestId), 10 * 60_000);
    timer.unref?.();
    chatShareRequests.set(requestId, { kind, timer, scheduleId: activeScheduleId });
    return {
      text: kind === "groups" ? "👥 Guruh tanlash" : "📢 Kanal tanlash",
      request_chat: {
        request_id: requestId,
        chat_is_channel: kind === "channels",
        request_title: true,
        request_username: true,
      },
    };
  }

  function chatPickerKeyboard() {
    clearChatShareRequests();
    return {
      keyboard: [
        [makeChatShareButton("groups"), makeChatShareButton("channels")],
        [{ text: "✅ Tanlov tugadi" }, { text: "Bekor qilish" }],
      ],
      resize_keyboard: true,
      input_field_placeholder: "Guruh yoki kanalni tanlang",
    };
  }

  function isValidMessageRef(messageRef) {
    return (
      Array.isArray(messageRef?.messageIds) &&
      messageRef.messageIds.length > 0 &&
      messageRef.messageIds.every((id) => Number.isSafeInteger(id) && id > 0) &&
      (messageRef.mtprotoMessageIds == null ||
        (
          Array.isArray(messageRef.mtprotoMessageIds) &&
          messageRef.mtprotoMessageIds.length === messageRef.messageIds.length &&
          messageRef.mtprotoMessageIds.every((id) => Number.isSafeInteger(id) && id > 0)
        )) &&
      typeof messageRef.forwarded === "boolean"
    );
  }

  function hasScheduleMessage(schedule) {
    return isValidMessageRef(schedule.messageRef) ||
      (typeof schedule.message === "string" && Boolean(schedule.message.trim()));
  }

  function describeTelegramMessage(message) {
    if (message.text) return "matn";
    if (message.photo) return "rasm";
    if (message.video) return "video";
    if (message.animation) return "animatsiya";
    if (message.document) return "fayl";
    if (message.audio) return "audio";
    if (message.voice) return "ovozli xabar";
    if (message.video_note) return "video xabar";
    if (message.sticker) return "stiker";
    if (message.location) return "joylashuv";
    if (message.venue) return "joy";
    if (message.contact) return "kontakt";
    if (message.poll) return "so'rovnoma";
    if (message.rich_message) return "formatlangan xabar";
    return "xabar";
  }

  function convertFormattingEntities(entities) {
    if (!Array.isArray(entities)) return [];
    const converted = [];
    for (const entity of entities) {
      if (!entity || !Number.isInteger(entity.offset) || !Number.isInteger(entity.length)) continue;
      const params = { offset: entity.offset, length: entity.length };
      let convertedEntity;
      switch (entity.type) {
        case "bold":
          convertedEntity = new Api.MessageEntityBold(params);
          break;
        case "italic":
          convertedEntity = new Api.MessageEntityItalic(params);
          break;
        case "underline":
          convertedEntity = new Api.MessageEntityUnderline(params);
          break;
        case "strikethrough":
          convertedEntity = new Api.MessageEntityStrike(params);
          break;
        case "code":
          convertedEntity = new Api.MessageEntityCode(params);
          break;
        case "pre":
          convertedEntity = new Api.MessageEntityPre({ ...params, language: entity.language || "" });
          break;
        case "text_link":
          convertedEntity = new Api.MessageEntityTextUrl({ ...params, url: entity.url || "" });
          break;
        case "text_mention":
          convertedEntity = new Api.MessageEntityMentionName({
            ...params,
            userId: entity.user?.id,
          });
          break;
        case "custom_emoji": {
          const documentId = String(entity.custom_emoji_id || "");
          if (!/^[1-9]\d*$/.test(documentId)) continue;
          convertedEntity = new Api.MessageEntityCustomEmoji({
            ...params,
            documentId: BigInt(documentId),
          });
          break;
        }
        case "spoiler":
          convertedEntity = new Api.MessageEntitySpoiler(params);
          break;
        default:
          continue;
      }
      converted.push(convertedEntity);
    }
    return converted;
  }

  function convertReplyMarkup(replyMarkup) {
    if (!Array.isArray(replyMarkup?.inline_keyboard)) return undefined;
    const rows = replyMarkup.inline_keyboard.map((row) =>
      row.map((button) => {
        if (button.url) {
          return new Api.KeyboardButtonUrl({ text: button.text, url: button.url });
        }
        if (button.callback_data) {
          return new Api.KeyboardButtonCallback({
            text: button.text,
            data: Buffer.from(button.callback_data, "utf8"),
          });
        }
        return null;
      }).filter(Boolean),
    ).filter((row) => row.length);
    return rows.length ? rows : undefined;
  }

  function buildAutoFooter() {
    return doc.premium || !limits().ad ? "" : makeAutoFooter(footerUsername);
  }

  async function refreshFooterUsername() {
    try {
      const botInfo = await bot.api("getMe");
      const liveUsername = String(botInfo?.username || "").replace(/^@/, "");
      if (liveUsername) footerUsername = liveUsername;
    } catch (error) {
      console.error(`User scheduler ${doc._id} bot username aniqlanmadi:`, error.message);
    }
    return footerUsername;
  }

  function appendAutoFooter(text) {
    const footer = buildAutoFooter();
    if (!footer) return { text: text || "", entities: [] };
    const base = String(text || "");
    const separator = base.endsWith("\n\n")
      ? ""
      : base.endsWith("\n")
        ? "\n"
        : "\n\n";
    const footerWithSeparator = `${separator}${footer.replace(/^\n\n/, "")}`;
    const result = `${base}${footerWithSeparator}`;
    const mentionIndex = result.indexOf("@", base.length);
    const mentionText = footerUsername ? `@${footerUsername}` : "";
    const entities = [];
    if (mentionText && mentionIndex >= 0) {
      entities.push(new Api.MessageEntityMention({
        offset: mentionIndex,
        length: mentionText.length,
      }));
    }
    return { text: result, entities };
  }

  function buildTextSendParams(text, messageRef) {
    const originalEntities = convertFormattingEntities(messageRef?.entities);
    const appended = appendAutoFooter(text);
    const originalText = String(text || "").trimEnd();
    const footerEntities = appended.entities.map((entity) => {
      if (entity.offset >= originalText.length) return entity;
      return entity;
    });
    const entities = [
      ...originalEntities,
      ...footerEntities,
    ].sort((left, right) => left.offset - right.offset);
    const buttons = convertReplyMarkup(messageRef?.replyMarkup);
    return {
      message: appended.text,
      formattingEntities: entities,
      ...(buttons ? { buttons } : {}),
    };
  }

  function isForwardedFromAnotherUser(message) {
    const origin = message.forward_origin;
    const fromUserId = origin?.type === "user"
      ? origin.sender_user?.id
      : message.forward_from?.id;
    const hasForwardOrigin = Boolean(
      origin ||
      message.forward_from ||
      message.forward_from_chat ||
      message.forward_sender_name ||
      message.forward_date,
    );
    return hasForwardOrigin && String(fromUserId || "") !== String(ownerId);
  }

  async function getSourceBotPeer() {
    if (!sourceBotPeer) {
      if (!userClient || !doc.username) {
        throw new Error("User Bot suhbatini Telegram akkauntingizdan topib bo'lmadi.");
      }
      sourceBotPeer = await userClient.getEntity(String(doc.username).replace(/^@/, ""));
      attachMtprotoSourceListener();
      attachMtprotoAiListener();
    }
    return sourceBotPeer;
  }

  /**
   * Botga yuborilgan xabarlarning akkaunt tomonidagi ID'lari. Bot API raqami boshqa bo'ladi,
   * shuning uchun aynan o'sha xabar vaqti va matni bo'yicha topiladi. Ishonch bo'lmasa null:
   * begona xabar yuborilib ketgandan ko'ra yuborilmagani yaxshi.
   */
  async function findSourceIds(messages) {
    if (typeof userClient?.getMessages !== "function") return null;
    const textOf = (message) => message.text ?? message.caption ?? null;
    for (const delay of SOURCE_LOOKUP_DELAYS_MS) {
      const client = userClient;
      if (!client) return null;
      let recent;
      try {
        recent = await client.getMessages(await getSourceBotPeer(), { limit: 50 });
      } catch (error) {
        console.error(`User scheduler ${doc._id} manba xabarini topa olmadi:`, error?.errorMessage || error.message);
        return null;
      }
      const own = [...(Array.isArray(recent) ? recent : [])]
        .filter((item) => item?.out && Number.isSafeInteger(item.id) && item.id > 0)
        .sort((left, right) => left.id - right.id);
      if (messages.length > 1) {
        const albums = new Map();
        for (const item of own.filter((entry) => entry.groupedId != null)) {
          const key = String(item.groupedId);
          albums.set(key, [...(albums.get(key) || []), item]);
        }
        const matches = [...albums.values()].filter((album) =>
          album.length === messages.length && album.every((item, index) =>
            item.date === messages[index].date && (item.message || "") === (textOf(messages[index]) || "")));
        if (matches.length === 1) return matches[0].map((item) => item.id);
      } else {
        const [message] = messages;
        const text = textOf(message);
        const isMedia = MEDIA_FIELDS.some((field) => message[field]);
        const matches = own.filter((item) =>
          item.date === message.date && item.groupedId == null &&
          (text === null || (item.message || "") === text) &&
          (!isMedia || Boolean(item.media)));
        if (matches.length === 1) return [matches[0].id];
        if (matches.length > 1) return null;
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    return null;
  }

  function attachMtprotoSourceListener() {
    if (!userClient || sourceListenerClient === userClient || typeof userClient.addEventHandler !== "function") return;
    sourceListenerClient = userClient;
    userClient.addEventHandler((event) => {
      try {
        const message = event?.message;
        if (!message?.out || !Number.isSafeInteger(message.id) || message.id < 1) return;
        if (typeof event.isPrivate === "boolean" && !event.isPrivate) return;
        void pauseAiAfterManualReply(message);
        // Faqat shu bot bilan suhbatdagi xabarlar manba bo'la oladi.
        const peerUserId = message.peerId?.userId;
        if (sourceBotPeer?.id != null && peerUserId != null && String(peerUserId) !== String(sourceBotPeer.id)) return;
        const text = typeof message.text === "string"
          ? message.text
          : typeof message.message === "string"
            ? message.message
            : typeof message.caption === "string"
              ? message.caption
              : "";
        const mediaClassName = message.media?.className || "";
        const description = mediaClassName.includes("Photo")
          ? "rasm"
          : mediaClassName.includes("Video")
            ? "video"
            : mediaClassName.includes("Document")
              ? "fayl"
              : text
                ? "matn"
                : "xabar";
        const signature = `${description}:${text.slice(0, 512)}`;
        const refs = mtprotoMessageRefs.get(signature) || [];
        refs.push({ id: message.id, timestamp: Date.now() });
        while (refs.length > 20) refs.shift();
        mtprotoMessageRefs.set(signature, refs);
        const mtprotoIdKey = `id:${message.id}`;
        mtprotoMessageRefs.set(mtprotoIdKey, [{ id: message.id, timestamp: Date.now() }]);
        if (mtprotoMessageRefs.size > 200) {
          // 10 daqiqadan eski yozuvlar endi ishlatilmaydi — xotira cheksiz o'smasin.
          const cutoff = Date.now() - 10 * 60_000;
          for (const [key, entries] of mtprotoMessageRefs) {
            const fresh = entries.filter((entry) => entry.timestamp > cutoff);
            if (fresh.length) mtprotoMessageRefs.set(key, fresh);
            else mtprotoMessageRefs.delete(key);
          }
        }
      } catch (error) {
        console.error(`User scheduler ${doc._id} MTProto xabarini kuzatib bo'lmadi:`, error.message);
      }
    }, new NewMessage({ outgoing: true }));
  }

  const aiPauseMinutes = () =>
    AI_PAUSE_OPTIONS.includes(doc.aiPauseMinutes) ? doc.aiPauseMinutes : AI_PAUSE_DEFAULT;

  /** Bot yuborgan xabarni belgilab qo'yadi, aks holda u egasi yozgan javobdek ko'rinardi. */
  async function sendAsBot(chatId, send) {
    const key = String(chatId);
    // Yuborish ro'yxatga olingandan keyin boshlanadi: hodisa undan oldin kela olmaydi.
    const request = Promise.resolve().then(send);
    const settled = request.then((result) => {
      for (const message of [result].flat()) {
        if (message?.id == null) continue;
        ownMessageIds.add(String(message.id));
        if (ownMessageIds.size > 500) ownMessageIds.delete(ownMessageIds.values().next().value);
      }
    }, () => {});
    ownSends.set(key, settled);
    try {
      return await request;
    } finally {
      await settled;
      if (ownSends.get(key) === settled) ownSends.delete(key);
    }
  }

  /** Egasi suhbatga o'zi yozsa, AI shu chatda belgilangan vaqt jim turadi. */
  async function pauseAiAfterManualReply(message) {
    const chatId = String(message.peerId?.userId ?? "");
    const minutes = aiPauseMinutes();
    if (!chatId || !minutes || chatId === String(doc.userAccount?.id || ownerId)) return;
    // Bot hozir yozayotgan bo'lsa, uning xabar ID'si ma'lum bo'lishini kutamiz.
    await ownSends.get(chatId);
    if (ownMessageIds.has(String(message.id))) return;
    pausedAiChats.delete(chatId);
    pausedAiChats.set(chatId, Date.now() + minutes * 60_000);
    if (pausedAiChats.size > 1_000) pausedAiChats.delete(pausedAiChats.keys().next().value);
    dropAiBatch(chatId);
  }

  const isAiPaused = (chatId) => (pausedAiChats.get(chatId) || 0) > Date.now();

  function dropAiBatch(chatId) {
    const batch = aiBatches.get(chatId);
    if (!batch) return;
    clearTimeout(batch.timer);
    batch.items = [];
    if (!batch.running) aiBatches.delete(chatId);
  }

  function resetAiState() {
    for (const chatId of [...aiBatches.keys()]) dropAiBatch(chatId);
    pausedAiChats.clear();
    leadNotices.clear();
    clearTimeout(aiAccessTimer);
    aiAccessTimer = null;
  }

  /** Ketma-ket kelgan xabarlar yig'iladi: hech biri tushib qolmaydi va bitta javob beriladi. */
  function queueAiMessage(chatId, item, event, contact) {
    const batch = aiBatches.get(chatId) || { items: [], timer: null, running: false, since: 0 };
    aiBatches.set(chatId, batch);
    if (!batch.items.length) batch.since = Date.now();
    batch.items.push(item);
    batch.event = event;
    batch.contact = contact;
    if (!batch.running) armAiBatch(chatId, batch);
  }

  function armAiBatch(chatId, batch) {
    clearTimeout(batch.timer);
    const maxWait = batch.since + AI_BATCH_MAX_WAIT_MS - Date.now();
    batch.timer = setTimeout(() => void flushAiBatch(chatId, batch), Math.max(0, Math.min(aiBatchDelayMs, maxWait)));
    batch.timer.unref?.();
  }

  async function flushAiBatch(chatId, batch) {
    const items = batch.items.sort((left, right) => (left.id || 0) - (right.id || 0));
    batch.items = [];
    batch.running = true;
    try {
      await replyToMtprotoMessage(batch.event, items, batch.contact);
    } catch (error) {
      console.error(`User scheduler ${doc._id} kiruvchi AI xabarini qaytara olmadi:`, error.message);
    } finally {
      batch.running = false;
      if (batch.items.length) armAiBatch(chatId, batch);
      else if (aiBatches.get(chatId) === batch) aiBatches.delete(chatId);
    }
  }

  /** AI ruxsati tugaydigan vaqt: Premium yoki sinov, qaysi biri kech bo'lsa. */
  function aiAccessEndsAt() {
    const times = [doc.premiumUntil, doc.aiTrialUntil]
      .map((value) => (value ? new Date(value).getTime() : NaN))
      .filter(Number.isFinite);
    return times.length ? new Date(Math.max(...times)) : null;
  }

  function aiStatusText() {
    if (doc.aiEnabled === false) return "o‘chirilgan";
    const quiet = isAiWorkingTime(doc.aiHours) ? "" : ", hozir jim (ish vaqti sozlamasi)";
    if (doc.premium) return `yoqilgan${quiet}`;
    const endsAt = aiAccessEndsAt();
    if (!endsAt) {
      const { trialHours } = tariffLimits().free;
      return trialHours
        ? `yoqilgan (${trialHours} soatlik sinov birinchi xabardan boshlanadi)`
        : "to‘xtagan (Premium kerak)";
    }
    const minutes = Math.ceil((endsAt.getTime() - Date.now()) / 60_000);
    if (minutes <= 0) return "to‘xtagan, muddat tugagan (Premium kerak)";
    return `yoqilgan (sinov: ${minutes >= 60 ? `${Math.floor(minutes / 60)} soat` : `${minutes} daqiqa`} qoldi)${quiet}`;
  }

  /** Muddat tugaganini egasiga har bir muddat uchun faqat bir marta aytadi. */
  async function notifyAiEnded() {
    const endsAt = aiAccessEndsAt();
    if (doc.aiEnabled === false || !endsAt || endsAt > new Date()) return;
    const key = endsAt.toISOString();
    if (doc.aiEndNotifiedFor === key) return;
    doc.aiEndNotifiedFor = key;
    await Bots.updateOne({}, { $set: { aiEndNotifiedFor: key } });
    await notifyOwner(
      "⌛ AI agent to'xtadi: sinov yoki Premium muddati tugadi.\n\n" +
        "Endi shaxsiy xabarlarga avtomatik javob berilmaydi. Davom ettirish uchun Premium oling.",
      { reply_markup: { inline_keyboard: [[{ text: "⭐ Premium tarif", callback_data: "premium:show", style: "success" }]] } },
    );
  }

  function watchAiAccess() {
    clearTimeout(aiAccessTimer);
    aiAccessTimer = null;
    const endsAt = aiAccessEndsAt();
    if (!AiKeys || !AiUsers || stopping || !userClient || !endsAt || endsAt <= new Date()) return;
    // Premium uzaytirilishi mumkin, shuning uchun muddat har safar qayta o'qiladi.
    aiAccessTimer = setTimeout(() => {
      if (aiAccessEndsAt() > new Date()) {
        watchAiAccess();
        return;
      }
      notifyAiEnded().catch((error) => {
        console.error(`User scheduler ${doc._id} AI muddati haqida xabar berolmadi:`, error.message);
      });
    }, Math.min(endsAt.getTime() - Date.now() + 1_000, 24 * HOUR_MS));
    aiAccessTimer.unref?.();
  }

  /** Telefon qoldirgan yoki buyurtma bermoqchi bo'lgan suhbatdosh haqida egasiga xabar beradi. */
  async function notifyLead(chatId, contact, { phones, summary, text }) {
    if (doc.aiLeadNotify === false) return;
    const previous = leadNotices.get(chatId) || { at: 0, phones: new Set() };
    const newPhones = phones.filter((phone) => !previous.phones.has(phone));
    if (!newPhones.length && (!summary || Date.now() - previous.at < LEAD_REPEAT_MS)) return;
    leadNotices.delete(chatId);
    leadNotices.set(chatId, { at: Date.now(), phones: new Set([...previous.phones, ...newPhones]) });
    if (leadNotices.size > 1_000) leadNotices.delete(leadNotices.keys().next().value);
    stats.add("leads");
    const name = [contact?.firstName, contact?.lastName].filter(Boolean).join(" ") || `ID ${chatId}`;
    const link = contact?.username ? `https://t.me/${contact.username}` : `tg://user?id=${chatId}`;
    await notifyOwner(
      `🔔 <b>Yangi mijoz</b>\n\n👤 <a href="${escapeHtml(link)}">${escapeHtml(name)}</a>` +
        (contact?.username ? ` (@${escapeHtml(contact.username)})` : "") +
        (newPhones.length ? `\n☎️ ${newPhones.map((phone) => `+${phone}`).join(", ")}` : "") +
        (summary ? `\n📝 ${escapeHtml(summary)}` : "") +
        (text ? `\n\n<blockquote>${escapeHtml(text.slice(0, 500))}</blockquote>` : ""),
      { parse_mode: "HTML" },
    );
  }

  function aiEnabledForSession() {
    if (!AiKeys || !AiUsers) return false;
    if (doc.aiEnabled === false) return null;
    const premiumUntil = doc.premiumUntil instanceof Date
      ? doc.premiumUntil
      : doc.premiumUntil
        ? new Date(doc.premiumUntil)
        : null;
    if (premiumUntil && premiumUntil > new Date()) return { reason: "premium" };

    let trialUntil = doc.aiTrialUntil instanceof Date
      ? doc.aiTrialUntil
      : doc.aiTrialUntil
        ? new Date(doc.aiTrialUntil)
        : null;
    if (!trialUntil) {
      const { trialHours } = tariffLimits().free;
      if (!trialHours) return null;
      trialUntil = new Date(Date.now() + trialHours * HOUR_MS);
      doc.aiTrialUntil = trialUntil;
      doc.aiTrialStartedAt = new Date();
      void Bots.updateOne(
        {},
        {
          $set: {
            aiTrialStartedAt: doc.aiTrialStartedAt,
            aiTrialUntil: trialUntil,
          },
        },
      ).catch((error) => {
        console.error(`User scheduler ${doc._id} AI sinovini saqlay olmadi:`, error.message);
      });
      watchAiAccess();
    }
    return trialUntil > new Date()
      ? { reason: "trial", trialUntil }
      : null;
  }

  async function downloadMtprotoAiMedia(message) {
    if (!userClient || typeof userClient.downloadMedia !== "function") return null;
    const voice = typeof message.voice === "object" ? message.voice : null;
    const video = typeof message.video === "object" ? message.video : null;
    const videoNote = typeof message.videoNote === "object" ? message.videoNote : null;
    const document = typeof message.document === "object" ? message.document : null;
    const photo = typeof message.photo === "object" ? message.photo : null;

    let kind = "";
    let mimeType = "";
    let declaredSize = 0;
    if (photo) {
      kind = "rasm";
      mimeType = "image/jpeg";
    } else if (voice) {
      kind = "ovozli xabar";
      mimeType = voice.mimeType || "audio/ogg";
      declaredSize = Number(voice.size) || 0;
    } else if (videoNote) {
      kind = "video xabari";
      mimeType = videoNote.mimeType || "video/mp4";
      declaredSize = Number(videoNote.size) || 0;
    } else if (video) {
      kind = "video";
      mimeType = video.mimeType || "video/mp4";
      declaredSize = Number(video.size) || 0;
    } else if (document) {
      kind = "fayl";
      mimeType = document.mimeType || "application/octet-stream";
      declaredSize = Number(document.size) || 0;
    }
    if (!kind) return null;

    const maxBytes = kind === "rasm"
      ? USERBOT_AI_PHOTO_MAX_BYTES
      : USERBOT_AI_MEDIA_MAX_BYTES;
    if (declaredSize > maxBytes) return null;

    try {
      const downloaded = await userClient.downloadMedia(message, {});
      if (!downloaded) return null;
      const buffer = typeof downloaded === "string"
        ? Buffer.from(downloaded)
        : Buffer.isBuffer(downloaded)
          ? downloaded
          : Buffer.from(downloaded);
      if (!buffer.length || buffer.length > maxBytes) return null;

      if (/^image\//i.test(mimeType) && kind !== "rasm") kind = "rasm";
      else if (/^audio\//i.test(mimeType)) kind = kind || "ovozli xabar";
      else if (/^video\//i.test(mimeType)) kind = kind || "video";
      return {
        kind,
        mimeType: mimeType || "application/octet-stream",
        data: buffer.toString("base64"),
      };
    } catch (error) {
      console.error(`User scheduler ${doc._id} AI media faylini yuklay olmadi:`, error.message);
      return null;
    }
  }

  const reportAiFailure = (kind, detail) => options.reportAiFailure?.(kind, detail);

  async function generateMtprotoAiAnswer(requestBody) {
    if (!AiKeys) return null;
    const keys = await AiKeys.find({ active: true }).toArray();
    const now = new Date();
    const available = keys
      .filter((key) => !key.cooldownUntil || new Date(key.cooldownUntil) <= now)
      .sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0));
    if (!available.length) {
      if (keys.length) throw new Error("Barcha Gemini API kalitlari vaqtincha cooldown’da.");
      reportAiFailure("no-keys", "Faol Gemini API kaliti yo‘q.");
      return null;
    }

    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" }).format(now);
    const errors = [];
    const body = JSON.stringify(requestBody);
    const hasMedia = requestBody.contents.some((item) => item.parts.some((part) => part.inlineData));
    const timeoutMs = hasMedia ? AI_MEDIA_TIMEOUT_MS : AI_TEXT_TIMEOUT_MS;
    for (const key of available) {
      let apiKey;
      try {
        apiKey = decryptSecret(key.keyEncrypted);
      } catch (error) {
        await AiKeys.updateOne({ _id: key._id }, {
          $set: { active: false, lastError: "Kalitni ochib bo‘lmadi" },
          $inc: { fails: 1 },
        });
        errors.push(error.message);
        continue;
      }

      let response;
      let data;
      try {
        response = await fetch(
          `${USERBOT_GEMINI_BASE_URL}/models/${USERBOT_GEMINI_MODEL}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        data = await response.json().catch((error) => {
          if (error.name === "TimeoutError" || error.name === "AbortError") throw error;
          return null;
        });
      } catch (error) {
        errors.push(`Tarmoq xatosi: ${error.message}`);
        continue;
      }
      const errorReason = String(data?.error?.message || "");
      const exhausted = response.status === 429 ||
        /RESOURCE_EXHAUSTED|rate limit|quota exceeded/i.test(errorReason);
      if (exhausted) {
        const retryAfter = response.headers?.get?.("retry-after");
        const bodyRetry = data?.error?.details
          ?.map((detail) => detail.retryDelay)
          .find((delay) => typeof delay === "string" && /^\d+(?:\.\d+)?s$/.test(delay));
        const headerRetryMs = retryAfter
          ? /^\d+(?:\.\d+)?$/.test(retryAfter)
            ? Number(retryAfter) * 1000
            : Date.parse(retryAfter) - Date.now()
          : 0;
        const retryMs = headerRetryMs > 0
          ? headerRetryMs
          : bodyRetry
            ? Number.parseFloat(bodyRetry) * 1000
            : 60_000;
        const retryUntil = new Date(Date.now() + Math.max(1000, retryMs));
        const reason = data?.error?.message || "Gemini quota/rate limit";
        await AiKeys.updateOne({ _id: key._id }, {
          $set: { cooldownUntil: retryUntil, lastError: String(reason).slice(0, 200) },
          $inc: { fails: 1 },
        });
        errors.push(reason);
        continue;
      }
      if (!response.ok) {
        const reason = data?.error?.message || `Gemini xatosi: HTTP ${response.status}`;
        const invalidKey = response.status === 401 ||
          /API_KEY_INVALID|invalid api key|api key not valid/i.test(reason);
        await AiKeys.updateOne({ _id: key._id }, {
          $set: {
            ...(invalidKey ? { active: false } : {}),
            lastError: String(reason).slice(0, 200),
          },
          $inc: { fails: 1 },
        });
        if (invalidKey) {
          reportAiFailure(`key:${key._id}`, `${key.mask || "Gemini kaliti"} yaroqsiz va o‘chirib qo‘yildi: ${reason}`);
          errors.push(reason);
          continue;
        }
        if (response.status >= 500) {
          errors.push(reason);
          continue;
        }
        throw new Error(reason);
      }

      const tokenCount = Number(data?.usageMetadata?.totalTokenCount) || 0;
      // Hisob-kitob javobni kuttirmaydi.
      void (async () => {
        await AiKeys.updateOne(
          { _id: key._id, usesDay: { $ne: today } },
          { $set: { usesDay: today, usesToday: 0, tokensToday: 0 } },
        );
        await AiKeys.updateOne({ _id: key._id }, {
          $set: {
            tokensDay: today,
            lastUsedAt: new Date(),
            cooldownUntil: null,
            lastError: null,
          },
          $inc: { uses: 1, tokens: tokenCount, usesToday: 1, tokensToday: tokenCount },
        });
      })().catch((error) => {
        console.error(`User scheduler ${doc._id} kalit statistikasini saqlay olmadi:`, error.message);
      });
      return data;
    }
    throw new Error(errors.join("; ") || "Barcha Gemini API kalitlari ishlamadi.");
  }

  // Yangi sessiyada suhbatdoshning access hash'i hali keshda bo'lmasligi mumkin;
  // dialoglarni yuklash uni keshga qo'shadi.
  async function resolveReplyPeer(client, peer) {
    if (typeof client.getInputEntity !== "function") return peer;
    try {
      return await client.getInputEntity(peer);
    } catch {
      await client.getDialogs({ limit: 100 });
      return client.getInputEntity(peer);
    }
  }

  /** Suhbatdosh javob tayyorlanayotganini darhol ko'radi. */
  async function showTyping(client, peer) {
    if (typeof client.invoke !== "function") return;
    await client.invoke(new Api.messages.SetTyping({ peer, action: new Api.SendMessageTypingAction() }));
  }

  /** items — bitta suhbatdoshdan ketma-ket kelgan xabarlar: { id, text, media }. */
  async function replyToMtprotoMessage(event, items, contact) {
    const client = userClient;
    if (!client || !items.length) return;
    const access = aiEnabledForSession();
    if (access === null) await notifyAiEnded();
    if (!access) return;
    const chatId = event?.message?.peerId?.userId ?? event?.chatId ?? event?.senderId;
    if (!chatId || isAiPaused(String(chatId))) return;
    const senderId = event?.message?.senderId ?? event?.senderId ?? chatId;
    // Tarix har bir ulangan akkaunt uchun alohida: bir odam ikki akkauntga yozsa,
    // suhbatlar aralashmasin.
    const accountId = doc.userAccount?.id || ownerId;
    const conversationId = `mtproto:${accountId}:${chatId}:${senderId}`;

    const text = items.map((item) => item.text).filter(Boolean).join("\n");
    const medias = [];
    let mediaSize = 0;
    for (const { media } of items) {
      if (!media) continue;
      mediaSize += media.data.length;
      if (medias.length && mediaSize > USERBOT_AI_MEDIA_MAX_BYTES) break;
      medias.push(media);
    }
    const kinds = medias.map((media) => media.kind).join(", ");
    // Telefon raqami AI ishlamay qolsa ham egasiga yetib borsin.
    const phones = findPhones(text);
    const reportLead = (details) => void notifyLead(String(chatId), contact, { ...details, text }).catch((error) => {
      console.error(`User scheduler ${doc._id} mijoz haqida xabar berolmadi:`, error.message);
    });
    if (phones.length) reportLead({ phones, summary: "" });

    // Manzil AI javobi bilan bir vaqtda aniqlanadi; xatosi yuborish paytida ko'riladi.
    const replyPeerReady = resolveReplyPeer(client, event.message.peerId || chatId);
    replyPeerReady.then((peer) => showTyping(client, peer)).catch(() => {});

    const user = (await AiUsers.findOne({ _id: conversationId })) || {};
    const history = Array.isArray(user.history) ? user.history.slice(-20) : [];
    const userParts = medias.map((media) => ({
      inlineData: {
        mimeType: media.mimeType,
        data: media.data,
      },
    }));
    userParts.push({
      text: text
        ? `${text}\n\n[Bu xabar ${kinds || "matn"} shaklida yuborildi.]`
        : `Bu ${kinds || "media"} xabarini ko'rib, qisqa va aniq tushuntir.`,
    });
    const contents = [
      ...history.map((item) => ({ role: item.role, parts: [{ text: item.text }] })),
      { role: "user", parts: userParts },
    ];
    const currentTashkentTime = formatTashkentDateTime();
    let data;
    try {
      data = await generateMtprotoAiAnswer({
        contents,
        systemInstruction: {
          parts: [{
            text: [
              "Sen foydalanuvchining shaxsiy Telegram yordamchisisan. Foydalanuvchi qaysi tilda yozsa, shu tilda qisqa, aniq va tabiiy javob ber.",
              `Joriy Toshkent vaqti: ${currentTashkentTime} (Asia/Tashkent, UTC+05:00).`,
              buildBusinessPrompt(doc.aiBusiness),
              doc.aiLeadNotify === false ? "" : LEAD_PROMPT,
              typeof doc.aiCensorship === "string" && doc.aiCensorship.trim()
                ? "Foydalanuvchi sensura va xavfsizlik sozlamasi:\n" + doc.aiCensorship.trim().slice(0, 4000)
                : "",
              "Vaqtga oid javoblarda joriy Toshkent vaqtiga tayan va 24 soatlik HH:mm formatidan foydalan. Sensura sozlamasi joriy vaqt yoki timezone ma'lumotini o'zgartirmaydi.",
            ].filter(Boolean).join("\n\n"),
          }],
        },
      });
    } catch (error) {
      reportAiFailure("unavailable", error.message);
      throw error;
    }
    if (!data) return;
    const { text: answer, lead } = extractLead((data?.candidates?.[0]?.content?.parts || [])
      .filter((part) => typeof part.text === "string" && !part.thought)
      .map((part) => part.text)
      .join(""));
    if (lead) reportLead({ phones: [], summary: lead });
    // Javob tayyorlanguncha akkaunt almashgan, AI o'chirilgan yoki egasi o'zi yozgan bo'lishi mumkin.
    if (!answer || userClient !== client || doc.aiEnabled === false || isAiPaused(String(chatId))) return;
    const replyPeer = await replyPeerReady;
    await sendAsBot(chatId, () => client.sendMessage(replyPeer, { message: answer }));
    stats.add("ai");
    const storedText = kinds ? `[${kinds}] ${text}`.trim() : text;
    await AiUsers.updateOne(
      { _id: conversationId },
      {
        $set: {
          history: [...history, { role: "user", text: storedText }, { role: "model", text: answer }].slice(-20),
          lastAt: new Date(),
        },
        $setOnInsert: { firstAt: new Date() },
      },
      { upsert: true },
    );
  }

  function attachMtprotoAiListener() {
    if (!userClient || aiListenerClient === userClient || typeof userClient.addEventHandler !== "function") return;
    aiListenerClient = userClient;
    watchAiAccess();
    userClient.addEventHandler((event) => {
      void (async () => {
        try {
          const message = event?.message;
          if (!message || message.out) return;
          const peerUserId = message.peerId?.userId
            ?? event?.chatId
            ?? event?.senderId;
          if (!peerUserId) return;
          if (message.peerId?.chatId || message.peerId?.channelId) return;
          if (event.isGroup === true || event.isChannel === true) return;
          const senderId = message.senderId
            ?? message.fromId?.userId
            ?? peerUserId;
          // Ulangan akkaunt bot egasinikidan boshqa bo'lishi mumkin: faqat
          // akkauntning o'z xabarlari o'tkazib yuboriladi.
          if (String(senderId) === String(doc.userAccount?.id || ownerId)) return;
          if (getAiExcludedChats().some((chat) =>
            String(chat.userId) === String(senderId) ||
            String(chat.userId) === String(peerUserId),
          )) return;
          if (event.sender?.bot === true || message.sender?.bot === true) return;
          const chatId = String(peerUserId);
          if (isAiPaused(chatId) || !isAiWorkingTime(doc.aiHours)) return;
          let sender = event.sender || message.sender || null;
          // Yuboruvchi hodisaning o'zida kelgan bo'lsa, Telegram'dan qayta so'ralmaydi.
          if (!sender && typeof userClient.getEntity === "function") {
            try {
              sender = await userClient.getEntity(Number(senderId));
              if (sender?.bot === true) return;
            } catch {}
          }
          let text = typeof message.text === "string"
            ? message.text
            : typeof message.message === "string"
              ? message.message
              : typeof message.caption === "string"
                ? message.caption
                : "";
          if (text.trim().startsWith("/")) return;
          if (message.media?.className === "MessageMediaContact" && message.media.phoneNumber) {
            const { firstName, lastName, phoneNumber } = message.media;
            text = `Kontakt: ${[firstName, lastName].filter(Boolean).join(" ")} +${String(phoneNumber).replace(/\D/g, "")}`;
          }
          const media = await downloadMtprotoAiMedia(message);
          if (!text.trim() && !media) return;
          queueAiMessage(chatId, { id: message.id, text: text.trim(), media }, event, sender);
        } catch (error) {
          console.error(`User scheduler ${doc._id} kiruvchi AI xabarini qaytara olmadi:`, error.message);
        }
      })();
    }, new NewMessage({ incoming: true }));
  }

  function findMtprotoMessageId(message) {
    const text = typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : "";
    const description = describeTelegramMessage(message);
    const signature = `${description}:${text.slice(0, 512)}`;
    const exactRefs = mtprotoMessageRefs.get(signature);
    if (exactRefs?.length) {
      const latest = exactRefs[exactRefs.length - 1];
      if (Date.now() - latest.timestamp <= 10 * 60_000) return latest.id;
    }
    const sameTypeRefs = [...mtprotoMessageRefs.entries()]
      .filter(([key]) => key.startsWith(`${description}:`))
      .flatMap(([, refs]) => refs)
      .filter((ref) => Date.now() - ref.timestamp <= 10 * 60_000)
      .sort((left, right) => right.timestamp - left.timestamp);
    return sameTypeRefs[0]?.id || null;
  }

  // Albom elementlari bir xil imzoga ega, shuning uchun ularni imzo bo'yicha
  // emas, bot suhbatidagi eng so'nggi N ta chiquvchi xabar sifatida olamiz.
  function findMtprotoAlbumIds(count) {
    const ids = [...mtprotoMessageRefs.entries()]
      .filter(([key]) => key.startsWith("id:"))
      .flatMap(([, refs]) => refs)
      .filter((ref) => Date.now() - ref.timestamp <= 10 * 60_000)
      .map((ref) => ref.id)
      .sort((left, right) => right - left)
      .slice(0, count)
      .sort((left, right) => left - right);
    return ids.length === count ? ids : null;
  }

  async function sendScheduledMessage(target, schedule) {
    await refreshFooterUsername();
    if (!isValidMessageRef(schedule.messageRef)) {
      await userClient.sendMessage(target, buildTextSendParams(schedule.message, {}));
      return;
    }
    if (
      schedule.messageRef.description === "matn" &&
      typeof schedule.messageRef.text === "string" &&
      schedule.messageRef.text
    ) {
      const sendParams = buildTextSendParams(schedule.messageRef.text, schedule.messageRef);
      await userClient.sendMessage(target, sendParams);
      return;
    }
    const sourcePeer = await getSourceBotPeer();
    const mtprotoIds = schedule.messageRef.mtprotoMessageIds;
    const messageIds = mtprotoIds
      ? mtprotoIds
      : schedule.messageRef.messageIds;
    let sourceMessages;
    if (typeof userClient.getMessages === "function") {
      try {
        sourceMessages = await userClient.getMessages(sourcePeer, {
          ids: messageIds,
        });
      } catch (error) {
        console.error(
          `User scheduler ${doc._id} manba xabarini tekshira olmadi:`,
          error?.message || error?.errorMessage || error?.name,
        );
        if (
          schedule.messageRef.description === "matn" &&
          typeof schedule.messageRef.text === "string" &&
          schedule.messageRef.text
        ) {
          await userClient.sendMessage(
            target,
            buildTextSendParams(schedule.messageRef.text, schedule.messageRef),
          );
          return;
        }
        throw error;
      }
      const validIds = sourceMessages
        .filter((message) => message && Number.isSafeInteger(message.id))
        .map((message) => message.id);
      if (!validIds.length) {
        if (
          schedule.messageRef.description === "matn" &&
          schedule.messageRef.text
        ) {
          await userClient.sendMessage(
            target,
            buildTextSendParams(schedule.messageRef.text, schedule.messageRef),
          );
          return;
        }
        throw new Error(
          "Telegram botdagi manba xabari topilmadi. Xabarni qayta yuborib, jadvalni yangilang.",
        );
      }
      for (let index = 0; index < messageIds.length; index++) {
        if (!validIds.includes(messageIds[index])) {
          if (
            schedule.messageRef.description === "matn" &&
            schedule.messageRef.text
          ) {
            await userClient.sendMessage(
              target,
              buildTextSendParams(schedule.messageRef.text, schedule.messageRef),
            );
            return;
          }
          throw new Error(
            "Telegram botdagi manba xabarlardan biri mavjud emas. Xabarni qayta yuboring.",
          );
        }
      }
    }
    const params = {
      messages: messageIds,
      fromPeer: sourcePeer,
    };
    const sent = schedule.messageRef.forwarded
      ? await userClient.forwardMessages(target, params)
      : await userClient.copyMessages(target, params);
    if (Array.isArray(sent) && sent.length) {
      for (let sentIndex = 0; sentIndex < sent.length; sentIndex++) {
        const sentMessage = sent[sentIndex];
        if (!sentMessage) continue;
        const originalCaption =
          typeof sentMessage.message === "string"
            ? sentMessage.message
            : schedule.messageRef.text || "";
        const captionParams = buildTextSendParams(originalCaption, schedule.messageRef);
        try {
          await userClient.editMessage(target, {
            message: sentMessage,
            text: captionParams.message,
            formattingEntities: captionParams.formattingEntities,
            ...(captionParams.buttons ? { buttons: captionParams.buttons } : {}),
          });
        } catch (error) {
          const code = error?.errorMessage || error?.message || "";
          if (!/not modified|identical/i.test(code)) {
            console.error(
              `User scheduler ${doc._id} media/captionga bot reklamasini qo'shib bo'lmadi: ${code}`,
            );
            if (typeof sourceMessages?.length === "number" && typeof userClient.sendFile === "function") {
              try {
                if (sentMessage.id && typeof userClient.deleteMessages === "function") {
                  await userClient.deleteMessages(target, [sentMessage.id], { revoke: true });
                }
                const sourceMessage = sourceMessages[sentIndex] || sourceMessages[0];
                if (sourceMessage?.media) {
                  await userClient.sendFile(target, {
                    file: sourceMessage.media,
                    caption: captionParams.message,
                    formattingEntities: captionParams.formattingEntities,
                  });
                }
              } catch (fallbackError) {
                console.error(
                  `User scheduler ${doc._id} media/caption footer fallbacki ishlamadi:`,
                  fallbackError?.message || fallbackError?.errorMessage || fallbackError?.name,
                );
              }
            }
          }
        }
      }
    }
    if (
      !Array.isArray(sent) ||
      sent.length !== schedule.messageRef.messageIds.length ||
      sent.some((message) => !message)
    ) {
      throw new Error("Telegram barcha tanlangan xabarlarni yuborganini tasdiqlamadi.");
    }
  }

  async function handleSharedChat(ctx, shared) {
    const requestId = Number(shared.request_id);
    const request = chatShareRequests.get(requestId);
    if (!request) {
      await ctx.reply("Chat tanlash so'rovi eskirgan. Paneldan qayta tanlang.", {
        reply_markup: { remove_keyboard: true },
      });
      chatPickerActive = false;
      return;
    }
    clearChatShareRequests();
    if (!scheduleExists(request.scheduleId)) {
      chatPickerActive = false;
      await ctx.reply("Bu jadval o'chirilgan. Paneldan qayta tanlang.", {
        reply_markup: { remove_keyboard: true },
      });
      return;
    }
    activeScheduleId = request.scheduleId;
    if (!userClient) {
      chatPickerActive = false;
      await ctx.reply("Avval shaxsiy Telegram akkauntingizni ulang.", {
        reply_markup: { remove_keyboard: true },
      });
      return;
    }

    let target;
    try {
      target = await resolveTarget(shared.chat_id);
      if (target?.kind !== request.kind) target = null;
      if (target) target.joined = true;
    } catch (error) {
      console.error(`User scheduler ${doc._id} tanlangan chatni aniqlay olmadi:`, error.message);
    }
    if (!target) {
      await ctx.reply("Tanlangan chat akkauntingiz ro'yxatidan topilmadi.", {
        reply_markup: chatPickerKeyboard(),
      });
      return;
    }

    const membershipResult = await ensureTargetMembership(target);
    if (membershipResult !== true) {
      await ctx.reply(
        "Chatga User akkaunti bilan avtomatik qo‘shilib bo‘lmadi.\n" +
          `Telegram xatosi: ${membershipResult || "noma'lum"}\n` +
          "Public guruh/kanal bo‘lsa, botga yana taqdim eting; private chat uchun invite-link orqali qo‘shiling.",
        { reply_markup: chatPickerKeyboard() },
      );
      return;
    }

    const selected = new Set(getSchedule().chatIds);
    const wasSelected = selected.has(target.peerId);
    const maxChats = limits().chats;
    if (!wasSelected && maxChats && selected.size >= maxChats) {
      const hint = doc.premium ? "" : " Ko'proq imkoniyat uchun Premium sotib oling.";
      await ctx.reply(`${tariffName()} tarifda ${maxChats} ta chat limiti bor.${hint}`, {
        reply_markup: chatPickerKeyboard(),
      });
      return;
    }
    if (wasSelected) selected.delete(target.peerId);
    else selected.add(target.peerId);
    try {
      const nextChatTitles = { ...getSchedule().chatTitles };
      if (!wasSelected) {
        nextChatTitles[target.peerId] =
          String(shared.title || target.title || "").trim() || `Chat ${target.peerId}`;
      } else {
        delete nextChatTitles[target.peerId];
      }
      await saveSchedule({
        chatIds: [...selected],
        chatTitles: nextChatTitles,
        enabled: false,
        nextRunAt: null,
      });
    } catch (error) {
      console.error(`User scheduler ${doc._id} tanlangan chatni saqlay olmadi:`, error.message);
      await ctx.reply("Tanlangan chat jadvalga saqlanmadi. Qaytadan urinib ko'ring.", {
        reply_markup: chatPickerKeyboard(),
      });
      return;
    }
    startScheduler();
    await ctx.reply(
      `${wasSelected ? "Chat ro'yxatdan chiqarildi" : "Chat jadvalga qo'shildi"}: ${shared.title || target.title}`,
      {
        reply_markup: chatPickerKeyboard(),
      },
    );
    await showConnectedChatActions(ctx);
  }

  async function promptChatSelection(ctx) {
    if (!userClient) {
      await ctx.reply("Avval shaxsiy Telegram akkauntingizni ulang.", {
        reply_markup: panelKeyboard(),
      });
      return;
    }
    chatPickerActive = true;
    await ctx.reply(
      "💬 Qaysi chatga xabar yuborilsin?\n\nGuruh yoki kanal tugmasini bosing, so'ng Telegram ro'yxatidan chatni tanlang.\nChatni qayta tanlasangiz — u jadvaldan olib tashlanadi.",
      { reply_markup: chatPickerKeyboard() },
    );
    await showConnectedChatActions(ctx);
  }

  async function showConnectedChatActions(ctx) {
    const selectedIds = getSchedule().chatIds;
    const chatTitles = getSchedule().chatTitles;
    if (!selectedIds.length) {
      await ctx.reply(
        "📭 Hozir hech qanday chat tanlanmagan.",
        {
          reply_markup: {
            inline_keyboard: [[{
              text: "Chat tanlash",
              callback_data: scheduleData("chats"),
              style: "primary",
            }]],
          },
        },
      );
      return;
    }
    const rows = [];
    for (const peerId of selectedIds) {
      const title = chatTitles[peerId] || peerId || "Chat nomi mavjud emas";
      rows.push([{
        text: `❌ Uzish: ${title.slice(0, 35)}`,
        callback_data: scheduleData(`chat-remove:${peerId}`),
        style: "danger",
      }]);
    }
    await ctx.reply(
      "✅ Tanlangan chatlar:",
      {
        reply_markup: {
          inline_keyboard: [
            ...rows,
            [{ text: "Chat tanlash", callback_data: scheduleData("chats"), style: "primary" }],
          ],
        },
      },
    );
  }

  function stopScheduler() {
    if (schedulerTimer) clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }

  async function waitForSend() {
    if (sendCompletion) await sendCompletion;
    if (personalSendCompletion) await personalSendCompletion;
  }

  function isScheduleDue(id) {
    const { enabled, nextRunAt } = getSchedule(id);
    const dueAt = nextRunAt ? new Date(nextRunAt).getTime() : NaN;
    return enabled && Number.isFinite(dueAt) && dueAt <= Date.now();
  }

  /** Vaqti kelgan jadvallar navbat bilan yuboriladi: bir vaqtda faqat bittasi. */
  async function runDueSchedules() {
    if (sending || !userClient || !scheduleIds().some(isScheduleDue)) return;
    sending = true;
    let completeSend;
    sendCompletion = new Promise((resolve) => {
      completeSend = resolve;
    });
    try {
      for (const id of scheduleIds()) {
        if (stopping || !userClient) break;
        if (isScheduleDue(id)) await runSchedule(id);
      }
    } finally {
      sending = false;
      sendCompletion = null;
      completeSend();
    }
  }

  async function runSchedule(id) {
    const schedule = getSchedule(id);
    const save = (changes) => saveSchedule(changes, id);
    const notify = (text) =>
      notifyOwner(scheduleIds().length > 1 ? `🗂 ${scheduleName(id)}\n${text}` : text);
    try {
      if (scheduleIds().indexOf(id) >= limits().schedules) {
        await save({ enabled: false, nextRunAt: null });
        await notify(`${tariffName()} tarifda ${limits().schedules} ta jadval ishlaydi, shuning uchun qo'shimcha jadval to'xtatildi.`);
        return;
      }
      const exact = hasSendTimes(schedule.sendTimes);
      const following = exact
        ? nextSendAt(schedule.sendTimes)
        : new Date(Date.now() + Number(schedule.intervalSeconds) * 1_000);
      // Oxirgi bir martalik sana kelganda keyingi vaqt yo'q, bu xato emas.
      const problem = exact && !following ? "" : timingProblem(schedule);
      if (problem) {
        await save({ enabled: false, nextRunAt: null });
        await notify(`Jadval to'xtatildi: ${problem}`);
        return;
      }
      if (exact && Date.now() - new Date(schedule.nextRunAt).getTime() > LATE_SEND_MS) {
        await save({ enabled: Boolean(following), nextRunAt: following });
        await notify(
          `⏰ ${formatMoment(schedule.nextRunAt)} dagi post yuborilmadi: bot o'sha payt ishlamayotgan edi.` +
            (following ? `\nKeyingisi: ${formatMoment(following)}.` : "\nBoshqa vaqt belgilanmagan, jadval to'xtadi."),
        );
        return;
      }
      const messages = scheduleMessages(schedule);
      if (
        !messages.length ||
        (typeof schedule.message === "string" && schedule.message.length > 4096)
      ) {
        await save({ enabled: false, nextRunAt: null });
        await notify("Takrorlanadigan xabar noto'g'ri bo'lgani uchun jadval to'xtatildi.");
        return;
      }

      const variantIndex = (Number(schedule.variantIndex) || 0) % messages.length;
      const outgoing = { ...schedule, ...messages[variantIndex] };
      await save({
        nextRunAt: following,
        ...(messages.length > 1 ? { variantIndex: (variantIndex + 1) % messages.length } : {}),
      });

      const selectedIds = getSchedule(id).chatIds;
      const targets = await resolveSelectedTargets(selectedIds);
      const resolvedIds = new Set(targets.map((target) => target.peerId));
      const removedIds = selectedIds.filter((id) => !resolvedIds.has(id));
      if (removedIds.length) {
        await save({
          chatIds: targets.map((target) => target.peerId),
          enabled: targets.length > 0,
          nextRunAt: targets.length ? getSchedule(id).nextRunAt : null,
        });
        await notify(
          targets.length
            ? "Akkauntingizda mavjud bo'lmagan chatlar jadvaldan olib tashlandi."
            : "Tanlangan chatlar akkauntingizda mavjud emas. Jadval to'xtatildi.",
        );
      }
      if (!targets.length) {
        await save({ enabled: false, nextRunAt: null });
        await notify("Yuborish uchun mavjud chat qolmadi; jadval to'xtatildi.");
        return;
      }

      let sent = 0;
      let failed = 0;
      let blocked = 0;
      const failures = [];
      for (let index = 0; index < targets.length; index++) {
        if (!getSchedule(id).enabled) break;
        if (!sent && blocked >= ACCOUNT_BLOCK_GIVE_UP) break;
        if (index > 0) {
          await new Promise((resolve) => setTimeout(resolve, TARGET_SEND_DELAY_MS));
          if (!getSchedule(id).enabled) break;
        }
        const target = targets[index];
        try {
          const membershipResult = await ensureTargetMembership(target);
          if (membershipResult !== true) {
            throw new Error(
              `Telegram User akkaunti chatga avtomatik a'zo bo'lmadi: ${membershipResult || "noma'lum"}`,
            );
          }
          await sendScheduledMessage(target.dialog, outgoing);
          sent++;
          stats.add("sent");
        } catch (error) {
          failed++;
          const detail = error?.errorMessage || error?.description || error?.message || error?.name || "Noma'lum xato";
          stats.addFailure({ id: target.peerId, title: target.title }, detail);
          const isBlocked = ACCOUNT_BLOCK_ERROR.test(detail);
          if (isBlocked) blocked++;
          if (failures.length < 3) {
            failures.push(isBlocked
              ? `• ${target.title}: akkauntga yozish taqiqlangan`
              : formatTargetFailure(target, error));
          }
          console.error(
            `User scheduler ${doc._id} ${target.peerId} chatiga yubora olmadi: ${detail}`,
          );
        }
      }
      if (!scheduleExists(id)) return; // yuborish paytida o'chirilgan
      // Bitta guruh bloklagani qolganlarini to'xtatmaydi; ko'pchiligi rad etsa, cheklov akkauntda.
      const accountBlocked = blocked > 0 && blocked >= sent;
      await save({
        lastSentAt: new Date(),
        lastResult: { sent, failed },
        // Yuborish paytida yangi vaqt belgilangan bo'lsa, jadval ishlashda davom etadi.
        ...(following || getSchedule(id).nextRunAt ? {} : { enabled: false }),
        ...(accountBlocked ? { enabled: false, nextRunAt: null } : {}),
      });
      if (accountBlocked) {
        await notify(
          "⛔ Jadval to'xtatildi: Telegram akkauntingizga guruh va kanallarda yozishni taqiqlagan.\n\n" +
            `${failures.join("\n")}\n\n` +
            "Ehtimol, akkaunt spam uchun vaqtincha cheklangan yoki guruh adminlari uni bloklagan.\n\n" +
            "1. Ulangan akkauntdan @SpamBot ga /start yuboring: cheklov bor-yo'qligini va muddatini aytadi.\n" +
            "2. Cheklov bo'lsa, tugashini kuting va intervalni uzaytiring.\n" +
            "3. Cheklov bo'lmasa, shu chatlarni jadvaldan olib tashlang.\n\n" +
            "Keyin jadvalni qayta ishga tushiring.",
        );
        return;
      }
      if (!following && !getSchedule(id).enabled && sent) await notify("✅ Belgilangan vaqtdagi oxirgi post yuborildi. Jadval tugadi.");
      if (failed > 0) {
        await notify(
          `${failed} ta chatga rejalashtirilgan xabar yuborilmadi. ` +
            "Xato tafsilotlari:\n" +
            `${failures.join("\n")}\n\n` +
            "Chatga yozish huquqini, Telegram sessiyasini va manzilni tekshiring.",
        );
      }
    } catch (error) {
      if (!scheduleExists(id)) return;
      console.error(`User scheduler ${doc._id} jadval xatosi:`, error.message);
      await notify("Rejalashtirilgan yuborishda xatolik yuz berdi. /start orqali holatni tekshiring.");
    }
  }

  function scheduleNextRun() {
    stopScheduler();
    if (stopping || !userClient || !hasPlannedWork()) return;
    const dueAt = Math.min(...[
      ...scheduleIds()
        .map((id) => getSchedule(id))
        .filter((schedule) => schedule.enabled && schedule.nextRunAt)
        .map((schedule) => schedule.nextRunAt),
      ...personalPlans().map((plan) => plan.at),
    ].map((at) => new Date(at).getTime()).filter(Number.isFinite));
    const delay = sending || !Number.isFinite(dueAt)
      ? RUNNER_INTERVAL_MS
      : Math.max(1_000, Math.min(RUNNER_INTERVAL_MS, dueAt - Date.now()));
    schedulerTimer = setTimeout(() => {
      schedulerTimer = null;
      runSchedulerCheck();
    }, delay);
    schedulerTimer.unref?.();
  }

  function runSchedulerCheck() {
    runDuePersonalPlan().catch((error) => {
      console.error(`User scheduler ${doc._id} rejalashtirilgan shaxsiy xabarni yubora olmadi:`, error.message);
    });
    runDueSchedules()
      .catch((error) => {
        console.error(`User scheduler ${doc._id} ishga tushmadi:`, error.message);
      })
      .finally(scheduleNextRun);
  }

  /** Jadvallardan biri o'zgarganda ham chaqiriladi: qolganlari ishlashda davom etadi. */
  function startScheduler() {
    stopScheduler();
    if (stopping || !userClient || !hasPlannedWork()) return;
    runSchedulerCheck();
  }

  function getLoginStatus() {
    if (!loginAttempt) {
      return userClient
        ? { phase: "connected", message: "Telegram akkaunt ulangan." }
        : { phase: "idle", message: "Ulashga tayyor." };
    }
    return {
      phase: loginAttempt.phase,
      message: loginAttempt.message,
      deliveryType: loginAttempt.deliveryType,
      codeLength: loginAttempt.codeLength,
      passwordHint: loginAttempt.passwordHint,
      emailPattern: loginAttempt.emailPattern,
    };
  }

  function waitForLoginInput(attempt, phase, message, details = {}) {
    if (attempt.closed) throw new Error("Login jarayoni yopildi.");
    attempt.phase = phase;
    attempt.message = attempt.failureMessage || message;
    attempt.failureMessage = "";
    attempt.passwordHint = details.passwordHint || "";
    attempt.emailPattern = details.emailPattern || "";
    attempt.deliveryType = details.deliveryType || "";
    attempt.codeLength = details.codeLength || 0;
    return new Promise((resolve, reject) => {
      attempt.waiter = { phase, resolve, reject };
    });
  }

  function scheduleLoginAttemptCleanup(attempt) {
    clearTimeout(attempt.cleanupTimer);
    attempt.cleanupTimer = setTimeout(() => {
      if (loginAttempt === attempt) loginAttempt = null;
    }, 60_000);
    attempt.cleanupTimer.unref?.();
  }

  async function closeLoginAttempt(attempt, phase, message) {
    if (attempt.closed) return;
    attempt.closed = true;
    clearTimeout(attempt.timeout);
    if (attempt.waiter) {
      attempt.waiter.reject(new Error(message));
      attempt.waiter = null;
    }
    attempt.phase = phase;
    attempt.message = message;
    if (phase !== "success") {
      try {
        await attempt.client.disconnect();
      } catch (error) {
        console.error(`User scheduler ${doc._id} login ulanishi yopilmadi:`, error.name);
      }
    }
    scheduleLoginAttemptCleanup(attempt);
  }

  async function cancelMiniAppLogin() {
    if (loginAttempt?.completing) {
      await loginAttempt.completion;
      return false;
    }
    if (
      !loginAttempt ||
      ["success", "error", "cancelled"].includes(loginAttempt.phase)
    ) {
      return false;
    }
    await closeLoginAttempt(loginAttempt, "cancelled", "Akkaunt ulash bekor qilindi.");
    return true;
  }

  function authErrorMessage(error) {
    const code = error?.errorMessage || error?.code || "";
    if (code === "PHONE_NUMBER_INVALID") return "Telefon raqami noto'g'ri formatda.";
    if (code === "PHONE_NUMBER_BANNED") return "Telegram bu akkauntga login kod yuborishni rad etdi.";
    if (code === "PHONE_CODE_EXPIRED") return "Login kodi eskirdi. Yangi urinish boshlang.";
    if (code === "PHONE_NUMBER_FLOOD" || code === "FLOOD_WAIT") {
      return "Telegram login urinishlarini vaqtincha chekladi. Keyinroq qayta urinib ko'ring.";
    }
    return "Telegram akkauntni ulash amalga oshmadi. Qaytadan urinib ko'ring.";
  }

  async function finishMiniAppLogin(attempt, me) {
    if (attempt.closed) {
      try {
        await attempt.client.logOut();
      } catch (error) {
        console.error(`User scheduler ${doc._id} bekor qilingan sessiyani bekor qila olmadi:`, error.name);
      }
      return;
    }
    attempt.completing = true;
    clearTimeout(attempt.timeout);
    try {
      const encryptedSession = encryptSecret(attempt.client.session.save());
      const userAccount = { id: String(me.id), username: me.username || "" };
      const result = await Bots.updateOne(
        { _id: doc._id, ownerId },
        { $set: { userSessionEncrypted: encryptedSession, userAccount } },
      );
      if (result.matchedCount !== 1) {
        throw new Error("User Bot bazada topilmadi.");
      }
      userClient = attempt.client;
      sourceBotPeer = null;
      personalTargetsCache = null;
      attachMtprotoSourceListener();
      attachMtprotoAiListener();
      doc.userSessionEncrypted = encryptedSession;
      doc.userAccount = userAccount;
      if (!footerUsername) {
        try {
          const botInfo = await bot.api("getMe");
          footerUsername = String(botInfo?.username || "").replace(/^@/, "");
        } catch (error) {
          console.error(`User scheduler ${doc._id} bot username topilmadi:`, error.message);
        }
      }
      await ensureRequiredSubscriptions();
      attempt.phase = "success";
      attempt.message = "Akkaunt xavfsiz ulandi. Mini App’ni yopib, bot panelidan davom eting.";
      attempt.closed = true;
      startScheduler();
      scheduleLoginAttemptCleanup(attempt);
    } catch (error) {
      attempt.completing = false;
      attempt.failureMessage = "Sessiyani saqlab bo'lmadi. Ulanish bekor qilindi.";
      console.error(`User scheduler ${doc._id} sessiyasini saqlay olmadi:`, error.name);
      await closeLoginAttempt(attempt, "error", attempt.failureMessage);
    }
  }

  async function failMiniAppLogin(attempt, error) {
    if (attempt.closed) return;
    const message = attempt.failureMessage || authErrorMessage(error);
    console.error(`User scheduler ${doc._id} login xatosi:`, error?.name || "Error");
    await closeLoginAttempt(attempt, "error", message);
  }

  function checkLoginRateLimit() {
    const now = Date.now();
    while (loginStarts.length && loginStarts[0] < now - LOGIN_START_WINDOW_MS) {
      loginStarts.shift();
    }
    if (loginStarts.length >= MAX_LOGIN_STARTS_PER_HOUR) {
      throw httpError("Login urinishlari ko'p. Birozdan keyin qayta urinib ko'ring.", 429);
    }
    if (loginStarts.length && now - loginStarts[loginStarts.length - 1] < 20_000) {
      throw httpError("Yangi kod so'rashdan oldin biroz kuting.", 429);
    }
    loginStarts.push(now);
  }

  async function beginMiniAppLogin(phoneNumber) {
    if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash) {
      throw httpError("Serverda TELEGRAM_API_ID va TELEGRAM_API_HASH sozlanmagan.", 503);
    }
    if (userClient) throw httpError("Telegram akkaunt allaqachon ulangan.", 409);
    if (loginAttempt && !["error", "cancelled"].includes(loginAttempt.phase)) {
      throw httpError("Login jarayoni allaqachon ketmoqda.", 409);
    }
    checkLoginRateLimit();
    if (loginAttempt) {
      clearTimeout(loginAttempt.cleanupTimer);
      loginAttempt = null;
    }
    stopScheduler();
    await waitForSend();

    const attempt = {
      client: makeTelegramClient("", apiId, apiHash),
      phase: "connecting",
      message: "Telegram serveriga ulanmoqda...",
      waiter: null,
      closed: false,
      completing: false,
      failureMessage: "",
      credentialAttempts: { code: 0, password: 0, email: 0, emailCode: 0 },
      timeout: null,
      cleanupTimer: null,
      completion: null,
      expiresAt: Date.now() + LOGIN_TIMEOUT_MS,
    };
    loginAttempt = attempt;
    attempt.timeout = setTimeout(() => {
      void closeLoginAttempt(attempt, "error", "Login vaqti tugadi. Qaytadan urinib ko'ring.");
    }, LOGIN_TIMEOUT_MS);
    attempt.timeout.unref?.();

    try {
      await attempt.client.connect();
    } catch (error) {
      await closeLoginAttempt(attempt, "error", "Telegram serveriga ulanish muvaffaqiyatsiz tugadi.");
      throw httpError("Telegram serveriga ulanish muvaffaqiyatsiz tugadi.", 502);
    }

    try {
      const authPromise = attempt.client.signInUser(
        { apiId, apiHash },
        {
          phoneNumber,
          phoneCode: (isCodeViaApp, info) =>
            waitForLoginInput(
              attempt,
              "code",
              "Telegram yuborgan login kodini kiriting.",
              {
                deliveryType: isCodeViaApp ? "app" : "sms",
                codeLength: info?.length,
              },
            ),
          password: (hint) =>
            waitForLoginInput(
              attempt,
              "password",
              "Telegram 2FA parolini kiriting.",
              { passwordHint: hint },
            ),
          emailAddress: () =>
            waitForLoginInput(attempt, "email", "Telegram login uchun email manzil so'radi."),
          emailVerification: (emailOptions) =>
            waitForLoginInput(
              attempt,
              "email-code",
              "Emailga kelgan Telegram tasdiqlash kodini kiriting.",
              { emailPattern: emailOptions.emailPattern },
            ),
          onError: (error) => {
            const code = error?.errorMessage || "";
            if (code === "PHONE_CODE_INVALID") {
              attempt.failureMessage = "Login kodi noto'g'ri. Qaytadan kiriting.";
              return false;
            }
            if (code === "PASSWORD_HASH_INVALID") {
              attempt.failureMessage = "2FA paroli noto'g'ri. Qaytadan kiriting.";
              return false;
            }
            if (code === "EMAIL_CODE_INVALID") {
              attempt.failureMessage = "Email kodi noto'g'ri. Qaytadan kiriting.";
              return false;
            }
            attempt.failureMessage = authErrorMessage(error);
            return true;
          },
        },
      );
      authPromise.then(
        (me) => {
          attempt.completion = finishMiniAppLogin(attempt, me);
          return attempt.completion;
        },
        (error) => failMiniAppLogin(attempt, error),
      );
    } catch (error) {
      await failMiniAppLogin(attempt, error);
    }
    return getLoginStatus();
  }

  async function submitMiniAppCredential(phase, value) {
    const attempt = loginAttempt;
    if (!attempt || attempt.closed || attempt.phase !== phase || attempt.waiter?.phase !== phase) {
      throw httpError("Bu bosqichda kiritish qabul qilinmaydi. Holatni yangilang.", 409);
    }
    if (
      typeof value !== "string" ||
      value.length === 0 ||
      (phase !== "password" && !value.trim()) ||
      value.length > 512
    ) {
      throw httpError("Kiritilgan qiymat noto'g'ri.", 400);
    }
    const submittedValue = phase === "password" ? value : value.trim();
    const attemptKey = phase === "email-code" ? "emailCode" : phase;
    if (attempt.credentialAttempts[attemptKey] >= MAX_CREDENTIAL_ATTEMPTS) {
      await closeLoginAttempt(attempt, "error", "Urinishlar limiti tugadi. Keyinroq urinib ko'ring.");
      throw httpError("Urinishlar limiti tugadi. Keyinroq urinib ko'ring.", 429);
    }
    if (phase === "code" && !/^\d{3,12}$/.test(submittedValue)) {
      throw httpError("Login kodi faqat raqamlardan iborat bo'lishi kerak.", 400);
    }
    if (phase === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(submittedValue)) {
      throw httpError("Email manzil noto'g'ri formatda.", 400);
    }
    if (phase === "email-code" && !/^\d{3,12}$/.test(submittedValue)) {
      throw httpError("Email kodi faqat raqamlardan iborat bo'lishi kerak.", 400);
    }

    const waiter = attempt.waiter;
    attempt.waiter = null;
    attempt.credentialAttempts[attemptKey]++;
    attempt.phase = "processing";
    attempt.message = "Tasdiqlanmoqda...";
    waiter.resolve(submittedValue);
    return getLoginStatus();
  }

  async function handleApiRequest(action, body) {
    const webAppUser = validateWebAppInitData(body.initData, bot.token);
    if (String(webAppUser.id) !== String(ownerId)) {
      throw httpError("Mini App faqat bot egasi uchun.", 403);
    }

    if (["private-chats", "select-private-chats", "exclude-private-chats"].includes(action)) {
      if (!userClient) {
        throw httpError("Avval Akkaunt bo'limida Telegram akkauntni ulang.", 409);
      }
      const targets = await availablePrivateTargets({ refresh: true });
      if (action === "private-chats") {
        return {
          targets: targets.map(({ peerId, title }) => ({ peerId, title })),
          selectedPeerIds: [...selectedPersonalPeerIds],
          excludedPeerIds: [...personalExcluded()],
          ...(body.contacts === true ? { contacts: await personalContacts() } : {}),
        };
      }
      if (action === "exclude-private-chats") {
        if (
          !Array.isArray(body.peerIds) ||
          body.peerIds.length > MAX_PERSONAL_EXCLUDED ||
          body.peerIds.some((peerId) => typeof peerId !== "string")
        ) {
          throw httpError("Istisnolar ro'yxati noto'g'ri.", 400);
        }
        // Avval saqlanganlari kontaktlar vaqtincha o'qilmasa ham yo'qolmaydi.
        const known = new Set([
          ...targets.map((target) => target.peerId),
          ...(await personalContacts()).map((contact) => contact.peerId),
          ...personalExcluded(),
        ]);
        const excluded = [...new Set(body.peerIds)].filter((peerId) => known.has(peerId));
        await savePersonalExclusions(excluded, targets);
        return { excludedCount: excluded.length };
      }

      if (
        !Array.isArray(body.peerIds) ||
        body.peerIds.length === 0 ||
        body.peerIds.length > DIALOG_LIMIT ||
        body.peerIds.some((peerId) => typeof peerId !== "string" || peerId.length > 128)
      ) {
        throw httpError("Kamida bitta shaxsiy chatni tanlang.", 400);
      }
      const peerIds = [...new Set(body.peerIds)];
      const targetsById = new Map(targets.map((target) => [target.peerId, target]));
      if (peerIds.length !== body.peerIds.length || peerIds.some((peerId) => !targetsById.has(peerId))) {
        throw httpError("Tanlangan chatlardan ayrimlari akkauntingizda topilmadi. Ro'yxatni yangilang.", 400);
      }

      selectedPersonalPeerIds.clear();
      peerIds.forEach((peerId) => selectedPersonalPeerIds.add(peerId));
      pendingPersonalSend = null;
      inputModes.set(ownerId, {
        type: "personal-message",
        peerIds,
        titles: peerIds.map((peerId) => targetsById.get(peerId).title),
      });
      await bot.sendMessage(
        ownerId,
        `👥 ${peerIds.length} ta shaxsiy chat tanlandi.\n\n${PERSONAL_MESSAGE_HINT}`,
        {
          reply_markup: {
            inline_keyboard: [[{
              text: "Bekor qilish",
              callback_data: "userbot:cancel-input",
              style: "danger",
            }]],
          },
        },
      );
      return { selectedCount: peerIds.length };
    }

    if (action === "status") return getLoginStatus();
    if (action === "cancel") {
      await cancelMiniAppLogin();
      return getLoginStatus();
    }
    if (action === "start") {
      if (body.consent !== true) {
        throw httpError("Akkaunt ulash roziligi tasdiqlanishi kerak.", 400);
      }
      const phoneNumber = normalizePhoneNumber(body.phoneNumber);
      if (!/^\+[1-9]\d{7,14}$/.test(phoneNumber)) {
        throw httpError("Telefon raqamini xalqaro formatda kiriting, masalan +998901234567.", 400);
      }
      return beginMiniAppLogin(phoneNumber);
    }
    if (["code", "password", "email", "email-code"].includes(action)) {
      return submitMiniAppCredential(action, body.value);
    }
    throw httpError("Mini App so'rovi topilmadi.", 404);
  }

  async function start() {
    if (!doc.userSessionEncrypted) return;
    if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash) {
      console.error(`User scheduler ${doc._id}: TELEGRAM_API_ID/HASH sozlanmagan.`);
      await notifyOwner("Akkaunt sessiyasini tiklash uchun serverda TELEGRAM_API_ID va TELEGRAM_API_HASH kerak.");
      return;
    }
    let client;
    try {
      client = makeTelegramClient(decryptSecret(doc.userSessionEncrypted), apiId, apiHash);
      try {
        await client.connect();
      } catch (error) {
        await client.disconnect().catch((disconnectError) => {
          console.error(`User scheduler ${doc._id} sessiyasini uzib bo'lmadi:`, disconnectError.message);
        });
        throw new Error(
          "Telegram akkauntiga ulanish muvaffaqiyatsiz tugadi. Saqlangan sessiyani Telegram → Sozlamalar → Qurilmalar bo'limida tekshiring.",
        );
      }
      if (!await client.checkAuthorization()) {
        throw new Error("Telegram sessiyasi avtorizatsiyadan o'tmadi.");
      }
      const me = await client.getMe();
      if (doc.userAccount?.id && String(me.id) !== String(doc.userAccount.id)) {
        throw new Error("Saqlangan Telegram akkaunti mos kelmadi.");
      }
      userClient = client;
      sourceBotPeer = null;
      personalTargetsCache = null;
      attachMtprotoSourceListener();
      attachMtprotoAiListener();
      doc.userAccount = { id: String(me.id), username: me.username || "" };
      if (!footerUsername) {
        try {
          const botInfo = await bot.api("getMe");
          footerUsername = String(botInfo?.username || "").replace(/^@/, "");
        } catch (error) {
          console.error(`User scheduler ${doc._id} bot username topilmadi:`, error.message);
        }
      }
      await ensureRequiredSubscriptions();
      startScheduler();
    } catch (error) {
      console.error(`User scheduler ${doc._id} sessiyasini tiklab bo'lmadi:`, error.name);
      if (client) {
        try {
          await client.disconnect();
        } catch (disconnectError) {
          console.error(`User scheduler ${doc._id} sessiyasini uzib bo'lmadi:`, disconnectError.message);
        }
      }
      await notifyOwner("Telegram akkaunt sessiyasini tiklab bo'lmadi. /start orqali qayta ulang.");
    }
  }

  async function stopRuntime() {
    stopping = true;
    stopScheduler();
    resetAiState();
    await waitForSend();
    await stats.flush();
    if (pendingAlbum) await flushPendingAlbum(false);
    await cancelMiniAppLogin();
    if (loginAttempt?.phase === "success") {
      clearTimeout(loginAttempt.cleanupTimer);
      loginAttempt = null;
    }
    pendingPersonalSend = null;
    selectedPersonalPeerIds.clear();
    clearChatShareRequests();
    chatPickerActive = false;
    personalTargetsCache = null;
    if (userClient) {
      const client = userClient;
      userClient = null;
      sourceBotPeer = null;
      await client.disconnect();
    }
  }

  async function unlinkAccount() {
    stopScheduler();
    for (const id of scheduleIds()) {
      await saveSchedule({ enabled: false, nextRunAt: null, chatIds: [] }, id);
    }
    if (personalPlans().length) {
      await Bots.updateOne({ _id: doc._id, ownerId }, { $set: { personalPlans: {} } });
      doc.personalPlans = {};
    }
    resetAiState();
    await waitForSend();
    await cancelMiniAppLogin();
    stopScheduler();
    inputModes.delete(ownerId);
    pendingPersonalSend = null;
    selectedPersonalPeerIds.clear();

    let client = userClient;
    if (!client && doc.userSessionEncrypted) {
      if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash) {
        throw new Error(
          "Akkaunt sessiyasini bekor qilish uchun serverda TELEGRAM_API_ID va TELEGRAM_API_HASH kerak.",
        );
      }
      client = makeTelegramClient(decryptSecret(doc.userSessionEncrypted), apiId, apiHash);
      await client.connect();
    }
    if (client) {
      try {
        await client.logOut();
      } catch (error) {
        console.error(`User scheduler ${doc._id} Telegram sessiyasini bekor qilmadi:`, error.message);
        await client.disconnect().catch((disconnectError) => {
          console.error(`User scheduler ${doc._id} sessiyasini uzib bo'lmadi:`, disconnectError.message);
        });
        userClient = null;
        sourceBotPeer = null;
        personalTargetsCache = null;
        throw new Error(
          "Telegram sessiyasini bekor qilib bo'lmadi. Saqlangan sessiya o'chirilmadi; Telegram → Sozlamalar → Qurilmalar bo'limida uni qo'lda bekor qiling.",
        );
      }
      userClient = null;
      sourceBotPeer = null;
      personalTargetsCache = null;
    }
    await Bots.updateOne(
      { _id: doc._id, ownerId },
      { $unset: { userSessionEncrypted: "", userAccount: "" } },
    );
    delete doc.userSessionEncrypted;
    delete doc.userAccount;
    if (loginAttempt?.phase === "success") {
      clearTimeout(loginAttempt.cleanupTimer);
      loginAttempt = null;
    }
  }

  async function deleteRuntime() {
    if (doc.userSessionEncrypted) await unlinkAccount();
    await stopRuntime();
  }

  async function replyAutoPayment(ctx, result) {
    const reply = getTolovPaymentReply(result);
    await ctx.reply(reply.text, reply.reply_markup ? { reply_markup: reply.reply_markup } : {});
  }

  async function cancelPending() {
    const mode = inputModes.get(ownerId);
    const hadPending = Boolean(
      mode ||
      pendingPersonalSend ||
      (loginAttempt && !loginAttempt.closed),
    );
    if (pendingAlbum) {
      clearTimeout(pendingAlbum.timer);
      pendingAlbum = null;
    }
    inputModes.delete(ownerId);
    pendingPersonalSend = null;
    selectedPersonalPeerIds.clear();
    if (mode) {
      clearTimeout(mode.timer);
      mode.reject?.(new Error("Kiritish bekor qilindi."));
    }
    if (loginAttempt && !loginAttempt.closed) await cancelMiniAppLogin();
    return hadPending;
  }

  bot.command("start", async (ctx) => {
    if (!isOwnerPrivateChat(ctx)) return;
    inputModes.delete(ownerId);
    pendingPersonalSend = null;
    selectedPersonalPeerIds.clear();
    await showPanel(ctx);
  });

  bot.onCallbackData(/^userbot:(.+)$/, async (ctx, match) => {
    if (!isOwnerPrivateChat(ctx)) {
      await ctx.answer({ text: "Bu boshqaruv paneli bot egasi uchun." });
      return;
    }
    await ctx.answer();
    try {
      const [action, ...args] = match[1].split(":");
      if (SCHEDULE_ACTIONS.has(action)) {
        const scheduleId = args[action === "chat-remove" || action === "variant-remove" ? 1 : 0] || MAIN_SCHEDULE;
        if (!scheduleExists(scheduleId)) throw new Error("Bu jadval o'chirilgan.");
        activeScheduleId = scheduleId;
      }
      const schedule = getSchedule();

      if (action === "panel") {
        await showPanel(ctx);
      } else if (action === "home") {
        await showPanel(ctx);
      } else if (action === "auto") {
        await showAutoPanel(ctx);
      } else if (action === "schedules") {
        await showSchedules(ctx);
      } else if (action === "sched-new") {
        const maxSchedules = limits().schedules;
        if (scheduleIds().length >= maxSchedules) {
          if (doc.premium) throw new Error(`Ko'pi bilan ${maxSchedules} ta jadval yaratish mumkin.`);
          await ctx.reply(`⭐ Bepul tarifda ${maxSchedules} ta jadval bor. Ko'proq jadval uchun Premium oling.`, {
            reply_markup: premiumButton(),
          });
          return;
        }
        await createSchedule();
        await showAutoPanel(ctx);
      } else if (action === "sched-rename") {
        inputModes.set(ownerId, { type: "schedule-name", scheduleId: activeScheduleId });
        await ctx.reply(`✏️ «${scheduleName()}» uchun yangi nom yuboring (${SCHEDULE_NAME_MAX} belgigacha).\n/cancel — bekor qilish.`);
      } else if (action === "sched-delete" && activeScheduleId !== MAIN_SCHEDULE) {
        await ctx.reply(`🗑 «${scheduleName()}» jadvali o'chirilsinmi? Uning xabari va chatlar ro'yxati ham o'chadi.`, {
          reply_markup: {
            inline_keyboard: [[
              { text: "Ha, o'chirish", callback_data: scheduleData("sched-delete-ok"), style: "danger" },
              { text: "Bekor qilish", callback_data: "userbot:schedules", style: "primary" },
            ]],
          },
        });
      } else if (action === "sched-delete-ok" && activeScheduleId !== MAIN_SCHEDULE) {
        await deleteSchedule(activeScheduleId);
        await showSchedules(ctx);
      } else if (action === "business") {
        await showBusiness(ctx);
      } else if (["biz", "biz-edit", "biz-clear"].includes(action) && Object.hasOwn(BUSINESS_FIELDS, args[0] || "")) {
        const field = args[0];
        if (action === "biz") {
          await showBusinessField(ctx, field);
        } else if (action === "biz-clear") {
          await saveBusinessField(field, "");
          await showBusiness(ctx);
        } else {
          inputModes.set(ownerId, { type: "ai-business", field });
          await ctx.reply(
            `${BUSINESS_FIELDS[field].label}\n\n${BUSINESS_FIELDS[field].hint}\n\n` +
              `Bitta xabarda, ${BUSINESS_FIELD_MAX} belgigacha yuboring.\n/cancel — bekor qilish.`,
          );
        }
      } else if (action === "stats") {
        await showStats(ctx);
      } else if (action === "ai-pause") {
        const minutes = AI_PAUSE_OPTIONS[(AI_PAUSE_OPTIONS.indexOf(aiPauseMinutes()) + 1) % AI_PAUSE_OPTIONS.length];
        await Bots.updateOne({}, { $set: { aiPauseMinutes: minutes } });
        doc.aiPauseMinutes = minutes;
        if (!minutes) pausedAiChats.clear();
        await showAccountPanel(ctx);
      } else if (action === "ai-hours") {
        await showAiHours(ctx);
      } else if (action === "ai-hours-mode" && Object.hasOwn(AI_HOURS_MODES, args[0] || "")) {
        await saveAiHours({ mode: args[0] });
        await showAiHours(ctx);
      } else if (action === "ai-hours-day" && ALL_DAYS.includes(Number(args[0]))) {
        const { days } = getAiHours(doc.aiHours);
        const next = ALL_DAYS.filter((day) => days.includes(day) !== (day === Number(args[0])));
        if (!next.length) throw new Error("Kamida bitta ish kuni qolsin.");
        await saveAiHours({ days: next });
        await showAiHours(ctx);
      } else if (action === "ai-hours-edit") {
        inputModes.set(ownerId, { type: "ai-hours" });
        await ctx.reply("🕘 Ish vaqtingizni yuboring, masalan: 09:00-18:00\n/cancel — bekor qilish.");
      } else if (action === "variants") {
        if (inputModes.get(ownerId)?.variant) {
          await flushPendingAlbum(false);
          inputModes.delete(ownerId);
        }
        await showVariants(ctx);
      } else if (action === "variant-add") {
        inputModes.set(ownerId, { type: "message", scheduleId: activeScheduleId, variant: true });
        await ctx.reply(
          "🔁 Variantlarni birma-bir yuboring: matn, rasm, video yoki fayl.\nTugatgach, «Tayyor» ni bosing.",
          { reply_markup: { inline_keyboard: [[{ text: "✅ Tayyor", callback_data: scheduleData("variants"), style: "success" }]] } },
        );
      } else if (action === "variant-remove") {
        await removeVariant(Number(args[0]));
        await showVariants(ctx);
      } else if (action === "ai-leads") {
        const enabled = doc.aiLeadNotify === false;
        await Bots.updateOne({}, { $set: { aiLeadNotify: enabled } });
        doc.aiLeadNotify = enabled;
        await showAccountPanel(ctx);
      } else if (action === "personal") {
        await showPersonalMenu(ctx);
      } else if (action === "personal-select") {
        selectedPersonalPeerIds.clear();
        await showPersonalChatPicker(ctx);
      } else if (action === "personal-page") {
        await showPrivateTargets(ctx, args[0]);
      } else if (action === "personal-toggle") {
        await togglePrivateTarget(ctx, args[0], args[1]);
      } else if (action === "personal-all") {
        await ctx.reply("Shaxsiy chatlar ro'yxati yuklanmoqda. Biroz kuting…");
        void (async () => {
          try {
            const targets = await availablePrivateTargets({ refresh: true });
            if (!targets.length) {
              await notifyOwner("Akkauntingizda mavjud shaxsiy chat topilmadi.");
              return;
            }
            const excluded = personalExcluded();
            const peerIds = targets.map((target) => target.peerId).filter((peerId) => !excluded.has(peerId));
            if (!peerIds.length) {
              await notifyOwner("Barcha shaxsiy chatlar istisno qilingan. Avval istisnolarni kamaytiring.", {
                reply_markup: { inline_keyboard: personalExcludeRow() },
              });
              return;
            }
            await promptPersonalMessage(ctx, peerIds, targets, true);
          } catch (error) {
            console.error(
              `User scheduler ${doc._id} barcha shaxsiy chatlarni yuklay olmadi:`,
              error?.message || error?.name,
            );
            await notifyOwner("Shaxsiy chatlarni yuklab bo'lmadi. Birozdan keyin qayta urinib ko'ring.");
          }
        })();
      } else if (action === "personal-compose") {
        await promptPersonalMessage(ctx, [...selectedPersonalPeerIds]);
      } else if (action === "personal-send") {
        await confirmPersonalSend(ctx);
      } else if (action === "personal-later") {
        await promptPersonalTime(ctx);
      } else if (action === "personal-plans") {
        await showPersonalPlans(ctx);
      } else if (action === "personal-plan-cancel") {
        if (!Object.hasOwn(doc.personalPlans || {}, args[0] || "")) {
          await ctx.reply("Bu xabar allaqachon yuborilgan yoki bekor qilingan.");
          return;
        }
        await deletePersonalPlan(args[0]);
        await ctx.reply("❌ Rejalashtirilgan xabar bekor qilindi.");
        await showPersonalPlans(ctx);
      } else if (action === "personal-send-cancel") {
        pendingPersonalSend = null;
        selectedPersonalPeerIds.clear();
        await showPersonalMenu(ctx);
      } else if (action === "schedule") {
        await showSchedule(ctx);
      } else if (action === "premium") {
        await ctx.reply(
          doc.premium
            ? `⭐ Premium tarif faol.\n${describeTariff("premium")} va reklamasiz xabarlar.`
            : `⭐ Premium tarif\nBepul: ${describeTariff("free")}.\nPremium: ${describeTariff("premium")} va reklamasiz xabarlar.`,
          { reply_markup: panelKeyboard() },
        );
      } else if (action === "balance") {
        if (!tolovPayments?.isConfigured()) {
          await ctx.reply("Avto to'lov hozircha sozlanmagan. Bot egasi admin panelida Shop ID va Shop Key kiritsin.");
          return;
        }
        inputModes.set(ownerId, { type: "balance-topup" });
        await ctx.reply(
          "Balansga qo'shmoqchi bo'lgan summangizni so'mda yuboring (faqat butun son).\n/cancel — bekor qilish.",
          {
            reply_markup: {
              inline_keyboard: [[{
                text: "Bekor qilish",
                callback_data: "userbot:cancel-input",
                style: "danger",
              }]],
            },
          },
        );
      } else if (action === "tolov-confirm") {
        await replyAutoPayment(ctx, await tolovPayments.confirm(ownerId));
      } else if (action === "tolov-cancel") {
        await replyAutoPayment(ctx, await tolovPayments.cancel(ownerId));
      } else if (action === "connect") {
        await ctx.reply(
          "Mini App uchun ommaviy HTTPS manzili kerak. Render’da RENDER_EXTERNAL_URL avtomatik ishlatiladi; boshqa hostingda PUBLIC_API_URL sozlang.",
        );
      } else if (action === "account") {
        await showAccountPanel(ctx);
      } else if (action === "ai-exclude") {
        await showAiExcludedChats(ctx);
      } else if (action === "ai-exclude-list") {
        await showAiExcludedChats(ctx, args[0]);
      } else if (action === "ai-exclude-contacts") {
        await showAiExcludedContacts(ctx, args[0]);
      } else if (action === "ai-exclude-toggle") {
        await toggleAiExcludedContact(ctx, Number(args[0]), Number(args[1]));
      } else if (action === "ai-exclude-username") {
        inputModes.set(ownerId, { type: "ai-excluded-username" });
        await ctx.reply(
          "🚫 AI chekloviga qo‘shish uchun username yuboring.\n" +
            "Masalan: @username. Bir nechta username’ni vergul yoki yangi qator bilan ajrating.\n" +
            "/cancel — bekor qilish.",
        );
      } else if (action === "ai-exclude-remove") {
        const excluded = getAiExcludedChats();
        const index = Number(args[0]);
        if (!Number.isInteger(index) || index < 0 || index >= excluded.length) {
          throw new Error("Cheklangan chat ro‘yxati yangilangan. Qayta oching.");
        }
        excluded.splice(index, 1);
        await saveAiExcludedChats(excluded);
        await showAiExcludedChats(ctx, Math.floor(index / PRIVATE_CHAT_PAGE_SIZE));
      } else if (action === "ai-exclude-clear") {
        await saveAiExcludedChats([]);
        await showAiExcludedChats(ctx);
      } else if (action === "ai-toggle" && (args[0] === "on" || args[0] === "off")) {
        const enabled = args[0] === "on";
        await Bots.updateOne(
          {},
          { $set: { aiEnabled: enabled } },
        );
        doc.aiEnabled = enabled;
        await showAccountPanel(ctx);
        await ctx.reply(enabled ? "🟢 AI agent yoqildi." : "🔴 AI agent o‘chirildi.");
      } else if (action === "ai-censor") {
        inputModes.set(ownerId, { type: "ai-censorship" });
        await ctx.reply(
          "🛡 <b>AI senzura sozlamasi</b>\n\n" +
            "AI qanday mavzularni cheklashi, qaysi tilda javob berishi yoki kim uchun javob berishni istaysiz — qisqa qilib yuboring.\n" +
            "Masalan: «Qurama va haqoratli mavzularga javob berma; faqat ilimiy va qulay javob ber».\n\n" +
            "Standartga qaytarish uchun «standart» deb yozing.\nBekor qilish: /cancel",
          { parse_mode: "HTML" },
        );
      } else if (action === "cancel-login") {
        await cancelMiniAppLogin();
        await ctx.reply("Mini App orqali akkaunt ulash bekor qilindi.");
      } else if (action === "cancel-input") {
        if (inputModes.get(ownerId)?.type === "personal-message") {
          selectedPersonalPeerIds.clear();
        }
        inputModes.delete(ownerId);
        if (pendingAlbum) {
          clearTimeout(pendingAlbum.timer);
          pendingAlbum = null;
        }
        await showPanel(ctx, false, "Kiritish bekor qilindi.");
      } else if (action === "chats") {
        await promptChatSelection(ctx);
      } else if (action === "chat-remove") {
        const peerId = args[0];
        const schedule = getSchedule();
        if (!schedule.chatIds.includes(peerId)) {
          await ctx.reply("Bu chat allaqachon ulanmagan.");
          await showConnectedChatActions(ctx);
          return;
        }
        const nextChatIds = schedule.chatIds.filter((id) => id !== peerId);
        const nextChatTitles = { ...schedule.chatTitles };
        delete nextChatTitles[peerId];
        await saveSchedule({
          chatIds: nextChatIds,
          chatTitles: nextChatTitles,
          enabled: false,
          nextRunAt: null,
        });
        startScheduler();
        await ctx.reply("Chat User Bot jadvalidan uzildi.", {
          reply_markup: chatPickerKeyboard(),
        });
        await showConnectedChatActions(ctx);
      } else if (action === "chat-list" || action === "toggle") {
        await promptChatSelection(ctx);
      } else if (action === "message" || action === "interval") {
        inputModes.set(ownerId, { type: action, scheduleId: activeScheduleId });
        await ctx.reply(
          action === "message"
            ? "📨 Qaysi xabar takror yuborilsin?\n\nMatn, rasm, video, fayl yoki forward yuboring.\nBot xabarni asl ko'rinishida yuboradi."
            : "⏱ Qanday intervalda yuborilsin?\n\nFormat: soat:daqiqa:soniya\n" +
              `Masalan: ${formatInterval(limits().intervalSeconds)}\n\n` +
              `${tariffName()} tarif minimal interval: ${durationText(limits().intervalSeconds)}.`,
          {
            reply_markup: {
              inline_keyboard: [[{
                text: "Bekor qilish",
                callback_data: "userbot:cancel-input",
                style: "danger",
              }]],
            },
          },
        );
      } else if (action === "preview") {
        const validation = await validateSchedule();
        if (validation.error) {
          await ctx.reply(validation.error, { reply_markup: panelKeyboard() });
          return;
        }
        await ctx.reply("👀 XABAR KO'RINISHI:");
        const messages = scheduleMessages(schedule);
        for (const [index, item] of messages.entries()) {
          if (messages.length > 1) await ctx.reply(`${index + 1}-variant:`);
          await previewScheduledMessage(ctx, { ...schedule, ...item });
        }
        await ctx.reply(
          `Manzillar: ${validation.targets.length}\n` +
            `${timingLabel(schedule)}: ${timingText(schedule)}\n` +
            (hasSendTimes(schedule.sendTimes)
              ? `Tasdiqlasangiz, birinchi yuborish: ${formatMoment(nextSendAt(schedule.sendTimes))}.`
              : "Tasdiqlasangiz, birinchi yuborish hozir boshlanadi; keyingilari tanlangan intervalda davom etadi."),
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "Tasdiqlash va boshlash", callback_data: scheduleData("activate"), style: "success" }],
                [{ text: "Panelga qaytish", callback_data: "userbot:panel", style: "primary" }],
              ],
            },
          },
        );
      } else if (action === "activate") {
        if (getSchedule().enabled) {
          await ctx.reply("ℹ️ Jadval allaqachon faol.\nAvval «To'xtatish» tugmasini bosing.");
          return;
        }
        const validation = await validateSchedule();
        if (validation.error) {
          await ctx.reply(validation.error, { reply_markup: panelKeyboard() });
          return;
        }
        await saveSchedule({
          enabled: true,
          nextRunAt: hasSendTimes(schedule.sendTimes) ? nextSendAt(schedule.sendTimes) : new Date(),
        });
        startScheduler();
        await showPanel(ctx, false, "✅ Jadval faollashtirildi.");
      } else if (action === "stop") {
        await saveSchedule({ enabled: false, nextRunAt: null });
        startScheduler();
        await showPanel(ctx, false, "⏸ Jadval to'xtatildi.");
      } else if (action === "unlink") {
        await ctx.reply("🔓 Akkaunt uzilsinmi?\nBarcha chat va xabar sozlamalari ham tozalanadi.", {
          reply_markup: {
            inline_keyboard: [[
              { text: "Ha, akkauntni uzish", callback_data: "userbot:unlink-confirm", style: "danger" },
              { text: "Bekor qilish", callback_data: "userbot:panel", style: "primary" },
            ]],
          },
        });
      } else if (action === "unlink-confirm") {
        await unlinkAccount();
        await showPanel(ctx, false, "✅ Telegram akkaunt uzildi.");
      }
    } catch (error) {
      console.error(`User scheduler ${doc._id} panel amali bajarilmadi:`, error.message);
      await ctx.reply(`Amal bajarilmadi: ${error.message}`, { reply_markup: panelKeyboard() });
    }
  });

  async function previewScheduledMessage(ctx, schedule) {
    if (!isValidMessageRef(schedule.messageRef)) {
      if (typeof schedule.message === "string" && schedule.message.trim()) {
        await ctx.reply(buildTextSendParams(schedule.message, {}).message);
      }
      return;
    }

    for (const messageId of schedule.messageRef.messageIds) {
      try {
        const preview = await ctx.api("copyMessage", {
          chat_id: ownerId,
          from_chat_id: ownerId,
          message_id: messageId,
          disable_notification: true,
        });
        const previewMessageId = preview?.message_id;
        if (!previewMessageId) continue;

        if (buildAutoFooter()) {
          const baseText = schedule.messageRef.description === "matn"
            ? schedule.messageRef.text || preview.text || ""
            : schedule.messageRef.text || preview.caption || "";
          if (baseText) {
            const withFooter = buildTextSendParams(baseText, schedule.messageRef);
            if (schedule.messageRef.description === "matn") {
              await ctx.api("editMessageText", {
                chat_id: ownerId,
                message_id: previewMessageId,
                text: withFooter.message,
                entities: withFooter.formattingEntities,
              });
            } else {
              await ctx.api("editMessageCaption", {
                chat_id: ownerId,
                message_id: previewMessageId,
                caption: withFooter.message,
                caption_entities: withFooter.formattingEntities,
              });
            }
          }
        }
      } catch (error) {
        console.error(`User scheduler ${doc._id} preview xabarini ko'rsata olmadi:`, error.message);
      }
    }
  }

  async function validateSchedule(id = activeScheduleId) {
    const schedule = getSchedule(id);
    if (!userClient) return { error: "Avval Telegram akkauntingizni ulang." };
    if (
      !hasScheduleMessage(schedule) ||
      (typeof schedule.message === "string" && schedule.message.length > 4096)
    ) {
      return { error: "Takror yuboriladigan xabarni tanlang yoki yuboring." };
    }
    const problem = timingProblem(schedule);
    if (problem) return { error: problem };
    if (!schedule.chatIds.length) return { error: "Kamida bitta guruh yoki kanalni tanlang." };
    const targets = await resolveSelectedTargets(schedule.chatIds);
    if (targets.length !== schedule.chatIds.length) {
      return { error: "Tanlangan chatlardan ayrimlari akkauntingizda topilmadi. Chatlar ro'yxatini yangilang." };
    }
    return { targets };
  }

  async function replyVariantSaved(ctx, scheduleId, count) {
    await ctx.reply(
      count < limits().variants
        ? `✅ ${count}-variant saqlandi. Yana yuboring yoki «Tayyor» ni bosing.`
        : `✅ ${count}-variant saqlandi. Bu eng ko'pi, «Tayyor» ni bosing.`,
      { reply_markup: { inline_keyboard: [[{ text: "✅ Tayyor", callback_data: scheduleData("variants", scheduleId), style: "success" }]] } },
    );
  }

  /** Vaqt haqidagi gapni AI'ga beradi. Javob bo'lmasa, sababini foydalanuvchiga o'zi aytib, null qaytaradi. */
  async function askTimeAi(ctx, turns, systemText) {
    if (timeTalk.busy) {
      await ctx.reply("⏳ Oldingi xabaringizni o'qiyapman, biroz kuting.");
      return;
    }
    const day = tashkentDay();
    if (timeTalk.day !== day) Object.assign(timeTalk, { day, count: 0 });
    if (timeTalk.count >= TIME_TALK_PER_DAY) {
      await ctx.reply("Bugun juda ko'p so'rov yubordingiz. Ertaga davom eting.");
      return;
    }
    timeTalk.busy = true;
    timeTalk.count += 1;
    try {
      bot.api("sendChatAction", { chat_id: ownerId, action: "typing" }).catch(() => {});
      const data = await generateMtprotoAiAnswer({
        contents: turns,
        systemInstruction: { parts: [{ text: systemText }] },
        generationConfig: { temperature: 0, responseMimeType: "application/json" },
      }).catch((error) => {
        console.error(`User scheduler ${doc._id} vaqtni AI o'qiy olmadi:`, error.message);
        return null;
      });
      if (!data) {
        await ctx.reply("⚠️ AI hozir ishlamayapti. Birozdan keyin qayta yozing.");
        return null;
      }
      return parseSendTimesAnswer((data.candidates?.[0]?.content?.parts || [])
        .filter((part) => typeof part.text === "string" && !part.thought).map((part) => part.text).join("")) || { action: "none" };
    } finally {
      timeTalk.busy = false;
    }
  }

  /** Post vaqtini foydalanuvchi oddiy gap bilan aytadi, AI uni jadvalga aylantiradi. */
  async function handleTimeTalk(ctx, value) {
    // Bir so'zli matn kod yoki parol bo'lishi mumkin: u AI'ga yuborilmaydi.
    const isStop = /^(?:to['‘’ʻʼ`]?xtat\S*|stop)$/i.test(value);
    if (!isStop && !/\p{L}.*\s|\s.*\p{L}/su.test(value)) return;
    const help = `💬 Post vaqtini yozsangiz, o'zim belgilab qo'yaman. Masalan: ${TIME_EXAMPLES}.\n\nQolgan sozlamalar: /start`;
    if (value.length > TIME_TALK_MAX_CHARS) {
      await ctx.reply(help);
      return;
    }
    if (Date.now() - timeTalk.at > TIME_TALK_TTL_MS) timeTalk.turns = [];
    const ids = scheduleIds();
    const turns = [...timeTalk.turns, { role: "user", parts: [{ text: value }] }];
    const answer = await askTimeAi(ctx, turns, buildSendTimesPrompt({
      schedules: ids.map((id) => {
        const { enabled, sendTimes } = getSchedule(id);
        return {
          name: scheduleName(id),
          active: id === activeScheduleId,
          enabled,
          times: hasSendTimes(sendTimes) ? { weekly: sendTimes.weekly || [], dates: sendTimes.dates || [] } : null,
        };
      }),
    }));
    if (!answer) return;
    timeTalk.turns = [...turns, { role: "model", parts: [{ text: JSON.stringify(answer) }] }].slice(-6);
    timeTalk.at = Date.now();
    if (answer.action === "ask" && typeof answer.text === "string" && answer.text.trim()) {
      await ctx.reply(answer.text.trim().slice(0, 500));
      return;
    }
    if (answer.action === "personal") {
      await ctx.reply("✉️ Shaxsiy chatlarga yuborish uchun: chatlarni tanlang, xabarni yozing va «🕘 Keyinroq yuborish» ni bosing.");
      await showPersonalMenu(ctx);
      return;
    }
    if (answer.action !== "times" && answer.action !== "stop") {
      await ctx.reply(help);
      return;
    }
    const id = answer.schedule == null ? activeScheduleId : ids[Number(answer.schedule)];
    if (!id || !scheduleExists(id)) {
      await ctx.reply("Qaysi jadval ekanini tushunmadim. Jadval nomini ham yozing.");
      return;
    }
    activeScheduleId = id;
    if (answer.action === "stop") {
      await saveSchedule({ enabled: false, nextRunAt: null }, id);
      startScheduler();
      await ctx.reply(`⏸ «${scheduleName(id)}» to'xtatildi.`);
      return;
    }
    await applySendTimes(ctx, id, normalizeSendTimes(answer));
  }

  async function applySendTimes(ctx, id, sendTimes) {
    if (!sendTimes) {
      await ctx.reply(`Vaqtni aniq tushunmadim yoki u o'tib ketgan. Kun va soatni yozing, masalan: ${TIME_EXAMPLES}.`);
      return;
    }
    const problem = timingProblem({ ...getSchedule(id), sendTimes });
    if (problem) {
      await ctx.reply(`⚠️ ${problem}`);
      return;
    }
    await saveSchedule({ sendTimes, enabled: false, nextRunAt: null }, id);
    startScheduler();
    const summary = `🗂 ${scheduleName(id)}\n🕘 ${formatSendTimes(sendTimes)} (Toshkent vaqti)`;
    const { error } = await validateSchedule(id);
    if (error) {
      await ctx.reply(`✅ Vaqt saqlandi.\n\n${summary}\n\n⚠️ Hali ishga tushmadi: ${error}`, { reply_markup: autoPanelKeyboard() });
      return;
    }
    const nextRunAt = nextSendAt(sendTimes);
    await saveSchedule({ enabled: true, nextRunAt }, id);
    startScheduler();
    await ctx.reply(
      `✅ Tushundim, jadval ishga tushdi.\n\n${summary}\n👥 Chatlar: ${getSchedule(id).chatIds.length} ta\n⏭ Keyingi yuborish: ${formatMoment(nextRunAt)}\n\n` +
        "Noto'g'ri bo'lsa, to'g'rilab yozing. To'xtatish uchun «to'xtat» deb yozing.",
    );
  }

  async function saveMessageReference(ctx, messageRef, notify = true) {
    const mode = inputModes.get(ownerId);
    const scheduleId = mode?.scheduleId || activeScheduleId;
    try {
      const sourceMessage = ctx.message;
      if (sourceMessage) {
        messageRef.entities =
          sourceMessage.entities ||
          sourceMessage.caption_entities ||
          [];
        messageRef.replyMarkup = sourceMessage.reply_markup || null;
      }
      if (typeof userClient?.getSourceBotPeer === "function") {
        await getSourceBotPeer();
      } else if (userClient) {
        await getSourceBotPeer();
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      let mtprotoMessageIds = null;
      if (messageRef.messageIds.length > 1) {
        mtprotoMessageIds = findMtprotoAlbumIds(messageRef.messageIds.length);
      } else {
        const mtprotoId = (await findSourceIds([ctx.message]))?.[0] || findMtprotoMessageId(ctx.message);
        if (mtprotoId) mtprotoMessageIds = [mtprotoId];
      }
      if (mtprotoMessageIds?.length === messageRef.messageIds.length) {
        messageRef.mtprotoMessageIds = mtprotoMessageIds;
      }
      const schedule = getSchedule(scheduleId);
      const saved = scheduleMessages(schedule).length;
      if (mode?.variant && saved) {
        if (saved >= limits().variants) throw new Error(`ko'pi bilan ${limits().variants} ta variant qo'shish mumkin.`);
        await saveSchedule({ variants: [...(schedule.variants || []), messageRef] }, scheduleId);
        if (notify) await replyVariantSaved(ctx, scheduleId, saved + 1);
        return;
      }
      await saveSchedule({
        message: "",
        messageRef,
        enabled: false,
        nextRunAt: null,
      }, scheduleId);
    } catch (error) {
      console.error(`User scheduler ${doc._id} xabarni saqlay olmadi:`, error.message);
      if (notify) await ctx.reply(`Xabarni saqlab bo'lmadi: ${error.message}`);
      return;
    }
    if (mode?.variant) {
      startScheduler();
      if (notify) await replyVariantSaved(ctx, scheduleId, 1);
      return;
    }
    inputModes.delete(ownerId);
    clearChatShareRequests();
    chatPickerActive = false;
    startScheduler();
    if (!notify) return;
    await ctx.reply("Xabar jadval uchun saqlandi.", {
      reply_markup: { remove_keyboard: true },
    });
    await showPanel(ctx, false, "Sozlama saqlandi.");
  }

  async function flushPendingAlbum(notify = true) {
    if (!pendingAlbum) return;
    const album = pendingAlbum;
    pendingAlbum = null;
    clearTimeout(album.timer);
    if (inputModes.get(ownerId)?.type !== "message") return;
    await saveMessageReference(album.ctx, {
      messageIds: album.messageIds,
      forwarded: album.forwarded,
      description: album.description,
      text: album.ctx.message?.caption || "",
    }, notify);
  }

  bot.onUpdate("message", async (ctx) => {
    if (!isOwnerPrivateChat(ctx)) return;
    const message = ctx.message;
    if (message.chat_shared) {
      await handleSharedChat(ctx, message.chat_shared);
      ctx.handled = true;
      return;
    }

    const text = typeof message.text === "string" ? message.text.trim() : "";
    if (text === "/cancel" && inputModes.has(ownerId)) {
      if (inputModes.get(ownerId)?.type === "personal-message") {
        selectedPersonalPeerIds.clear();
      }
      inputModes.delete(ownerId);
      if (pendingAlbum) {
        clearTimeout(pendingAlbum.timer);
        pendingAlbum = null;
      }
      await showPanel(ctx, false, "Kiritish bekor qilindi.");
      ctx.handled = true;
      return;
    }
    if (chatPickerActive && (text === "✅ Tanlov tugadi" || text === "Bekor qilish")) {
      clearChatShareRequests();
      chatPickerActive = false;
      await ctx.reply("Chat tanlash yakunlandi.", {
        reply_markup: { remove_keyboard: true },
      });
      await showPanel(ctx);
      ctx.handled = true;
      return;
    }

    const mode = inputModes.get(ownerId);
    if (mode?.type === "personal-message") {
      ctx.handled = true;
      if (!userClient) {
        inputModes.delete(ownerId);
        await ctx.reply("Telegram akkaunt ulanmagan. Akkaunt bo'limidan qayta ulang.");
        return;
      }
      if (!message.media_group_id) {
        await preparePersonalMessage(ctx, mode, [message]);
        return;
      }
      // Albom bo'laklari alohida keladi: hammasi yig'ilgach, bitta xabar sifatida tayyorlanadi.
      const groupId = String(message.media_group_id);
      if (mode.album?.groupId !== groupId) {
        clearTimeout(mode.album?.timer);
        mode.album = { groupId, messages: [], timer: null };
      }
      const { album } = mode;
      album.messages.push(message);
      clearTimeout(album.timer);
      album.timer = setTimeout(() => {
        if (inputModes.get(ownerId) !== mode || mode.album !== album) return;
        album.messages.sort((left, right) => left.message_id - right.message_id);
        preparePersonalMessage(ctx, mode, album.messages).catch((error) => {
          console.error(`User scheduler ${doc._id} shaxsiy albomni tayyorlay olmadi:`, error.message);
        });
      }, ALBUM_CAPTURE_DELAY_MS);
      return;
    }
    if (mode?.type !== "message") return;
    if (pendingAlbum && pendingAlbum.groupId !== String(message.media_group_id || "")) {
      await flushPendingAlbum();
      if (!inputModes.has(ownerId)) {
        ctx.handled = true;
        return;
      }
    }
    if (!Number.isSafeInteger(message.message_id) || message.message_id < 1) {
      await ctx.reply("Bu Telegram xabarini saqlab bo'lmadi. Qaytadan yuboring.");
      ctx.handled = true;
      return;
    }
    if (message.media_group_id) {
      if (!pendingAlbum) {
        pendingAlbum = {
          groupId: String(message.media_group_id),
          messageIds: [],
          forwarded: isForwardedFromAnotherUser(message),
          description: describeTelegramMessage(message),
          ctx,
          timer: null,
        };
      }
      if (!pendingAlbum.messageIds.includes(message.message_id)) {
        pendingAlbum.messageIds.push(message.message_id);
      }
      pendingAlbum.ctx = ctx;
      clearTimeout(pendingAlbum.timer);
      pendingAlbum.timer = setTimeout(() => {
        void flushPendingAlbum().catch((error) => {
          console.error(`User scheduler ${doc._id} albom xabarini saqlay olmadi:`, error.message);
        });
      }, ALBUM_CAPTURE_DELAY_MS);
      ctx.handled = true;
      return;
    }
    const messageRef = {
      messageIds: [message.message_id],
      forwarded: isForwardedFromAnotherUser(message),
      description: describeTelegramMessage(message),
      text: typeof message.text === "string"
        ? message.text
        : typeof message.caption === "string"
          ? message.caption
          : "",
    };
    await saveMessageReference(ctx, messageRef);
    ctx.handled = true;
  });

  bot.onText(/[\s\S]+/, async (ctx) => {
    if (!isOwnerPrivateChat(ctx)) return;
    if (typeof ctx.message?.text !== "string") return;
    const mode = inputModes.get(ownerId);
    const value = ctx.text.trim();
    if (!mode) {
      if (!AiKeys || !value || value.startsWith("/") || chatPickerActive || ctx.message.forward_origin) return;
      ctx.handled = true;
      await handleTimeTalk(ctx, value);
      return;
    }
    try {
      if (mode.type === "interval") {
        const intervalSeconds = parseInterval(value);
        const problem = timingProblem({ intervalSeconds });
        if (problem) throw new Error(problem);
        await saveSchedule({ intervalSeconds, sendTimes: null, enabled: false, nextRunAt: null }, mode.scheduleId);
        startScheduler();
      } else if (mode.type === "schedule-name") {
        if (!value || value.length > SCHEDULE_NAME_MAX) {
          throw new Error(`Nom 1–${SCHEDULE_NAME_MAX} belgidan iborat bo'lsin.`);
        }
        await saveSchedule({ name: value }, mode.scheduleId);
        inputModes.delete(ownerId);
        await showSchedules(ctx);
        return;
      } else if (mode.type === "ai-business") {
        if (!value || value.length > BUSINESS_FIELD_MAX) {
          throw new Error(`Matn ${BUSINESS_FIELD_MAX} belgidan oshmasin (hozir ${value.length}). Qisqartirib qayta yuboring.`);
        }
        await saveBusinessField(mode.field, value);
        inputModes.delete(ownerId);
        await showBusiness(ctx);
        return;
      } else if (mode.type === "balance-topup") {
        const amount = Number(value.replace(/\s/g, ""));
        if (!Number.isSafeInteger(amount) || amount <= 0) {
          throw new Error("Summani musbat butun so'mda yuboring.");
        }
        const result = await tolovPayments.create(ownerId, { purpose: "balance", amount });
        inputModes.delete(ownerId);
        await replyAutoPayment(ctx, result);
        return;
      } else if (mode.type === "personal-time") {
        await handlePersonalTime(ctx, mode, value);
        return;
      } else if (mode.type === "ai-hours") {
        await saveAiHours(parseHoursRange(value));
        inputModes.delete(ownerId);
        await showAiHours(ctx);
        return;
      } else if (mode.type === "ai-censorship") {
        if (value.length > 4000) {
          throw new Error("Senzura matni 4000 belgidan oshmasin.");
        }
        const censorship = /^standart$/i.test(value) ? "" : value;
        await Bots.updateOne(
          {},
          { $set: { aiCensorship: censorship } },
        );
        doc.aiCensorship = censorship;
      } else if (mode.type === "ai-excluded-username") {
        const result = await addAiExcludedUsernames(value);
        inputModes.delete(ownerId);
        await ctx.reply(
          `✅ AI chekloviga qo‘shildi: ${result.added} ta.\n` +
          `Oldin cheklangan: ${result.alreadyExcluded} ta.`,
        );
        await showAiExcludedChats(ctx);
        return;
      } else {
        return;
      }
      inputModes.delete(ownerId);
      await showPanel(ctx, false, "Sozlama saqlandi.");
    } catch (error) {
      await ctx.reply(error.message);
    }
  });

  return {
    start,
    delete: deleteRuntime,
    cancelPending,
    handleApiRequest,
    isAccountConnected: () => Boolean(userClient),
    async stop() {
      await stopRuntime();
    },
  };
}

function registerUserScheduler(bot, options) {
  const { doc, Bots, UserSchedulerUsers } = options;
  const encryptSecret = options.encryptSecret;
  const decryptSecret = options.decryptSecret;
  const createSessionBot = options.createSessionBot ||
    ((token, botOptions) => new BotConstructor(token, botOptions));
  const sessions = new Map();
  const pendingSessions = new Map();
  let migrationPromise = null;
  let stopping = false;
  const tolovApi = options.tolovApi || createTolovApi({
    getCredentials: () => {
      const settings = doc.premiumSettings?.tolovApi || {};
      if (!settings.shopKeyEncrypted) {
        return { shopId: settings.shopId, shopKey: "" };
      }
      if (typeof decryptSecret !== "function") {
        throw new Error("TolovAPI kalitini ochish uchun shifrlash konfiguratsiyasi mavjud emas.");
      }
      return {
        shopId: settings.shopId,
        shopKey: decryptSecret(settings.shopKeyEncrypted),
      };
    },
    isConfigured: () => Boolean(
      doc.premiumSettings?.tolovApi?.shopId &&
      doc.premiumSettings?.tolovApi?.shopKeyEncrypted
    ),
  });
  const tolovPayments = options.tolovPayments || createTolovPaymentService({
    botId: doc._id,
    UserSchedulerUsers,
    api: tolovApi,
    notifyUser: (userId, text) => bot.sendMessage(userId, text),
    onPaymentApplied: updateUserRuntime,
  });
  const AiKeys = options.AiKeys;
  const AiUsers = options.AiUsers;
  const aiInputMode = new Map();
  const aiInFlight = new Set();
  const activeAiUsers = new Set();

  function aiConversationId(ctx) {
    const chatId = ctx.chat?.id;
    const userId = ctx.from?.id;
    if (!chatId || !userId) return null;
    return ctx.chat?.type === "private" ? `private:${userId}` : `${chatId}:${userId}`;
  }

  function aiHtml(text) {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  const aiUsageDay = (date = new Date()) =>
    new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" }).format(date);

  function nextAiUsageReset() {
    const [year, month, day] = aiUsageDay().split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day + 1) - 5 * 60 * 60 * 1000);
  }

  function formatAiTime(date) {
    return new Date(date).toLocaleString("uz-UZ", {
      timeZone: "Asia/Tashkent",
      dateStyle: "short",
      timeStyle: "short",
    });
  }

  async function addUserbotAiKey(rawKey) {
    const key = String(rawKey || "").trim();
    if (!/^[A-Za-z0-9_.\-]{20,200}$/.test(key)) return "format";
    const hash = crypto.createHash("sha256").update(key).digest("hex");
    if (await AiKeys.findOne({ hash })) return "duplicate";
    const legacyKey = await AiKeys.findOne({ hash: { $exists: false } });
    if (legacyKey?.keyEncrypted && typeof decryptSecret === "function") {
      try {
        if (decryptSecret(legacyKey.keyEncrypted) === key) return "duplicate";
      } catch (error) {
        throw new Error(`Avvalgi Gemini kalitini tekshirib bo‘lmadi: ${error.message}`);
      }
    }
    const keyEncrypted = await encryptSecret(key);
    if (typeof keyEncrypted !== "string" || !keyEncrypted) {
      throw new Error("Gemini API kalitini shifrlab saqlab bo'lmadi.");
    }
    try {
      await AiKeys.insertOne({
        _id: crypto.randomBytes(6).toString("hex"),
        hash,
        keyEncrypted,
        mask: `${key.slice(0, 6)}…${key.slice(-4)}`,
        active: true,
        priority: (await AiKeys.countDocuments({})) + 1,
        uses: 0,
        usesToday: 0,
        usesDay: null,
        tokens: 0,
        tokensToday: 0,
        tokensDay: null,
        fails: 0,
        cooldownUntil: null,
        lastError: null,
        lastUsedAt: new Date(0),
        addedAt: new Date(),
      });
    } catch (error) {
      if (error.code === 11000) return "duplicate";
      throw error;
    }
    return "added";
  }

  async function showUserbotAiPanel(ctx, requestedPage = 0) {
    const keys = AiKeys ? await AiKeys.find({}).toArray() : [];
    keys.sort((left, right) => (Number(left.priority) || 0) - (Number(right.priority) || 0));
    const pageSize = 10;
    const pageCount = Math.max(1, Math.ceil(keys.length / pageSize));
    const page = Math.max(0, Math.min(pageCount - 1, requestedPage));
    const visibleKeys = keys.slice(page * pageSize, (page + 1) * pageSize);
    const today = aiUsageDay();
    const resetAt = formatAiTime(nextAiUsageReset());
    const keyLines = keys.length
      ? visibleKeys.map((key, index) => {
          const cooldownUntil = key.cooldownUntil ? new Date(key.cooldownUntil) : null;
          const cooling = cooldownUntil && cooldownUntil > new Date();
          const status = key.active === false
            ? "🔴 o‘chirilgan"
            : cooling
              ? `⏳ cooldown: ${formatAiTime(cooldownUntil)}`
              : "🟢 faol";
          const uses = key.usesDay === today ? Number(key.usesToday) || 0 : 0;
          const tokens = key.tokensDay === today ? Number(key.tokensToday) || 0 : 0;
          return (
            `${page * pageSize + index + 1}. <code>${aiHtml(String(key.mask || key._id))}</code> — ${status}\n` +
            `   Bugun: ${uses} so‘rov · ${tokens.toLocaleString("uz-UZ")} token\n` +
            `   Jami: ${Number(key.uses) || 0} so‘rov · ${(Number(key.tokens) || 0).toLocaleString("uz-UZ")} token`
          );
        }).join("\n\n")
      : "Hali Gemini API kaliti qo‘shilmagan.";
    const aiUsers = typeof AiUsers?.countDocuments === "function"
      ? await AiUsers.countDocuments({})
      : 0;
    await ctx.reply(
      "🧠 <b>User Bot AI sozlamalari</b>\n\n" +
        `Model: <code>${USERBOT_GEMINI_MODEL}</code>\n` +
        `API kalitlar: <b>${keys.length}</b> · Sahifa ${page + 1}/${pageCount} · AI foydalanuvchilari: <b>${aiUsers}</b>\n\n` +
        `${keyLines}\n\n` +
        `📆 Lokal sarf hisobi Toshkent vaqti bilan ${resetAt} da yangilanadi.\n` +
        "Google API aniq quota foizi/reset vaqtini bermaydi. 429 cooldown ko‘rsatiladi va limitga urilgan kalitdan keyingisiga avtomatik o‘tiladi.",
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "➕ API kalit qo‘shish", callback_data: "userbot:ai:key" }],
            ...visibleKeys.map((key) => [{
              text: `🗑 ${String(key.mask || key._id).slice(0, 24)}`,
              callback_data: `userbot:ai:remove:${key._id}`,
              style: "danger",
            }]),
            ...(pageCount > 1
              ? [[
                  ...(page > 0 ? [{ text: "⬅️ Oldingi", callback_data: `userbot:ai:page:${page - 1}` }] : []),
                  ...(page + 1 < pageCount ? [{ text: "Keyingi ➡️", callback_data: `userbot:ai:page:${page + 1}` }] : []),
                ]]
              : []),
            ...(keys.length > 1
              ? [[{ text: "🗑 Barcha kalitlarni o‘chirish", callback_data: "userbot:ai:remove-all", style: "danger" }]]
              : []),
            [{ text: "🔄 Yangilash", callback_data: "userbot:ai" }],
            [{ text: "⬅️ Bosh menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function migrateLegacyOwnerSession() {
    if (migrationPromise) return migrationPromise;
    migrationPromise = (async () => {
      if (!doc.userSessionEncrypted && !doc.userAccount && !doc.userSchedule) return;
      const filter = { botId: doc._id, userId: doc.ownerId };
      const legacySession = {
        botId: doc._id,
        userId: doc.ownerId,
        createdAt: new Date(),
        ...(
          doc.userSessionEncrypted
            ? { userSessionEncrypted: doc.userSessionEncrypted }
            : {}
        ),
        ...(doc.userAccount ? { userAccount: doc.userAccount } : {}),
        ...(doc.userSchedule ? { userSchedule: doc.userSchedule } : {}),
      };
      await UserSchedulerUsers.updateOne(
        filter,
        { $setOnInsert: legacySession },
        { upsert: true },
      );
      const result = await Bots.updateOne(
        { _id: doc._id, ownerId: doc.ownerId },
        { $unset: {
          userSessionEncrypted: "",
          userAccount: "",
          userSchedule: "",
        } },
      );
      if (result?.matchedCount !== 1) {
        throw new Error("Eski User Bot sozlamalarini yangi saqlash tizimiga ko'chirib bo'lmadi.");
      }
      delete doc.userSessionEncrypted;
      delete doc.userAccount;
      delete doc.userSchedule;
    })();
    // Vaqtinchalik baza xatosi botni qayta ishga tushirilguncha to'xtatib qo'ymasin.
    migrationPromise.catch(() => { migrationPromise = null; });
    return migrationPromise;
  }

  async function loadOrCreateUserRecord(userId) {
    const filter = { botId: doc._id, userId };
    await UserSchedulerUsers.updateOne(
      filter,
      {
        $setOnInsert: {
          botId: doc._id,
          userId,
          userSchedule: { ...EMPTY_SCHEDULE },
          balance: 0,
          createdAt: new Date(),
        },
      },
      { upsert: true },
    );
    const record = await UserSchedulerUsers.findOne(filter);
    if (!record) throw new Error("Foydalanuvchi sozlamasini bazadan olib bo'lmadi.");
    return record;
  }

  async function getUserbotAiAccess(userId) {
    await migrateLegacyOwnerSession();
    const record = await loadOrCreateUserRecord(userId);
    const accountLinked = Boolean(record.userSessionEncrypted || record.userAccount);
    if (!accountLinked) {
      return { allowed: false, reason: "account", record };
    }

    const premiumUntil = record.premiumUntil instanceof Date
      ? record.premiumUntil
      : record.premiumUntil
        ? new Date(record.premiumUntil)
        : null;
    if (premiumUntil && premiumUntil > new Date()) {
      return { allowed: true, reason: "premium", record, premiumUntil };
    }

    let trialUntil = record.aiTrialUntil instanceof Date
      ? record.aiTrialUntil
      : record.aiTrialUntil
        ? new Date(record.aiTrialUntil)
        : null;
    if (!trialUntil) {
      const { trialHours } = getTariffLimits(doc.premiumSettings).free;
      if (!trialHours) return { allowed: false, reason: "premium", record };
      trialUntil = new Date(Date.now() + trialHours * HOUR_MS);
      await UserSchedulerUsers.updateOne(
        { botId: doc._id, userId },
        {
          $set: {
            aiTrialStartedAt: new Date(),
            aiTrialUntil: trialUntil,
          },
        },
      );
      record.aiTrialUntil = trialUntil;
      record.aiTrialStartedAt = new Date();
    }
    if (trialUntil > new Date()) {
      return { allowed: true, reason: "trial", record, trialUntil };
    }
    return { allowed: false, reason: "premium", record };
  }

  const aiFailureReports = new Map();
  /** AI nega javob bermayotganini bot egasiga aytadi; bir xil sabab takror yuborilmaydi. */
  function reportAiFailure(kind, detail) {
    const wait = kind === "no-keys" ? 24 * HOUR_MS : HOUR_MS;
    if (Date.now() - (aiFailureReports.get(kind) || 0) < wait) return;
    aiFailureReports.set(kind, Date.now());
    bot.sendMessage(
      doc.ownerId,
      `⚠️ User Bot AI javob berishda muammo:\n${String(detail).slice(0, 500)}\n\n` +
        "Gemini kalitlarini tekshiring yoki yangi kalit qo'shing.",
      { reply_markup: { inline_keyboard: [[{ text: "🧠 AI sozlamalari", callback_data: "userbot:ai" }]] } },
    ).catch((error) => {
      console.error(`User scheduler ${doc._id} AI xatosi haqida egasiga xabar berolmadi:`, error.message);
    });
  }

  async function createUserRuntime(userId, startRuntime = true) {
    if (!Number.isSafeInteger(userId) || userId < 1) {
      throw new Error("Telegram foydalanuvchisi ID'si noto'g'ri.");
    }
    if (stopping) throw new Error("User Bot hozir to'xtatilmoqda.");
    await migrateLegacyOwnerSession();
    const record = await loadOrCreateUserRecord(userId);
    const premiumUntil = record.premiumUntil instanceof Date
      ? record.premiumUntil
      : record.premiumUntil
        ? new Date(record.premiumUntil)
        : null;
    const sessionDoc = {
      ...doc,
      ownerId: userId,
      userSchedule: record.userSchedule || { ...EMPTY_SCHEDULE },
      balance: Number(record.balance) || 0,
      premiumUntil,
      aiTrialUntil: record.aiTrialUntil || null,
      aiTrialStartedAt: record.aiTrialStartedAt || null,
      aiEnabled: record.aiEnabled !== false,
      aiCensorship: typeof record.aiCensorship === "string" ? record.aiCensorship : "",
      aiExcludedChats: Array.isArray(record.aiExcludedChats) ? record.aiExcludedChats : [],
      aiBusiness: record.aiBusiness || {},
      aiPauseMinutes: record.aiPauseMinutes,
      aiHours: record.aiHours || null,
      aiLeadNotify: record.aiLeadNotify !== false,
      aiEndNotifiedFor: record.aiEndNotifiedFor || "",
      extraSchedules: record.extraSchedules || {},
      personalPlans: record.personalPlans || {},
      personalExcluded: Array.isArray(record.personalExcluded) ? record.personalExcluded : [],
      userStats: record.userStats || null,
    };
    // Premium holati har safar muddatdan hisoblanadi: runtime uzoq ishlasa
    // ham muddati tugagan Premium avtomatik o'chadi.
    Object.defineProperty(sessionDoc, "premium", {
      configurable: true,
      enumerable: true,
      get() {
        const until = this.premiumUntil ? new Date(this.premiumUntil) : null;
        return Boolean(until && until.getTime() > Date.now());
      },
      set() {},
    });
    for (const field of ["userSessionEncrypted", "userAccount", "aiCensorship", "aiExcludedChats"]) {
      if (record[field] !== undefined) sessionDoc[field] = record[field];
      else delete sessionDoc[field];
    }
    const userBot = createSessionBot(bot.token, bot.options);
    const sessionCollection = {
      updateOne: (_filter, update, updateOptions) =>
        UserSchedulerUsers.updateOne(
          { botId: doc._id, userId },
          update,
          updateOptions,
        ),
    };
    const controls = registerUserSchedulerSession(userBot, {
      ...options,
      doc: sessionDoc,
      Bots: sessionCollection,
      tolovPayments,
      reportAiFailure,
      getPremiumSettings: () => doc.premiumSettings,
    });
    const entry = { bot: userBot, controls, doc: sessionDoc };
    try {
      if (startRuntime) await controls.start();
    } catch (error) {
      await controls.stop().catch(() => {});
      throw error;
    }
    sessions.set(userId, entry);
    return entry;
  }

  async function getUserRuntime(userId, startRuntime = true) {
    const existing = sessions.get(userId);
    if (existing) return existing;
    const pending = pendingSessions.get(userId);
    if (pending) return pending;
    const creation = createUserRuntime(userId, startRuntime);
    pendingSessions.set(userId, creation);
    try {
      return await creation;
    } finally {
      if (pendingSessions.get(userId) === creation) pendingSessions.delete(userId);
    }
  }

  async function dispatchUpdate(ctx) {
    if (
      ctx.chat?.type !== "private" ||
      !Number.isSafeInteger(ctx.from?.id) ||
      ctx.from.id < 1
    ) return;
    ctx.handled = true;
    try {
      const runtime = await getUserRuntime(ctx.from.id);
      await runtime.bot.processUpdate(ctx.update);
    } catch (error) {
      console.error(`User scheduler ${doc._id} ${ctx.from.id} foydalanuvchi so'rovini bajara olmadi:`, error.message);
      await ctx.reply("User Bot so'rovni bajara olmadi. Birozdan keyin qayta urinib ko'ring.");
    }
  }

  function getPremiumSettings() {
    const settings = doc.premiumSettings && typeof doc.premiumSettings === "object"
      ? doc.premiumSettings
      : {};
    const stars = settings.stars && typeof settings.stars === "object"
      ? settings.stars
      : {};
    return {
      stars: {
        1: Number(stars[1]) || 100,
        3: Number(stars[3]) || 250,
        12: Number(stars[12]) || 800,
      },
      tolovApiPrices: getTolovPremiumPrices(settings),
    };
  }

  async function getPremiumStatus(userId) {
    const record = await loadOrCreateUserRecord(userId);
    const premiumUntil = record.premiumUntil instanceof Date
      ? record.premiumUntil
      : record.premiumUntil
        ? new Date(record.premiumUntil)
        : null;
    return {
      active: Boolean(premiumUntil && premiumUntil > new Date()),
      premiumUntil,
      balance: Number(record.balance) || 0,
    };
  }

  async function showPremium(ctx) {
    const status = await getPremiumStatus(ctx.from.id);
    const premiumSettings = getPremiumSettings();
    const { free, premium } = getTariffLimits(doc.premiumSettings);
    const activeStatus = status.active
      ? `✅ Faol: ${status.premiumUntil.toLocaleDateString("uz-UZ")} gacha`
      : "🔴 Faol emas";
    await ctx.reply(
      `⭐ <b>PREMIUM TARIF</b>\n\n` +
        `<blockquote><b>Bepul</b>\n` +
        `${chatsText(free.chats)} • ${free.schedules} ta jadval • 1 ta akkaunt\n` +
        `Interval: kamida ${durationText(free.intervalSeconds)}\n` +
        `${free.ad ? "Xabar oxirida reklama bor" : "Reklamasiz"}</blockquote>\n\n` +
        `<blockquote><b>Premium</b>\n` +
        `${chatsText(premium.chats)} • ${premium.schedules} tagacha jadval • 1 ta akkaunt\n` +
        `Interval: kamida ${durationText(premium.intervalSeconds)}\n` +
        `Rasm, video, fayl, emoji • reklamasiz</blockquote>\n\n` +
        `${activeStatus}  |  Balans: ${status.balance.toLocaleString("uz-UZ")} so'm`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [
              { text: `⭐ 1 oy • ${premiumSettings.stars[1]}`, callback_data: "premium:buy:1", style: "primary" },
              { text: `⭐ 3 oy • ${premiumSettings.stars[3]}`, callback_data: "premium:buy:3", style: "primary" },
              { text: `⭐ 12 oy • ${premiumSettings.stars[12]}`, callback_data: "premium:buy:12", style: "primary" },
            ],
            ...(tolovPayments.isConfigured()
              ? [
                  [
                    { text: "💳 Avto to'lov", callback_data: "premium:autopay", style: "success" },
                    { text: "💰 Balansdan", callback_data: "premium:balance", style: "success" },
                  ],
                ]
              : [[{ text: "💰 Balansdan", callback_data: "premium:balance", style: "success" }]]),
            [
              { text: "📋 Tarifim", callback_data: "premium:mine" },
              { text: "🧾 To'lovlar", callback_data: "premium:history" },
            ],
            [{ text: "⬅️ Asosiy menyu", callback_data: "userbot:home" }],
          ],
        },
      },
    );
  }

  async function sendPremiumInvoice(ctx, months) {
    const plan = PREMIUM_PLANS[months];
    if (!plan) return;
    const premiumSettings = getPremiumSettings();
    const { premium } = getTariffLimits(doc.premiumSettings);
    const payload = `userbot_premium_${doc._id}_${ctx.from.id}_${months}_${crypto.randomBytes(8).toString("hex")}`;
    await UserSchedulerUsers.updateOne(
      { botId: doc._id, userId: ctx.from.id },
      { $set: { pendingPremiumPayload: payload } },
      { upsert: true },
    );
    await bot.api("sendInvoice", {
      chat_id: ctx.chat.id,
      title: `User Bot — ${plan.label} Premium`,
      description: `${chatsText(premium.chats)}, ${durationText(premium.intervalSeconds)} interval, premium emoji va reklamasiz xabarlar.`,
      payload,
      provider_token: "",
      currency: "XTR",
      prices: [{ label: plan.label, amount: premiumSettings.stars[months] }],
    });
  }

  bot.onCallbackData(/^userbot:ai(?::(key|remove-all|remove:[\w-]+|page:\d+))?$/, async (ctx, match) => {
    await ctx.answer();
    const action = match[1];
    if (
      action === "key" ||
      action === "remove-all" ||
      action?.startsWith("remove:") ||
      action?.startsWith("page:")
    ) {
      if (ctx.chat?.type !== "private" || ctx.from?.id !== doc.ownerId) {
        await ctx.answer({ text: "AI API kalitini faqat bot egasi sozlaydi." });
        return;
      }
    }
    if (action === "key") {
      aiInputMode.set(doc.ownerId, true);
      await ctx.reply(
        "🔑 <b>Gemini API kalitini yuboring</b>\n\n" +
          "Kalit Google AI Studio’dan olinadi. Xabar xavfsizlik uchun o‘chiriladi.\n" +
          "Bekor qilish: /cancel",
        { parse_mode: "HTML" },
      );
      return;
    }
    if (action === "remove-all") {
      if (AiKeys) await AiKeys.deleteMany({});
      aiInputMode.delete(doc.ownerId);
      await ctx.reply("🧠 Barcha Gemini API kalitlari o‘chirildi.");
      await showUserbotAiPanel(ctx);
      return;
    }
    if (action?.startsWith("remove:")) {
      const keyId = action.slice("remove:".length);
      if (AiKeys) await AiKeys.deleteOne({ _id: keyId });
      await ctx.reply("🧠 Tanlangan Gemini API kaliti o‘chirildi.");
      await showUserbotAiPanel(ctx);
      return;
    }
    if (action?.startsWith("page:")) {
      await showUserbotAiPanel(ctx, Number(action.slice("page:".length)));
      return;
    }
    if (ctx.from?.id === doc.ownerId) {
      await showUserbotAiPanel(ctx);
      return;
    }
    await ctx.answer({ text: "AI faqat ulangan Telegram akkaunt chatlariga javob beradi." });
  });

  bot.onText(/[\s\S]+/, async (ctx) => {
    if (!ctx.chat || !ctx.from) return;
    const text = typeof ctx.message?.text === "string" ? ctx.message.text.trim() : "";
    if (
      ctx.chat.type === "private" &&
      ctx.from.id === doc.ownerId &&
      aiInputMode.get(doc.ownerId)
    ) {
      aiInputMode.delete(doc.ownerId);
      ctx.handled = true;
      await bot.api("deleteMessage", {
        chat_id: ctx.chat.id,
        message_id: ctx.message.message_id,
      }).catch(() => {});
      if (text.startsWith("/")) {
        await ctx.reply("API kalit kiritish bekor qilindi.");
        return;
      }
      if (!AiKeys || typeof encryptSecret !== "function") {
        await ctx.reply("Gemini API kalitlarini saqlash sozlanmagan.");
        return;
      }
      const submittedKeys = text.split(/[\r\n,;]+/).map((value) => value.trim()).filter(Boolean);
      if (!submittedKeys.length) {
        await ctx.reply("Gemini API kalit formatini tekshiring.");
        return;
      }
      let added = 0;
      let duplicates = 0;
      let invalid = 0;
      try {
        for (const submittedKey of submittedKeys) {
          const result = await addUserbotAiKey(submittedKey);
          if (result === "added") added += 1;
          else if (result === "duplicate") duplicates += 1;
          else invalid += 1;
        }
      } catch (error) {
        await ctx.reply(`Gemini kalitlarini saqlashda xatolik: ${error.message}`);
        return;
      }
      await ctx.reply(
        `✅ Qo‘shildi: ${added}\n` +
        `♻️ Oldin bor: ${duplicates}\n` +
        `⚠️ Noto‘g‘ri format: ${invalid}`,
      );
      await showUserbotAiPanel(ctx);
    }
  });

  bot.onUpdate("message", async (ctx) => {
    if (
      ctx.chat?.type === "private" &&
      ctx.from?.id === doc.ownerId &&
      aiInputMode.get(doc.ownerId)
    ) {
      return;
    }
    await dispatchUpdate(ctx);
  });

  bot.command("start", dispatchUpdate);
  bot.command("cancel", async (ctx) => {
    if (ctx.chat?.type === "private" && ctx.from?.id === doc.ownerId && aiInputMode.delete(doc.ownerId)) {
      await ctx.reply("🚫 AI API kalit kiritish bekor qilindi.");
      return;
    }
    await dispatchUpdate(ctx);
  });
  bot.onCallbackData(/^userbot:(.+)$/, dispatchUpdate);
  bot.onCallbackData(/^premium:(show|mine|history|duration|autopay|balance)$/, async (ctx, match) => {
    await ctx.answer();
    if (ctx.chat?.type !== "private") return;
    const action = match[1];
    if (action === "show") {
      await showPremium(ctx);
      return;
    }
    if (action === "mine") {
      const status = await getPremiumStatus(ctx.from.id);
      await ctx.reply(
        status.active
          ? `⭐ Premium faol\nAmal qilish muddati: ${status.premiumUntil.toLocaleDateString("uz-UZ")} gacha\nReklama: o‘chirilgan`
          : "⭐ Sizda hozir Premium yo'q.",
        { reply_markup: { inline_keyboard: [[{ text: "⭐ Premiumni ko'rish", callback_data: "premium:show", style: "success" }]] } },
      );
      return;
    }
    if (action === "history") {
      const record = await loadOrCreateUserRecord(ctx.from.id);
      const history = Array.isArray(record.premiumHistory) ? record.premiumHistory : [];
      const lines = history.length
        ? history.slice(-10).reverse().map((item) =>
            `${new Date(item.paidAt).toLocaleDateString("uz-UZ")} — ${item.plan}` +
              (item.method === "tolovapi"
                ? " (TolovAPI)"
                : item.method === "balance"
                  ? " (balans)"
                  : " (Stars)"),
          ).join("\n")
        : "To'lovlar topilmadi.";
      await ctx.reply(`📨 Premium to'lov tarixi\n\n${lines}`);
      return;
    }
    if (action === "autopay") {
      if (!tolovPayments.isConfigured()) {
        await ctx.reply("TolovAPI hozircha sozlanmagan. Bot egasi admin panelida Shop ID va Shop Key kiritsin.");
        return;
      }
      const { tolovApiPrices } = getPremiumSettings();
      await ctx.reply("TolovAPI orqali Premium muddatini tanlang:", {
        reply_markup: {
          inline_keyboard: [1, 3, 12].map((months) => [{
            text: `${PREMIUM_PLANS[months].label} — ${tolovApiPrices[months].toLocaleString("uz-UZ")} so'm`,
            callback_data: `premium:autobuy:${months}`,
            style: "primary",
          }]),
        },
      });
      return;
    }
    if (action === "balance") {
      const status = await getPremiumStatus(ctx.from.id);
      const { tolovApiPrices } = getPremiumSettings();
      await ctx.reply(
        `🆔 Telegram ID: ${ctx.from.id}\n` +
          `Balans: ${status.balance.toLocaleString("uz-UZ")} so'm\nBalansdan Premium muddatini tanlang:`,
        {
          reply_markup: {
            inline_keyboard: [1, 3, 12].map((months) => [{
              text: `${PREMIUM_PLANS[months].label} — ${tolovApiPrices[months].toLocaleString("uz-UZ")} so'm`,
              callback_data: `premium:balance:${months}`,
              style: "primary",
            }]),
          },
        },
      );
      return;
    }
    if (action === "duration") {
      const premiumSettings = getPremiumSettings();
      await ctx.reply("📅 Premium muddatini tanlang:", {
        reply_markup: {
          inline_keyboard: [
            ...[1, 3, 12].map((months) => [{
              text: `${PREMIUM_PLANS[months].label} — ⭐ ${premiumSettings.stars[months]}`,
              callback_data: `premium:buy:${months}`,
              style: "primary",
            }]),
          ],
        },
      });
    }
  });
  bot.onCallbackData(/^premium:buy:(1|3|12)$/, async (ctx, match) => {
    await ctx.answer();
    if (ctx.chat?.type !== "private") return;
    await sendPremiumInvoice(ctx, Number(match[1]));
  });

  bot.onCallbackData(/^premium:autobuy:(1|3|12)$/, async (ctx, match) => {
    await ctx.answer();
    if (ctx.chat?.type !== "private") return;
    const months = Number(match[1]);
    const amount = getPremiumSettings().tolovApiPrices[months];
    try {
      const result = await tolovPayments.create(ctx.from.id, {
        purpose: "premium",
        amount,
        months,
      });
      const reply = getTolovPaymentReply(result);
      await ctx.reply(reply.text, reply.reply_markup ? { reply_markup: reply.reply_markup } : {});
    } catch (error) {
      console.error(`User scheduler ${doc._id} TolovAPI Premium to'lovini yarata olmadi:`, error.message);
      await ctx.reply(`TolovAPI to'lovini yaratib bo'lmadi: ${error.message}`);
    }
  });

  bot.onCallbackData(/^premium:balance:(1|3|12)$/, async (ctx, match) => {
    await ctx.answer();
    if (ctx.chat?.type !== "private") return;
    const months = Number(match[1]);
    const plan = PREMIUM_PLANS[months];
    const prices = getPremiumSettings().tolovApiPrices;
    try {
      const result = await purchasePremiumWithBalance({
        UserSchedulerUsers,
        botId: doc._id,
        userId: ctx.from.id,
        months,
        prices,
      });
      if (result.status === "insufficient") {
        const topupButton = tolovPayments.isConfigured()
          ? {
              text: "💳 Balansni TolovAPI orqali to'ldirish",
              callback_data: "userbot:balance",
              style: "success",
            }
          : {
              text: "⭐ Premium tarifini ko'rish",
              callback_data: "premium:show",
              style: "primary",
            };
        await ctx.reply(
          `Balansingizda mablag' yetarli emas. Kerak: ${result.amount.toLocaleString("uz-UZ")} so'm; ` +
            `mavjud: ${result.currentBalance.toLocaleString("uz-UZ")} so'm.`,
          {
            reply_markup: {
              inline_keyboard: [[topupButton]],
            },
          },
        );
        return;
      }
      const runtime = sessions.get(ctx.from.id);
      if (runtime && result.user) {
        runtime.doc.balance = Number(result.user.balance) || 0;
        runtime.doc.premiumUntil = result.premiumUntil;
      }
      await ctx.reply(
        `Balansdan ${result.amount.toLocaleString("uz-UZ")} so'm yechildi.\n` +
          `${plan.label} Premium ${result.premiumUntil.toLocaleDateString("uz-UZ")} gacha faollashtirildi.`,
      );
    } catch (error) {
      console.error(`User scheduler ${doc._id} balansdan Premium xaridini bajara olmadi:`, error.message);
      await ctx.reply(`Premium xaridini bajarib bo'lmadi: ${error.message}`);
    }
  });

  bot.onUpdate("pre_checkout_query", async (ctx) => {
    const record = await UserSchedulerUsers.findOne({
      botId: doc._id,
      userId: ctx.from.id,
      pendingPremiumPayload: ctx.preCheckoutQuery.invoice_payload,
    });
    await ctx.answerPreCheckout(Boolean(record), record ? undefined : "To'lov eskirgan. Qayta urinib ko'ring.");
  });

  bot.onUpdate("successful_payment", async (ctx) => {
    const payment = ctx.message.successful_payment;
    if (payment.currency !== "XTR") return;
    const record = await UserSchedulerUsers.findOne({
      botId: doc._id,
      userId: ctx.from.id,
      pendingPremiumPayload: payment.invoice_payload,
    });
    if (!record) return;
    const match = String(payment.invoice_payload).match(/^userbot_premium_(\d+)_(\d+)_(1|3|12)_/);
    if (!match) return;
    const months = Number(match[3]);
    const plan = PREMIUM_PLANS[months];
    const now = new Date();
    const currentUntil = record.premiumUntil instanceof Date
      ? record.premiumUntil
      : record.premiumUntil
        ? new Date(record.premiumUntil)
        : null;
    const start = currentUntil && currentUntil > now ? currentUntil : now;
    const premiumUntil = addPremiumMonths(start, plan.months);
    // Payload filtri bir xil to'lov update'i qayta kelsa Premium'ni
    // ikkinchi marta uzaytirib yubormaydi.
    const applied = await UserSchedulerUsers.updateOne(
      { botId: doc._id, userId: ctx.from.id, pendingPremiumPayload: payment.invoice_payload },
      {
        $set: {
          premium: true,
          premiumUntil,
          premiumPlan: plan.label,
        },
        $push: {
          premiumHistory: {
            plan: plan.label,
            stars: plan.stars,
            paidAt: now,
          },
        },
        $unset: { pendingPremiumPayload: "" },
      },
    );
    if (applied?.matchedCount === 0) return;
    const updatedUser = await UserSchedulerUsers.findOne({ botId: doc._id, userId: ctx.from.id });
    const runtime = sessions.get(ctx.from.id);
    if (runtime && updatedUser) {
      runtime.doc.balance = Number(updatedUser.balance) || 0;
      runtime.doc.premiumUntil = updatedUser.premiumUntil || premiumUntil;
    }
    await ctx.reply(
      `⭐ PREMIUM FAOLLASHTIRILDI\n` +
        `Muddat: ${plan.label}\n` +
        `Amal qilish: ${premiumUntil.toLocaleDateString("uz-UZ")} gacha\n` +
        `Reklama o‘chirildi.`,
    );
  });
  // Oddiy xabarlar ishonchli tarzda ishlash uchun individual runtime'ga uzatiladi.

  async function start() {
    await migrateLegacyOwnerSession();
    await tolovPayments.resume();
    const records = await UserSchedulerUsers.find({
      botId: doc._id,
      userSessionEncrypted: { $exists: true },
    }).toArray();
    const hasSchedule = (record) =>
      [record.userSchedule, ...Object.values(record.extraSchedules || {})].some((schedule) => schedule?.enabled) ||
      Object.keys(record.personalPlans || {}).length > 0;
    // Jadvali yo'q, lekin AI agenti ishlayotgan akkauntlar ham qayta ulanadi:
    // aks holda server yangilangach, egasi botga yozmaguncha AI jim qolardi.
    const hasAiAgent = (record) => Boolean(AiKeys && AiUsers) && record.aiEnabled !== false && (
      !record.aiTrialUntil ||
      new Date(record.aiTrialUntil) > new Date() ||
      (record.premiumUntil && new Date(record.premiumUntil) > new Date())
    );
    const resume = async (items) => {
      for (const record of items) {
        if (stopping) return;
        try {
          await getUserRuntime(Number(record.userId));
        } catch (error) {
          console.error(`User scheduler ${doc._id} ${record.userId} sessiyasi tiklanmadi:`, error.message);
        }
      }
    };
    await resume(records.filter(hasSchedule));
    void resume(records.filter((record) => !hasSchedule(record) && hasAiAgent(record)));
  }

  async function handleApiRequest(action, body) {
    const webAppUser = validateWebAppInitData(body.initData, bot.token);
    const runtime = await getUserRuntime(webAppUser.id);
    return runtime.controls.handleApiRequest(action, body);
  }

  async function cancelPending(ctx) {
    const userId = Number.isSafeInteger(ctx?.from?.id) ? ctx.from.id : doc.ownerId;
    const userRuntime = sessions.get(userId);
    return userRuntime ? userRuntime.controls.cancelPending() : false;
  }

  async function updateUserRuntime(userId, user) {
    const runtime = sessions.get(userId);
    if (!runtime) return;
    const record = user || await UserSchedulerUsers.findOne({ botId: doc._id, userId });
    if (!record) return;
    runtime.doc.balance = Number(record.balance) || 0;
    runtime.doc.premiumUntil = record.premiumUntil ? new Date(record.premiumUntil) : null;
  }

  function getConnectedAccounts() {
    return [...sessions.values()]
      .filter((entry) => entry.controls.isAccountConnected())
      .map((entry) => ({
        userId: entry.doc.ownerId,
        accountId: entry.doc.userAccount?.id || "",
        username: entry.doc.userAccount?.username || "",
      }));
  }

  async function stop() {
    stopping = true;
    tolovPayments.stop();
    await Promise.all([...pendingSessions.values()].map((pending) => pending.catch(() => {})));
    const entries = [...sessions.values()];
    sessions.clear();
    const failures = [];
    for (const entry of entries) {
      try {
        await entry.controls.stop();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) {
      throw new Error(`${failures.length} foydalanuvchi runtime'ini to'xtatib bo'lmadi.`);
    }
  }

  async function deleteRuntime() {
    tolovPayments.stop();
    await migrateLegacyOwnerSession();
    const records = await UserSchedulerUsers.find({ botId: doc._id }).toArray();
    const userIds = new Set([
      ...records.map((record) => Number(record.userId)),
      ...sessions.keys(),
    ]);
    const failures = [];
    for (const userId of userIds) {
      let entry;
      try {
        entry = await getUserRuntime(userId, false);
        await entry.controls.delete();
      } catch (error) {
        failures.push(error);
        console.error(`User scheduler ${doc._id} ${userId} sessiyasini uzib bo'lmadi:`, error.message);
      } finally {
        if (entry) {
          await entry.controls.stop().catch((error) => {
            console.error(`User scheduler ${doc._id} ${userId} runtime to'xtamadi:`, error.message);
          });
        }
      }
    }
    sessions.clear();
    await UserSchedulerUsers.deleteMany({ botId: doc._id });
    if (failures.length) {
      throw new Error(`${failures.length} foydalanuvchining Telegram sessiyasini avtomatik uzib bo'lmadi.`);
    }
  }

  return {
    start,
    stop,
    delete: deleteRuntime,
    cancelPending,
    handleApiRequest,
    updateUser: updateUserRuntime,
    getConnectedAccounts,
  };
}

module.exports = Object.assign(registerUserScheduler, {
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  buildMiniAppUrl,
  buildPersonalChatPickerUrl,
  createTelegramClient,
  formatInterval,
  makeAutoFooter,
  getDialogKind,
  httpError,
  normalizePhoneNumber,
  parseInterval,
  purchasePremiumWithBalance,
  registerUserScheduler,
  validateWebAppInitData,
});
