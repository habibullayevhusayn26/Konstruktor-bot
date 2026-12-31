"use strict";

const sharp = require("sharp");

const MAX_VIDEOS = 10;
const MAX_USERS = 5000;
const DOWNLOAD_LIMIT = 20 * 1024 * 1024; // Bot API getFile cheklovi
const MAX_INPUT_PIXELS = 50_000_000;

const HELP =
  "🎬 Video va rasm yuboring — rasmni videoga muqova qilib qo'yaman.\n\n" +
  "• Tartibi farqsiz: avval video yoki avval rasm.\n" +
  "• Bir nechta videoga bitta rasm ham bo'ladi.\n" +
  "• Muqovani almashtirish uchun videoga rasm bilan javob bering.";

/** Xabardagi video. reupload — file_id'ni sendVideo'ga berib bo'lmaydi, fayl qayta yuklanadi. */
function readVideo(message) {
  if (!message || message.animation) return null;
  const { video, video_note: note, document } = message;
  const isVideoFile = /^video\//i.test(document?.mime_type || "") ||
    /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(document?.file_name || "");
  const file = video || note || (isVideoFile ? document : null);
  if (!file) return null;
  return {
    fileId: file.file_id,
    size: file.file_size || 0,
    name: file.file_name || "video.mp4",
    mime: file.mime_type || "video/mp4",
    reupload: !video,
    options: {
      supports_streaming: true,
      ...(message.caption ? { caption: message.caption } : {}),
      ...(message.caption_entities ? { caption_entities: message.caption_entities } : {}),
      ...(message.show_caption_above_media ? { show_caption_above_media: true } : {}),
      ...(message.has_media_spoiler ? { has_spoiler: true } : {}),
    },
  };
}

function isImageFile(document) {
  return Boolean(document) && (/^image\//i.test(document.mime_type || "") ||
    /\.(png|jpe?g|webp)$/i.test(document.file_name || ""));
}

