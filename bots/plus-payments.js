"use strict";

/**
 * Astra Plus to'lovlari. Bot egasining Telegram akkaunti @CardXabarBot'dan olgan
 * kirim xabarlari o'qiladi. Har bir buyurtmaga takrorlanmas aniq summa beriladi,
 * shu summa kelganda buyurtma avtomatik tasdiqlanadi.
 *
 * Akkauntdagi boshqa chatlar o'qilmaydi.
 */
const crypto = require("node:crypto");
const { NewMessage } = require("teleproto/events");
const {
  buildMiniAppUrl, createTelegramClient, httpError, normalizePhoneNumber, validateWebAppInitData,
} = require("./user-scheduler");
const { createTelegramLogin } = require("./telegram-login");

const CARD_BOT = "CardXabarBot";
const PLUS_DAYS = 30;
const DAY_MS = 86_400_000;
const ORDER_TTL_MS = DAY_MS;
const LATE_CHECK_MS = 2 * DAY_MS; // server o'chib turgan paytdagi to'lovlar uchun
const MAX_SUFFIX = 999;
const TICK_MS = 10_000;
const SLOW_POLL_MS = 5 * 60_000;
const ACTIVE_ORDER_MS = 30 * 60_000;
const MIN_POLL_GAP_MS = 1_000;

