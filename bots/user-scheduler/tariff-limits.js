/** Bepul va Premium tarif qoidalari: standart qiymatlar, tekshirish va matnlar. */
const MIN_INTERVAL_SECONDS = 10;
const MAX_INTERVAL_SECONDS = 30 * 24 * 60 * 60;

// chats: 0 — cheksiz. trialHours va ad faqat Bepul tarifga tegishli.
const DEFAULT_LIMITS = Object.freeze({
  free: Object.freeze({
    chats: 20, schedules: 1, intervalSeconds: 600, variants: 10, plans: 10, trialHours: 24, ad: true,
  }),
  premium: Object.freeze({
    chats: 0, schedules: 10, intervalSeconds: MIN_INTERVAL_SECONDS, variants: 10, plans: 10,
  }),
});

const LIMIT_FIELDS = Object.freeze({
  chats: { label: "Chatlar soni", button: "Chatlar", min: 0, max: 500 },
  schedules: { label: "Jadvallar soni", button: "Jadvallar", min: 1, max: 50 },
  intervalSeconds: {
    label: "Eng qisqa interval", button: "Interval", min: MIN_INTERVAL_SECONDS, max: MAX_INTERVAL_SECONDS,
  },
  variants: { label: "Matn variantlari", button: "Variantlar", min: 1, max: 30 },
  plans: { label: "Rejalashtirilgan shaxsiy xabarlar", button: "Rejalar", min: 1, max: 30 },
  trialHours: { label: "AI sinov muddati", button: "AI sinovi", min: 0, max: 720 },
});

const TARIFF_NAMES = Object.freeze({ free: "Bepul", premium: "Premium" });

const isValidLimit = ({ min, max }, value) => Number.isSafeInteger(value) && value >= min && value <= max;

/** Egasi saqlagan qoidalar; yo'q yoki buzilgan qiymat o'rniga standarti olinadi. */
function getTariffLimits(premiumSettings) {
  const read = (tariff) => {
    const saved = premiumSettings?.limits?.[tariff] || {};
    return Object.fromEntries(Object.entries(DEFAULT_LIMITS[tariff]).map(([field, fallback]) => {
      const valid = field === "ad" ? typeof saved.ad === "boolean" : isValidLimit(LIMIT_FIELDS[field], saved[field]);
      return [field, valid ? saved[field] : fallback];
    }));
  };
  return { free: read("free"), premium: read("premium") };
}

function parseInterval(value) {
  const match = String(value).trim().match(/^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/);
  if (!match) throw new Error("Intervalni soat:daqiqa:soniya formatida yuboring, masalan 00:00:10.");
  const seconds =
    Number(match[1]) * 60 * 60 +
    Number(match[2]) * 60 +
    Number(match[3] || 0);
  if (seconds < MIN_INTERVAL_SECONDS) {
    throw new Error("Eng qisqa interval 10 soniya (00:00:10).");
  }
  if (seconds > MAX_INTERVAL_SECONDS) {
    throw new Error("Interval 30 kundan oshmasin.");
  }
  return seconds;
}

/** Egasi yuborgan matnni qoida qiymatiga aylantiradi; xato bo'lsa, tushunarli matn bilan to'xtaydi. */
function parseLimitValue(field, text) {
  const value = String(text).trim();
  if (field === "intervalSeconds") return parseInterval(value);
  if (field === "chats" && /^cheksiz$/i.test(value)) return 0;
  const { min, max } = LIMIT_FIELDS[field];
  const number = /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  if (!isValidLimit(LIMIT_FIELDS[field], number)) {
    throw new Error(`${min} dan ${max} gacha butun son yuboring.`);
  }
  return number;
}

/** 600 -> "10 daqiqa", 5400 -> "1 soat 30 daqiqa". */
function durationText(seconds) {
  return [
    [Math.floor(seconds / 3600), "soat"],
    [Math.floor((seconds % 3600) / 60), "daqiqa"],
    [seconds % 60, "soniya"],
  ].filter(([amount]) => amount).map(([amount, unit]) => `${amount} ${unit}`).join(" ");
}

const chatsText = (chats) => (chats ? `${chats} ta chat` : "Cheksiz chat");

function limitText(field, value) {
  if (field === "intervalSeconds") return durationText(value);
  if (field === "chats") return value ? `${value} ta` : "cheksiz";
  if (field === "trialHours") return value ? `${value} soat` : "yo'q";
  return `${value} ta`;
}

function limitPrompt(tariff, field, current) {
  const { label, min, max } = LIMIT_FIELDS[field];
  const format = field === "intervalSeconds"
    ? "Yangi qiymatni soat:daqiqa:soniya formatida yuboring, masalan 00:10:00 (kamida 10 soniya)."
    : `${min} dan ${max} gacha son yuboring.` +
      (field === "chats" ? " 0 yoki «cheksiz» — cheklovsiz." : "") +
      (field === "trialHours" ? " Birlik — soat, 0 — sinovsiz." : "");
  return `📏 ${TARIFF_NAMES[tariff]} tarif: ${label.toLowerCase()}\nHozir: ${limitText(field, current)}\n\n${format}\n/cancel — bekor qilish.`;
}

function limitsPanelText(limits) {
  const section = (tariff) =>
    `${tariff === "free" ? "🆓 Bepul" : "⭐ Premium"}\n` +
    Object.entries(limits[tariff])
      .map(([field, value]) => field === "ad"
        ? `• Xabar oxirida reklama: ${value ? "bor" : "yo'q"}`
        : `• ${LIMIT_FIELDS[field].label}: ${limitText(field, value)}`)
      .join("\n");
  return `📏 Tarif limitlari\n\n${section("free")}\n\n${section("premium")}\n\n` +
    "O'zgarish barcha foydalanuvchilarga darhol ta'sir qiladi. Yangi intervalga to'g'ri kelmagan " +
    "yoki limitdan ortiq jadvallar navbatdagi yuborishda to'xtaydi, egasiga xabar boradi. " +
    "Chatlar limiti yangi chat qo'shishda, AI sinov muddati esa sinovni hali boshlamaganlarga qo'llanadi.";
}

function limitsPanelMarkup(limits) {
  const buttons = (tariff) => {
    const mark = tariff === "free" ? "🆓" : "⭐";
    const items = Object.keys(limits[tariff]).filter((field) => field !== "ad").map((field) => ({
      text: `${mark} ${LIMIT_FIELDS[field].button}: ${limitText(field, limits[tariff][field])}`,
      callback_data: `admin:limits:set:${tariff}:${field}`,
    }));
    return Array.from({ length: Math.ceil(items.length / 2) }, (_, index) => items.slice(index * 2, index * 2 + 2));
  };
  return {
    reply_markup: {
      inline_keyboard: [
        ...buttons("free"),
        [{ text: `🆓 Reklama: ${limits.free.ad ? "bor ✅" : "yo'q ❌"}`, callback_data: "admin:limits:ad" }],
        ...buttons("premium"),
        [{ text: "♻️ Standart limitlarga qaytarish", callback_data: "admin:limits:reset", style: "danger" }],
        [{ text: "⬅️ Orqaga", callback_data: "admin:premium" }],
      ],
    },
  };
}

module.exports = {
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  TARIFF_NAMES,
  chatsText,
  durationText,
  getTariffLimits,
  limitPrompt,
  limitsPanelMarkup,
  limitsPanelText,
  parseInterval,
  parseLimitValue,
};
