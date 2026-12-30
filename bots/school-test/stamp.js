"use strict";

/**
 * Botning o'z pechati: aylana bo'ylab nomi va @username'i. Rezina pechatdek
 * ko'rinishi uchun biroz qiyshiq va siyohi notekis chiziladi. Rasmiy tashkilot
 * muhri emas, shuning uchun gerb va davlat belgilari yo'q.
 */

const sharp = require("sharp");

const SCALE = 2; // silliq chiqishi uchun ikki baravar katta chizib, kichraytiriladi
const INK = [18, 52, 190];
const TILT = (-9 * Math.PI) / 180;
const MAX_ARC = { top: (215 * Math.PI) / 180, bottom: (120 * Math.PI) / 180 };
const RADII = { outer: 0.5, text: 0.4, inner: 0.315 }; // diametrga nisbatan

const cleanName = (name) => String(name || "").replace(/[^\p{Script=Latin}\p{Script=Cyrillic}\p{N} .,'’‘ʻʼ&-]/gu, "")
  .replace(/\s+/g, " ").trim().slice(0, 40);

function sampler({ data, info }) {
  const { width, height, channels } = info;
  const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : data[(y * width + x) * channels + channels - 1]);
  const sample = (x, y) => {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    return ((at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) +
      (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy) / 255;
  };
  return { sample, width, height };
}

const hash = (x, y) => {
  const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return value - Math.floor(value);
};
/** Silliq shovqin (0–1): siyohning och va to'q joylari. */
function noise(x, y) {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const ease = (t) => t * t * (3 - 2 * t);
  const fx = ease(x - x0);
  const fy = ease(y - y0);
  return (hash(x0, y0) * (1 - fx) + hash(x0 + 1, y0) * fx) * (1 - fy) +
    (hash(x0, y0 + 1) * (1 - fx) + hash(x0 + 1, y0 + 1) * fx) * fy;
}

/** textImage(matn, shrift, o'lcham) — harflari bo'yalgan shaffof PNG qaytaradi. */
async function drawStamp({ name, username, center, diameter, textImage }) {
  const size = diameter * SCALE;
  const line = async (text, height, maxWidth) => {
    const image = sharp(await textImage(text, "bold", height));
    const { width } = await image.metadata();
    if (width > maxWidth) image.resize({ width: Math.round(maxWidth) });
    return image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  };
  const textRadius = size * RADII.text;
  const [top, bottom, title, year] = await Promise.all([
    line((cleanName(name) || username).toUpperCase(), size * 0.105, textRadius * MAX_ARC.top),
    line(`@${username}`, size * 0.085, textRadius * MAX_ARC.bottom),
    line(center[0], size * 0.075, size * 0.5),
    line(center[1], size * 0.065, size * 0.4),
  ]).then((images) => images.map(sampler));

  const arc = (image, radius, angle) => {
    // angle: 0 — tepa markazi. Pastki yozuv ham chapdan o'ngga, tik o'qiladi.
    const x = angle * textRadius + image.width / 2;
    return image.sample(x, image.height / 2 + textRadius - radius);
  };
  const flat = (image, x, y, centerY) =>
    image.sample(x + image.width / 2, y - centerY + image.height / 2);
  const ring = (radius, target, width) => Math.max(0, Math.min(1, width / 2 - Math.abs(radius - target) + 0.5));
  const star = (x, y, radius) => {
    const distance = Math.hypot(x, y);
    const sector = (2 * Math.PI) / 5;
    const angle = Math.abs(((Math.atan2(x, -y) + sector * 5.5) % sector) - sector / 2);
    // Besh qirrali yulduz chetigacha masofa.
    const edge = (radius * 0.309) / Math.cos(sector - angle);
    return Math.max(0, Math.min(1, edge - distance + 0.5));
  };

  const pixels = Buffer.alloc(size * size * 4);
  const cos = Math.cos(TILT);
  const sin = Math.sin(TILT);
  const outer = size * RADII.outer - 3 * SCALE;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const dx = px - size / 2;
      const dy = py - size / 2;
      const x = dx * cos + dy * sin;
      const y = dy * cos - dx * sin;
      const radius = Math.hypot(x, y);
      if (radius > outer + 4 * SCALE) continue;
      const angle = Math.atan2(x, -y);
      const bottomAngle = Math.atan2(x, y);
      const bottomX = bottomAngle * textRadius + bottom.width / 2;
      const ink = Math.max(
        ring(radius, outer, 5 * SCALE),
        ring(radius, outer - 7 * SCALE, 1.6 * SCALE),
        ring(radius, size * RADII.inner, 2.4 * SCALE),
        arc(top, radius, angle),
        bottom.sample(bottomX, bottom.height / 2 + radius - textRadius),
        star(x - textRadius * Math.sin(2.12), y + textRadius * Math.cos(2.12), size * 0.03),
        star(x + textRadius * Math.sin(2.12), y + textRadius * Math.cos(2.12), size * 0.03),
        star(x, y + size * 0.125, size * 0.075),
        flat(title, x, y, size * 0.02),
        flat(year, x, y, size * 0.125),
      );
      if (!ink) continue;
      const wear = 0.74 + 0.26 * noise(px / (38 * SCALE), py / (38 * SCALE));
      const grain = 0.8 + 0.2 * noise(px / (1.6 * SCALE), py / (1.6 * SCALE));
      const offset = (py * size + px) * 4;
      pixels.set(INK, offset);
      pixels[offset + 3] = Math.round(255 * ink * wear * grain);
    }
  }
  return sharp(pixels, { raw: { width: size, height: size, channels: 4 } }).resize(diameter).png().toBuffer();
}

module.exports = { cleanName, drawStamp };
