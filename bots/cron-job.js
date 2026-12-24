/**
 * Cron Job bot: foydalanuvchi bergan URL'larga jadval bo'yicha so'rov yuboradi.
 *
 * Yengil ishlashi uchun:
 *  - har bir ishga alohida taymer emas, bitta tekshiruv (TICK_MS) ishlaydi;
 *  - bir vaqtdagi so'rovlar soni barcha cron botlar uchun umumiy cheklangan;
 *  - loglar ishning o'zida, oxirgi LOG_LIMIT tasi saqlanadi — baza o'smaydi.
 */

const crypto = require("node:crypto");
const { describe, minGapMinutes, nextRun, parseCron } = require("./cron-job/schedule");
const { parseHeaders, parseTargetUrl, runRequest } = require("./cron-job/request");
const { createCronPlus } = require("./cron-job/plus");
const { buildLogFile } = require("./cron-job/log-file");
const { explain } = require("./cron-job/reasons");
const { CRON_LOGO } = require("./premium-emojis");

const TICK_MS = 15_000;
const BATCH_LIMIT = 500;
const GLOBAL_CONCURRENCY = 10;
const LOG_LIMIT = 50;
const LOG_BODY_LENGTH = 300;
const PAGE_SIZE = 8;
const LOG_PAGE_SIZE = 10;
const MAX_FAILURES = 25;
const MANUAL_COOLDOWN_MS = 10_000;
const MAX_POST_BODY = 2000;
const TIMEOUTS = [10, 30]; // soniya
const OWNER_MIN_JOBS = 50;
const DEFAULT_SETTINGS = Object.freeze({ maxJobs: 5, minInterval: 5 });
const INTERVALS = [1, 5, 10, 15, 30, 60, 120, 360, 720, 1440];
const JOB_LIMIT_OPTIONS = [3, 5, 10, 20, 50];
const MIN_INTERVAL_OPTIONS = [1, 5, 10, 15, 30];
const NO_LOGS = { projection: { logs: 0 } };

const esc = (value) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const short = (value, length) => {
  const chars = [...String(value ?? "")];
  return chars.length > length ? `${chars.slice(0, length - 1).join("")}…` : chars.join("");
};
const dateFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tashkent",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
});
const fmtDate = (date) => (date ? dateFormat.format(new Date(date)) : "—");
const dayKey = (date = new Date()) => fmtDate(date).slice(0, 10);
const intervalLabel = (minutes) => (minutes < 60 ? `${minutes} daqiqa` : `${minutes / 60} soat`);
const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const html = (reply_markup) => ({
  parse_mode: "HTML",
  link_preview_options: { is_disabled: true },
  emojiIds: CRON_LOGO,
  ...(reply_markup ? { reply_markup } : {}),
});
// Havoladagi maxfiy kalitlar (?key=...) bot egasiga ko'rsatilmaydi.
const urlForAdmin = (value) => {
  try {
    const url = new URL(value);
    return `${url.origin}${url.search ? "/…" : short(url.pathname, 60)}`;
  } catch {
    return "—";
  }
};

function createLimiter(limit) {
  const waiting = [];
  let active = 0;
  return async (task) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next(); // joy navbatdagiga o'tadi
      else active--;
    }
  };
}
const runLimited = createLimiter(GLOBAL_CONCURRENCY);

const jobIcon = (job) =>
  job.blocked ? "🚫" : !job.enabled ? "⏸" : job.lastOk === false ? "🔴" : job.lastRunAt ? "🟢" : "⚪";
const jobStatus = (job) =>
  job.blocked
    ? "🚫 admin bloklagan"
    : !job.enabled
      ? job.pausedByPlan ? "⏸ Plus muddati tugagani uchun to'xtatilgan" : job.autoDisabled ? "⏸ ko'p xato sabab to'xtatilgan" : "⏸ to'xtatilgan"
      : job.lastOk === false ? "🔴 xato bermoqda" : "🟢 faol";
const resultLabel = (log) => (log.status
  ? `HTTP ${log.status}${log.ok ? "" : ` (${explain(log).title})`}`
  : log.error || "xato");
/** Xato sababi va maslahat, HTML ko'rinishida. */
const reasonText = (log) => {
  const reason = explain(log);
  if (!reason) return "";
  return `⚠️ <b>Sabab:</b> ${esc(reason.title)}` + (reason.hint ? `\n💡 ${esc(reason.hint)}` : "");
};
const logLine = (log) =>
  `${log.ok ? "✅" : "❌"} <code>${fmtDate(log.at).slice(5)}</code> · ${esc(short(resultLabel(log), 50))} · ${log.ms} ms` +
  (log.manual ? " · qo'lda" : "");

/**
 * Ish nomi saytga havola bo'lib chiqadi. Faqat bosh sahifa ochiladi: to'liq manzil
 * bosilganda cron skripti ishga tushib ketardi va undagi maxfiy kalit ko'rinardi.
 */
const siteLink = (job, length = 40) => {
  const title = esc(short(job.title, length));
  return URL.canParse(job.url) ? `<a href="${esc(new URL(job.url).origin)}">${title}</a>` : title;
};

const quote = (lines) => `<blockquote>${lines.join("\n")}</blockquote>`;
/**
 * Sahifa matnini eng kichik shriftli rich message'ga aylantiradi. <h6> hujjatda
 * "eng kichik" deyilgan, lekin Telegram uni qalin va katta chizadi; amalda eng
 * mayda matn — <footer>. Iqtibos ichida ham har bir qator alohida <footer> bo'ladi.
 */
const smallText = (text) => text
  .replace(/<code>(\d\d-\d\d [\d:]+)<\/code>/g, "$1") // monospace vaqt keng joy oladi
  .replace(/\n {5}/g, " · ") // ish nomi log bilan bitta qatorda
  .split(/(<pre>[\s\S]*?<\/pre>|<\/?blockquote>)/)
  .flatMap((part) => (/^<(?:pre|\/?blockquote)>/.test(part)
    ? [part]
    : part.split("\n").filter((line) => line.trim()).map((line) => `<footer>${line}</footer>`)))
  .join("");
const richPayload = ({ text, rich, rows }) => ({
  rich_message: { html: rich || smallText(text), skip_entity_detection: true },
  reply_markup: { inline_keyboard: rows },
});

