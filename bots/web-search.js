// Yangi faktlarni internetdan topish: Vikipediya (aniq ma'lumot) va Google News
// (oxirgi sarlavhalar). Ikkalasi ham bepul va API kalit talab qilmaydi.
const TIMEOUT_MS = 3500;
const HEADERS = { "User-Agent": "KonstruktorBot/1.0 (Telegram bot; web search)" };
const MAX_ARTICLES = 4;
const ARTICLE_CHARS = 1200;
const MAX_NEWS = 8;

const cleanText = (value) => String(value || "")
  .replace(/<!\[CDATA\[|\]\]>/g, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/gi, " ")
  .replace(/&#(?:39|x27);|&apos;/gi, "'")
  .replace(/&quot;/gi, '"')
  .replace(/&lt;/gi, "<")
  .replace(/&gt;/gi, ">")
  .replace(/&amp;/gi, "&")
  .replace(/\s+/g, " ")
  .trim();

async function request(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

async function searchWikipedia(fetchImpl, query) {
  const params = new URLSearchParams({
    action: "query", format: "json", generator: "search", gsrsearch: query, gsrlimit: String(MAX_ARTICLES),
    prop: "extracts", exintro: "1", explaintext: "1", exlimit: String(MAX_ARTICLES),
  });
  const data = await (await request(fetchImpl, `https://en.wikipedia.org/w/api.php?${params}`)).json();
  return Object.values(data?.query?.pages || {})
    .sort((left, right) => left.index - right.index)
    .map((page) => ({ title: cleanText(page.title), text: cleanText(page.extract).slice(0, ARTICLE_CHARS) }))
    .filter((page) => page.text)
    .map((page) => `- ${page.title}: ${page.text}`);
}

async function searchNews(fetchImpl, query) {
  const params = new URLSearchParams({ q: query, hl: "en-US", gl: "US", ceid: "US:en" });
  const xml = await (await request(fetchImpl, `https://news.google.com/rss/search?${params}`)).text();
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, MAX_NEWS).map(([, item]) => {
    const title = cleanText(/<title>([\s\S]*?)<\/title>/.exec(item)?.[1]);
    const date = new Date(/<pubDate>([\s\S]*?)<\/pubDate>/.exec(item)?.[1] || "");
    return title && `- ${Number.isNaN(date.getTime()) ? "" : `${date.toISOString().slice(0, 10)}: `}${title}`;
  }).filter(Boolean);
}

/** Topilgan ma'lumot matni; hech narsa topilmasa yoki manbalar ishlamasa null. */
async function searchWeb(fetchImpl, query) {
  const [articles, news] = (await Promise.allSettled([
    searchWikipedia(fetchImpl, query),
    searchNews(fetchImpl, query),
  ])).map((result) => (result.status === "fulfilled" ? result.value : []));
  return [
    articles.length && `Ensiklopediya:\n${articles.join("\n")}`,
    news.length && `Yangiliklar sarlavhalari:\n${news.join("\n")}`,
  ].filter(Boolean).join("\n\n") || null;
}

module.exports = { searchWeb };