function registerVideoCover(bot) {
  // Foydalanuvchi -> { videos: kutayotgan videolar, cover: rasm, coverGroups, promptedGroup }
  const states = new Map();
  let uploads = Promise.resolve();

  function getState(userId) {
    const state = states.get(userId) || { videos: [], cover: null, coverGroups: new Set() };
    states.delete(userId);
    states.set(userId, state);
    if (states.size > MAX_USERS) states.delete(states.keys().next().value);
    return state;
  }

  async function download(fileId) {
    const file = await bot.api("getFile", { file_id: fileId });
    return bot.downloadFile(file.file_path);
  }

  /** Qayta yuklashlar navbat bilan bajariladi: xotirada bir vaqtda bitta video turadi. */
  function reupload(chatId, video, options) {
    const task = uploads.then(async () => bot._sendFileUpload(
      "sendVideo", "video", video.mime, chatId, await download(video.fileId), video.name, options,
    ));
    uploads = task.catch(() => {});
    return task;
  }

  async function sendWithCover(ctx, video, cover) {
    const options = { ...video.options, cover, keepCustomEmoji: true };
    try {
      if (video.reupload) await reupload(ctx.chat.id, video, options);
      else await bot.api("sendVideo", { chat_id: ctx.chat.id, video: video.fileId, ...options });
    } catch (error) {
      console.error("Videoga muqova qo'yib bo'lmadi:", error.message);
      await ctx.reply("❌ Bu videoga muqova qo'yib bo'lmadi. Video va rasmni qayta yuboring.");
    }
  }

  /** Muqova uchun photo file_id. Fayl qilib yuborilgan rasm avval photo'ga aylantiriladi. */
  async function readCover(ctx) {
    const { photo, document } = ctx.message;
    if (photo?.length) return photo[photo.length - 1].file_id;
    if (document.file_size > DOWNLOAD_LIMIT) {
      await ctx.reply("❌ Rasm hajmi 20 MB dan oshmasin.");
      return null;
    }
    try {
      const image = await sharp(await download(document.file_id), { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .resize(1920, 1920, { fit: "inside", withoutEnlargement: true })
        .flatten({ background: "#ffffff" })
        .jpeg({ quality: 92 })
        .toBuffer();
      const sent = await bot.sendPhoto(ctx.chat.id, image, "cover.jpg", { caption: "🖼 Muqova rasmi" });
      return sent.photo[sent.photo.length - 1].file_id;
    } catch (error) {
      console.error("Muqova rasmini o'qib bo'lmadi:", error.message);
      await ctx.reply("❌ Rasmni o'qib bo'lmadi. Uni oddiy rasm qilib yuboring.");
      return null;
    }
  }

  async function handleVideo(ctx, video) {
    if (video.reupload && video.size > DOWNLOAD_LIMIT) {
      await ctx.reply("❌ Fayl qilib yuborilgan video 20 MB dan oshmasin. Uni fayl emas, oddiy video qilib yuboring — shunda hajmi cheklanmaydi.");
      return;
    }
    const state = getState(ctx.from.id);
    const group = ctx.message.media_group_id;
    // Ishlatilgan rasm faqat o'sha albomning qolgan videolariga qo'yiladi.
    if (state.cover && (!state.coverUsed || (group && state.coverGroups.has(group)))) {
      state.coverUsed = true;
      if (group) state.coverGroups.add(group);
      await sendWithCover(ctx, video, state.cover);
      return;
    }
    if (state.videos.length >= MAX_VIDEOS) {
      await ctx.reply(`${MAX_VIDEOS} ta video kutmoqda. Endi muqova rasmini yuboring yoki /cancel bosing.`);
      return;
    }
    state.videos.push(video);
    if (group) {
      state.videoGroups = (state.videoGroups || new Set()).add(group);
      if (state.promptedGroup === group) return;
      state.promptedGroup = group;
    }
    await ctx.reply("🖼 Endi muqova uchun rasm yuboring.");
  }

  async function handleImage(ctx) {
    const cover = await readCover(ctx);
    if (!cover) return;
    const replied = readVideo(ctx.message.reply_to_message);
    if (replied && !(replied.reupload && replied.size > DOWNLOAD_LIMIT)) {
      const state = getState(ctx.from.id);
      state.videos = state.videos.filter((video) => video.fileId !== replied.fileId);
      await sendWithCover(ctx, replied, cover);
      return;
    }
    const state = getState(ctx.from.id);
    const group = ctx.message.media_group_id;
    const videos = state.videos;
    state.videos = [];
    state.cover = cover;
    state.coverUsed = videos.length > 0;
    state.coverGroups = new Set([...(state.videoGroups || []), ...(group ? [group] : [])]);
    state.videoGroups = null;
    if (!videos.length) {
      if (group && state.promptedGroup === group) return;
      state.promptedGroup = group;
      await ctx.reply("🎬 Rasm qabul qilindi. Endi videoni yuboring.");
      return;
    }
    for (const video of videos) await sendWithCover(ctx, video, cover);
  }

  bot.command("start", async (ctx) => {
    await ctx.reply(bot.config?.welcome ? `${bot.config.welcome}\n\n${HELP}` : HELP);
  });

  bot.onUpdate("message", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    ctx.loadingText = "Muqova qo'yilmoqda";
    const video = readVideo(ctx.message);
    if (video) await handleVideo(ctx, video);
    else if (ctx.message.photo?.length || isImageFile(ctx.message.document)) await handleImage(ctx);
    else if (ctx.message.animation) await ctx.reply("GIF'ga muqova qo'yib bo'lmaydi. Oddiy video yuboring.");
    else await ctx.reply(HELP);
  });

  return {
    cancelPending(ctx) {
      const state = states.get(ctx.from?.id);
      states.delete(ctx.from?.id);
      return Boolean(state && (state.videos.length || (state.cover && !state.coverUsed)));
    },
  };
}

module.exports = registerVideoCover;
