"use strict";

/**
 * Internetdan tayyor rasm qidirish: avval Wikipedia va Wikimedia Commons,
 * ular javob bermasa yoki mos rasm bo'lmasa Openverse. Kalit talab qilinmaydi.
 */

const sharp = require("sharp");

const HEADERS = { "User-Agent": "KonstruktorBot/1.0 (Telegram bot; image search)" };
const SEARCH_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MAX_CANDIDATES = 6;
const DEFAULT_COOLDOWN_MS = 60_000;
const RETRY_DELAY_MS = 1500;
// Rasm faqat shu ishonchli serverlardan yuklanadi.
const IMAGE_HOSTS = new Set([
  "commons.wikimedia.org",
  "upload.wikimedia.org",
  "thumb.wikimedia.org",
  "live.staticflickr.com",
  "api.openverse.org",
]);
const cooldowns = new Map();

const plain = (value) => String(value || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** Manba "juda ko'p so'rov" (429) desa, aytilgan vaqtgacha unga murojaat qilinmaydi. */
async function getJson(fetchImpl, provider, url, retry = true) {
  if ((cooldowns.get(provider) || 0) > Date.now()) return null;
  const response = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  if (response.status === 429) {
    const seconds = Number(response.headers?.get?.("retry-after"));
    cooldowns.set(provider, Date.now() + (seconds > 0 ? seconds * 1000 : DEFAULT_COOLDOWN_MS));
  }
  if (!response.ok) throw new Error(`${provider} HTTP ${response.status}`);
  const data = await response.json();
  // Wikimedia "qidiruv band" xatosini ham 200 kodi bilan qaytaradi.
  if (data?.error) {
    if (retry && /too-busy/.test(data.error.code || "")) {
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
      return getJson(fetchImpl, provider, url, false);
    }
    throw new Error(`${provider}: ${data.error.code || "noma'lum xato"}`);
  }
  return data;
}

const sortedPages = (data) =>
  Object.values(data?.query?.pages || {}).sort((left, right) => left.index - right.index);

// "ChatGPT logo" deb qidirilsa Wikipedia ChatGPT sahifasini bermay, Copilot va
// Gemini'ni qaytaradi. Shuning uchun bunday so'zlarsiz, faqat nom qidiriladi.
const PICTURE_WORDS = /(?<![\p{L}])(?:logos?|logotype|icons?|pictures?|photos?|images?)(?![\p{L}])/giu;
const subjectOf = (query) => query.replace(PICTURE_WORDS, " ").replace(/\s+/g, " ").trim() || query;
const wantsLogo = (query) => /(?<![\p{L}])(?:logos?|logotype|icons?)(?![\p{L}])/iu.test(query);

/** Brendning Wikidata'da qayd etilgan amaldagi rasmiy logosi (P154). */
async function searchWikidataLogo(fetchImpl, query) {
  const api = "https://www.wikidata.org/w/api.php?";
  const search = await getJson(fetchImpl, "wikidata", api + new URLSearchParams({
    action: "wbsearchentities", format: "json", language: "en", type: "item", limit: "5", search: subjectOf(query),
  }));
  const items = search?.search || [];
  if (!items.length) return [];
  const data = await getJson(fetchImpl, "wikidata", api + new URLSearchParams({
    action: "wbgetentities", format: "json", props: "claims", ids: items.map((item) => item.id).join("|"),
  }));
  return items.flatMap((item) => {
    const logos = (data?.entities?.[item.id]?.claims?.P154 || [])
      .filter((claim) => claim.rank !== "deprecated" && typeof claim.mainsnak?.datavalue?.value === "string");
    // Eski logolarda "tugash sanasi" (P582) bo'ladi.
    const current = logos.find((claim) => claim.rank === "preferred") ||
      logos.find((claim) => !claim.qualifiers?.P582) || logos[0];
    if (!current) return [];
    const file = encodeURIComponent(current.mainsnak.datavalue.value);
    return [{
      title: `${item.label || subjectOf(query)} logo`,
      url: `https://commons.wikimedia.org/wiki/Special:FilePath/${file}?width=960`,
      pageUrl: `https://commons.wikimedia.org/wiki/File:${file}`,
      credit: "",
    }];
  });
}

async function searchWikipedia(fetchImpl, query) {
  const params = new URLSearchParams({
    action: "query", format: "json", generator: "search", gsrsearch: subjectOf(query), gsrlimit: "5",
    prop: "pageimages", piprop: "thumbnail|name", pilicense: "any", pithumbsize: "960",
  });
  const data = await getJson(fetchImpl, "wikipedia", `https://en.wikipedia.org/w/api.php?${params}`);
  return sortedPages(data).filter((page) => page.thumbnail?.source).map((page) => ({
    title: page.title,
    // Tanlovchi AI uchun: sahifa nomi rasmda nima borligini har doim ham aytmaydi.
    file: page.pageimage || "",
    url: page.thumbnail.source,
    pageUrl: `https://en.wikipedia.org/wiki/File:${encodeURIComponent(page.pageimage || page.title)}`,
    credit: "",
  }));
}

async function searchCommons(fetchImpl, query) {
  const params = new URLSearchParams({
    action: "query", format: "json", generator: "search", gsrsearch: query, gsrnamespace: "6", gsrlimit: "6",
    prop: "imageinfo", iiprop: "url|mime|extmetadata", iiextmetadatafilter: "LicenseShortName|Artist", iiurlwidth: "960",
  });
  const data = await getJson(fetchImpl, "commons", `https://commons.wikimedia.org/w/api.php?${params}`);
  return sortedPages(data)
    .map((page) => ({ page, info: page.imageinfo?.[0] }))
    .filter(({ info }) => /^image\//.test(info?.mime || "") && (info.thumburl || info.url))
    .map(({ page, info }) => ({
      title: page.title.replace(/^File:/, "").replace(/\.\w+$/, ""),
      url: info.thumburl || info.url,
      pageUrl: info.descriptionurl || "",
      credit: [plain(info.extmetadata?.Artist?.value).slice(0, 80), plain(info.extmetadata?.LicenseShortName?.value)]
        .filter(Boolean).join(", "),
    }));
}

async function searchOpenverse(fetchImpl, query) {
  const params = new URLSearchParams({ q: query, page_size: String(MAX_CANDIDATES), mature: "false" });
  const data = await getJson(fetchImpl, "openverse", `https://api.openverse.org/v1/images/?${params}`);
  return (data?.results || []).map((item) => ({
    title: plain(item.title) || query,
    // Kichik nusxa ko'rinishi cheklangan, shuning uchun asl fayl ma'qul.
    url: IMAGE_HOSTS.has(hostOf(item.url)) ? item.url : item.thumbnail,
    pageUrl: item.foreign_landing_url || "",
    credit: [plain(item.creator).slice(0, 80), item.license ? `CC ${String(item.license).toUpperCase()}` : ""]
      .filter(Boolean).join(", "),
  }));
}

function hostOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.hostname : "";
  } catch {
    return "";
  }
}

