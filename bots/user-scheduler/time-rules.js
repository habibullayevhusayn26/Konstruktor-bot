"use strict";

/** Vaqt qoidalari (Toshkent vaqti, UTC+5): AI ish vaqti va postlarni aniq vaqtda yuborish. */

const OFFSET_MS = 5 * 60 * 60_000;
const MINUTE_MS = 60_000;
const DAY_MINUTES = 24 * 60;
const DAY_MS = DAY_MINUTES * MINUTE_MS;
const WEEK_MINUTES = 7 * DAY_MINUTES;
const MAX_SEND_TIMES = 50;
const MAX_DATE_AHEAD_MS = 366 * DAY_MS;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];
const DAY_NAMES = ["Du", "Se", "Ch", "Pa", "Ju", "Sh", "Ya"];
const AI_HOURS_MODES = Object.freeze({
  always: "doim",
  outside: "ish vaqtidan tashqari",
  inside: "faqat ish vaqtida",
});
const DEFAULT_AI_HOURS = Object.freeze({ mode: "always", from: "09:00", to: "18:00", days: ALL_DAYS });

const pad = (value) => String(value).padStart(2, "0");
const toMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function normalizeTime(value) {
  const match = /^(\d{1,2})[:.](\d{2})$/.exec(String(value ?? "").trim());
  return match && Number(match[1]) < 24 && Number(match[2]) < 60 ? `${pad(match[1])}:${match[2]}` : null;
}

/** Toshkent bo'yicha hafta kuni (1 — dushanba) va kun boshidan o'tgan daqiqalar. */
function tashkentNow(now) {
  const local = new Date(now + OFFSET_MS);
  return { day: local.getUTCDay() || 7, minutes: local.getUTCHours() * 60 + local.getUTCMinutes() };
}

function normalizeDays(days) {
  return ALL_DAYS.filter((day) => Array.isArray(days) && days.some((item) => Number(item) === day));
}

/* ---------- AI ish vaqti ---------- */

function getAiHours(saved) {
  const from = normalizeTime(saved?.from);
  const to = normalizeTime(saved?.to);
  const days = normalizeDays(saved?.days);
  return {
    mode: Object.hasOwn(AI_HOURS_MODES, saved?.mode || "") ? saved.mode : DEFAULT_AI_HOURS.mode,
    ...(from && to && from !== to ? { from, to } : { from: DEFAULT_AI_HOURS.from, to: DEFAULT_AI_HOURS.to }),
    days: days.length ? days : [...ALL_DAYS],
  };
}

function parseHoursRange(value) {
  const match = /^(\d{1,2}[:.]\d{2})\s*(?:-|–|—|dan)\s*(\d{1,2}[:.]\d{2})(?:\s*gacha)?$/i.exec(String(value).trim());
  const from = normalizeTime(match?.[1]);
  const to = normalizeTime(match?.[2]);
  if (!from || !to || from === to) throw new Error("Vaqtni 09:00-18:00 ko'rinishida yuboring.");
  return { from, to };
}

/** Yarim tundan o'tadigan ish vaqti (20:00–02:00) boshlangan kuniga tegishli. */
function isAiWorkingTime(saved, now = Date.now()) {
  const { mode, from, to, days } = getAiHours(saved);
  if (mode === "always") return true;
  const { day, minutes } = tashkentNow(now);
  const start = toMinutes(from);
  const end = toMinutes(to);
  const open = start < end
    ? days.includes(day) && minutes >= start && minutes < end
    : (days.includes(day) && minutes >= start) || (days.includes(day === 1 ? 7 : day - 1) && minutes < end);
  return mode === "inside" ? open : !open;
}

/* ---------- Postning aniq vaqtlari ---------- */

function parseDate(value, now) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const [, year, month, day, hour, minute] = match.map(Number);
  const local = Date.UTC(year, month - 1, day, hour, minute);
  // 31-fevral kabi mavjud bo'lmagan sana boshqa kunga surilib ketmasin.
  if (new Date(local).toISOString().slice(0, 16) !== `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`) return null;
  const time = local - OFFSET_MS;
  return time > now && time - now <= MAX_DATE_AHEAD_MS ? new Date(time).toISOString() : null;
}

