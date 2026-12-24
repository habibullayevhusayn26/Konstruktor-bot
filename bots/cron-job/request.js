"use strict";

/**
 * Foydalanuvchi bergan URL'ga xavfsiz so'rov. Manzil foydalanuvchidan keladi,
 * shuning uchun serverning ichki tarmog'iga (localhost, 10.x, 169.254.x ...)
 * so'rov ketmasligi kerak. Domen bir marta aniqlanadi, tekshiriladi va ulanish
 * aynan o'sha IP'ga ochiladi; har bir redirect qaytadan tekshiriladi.
 */

const dns = require("node:dns/promises");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");

const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2048;
const MAX_URL_LENGTH = 1000;
const MAX_HEADERS = 10;
const MAX_HEADERS_LENGTH = 2000;
// Ulanishning o'ziga ta'sir qiladigan headerlar foydalanuvchidan olinmaydi.
const FORBIDDEN_HEADERS = new Set([
  "host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade",
  "te", "trailer", "expect", "accept-encoding",
]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const blockedV4 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blockedV4.addSubnet(address, prefix, "ipv4");

// IPv6'da faqat ommaviy 2000::/3 ochiq; ichida IPv4 yashirilishi mumkin
// bo'lgan (Teredo, 6to4) va hujjat uchun ajratilgan bloklar bundan mustasno.
const publicV6 = new net.BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new net.BlockList();
blockedV6.addSubnet("2001::", 23, "ipv6");
blockedV6.addSubnet("2001:db8::", 32, "ipv6");
blockedV6.addSubnet("2002::", 16, "ipv6");

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return publicV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  return false;
}

/** Matndan to'g'ri URL yasaydi yoki tushunarli xato beradi. */
function parseTargetUrl(input) {
  const text = String(input || "").trim();
  if (!text || /\s/.test(text)) throw new Error("Bitta to'g'ri havola yuboring, masalan: https://example.com/cron");
  if (text.length > MAX_URL_LENGTH) throw new Error(`Havola ${MAX_URL_LENGTH} belgidan oshmasin.`);
  let url;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error("Havola noto'g'ri. Masalan: https://example.com/cron");
  }
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Faqat http:// yoki https:// havola ishlaydi.");
  if (url.username || url.password) throw new Error("Havola ichida login va parol bo'lmasin.");
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (port !== 80 && port !== 443 && port < 1024) throw new Error("Bu portga so'rov yuborib bo'lmaydi.");
  const host = hostOf(url);
  if (net.isIP(host) ? !isPublicAddress(host) : !host.includes(".") || /\.(localhost|local|internal)\.?$/i.test(host)) {
    throw new Error("Ichki yoki lokal manzilga so'rov yuborib bo'lmaydi.");
  }
  url.hash = "";
  return url;
}

/** «Nomi: qiymati» qatorlarini { nomi: qiymati } ga aylantiradi. */
function parseHeaders(input) {
  const text = String(input || "").trim();
  if (text.length > MAX_HEADERS_LENGTH) throw new Error(`Headerlar ${MAX_HEADERS_LENGTH} belgidan oshmasin.`);
  const headers = {};
  for (const line of text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const split = line.indexOf(":");
    const name = line.slice(0, Math.max(0, split)).trim().toLowerCase();
    const value = line.slice(split + 1).trim();
    if (!name || !value) throw new Error("Har bir qator «Nomi: qiymati» ko'rinishida bo'lsin.");
    if (FORBIDDEN_HEADERS.has(name) || name.startsWith("proxy-")) {
      throw new Error(`«${name}» headerini o'zgartirib bo'lmaydi.`);
    }
    try {
      http.validateHeaderName(name);
      http.validateHeaderValue(name, value);
    } catch {
      throw new Error(`«${name.slice(0, 40)}» headerida ruxsat etilmagan belgi bor.`);
    }
    headers[name] = value;
  }
  const count = Object.keys(headers).length;
  if (!count) throw new Error("Kamida bitta header yuboring.");
  if (count > MAX_HEADERS) throw new Error(`Ko'pi bilan ${MAX_HEADERS} ta header qo'shish mumkin.`);
  return headers;
}

const hostOf = (url) => url.hostname.replace(/^\[|\]$/g, "");

// Alohida resolver: dns.lookup umumiy threadpool'ni band qilib,
// rasm ishlaydigan botlarni kuttirib qo'yishi mumkin edi.
const resolver = new dns.Resolver({ timeout: 2500, tries: 2 });
async function resolveHost(host) {
  try {
    return await resolver.resolve4(host);
  } catch (error) {
    if (!["ENODATA", "ENOTFOUND"].includes(error.code)) throw error;
    return resolver.resolve6(host);
  }
}

