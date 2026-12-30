"use strict";

/**
 * Ulangan bot tokenini almashtirish. Yozuvning _id si o'zgarmaydi: barcha
 * ma'lumotlar shunga bog'langan, shuning uchun token boshqa botniki bo'lsa ham
 * sozlama va natijalar saqlanadi. Bunda botning Telegram ID'si telegramId da turadi.
 */

const TOKEN_PATTERN = /^\d{6,}:[\w-]{30,}$/;
const SPARE_ID_STEP = 1e11;

const telegramIdOf = (doc) => Number(doc.telegramId || doc._id);

function createTokenManager({ Bots, encrypt, getMe, start, stop, motherToken }) {
  const busy = new Set();

  /** Tokenni tekshiradi; exceptId — shu yozuvning o'zi hisobga olinmaydi. */
  async function verify(token, exceptId = null) {
    if (!TOKEN_PATTERN.test(token)) throw new Error("Token formati noto'g'ri.");
    if (token.split(":")[0] === String(motherToken).split(":")[0]) {
      throw new Error("Bu konstruktorning o'z tokeni. O'z botingiz tokenini yuboring.");
    }
    let info;
    try {
      info = await getMe(token);
    } catch {
      throw new Error("Token ishlamadi. BotFather'dan to'g'ri token oling.");
    }
    const connected = await Bots.findOne({
      $or: [{ telegramId: info.id }, { _id: info.id, telegramId: { $exists: false } }],
    });
    if (connected && connected._id !== exceptId) throw new Error("Bu bot allaqachon ulangan.");
    return info;
  }

  /** Yangi yozuv uchun _id: bot ID'si boshqa botga o'tkazilgan yozuvda band bo'lsa, zaxira ID. */
  async function freeRecordId(telegramId) {
    let id = telegramId;
    while (await Bots.findOne({ _id: id })) id += SPARE_ID_STEP;
    return id;
  }

  async function change(ownerId, botId, token) {
    if (busy.has(botId)) throw new Error("Bu bot tokeni hozir almashtirilmoqda, biroz kuting.");
    busy.add(botId);
    try {
      if (!(await Bots.findOne({ _id: botId, ownerId }))) throw new Error("Bot topilmadi.");
      const info = await verify(token, botId);
      await stop(botId).catch((error) => console.error(`Bot ${botId} to'liq to'xtamadi:`, error.message));
      const old = await Bots.findOne({ _id: botId, ownerId });
      if (!old) throw new Error("Bot topilmadi.");
      const next = { token: encrypt(token), username: info.username, telegramId: info.id };
      try {
        await Bots.updateOne({ _id: botId, ownerId }, { $set: next });
        await start({ ...old, ...next });
      } catch (error) {
        // Yangi token bilan ishga tushmadi: bot avvalgi holatiga qaytadi.
        const { token: oldToken, username, telegramId } = old;
        await Bots.updateOne({ _id: botId, ownerId }, {
          $set: { token: oldToken, username, ...(telegramId ? { telegramId } : {}) },
          ...(telegramId ? {} : { $unset: { telegramId: "" } }),
        });
        await start(old).catch((startError) =>
          console.error(`@${username} avvalgi token bilan qayta ishga tushmadi:`, startError.message));
        throw new Error(`Bot yangi token bilan ishga tushmadi, avvalgisi qoldirildi: ${error.message}`);
      }
      return { bot: { ...old, ...next }, oldUsername: old.username, anotherBot: telegramIdOf(old) !== info.id };
    } finally {
      busy.delete(botId);
    }
  }

  return { change, freeRecordId, verify };
}

module.exports = { createTokenManager, telegramIdOf };