async function download(fetchImpl, candidate) {
  if (!IMAGE_HOSTS.has(hostOf(candidate.url))) return null;
  try {
    const response = await fetchImpl(candidate.url, { headers: HEADERS, signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok || Number(response.headers?.get?.("content-length")) > MAX_DOWNLOAD_BYTES) return null;
    const source = Buffer.from(await response.arrayBuffer());
    if (source.length > MAX_DOWNLOAD_BYTES) return null;
    // SVG/WebP/shaffof logolar ham Telegram ko'rsata oladigan JPEG'ga aylanadi.
    // Oq logo oq fonda ko'rinmay qolsa, to'q fon ishlatiladi.
    for (const background of ["#ffffff", "#1f2328"]) {
      const image = await sharp(source, { limitInputPixels: 40_000_000 })
        .rotate()
        .resize(1280, 1280, { fit: "inside", withoutEnlargement: true })
        .flatten({ background })
        .jpeg({ quality: 90 })
        .toBuffer();
      const { channels } = await sharp(image).stats();
      if (channels.some((channel) => channel.stdev > 3)) return { ...candidate, image };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * pick(candidates) mos nomzodni yoki null qaytaradi.
 * Natija: { title, pageUrl, credit, image } yoki null (mos rasm topilmadi).
 */
async function findImage(fetchImpl, query, pick) {
  const settled = async (searches) => (await Promise.allSettled(searches)).map((result) => {
    if (result.status === "fulfilled") return result.value;
    console.error("Rasm qidiruvi xatosi:", result.reason?.message);
    return [];
  });
  const sources = [
    async () => {
      const [logos, wiki, commons] = await settled([
        wantsLogo(query) ? searchWikidataLogo(fetchImpl, query) : [],
        searchWikipedia(fetchImpl, query),
        searchCommons(fetchImpl, query),
      ]);
      const mixed = logos.slice(0, 2);
      for (let i = 0; i < Math.max(wiki.length, commons.length); i++) {
        mixed.push(...[wiki[i], commons[i]].filter(Boolean));
      }
      return mixed;
    },
    async () => (await settled([searchOpenverse(fetchImpl, query)]))[0],
  ];
  for (const search of sources) {
    const unique = [...new Map((await search()).map((item) => [item.url, item])).values()].slice(0, MAX_CANDIDATES);
    const ready = (await Promise.all(unique.map((item) => download(fetchImpl, item)))).filter(Boolean);
    const chosen = ready.length ? await pick(ready) : null;
    if (chosen) return chosen;
  }
  return null;
}

module.exports = { findImage };