/** "15 437.00" -> 15437; tiyinli yoki tushunarsiz summa -> null. */
function parseAmount(raw) {
  let value = raw.replace(/[\s\u00a0\u202f']/g, "");
  const cents = /[.,](\d{2})$/.exec(value);
  if (cents) {
    if (cents[1] !== "00") return null;
    value = value.slice(0, -3);
  }
  if (!/^\d+$|^\d{1,3}(?:[.,]\d{3})+$/.test(value)) return null;
  const amount = Number(value.replace(/[.,]/g, ""));
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

/** CardXabar xabaridan kirim summasini oladi. Chiqim, bekor qilingan va noaniq xabarlar -> null. */
function parseCardMessage(text) {
  const source = String(text || "");
  if (/[➖🔴]|(?:^|\n)\s*[-−–]\s*\d/u.test(source)) return null;
  if (/отмен|возврат|неусп|отказ|otmen|vozvrat|neusp|bekor|qaytar|rad etil|cash\s*back/iu.test(source)) return null;
  const credits = [...source.matchAll(/(?:➕|(?:^|\n)[^\S\n]*\+)[^\S\n]*(\d[\d \u00a0\u202f.,']*)[^\S\n]*(?:UZS|so['’ʻ`]?m|сум|sum)(?![\p{L}])/giu)];
  if (credits.length !== 1) return null;
  const amount = parseAmount(credits[0][1]);
  if (!amount) return null;
  return { amount, last4: /[*•·]+\s*(\d{4})(?!\d)/.exec(source)?.[1] || "" };
}

function createPlusPayments({
  bot, doc, AiPayments, AiUsers, AiSettings, encryptSecret, decryptSecret,
  publicApiBaseUrl = "", makeClient = createTelegramClient, onGranted, onAccountLost,
}) {
  const ownerId = Number(doc.ownerId);
  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH || "";
  let client = null;
  let cardBot = null;
  let connecting = null;
  let accountId = "";
  let timer = null;
  let stopped = false;
  let lostReported = false;
  let polling = null;
  let lastPollAt = 0;
  let deepPoll = true;
  const seen = new Set();

  // Buyurtma ochish va to'lovni tasdiqlash ketma-ket bajariladi: ikki kishiga bir
  // xil summa tushmaydi va bitta to'lov ikki marta hisoblanmaydi.
  let queue = Promise.resolve();
  const serial = (task) => {
    const result = queue.then(task);
    queue = result.catch(() => {});
    return result;
  };

  const saveConfig = (changes) => AiSettings.updateOne({ _id: "plus" }, { $set: changes }, { upsert: true });
  async function getConfig() {
    const stored = (await AiSettings.findOne({ _id: "plus" })) || {};
    return {
      enabled: stored.enabled === true,
      price: Number.isSafeInteger(stored.price) ? stored.price : 0,
      cardNumber: stored.cardNumber || "",
      cardOwner: stored.cardOwner || "",
      sessionEncrypted: stored.sessionEncrypted || "",
      account: stored.account || null,
    };
  }

  /* ---------- Akkaunt ---------- */
  async function attach(next, me) {
    const entity = await next.getEntity(CARD_BOT);
    if (!entity?.bot) throw new Error(`@${CARD_BOT} topilmadi.`);
    cardBot = entity;
    client = next;
    accountId = String(me.id);
    lostReported = false;
    deepPoll = true;
    next.addEventHandler((event) => {
      handleMessage(event?.message).catch((error) => console.error("CardXabar xabari ishlanmadi:", error.message));
    }, new NewMessage({ incoming: true }));
  }

  async function dropClient() {
    const old = client;
    client = null;
    cardBot = null;
    await old?.disconnect().catch(() => {});
  }

  function connect() {
    if (client || stopped) return Promise.resolve();
    connecting ||= (async () => {
      const { sessionEncrypted } = await getConfig();
      if (!sessionEncrypted || !apiId || !apiHash) return;
      const next = makeClient(decryptSecret(sessionEncrypted), apiId, apiHash);
      try {
        await next.connect();
        if (!await next.checkAuthorization()) throw new Error("Telegram sessiyasi tasdiqlanmadi.");
        const me = await next.getMe();
        if (stopped) throw new Error("Bot to'xtatildi.");
        await attach(next, me);
      } catch (error) {
        await next.disconnect().catch(() => {});
        if (!stopped && !lostReported) {
          lostReported = true;
          await onAccountLost?.();
        }
        throw error;
      }
    })().finally(() => { connecting = null; });
    return connecting;
  }

  const login = createTelegramLogin({
    makeClient, apiId, apiHash,
    isConnected: () => Boolean(client),
    onConnected: async (next, me) => {
      await attach(next, me);
      try {
        await saveConfig({
          sessionEncrypted: encryptSecret(next.session.save()),
          account: { id: String(me.id), username: me.username || "" },
        });
      } catch (error) {
        client = null;
        cardBot = null;
        throw error;
      }
    },
  });

  /** Sessiyani Telegram'da ham bekor qiladi. */
  async function disconnect() {
    await login.cancel();
    login.reset();
    const { sessionEncrypted } = await getConfig();
    if (client || sessionEncrypted) {
      const target = client || makeClient(decryptSecret(sessionEncrypted), apiId, apiHash);
      if (!client) await target.connect();
      if (await target.checkAuthorization()) await target.logOut();
      await target.disconnect().catch(() => {});
    }
    client = null;
    cardBot = null;
    await saveConfig({ sessionEncrypted: "", account: null, enabled: false });
  }

  async function handleApiRequest(action, body) {
    const user = validateWebAppInitData(body.initData, bot.token);
    if (Number(user.id) !== ownerId) throw httpError("Mini App faqat bot egasi uchun.", 403);
    if (action === "status") return login.status();
    if (action === "cancel") return login.cancel();
    if (action === "start") {
      if (body.consent !== true) throw httpError("Akkaunt ulash roziligi tasdiqlanishi kerak.", 400);
      const phone = normalizePhoneNumber(body.phoneNumber);
      if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
        throw httpError("Telefon raqamini xalqaro formatda kiriting, masalan +998901234567.", 400);
      }
      return login.start(phone);
    }
    if (["code", "password", "email", "email-code"].includes(action)) return login.submit(action, body.value);
    throw httpError("Mini App so'rovi topilmadi.", 404);
  }

  /* ---------- Buyurtmalar ---------- */
  const pendingOrders = () => AiPayments.find({ status: "pending" }).toArray();

  /** Foydalanuvchining ochiq buyurtmasi bo'lsa, o'sha summa qaytadi. */
  function createOrder(userId) {
    return serial(async () => {
      const { price } = await getConfig();
      const now = Date.now();
      const live = (await pendingOrders()).filter((order) => order.expiresAt.getTime() > now);
      const times = { touchedAt: new Date(now), expiresAt: new Date(now + ORDER_TTL_MS) };
      const existing = live.find((order) => order.userId === userId && order.price === price);
      if (existing) {
        await AiPayments.updateOne({ _id: existing._id }, { $set: times });
        return { ...existing, ...times };
      }
      const used = new Set(live.map((order) => order.amount));
      const free = [];
      for (let suffix = 1; suffix <= MAX_SUFFIX; suffix++) if (!used.has(price + suffix)) free.push(price + suffix);
      if (!free.length) return null;
      const order = {
        _id: crypto.randomBytes(8).toString("hex"),
        userId, price, amount: free[crypto.randomInt(free.length)], status: "pending", createdAt: new Date(now), ...times,
      };
      await AiPayments.insertOne(order);
      return order;
    });
  }

  /** Foydalanuvchiga Plus kunlarini qo'shadi; amaldagi muddat ustiga qo'shiladi. */
  async function extendPlus(userId, orderId) {
    const user = await AiUsers.findOne({ _id: userId });
    if (!user) return null;
    const until = new Date(Math.max(Date.now(), new Date(user.plusUntil || 0).getTime()) + PLUS_DAYS * DAY_MS);
    // Shu buyurtma bilan avval uzaytirilgan bo'lsa (server o'rtada o'chgan), takrorlanmaydi.
    const result = await AiUsers.updateOne(
      { _id: userId, plusOrderId: { $ne: orderId } }, { $set: { plusUntil: until, plusOrderId: orderId } },
    );
    return result.matchedCount ? until : new Date(user.plusUntil);
  }

  async function grant(order) {
    const until = await extendPlus(order.userId, order._id);
    await AiPayments.updateOne({ _id: order._id }, { $set: { granted: true } });
    if (until) await onGranted?.(order, until);
  }

  async function confirmPayment({ messageId, amount, last4, paidAt }) {
    const { cardNumber } = await getConfig();
    if (last4 && !cardNumber.endsWith(last4)) return false; // egasining boshqa kartasi
    if (await AiPayments.findOne({ messageId })) return false;
    const order = (await pendingOrders()).find((item) =>
      item.amount === amount && item.createdAt.getTime() <= paidAt + 5_000 && paidAt <= item.expiresAt.getTime());
    if (!order) return false;
    const claimed = await AiPayments.updateOne(
      { _id: order._id, status: "pending" },
      { $set: { status: "paid", granted: false, messageId, paidAt: new Date(paidAt) } },
    );
    if (claimed.matchedCount) await grant(order);
    return true;
  }

  async function handleMessage(message) {
    if (!message || message.out || !cardBot || String(message.peerId?.userId) !== String(cardBot.id)) return;
    const messageId = `${accountId}:${message.id}`;
    if (seen.has(messageId)) return;
    const payment = parseCardMessage(message.message);
    if (payment) {
      await serial(() => confirmPayment({ ...payment, messageId, paidAt: Number(message.date) * 1000 }));
    }
    seen.add(messageId);
    if (seen.size > 1000) seen.delete(seen.values().next().value);
  }

  /** Oxirgi CardXabar xabarlarini o'qiydi: jonli xabar o'tkazib yuborilgan bo'lsa ham to'lov topiladi. */
  function poll() {
    if (!client) return Promise.resolve();
    polling ||= (async () => {
      const wait = lastPollAt + MIN_POLL_GAP_MS - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      if (!client) return;
      lastPollAt = Date.now();
      let messages;
      try {
        messages = await client.getMessages(cardBot, { limit: deepPoll ? 100 : 30 });
      } catch (error) {
        // Egasi sessiyani Telegram'dan o'chirgan bo'lsa: qayta ulanib ko'riladi, bo'lmasa u ogohlantiriladi.
        if (/AUTH_KEY|SESSION_|USER_DEACTIVATED/.test(error?.errorMessage || "")) {
          await dropClient();
          lastPollAt = 0;
        }
        throw error;
      }
      deepPoll = false;
      for (const message of [...messages].reverse()) await handleMessage(message);
    })().finally(() => { polling = null; });
    return polling;
  }

  /** Egasi uchun: CardXabar'dagi oxirgi kirim to'g'ri o'qilayotganini ko'rsatadi. */
  async function lastIncome() {
    if (!client) throw new Error("Akkaunt ulanmagan.");
    const messages = await client.getMessages(cardBot, { limit: 50 });
    const found = [...messages].filter((message) => !message.out)
      .map((message) => ({ parsed: parseCardMessage(message.message), date: Number(message.date) * 1000 }))
      .find((item) => item.parsed);
    return { total: messages.length, income: found ? { ...found.parsed, date: new Date(found.date) } : null };
  }

  async function tick() {
    if (stopped) return;
    const now = Date.now();
    if (!client) {
      if (now - lastPollAt < SLOW_POLL_MS) return;
      lastPollAt = now;
      await connect();
      lastPollAt = 0;
    }
    if (!client) return;
    const orders = await pendingOrders();
    for (const order of orders) {
      if (order.expiresAt.getTime() < now - LATE_CHECK_MS) {
        await AiPayments.updateOne({ _id: order._id, status: "pending" }, { $set: { status: "expired" } });
      }
    }
    const waiting = orders.some((order) => order.touchedAt.getTime() > now - ACTIVE_ORDER_MS);
    if (orders.length && (deepPoll || waiting || now - lastPollAt > SLOW_POLL_MS)) await poll();
  }

  return {
    PLUS_DAYS,
    miniAppUrl: buildMiniAppUrl(publicApiBaseUrl, doc._id),
    getConfig,
    saveConfig,
    isConnected: () => Boolean(client),
    createOrder,
    extendPlus: (userId) => serial(() => extendPlus(userId, `admin:${crypto.randomUUID()}`)),
    tick,
    lastIncome,
    handleApiRequest,
    disconnect,
    async start() {
      stopped = false;
      // Pul olingan, lekin Plus berilmay qolgan buyurtmalar (server o'rtada o'chgan) yakunlanadi.
      for (const order of await AiPayments.find({ status: "paid", granted: false }).toArray()) {
        await serial(() => grant(order));
      }
      timer = setInterval(() => {
        tick().catch((error) => console.error(`@${doc.username} CardXabar tekshiruvi:`, error.message));
      }, TICK_MS);
      timer.unref?.();
      await connect();
      await poll();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await login.cancel();
      login.reset();
      await connecting?.catch(() => {});
      await dropClient();
    },
  };
}

module.exports = { createPlusPayments, parseCardMessage };
