"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { drawStamp } = require("./stamp");

const WIDTH = 2480;
const HEIGHT = 1754;
const BACKGROUND_FILE = path.join(__dirname, "..", "..", "images", "sertifikat-fon.png");
// Shriftlar loyiha ichida: serverda o'rnatilgan shriftlarga bog'liq emas.
const FONTS = {
  serif: ["PT Serif Bold", "PTSerif-Bold.ttf"],
  sans: ["PT Sans", "PTSans-Regular.ttf"],
  bold: ["PT Sans Bold", "PTSans-Bold.ttf"],
};
const NAVY = "#1E3A8A";
const GOLD = "#A87908";
const GREY = "#475569";
const MONTHS = [
  "yanvar", "fevral", "mart", "aprel", "may", "iyun",
  "iyul", "avgust", "sentabr", "oktabr", "noyabr", "dekabr",
];

const escapeMarkup = (text) =>
  String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const typography = (text) => String(text).replace(/(?<=[oOgG])'/g, "‘").replace(/'/g, "’");

function formatDate(value) {
  const [year, month, day] = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" })
    .format(new Date(value)).split("-").map(Number);
  return `${year}-yil ${day}-${MONTHS[month - 1]}`;
}

/** images/sertifikat-fon.png bo'lmasa ishlatiladigan oddiy fon. */
const fallbackBackground = () => Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
  <rect width="100%" height="100%" fill="#FFFBF0"/>
  <rect x="60" y="60" width="2360" height="1634" rx="36" fill="none" stroke="#1E3A8A" stroke-width="26"/>
  <rect x="104" y="104" width="2272" height="1546" rx="20" fill="none" stroke="#D9A521" stroke-width="8"/>
  <path d="M1240 265 L1110 235 V300 L1240 330 L1370 300 V235 Z" fill="#1E3A8A"/>
  <path d="M1240 120 l19 40 44 6 -32 31 8 44 -39 -21 -39 21 8 -44 -32 -31 44 -6 z" fill="#D9A521"/>
  <path d="M1200 1480 L1170 1600 L1210 1580 L1235 1605 L1240 1490 L1245 1605 L1270 1580 L1310 1600 L1280 1480 Z" fill="#1E3A8A"/>
  <circle cx="1240" cy="1425" r="88" fill="#D9A521"/><circle cx="1240" cy="1425" r="66" fill="#FDE68A"/>
  <path d="M1240 1378 l14 30 33 4 -24 23 6 33 -29 -16 -29 16 6 -33 -24 -23 33 -4 z" fill="#D9A521"/>
</svg>`);

let backgroundPromise;
function loadBackground() {
  backgroundPromise ||= fs.readFile(BACKGROUND_FILE)
    .catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return fallbackBackground();
    })
    .then((input) => sharp(input).resize(WIDTH, HEIGHT, { fit: "cover" }).flatten({ background: "#FFFBF0" }).png().toBuffer())
    .catch((error) => {
      backgroundPromise = null;
      throw error;
    });
  return backgroundPromise;
}

async function textImage(text, font, size, color = NAVY) {
  const [family, file] = FONTS[font];
  return sharp({
    text: {
      text: `<span foreground="${color}">${escapeMarkup(typography(text))}</span>`,
      font: `${family} ${Math.round(size)}`,
      fontfile: path.join(__dirname, "fonts", file),
      rgba: true,
      dpi: 72,
    },
  }).png().toBuffer();
}

const STAMP = { x: 780, y: 1455, diameter: 340 };
const stamps = new Map(); // bot nomi o'zgarmaguncha pechat bir marta chiziladi
async function stampLayer(name, username, schoolYear) {
  const key = `${name}\n${username}\n${schoolYear}`;
  if (!stamps.has(key)) {
    if (stamps.size >= 100) stamps.delete(stamps.keys().next().value);
    stamps.set(key, await drawStamp({
      name, username, center: ["TASDIQLANDI", schoolYear], diameter: STAMP.diameter, textImage,
    }));
  }
  return {
    input: stamps.get(key),
    left: STAMP.x - STAMP.diameter / 2,
    top: STAMP.y - STAMP.diameter / 2,
    blend: "multiply",
  };
}

/** Matnni markazi (x, y) nuqtada bo'lgan qatlamga aylantiradi; keng bo'lsa kichraytiradi. */
async function textLayer(text, { font, size, color, x, y, maxWidth }) {
  let { data, info } = await sharp(await textImage(text, font, size, color)).toBuffer({ resolveWithObject: true });
  if (info.width > maxWidth) {
    ({ data, info } = await sharp(data).resize({ width: maxWidth }).png().toBuffer({ resolveWithObject: true }));
  }
  return { input: data, left: Math.round(x - info.width / 2), top: Math.round(y - info.height / 2) };
}

async function render({ name, grade, subject, schoolYear, correct, total, percent, number, date, organization, botName, botUsername }) {
  const center = { x: WIDTH / 2, maxWidth: 1840 };
  const line = (x) => ({
    input: { create: { width: 520, height: 4, channels: 4, background: NAVY } }, left: x - 260, top: 1460,
  });
  const layers = await Promise.all([
    ...(organization ? [textLayer(organization, { ...center, font: "bold", size: 50, color: GREY, y: 380 })] : []),
    textLayer("SERTIFIKAT", { ...center, font: "serif", size: 170, color: NAVY, y: 510 }),
    textLayer("Ushbu sertifikat bilan", { ...center, font: "sans", size: 50, color: GREY, y: 660 }),
    textLayer(name, { ...center, font: "serif", size: 120, color: GOLD, y: 785 }),
    textLayer(`${schoolYear}-o'quv yili ${grade}-sinf ${subject} fanidan test sinovini`, { ...center, font: "sans", size: 56, color: NAVY, y: 930 }),
    textLayer("muvaffaqiyatli bajargani uchun taqdirlanadi", { ...center, font: "sans", size: 56, color: NAVY, y: 1010 }),
    textLayer(`Natija: ${total} tadan ${correct} ta to'g'ri (${percent}%)`, { ...center, font: "bold", size: 64, color: NAVY, y: 1130 }),
    textLayer(`№ ${number}  •  @${botUsername}`, { ...center, font: "sans", size: 38, color: GREY, y: 1245 }),
    stampLayer(botName, botUsername, schoolYear),
    textLayer(formatDate(date), { font: "bold", size: 46, color: NAVY, x: 1700, y: 1415, maxWidth: 560 }),
    textLayer("Berilgan sana", { font: "sans", size: 38, color: GREY, x: 1700, y: 1505, maxWidth: 560 }),
  ]);
  return sharp(await loadBackground())
    .composite([line(1700), ...layers])
    .jpeg({ quality: 90 })
    .toBuffer();
}

// Rasm xotirani ko'p oladi: sertifikatlar navbat bilan chiziladi.
let queue = Promise.resolve();
function createCertificate(data) {
  const result = queue.then(() => render(data));
  queue = result.catch(() => {});
  return result;
}

module.exports = { createCertificate, formatDate };
