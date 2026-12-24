"use strict";

/**
 * Cron ish jadvali. Ikki xil bo'ladi:
 *  - { kind: "interval", minutes } — har N daqiqada;
 *  - { kind: "cron", expr }        — 5 maydonli cron ifoda, Toshkent vaqti bilan.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const TASHKENT_OFFSET_MS = 5 * 3_600_000; // yozgi vaqt yo'q, farq doim +5 soat
const MAX_SEARCH_DAYS = 366 * 8; // 29-fevral kabi sanalar uchun ham yetadi

const FIELDS = [
  { name: "daqiqa", min: 0, max: 59 },
  { name: "soat", min: 0, max: 23 },
  { name: "kun", min: 1, max: 31 },
  { name: "oy", min: 1, max: 12 },
  { name: "hafta kuni", min: 0, max: 7 },
];

function parseField(source, { name, min, max }) {
  const values = new Set();
  for (const part of source.split(",")) {
    const match = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) throw new Error(`Cron ifodada «${name}» maydoni noto'g'ri.`);
    const step = match[4] === undefined ? 1 : Number(match[4]);
    const from = match[1] ? min : Number(match[2]);
    const to = match[1] || (match[3] === undefined && match[4] !== undefined)
      ? max
      : Number(match[3] ?? match[2]);
    if (step < 1 || from < min || to > max || from > to) {
      throw new Error(`Cron ifodada «${name}» ${min}-${max} oralig'ida bo'lishi kerak.`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

function parseCron(expr) {
  const parts = String(expr || "").trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error("Cron ifoda 5 qismdan iborat bo'lsin: daqiqa soat kun oy hafta-kuni.");
  }
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => parseField(part, FIELDS[i]));
  if (weekdays.delete(7)) weekdays.add(0); // 7 ham, 0 ham yakshanba
  return {
    expr: parts.join(" "),
    minutes,
    hours,
    days,
    months,
    weekdays,
    anyDay: parts[2].startsWith("*"),
    anyWeekday: parts[4].startsWith("*"),
  };
}

function dayMatches(cron, day) {
  if (!cron.months.has(day.getUTCMonth() + 1)) return false;
  const byDate = cron.days.has(day.getUTCDate());
  const byWeekday = cron.weekdays.has(day.getUTCDay());
  // Standart cron: kun ham, hafta kuni ham berilsa, bittasi mos kelishi kifoya.
  return cron.anyDay || cron.anyWeekday ? byDate && byWeekday : byDate || byWeekday;
}

const minutesOfDay = (cron) => [...cron.hours]
  .flatMap((hour) => [...cron.minutes].map((minute) => hour * 60 + minute))
  .sort((a, b) => a - b);

/** Ikki ishga tushish orasidagi eng qisqa vaqt (daqiqa). */
function minGapMinutes(schedule) {
  if (schedule.kind === "interval") return schedule.minutes;
  const times = minutesOfDay(parseCron(schedule.expr));
  let gap = times[0] + 1440 - times.at(-1);
  for (let i = 1; i < times.length; i++) gap = Math.min(gap, times[i] - times[i - 1]);
  return gap;
}

/** `after` dan keyingi birinchi vaqt; hech qachon kelmasa — null. */
function nextRun(schedule, after = new Date()) {
  if (schedule.kind === "interval") {
    return new Date(after.getTime() + schedule.minutes * MINUTE_MS);
  }
  const cron = parseCron(schedule.expr);
  const times = minutesOfDay(cron);
  const local = after.getTime() + TASHKENT_OFFSET_MS;
  const firstDay = Math.floor(local / DAY_MS) * DAY_MS;
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const day = firstDay + i * DAY_MS;
    if (!dayMatches(cron, new Date(day))) continue;
    const time = times.find((minute) => day + minute * MINUTE_MS > local);
    if (time !== undefined) return new Date(day + time * MINUTE_MS - TASHKENT_OFFSET_MS);
  }
  return null;
}

function describe(schedule) {
  if (schedule.kind === "interval") {
    const { minutes } = schedule;
    if (minutes % 1440 === 0) return `har ${minutes / 1440 === 1 ? "" : `${minutes / 1440} `}kuni`;
    return minutes % 60 === 0 ? `har ${minutes / 60} soatda` : `har ${minutes} daqiqada`;
  }
  const daily = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(schedule.expr);
  return daily
    ? `har kuni ${daily[2].padStart(2, "0")}:${daily[1].padStart(2, "0")} da`
    : `cron: ${schedule.expr}`;
}

module.exports = { describe, minGapMinutes, nextRun, parseCron };
