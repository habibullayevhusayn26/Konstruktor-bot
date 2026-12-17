const DEFAULT_WELCOME =
  "🎮 Qahramonlar Jangi 5v5 — telefoningizda to'liq MOBA jangi!\n\n" +
  "3 ta yo'lak, minoralar, minionlar, o'rmon monstrlari va 5 ta qahramon. " +
  "Pastdagi tugmani bosib o'yinni oching.";

function buildGameUrl(publicApiBaseUrl, botId) {
  if (!publicApiBaseUrl) return null;
  let url;
  try {
    url = new URL(publicApiBaseUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/game/app/${Number(botId)}`;
  return url.toString();
}

function registerGameBot(bot, { doc, publicApiBaseUrl } = {}) {
  const gameUrl = buildGameUrl(publicApiBaseUrl, doc?._id ?? bot.config?._id);

  const playKeyboard = () => ({
    inline_keyboard: [[
      gameUrl
        ? { text: "🎮 O'yinni boshlash", web_app: { url: gameUrl } }
        : { text: "🎮 O'yin hozircha mavjud emas", callback_data: "game:unavailable" },
    ]],
  });

  bot.command("start", async (ctx) => {
    await ctx.reply(bot.config?.welcome || DEFAULT_WELCOME, {
      reply_markup: playKeyboard(),
    });
  });

  bot.command("play", async (ctx) => {
    await ctx.reply("Jangga tayyormisiz? ⚔️", { reply_markup: playKeyboard() });
  });

  bot.onCallbackData(/^game:unavailable$/, async (ctx) => {
    await ctx.answer({
      text: "Server ommaviy HTTPS manzilga ega emas. Admin PUBLIC_API_URL ni sozlashi kerak.",
      show_alert: true,
    });
  });

  bot.onText(/^(?!\/)[\s\S]+/, async (ctx) => {
    await ctx.reply("O'yinni ochish uchun tugmani bosing 👇", {
      reply_markup: playKeyboard(),
    });
  });

  return {
    async start() {
      if (!gameUrl) return;
      await bot.api("setChatMenuButton", {
        menu_button: { type: "web_app", text: "O'ynash", web_app: { url: gameUrl } },
      }).catch((error) => {
        console.error(`@${doc?.username} o'yin menyu tugmasini sozlab bo'lmadi:`, error.message);
      });
    },
  };
}

module.exports = registerGameBot;
module.exports.buildGameUrl = buildGameUrl;
