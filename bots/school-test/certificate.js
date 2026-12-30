"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const { drawStamp } = require("./stamp");

const WIDTH = 2480;
const HEIGHT = 1754;
const PHOTO_WIDTH = 1600;
const MAX_BASES = 4;
const DESIGN_VERSION = 1; // ko'rinish o'zgarsa oshiriladi, eski rasmlar qayta chiziladi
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

async function loadBackground() {
  const input = await fs.readFile(BACKGROUND_FILE).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return fallbackBackground();
  });
  return sharp(input).resize(WIDTH, HEIGHT, { fit: "cover" }).flatten({ background: "#FFFBF0" }).png().toBuffer();
}

// info butunligicha berilsa, undagi premultiplied belgisi ranglarni buzadi.
const rawInfo = ({ width, height, channels }) => ({ width, height, channels });

const textPicture = (text, font, size, color) => {
  const [family, file] = FONTS[font];
  return sharp({
    text: {
      text: `<span foreground="${color}">${escapeMarkup(typography(text))}</span>`,
      font: `${family} ${Math.round(size)}`,
      fontfile: path.join(__dirname, "fonts", file),
      rgba: true,
      dpi: 72,
    },
  });
};

const STAMP = { x: 780, y: 1455, diameter: 340 };
const stampLayer = async (name, username, schoolYear) => ({
  input: await drawStamp({
    name,
    username,
    center: ["TASDIQLANDI", schoolYear],
    diameter: STAMP.diameter,
    textImage: (text, font, size) => textPicture(text, font, size, NAVY).png().toBuffer(),
  }),
  left: STAMP.x - STAMP.diameter / 2,
  top: STAMP.y - STAMP.diameter / 2,
  blend: "multiply",
});

/**
 * Matnni markazi (x, y) nuqtada bo'lgan qatlamga aylantiradi; keng bo'lsa kichraytiradi.
 * Koordinatalar to'liq o'lchamda beriladi, scale ularni tayyorlanayotgan rasmga moslaydi.
 */
async function textLayer(text, { font, size, color, x, y, maxWidth }, scale = 1) {
  let { data, info } = await textPicture(text, font, size * scale, color).raw().toBuffer({ resolveWithObject: true });
  if (info.width > maxWidth * scale) {
    ({ data, info } = await sharp(data, { raw: rawInfo(info) }).resize({ width: Math.round(maxWidth * scale) })
      .raw().toBuffer({ resolveWithObject: true }));
  }
  return {
    input: data,
    raw: rawInfo(info),
    left: Math.round(x * scale - info.width / 2),
    top: Math.round(y * scale - info.height / 2),
  };
}

const CENTER = { x: WIDTH / 2, maxWidth: 1840 };

/** Hamma sertifikatda bir xil qism: fon, sarlavha, tashkilot va pechat. */
async function drawBase({ organization, botName, botUsername, schoolYear }, width) {
  const layers = await Promise.all([
    ...(organization ? [textLayer(organization, { ...CENTER, font: "bold", size: 50, color: GREY, y: 380 })] : []),
    textLayer("SERTIFIKAT", { ...CENTER, font: "serif", size: 170, color: NAVY, y: 510 }),
    textLayer("Ushbu sertifikat bilan", { ...CENTER, font: "sans", size: 50, color: GREY, y: 660 }),
    textLayer("muvaffaqiyatli bajargani uchun taqdirlanadi", { ...CENTER, font: "sans", size: 56, color: NAVY, y: 1010 }),
    textLayer("Berilgan sana", { font: "sans", size: 38, color: GREY, x: 1700, y: 1505, maxWidth: 560 }),
    stampLayer(botName, botUsername, schoolYear),
  ]);
  const line = { input: { create: { width: 520, height: 4, channels: 4, background: NAVY } }, left: 1440, top: 1460 };
  const full = await sharp(await loadBackground()).composite([line, ...layers]).png().toBuffer();
  return sharp(full).resize({ width }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
}

// Tayyor asos xotirada turadi (bittasi 5 MB), har sertifikatda faqat ism va natija yoziladi.
const bases = new Map();
function loadBase(design) {
  const key = designKey(design);
  let base = bases.get(key);
  if (!base) {
    if (bases.size >= MAX_BASES) bases.delete(bases.keys().next().value);
    base = drawBase(design, PHOTO_WIDTH);
    base.catch(() => bases.delete(key));
  }
  bases.delete(key);
  bases.set(key, base); // oxirgi ishlatilgani ro'yxat oxirida
  return base;
}

/** Sertifikatning umumiy ko'rinishi o'zgarganini bildiradi. */
const designKey = ({ organization, botName, botUsername, schoolYear }) =>
  JSON.stringify([DESIGN_VERSION, organization, botName, botUsername, schoolYear]);

async function render(data, print) {
  const { name, grade, subject, schoolYear, correct, total, percent, number, date, botUsername } = data;
  const width = print ? WIDTH : PHOTO_WIDTH;
  const scale = width / WIDTH;
  const [base, ...layers] = await Promise.all([
    print ? drawBase(data, WIDTH) : loadBase(data),
    textLayer(name, { ...CENTER, font: "serif", size: 120, color: GOLD, y: 785 }, scale),
    textLayer(`${schoolYear}-o'quv yili ${grade}-sinf ${subject} fanidan test sinovini`, { ...CENTER, font: "sans", size: 56, color: NAVY, y: 930 }, scale),
    textLayer(`Natija: ${total} tadan ${correct} ta to'g'ri (${percent}%)`, { ...CENTER, font: "bold", size: 64, color: NAVY, y: 1130 }, scale),
    textLayer(`№ ${number}  •  @${botUsername}`, { ...CENTER, font: "sans", size: 38, color: GREY, y: 1245 }, scale),
    textLayer(formatDate(date), { font: "bold", size: 46, color: NAVY, x: 1700, y: 1415, maxWidth: 560 }, scale),
  ]);
  return sharp(base.data, { raw: rawInfo(base.info) }).composite(layers).jpeg({ quality: 90 }).toBuffer();
}

// Rasm xotirani ko'p oladi: sertifikatlar navbat bilan chiziladi.
let queue = Promise.resolve();
function inQueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

/** Telegram'da ko'rish uchun yengil rasm; print: true — chop etishga A4, 300 dpi. */
const createCertificate = (data, { print = false } = {}) => inQueue(() => render(data, print));

/** Asosni oldindan chizib qo'yadi, shunda sertifikat kutilmaydi. */
const warmCertificate = (design) =>
  (bases.has(designKey(design)) ? Promise.resolve() : inQueue(() => loadBase(design)));

module.exports = { createCertificate, designKey, formatDate, warmCertificate };