async function pickAddress(url, resolve) {
  const host = hostOf(url);
  const addresses = net.isIP(host) ? [host] : await resolve(host);
  if (!addresses.length) throw Object.assign(new Error("Domen topilmadi"), { code: "ENOTFOUND" });
  if (!addresses.every(isPublicAddress)) {
    throw Object.assign(new Error("Ichki manzilga so'rov bloklandi"), { code: "EBLOCKED" });
  }
  return addresses[0];
}

function send(url, address, { method, body, headers, signal }) {
  return new Promise((resolve, reject) => {
    const payload = method === "POST" ? Buffer.from(body || "") : null;
    const family = net.isIP(address);
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method,
      agent: false,
      signal,
      lookup: (_host, options, callback) => options.all
        ? callback(null, [{ address, family }])
        : callback(null, address, family),
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; CronJobBot/1.0)",
        accept: "*/*",
        "accept-encoding": "identity",
        ...(payload
          ? {
              "content-type": isJson(body) ? "application/json" : "application/x-www-form-urlencoded",
              "content-length": payload.length,
            }
          : {}),
        ...headers,
      },
    }, (response) => {
      const chunks = [];
      let size = 0;
      const finish = () => {
        resolve({
          status: response.statusCode,
          location: response.headers.location,
          body: Buffer.concat(chunks).subarray(0, MAX_BODY_BYTES).toString("utf8"),
        });
        response.destroy();
      };
      response.on("data", (chunk) => {
        chunks.push(chunk);
        size += chunk.length;
        if (size >= MAX_BODY_BYTES) finish(); // qolgani yuklab olinmaydi
      });
      response.on("end", finish);
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(payload || undefined);
  });
}

function isJson(body) {
  try {
    return typeof JSON.parse(body) === "object";
  } catch {
    return false;
  }
}

function describeError(error) {
  const code = String(error.code || "");
  if (["ENOTFOUND", "ENODATA"].includes(code)) return "Domen topilmadi";
  if (code === "ECONNREFUSED") return "Server ulanishni rad etdi";
  if (["ECONNRESET", "EPIPE"].includes(code)) return "Server ulanishni uzdi";
  if (["EHOSTUNREACH", "ENETUNREACH"].includes(code)) return "Serverga yetib bo'lmadi";
  if (code === "ETIMEDOUT" || code === "ETIMEOUT") return "Server javob bermadi";
  if (/CERT|SSL|TLS|SELF_SIGNED|ISSUER|VERIFY/.test(code)) return "SSL sertifikat xatosi";
  return String(error.message || "Noma'lum xato").slice(0, 150);
}

/**
 * So'rovni bajaradi va hech qachon xato otmaydi:
 * { ok, status, ms, error, body }. Butun ish (DNS, redirectlar) timeoutMs ichida.
 */
async function runRequest({ url, method = "GET", body = "", headers = {} }, options = {}) {
  const { timeoutMs = TIMEOUT_MS, signal, resolve = resolveHost, transport = send } = options;
  const startedAt = Date.now();
  const deadline = new AbortController();
  const abort = () => deadline.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${Math.round(timeoutMs / 1000)} soniyada javob kelmadi`));
      abort();
    }, timeoutMs);
    deadline.signal.addEventListener("abort", () => reject(new Error("To'xtatildi")), { once: true });
  });

  const follow = async () => {
    let target = parseTargetUrl(url);
    let currentMethod = method;
    let currentHeaders = headers;
    for (let hop = 0; ; hop++) {
      const address = await pickAddress(target, resolve);
      deadline.signal.throwIfAborted();
      const response = await transport(target, address, {
        method: currentMethod, body, headers: currentHeaders, signal: deadline.signal,
      });
      if (!REDIRECT_STATUSES.has(response.status) || !response.location) return response;
      if (hop >= MAX_REDIRECTS) throw new Error("Redirectlar juda ko'p");
      const next = parseTargetUrl(new URL(response.location, target).href);
      // Maxfiy kalit (Authorization va h.k.) boshqa saytga o'tib ketmasligi kerak.
      if (next.origin !== target.origin) currentHeaders = {};
      target = next;
      if (response.status <= 303) currentMethod = "GET";
    }
  };

  try {
    const response = await Promise.race([follow(), expired]);
    const ok = response.status >= 200 && response.status < 300;
    return {
      ok,
      status: response.status,
      ms: Date.now() - startedAt,
      error: ok ? null : `HTTP ${response.status}`,
      body: response.body,
    };
  } catch (error) {
    return { ok: false, status: null, ms: Date.now() - startedAt, error: describeError(error), body: "" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

module.exports = { isPublicAddress, parseHeaders, parseTargetUrl, runRequest, send };
