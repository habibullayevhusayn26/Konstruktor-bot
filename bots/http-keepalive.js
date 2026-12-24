"use strict";

const IDLE_MS = 60_000;

/**
 * Node ochiq ulanishni atigi 4 soniya saqlaydi: shundan keyingi har bir so'rov
 * Telegram yoki Gemini bilan yangidan TLS ulanish ochib, bir necha yuz
 * millisekund yo'qotadi. Bu yerda bo'sh ulanish bir daqiqa ochiq qoladi.
 * Ichki dispatcher topilmasa, fetch odatdagidek ishlayveradi.
 */
async function keepConnectionsAlive(idleMs = IDLE_MS) {
  const key = Symbol.for("undici.globalDispatcher.1");
  try {
    await fetch("data:,"); // dispatcher birinchi fetch bilan yaratiladi
    const current = globalThis[key];
    if (current?.constructor?.name !== "Agent") return false;
    globalThis[key] = new current.constructor({ keepAliveTimeout: idleMs });
    return true;
  } catch (error) {
    console.error("Ulanishlarni ochiq saqlab bo'lmadi:", error.message);
    return false;
  }
}

module.exports = { keepConnectionsAlive };
