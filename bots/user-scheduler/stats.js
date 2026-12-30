"use strict";

const KEEP_DAYS = 30;
const MAX_FAILED_CHATS = 20;
const FAILED_CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const COUNTERS = ["sent", "failed", "ai", "leads"];

const tashkentDay = (time = Date.now()) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" }).format(new Date(time));

/**
 * Bitta foydalanuvchi statistikasi. Hisob xotirada yuradi va bazaga bir necha
 * soniyada bir marta yoziladi: har yuborishda alohida so'rov ketmasin.
 */
function createStats(saved, save, { saveDelayMs = 3_000 } = {}) {
  const data = {
    total: { ...saved?.total },
    days: { ...saved?.days },
    failedChats: Array.isArray(saved?.failedChats) ? [...saved.failedChats] : [],
  };
  let timer = null;
  let dirty = false;
  let saving = Promise.resolve();

  function flush() {
    clearTimeout(timer);
    timer = null;
    if (dirty) {
      dirty = false;
      const snapshot = structuredClone(data);
      saving = saving.then(() => save(snapshot)).catch((error) => {
        console.error("User Bot statistikasi saqlanmadi:", error.message);
      });
    }
    return saving;
  }

  function changed() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(flush, saveDelayMs);
    timer.unref?.();
  }

  function add(counter) {
    const day = tashkentDay();
    if (!data.days[day]) {
      data.days[day] = {};
      for (const old of Object.keys(data.days).sort().slice(0, -KEEP_DAYS)) delete data.days[old];
    }
    data.days[day][counter] = (data.days[day][counter] || 0) + 1;
    data.total[counter] = (data.total[counter] || 0) + 1;
    changed();
  }

  function addFailure(chat, reason) {
    const id = String(chat.id);
    const previous = data.failedChats.find((item) => item.id === id);
    data.failedChats = [
      { id, title: chat.title || id, count: (previous?.count || 0) + 1, reason: String(reason).slice(0, 150), at: Date.now() },
      ...data.failedChats.filter((item) => item.id !== id),
    ].slice(0, MAX_FAILED_CHATS);
    add("failed");
  }

  function summary() {
    const today = tashkentDay();
    const weekStart = tashkentDay(Date.now() - 6 * 24 * 60 * 60 * 1000);
    const sum = (days) => Object.fromEntries(COUNTERS.map((counter) =>
      [counter, days.reduce((total, day) => total + (day[counter] || 0), 0)]));
    return {
      today: sum([data.days[today] || {}]),
      week: sum(Object.entries(data.days).filter(([day]) => day >= weekStart).map(([, day]) => day)),
      total: sum([data.total]),
      failedChats: data.failedChats.filter((chat) => Date.now() - chat.at < FAILED_CHAT_TTL_MS),
    };
  }

  return { add, addFailure, flush, summary };
}

module.exports = { createStats, tashkentDay };