/** AI qaytargan vaqtlarni tekshiradi; bittasi ham noto'g'ri bo'lsa null. */
function normalizeSendTimes({ weekly, dates } = {}, now = Date.now()) {
  const byTime = new Map();
  for (const rule of Array.isArray(weekly) ? weekly : []) {
    const time = normalizeTime(rule?.time);
    const days = normalizeDays(rule?.days);
    if (!time || !days.length) return null;
    byTime.set(time, normalizeDays([...(byTime.get(time) || []), ...days]));
  }
  const once = new Set();
  for (const value of Array.isArray(dates) ? dates : []) {
    const date = parseDate(value, now);
    if (!date) return null;
    once.add(date);
  }
  const count = byTime.size + once.size;
  if (!count || count > MAX_SEND_TIMES) return null;
  return {
    weekly: [...byTime].sort(([left], [right]) => left.localeCompare(right)).map(([time, days]) => ({ time, days })),
    dates: [...once].sort(),
  };
}

const hasSendTimes = (times) => Boolean(times?.weekly?.length || times?.dates?.length);

/** after dan keyingi eng yaqin yuborish vaqti; qolmagan bo'lsa null. */
function nextSendAt(times, after = Date.now()) {
  const candidates = (times?.dates || []).map((date) => new Date(date).getTime());
  const { day } = tashkentNow(after);
  const dayStart = Math.floor((after + OFFSET_MS) / DAY_MS) * DAY_MS - OFFSET_MS;
  for (const { time, days } of times?.weekly || []) {
    for (const target of days) {
      const at = dayStart + ((target - day + 7) % 7) * DAY_MS + toMinutes(time) * MINUTE_MS;
      candidates.push(at > after ? at : at + 7 * DAY_MS);
    }
  }
  const next = Math.min(...candidates.filter((at) => at > after));
  return Number.isFinite(next) ? new Date(next) : null;
}

/** Ikki yuborish orasidagi eng qisqa vaqt, soniyada. */
function minGapSeconds(times, now = Date.now()) {
  const weekly = (times?.weekly || []).flatMap(({ time, days }) =>
    days.map((day) => (day - 1) * DAY_MINUTES + toMinutes(time)));
  const dates = (times?.dates || []).map((date) => new Date(date).getTime()).filter((time) => time > now);
  const gaps = [];
  // Hafta aylanib turadi: yakshanba kechasidan dushanbagacha bo'lgan oraliq ham hisoblanadi.
  const addWeekGap = (left, right) => {
    const distance = Math.abs(left - right);
    if (distance) gaps.push(Math.min(distance, WEEK_MINUTES - distance));
  };
  weekly.forEach((left, index) => weekly.slice(index + 1).forEach((right) => addWeekGap(left, right)));
  dates.forEach((date, index) => {
    const { day, minutes } = tashkentNow(date);
    weekly.forEach((moment) => addWeekGap((day - 1) * DAY_MINUTES + minutes, moment));
    dates.slice(index + 1).forEach((other) => gaps.push(Math.abs(other - date) / MINUTE_MS));
  });
  return gaps.length ? Math.min(...gaps) * 60 : Infinity;
}

function formatDays(days) {
  if (days.length === 7) return "Har kuni";
  return days.map((day) => DAY_NAMES[day - 1]).join(", ");
}

const formatMoment = (date) => {
  const local = new Date(new Date(date).getTime() + OFFSET_MS).toISOString();
  return `${local.slice(8, 10)}.${local.slice(5, 7)}.${local.slice(0, 4)} ${local.slice(11, 16)}`;
};

function formatSendTimes(times, now = Date.now()) {
  const byDays = new Map();
  for (const { time, days } of times.weekly || []) {
    const label = formatDays(days);
    byDays.set(label, [...(byDays.get(label) || []), time]);
  }
  return [
    ...[...byDays].map(([label, list]) => `${label} ${list.join(", ")}`),
    ...(times.dates || []).filter((date) => new Date(date).getTime() > now).map((date) => `${formatMoment(date)} (bir marta)`),
  ].join("; ") || "vaqti o'tgan";
}

