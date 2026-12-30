/**
 * Zayavka bot: kanal va guruhlarga kelgan qo'shilish so'rovlarini (chat join request)
 * avtomatik yoki qo'lda qabul qiladi.
 *
 * Botdan hamma birdek foydalanadi: har bir foydalanuvchi o'zi admin bo'lgan
 * kanal/guruhlarni ulaydi va faqat ularni boshqaradi. Chatni boshqaruvchilar
 * ro'yxati JoinChats.managers da saqlanadi (bir chatni bir nechta admin
 * boshqarishi mumkin).
 */

const PAGE_SIZE = 6;
const DELAYS = [0, 30, 60, 300, 1800, 3600];
const REQUEST_CHANNEL = 4101;
const REQUEST_GROUP = 4102;
const DUE_INTERVAL_MS = 5000;
const NOTIFY_LIMIT_PER_MINUTE = 20;
const BULK_LIMIT = 5000;
const MAX_CHATS_PER_USER = 50;
const CHAT_ACTIONS = new Set([
  "c", "m", "dl", "n", "w", "wd", "wo", "p", "y", "r", "ny", "nr",
  "e", "ex", "ba", "bd", "bdo", "l", "x", "xo",
]);
const MODES = {
  auto: "⚡ Avto qabul",
  manual: "✋ Qo'lda",
  off: "⛔ O'chiq",
};
const MODE_ICONS = { auto: "⚡", manual: "✋", off: "⛔" };
const DEFAULT_WELCOME =
  "Assalomu alaykum, {name}! 👋\n«{chat}» ga qo'shilish so'rovingiz qabul qilindi ✅";
const BUTTONS = {
  channel: "📢 Kanal tanlash",
  group: "👥 Guruh tanlash",
  cancel: "❌ Bekor qilish",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const esc = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
const fmtDelay = (seconds) =>
  !seconds
    ? "darhol"
    : seconds < 60
      ? `${seconds} soniya`
      : seconds < 3600
        ? `${seconds / 60} daqiqa`
        : `${seconds / 3600} soat`;
const chatKind = (chat) =>
  chat.type === "channel"
    ? chat.username ? "Ommaviy kanal" : "Maxfiy kanal"
    : chat.username ? "Ommaviy guruh" : "Maxfiy guruh";
const fullName = (r) =>
  [r.firstName ?? r.first_name, r.lastName ?? r.last_name].filter(Boolean).join(" ") || "Foydalanuvchi";
const userLabel = (r) => {
  const username = r.username ? ` (@${esc(r.username)})` : "";
  return `<a href="tg://user?id=${Number(r.userId ?? r.id)}">${esc(fullName(r))}</a>${username}`;
};
const ago = (date) => {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(date).getTime()) / 1000));
  if (seconds < 60) return "hozirgina";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} daq oldin`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} soat oldin`;
  return `${Math.floor(seconds / 86400)} kun oldin`;
};
const startOfDay = () => {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
};
const EXPORT_LIMIT = 100_000;
const EXPORT_PERIODS = { 1: "Bugun", 7: "Oxirgi 7 kun", 30: "Oxirgi 30 kun", 0: "Butun davr" };
const STATUS_LABELS = {
  pending: "Kutilmoqda",
  processing: "Jarayonda",
  approved: "Qabul qilingan",
  declined: "Rad etilgan",
  expired: "Eskirgan",
  failed: "Xato",
};
const tashkentFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Tashkent",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const fmtDate = (date) => (date ? tashkentFormat.format(new Date(date)) : "");
const dayKey = (date) => fmtDate(date).slice(0, 10);
function csvCell(value, text) {
  let cell = value === null || value === undefined ? "" : String(value);
  // Excel formula injection himoyasi (foydalanuvchi ismlari va h.k.)
  if (text && /^[=+\-@\t\r]/.test(cell)) cell = `'${cell}`;
  return /[";\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
}
const toCsv = (header, rows) =>
  "\uFEFF" + [header, ...rows].map((row) => row.map(([value, text]) => csvCell(value, text)).join(";")).join("\r\n");
const fmtDuration = (seconds) => {
  if (!Number.isFinite(seconds)) return "—";
  if (seconds < 60) return `${Math.round(seconds)} soniya`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} daqiqa`;
  return `${(seconds / 3600).toFixed(1)} soat`;
};

/**
 * Zayavkalar ro'yxatidan statistika va ikkita CSV (ro'yxat + kunlik) tayyorlaydi.
 */
function buildExport(requests, chatTitles, { days, scopeTitle, now = new Date() }) {
  const counts = { total: requests.length, pending: 0, processing: 0, approved: 0, declined: 0, expired: 0, failed: 0 };
  const daily = new Map();
  const perChat = new Map();
  let waitSum = 0;
  let waitCount = 0;
  const rows = [];
  for (const r of requests) {
    counts[r.status] = (counts[r.status] || 0) + 1;
    const title = chatTitles.get(r.chatId) || String(r.chatId);
    const wait = r.processedAt && r.createdAt
      ? (new Date(r.processedAt) - new Date(r.createdAt)) / 1000
      : null;
    if (r.status === "approved" && wait !== null && wait >= 0) {
      waitSum += wait;
      waitCount++;
    }
    const key = `${dayKey(r.createdAt)}|${r.chatId}`;
    const day = daily.get(key) || { date: dayKey(r.createdAt), title, received: 0, approved: 0, declined: 0, pending: 0, other: 0 };
    day.received++;
    if (r.status === "approved") day.approved++;
    else if (r.status === "declined") day.declined++;
    else if (r.status === "pending" || r.status === "processing") day.pending++;
    else day.other++;
    daily.set(key, day);
    const chatStat = perChat.get(title) || { received: 0, approved: 0 };
    chatStat.received++;
    if (r.status === "approved") chatStat.approved++;
    perChat.set(title, chatStat);
    rows.push([
      [fmtDate(r.createdAt)],
      [title, true],
      [r.chatId],
      [r.userId],
      [[r.firstName, r.lastName].filter(Boolean).join(" "), true],
      [r.username ? `@${r.username}` : "", true],
      [STATUS_LABELS[r.status] || r.status],
      [fmtDate(r.processedAt)],
      [r.processedBy === "auto" ? "Avto" : r.processedBy || ""],
      [wait !== null && wait >= 0 ? Math.round(wait) : ""],
      [r.inviteLink || "", true],
      [r.bio || "", true],
    ]);
  }
  const decided = counts.approved + counts.declined;
  const rate = decided ? Math.round((counts.approved / decided) * 100) : 0;
  const top = [...perChat.entries()].sort((a, b) => b[1].received - a[1].received).slice(0, 5);
  const summary =
    `📊 <b>Zayavka statistikasi</b>\n` +
    `📢 ${esc(scopeTitle)} · ${EXPORT_PERIODS[days] || "Butun davr"}\n` +
    `🕒 ${fmtDate(now)} (Toshkent)\n\n` +
    `📥 Jami so'rovlar: <b>${counts.total}</b>\n` +
    `✅ Qabul: <b>${counts.approved}</b> · ❌ Rad: <b>${counts.declined}</b>\n` +
    `⏳ Kutilmoqda: <b>${counts.pending + counts.processing}</b> · ⌛ Eskirgan/xato: <b>${counts.expired + counts.failed}</b>\n` +
    `📈 Qabul ulushi: <b>${rate}%</b>\n` +
    `⏱ O'rtacha kutish (qabulgacha): <b>${fmtDuration(waitCount ? waitSum / waitCount : NaN)}</b>` +
    (top.length > 1
      ? "\n\n🏆 <b>Eng faol chatlar:</b>\n" +
        top.map(([title, s], i) => `${i + 1}. ${esc(title.slice(0, 40))} — ${s.received} (${s.approved} qabul)`).join("\n")
      : "");
  const requestsCsv = toCsv(
    [["So'rov vaqti"], ["Chat"], ["Chat ID"], ["User ID"], ["Ism"], ["Username"], ["Holat"],
      ["Ko'rib chiqilgan vaqt"], ["Kim tomonidan"], ["Kutish (soniya)"], ["Havola"], ["Bio"]],
    rows,
  );
  const dailyCsv = toCsv(
    [["Sana"], ["Chat"], ["Kelgan"], ["Qabul"], ["Rad"], ["Kutilmoqda"], ["Eskirgan/xato"], ["Qabul ulushi %"]],
    [...daily.values()]
      .sort((a, b) => (a.date === b.date ? a.title.localeCompare(b.title) : a.date < b.date ? 1 : -1))
      .map((d) => [
        [d.date], [d.title, true], [d.received], [d.approved], [d.declined], [d.pending], [d.other],
        [d.approved + d.declined ? Math.round((d.approved / (d.approved + d.declined)) * 100) : 0],
      ]),
  );
  return { summary: summary.slice(0, 1024), requestsCsv, dailyCsv, counts };
}

