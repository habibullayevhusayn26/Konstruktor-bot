const fs = require("node:fs/promises");
const path = require("node:path");

const BOT_TYPES = Object.freeze({
  qr: {
    label: "QR generator / scanner",
    description: "Matn yoki havoladan QR kod yarating va yuborilgan rasmdagi QR kodni o'qing.",
    module: "qr-generator",
  },
  nickname: {
    label: "Nickname shrift generator",
    description: "Nikname uchun 17 xil yozuv uslubini yarating va natijani bir bosishda nusxalang.",
    module: "nickname-font",
  },
  footer: {
    label: "Kanal postiga matn qo'shish",
    description: "Tanlangan kanaldagi yangi postlarga sozlangan matn yoki havolani avtomatik qo'shing.",
    module: "channel-footer",
  },
  watermark: {
    label: "Watermark bot",
    description: "Logotip shakli va joyini tanlab, rasmlarga watermark qo'ying.",
    module: "watermark",
  },
  guard: {
    label: "Telegram Qorovul Bot",
    description: "Guruhlarni captcha, spam filtri, flood nazorati, warn tizimi va shaxsiy admin panel orqali boshqaring.",
    runtime: "webhook",
  },
  "user-scheduler": {
    label: "User Bot — rejalashtirilgan postlar",
    description: "Har bir foydalanuvchi o'z Telegram akkauntini ulab, o'z jadvali bilan guruh/kanallarga post yuboradi.",
    module: "user-scheduler",
  },
  "join-request": {
    label: "Zayavka bot — qo'shilish so'rovlari",
    description: "Maxfiy va ommaviy kanal/guruhlarga kelgan qo'shilish so'rovlarini avtomatik yoki qo'lda qabul qiling.",
    module: "join-request",
  },
  "ai-chat": {
    label: "AI Chat bot — Gemini sun'iy intellekt",
    description: "Foydalanuvchilar Google Gemini bilan suhbatlashadi. API tokenlar admin panel orqali cheksiz qo'shiladi.",
    module: "ai-chat",
  },
  "cron-job": {
    label: "Cron Job bot — jadval bo'yicha so'rov",
    description: "Havolalarga belgilangan vaqtda avtomatik so'rov yuboradi, loglarni saqlaydi va sayt ishlamay qolsa xabar beradi.",
    module: "cron-job",
  },
  "school-test": {
    label: "Test bot — 1–4-sinf, sertifikat bilan",
    description: "Boshlang'ich sinf o'quvchilari matematika, ingliz tili va ona tilidan test ishlaydi va sertifikat oladi.",
    module: "school-test",
  },
  "video-cover": {
    label: "Video muqova bot — preview rasm",
    description: "Videoga foydalanuvchi yuborgan rasmni muqova (preview) qilib qo'yadi. Video qayta yuklanmaydi, natija tez tayyor bo'ladi.",
    module: "video-cover",
  },
});

const generatedDirectory = path.join(__dirname, "generated");

function generatedFilePath(botId) {
  const numericId = Number(botId);
  if (!Number.isSafeInteger(numericId) || numericId < 1) {
    throw new Error("Bot ID noto'g'ri.");
  }
  return path.join(generatedDirectory, `${numericId}.js`);
}

async function writeGeneratedBotFile(doc) {
  const botType = BOT_TYPES[doc.type];
  if (!botType) throw new Error("Noma'lum tayyor bot turi.");
  if (!botType.module) {
    throw new Error("Bu bot turi alohida runtime orqali ishga tushiriladi.");
  }

  const botId = Number(doc._id);
  const filePath = generatedFilePath(botId);
  const source = [
    '"use strict";',
    "module.exports = {",
    `  botId: ${botId},`,
    `  register: require("../${botType.module}"),`,
    "};",
    "",
  ].join("\n");

  await fs.mkdir(generatedDirectory, { recursive: true });
  await fs.writeFile(filePath, source, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

async function removeGeneratedBotFile(botId) {
  const filePath = generatedFilePath(botId);
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

module.exports = {
  BOT_TYPES,
  generatedFilePath,
  removeGeneratedBotFile,
  writeGeneratedBotFile,
};