function buildSendTimesPrompt({ schedules, now = Date.now() }) {
  const { day } = tashkentNow(now);
  const list = schedules.map((item, index) =>
    `${index}: ${JSON.stringify(item.name)}${item.active ? " (hozir tanlangan)" : ""}, holati: ${item.enabled ? "ishlayapti" : "to'xtagan"}, ` +
    `vaqtlari: ${JSON.stringify(item.times ? {
      weekly: item.times.weekly,
      dates: item.times.dates.map((date) => new Date(new Date(date).getTime() + OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")),
    } : null)}`);
  return "Sen Telegram'da postlarni rejali yuboradigan botning yordamchisisan. Foydalanuvchi post qachon yuborilishini oddiy gap bilan " +
    "aytadi, sen uni JSON'ga aylantirasan. Boshqa hech narsa qilolmaysan.\n\n" +
    `Hozir: ${new Date(now + OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")}, hafta kuni ${day} (1 — dushanba, 7 — yakshanba), Toshkent vaqti.\n\n` +
    `Jadvallar:\n${list.join("\n")}\n\n` +
    "Faqat bitta JSON obyekt qaytar:\n" +
    '- Vaqt belgilash yoki o\'zgartirish: {"action":"times","schedule":0,"weekly":[{"days":[1,5],"time":"18:00"}],"dates":["2027-01-31 15:00"]}. ' +
    "weekly — har hafta takrorlanadigan kunlar (har kuni bo'lsa 1 dan 7 gacha hammasi), dates — bir martalik sanalar. " +
    "Jadvalning yakuniy to'liq ro'yxatini ber: foydalanuvchi qo'shimcha vaqt so'rasa, eski vaqtlarni ham qo'sh.\n" +
    '- Yuborishni to\'xtatish: {"action":"stop","schedule":0}\n' +
    '- Soat yoki kun noaniq bo\'lsa taxmin qilma, so\'ra: {"action":"ask","text":"qisqa savol"}\n' +
    '- Post guruh yoki kanalga emas, shaxsiy chatlarga (lichkaga, odamlarning o\'ziga) yuborilsin desa: {"action":"personal"}\n' +
    '- Gap post vaqti haqida bo\'lmasa: {"action":"none"}\n\n' +
    "Vaqt 24 soatlik HH:mm. «Kechki 6» — 18:00, «ertalab 9» — 09:00. Jadval nomi aytilmasa, tanlanganini ol. " +
    "«Har 2 soatda» kabi oraliq kun davomidagi aniq vaqtlarga yoyiladi; 1 soatdan qisqa oraliq uchun action none.";
}

/** Shaxsiy chatlarga bir marta yuboriladigan xabarning vaqti. */
function buildOnceTimePrompt(now = Date.now()) {
  return "Foydalanuvchi tayyor xabarini bir marta, keyinroq yubormoqchi va vaqtini oddiy gap bilan aytadi. Sen vaqtni JSON'ga aylantirasan.\n\n" +
    `Hozir: ${new Date(now + OFFSET_MS).toISOString().slice(0, 16).replace("T", " ")}, hafta kuni ${tashkentNow(now).day} (1 — dushanba, 7 — yakshanba), Toshkent vaqti.\n\n` +
    "Faqat bitta JSON obyekt qaytar:\n" +
    '- Vaqt aniq bo\'lsa: {"action":"times","dates":["2027-01-31 15:00"]}. Faqat bitta sana.\n' +
    '- Soat noaniq bo\'lsa yoki takroriy yuborish so\'ralsa (bu yerda faqat bir marta yuboriladi): {"action":"ask","text":"qisqa savol"}\n' +
    '- Gap vaqt haqida bo\'lmasa: {"action":"none"}\n\n' +
    "Kun aytilmasa, shu soatning eng yaqin kelishini ol. «2 soatdan keyin» kabi gapni hozirgi vaqtdan hisobla. «Kechki 6» — 18:00.";
}

function parseSendTimesAnswer(text) {
  const json = /\{[\s\S]*\}/.exec(String(text || ""))?.[0];
  try {
    const answer = JSON.parse(json);
    return ["times", "stop", "ask", "personal", "none"].includes(answer?.action) ? answer : null;
  } catch {
    return null;
  }
}

module.exports = {
  AI_HOURS_MODES, ALL_DAYS, DAY_NAMES,
  buildOnceTimePrompt, buildSendTimesPrompt, formatDays, formatMoment, formatSendTimes, getAiHours, hasSendTimes, isAiWorkingTime,
  minGapSeconds, nextSendAt, normalizeSendTimes, parseHoursRange, parseSendTimesAnswer,
};
