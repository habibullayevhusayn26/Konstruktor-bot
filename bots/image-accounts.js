"use strict";

/**
 * Rasm yasash uchun Cloudflare akkauntlari (cheksiz). Kunlik bepul kvota token
 * emas, akkaunt bo'yicha hisoblanadi: shuning uchun har bir yozuv bitta
 * Account ID va uning tokeni. Hammasi AiSettings'da `cf:<id>` hujjatlarida turadi.
 */

const crypto = require("node:crypto");

const { richTable, toRich } = require("./rich-panel");

const API_URL = "https://api.cloudflare.com/client/v4/accounts";
const CHECK_TIMEOUT_MS = 15_000;
// Bepul kunlik kvota (UTC kuni bo'yicha) va rasm narxi, neyronlarda.
// Manba: developers.cloudflare.com/workers-ai/platform/pricing
const DAILY_NEURONS = 10_000;
const NEURONS_PER_IMAGE = 104.2;
const PAGE_SIZE = 8;
const STATS_ACCOUNTS = 10;
const MAX_BATCH = 100;
const PAUSED_BY_ADMIN = "Admin tomonidan o'chirildi";

const esc = (text) => String(text ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const utcDay = () => new Date().toISOString().slice(0, 10);
const accountKey = (accountId) => crypto.createHash("sha256").update(accountId).digest("hex").slice(0, 12);
const maskAccount = (accountId) => `${accountId.slice(0, 4)}…${accountId.slice(-4)}`;
const isAccountId = (value) => /^[A-Za-z0-9_-]{20,80}$/.test(value);
const isToken = (value) => /^[A-Za-z0-9_.-]{20,300}$/.test(value);

/** Boshqa model yoki qayta urinish yordam bermaydigan Cloudflare xatosi. */
function imageProblem(status, detail) {
  if (/daily free allocation|neurons/i.test(detail)) return "quota";
  if (status === 401 || status === 403) return "auth";
  return null;
}

function createImageAccounts({ AiSettings, encryptSecret, decryptSecret, fetchImpl, username, today, formatDate }) {
  let accounts = null; // jarayon bitta: xotiradagi holat asosiy, baza uning nusxasi

  const logError = (error) => console.error(`@${username} Cloudflare hisobi saqlanmadi:`, error.message);
  const save = (account, changes) => {
    Object.assign(account, changes);
    return AiSettings.updateOne({ _id: `cf:${account.id}` }, { $set: changes }).catch(logError);
  };

  /** Bugungi sarf; yangi UTC kunida kvota ham, to'xtatish ham noldan boshlanadi. */
  function usage(account) {
    if (account.day !== utcDay()) Object.assign(account, { day: utcDay(), neurons: 0, images: 0, paused: false });
    return account;
  }
  const saveUsage = (account, changes = {}) => {
    const { day, neurons, images, paused } = Object.assign(usage(account), changes);
    return save(account, { ...changes, day, neurons, images, paused });
  };
  const imagesLeft = (account) => (usage(account).paused
    ? 0
    : Math.max(0, Math.floor((DAILY_NEURONS - account.neurons) / NEURONS_PER_IMAGE)));

  const active = () => (accounts || []).filter((account) => account.active);
  /** Hozir ishlatsa bo'ladiganlar: avval bepul zaxirasi borlar, keyin qolganlari. */
  function available() {
    const ready = active().filter((account) => !usage(account).paused);
    return [...ready.filter((account) => imagesLeft(account) > 0), ...ready.filter((account) => imagesLeft(account) <= 0)];
  }

  async function store(accountId, tokenEncrypted, extra = {}) {
    const id = accountKey(accountId);
    const existing = accounts.find((account) => account.id === id);
    if (existing) {
      await save(existing, { tokenEncrypted, active: true, disabledReason: null, lastError: null });
      return "updated";
    }
    const account = {
      kind: "cloudflare", id, accountId, tokenEncrypted, mask: maskAccount(accountId),
      active: true, disabledReason: null, lastError: null,
      day: utcDay(), neurons: 0, images: 0, paused: false,
      total: 0, fails: 0, lastUsedAt: null, addedAt: new Date(), ...extra,
    };
    accounts.push(account);
    await AiSettings.updateOne({ _id: `cf:${id}` }, { $set: account }, { upsert: true });
    return "added";
  }

  /** Akkauntlarni yuklaydi; avvalgi yagona sozlamani ro'yxatga bir marta ko'chiradi. */
  async function sync(settings) {
    if (!accounts) {
      const stored = await AiSettings.find({ kind: "cloudflare" }).toArray();
      accounts ||= stored.sort((left, right) => new Date(left.addedAt) - new Date(right.addedAt));
    }
    const accountId = String(settings.cloudflareAccountId || "").trim();
    if (!accountId || !settings.cloudflareApiTokenEncrypted) return;
    if (!accounts.some((account) => account.id === accountKey(accountId))) {
      const { day, neurons = 0, images = 0, paused = false } = (await AiSettings.findOne({ _id: "image-usage" })) || {};
      await store(accountId, settings.cloudflareApiTokenEncrypted, day ? { day, neurons, images, paused } : {});
    }
    await AiSettings.updateOne({ _id: "main" }, { $set: { cloudflareAccountId: "", cloudflareApiTokenEncrypted: "" } });
  }

  /** Modellar ro'yxati so'raladi: kvota sarflanmaydi, ID va ruxsat tekshiriladi. */
  async function check(accountId, token) {
    try {
      const response = await fetchImpl(`${API_URL}/${encodeURIComponent(accountId)}/ai/models/search?per_page=1`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      return ![400, 401, 403, 404].includes(response.status);
    } catch {
      return true; // tarmoq xatosi tokenning yaroqsizligini anglatmaydi
    }
  }

  async function add(accountId, token) {
    if (!isAccountId(accountId) || !isToken(token)) return { status: "format", mask: "" };
    const mask = maskAccount(accountId);
    if (!await check(accountId, token)) return { status: "invalid", mask };
    return { status: await store(accountId, encryptSecret(token)), mask };
  }

  /** "ID token" juftliklari; faqat bitta ID yuborilsa, token alohida so'raladi. */
  function parse(text) {
    const parts = String(text || "").split(/[\s,;|]+/).filter(Boolean).slice(0, MAX_BATCH * 2);
    if (parts.length === 1) return { accountId: isAccountId(parts[0]) ? parts[0] : null, pairs: [] };
    if (parts.length % 2) return { accountId: null, pairs: [] };
    const pairs = [];
    for (let index = 0; index < parts.length; index += 2) {
      const [first, second] = parts.slice(index, index + 2);
      const swapped = /^[0-9a-f]{32}$/i.test(second) && !/^[0-9a-f]{32}$/i.test(first);
      pairs.push(swapped ? [second, first] : [first, second]);
    }
    return { accountId: null, pairs };
  }

  const countDay = (changes) =>
    AiSettings.updateOne({ _id: `cfday:${today()}` }, { $inc: changes }, { upsert: true }).catch(logError);

  function succeeded(account, neurons) {
    usage(account);
    saveUsage(account, {
      neurons: account.neurons + neurons, images: account.images + 1,
      total: (account.total || 0) + 1, lastUsedAt: new Date(), lastError: null,
    });
    countDay({ images: 1, neurons });
  }
  function failed(account, error) {
    const changes = { fails: (account.fails || 0) + 1, lastError: String(error.message).slice(0, 200) };
    if (error.imageProblem === "quota") saveUsage(account, { ...changes, paused: true });
    else save(account, error.imageProblem === "auth" ? { ...changes, active: false, disabledReason: "Yaroqsiz" } : changes);
    countDay({ errors: 1 });
  }

  /** Tokenni ochadi; shifr ochilmasa akkaunt o'chiriladi va null qaytadi. */
  function tokenOf(account) {
    try {
      const token = decryptSecret(account.tokenEncrypted);
      if (token) return token;
    } catch {}
    save(account, { active: false, disabledReason: "Shifrni ochib bo'lmadi" });
    return null;
  }

  /* ---------- Panellar ---------- */
  function status(account) {
    if (!account.active) return { icon: "🔴", label: "o'chiq" };
    if (usage(account).paused) return { icon: "⏳", label: "kunlik limiti tugagan" };
    return { icon: "🟢", label: "ishlayapti" };
  }
  const count = (icon) => accounts.filter((account) => status(account).icon === icon).length;
  const madeToday = () => accounts.reduce((sum, account) => sum + usage(account).images, 0);
  const totalLeft = () => active().reduce((sum, account) => sum + imagesLeft(account), 0);
  const leftText = (account) => {
    if (!account.active) return "";
    if (usage(account).paused) return ", 05:00 da yoqiladi";
    const left = imagesLeft(account);
    return left ? `, taxminan ${left} ta qoldi` : ", bepul qismi tugadi";
  };
  const back = { text: "⬅️ AI sozlamalari", callback_data: "aik:home" };

  function summary() {
    if (!accounts.length) return "☁️ Cloudflare akkauntlar: <b>yo'q</b>, rasm yasash ishlamaydi\n";
    const lines = `☁️ Cloudflare akkauntlar: <b>${accounts.length}</b> (🟢 ${count("🟢")} ⏳ ${count("⏳")} 🔴 ${count("🔴")})\n`;
    if (!active().length) return `${lines}🖼 Rasm yasash: <b>⛔ o'chirilgan</b>, yoqilgan akkaunt yo'q\n`;
    if (!available().length) {
      return `${lines}🖼 Rasm yasash: <b>⛔ o'chirilgan</b>, kunlik limit tugadi (${madeToday()} ta yasaldi). Soat 05:00 da o'zi yoqiladi\n`;
    }
    const left = totalLeft();
    return `${lines}🖼 Bugungi rasm zaxirasi: <b>${left ? `taxminan ${left} ta qoldi` : "bepul qismi tugadi"}</b> (${madeToday()} ta yasaldi)\n`;
  }

  function listPanel(page = 0) {
    if (!accounts.length) {
      return {
        text:
          "☁️ <b>Cloudflare akkauntlar</b>\n\nHali akkaunt qo'shilmagan, shuning uchun bot rasm yasay olmaydi.\n\n" +
          "Boshlash uchun «➕ Akkaunt qo'shish» ni bosing.",
        markup: { inline_keyboard: [[{ text: "➕ Akkaunt qo'shish", callback_data: "aik:cfadd" }], [back]] },
      };
    }
    const pages = Math.ceil(accounts.length / PAGE_SIZE);
    page = Math.min(Math.max(0, page), pages - 1);
    const start = page * PAGE_SIZE;
    const list = accounts.slice(start, start + PAGE_SIZE);
    const rows = [];
    for (let index = 0; index < list.length; index += 2) {
      rows.push(list.slice(index, index + 2).map((account, offset) => ({
        text: `${start + index + offset + 1}. ${status(account).icon} ${account.mask}`,
        callback_data: `aik:cfk:${account.id}`,
      })));
    }
    if (pages > 1) {
      rows.push([
        ...(page > 0 ? [{ text: "◀️ Oldingi", callback_data: `aik:cf:${page - 1}` }] : []),
        ...(page < pages - 1 ? [{ text: "Keyingi ▶️", callback_data: `aik:cf:${page + 1}` }] : []),
      ]);
    }
    rows.push(
      [
        { text: "➕ Akkaunt qo'shish", callback_data: "aik:cfadd" },
        { text: "🔄 Yangilash", callback_data: `aik:cf:${page}` },
      ],
      [{ text: "📊 Cloudflare statistika", callback_data: "aik:cfstats" }],
      [back],
    );
    return {
      rich:
        "<h2>☁️ Cloudflare akkauntlar</h2>" +
        richTable(
          [[accounts.length, count("🟢"), count("⏳"), count("🔴")].map((value) => `<b>${value}</b>`)],
          ["Jami", "🟢 Ishlayapti", "⏳ Limiti tugagan", "🔴 O'chiq"],
        ) +
        `<h4>Ro'yxat${pages > 1 ? `, ${page + 1}/${pages}-sahifa` : ""}</h4>` +
        richTable(list.map((account, index) => {
          const { icon, label } = status(account);
          return [
            `${start + index + 1}. <code>${esc(account.mask)}</code>`,
            `${icon} ${label}${leftText(account)}`,
            `<b>${usage(account).images}</b>`,
          ];
        }), ["Akkaunt", "Holati", "Bugun, rasm"]) +
        "<footer>Bir akkauntning kunlik limiti tugasa, bot o'zi keyingisiga o'tadi. Batafsil ko'rish uchun akkauntni tanlang 👇</footer>",
      text:
        "☁️ <b>Cloudflare akkauntlar</b>\n\n" +
        `Jami: <b>${accounts.length}</b>  |  🟢 ishlayapti: <b>${count("🟢")}</b>  |  ⏳ limiti tugagan: <b>${count("⏳")}</b>  |  🔴 o'chiq: <b>${count("🔴")}</b>\n\n` +
        list.map((account, index) => {
          const { icon, label } = status(account);
          return `<b>${start + index + 1}.</b> ${icon} <code>${esc(account.mask)}</code>\n     ${label}${leftText(account)} · bugun ${usage(account).images} rasm`;
        }).join("\n") +
        (pages > 1 ? `\n\nSahifa: ${page + 1}/${pages}` : "") +
        "\n\nℹ️ Bir akkauntning kunlik limiti tugasa, bot o'zi keyingisiga o'tadi.\nBatafsil ko'rish uchun akkauntni tanlang 👇",
      markup: { inline_keyboard: rows },
    };
  }

  function accountPanel(id) {
    const index = accounts.findIndex((account) => account.id === id);
    if (index < 0) return listPanel(0);
    const account = accounts[index];
    const { icon, label } = status(account);
    const paused = account.active && usage(account).paused;
    const advice = !account.active
      ? account.disabledReason === PAUSED_BY_ADMIN
        ? "Qayta ishlatish uchun «▶️ Yoqish» ni bosing."
        : "Cloudflare tokenni qabul qilmadi. Shu Account ID ni yangi token bilan qayta qo'shing."
      : paused ? "Kutish kifoya: soat 05:00 da (Toshkent) o'zi yoqiladi. Pullik tarifga o'tgan bo'lsangiz, hozir yoqing." : "";
    return {
      text:
        `☁️ <b>${index + 1}-akkaunt</b>  <code>${esc(account.mask)}</code>\n\n` +
        `Holati: ${icon} <b>${label}</b>${leftText(account)}\n` +
        (advice ? `💡 ${advice}\n` : "") +
        "\n📈 <b>Foydalanish</b>\n" +
        `Bugun: <b>${usage(account).images}</b> rasm, ${Math.round(account.neurons).toLocaleString("ru-RU")} / ${DAILY_NEURONS.toLocaleString("ru-RU")} neyron\n` +
        `Jami: <b>${account.total || 0}</b> rasm, <b>${account.fails || 0}</b> xato\n` +
        `Oxirgi marta: ${account.lastUsedAt ? formatDate(account.lastUsedAt) : "hali ishlatilmagan"}\n` +
        `Qo'shilgan: ${formatDate(account.addedAt)}`,
      markup: {
        inline_keyboard: [
          ...(paused ? [[{ text: "▶️ Hozir yoqish", callback_data: `aik:cfon:${id}` }]] : []),
          [
            account.active
              ? { text: "⏸ To'xtatib turish", callback_data: `aik:cfoff:${id}` }
              : { text: "▶️ Yoqish", callback_data: `aik:cfon:${id}` },
            { text: "🔄 Yangilash", callback_data: `aik:cfk:${id}` },
          ],
          [{ text: "🗑 Butunlay o'chirish", callback_data: `aik:cfdel:${id}`, style: "danger" }],
          [{ text: "⬅️ Akkauntlar ro'yxati", callback_data: `aik:cf:${Math.floor(index / PAGE_SIZE)}` }],
        ],
      },
    };
  }

  function deletePanel(id) {
    const account = accounts.find((item) => item.id === id);
    if (!account) return listPanel(0);
    const last = account.active && active().length === 1;
    return {
      text:
        `🗑 <b>Akkaunt botdan o'chirilsinmi?</b>\n<code>${esc(account.mask)}</code>\n\n` +
        (last ? "⚠️ Bu oxirgi yoqilgan akkaunt. O'chirsangiz, <b>bot rasm yasay olmay qoladi</b>.\n\n" : "") +
        "Vaqtincha kerak bo'lmasa, o'chirish o'rniga «To'xtatib turish» mumkin.",
      markup: {
        inline_keyboard: [
          [{ text: "🗑 Ha, o'chirish", callback_data: `aik:cfdelok:${id}`, style: "danger" }],
          [{ text: "⬅️ Yo'q, qaytish", callback_data: `aik:cfk:${id}` }],
        ],
      },
    };
  }

  async function statsPanel() {
    const days = await Promise.all(Array.from({ length: 7 }, async (_item, index) => {
      const day = today(new Date(Date.now() - index * 86_400_000));
      const { images = 0, errors = 0 } = (await AiSettings.findOne({ _id: `cfday:${day}` })) || {};
      return { day, images, errors };
    }));
    const neurons = accounts.reduce((sum, account) => sum + usage(account).neurons, 0);
    const shown = accounts.slice(0, STATS_ACCOUNTS);
    const head =
      "📊 <b>Cloudflare statistika</b>\n\n" +
      `${summary()}` +
      `⚡ Limitdan ishlatildi: <b>${Math.round(neurons).toLocaleString("ru-RU")}</b> / ${(active().length * DAILY_NEURONS).toLocaleString("ru-RU")} neyron\n`;
    const total = (field) => days.reduce((sum, item) => sum + item[field], 0);
    return {
      rich:
        toRich(head) +
        "<h4>📅 Oxirgi 7 kun</h4>" +
        richTable([
          ...days.map((item, index) => [index ? item.day.slice(5) : "<b>Bugun</b>", item.images, item.errors]),
          ["<b>Jami</b>", `<b>${total("images")}</b>`, `<b>${total("errors")}</b>`],
        ], ["Kun", "🎨 Rasm", "❌ Xato"]) +
        (shown.length
          ? "<h4>☁️ Akkauntlar</h4>" +
            richTable(shown.map((account, index) => [
              `${index + 1}. ${status(account).icon} <code>${esc(account.mask)}</code>`, usage(account).images, account.total || 0,
            ]), ["Akkaunt", "Bugun", "Jami"]) +
            (accounts.length > shown.length ? `<p>… yana ${accounts.length - shown.length} ta</p>` : "")
          : "") +
        "<footer>Limit va zaxira 05:00 da, kunlik rasm soni 00:00 da yangilanadi.</footer>",
      text:
        `${head}\n` +
        `🎨 Bugun: <b>${days[0].images}</b> rasm, <b>${days[0].errors}</b> xato\n` +
        `📅 7 kun: <b>${days.reduce((sum, item) => sum + item.images, 0)}</b> rasm, <b>${days.reduce((sum, item) => sum + item.errors, 0)}</b> xato\n\n` +
        days.map((item) => `${item.day.slice(5)} — ${item.images}${item.errors ? ` (${item.errors} xato)` : ""}`).join("\n") +
        (shown.length
          ? "\n\n☁️ <b>Akkauntlar:</b>\n" + shown.map((account, index) =>
            `${index + 1}. ${status(account).icon} <code>${esc(account.mask)}</code> — bugun ${usage(account).images}, jami ${account.total || 0}`).join("\n") +
            (accounts.length > shown.length ? `\n… yana ${accounts.length - shown.length} ta` : "")
          : "") +
        "\n\nℹ️ Limit va zaxira 05:00 da, kunlik rasm soni 00:00 da yangilanadi.",
      markup: {
        inline_keyboard: [
          [{ text: "☁️ Akkauntlar", callback_data: "aik:cf" }, { text: "🔄 Yangilash", callback_data: "aik:cfstats" }],
          [back],
        ],
      },
    };
  }

  return {
    sync, parse, add, available, succeeded, failed, tokenOf,
    summary, listPanel, accountPanel, deletePanel, statsPanel,
    size: () => accounts.length,
    isReady: () => active().length > 0,
    isPaused: () => active().length > 0 && !available().length,
    async setActive(id, on) {
      const account = accounts.find((item) => item.id === id);
      if (!account) return;
      if (on) await saveUsage(account, { active: true, disabledReason: null, paused: false });
      else await save(account, { active: false, disabledReason: PAUSED_BY_ADMIN });
    },
    async remove(id) {
      accounts = accounts.filter((account) => account.id !== id);
      await AiSettings.deleteOne({ _id: `cf:${id}` });
    },
  };
}

module.exports = { API_URL, NEURONS_PER_IMAGE, createImageAccounts, imageProblem };
