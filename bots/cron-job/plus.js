"use strict";

/**
 * Cron Plus: pullik tarif (ko'proq ish, qisqaroq interval). To'lovni umumiy
 * plus-payments moduli @CardXabarBot xabarlaridan topadi; bu yerda tarif
 * limitlari, sahifalar va muddat tugaganda ishlarni to'xtatish turadi.
 */

const { createPlusPayments } = require("../plus-payments");
const { minGapMinutes, nextRun } = require("./schedule");

const PLUS_NAME = "Cron Plus";
const PLUS_JOB_OPTIONS = [20, 30, 50, 100];
const PLUS_INTERVAL_OPTIONS = [1, 5];
const DEFAULT_PLUS_LIMITS = Object.freeze({ plusMaxJobs: 30, plusMinInterval: 1 });
const EXPIRY_CHECK_MS = 60_000;

const money = (value) => String(value).replace(/\B(?=(\d{3})+$)/g, " ");
const isPlus = (user) => new Date(user?.plusUntil || 0).getTime() > Date.now();
const nextOption = (options, current) => options[(options.indexOf(current) + 1) % options.length];

function createCronPlus({
  bot, doc, CronJobs, CronUsers, CronPayments, CronSettings, encryptSecret, decryptSecret,
  publicApiBaseUrl, makeClient, getSettings, notify, esc, fmtDate,
}) {
  const ownerId = Number(doc.ownerId);
  const day = (date) => fmtDate(date).slice(0, 10);
  const plusButton = (text = `⭐ ${PLUS_NAME}`) => ({ text, callback_data: "cr:plus" });
  let expiryTimer = null;

  const payments = createPlusPayments({
    bot, doc, AiPayments: CronPayments, AiUsers: CronUsers, AiSettings: CronSettings,
    encryptSecret, decryptSecret, publicApiBaseUrl,
    ...(makeClient ? { makeClient } : {}),
    onGranted: async (order, until) => {
      const restored = await restoreJobs(order.userId).catch((error) => {
        console.error(`@${doc.username} Plus ishlarini qayta yoqib bo'lmadi:`, error.message);
        return 0;
      });
      const limits = await limitsFor(order.userId);
      await notify(
        order.userId,
        `🎉 <b>To'lov qabul qilindi!</b>\n\n⭐ ${PLUS_NAME} faollashdi: <b>${day(until)}</b> gacha.\n` +
          `Endi ${limits.maxJobs} tagacha ish va ${limits.minInterval} daqiqalik interval ochiq.` +
          (restored ? `\n▶️ To'xtatilgan ${restored} ta ish qayta yoqildi.` : ""),
      );
      await notify(
        ownerId,
        `💰 <b>${PLUS_NAME} sotildi</b>\nTelegram ID: <code>${order.userId}</code>\nSumma: <b>${money(order.amount)} so'm</b>`,
      );
    },
    onAccountLost: () => notify(
      ownerId,
      `⚠️ <b>${PLUS_NAME}: Telegram akkauntga ulanib bo'lmadi</b>\n\nHozircha to'lovlar tekshirilmayapti va yangi xarid to'xtatildi. ` +
        "Bot o'zi qayta urinib turadi. Tiklanmasa, akkauntni uzib, qayta ulang.",
      { inline_keyboard: [[{ text: `⭐ ${PLUS_NAME}`, callback_data: "cra:plus" }]] },
    ),
  });

  /* ---------- Limitlar ---------- */
  const plusLimits = (settings) => {
    const { plusMaxJobs, plusMinInterval } = { ...DEFAULT_PLUS_LIMITS, ...settings };
    return {
      maxJobs: Math.max(plusMaxJobs, settings.maxJobs),
      minInterval: Math.min(plusMinInterval, settings.minInterval),
    };
  };
  async function limitsFor(userId) {
    const [settings, user] = await Promise.all([getSettings(), CronUsers.findOne({ _id: Number(userId) })]);
    return isPlus(user)
      ? { ...plusLimits(settings), plusUntil: new Date(user.plusUntil) }
      : { maxJobs: settings.maxJobs, minInterval: settings.minInterval, plusUntil: null };
  }
  const ensureUser = (userId) => CronUsers.updateOne(
    { _id: Number(userId) }, { $setOnInsert: { firstAt: new Date() } }, { upsert: true },
  );

  /** Muddati tugagan tarif: bepul limitga sig'magan ishlar to'xtatiladi. */
  async function downgrade(user) {
    const settings = await getSettings();
    const jobs = await CronJobs.find({ userId: user._id, enabled: true }, { projection: { logs: 0 } })
      .sort({ createdAt: 1 }).toArray();
    let kept = 0;
    let paused = 0;
    for (const job of user._id === ownerId ? [] : jobs) {
      if (kept < settings.maxJobs && minGapMinutes(job.schedule) >= settings.minInterval) {
        kept++;
        continue;
      }
      await CronJobs.updateOne({ _id: job._id }, { $set: { enabled: false, nextRunAt: null, pausedByPlan: true } });
      paused++;
    }
    // Muddat eng oxirida tozalanadi: server o'rtada o'chsa, tekshiruv takrorlanadi.
    const closed = await CronUsers.updateOne({ _id: user._id, plusUntil: user.plusUntil }, { $set: { plusUntil: null } });
    if (!closed.matchedCount) {
      await restoreJobs(user._id); // shu lahzada tarif uzaytirilgan
      return;
    }
    await notify(
      user._id,
      `⌛ <b>${PLUS_NAME} muddati tugadi</b>\n\n` +
        (paused
          ? `Bepul limitga sig'magan ${paused} ta ish to'xtatildi. Tarifni uzaytirsangiz, ular o'zi qayta yoqiladi.`
          : "Ishlaringiz bepul limit ichida, ular davom etadi."),
      { inline_keyboard: [[plusButton("🔄 Uzaytirish")]] },
    );
  }

  async function checkExpired() {
    const expired = await CronUsers.find({ plusUntil: { $ne: null, $lte: new Date() } }).toArray();
    for (const user of expired) await downgrade(user);
  }

  async function restoreJobs(userId) {
    const { maxJobs } = await limitsFor(userId);
    let active = await CronJobs.countDocuments({ userId, enabled: true });
    let restored = 0;
    const jobs = await CronJobs.find({ userId, pausedByPlan: true, blocked: false }, { projection: { logs: 0 } })
      .sort({ createdAt: 1 }).toArray();
    for (const job of jobs) {
      if (active >= maxJobs) break;
      await CronJobs.updateOne(
        { _id: job._id },
        { $set: { enabled: true, pausedByPlan: false, failures: 0, nextRunAt: nextRun(job.schedule) } },
      );
      active++;
      restored++;
    }
    return restored;
  }

  /* ---------- Sotuv ---------- */
  function missing(config, settings) {
    const plus = plusLimits(settings);
    return [
      !config.price && "narx",
      !config.cardNumber && "karta",
      !payments.isConnected() && "Telegram akkaunt",
      plus.maxJobs <= settings.maxJobs && plus.minInterval >= settings.minInterval && "bepul tarifdan yuqori limit",
    ].filter(Boolean);
  }
  async function onSale() {
    const [config, settings] = await Promise.all([payments.getConfig(), getSettings()]);
    return config.enabled && !missing(config, settings).length;
  }

  async function userPage(userId) {
    const [settings, config, limits, sale] = await Promise.all([
      getSettings(), payments.getConfig(), limitsFor(userId), onSale(),
    ]);
    const plus = plusLimits(settings);
    const until = limits.plusUntil && day(limits.plusUntil);
    const lines = [
      ["📋", "Ishlar", `${settings.maxJobs} ta`, `${plus.maxJobs} ta`],
      ["⏱", "Interval", `${settings.minInterval} daqiqa`, `${plus.minInterval} daqiqa`],
    ];
    const price = `${money(config.price)} so'm / ${payments.PLUS_DAYS} kun`;
    return {
      rich:
        `<h2>⭐ ${PLUS_NAME}</h2>` +
        (until ? `<p>✅ <mark>Sizda faol: <b>${until}</b> gacha</mark></p>` : "<p>Ko'proq ish va tezroq interval.</p>") +
        "<table bordered><tr><th>Tarif</th><th>🆓 Bepul</th><th>⭐ Plus</th></tr>" +
        lines.map(([icon, label, free, paid]) =>
          `<tr><td>${icon} ${label}</td><td align="center">${free}</td><td align="center"><b>${paid}</b></td></tr>`).join("") +
        "</table>" +
        (sale
          ? `<h3>💰 ${price}</h3><footer>To'lovni bot o'zi aniqlaydi va Plus'ni avtomatik yoqadi.</footer>`
          : "<blockquote>Hozircha sotuvda emas.</blockquote>"),
      text:
        `⭐ <b>${PLUS_NAME}</b>\n\n` +
        (until ? `✅ Sizda faol: <b>${until}</b> gacha\n\n` : "") +
        lines.map(([icon, label, free, paid]) => `${icon} ${label}: ${free} o'rniga <b>${paid}</b>`).join("\n") +
        (sale ? `\n\n💰 <b>${price}</b>` : "\n\nHozircha sotuvda emas."),
      rows: [
        ...(sale ? [[{ text: until ? "🔄 Muddatni uzaytirish" : "💳 Sotib olish", callback_data: "cr:buy" }]] : []),
        [{ text: "🏠 Bosh menyu", callback_data: "cr:home" }],
      ],
    };
  }

  /** To'lov sahifasi yoki tushunarli xato. */
  async function orderPage(userId) {
    if (!await onSale()) throw new Error("Hozir to'lov qabul qilinmayapti. Birozdan keyin urinib ko'ring.");
    await ensureUser(userId);
    const order = await payments.createOrder(userId);
    if (!order) throw new Error("Hozir to'lov navbati to'la. Birozdan keyin urinib ko'ring.");
    const { cardNumber, cardOwner } = await payments.getConfig();
    const amount = `${money(order.amount)} so'm`;
    const title = `💳 <b>${PLUS_NAME} uchun to'lov</b>`;
    const card = [
      `Karta: <code>${cardNumber.replace(/(\d{4})(?=\d)/g, "$1 ")}</code>`,
      ...(cardOwner ? [`Egasi: <b>${esc(cardOwner)}</b>`] : []),
    ];
    const recognition = "Yaxlitlamang! Bot to'lovingizni shu summadan taniydi.";
    const hint = "⏳ Hech narsa bosish shart emas: pul tushishi bilan bot o'zi aniqlaydi va Plus'ni yoqadi. Summa 24 soat amal qiladi.";
    return {
      rich: `<p>${title}</p><p>${card.join("<br>")}</p><h1>❗️ Aynan ${amount} o'tkazing</h1>` +
        `<h3><mark>${recognition}</mark></h3><footer>${hint}</footer>`,
      text: `${title}\n\n${card.join("\n")}\n\n❗️ <b>Aynan ${amount} o'tkazing</b>\n<b>${recognition}</b>\n\n${hint}`,
      rows: [
        [
          { text: "📋 Karta", copy_text: { text: cardNumber } },
          { text: "📋 Summa", copy_text: { text: String(order.amount) } },
        ],
        [{ text: "🏠 Bosh menyu", callback_data: "cr:home" }],
      ],
    };
  }

  /* ---------- Bot egasi ---------- */
  async function adminPage(note = "") {
    const [settings, config, active, sold] = await Promise.all([
      getSettings(), payments.getConfig(),
      CronUsers.countDocuments({ plusUntil: { $gt: new Date() } }),
      CronPayments.countDocuments({ status: "paid" }),
    ]);
    const plus = plusLimits(settings);
    const lacks = missing(config, settings);
    const account = config.account
      ? `${payments.isConnected() ? "🟢" : "🔴 aloqa yo'q:"} ${esc(config.account.username ? `@${config.account.username}` : `ID ${config.account.id}`)}`
      : "ulanmagan";
    return {
      text:
        (note ? `${note}\n\n` : "") +
        `⭐ <b>${PLUS_NAME} — avto to'lov</b>\n\n` +
        `Sotuv: <b>${!config.enabled ? "🔴 o'chiq" : lacks.length ? "🟠 to'xtab turibdi" : "🟢 yoqiq"}</b>\n` +
        `💰 Narx: <b>${config.price ? `${money(config.price)} so'm / ${payments.PLUS_DAYS} kun` : "kiritilmagan"}</b>\n` +
        `💳 Karta: <b>${config.cardNumber ? `•••• ${config.cardNumber.slice(-4)}${config.cardOwner ? ` (${esc(config.cardOwner)})` : ""}` : "kiritilmagan"}</b>\n` +
        `👤 Akkaunt: <b>${account}</b>\n` +
        `📦 Plus limiti: <b>${plus.maxJobs} ta ish, ${plus.minInterval} daqiqa</b>\n` +
        `👥 Faol Plus egalari: <b>${active}</b> · to'lovlar: <b>${sold}</b>\n` +
        (lacks.length ? `\n⚠️ Yetishmayapti: ${lacks.join(", ")}.\n` : "") +
        "\nKarta @CardXabarBot'ga ulangan bo'lishi kerak. Bot akkauntingizdagi faqat shu bot xabarlarini o'qiydi.",
      rows: [
        [{ text: "💰 Narx", callback_data: "cra:plusprice" }, { text: "💳 Karta", callback_data: "cra:pluscard" }],
        config.account
          ? [{ text: "🔎 CardXabar'ni tekshirish", callback_data: "cra:plustest" }, { text: "🔌 Akkauntni uzish", callback_data: "cra:plusout" }]
          : [payments.miniAppUrl
            ? { text: "🔗 Telegram akkauntni ulash", web_app: { url: payments.miniAppUrl } }
            : { text: "🔗 Telegram akkauntni ulash", callback_data: "cra:plusnourl" }],
        [
          { text: `📦 Ishlar: ${plus.maxJobs}`, callback_data: "cra:plusjobs" },
          { text: `⏱ Interval: ${plus.minInterval} daqiqa`, callback_data: "cra:plusmin" },
        ],
        [{ text: "🎁 Qo'lda Plus berish", callback_data: "cra:plusgive" }],
        [{ text: config.enabled ? "⏸ Sotuvni to'xtatish" : "▶️ Sotuvni yoqish", callback_data: "cra:plustoggle" }],
        [{ text: "🔄 Yangilash", callback_data: "cra:plus" }, { text: "⬅️ Cron boshqaruvi", callback_data: "cra:home" }],
      ],
    };
  }

  const PROMPTS = {
    plusprice: `💰 ${PLUS_NAME} narxini so'mda yuboring (${payments.PLUS_DAYS} kun uchun). Masalan: 15000`,
    pluscard:
      "💳 Pul tushadigan karta raqami va egasining ismini yuboring. Masalan:\n8600 1234 5678 9012 Ali Valiyev\n\n" +
      "Bu karta @CardXabarBot'ga ulangan bo'lishi kerak. Uni xaridorlar ko'radi.",
    plusgive:
      `🎁 ${payments.PLUS_DAYS} kun Plus beriladigan foydalanuvchining Telegram ID raqamini yuboring. ` +
      "Summani adashib o'tkazgan xaridor uchun ham shundan foydalaning.",
  };

  async function cardXabarNote() {
    try {
      const { total, income } = await payments.lastIncome();
      const { cardNumber } = await payments.getConfig();
      if (income) {
        return `✅ Oxirgi kirim o'qildi: <b>${money(income.amount)} so'm</b>${income.last4 ? `, karta •••• ${income.last4}` : ""}, ${day(income.date)}` +
          (income.last4 && cardNumber && !cardNumber.endsWith(income.last4)
            ? "\n⚠️ Bu kirim sotuv kartasiga emas, boshqa kartaga tushgan. Karta raqami to'g'riligini tekshiring."
            : "");
      }
      return total
        ? "⚠️ CardXabar xabarlari ko'rindi, lekin ular orasida kirim (➕) topilmadi. Kartaga kichik summa o'tkazib, qayta tekshiring."
        : "⚠️ Bu akkauntda @CardXabarBot xabarlari yo'q. Shu akkauntda CardXabar'ni ishga tushirib, kartangizni ulang.";
    } catch (error) {
      console.error(`@${doc.username} CardXabar sinovi:`, error.message);
      return "❌ CardXabar xabarlarini o'qib bo'lmadi. Birozdan keyin qayta urinib ko'ring.";
    }
  }

  /** Egasining tugmalari. { page, answer } yoki { prompt } qaytaradi. */
  async function adminAction(action) {
    if (PROMPTS[action]) return { prompt: `${PROMPTS[action]}\n\nBekor qilish: /cancel` };
    if (action === "plusnourl") {
      return { answer: { text: "Mini App uchun serverda ommaviy HTTPS manzil (PUBLIC_API_URL) kerak.", show_alert: true } };
    }
    if (action === "plusjobs" || action === "plusmin") {
      const settings = { ...DEFAULT_PLUS_LIMITS, ...await getSettings() };
      const set = action === "plusjobs"
        ? { plusMaxJobs: nextOption(PLUS_JOB_OPTIONS, settings.plusMaxJobs) }
        : { plusMinInterval: nextOption(PLUS_INTERVAL_OPTIONS, settings.plusMinInterval) };
      await CronSettings.updateOne({ _id: "main" }, { $set: set }, { upsert: true });
      return { page: await adminPage(), answer: { text: "Saqlandi" } };
    }
    if (action === "plustoggle") {
      const [config, settings] = await Promise.all([payments.getConfig(), getSettings()]);
      const lacks = missing(config, settings);
      if (!config.enabled && lacks.length) {
        return { answer: { text: `Avval kiriting: ${lacks.join(", ")}.`.slice(0, 200), show_alert: true } };
      }
      await payments.saveConfig({ enabled: !config.enabled });
      return { page: await adminPage(), answer: { text: config.enabled ? "Sotuv to'xtatildi" : "Sotuv yoqildi" } };
    }
    if (action === "plustest") return { page: await adminPage(await cardXabarNote()) };
    if (action === "plusout") {
      return {
        page: {
          text: "🔌 Akkaunt uzilsinmi?\n\nSotuv to'xtaydi va to'lovlar tekshirilmaydi. Faol Plus egalarining muddati saqlanadi.",
          rows: [[{ text: "🔌 Ha, uzish", callback_data: "cra:plusoutok" }, { text: "⬅️ Yo'q", callback_data: "cra:plus" }]],
        },
      };
    }
    if (action === "plusoutok") {
      let note = "✅ Akkaunt uzildi.";
      try {
        await payments.disconnect();
      } catch (error) {
        console.error(`@${doc.username} akkaunt uzilmadi:`, error.message);
        note = "❌ Akkauntni uzib bo'lmadi. Qayta urinib ko'ring yoki Telegram → Sozlamalar → Qurilmalar bo'limidan sessiyani o'chiring.";
      }
      return { page: await adminPage(note) };
    }
    return { page: await adminPage() };
  }

  /** Egasi yuborgan matn; noto'g'ri bo'lsa xato otadi. */
  async function adminInput(type, text) {
    if (type === "plusprice") {
      const price = Number(text.replace(/[\s.,']/g, ""));
      if (!Number.isSafeInteger(price) || price < 1000 || price > 10_000_000) {
        throw new Error("Narx 1 000 dan 10 000 000 so'mgacha butun son bo'lsin. Masalan: 15000");
      }
      await payments.saveConfig({ price });
      return adminPage("✅ Narx saqlandi.");
    }
    if (type === "pluscard") {
      const match = /^((?:\d[\s-]*){16})(?!\d)([\s\S]*)$/.exec(text);
      if (!match) throw new Error("16 xonali karta raqamini yuboring. Masalan: 8600 1234 5678 9012 Ali Valiyev");
      await payments.saveConfig({
        cardNumber: match[1].replace(/\D/g, ""),
        cardOwner: match[2].replace(/\s+/g, " ").trim().slice(0, 60),
      });
      return adminPage("✅ Karta saqlandi.");
    }
    const userId = /^\d{1,15}$/.test(text) ? Number(text) : 0;
    // Tarif chiqishidan oldingi foydalanuvchilar ro'yxatda bo'lmasligi mumkin.
    if (userId && await CronJobs.findOne({ userId })) await ensureUser(userId);
    const until = userId ? await payments.extendPlus(userId) : null;
    if (!until) throw new Error("Bunday foydalanuvchi topilmadi. U avval botga /start bosgan bo'lishi kerak.");
    await restoreJobs(userId);
    await notify(userId, `🎁 Sizga ${PLUS_NAME} berildi: <b>${day(until)}</b> gacha.`);
    return adminPage(`✅ ID ${userId} uchun Plus ${day(until)} gacha yoqildi.`);
  }

  const watchExpired = () => checkExpired().catch((error) => {
    console.error(`@${doc.username} Plus muddatlarini tekshirib bo'lmadi:`, error.message);
  });

  return {
    plusButton,
    limitsFor,
    ensureUser,
    onSale,
    userPage,
    orderPage,
    adminAction,
    adminInput,
    checkExpired,
    plusLimits,
    checkPayments: payments.tick,
    handleApiRequest: payments.handleApiRequest,
    async start() {
      await CronPayments.createIndex({ messageId: 1 }, { unique: true, sparse: true });
      await CronPayments.createIndex({ status: 1 });
      await CronUsers.createIndex({ plusUntil: 1 });
      expiryTimer ||= setInterval(watchExpired, EXPIRY_CHECK_MS);
      expiryTimer.unref?.();
      watchExpired();
      // Akkauntga ulanish cron ishlarini kechiktirmaydi va to'xtatib qo'ymaydi.
      payments.start().catch((error) => console.error(`@${doc.username} ${PLUS_NAME} ulanmadi:`, error.message));
    },
    async stop() {
      clearInterval(expiryTimer);
      expiryTimer = null;
      await payments.stop();
    },
    async delete() {
      if ((await payments.getConfig()).sessionEncrypted) await payments.disconnect();
    },
  };
}

module.exports = { createCronPlus };