function registerCronJob(bot, {
  doc, CronJobs, CronSettings, CronUsers, CronPayments, encryptSecret, decryptSecret,
  publicApiBaseUrl, createTelegramClient, request = runRequest,
}) {
  if (!CronJobs || !CronSettings) {
    throw new Error("Cron Job bot uchun ma'lumotlar bazasi kolleksiyalari berilmagan.");
  }
  const ownerId = Number(doc.ownerId);
  const states = new Map(); // userId -> kutilayotgan kiritish
  const manualRuns = new Map(); // userId -> oxirgi qo'lda ishga tushirish
  const inFlight = new Map(); // jobId -> bajarilayotgan ish
  let stopSignal = new AbortController();
  let timer = null;
  let ticking = false;

  const isOwner = (id) => Number(id) === ownerId;
  const getSettings = async () => ({
    ...DEFAULT_SETTINGS,
    ...((await CronSettings.findOne({ _id: "main" })) || {}),
  });
  /** Foydalanuvchining tarifiga mos limitlari: { maxJobs, minInterval, plusUntil }. */
  async function getLimits(userId) {
    const limits = plus ? await plus.limitsFor(userId) : await getSettings();
    return isOwner(userId) ? { ...limits, maxJobs: Math.max(OWNER_MIN_JOBS, limits.maxJobs) } : limits;
  }
  const notify = (userId, text, reply_markup) =>
    bot.sendMessage(userId, text, html(reply_markup)).catch((error) => {
      console.error(`@${doc.username} cron xabarini yubora olmadi:`, error.message);
    });
  const plus = CronUsers && CronPayments && createCronPlus({
    bot, doc, CronJobs, CronUsers, CronPayments, CronSettings, encryptSecret, decryptSecret,
    publicApiBaseUrl, makeClient: createTelegramClient, getSettings, notify, esc, fmtDate,
  });
  // small sahifalar rich message bo'lib ketadi; Telegram rad etsa, oddiy matn chiqadi.
  async function sendSmall(method, payload) {
    try {
      await bot.api(method, payload);
      return true;
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return true;
      console.error(`@${doc.username} rich xabarni yubora olmadi:`, error.message);
      return false;
    }
  }
  async function safeEdit(ctx, page) {
    const { text, rows } = page;
    if ((page.small || page.rich) && await sendSmall("editMessageText", {
      chat_id: ctx.chat.id, message_id: ctx.message.message_id, ...richPayload(page),
    })) return;
    const options = html({ inline_keyboard: rows });
    try {
      await ctx.edit(text, options);
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return;
      await ctx.reply(text, options);
    }
  }
  async function send(ctx, page) {
    if ((page.small || page.rich) && await sendSmall("sendRichMessage", { chat_id: ctx.chat.id, ...richPayload(page) })) return;
    await ctx.reply(page.text, html({ inline_keyboard: page.rows }));
  }

  /* ---------- Ishga tushirish ---------- */
  async function record(job, result, manual) {
    const at = new Date();
    const log = {
      at,
      ok: result.ok,
      status: result.status,
      ms: result.ms,
      error: result.error,
      code: result.code || null,
      truncated: Boolean(result.truncated),
      body: String(result.body || "").replace(/[\u0000-\u0008\u000b-\u001f\u007f\ufffd]/g, "").slice(0, LOG_BODY_LENGTH),
      manual,
    };
    const set = { lastRunAt: at, lastOk: log.ok, lastStatus: log.status, lastError: log.error, lastMs: log.ms };
    // Qo'lda sinash xatolar hisobini va ogohlantirishlarni o'zgartirmaydi.
    const failures = log.ok ? 0 : (job.failures || 0) + 1;
    const disable = !manual && failures >= MAX_FAILURES;
    if (!manual) {
      set.failures = failures;
      if (disable) Object.assign(set, { enabled: false, autoDisabled: true, nextRunAt: null });
    }
    const updated = await CronJobs.updateOne({ _id: job._id }, {
      $set: set,
      $inc: { runs: 1, [log.ok ? "successes" : "errors"]: 1 },
      $push: { logs: { $each: [log], $slice: -LOG_LIMIT } },
    });
    if (!updated.matchedCount) return log; // ish shu orada o'chirilgan
    await CronSettings.updateOne(
      { _id: `day:${dayKey(at)}` },
      { $inc: { [log.ok ? "ok" : "failed"]: 1 } },
      { upsert: true },
    );
    if (manual) return log;

    const open = [[{ text: "📋 Ishni ochish", callback_data: `cr:j:${job._id}` }]];
    if (disable) {
      await notify(
        job.userId,
        `⏸ <b>${esc(job.title)}</b> ketma-ket ${MAX_FAILURES} marta xato berdi va to'xtatildi.\n` +
          `Oxirgi xato: ${esc(resultLabel(log))}\n${reasonText(log)}\n\nMuammoni tuzatib, ishni qayta yoqing.`,
        { inline_keyboard: open },
      );
    } else if (job.notify !== false && failures === 1) {
      await notify(
        job.userId,
        `🔴 <b>${esc(job.title)}</b> xato berdi\n${esc(resultLabel(log))} · ${log.ms} ms\n\n${reasonText(log)}`,
        { inline_keyboard: open },
      );
    } else if (job.notify !== false && log.ok && job.failures > 0) {
      await notify(
        job.userId,
        `🟢 <b>${esc(job.title)}</b> yana ishlayapti\n${resultLabel(log)} · ${log.ms} ms`,
        { inline_keyboard: open },
      );
    }
    return log;
  }

  async function sendRequest(job, signal) {
    let headers = {};
    try {
      if (job.headers) headers = JSON.parse(decryptSecret(job.headers));
    } catch {
      return { ok: false, status: null, ms: 0, error: "Headerlar o'qilmadi", code: "headers", body: "" };
    }
    return request(
      { url: job.url, method: job.method, body: job.body, headers },
      { signal, timeoutMs: (job.timeout || TIMEOUTS[0]) * 1000 },
    );
  }

  /** Ishni umumiy navbat orqali bajaradi; bitta ish bir vaqtda ikki marta ketmaydi. */
  function execute(jobId, { manual = false, dueAt = null } = {}) {
    if (inFlight.has(jobId)) return inFlight.get(jobId);
    const { signal } = stopSignal;
    const task = runLimited(async () => {
      if (signal.aborted) return null;
      // Navbat kutilgan paytda ish o'zgargan bo'lishi mumkin: yangi holati o'qiladi.
      const job = await CronJobs.findOne({ _id: jobId }, NO_LOGS);
      if (!job || job.blocked) return null;
      if (!manual) {
        if (!job.enabled || !job.nextRunAt || new Date(job.nextRunAt).getTime() !== dueAt.getTime()) return null;
        // Keyingi vaqt oldindan yoziladi: server o'chib yonsa, ish takrorlanmaydi.
        const claimed = await CronJobs.updateOne(
          { _id: jobId, enabled: true, nextRunAt: job.nextRunAt },
          { $set: { nextRunAt: nextRun(job.schedule) } },
        );
        if (!claimed.modifiedCount) return null;
      }
      const result = await sendRequest(job, signal);
      if (signal.aborted) return null;
      return record(job, result, manual);
    }).finally(() => inFlight.delete(jobId));
    inFlight.set(jobId, task);
    return task;
  }

  async function processDue() {
    if (ticking) return;
    ticking = true;
    try {
      const due = await CronJobs.find({ enabled: true, nextRunAt: { $lte: new Date() } }, NO_LOGS)
        .sort({ nextRunAt: 1 })
        .limit(BATCH_LIMIT)
        .toArray();
      for (const job of due) {
        if (inFlight.has(job._id)) continue;
        execute(job._id, { dueAt: new Date(job.nextRunAt) }).catch((error) => {
          console.error(`@${doc.username} cron ishi ${job._id} bajarilmadi:`, error.message);
        });
      }
    } catch (error) {
      console.error(`@${doc.username} cron ishlarini tekshirib bo'lmadi:`, error.message);
    } finally {
      ticking = false;
    }
  }

  /* ---------- Foydalanuvchi sahifalari ---------- */
  const HOME = [{ text: "🏠 Bosh menyu", callback_data: "cr:home" }];
  const getJob = (userId, jobId, options = NO_LOGS) =>
    CronJobs.findOne({ _id: jobId, userId: Number(userId) }, options);
  const userJobs = (userId, options = NO_LOGS) =>
    CronJobs.find({ userId: Number(userId) }, options).sort({ createdAt: 1 }).toArray();

  async function homePage(userId) {
    const [jobs, limits, sale] = await Promise.all([userJobs(userId), getLimits(userId), plus?.onSale()]);
    const active = jobs.filter((job) => job.enabled && !job.blocked);
    const failing = active.filter((job) => job.lastOk === false);
    const upcoming = active.filter((job) => job.nextRunAt)
      .sort((a, b) => new Date(a.nextRunAt) - new Date(b.nextRunAt)).slice(0, 3);
    return {
      text:
        `⏰ <b>Cron Job</b>\n${bot.config?.welcome ? `${esc(bot.config.welcome)}\n` : ""}\n` +
        `🟢 Faol: <b>${active.length}</b>\n` +
        `⏸ To'xtatilgan: <b>${jobs.length - active.length}</b>\n` +
        `🔴 Xato berayotgan: <b>${failing.length}</b>\n` +
        `📦 Limit: <b>${jobs.length}/${limits.maxJobs}</b>` +
        (limits.plusUntil ? `\n⭐ Plus: <b>${fmtDate(limits.plusUntil).slice(0, 10)}</b> gacha` : "") +
        (upcoming.length
          ? `\n\n⏳ <b>Navbatdagi ishlar</b>\n` +
            upcoming.map((job) => `<code>${fmtDate(job.nextRunAt).slice(5, 16)}</code> — ${esc(short(job.title, 35))}`).join("\n")
          : ""),
      rows: [
        [{ text: "➕ Cron ish yaratish", callback_data: "cr:new" }],
        [
          { text: `📋 Ishlarim (${jobs.length})`, callback_data: "cr:list:0" },
          { text: "📜 Loglar", callback_data: "cr:logs" },
        ],
        ...(sale || limits.plusUntil ? [[plus.plusButton()]] : []),
        [
          { text: "🔄 Yangilash", callback_data: "cr:home" },
          { text: "❓ Yordam", callback_data: "cr:help" },
        ],
      ],
    };
  }

  const pager = (page, pages, prefix) => (pages > 1
    ? [[
        ...(page > 0 ? [{ text: "⬅️", callback_data: `${prefix}:${page - 1}` }] : []),
        { text: `${page + 1}/${pages}`, callback_data: `${prefix}:${page}` },
        ...(page < pages - 1 ? [{ text: "➡️", callback_data: `${prefix}:${page + 1}` }] : []),
      ]]
    : []);
  const clampPage = (page, total, size) => {
    const pages = Math.max(1, Math.ceil(total / size));
    return [Math.min(Math.max(0, Number(page) || 0), pages - 1), pages];
  };

  async function listPage(userId, wanted) {
    const jobs = await userJobs(userId);
    const [page, pages] = clampPage(wanted, jobs.length, PAGE_SIZE);
    return {
      text: jobs.length
        ? "📋 <b>Cron ishlarim</b>\n\n🟢 faol · 🔴 xato · ⏸ to'xtatilgan · ⚪ hali ishlamagan"
        : "📋 <b>Cron ishlarim</b>\n\nHozircha cron ish yo'q. Birinchisini yarating 👇",
      rows: [
        ...jobs.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map((job) => [{
          text: `${jobIcon(job)} ${short(job.title, 28)} · ${describe(job.schedule)}`,
          callback_data: `cr:j:${job._id}`,
        }]),
        ...pager(page, pages, "cr:list"),
        [{ text: "➕ Cron ish yaratish", callback_data: "cr:new" }],
        HOME,
      ],
    };
  }

  const otherTimeout = (job) => TIMEOUTS.find((value) => value !== (job.timeout || TIMEOUTS[0]));

  function jobPage(job) {
    const runs = job.runs || 0;
    const active = job.enabled && !job.blocked;
    const upcoming = [];
    if (active && job.nextRunAt) {
      let at = new Date(job.nextRunAt);
      while (at && upcoming.length < 3) {
        upcoming.push(at);
        at = nextRun(job.schedule, at);
      }
    }
    const id = job._id;
    return {
      text:
        `⏰ <b>${esc(job.title)}</b>\n\n` +
        `🔗 <code>${esc(job.url)}</code>\n` +
        `📨 So'rov: <b>${job.method}</b>${job.method === "POST" && job.body ? ` · ${job.body.length} belgi ma'lumot` : ""}\n` +
        (job.headerNames?.length ? `🔑 Headerlar: <code>${esc(job.headerNames.join(", "))}</code>\n` : "") +
        `⏳ Kutish: <b>${job.timeout || TIMEOUTS[0]} soniya</b>\n` +
        `🗓 Jadval: <b>${esc(describe(job.schedule))}</b>\n` +
        `Holat: <b>${jobStatus(job)}</b>\n\n` +
        `📊 Jami: <b>${runs}</b>` +
        (runs ? ` · muvaffaqiyatli ${Math.floor(((job.successes || 0) / runs) * 100)}%` : "") +
        `\n⏱ Oxirgi: ${job.lastRunAt
          ? `${job.lastOk ? "✅" : "❌"} ${fmtDate(job.lastRunAt)}\n${esc(resultLabel({ ok: job.lastOk, status: job.lastStatus, error: job.lastError }))} · ${job.lastMs} ms`
          : "hali ishga tushmagan"}` +
        (upcoming.length
          ? `\n\n⏳ <b>Keyingi ishga tushishlar</b>\n${upcoming.map((at) => `<code>${fmtDate(at).slice(0, 16)}</code>`).join("\n")}`
          : ""),
      rows: [
        ...(job.blocked ? [] : [[
          { text: "🚀 Hozir ishga tushirish", callback_data: `cr:run:${id}` },
          job.enabled
            ? { text: "⏸ To'xtatish", callback_data: `cr:off:${id}` }
            : { text: "▶️ Yoqish", callback_data: `cr:on:${id}` },
        ]]),
        [
          { text: "📜 Loglar", callback_data: `cr:l:${id}:0` },
          { text: "🗓 Jadval", callback_data: `cr:sch:${id}` },
        ],
        [
          { text: "✏️ Nomi", callback_data: `cr:title:${id}` },
          { text: "🔗 Havola", callback_data: `cr:url:${id}` },
        ],
        [
          { text: `🔁 ${job.method === "GET" ? "POST qilish" : "GET qilish"}`, callback_data: `cr:method:${id}` },
          job.notify === false
            ? { text: "🔔 Xabarni yoqish", callback_data: `cr:notify:${id}` }
            : { text: "🔕 Xabarni o'chirish", callback_data: `cr:notify:${id}` },
        ],
        [
          { text: "🔑 Headerlar", callback_data: `cr:headers:${id}` },
          {
            text: `⏳ Kutish: ${otherTimeout(job)} soniya qilish`,
            callback_data: `cr:timeout:${id}`,
          },
        ],
        ...(job.method === "POST" ? [[{ text: "📦 POST ma'lumoti", callback_data: `cr:body:${id}` }]] : []),
        [{ text: "🔄 Yangilash", callback_data: `cr:j:${id}` }, { text: "🗑 O'chirish", callback_data: `cr:del:${id}` }],
        [{ text: "⬅️ Ishlarim", callback_data: "cr:list:0" }],
      ],
    };
  }

  const newestLogs = (job) => [...(job.logs || [])].reverse();

  function jobLogsPage(job, wanted) {
    const logs = newestLogs(job);
    const [page, pages] = clampPage(wanted, logs.length, LOG_PAGE_SIZE);
    const first = page * LOG_PAGE_SIZE;
    const visible = logs.slice(first, first + LOG_PAGE_SIZE);
    return {
      small: true,
      text:
        `📜 <b>${siteLink(job)}</b> — loglar\nOxirgi ${LOG_LIMIT} ta natija saqlanadi.\n\n` +
        (visible.length
          ? `${quote(visible.map((log, i) => `${first + i + 1}. ${logLine(log)}`))}\nBatafsil ko'rish uchun raqamni bosing 👇`
          : "Hozircha log yo'q."),
      rows: [
        ...chunk(visible.map((log, i) => ({
          text: String(first + i + 1),
          callback_data: `cr:ld:${job._id}:${new Date(log.at).getTime()}`,
        })), 5),
        ...pager(page, pages, `cr:l:${job._id}`),
        [
          { text: "🔄 Yangilash", callback_data: `cr:l:${job._id}:0` },
          ...(logs.length ? [{ text: "🗑 Tozalash", callback_data: `cr:lc:${job._id}` }] : []),
        ],
        ...(logs.length ? [[{ text: "📄 HTML fayl", callback_data: `cr:html:${job._id}` }]] : []),
        [{ text: "⬅️ Ishga qaytish", callback_data: `cr:j:${job._id}` }],
      ],
    };
  }

  const logPage = (job, log) => ({
    small: true,
    text:
      `📜 <b>${siteLink(job)}</b>\n\n<blockquote>` +
      `🗓 ${fmtDate(log.at)}${log.manual ? " (qo'lda)" : ""}\n` +
      `Natija: <b>${log.ok ? "✅ muvaffaqiyatli" : "❌ xato"}</b>\n` +
      `Javob kodi: <b>${log.status ?? "—"}</b>\n` +
      `⏱ Vaqt: <b>${log.ms} ms</b>` +
      (log.error && !log.status ? `\n❗ ${esc(log.error)}` : "") +
      (log.ok ? "" : `\n\n${reasonText(log)}`) +
      (log.truncated ? "\n\nℹ️ Javob katta edi: faqat boshi o'qildi, qolgani yuklanmadi. Bu xato emas." : "") +
      "</blockquote>" +
      (log.body ? `\n\n<b>Javob boshi:</b>\n<pre>${esc(log.body)}</pre>` : ""),
    rows: [[{ text: "⬅️ Loglar", callback_data: `cr:l:${job._id}:0` }]],
  });

  const mergeLogs = (jobs) => jobs
    .flatMap((job) => (job.logs || []).map((log) => ({ ...log, job })))
    .sort((a, b) => new Date(b.at) - new Date(a.at));

  async function sendLogFile(ctx, title, jobs, nameOf = (job) => job.title) {
    const logs = mergeLogs(jobs).map((log) => ({ ...log, name: nameOf(log.job) }));
    if (!logs.length) return ctx.reply("Hozircha log yo'q.");
    const file = Buffer.from(buildLogFile({ title, logs, formatDate: fmtDate }));
    return bot.sendDocument(ctx.chat.id, file, `cron-log-${dayKey()}.html`, {
      caption: `📄 ${title}: ${logs.length} ta log. Faylni brauzerda oching.`,
    });
  }

  async function allLogsPage(userId) {
    const logs = mergeLogs(await userJobs(userId, { projection: { title: 1, url: 1, logs: { $slice: -15 } } })).slice(0, 15);
    return {
      small: true,
      text: "📜 <b>Oxirgi loglar — barcha ishlar</b>\n\n" +
        (logs.length
          ? quote(logs.map((log) => `${logLine(log)}\n     ${siteLink(log.job)}`))
          : "Hozircha log yo'q."),
      rows: [[{ text: "🔄 Yangilash", callback_data: "cr:logs" }, { text: "📋 Ishlarim", callback_data: "cr:list:0" }],
        ...(logs.length ? [[{ text: "📄 HTML fayl", callback_data: "cr:html" }]] : []),
        HOME,
      ],
    };
  }

  async function schedulePage(userId, target, title, testResult = "") {
    const { minInterval, plusUntil } = await getLimits(userId);
    const faster = !plusUntil && await plus?.onSale() ? plus.plusLimits(await getSettings()).minInterval : minInterval;
    return {
      text: `🗓 <b>${esc(title)}</b>\n\n${testResult ? `${testResult}\n\n` : ""}Qanchalik tez-tez ishlasin?`,
      rows: [
        ...(target === "new" ? [[{ text: "🧪 Test qilish", callback_data: "cr:test:new" }]] : []),
        ...chunk(INTERVALS.filter((minutes) => minutes >= minInterval).map((minutes) => ({
          text: intervalLabel(minutes),
          callback_data: `cr:int:${target}:${minutes}`,
        })), 3),
        ...(faster < minInterval ? [[plus.plusButton(`⭐ ${intervalLabel(faster)}lik interval — Cron Plus`)]] : []),
        [{ text: "🗓 Har kuni belgilangan vaqtda", callback_data: `cr:daily:${target}` }],
        [{ text: "⚙️ Cron ifoda", callback_data: `cr:expr:${target}` }],
        [target === "new"
          ? { text: "❌ Bekor qilish", callback_data: "cr:home" }
          : { text: "⬅️ Orqaga", callback_data: `cr:j:${target}` }],
      ],
    };
  }

  const helpPage = {
    text:
      "❓ <b>Yordam</b>\n\n" +
      "Bot siz bergan havolaga jadval bo'yicha o'zi so'rov yuboradi: skript ishga tushirish, " +
      "saytni uyg'oq saqlash yoki ishlayotganini tekshirish uchun.\n\n" +
      "1) «➕ Cron ish yaratish» ni bosib havolani yuboring\n2) Jadvalni tanlang — tamom.\n\n" +
      "✅ 200-299 kodli javob muvaffaqiyatli hisoblanadi. Server 10 soniyada javob berishi kerak, " +
      "ish sahifasida buni 30 soniyaga oshirish mumkin.\n" +
      "🔑 API kalit kerak bo'lsa, ish sahifasidagi «Headerlar» ga kiriting.\n" +
      "🔔 Birinchi xatoda va qayta tiklanganda xabar keladi.\n" +
      `⏸ Ketma-ket ${MAX_FAILURES} ta xatodan keyin ish o'zi to'xtaydi.\n\n` +
      "<b>Cron ifoda</b> (Toshkent vaqti): <code>daqiqa soat kun oy hafta-kuni</code>\n" +
      "<code>*/15 * * * *</code> — har 15 daqiqada\n" +
      "<code>0 9 * * 1-5</code> — ish kunlari 09:00 da\n" +
      "<code>30 3 1 * *</code> — har oyning 1-kuni 03:30 da",
    rows: [HOME],
  };

  /* ---------- Ish yaratish va jadval ---------- */
  async function limitMessage(userId) {
    const [count, { maxJobs: limit, plusUntil }] = await Promise.all([
      CronJobs.countDocuments({ userId: Number(userId) }),
      getLimits(userId),
    ]);
    if (count < limit) return null;
    const offer = !plusUntil && await plus?.onSale();
    return `Limit to'lgan: ko'pi bilan ${limit} ta cron ish.` +
      (offer ? " Ko'proq ish uchun bosh menyudagi «⭐ Cron Plus» ni oching." : "");
  }

  async function acceptNewUrl(ctx, text) {
    const full = await limitMessage(ctx.from.id);
    if (full) {
      states.delete(ctx.from.id);
      await ctx.reply(`⚠️ ${full}`);
      return;
    }
    const url = parseTargetUrl(text);
    states.set(ctx.from.id, { type: "draft", url: url.href });
    await send(ctx, await schedulePage(ctx.from.id, "new", url.hostname));
  }

  /** Jadvalni tekshiradi, so'ng yangi ish yaratadi yoki mavjudini yangilaydi. */
  async function applySchedule(userId, target, schedule) {
    const { minInterval } = await getLimits(userId);
    if (minGapMinutes(schedule) < minInterval) {
      throw new Error(`Ishga tushishlar orasi kamida ${minInterval} daqiqa bo'lsin.`);
    }
    const nextRunAt = nextRun(schedule);
    if (!nextRunAt) throw new Error("Bu jadval hech qachon ishga tushmaydi.");

    if (target !== "new") {
      const job = await getJob(userId, target);
      if (!job) throw new Error("Cron ish topilmadi.");
      await CronJobs.updateOne(
        { _id: target },
        { $set: { schedule, nextRunAt: job.enabled ? nextRunAt : null } },
      );
      states.delete(userId);
      return getJob(userId, target);
    }
    const { url } = states.get(userId) || {};
    if (!url) throw new Error("Havola topilmadi. Ishni qaytadan yarating.");
    const full = await limitMessage(userId);
    if (full) throw new Error(full);
    const job = {
      _id: crypto.randomBytes(6).toString("hex"),
      userId: Number(userId),
      title: short(new URL(url).hostname, 40),
      url,
      method: "GET",
      body: "",
      schedule,
      enabled: true,
      blocked: false,
      notify: true,
      failures: 0,
      runs: 0,
      nextRunAt,
      logs: [],
      createdAt: new Date(),
    };
    await CronJobs.insertOne(job);
    states.delete(userId);
    return job;
  }

  async function handleInput(ctx, state, text) {
    const userId = ctx.from.id;
    if (state.type.startsWith("plus")) {
      const page = await plus.adminInput(state.type, text);
      states.delete(userId);
      return send(ctx, page);
    }
    if (state.type === "new") return acceptNewUrl(ctx, text);
    if (state.type === "draft") {
      await ctx.reply("Yuqoridagi tugmalardan jadvalni tanlang yoki /cancel bosing.");
      return;
    }
    if (state.type === "daily" || state.type === "expr") {
      let expr = text;
      if (state.type === "daily") {
        const match = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/.exec(text);
        if (!match) throw new Error("Vaqtni 09:30 ko'rinishida yuboring.");
        expr = `${Number(match[2])} ${Number(match[1])} * * *`;
      }
      const job = await applySchedule(userId, state.target, { kind: "cron", expr: parseCron(expr).expr });
      await ctx.reply(state.target === "new" ? "✅ Cron ish yaratildi!" : "✅ Jadval saqlandi.");
      await send(ctx, jobPage(job));
      return;
    }

    const set = {};
    if (state.type === "title") {
      if (text.length > 40) throw new Error("Nom 40 belgidan oshmasin.");
      set.title = text.replace(/\s+/g, " ");
    } else if (state.type === "url") {
      set.url = parseTargetUrl(text).href;
    } else if (state.type === "headers") {
      const headers = text === "-" ? null : parseHeaders(text);
      set.headers = headers ? encryptSecret(JSON.stringify(headers)) : null;
      set.headerNames = Object.keys(headers || {});
      // Kalit yozilgan xabar chatda qolmasin.
      ctx.api("deleteMessage", { chat_id: ctx.chat.id, message_id: ctx.message.message_id }).catch((error) => {
        console.error(`@${doc.username} header xabarini o'chirib bo'lmadi:`, error.message);
      });
    } else {
      if (text.length > MAX_POST_BODY) throw new Error(`Ma'lumot ${MAX_POST_BODY} belgidan oshmasin.`);
      set.body = text === "-" ? "" : text;
    }
    await CronJobs.updateOne({ _id: state.target, userId }, { $set: set });
    states.delete(userId);
    const job = await getJob(userId, state.target);
    if (!job) {
      await ctx.reply("Cron ish topilmadi.");
      return;
    }
    await ctx.reply("✅ Saqlandi.");
    await send(ctx, jobPage(job));
  }

  bot.command("start", async (ctx) => {
    states.delete(ctx.from.id);
    await plus?.ensureUser(ctx.from.id);
    await send(ctx, await homePage(ctx.from.id));
  });

  bot.onUpdate("message", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    ctx.handled = true;
    const text = (ctx.message.text || "").trim();
    const state = states.get(ctx.from.id);
    if (!text) {
      await ctx.reply("Matn yoki havola yuboring. Menyu: /start");
      return;
    }
    try {
      if (state) await handleInput(ctx, state, text);
      // Havola tugmasiz yuborilsa ham yangi ish boshlanadi.
      else if (/^https?:\/\//i.test(text)) await acceptNewUrl(ctx, text);
      else await send(ctx, await homePage(ctx.from.id));
    } catch (error) {
      await ctx.reply(`❌ ${error.message}\nQayta yuboring yoki /cancel bosing.`);
    }
  });

  /** Qo'lda yuboriladigan so'rovlar orasida tanaffus bo'lishi shart. */
  function takeManualRun(userId) {
    const now = Date.now();
    if (now - (manualRuns.get(userId) || 0) < MANUAL_COOLDOWN_MS) return false;
    manualRuns.set(userId, now);
    if (manualRuns.size > 5000) manualRuns.delete(manualRuns.keys().next().value);
    return true;
  }
  const COOLDOWN_ANSWER = { text: "Biroz kuting: 10 soniyada bir marta.", show_alert: true };

  const PROMPTS = {
    title: "✏️ Ishning yangi nomini yuboring.",
    url: "🔗 Yangi havolani yuboring.",
    body: "📦 POST ma'lumotini yuboring (JSON yoki a=1&b=2). Tozalash uchun «-» yuboring.",
    headers:
      "🔑 Headerlarni yuboring, har biri alohida qatorda:\nAuthorization: Bearer KALIT\nX-Api-Key: 12345\n\n" +
      "Eski headerlar to'liq almashadi. Ular shifrlab saqlanadi, xabaringiz esa o'chiriladi. Tozalash uchun «-» yuboring.",
    daily: "🗓 Vaqtni yuboring, masalan: 09:30 (Toshkent vaqti).",
    expr: "⚙️ Cron ifodani yuboring, masalan: 0 9 * * 1-5\n(daqiqa soat kun oy hafta-kuni, Toshkent vaqti)",
  };

  bot.onCallbackData(/^cr:([a-z]+)(?::(\w+))?(?::(\d+))?$/, async (ctx, [, action, arg, extra]) => {
    const userId = ctx.from.id;
    const show = async (page, answer = {}) => {
      await ctx.answer(answer).catch(() => {});
      await safeEdit(ctx, page);
    };
    switch (action) {
      case "home":
        states.delete(userId);
        return show(await homePage(userId));
      case "list":
        return show(await listPage(userId, arg));
      case "logs":
        return show(await allLogsPage(userId));
      case "help":
        return show(helpPage);
      case "plus":
        if (!plus) return ctx.answer();
        return show(await plus.userPage(userId));
      case "buy": {
        if (!plus) return ctx.answer();
        let page;
        try {
          page = await plus.orderPage(userId);
        } catch (error) {
          return ctx.answer({ text: short(error.message, 190), show_alert: true });
        }
        return show(page);
      }
      case "html":
        if (arg) break; // bitta ishning loglari pastda
        await ctx.answer({ text: "Fayl tayyorlanmoqda..." }).catch(() => {});
        return sendLogFile(ctx, "Cron loglar", await userJobs(userId, { projection: { title: 1, logs: 1 } }));
      case "new": {
        const full = await limitMessage(userId);
        if (full) return ctx.answer({ text: full, show_alert: true });
        states.set(userId, { type: "new" });
        return show({
          text: "➕ <b>Yangi cron ish</b>\n\nSo'rov yuboriladigan havolani yuboring:\n<code>https://example.com/cron.php</code>",
          rows: [[{ text: "❌ Bekor qilish", callback_data: "cr:home" }]],
        });
      }
      default:
    }

    // Qolgan amallar aniq bir ishga tegishli: faqat egasiniki ochiladi.
    const isDraft = arg === "new" && ["int", "daily", "expr", "test"].includes(action);
    const withLogs = ["l", "ld", "html"].includes(action);
    const job = isDraft ? null : await getJob(userId, String(arg), withLogs ? {} : NO_LOGS);
    if (isDraft ? !states.get(userId)?.url : !job) {
      return ctx.answer({
        text: isDraft ? "Havola eskirgan. Ishni qaytadan yarating." : "Cron ish topilmadi.",
        show_alert: true,
      });
    }
    const update = async (set, answer) => {
      await CronJobs.updateOne({ _id: job._id }, { $set: set });
      await show(jobPage({ ...job, ...set }), { text: answer });
    };

    switch (action) {
      case "j":
        states.delete(userId);
        return show(jobPage(job));
      case "l":
        return show(jobLogsPage(job, extra));
      case "ld": {
        const log = (job.logs || []).find((item) => new Date(item.at).getTime() === Number(extra));
        if (!log) return ctx.answer({ text: "Bu log endi saqlanmaydi.", show_alert: true });
        return show(logPage(job, log));
      }
      case "html":
        await ctx.answer({ text: "Fayl tayyorlanmoqda..." }).catch(() => {});
        return sendLogFile(ctx, job.title, [job]);
      case "lc":
        await CronJobs.updateOne({ _id: job._id }, { $set: { logs: [] } });
        return show(jobLogsPage({ ...job, logs: [] }, 0), { text: "Loglar tozalandi" });
      case "on": {
        if (job.blocked) return ctx.answer({ text: "Bu ishni bot admini bloklagan.", show_alert: true });
        const [{ minInterval, maxJobs }, active] = await Promise.all([
          getLimits(userId),
          CronJobs.countDocuments({ userId, enabled: true }),
        ]);
        if (!job.enabled && active >= maxJobs) {
          return ctx.answer({ text: `Bir vaqtda ko'pi bilan ${maxJobs} ta ish yoqiladi. Avval boshqasini to'xtating.`, show_alert: true });
        }
        if (minGapMinutes(job.schedule) < minInterval) {
          return ctx.answer({ text: `Eng kam interval ${minInterval} daqiqa. Avval jadvalni o'zgartiring.`, show_alert: true });
        }
        return update({ enabled: true, autoDisabled: false, pausedByPlan: false, failures: 0, nextRunAt: nextRun(job.schedule) }, "Yoqildi");
      }
      case "off":
        return update({ enabled: false, autoDisabled: false, pausedByPlan: false, nextRunAt: null }, "To'xtatildi");
      case "notify":
        return update({ notify: job.notify === false }, job.notify === false ? "Xabarlar yoqildi" : "Xabarlar o'chirildi");
      case "method":
        return update({ method: job.method === "GET" ? "POST" : "GET" }, "Saqlandi");
      case "timeout":
        return update({ timeout: otherTimeout(job) }, `Kutish vaqti: ${otherTimeout(job)} soniya`);
      case "run": {
        if (job.blocked) return ctx.answer({ text: "Bu ishni bot admini bloklagan.", show_alert: true });
        if (!takeManualRun(userId)) return ctx.answer(COOLDOWN_ANSWER);
        await ctx.answer({ text: "So'rov yuborilmoqda..." }).catch(() => {});
        ctx.loadingText = "So'rov yuborilmoqda";
        const log = await execute(job._id, { manual: true });
        if (!log) return ctx.reply("So'rov bajarilmadi. Birozdan keyin qayta urinib ko'ring.");
        return send(ctx, logPage(job, log));
      }
      case "test": {
        // Saqlashdan oldingi sinov: natija faqat ko'rsatiladi, logga yozilmaydi.
        if (!isDraft) return ctx.answer();
        if (!takeManualRun(userId)) return ctx.answer(COOLDOWN_ANSWER);
        await ctx.answer({ text: "Test qilinmoqda..." }).catch(() => {});
        ctx.loadingText = "Test qilinmoqda";
        const { url } = states.get(userId);
        const { signal } = stopSignal;
        const result = await runLimited(() => request({ url, method: "GET", body: "" }, { signal }));
        return safeEdit(ctx, await schedulePage(userId, "new", new URL(url).hostname,
          result.ok
            ? `✅ <b>${result.status} OK</b> · ${result.ms} ms`
            : `❌ <b>${esc(resultLabel(result))}</b> · ${result.ms} ms\n${reasonText(result)}`));
      }
      case "sch":
        return show(await schedulePage(userId, job._id, job.title));
      case "int": {
        const minutes = Number(extra);
        if (!INTERVALS.includes(minutes)) return ctx.answer();
        try {
          const saved = await applySchedule(userId, arg, { kind: "interval", minutes });
          return await show(jobPage(saved), { text: isDraft ? "✅ Cron ish yaratildi" : "✅ Jadval saqlandi" });
        } catch (error) {
          return ctx.answer({ text: short(error.message, 190), show_alert: true });
        }
      }
      case "daily":
      case "expr":
      case "title":
      case "url":
      case "body":
      case "headers":
        states.set(userId, { type: action, target: arg, ...(isDraft ? { url: states.get(userId).url } : {}) });
        await ctx.answer().catch(() => {});
        return ctx.reply(`${PROMPTS[action]}\nBekor qilish: /cancel`);
      case "del":
        return show({
          text: `❗ <b>${esc(job.title)}</b> va uning loglari o'chirilsinmi?`,
          rows: [[
            { text: "🗑 Ha, o'chirish", callback_data: `cr:delok:${job._id}` },
            { text: "⬅️ Yo'q", callback_data: `cr:j:${job._id}` },
          ]],
        });
      case "delok":
        await CronJobs.deleteOne({ _id: job._id, userId });
        return show(await listPage(userId, 0), { text: "O'chirildi" });
      default:
        return ctx.answer();
    }
  });

  /* ---------- Bot egasi bo'limi (/admin ichidan ochiladi) ---------- */
  const ADMIN_BACK = [{ text: "⬅️ Cron boshqaruvi", callback_data: "cra:home" }];

  async function adminHome() {
    const active = { enabled: true, blocked: { $ne: true } };
    const [total, enabled, failing, today, settings] = await Promise.all([
      CronJobs.countDocuments({}),
      CronJobs.countDocuments(active),
      CronJobs.countDocuments({ ...active, lastOk: false }),
      CronSettings.findOne({ _id: `day:${dayKey()}` }),
      getSettings(),
    ]);
    return {
      text:
        "⏰ <b>Cron ishlar boshqaruvi</b>\n\n" +
        `📋 Jami: <b>${total}</b> · 🟢 faol: <b>${enabled}</b> · 🔴 xato: <b>${failing}</b>\n` +
        `📊 Bugun: ✅ <b>${today?.ok || 0}</b> · ❌ <b>${today?.failed || 0}</b>\n\n` +
        `👤 Har bir foydalanuvchiga: <b>${settings.maxJobs} ta ish</b>\n` +
        `⏱ Eng kam interval: <b>${settings.minInterval} daqiqa</b>`,
      rows: [
        [
          { text: "📋 Barcha ishlar", callback_data: "cra:list:0" },
          { text: "🔴 Xatodagilar", callback_data: "cra:bad:0" },
        ],
        [{ text: "📜 Loglar", callback_data: "cra:logs" }, { text: "⚙️ Limitlar", callback_data: "cra:limits" }],
        ...(plus ? [[{ text: "⭐ Cron Plus — avto to'lov", callback_data: "cra:plus" }]] : []),
        [{ text: "🔄 Yangilash", callback_data: "cra:home" }],
        [{ text: "⬅️ Admin panel", callback_data: "admin:home" }],
      ],
    };
  }

  async function adminList(kind, wanted) {
    const filter = kind === "bad" ? { enabled: true, blocked: { $ne: true }, lastOk: false } : {};
    const total = await CronJobs.countDocuments(filter);
    const [page, pages] = clampPage(wanted, total, PAGE_SIZE);
    const jobs = await CronJobs.find(filter, NO_LOGS)
      .sort({ createdAt: -1 }).skip(page * PAGE_SIZE).limit(PAGE_SIZE).toArray();
    return {
      text: `${kind === "bad" ? "🔴 <b>Xato berayotgan ishlar</b>" : "📋 <b>Barcha cron ishlar</b>"}: ${total}`,
      rows: [
        ...jobs.map((job) => [{
          text: `${jobIcon(job)} ${short(job.title, 25)} · ${job.userId}`,
          callback_data: `cra:j:${job._id}`,
        }]),
        ...pager(page, pages, `cra:${kind}`),
        ADMIN_BACK,
      ],
    };
  }

  const adminJob = (job) => {
    const logs = newestLogs(job).slice(0, 10);
    return {
      small: true,
      text:
        `⏰ <b>${esc(job.title)}</b>\n\n` +
        `👤 <a href="tg://user?id=${job.userId}">${job.userId}</a>\n` +
        `🔗 <code>${esc(urlForAdmin(job.url))}</code>\n` +
        `🗓 ${esc(describe(job.schedule))} · ${job.method}\n` +
        `Holat: <b>${jobStatus(job)}</b>\n` +
        `📊 Jami: <b>${job.runs || 0}</b> · ✅ ${job.successes || 0} · ❌ ${job.errors || 0}\n\n` +
        `📜 <b>Oxirgi loglar</b>\n${logs.length ? quote(logs.map(logLine)) : "Hozircha log yo'q."}`,
      rows: [
        [
          job.blocked
            ? { text: "✅ Blokdan chiqarish", callback_data: `cra:unblock:${job._id}` }
            : { text: "🚫 Bloklash", callback_data: `cra:block:${job._id}` },
          { text: "🔄 Yangilash", callback_data: `cra:j:${job._id}` },
        ],
        [{ text: "⬅️ Barcha ishlar", callback_data: "cra:list:0" }],
      ],
    };
  };

  // Eng so'nggi ishlagan ishlarning o'zi yetadi: butun baza o'qilmaydi.
  const recentJobs = (logsPerJob) => CronJobs.find(
    { lastRunAt: { $ne: null } },
    { projection: { title: 1, url: 1, userId: 1, logs: { $slice: -logsPerJob } } },
  ).sort({ lastRunAt: -1 }).limit(20).toArray();

  async function adminLogs() {
    const jobs = await recentJobs(5);
    const logs = mergeLogs(jobs).slice(0, 20);
    return {
      small: true,
      text: "📜 <b>Oxirgi loglar — barcha foydalanuvchilar</b>\n\n" +
        (logs.length
          ? quote(logs.map((log) => `${logLine(log)}\n     ${siteLink(log.job, 30)} · <code>${log.job.userId}</code>`))
          : "Hozircha log yo'q."),
      rows: [
        [
          { text: "🔄 Yangilash", callback_data: "cra:logs" },
          ...(logs.length ? [{ text: "📄 HTML fayl", callback_data: "cra:html" }] : []),
        ],
        ADMIN_BACK,
      ],
    };
  }

  async function adminLimits() {
    const settings = await getSettings();
    const options = (values, current, action, label) => chunk(values.map((value) => ({
      text: `${value === current ? "✅ " : ""}${label(value)}`,
      callback_data: `cra:${action}:${value}`,
    })), 3);
    return {
      text:
        "⚙️ <b>Limitlar</b>\n\nYuqorida — bitta foydalanuvchining ishlari soni, pastda — eng kam interval.\n" +
        "Yangi limit avval yaratilgan ishlarni to'xtatmaydi.",
      rows: [
        ...options(JOB_LIMIT_OPTIONS, settings.maxJobs, "max", (value) => `${value} ta ish`),
        ...options(MIN_INTERVAL_OPTIONS, settings.minInterval, "min", (value) => `${value} daqiqa`),
        ADMIN_BACK,
      ],
    };
  }

  bot.onCallbackData(/^cra:([a-z]+)(?::(\w+))?$/, async (ctx, [, action, arg]) => {
    if (!isOwner(ctx.from.id)) {
      await ctx.answer({ text: "Bu bo'lim faqat bot egasi uchun.", show_alert: true });
      return;
    }
    let page;
    let answer = {};
    if (plus && action.startsWith("plus")) {
      const result = await plus.adminAction(action);
      if (result.prompt) states.set(ctx.from.id, { type: action });
      else states.delete(ctx.from.id);
      await ctx.answer(result.answer || {}).catch(() => {});
      if (result.prompt) await ctx.reply(result.prompt);
      if (result.page) await safeEdit(ctx, result.page);
      return;
    }
    if (action === "home") page = await adminHome();
    else if (action === "list" || action === "bad") page = await adminList(action, arg);
    else if (action === "logs") page = await adminLogs();
    else if (action === "html") {
      await ctx.answer({ text: "Fayl tayyorlanmoqda..." }).catch(() => {});
      return sendLogFile(
        ctx, "Cron loglar (oxirgi 20 ta ish)", await recentJobs(LOG_LIMIT), (job) => `${job.title} · ${job.userId}`,
      );
    } else if (action === "limits") page = await adminLimits();
    else if (action === "max" || action === "min") {
      const value = Number(arg);
      if (!(action === "max" ? JOB_LIMIT_OPTIONS : MIN_INTERVAL_OPTIONS).includes(value)) return ctx.answer();
      await CronSettings.updateOne(
        { _id: "main" },
        { $set: { [action === "max" ? "maxJobs" : "minInterval"]: value } },
        { upsert: true },
      );
      page = await adminLimits();
      answer = { text: "Saqlandi" };
    } else {
      const job = await CronJobs.findOne({ _id: String(arg) });
      if (!job) return ctx.answer({ text: "Cron ish topilmadi.", show_alert: true });
      if (action === "block" || action === "unblock") {
        const set = { blocked: action === "block", enabled: false, autoDisabled: false, pausedByPlan: false, nextRunAt: null };
        await CronJobs.updateOne({ _id: job._id }, { $set: set });
        Object.assign(job, set);
        answer = { text: set.blocked ? "Bloklandi" : "Blokdan chiqarildi" };
        await notify(
          job.userId,
          set.blocked
            ? `🚫 <b>${esc(job.title)}</b> cron ishingiz bot admini tomonidan bloklandi.`
            : `✅ <b>${esc(job.title)}</b> blokdan chiqarildi. Uni «📋 Ishlarim» bo'limidan qayta yoqing.`,
        );
      }
      page = adminJob(job);
    }
    await ctx.answer(answer).catch(() => {});
    await safeEdit(ctx, page);
  });

  return {
    ...(plus ? {
      handleApiRequest: plus.handleApiRequest,
      checkPayments: plus.checkPayments,
      checkExpired: plus.checkExpired,
      delete: plus.delete,
    } : {}),
    async start() {
      await Promise.all([
        CronJobs.createIndex({ enabled: 1, nextRunAt: 1 }),
        CronJobs.createIndex({ userId: 1, createdAt: 1 }),
        CronJobs.createIndex({ lastRunAt: -1 }),
      ]);
      if (timer) return;
      if (stopSignal.signal.aborted) stopSignal = new AbortController();
      timer = setInterval(processDue, TICK_MS);
      timer.unref?.();
      processDue();
      await plus?.start();
    },
    async stop() {
      clearInterval(timer);
      timer = null;
      stopSignal.abort();
      await Promise.allSettled([plus?.stop(), ...inFlight.values()]);
    },
    async cancelPending(ctx) {
      return states.delete(ctx?.from?.id);
    },
    processDue,
    idle: () => Promise.allSettled([...inFlight.values()]),
  };
}

module.exports = registerCronJob;
module.exports.createLimiter = createLimiter;