const html = (reply_markup) => ({
  parse_mode: "HTML",
  link_preview_options: { is_disabled: true },
  ...(reply_markup ? { reply_markup } : {}),
});

function registerJoinRequest(bot, { doc, JoinChats, JoinRequests, JoinSettings }) {
  if (!JoinChats || !JoinRequests || !JoinSettings) {
    throw new Error("Zayavka bot uchun ma'lumotlar bazasi kolleksiyalari berilmagan.");
  }
  const ownerId = Number(doc.ownerId);
  const states = new Map();
  let dueTimer = null;
  let dueRunning = false;
  let migrated = false;
  const notifyWindows = new Map();

  /* ---------- Boshqaruvchilar ---------- */
  // Eski versiyada chatlar umumiy edi (bot egasi + adminlar). Bir martalik
  // ko'chirish: boshqaruvchisi yo'q chatlar shu odamlarga biriktiriladi.
  async function migrateLegacyChats() {
    if (migrated) return;
    const settings = await JoinSettings.findOne({ _id: "main" });
    if (!settings?.multiUser) {
      const legacy = [ownerId, ...(Array.isArray(settings?.admins) ? settings.admins.map(Number) : [])]
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      await JoinChats.updateMany(
        { managers: { $exists: false } },
        { $set: { managers: [...new Set(legacy)] } },
      );
      await JoinSettings.updateOne({ _id: "main" }, { $set: { multiUser: true } }, { upsert: true });
    }
    migrated = true;
  }
  const userChats = async (userId) => {
    await migrateLegacyChats();
    return JoinChats.find({ managers: Number(userId) }).sort({ addedAt: 1 }).toArray();
  };
  const userChatIds = async (userId) => (await userChats(userId)).map((chat) => chat._id);
  const canManage = async (userId, chatId) => {
    await migrateLegacyChats();
    return Boolean(await JoinChats.findOne({ _id: chatId, managers: Number(userId) }));
  };
  async function notifyManagers(chat, text, reply_markup) {
    for (const id of new Set((chat?.managers || []).map(Number))) {
      await bot.sendMessage(id, text, html(reply_markup)).catch((error) => {
        console.error(`@${doc.username} foydalanuvchisiga xabar yuborilmadi:`, error.message);
      });
    }
  }

  /* ---------- Telegram chaqiruvlari ---------- */
  async function callApi(method, payload) {
    try {
      return await bot.api(method, payload);
    } catch (error) {
      const retryAfter = error.parameters?.retry_after;
      if (!retryAfter) throw error;
      await sleep((retryAfter + 1) * 1000);
      return bot.api(method, payload);
    }
  }
  async function safeEdit(ctx, text, reply_markup) {
    try {
      await ctx.edit(text, html(reply_markup));
    } catch (error) {
      if (/message is not modified/i.test(error.message)) return;
      await ctx.reply(text, html(reply_markup));
    }
  }

  /* ---------- Chatlar ---------- */
  async function upsertChat(chat, managerId = null) {
    await JoinChats.updateOne(
      { _id: chat.id },
      {
        $set: {
          title: chat.title || chat.username || String(chat.id),
          type: chat.type,
          username: chat.username || null,
          active: true,
        },
        $setOnInsert: {
          mode: "manual",
          delay: 0,
          notify: true,
          welcome: null,
          approved: 0,
          declined: 0,
          addedAt: new Date(),
        },
      },
      { upsert: true },
    );
    if (Number.isSafeInteger(Number(managerId)) && Number(managerId) > 0) {
      await JoinChats.updateOne({ _id: chat.id }, { $addToSet: { managers: Number(managerId) } });
    }
    return JoinChats.findOne({ _id: chat.id });
  }

  async function attachChat(ctx, chatRef) {
    try {
      const chat = await bot.api("getChat", { chat_id: chatRef });
      if (!["channel", "supergroup", "group"].includes(chat.type)) {
        throw new Error("Faqat kanal yoki guruh ulash mumkin.");
      }
      const member = await bot.api("getChatMember", { chat_id: chat.id, user_id: doc.telegramId || doc._id });
      if (member.status !== "administrator") {
        throw new Error(`@${doc.username} bu chatda administrator emas. Avval botni admin qiling.`);
      }
      if (!member.can_invite_users) {
        throw new Error("Botga \"Foydalanuvchilarni taklif qilish\" (Invite users) huquqini bering.");
      }
      const user = await bot.api("getChatMember", { chat_id: chat.id, user_id: ctx.from.id });
      if (!["creator", "administrator"].includes(user.status)) {
        throw new Error("Siz bu chatning administratori emassiz.");
      }
      if (!(await canManage(ctx.from.id, chat.id)) &&
        (await userChats(ctx.from.id)).length >= MAX_CHATS_PER_USER) {
        throw new Error(`Ko'pi bilan ${MAX_CHATS_PER_USER} ta kanal/guruh ulash mumkin.`);
      }
      states.delete(ctx.from.id);
      await upsertChat(chat, ctx.from.id);
      await ctx.reply(`✅ Ulandi: <b>${esc(chat.title || chat.username)}</b>`, html({ remove_keyboard: true }));
      const panel = await chatPanel(chat.id);
      await ctx.reply(panel.text, html(panel.markup));
    } catch (error) {
      await ctx.reply(
        `❌ ${esc(error.message)}\n\nQayta tanlang yoki /cancel bosing.`,
        html(addKeyboard()),
      );
    }
  }

  /* ---------- So'rovlarni qayta ishlash ---------- */
  async function sendWelcome(request, chat) {
    if (chat.welcome === false) return;
    const custom = chat.welcome && chat.welcome.text ? chat.welcome : null;
    const source = custom ? custom.text : DEFAULT_WELCOME;
    const hasPlaceholders = /\{(name|chat)\}/.test(source);
    const text = source
      .replaceAll("{name}", request.firstName || "do'st")
      .replaceAll("{chat}", chat.title || "");
    await bot.sendMessage(request.userChatId || request.userId, text, {
      ...(custom?.entities?.length && !hasPlaceholders ? { entities: custom.entities } : {}),
      link_preview_options: { is_disabled: true },
    }).catch(() => {
      // Telegram foydalanuvchiga faqat so'rovdan keyingi qisqa vaqt ichida yozishga ruxsat beradi.
    });
  }

  async function decide(chatId, userId, approve, by) {
    const id = `${chatId}:${userId}`;
    const request = await JoinRequests.findOne({ _id: id });
    if (!request) return { ok: false, status: "missing" };
    const claim = await JoinRequests.updateOne(
      { _id: id, status: "pending" },
      { $set: { status: "processing" } },
    );
    if (!claim.modifiedCount) return { ok: false, status: request.status };

    let status;
    let lastError = null;
    try {
      await callApi(approve ? "approveChatJoinRequest" : "declineChatJoinRequest", {
        chat_id: chatId,
        user_id: userId,
      });
      status = approve ? "approved" : "declined";
    } catch (error) {
      const message = String(error.message || "");
      if (/USER_ALREADY_PARTICIPANT/i.test(message)) status = "approved";
      else if (/HIDE_REQUESTER_MISSING|REQUEST_MISSING|not found/i.test(message)) status = "expired";
      else {
        lastError = message;
        status = (request.attempts || 0) + 1 >= 3 ? "failed" : "pending";
      }
    }
    await JoinRequests.updateOne(
      { _id: id },
      {
        $set: {
          status,
          processedAt: status === "pending" ? null : new Date(),
          processedBy: by,
          lastError,
          ...(status === "pending" ? { dueAt: new Date(Date.now() + 60_000) } : {}),
        },
        ...(lastError ? { $inc: { attempts: 1 } } : {}),
      },
    );
    if (status === "approved" || status === "declined") {
      await JoinChats.updateOne({ _id: chatId }, { $inc: { [status]: 1 } });
    }
    if (status === "approved" && approve) {
      const chat = await JoinChats.findOne({ _id: chatId });
      if (chat) await sendWelcome(request, chat);
    }
    return { ok: status === "approved" || status === "declined", status, error: lastError };
  }

  async function processDue() {
    if (dueRunning) return;
    dueRunning = true;
    try {
      const due = await JoinRequests.find({ status: "pending", dueAt: { $lte: new Date() } })
        .sort({ dueAt: 1 })
        .limit(50)
        .toArray();
      const modes = new Map();
      for (const request of due) {
        if (!modes.has(request.chatId)) {
          modes.set(request.chatId, (await JoinChats.findOne({ _id: request.chatId }))?.mode);
        }
        if (modes.get(request.chatId) !== "auto") {
          await JoinRequests.updateOne({ _id: request._id }, { $set: { dueAt: null } });
          continue;
        }
        await decide(request.chatId, request.userId, true, "auto");
        await sleep(40);
      }
    } catch (error) {
      console.error(`@${doc.username} kechiktirilgan zayavkalarni qabul qilib bo'lmadi:`, error.message);
    } finally {
      dueRunning = false;
    }
  }

  async function bulkDecide(ctx, chatId, approve) {
    const filter = {
      status: "pending",
      chatId: chatId === "all" ? { $in: await userChatIds(ctx.from.id) } : chatId,
    };
    const list = await JoinRequests.find(filter).sort({ createdAt: 1 }).limit(BULK_LIMIT).toArray();
    if (!list.length) {
      await safeEdit(ctx, "Kutilayotgan so'rovlar yo'q.", {
        inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: chatId === "all" ? "jr:home" : `jr:c:${chatId}` }]],
      });
      return;
    }
    const verb = approve ? "Qabul qilinmoqda" : "Rad etilmoqda";
    await safeEdit(ctx, `⏳ ${verb}: 0/${list.length}`);
    let done = 0;
    let ok = 0;
    let skipped = 0;
    for (const request of list) {
      const result = await decide(request.chatId, request.userId, approve, ctx.from.id);
      done++;
      if (result.ok) ok++;
      else skipped++;
      if (done % 25 === 0) await safeEdit(ctx, `⏳ ${verb}: ${done}/${list.length}`);
      await sleep(40);
    }
    await safeEdit(
      ctx,
      `${approve ? "✅ Qabul qilindi" : "❌ Rad etildi"}: <b>${ok}</b>` +
        (skipped ? `\n⚠️ O'tkazib yuborildi (eskirgan yoki xato): ${skipped}` : ""),
      {
        inline_keyboard: [[{
          text: "⬅️ Orqaga",
          callback_data: chatId === "all" ? "jr:home" : `jr:c:${chatId}`,
        }]],
      },
    );
  }

  /* ---------- Eksport ---------- */
  function exportMenu(scope) {
    const back = scope === "all" ? "jr:home" : `jr:c:${scope}`;
    return {
      text:
        "📤 <b>Statistika eksporti</b>\n\n" +
        "Davrni tanlang. Bot ikkita CSV fayl yuboradi (Excel va Google Sheets'da ochiladi):\n" +
        "• <b>zayavkalar</b> — har bir so'rov: vaqt, foydalanuvchi, holat, kim qabul qilgani, kutish vaqti;\n" +
        "• <b>kunlik</b> — har kun va har chat bo'yicha kelgan/qabul/rad soni.",
      markup: {
        inline_keyboard: [
          [
            { text: EXPORT_PERIODS[1], callback_data: `jr:ex:${scope}:1` },
            { text: EXPORT_PERIODS[7], callback_data: `jr:ex:${scope}:7` },
          ],
          [
            { text: EXPORT_PERIODS[30], callback_data: `jr:ex:${scope}:30` },
            { text: EXPORT_PERIODS[0], callback_data: `jr:ex:${scope}:0` },
          ],
          [{ text: "⬅️ Orqaga", callback_data: back }],
        ],
      },
    };
  }

  async function sendExport(ctx, scope, days) {
    const chats = scope === "all"
      ? await userChats(ctx.from.id)
      : await JoinChats.find({ _id: Number(scope) }).toArray();
    const chatTitles = new Map(chats.map((chat) => [chat._id, chat.title]));
    let since = null;
    if (days === 1) {
      since = new Date(`${dayKey(new Date())}T00:00:00+05:00`);
    } else if (days > 0) {
      since = new Date(Date.now() - days * 86_400_000);
    }
    const filter = {
      chatId: scope === "all" ? { $in: chats.map((chat) => chat._id) } : Number(scope),
      ...(since ? { createdAt: { $gte: since } } : {}),
    };
    const requests = await JoinRequests.find(filter).sort({ createdAt: -1 }).limit(EXPORT_LIMIT).toArray();
    const scopeTitle = scope === "all" ? "Barcha chatlar" : chatTitles.get(Number(scope)) || String(scope);
    if (!requests.length) {
      await ctx.reply(`📭 ${EXPORT_PERIODS[days] || "Tanlangan davr"} uchun zayavkalar topilmadi.`);
      return;
    }
    const data = buildExport(requests, chatTitles, { days, scopeTitle });
    const stamp = dayKey(new Date());
    const base = scope === "all" ? "barcha" : String(Math.abs(Number(scope)));
    await bot.sendDocument(
      ctx.from.id,
      Buffer.from(data.requestsCsv, "utf8"),
      `zayavkalar_${base}_${stamp}.csv`,
      { caption: data.summary, parse_mode: "HTML" },
    );
    await bot.sendDocument(
      ctx.from.id,
      Buffer.from(data.dailyCsv, "utf8"),
      `kunlik_statistika_${base}_${stamp}.csv`,
      {
        caption: requests.length >= EXPORT_LIMIT
          ? `⚠️ Faqat oxirgi ${EXPORT_LIMIT} ta so'rov eksport qilindi.`
          : "📅 Kunlik statistika",
      },
    );
  }

  /* ---------- Panellar ---------- */
  function addKeyboard() {
    const rights = { can_manage_chat: true, can_invite_users: true };
    return {
      resize_keyboard: true,
      one_time_keyboard: true,
      keyboard: [
        [
          {
            text: BUTTONS.channel,
            request_chat: {
              request_id: REQUEST_CHANNEL,
              chat_is_channel: true,
              user_administrator_rights: rights,
              bot_administrator_rights: rights,
            },
          },
          {
            text: BUTTONS.group,
            request_chat: {
              request_id: REQUEST_GROUP,
              chat_is_channel: false,
              user_administrator_rights: rights,
              bot_administrator_rights: rights,
            },
          },
        ],
        [{ text: BUTTONS.cancel }],
      ],
    };
  }

  async function mainPanel(userId) {
    const chats = await userChats(userId);
    const ids = { $in: chats.map((chat) => chat._id) };
    const pending = await JoinRequests.countDocuments({ status: "pending", chatId: ids });
    const today = await JoinRequests.countDocuments({
      chatId: ids,
      status: "approved",
      processedAt: { $gte: startOfDay() },
    });
    const approved = chats.reduce((sum, chat) => sum + (chat.approved || 0), 0);
    const declined = chats.reduce((sum, chat) => sum + (chat.declined || 0), 0);
    const text =
      "📥 <b>Zayavka bot — boshqaruv paneli</b>\n\n" +
      `📢 Sizning kanal/guruhlaringiz: <b>${chats.length}</b>\n` +
      `⏳ Kutilayotgan so'rovlar: <b>${pending}</b>\n` +
      `✅ Bugun qabul qilingan: <b>${today}</b>\n` +
      `📊 Jami: qabul <b>${approved}</b> · rad <b>${declined}</b>` +
      (chats.length ? "" : "\n\nBoshlash uchun «➕ Kanal/guruh ulash» tugmasini bosing.");
    const markup = {
      inline_keyboard: [
        [{ text: `📢 Kanal va guruhlar (${chats.length})`, callback_data: "jr:chats" }],
        [{ text: "➕ Kanal/guruh ulash", callback_data: "jr:add", style: "success" }],
        [{ text: `⏳ Kutilayotganlar (${pending})`, callback_data: "jr:p:all:0", style: "primary" }],
        [{ text: "📤 Statistika eksporti", callback_data: "jr:e:all" }],
        [
          { text: "❓ Yo'riqnoma", callback_data: "jr:help" },
          { text: "🔄 Yangilash", callback_data: "jr:home" },
        ],
      ],
    };
    return { text, markup };
  }

  async function chatsPanel(userId) {
    const chats = await userChats(userId);
    const rows = chats.map((chat) => [{
      text: `${MODE_ICONS[chat.mode] || "✋"} ${chat.active === false ? "⚠️ " : ""}${chat.title}`.slice(0, 60),
      callback_data: `jr:c:${chat._id}`,
    }]);
    rows.push([{ text: "➕ Ulash", callback_data: "jr:add" }, { text: "⬅️ Orqaga", callback_data: "jr:home" }]);
    return {
      text: chats.length
        ? "📢 <b>Ulangan kanal va guruhlar</b>\n\n⚡ avto · ✋ qo'lda · ⛔ o'chiq · ⚠️ bot admin emas"
        : "Hali hech qanday kanal yoki guruh ulanmagan.",
      markup: { inline_keyboard: rows },
    };
  }

  async function chatPanel(chatId) {
    const chat = await JoinChats.findOne({ _id: chatId });
    if (!chat) {
      return {
        text: "Bu chat topilmadi yoki uzilgan.",
        markup: { inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: "jr:chats" }]] },
      };
    }
    const pending = await JoinRequests.countDocuments({ chatId, status: "pending" });
    const welcome = chat.welcome === false ? "o'chirilgan" : chat.welcome?.text ? "maxsus" : "standart";
    const text =
      `📢 <b>${esc(chat.title)}</b>\n` +
      `${chatKind(chat)}${chat.username ? ` · @${esc(chat.username)}` : ""}\n\n` +
      `⚙️ Rejim: <b>${MODES[chat.mode] || MODES.manual}</b>\n` +
      `⏱ Avto qabul kechikishi: <b>${fmtDelay(chat.delay)}</b>\n` +
      `💬 Salom xabari: <b>${welcome}</b>\n` +
      `🔔 Yangi so'rov haqida xabar: <b>${chat.notify === false ? "o'chiq" : "yoqiq"}</b>\n\n` +
      `⏳ Kutilmoqda: <b>${pending}</b> · ✅ Qabul: <b>${chat.approved || 0}</b> · ❌ Rad: <b>${chat.declined || 0}</b>` +
      (chat.active === false
        ? "\n\n⚠️ Bot bu chatda administrator emas. So'rovlar kelmaydi — botni qayta admin qiling."
        : "");
    const mode = (key) => ({
      text: `${chat.mode === key ? "• " : ""}${MODES[key]}`,
      callback_data: `jr:m:${chatId}:${key}`,
    });
    const markup = {
      inline_keyboard: [
        [mode("auto"), mode("manual"), mode("off")],
        [{ text: `⏱ Kechikish: ${fmtDelay(chat.delay)}`, callback_data: `jr:dl:${chatId}` }],
        [
          { text: "💬 Salom xabari", callback_data: `jr:w:${chatId}` },
          { text: `🔔 Xabarnoma: ${chat.notify === false ? "o'chiq" : "yoqiq"}`, callback_data: `jr:n:${chatId}` },
        ],
        [{ text: `⏳ Kutilayotganlar (${pending})`, callback_data: `jr:p:${chatId}:0`, style: "primary" }],
        [
          { text: "✅ Hammasini qabul", callback_data: `jr:ba:${chatId}`, style: "success" },
          { text: "❌ Hammasini rad", callback_data: `jr:bd:${chatId}`, style: "danger" },
        ],
        [
          { text: "🔗 Zayavka havolasi", callback_data: `jr:l:${chatId}` },
          { text: "📤 Eksport", callback_data: `jr:e:${chatId}` },
        ],
        [
          { text: "🗑 Uzish", callback_data: `jr:x:${chatId}` },
          { text: "⬅️ Orqaga", callback_data: "jr:chats" },
        ],
      ],
    };
    return { text, markup };
  }

  async function pendingPanel(scope, page, userId) {
    const filter = {
      status: "pending",
      chatId: scope === "all" ? { $in: await userChatIds(userId) } : Number(scope),
    };
    const total = await JoinRequests.countDocuments(filter);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    page = Math.min(Math.max(0, page), pages - 1);
    const list = await JoinRequests.find(filter)
      .sort({ createdAt: -1 })
      .skip(page * PAGE_SIZE)
      .limit(PAGE_SIZE)
      .toArray();
    const titles = new Map();
    for (const request of list) {
      if (!titles.has(request.chatId)) {
        titles.set(request.chatId, (await JoinChats.findOne({ _id: request.chatId }))?.title || "?");
      }
    }
    const back = scope === "all" ? "jr:home" : `jr:c:${scope}`;
    if (!total) {
      return {
        text: "✅ Kutilayotgan so'rovlar yo'q.",
        markup: { inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: back }]] },
      };
    }
    const lines = list.map((request, index) =>
      `${page * PAGE_SIZE + index + 1}. ${userLabel(request)}` +
      (scope === "all" ? ` → ${esc(titles.get(request.chatId))}` : "") +
      ` · <i>${ago(request.createdAt)}</i>`,
    );
    const rows = list.map((request, index) => {
      const n = page * PAGE_SIZE + index + 1;
      const tail = `${request.chatId}:${request.userId}:${scope === "all" ? "a" : "c"}:${page}`;
      return [
        { text: `✅ ${n}. ${fullName(request)}`.slice(0, 40), callback_data: `jr:y:${tail}` },
        { text: "❌", callback_data: `jr:r:${tail}` },
      ];
    });
    const nav = [];
    if (page > 0) nav.push({ text: "◀️", callback_data: `jr:p:${scope}:${page - 1}` });
    nav.push({ text: `${page + 1}/${pages}`, callback_data: `jr:p:${scope}:${page}` });
    if (page < pages - 1) nav.push({ text: "▶️", callback_data: `jr:p:${scope}:${page + 1}` });
    rows.push(nav);
    rows.push([
      { text: "✅ Hammasini qabul", callback_data: `jr:ba:${scope}`, style: "success" },
      { text: "❌ Hammasini rad", callback_data: `jr:bd:${scope}`, style: "danger" },
    ]);
    rows.push([{ text: "⬅️ Orqaga", callback_data: back }]);
    return {
      text: `⏳ <b>Kutilayotgan so'rovlar: ${total}</b>\n\n${lines.join("\n")}`,
      markup: { inline_keyboard: rows },
    };
  }

  const helpText =
    "❓ <b>Yo'riqnoma</b>\n\n" +
    "1) Botni kanal yoki guruhingizga <b>administrator</b> qiling va unga " +
    "<b>«Foydalanuvchilarni taklif qilish»</b> huquqini bering. Eng osoni — «➕ Kanal/guruh ulash» tugmasi.\n\n" +
    "2) <b>Maxfiy kanal/guruh:</b> taklif havolasida «So'rov orqali qo'shilish» yoqilgan bo'lishi kerak " +
    "yoki botdagi «🔗 Zayavka havolasi» tugmasi orqali tayyor havola oling.\n\n" +
    "3) <b>Ommaviy kanal:</b> zayavka faqat «So'rov orqali» havola bilan keladi — " +
    "«🔗 Zayavka havolasi» yaratib, shuni tarqating.\n" +
    "<b>Ommaviy guruh:</b> guruh sozlamalarida «Qo'shilish uchun ariza» ni yoqing.\n\n" +
    "4) Rejimni tanlang:\n" +
    "⚡ <b>Avto qabul</b> — so'rovlar darhol yoki belgilangan kechikish bilan qabul qilinadi.\n" +
    "✋ <b>Qo'lda</b> — har bir so'rov haqida xabar keladi, qabul/rad tugmasi bilan.\n" +
    "⛔ <b>O'chiq</b> — bot so'rovlarga tegmaydi.\n\n" +
    "💬 Qabul qilingan foydalanuvchiga salom xabari yuboriladi. Matnda {name} va {chat} ishlatish mumkin.\n\n" +
    "👥 Kanal/guruhni uning istalgan admini ulashi mumkin — har biri o'z panelida boshqaradi. " +
    "Siz faqat o'zingiz ulagan chatlarni ko'rasiz.\n\n" +
    "ℹ️ Telegram bot ishga tushishidan oldin kelgan so'rovlarni ko'rsatmaydi — " +
    "faqat bot admin bo'lgandan keyingi yangi so'rovlar boshqariladi.";

  /* ---------- Buyruqlar ---------- */
  bot.command("start", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    states.delete(ctx.from.id);
    const panel = await mainPanel(ctx.from.id);
    await ctx.reply(panel.text, html(panel.markup));
  });

  bot.command("panel", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    const panel = await mainPanel(ctx.from.id);
    await ctx.reply(panel.text, html(panel.markup));
  });

  /* ---------- Xabarlar (kiritish holatlari) ---------- */
  bot.onUpdate("message", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    const message = ctx.message;
    const state = states.get(ctx.from.id);

    if ([REQUEST_CHANNEL, REQUEST_GROUP].includes(message.chat_shared?.request_id)) {
      ctx.handled = true;
      await attachChat(ctx, message.chat_shared.chat_id);
      return;
    }
    if (message.text === BUTTONS.cancel) {
      ctx.handled = true;
      states.delete(ctx.from.id);
      await ctx.reply("Bekor qilindi.", { reply_markup: { remove_keyboard: true } });
      return;
    }
    if (!state) return;
    ctx.handled = true;

    if (state.type === "add") {
      const forwarded = message.forward_origin?.type === "channel" ? message.forward_origin.chat.id : null;
      const text = (message.text || "").trim();
      const ref = forwarded || (/^@\w{4,}$/.test(text) || /^-\d+$/.test(text) ? text : null);
      if (!ref) {
        await ctx.reply("Tugma orqali chat tanlang, kanal postini forward qiling yoki @username / ID yuboring.");
        return;
      }
      await attachChat(ctx, ref);
      return;
    }

    if (state.type === "welcome") {
      const text = message.text;
      if (!text) {
        await ctx.reply("Matnli xabar yuboring yoki /cancel bosing.");
        return;
      }
      if (text.length > 1000) {
        await ctx.reply("Matn 1000 belgidan oshmasin.");
        return;
      }
      states.delete(ctx.from.id);
      if (!(await canManage(ctx.from.id, state.chatId))) {
        await ctx.reply("Bu chatni boshqarish huquqingiz yo'q.");
        return;
      }
      await JoinChats.updateOne(
        { _id: state.chatId },
        { $set: { welcome: { text, entities: message.entities || [] } } },
      );
      await ctx.reply("✅ Salom xabari saqlandi.");
      const panel = await chatPanel(state.chatId);
      await ctx.reply(panel.text, html(panel.markup));
    }
  });

  /* ---------- Tugmalar ---------- */
  bot.onCallbackData(/^jr:/, async (ctx) => {
    if (!ctx.from) return ctx.answer();
    const parts = ctx.text.split(":");
    const action = parts[1];
    const chatId = Number(parts[2]);
    const show = async (panel) => safeEdit(ctx, panel.text, panel.markup);
    // Har bir foydalanuvchi faqat o'zi boshqaradigan chatga tegishli tugmalarni ishlata oladi.
    if (CHAT_ACTIONS.has(action) && parts[2] !== "all" && !(await canManage(ctx.from.id, chatId))) {
      await ctx.answer({ text: "Bu kanal/guruhni boshqarish huquqingiz yo'q.", show_alert: true });
      return;
    }

    switch (action) {
      case "home":
        await ctx.answer();
        await show(await mainPanel(ctx.from.id));
        return;
      case "chats":
        await ctx.answer();
        await show(await chatsPanel(ctx.from.id));
        return;
      case "help":
        await ctx.answer();
        await safeEdit(ctx, helpText, { inline_keyboard: [[{ text: "⬅️ Orqaga", callback_data: "jr:home" }]] });
        return;
      case "add":
        await ctx.answer();
        states.set(ctx.from.id, { type: "add" });
        await ctx.reply(
          "Pastdagi tugma orqali kanal yoki guruhni tanlang. Telegram botni kerakli huquq bilan admin qilishni so'raydi.\n\n" +
            "Yoki kanal postini forward qiling / @username yoki ID yuboring.",
          { reply_markup: addKeyboard() },
        );
        return;
      case "c":
        await ctx.answer();
        await show(await chatPanel(chatId));
        return;
      case "m": {
        const mode = parts[3];
        if (!MODES[mode]) return ctx.answer();
        await JoinChats.updateOne({ _id: chatId }, { $set: { mode } });
        await ctx.answer({ text: MODES[mode] });
        await show(await chatPanel(chatId));
        return;
      }
      case "dl": {
        const chat = await JoinChats.findOne({ _id: chatId });
        const next = DELAYS[(DELAYS.indexOf(chat?.delay || 0) + 1) % DELAYS.length];
        await JoinChats.updateOne({ _id: chatId }, { $set: { delay: next } });
        await ctx.answer({ text: `Kechikish: ${fmtDelay(next)}` });
        await show(await chatPanel(chatId));
        return;
      }
      case "n": {
        const chat = await JoinChats.findOne({ _id: chatId });
        await JoinChats.updateOne({ _id: chatId }, { $set: { notify: chat?.notify === false } });
        await ctx.answer();
        await show(await chatPanel(chatId));
        return;
      }
      case "w": {
        await ctx.answer();
        const chat = await JoinChats.findOne({ _id: chatId });
        states.set(ctx.from.id, { type: "welcome", chatId });
        const current = chat?.welcome === false
          ? "o'chirilgan"
          : `\n<blockquote>${esc(chat?.welcome?.text || DEFAULT_WELCOME)}</blockquote>`;
        await ctx.reply(
          `💬 <b>Salom xabari</b> — qabul qilingan foydalanuvchiga yuboriladi.\n\nHozirgi: ${current}\n\n` +
            "Yangi matnni yuboring. <code>{name}</code> — ism, <code>{chat}</code> — kanal nomi.\nBekor qilish: /cancel",
          html({
            inline_keyboard: [
              [
                { text: "♻️ Standart matn", callback_data: `jr:wd:${chatId}` },
                { text: "🔕 Yubormaslik", callback_data: `jr:wo:${chatId}` },
              ],
              [{ text: "⬅️ Orqaga", callback_data: `jr:c:${chatId}` }],
            ],
          }),
        );
        return;
      }
      case "wd":
      case "wo":
        states.delete(ctx.from.id);
        await JoinChats.updateOne({ _id: chatId }, { $set: { welcome: action === "wd" ? null : false } });
        await ctx.answer({ text: action === "wd" ? "Standart matn o'rnatildi" : "Salom xabari o'chirildi" });
        await show(await chatPanel(chatId));
        return;
      case "p":
        await ctx.answer();
        await show(await pendingPanel(parts[2], Number(parts[3]) || 0, ctx.from.id));
        return;
      case "y":
      case "r": {
        const userId = Number(parts[3]);
        const result = await decide(chatId, userId, action === "y", ctx.from.id);
        await ctx.answer({
          text: result.ok
            ? action === "y" ? "✅ Qabul qilindi" : "❌ Rad etildi"
            : result.error ? `Xato: ${result.error}`.slice(0, 190) : "So'rov allaqachon ko'rib chiqilgan yoki eskirgan.",
          show_alert: Boolean(result.error),
        });
        const scope = parts[4] === "a" ? "all" : String(chatId);
        await show(await pendingPanel(scope, Number(parts[5]) || 0, ctx.from.id));
        return;
      }
      case "ny":
      case "nr": {
        const userId = Number(parts[3]);
        const result = await decide(chatId, userId, action === "ny", ctx.from.id);
        const request = await JoinRequests.findOne({ _id: `${chatId}:${userId}` });
        const chat = await JoinChats.findOne({ _id: chatId });
        const statusText = {
          approved: "✅ Qabul qilindi",
          declined: "❌ Rad etildi",
          expired: "⌛ So'rov eskirgan yoki bekor qilingan",
          failed: "⚠️ Xatolik",
          pending: "⚠️ Bajarilmadi, keyinroq qayta urinib ko'ring",
        }[request?.status] || "ℹ️ Allaqachon ko'rib chiqilgan";
        await ctx.answer({ text: result.ok ? statusText : statusText.slice(0, 190) });
        await safeEdit(
          ctx,
          `📥 ${request ? userLabel(request) : "Foydalanuvchi"} → <b>${esc(chat?.title || "")}</b>\n\n${statusText}`,
          { inline_keyboard: [[{ text: "📋 Panel", callback_data: `jr:c:${chatId}` }]] },
        );
        return;
      }
      case "e":
        await ctx.answer();
        await show(exportMenu(parts[2] === "all" ? "all" : String(chatId)));
        return;
      case "ex": {
        const days = Number(parts[3]);
        if (!(days in EXPORT_PERIODS)) return ctx.answer();
        await ctx.answer({ text: "Fayl tayyorlanmoqda..." });
        try {
          await sendExport(ctx, parts[2] === "all" ? "all" : String(chatId), days);
        } catch (error) {
          console.error(`@${doc.username} statistikasini eksport qilib bo'lmadi:`, error.message);
          await ctx.reply("❌ Eksport qilib bo'lmadi. Birozdan so'ng qayta urinib ko'ring.");
        }
        return;
      }
      case "ba":
        await ctx.answer();
        await bulkDecide(ctx, parts[2] === "all" ? "all" : chatId, true);
        return;
      case "bd":
        await ctx.answer();
        await safeEdit(ctx, "❗ Barcha kutilayotgan so'rovlar rad etilsinmi?", {
          inline_keyboard: [[
            { text: "❌ Ha, rad etish", callback_data: `jr:bdo:${parts[2]}`, style: "danger" },
            { text: "⬅️ Yo'q", callback_data: parts[2] === "all" ? "jr:home" : `jr:c:${chatId}` },
          ]],
        });
        return;
      case "bdo":
        await ctx.answer();
        await bulkDecide(ctx, parts[2] === "all" ? "all" : chatId, false);
        return;
      case "l": {
        try {
          const link = await bot.api("createChatInviteLink", {
            chat_id: chatId,
            name: "Zayavka bot",
            creates_join_request: true,
          });
          await ctx.answer();
          await ctx.reply(
            `🔗 <b>Zayavka havolasi</b>\n\n${esc(link.invite_link)}\n\n` +
              "Shu havola orqali kirgan har bir foydalanuvchi so'rov yuboradi va bot uni tanlangan rejim bo'yicha qabul qiladi.",
            html(),
          );
        } catch (error) {
          await ctx.answer({
            text: `Havola yaratilmadi: ${error.message}`.slice(0, 190),
            show_alert: true,
          });
        }
        return;
      }
      case "x":
        await ctx.answer();
        await safeEdit(ctx, "❗ Bu chat panelingizdan uzilsinmi? Boshqa boshqaruvchi qolmasa, kutilayotgan so'rovlar ham o'chiriladi.", {
          inline_keyboard: [[
            { text: "🗑 Ha, uzish", callback_data: `jr:xo:${chatId}`, style: "danger" },
            { text: "⬅️ Yo'q", callback_data: `jr:c:${chatId}` },
          ]],
        });
        return;
      case "xo": {
        await JoinChats.updateOne({ _id: chatId }, { $pull: { managers: Number(ctx.from.id) } });
        const rest = await JoinChats.findOne({ _id: chatId });
        if (!rest?.managers?.length) {
          await JoinChats.deleteOne({ _id: chatId });
          await JoinRequests.deleteMany({ chatId });
        }
        await ctx.answer({ text: "Chat uzildi" });
        await show(await chatsPanel(ctx.from.id));
        return;
      }
      default:
        await ctx.answer();
    }
  });

  /* ---------- Telegram hodisalari ---------- */
  bot.onUpdate("chat_join_request", async (ctx) => {
    const request = ctx.chatJoinRequest;
    const chat = request.chat;
    const user = request.from;
    let config = await JoinChats.findOne({ _id: chat.id });
    if (!config || config.active === false) config = await upsertChat(chat);
    if (config.mode === "off") return;

    const auto = config.mode === "auto";
    await JoinRequests.updateOne(
      { _id: `${chat.id}:${user.id}` },
      {
        $set: {
          chatId: chat.id,
          userId: user.id,
          userChatId: request.user_chat_id || user.id,
          firstName: user.first_name || "",
          lastName: user.last_name || "",
          username: user.username || null,
          bio: request.bio || null,
          inviteLink: request.invite_link?.name || null,
          status: "pending",
          attempts: 0,
          lastError: null,
          createdAt: new Date((request.date || Date.now() / 1000) * 1000),
          dueAt: auto ? new Date(Date.now() + (config.delay || 0) * 1000) : null,
          processedAt: null,
        },
      },
      { upsert: true },
    );

    if (auto) {
      if (!config.delay) await decide(chat.id, user.id, true, "auto");
      return;
    }
    if (config.notify === false) return;

    if (!config.managers?.length) return;
    const now = Date.now();
    let notifyWindow = notifyWindows.get(chat.id);
    if (!notifyWindow || now - notifyWindow.start > 60_000) {
      notifyWindow = { start: now, count: 0, skipped: notifyWindow?.skipped || 0 };
      notifyWindows.set(chat.id, notifyWindow);
      if (notifyWindows.size > 1000) {
        for (const [key, value] of notifyWindows) {
          if (now - value.start > 60_000) notifyWindows.delete(key);
        }
      }
    }
    if (notifyWindow.count >= NOTIFY_LIMIT_PER_MINUTE) {
      notifyWindow.skipped++;
      return;
    }
    notifyWindow.count++;
    const skipped = notifyWindow.skipped;
    notifyWindow.skipped = 0;
    const tail = `${chat.id}:${user.id}`;
    await notifyManagers(
      config,
      `📥 <b>Yangi zayavka</b>\n\n👤 ${userLabel({ ...user, userId: user.id })}\n🆔 <code>${user.id}</code>\n` +
        `📢 ${esc(config.title)}` +
        (request.bio ? `\n📝 ${esc(request.bio).slice(0, 200)}` : "") +
        (skipped ? `\n\n➕ Yana ${skipped} ta so'rov keldi — «Kutilayotganlar» bo'limida.` : ""),
      {
        inline_keyboard: [
          [
            { text: "✅ Qabul qilish", callback_data: `jr:ny:${tail}`, style: "success" },
            { text: "❌ Rad etish", callback_data: `jr:nr:${tail}`, style: "danger" },
          ],
          [{ text: "⏳ Barcha kutilayotganlar", callback_data: `jr:p:${chat.id}:0` }],
        ],
      },
    );
  });

  bot.onUpdate("my_chat_member", async (ctx) => {
    const update = ctx.myChatMember;
    const chat = update.chat;
    if (chat.type === "private") return;
    const status = update.new_chat_member?.status;
    const known = await JoinChats.findOne({ _id: chat.id });

    if (status === "administrator") {
      // Botni admin qilgan foydalanuvchi o'zi ham chat admini — chat uning paneliga qo'shiladi.
      const promoter = update.from && !update.from.is_bot ? Number(update.from.id) : null;
      const promoterAllowed = promoter && (
        (known?.managers || []).map(Number).includes(promoter) ||
        (await userChats(promoter)).length < MAX_CHATS_PER_USER
      );
      const saved = await upsertChat(chat, promoterAllowed ? promoter : null);
      const canInvite = Boolean(update.new_chat_member.can_invite_users);
      await notifyManagers(
        saved,
        `✅ Bot <b>${esc(chat.title || chat.username)}</b> ga administrator qilindi.` +
          (canInvite
            ? "\nEndi qo'shilish so'rovlarini boshqarish mumkin."
            : "\n⚠️ Botga «Foydalanuvchilarni taklif qilish» huquqini bering, aks holda so'rovlarni qabul qila olmaydi."),
        { inline_keyboard: [[{ text: "⚙️ Sozlash", callback_data: `jr:c:${chat.id}` }]] },
      );
      return;
    }
    if (known && known.active !== false) {
      await JoinChats.updateOne({ _id: chat.id }, { $set: { active: false } });
      await notifyManagers(
        known,
        `⚠️ Bot <b>${esc(known.title)}</b> da administratorlikdan olindi yoki chiqarildi. ` +
          "Yangi so'rovlar endi qabul qilinmaydi.",
      );
    }
  });

  return {
    async start() {
      await migrateLegacyChats().catch((error) => {
        console.error(`@${doc.username} chatlarini ko'chirib bo'lmadi:`, error.message);
      });
      if (dueTimer) return;
      dueTimer = setInterval(() => {
        processDue();
      }, DUE_INTERVAL_MS);
      dueTimer.unref?.();
      processDue();
    },
    async stop() {
      if (dueTimer) clearInterval(dueTimer);
      dueTimer = null;
    },
    async cancelPending(ctx) {
      const id = ctx?.from?.id;
      if (!states.has(id)) return false;
      states.delete(id);
      return true;
    },
    processDue,
    decide,
  };
}

module.exports = registerJoinRequest;
module.exports.buildExport = buildExport;
