const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { BotConstructor } = require("../bot-constructor");
const registerCronJob = require("../bots/cron-job");
const { registerAdminPanel } = require("../bots/admin-panel");
const { describe, minGapMinutes, nextRun, parseCron } = require("../bots/cron-job/schedule");
const { errorCode, explain } = require("../bots/cron-job/reasons");
const { isPublicAddress, parseHeaders, parseTargetUrl, runRequest, send } = require("../bots/cron-job/request");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");

const same = (a, b) => (a instanceof Date && b instanceof Date ? +a === +b : a === b);
const matches = (doc, filter) => Object.entries(filter).every(([key, cond]) => {
  const value = doc[key];
  if (cond && typeof cond === "object" && !(cond instanceof Date)) {
    if ("$gt" in cond && !(value != null && value > cond.$gt)) return false;
    if ("$lte" in cond && !(value != null && value <= cond.$lte)) return false;
    if ("$ne" in cond && (value ?? null) === cond.$ne) return false;
    return true;
  }
  return same(value, cond);
});

function fakeCollection() {
  const docs = new Map();
  const list = (filter) => [...docs.values()].filter((doc) => matches(doc, filter));
  return {
    docs,
    async createIndex() {},
    async insertOne(doc) { docs.set(doc._id, structuredClone(doc)); },
    async findOne(filter) { return list(filter)[0] ? structuredClone(list(filter)[0]) : null; },
    async countDocuments(filter = {}) { return list(filter).length; },
    find(filter = {}) {
      let result = list(filter);
      const cursor = {
        sort(spec) {
          const [[key, dir]] = Object.entries(spec);
          result.sort((a, b) => (a[key] > b[key] ? dir : a[key] < b[key] ? -dir : 0));
          return cursor;
        },
        skip(n) { result = result.slice(n); return cursor; },
        limit(n) { result = result.slice(0, n); return cursor; },
        async toArray() { return result.map((doc) => structuredClone(doc)); },
      };
      return cursor;
    },
    async updateOne(filter, update, options = {}) {
      let doc = list(filter)[0];
      if (!doc) {
        if (!options.upsert) return { matchedCount: 0, modifiedCount: 0 };
        doc = { _id: filter._id, ...structuredClone(update.$setOnInsert || {}) };
        docs.set(doc._id, doc);
      }
      Object.assign(doc, structuredClone(update.$set || {}));
      for (const [key, n] of Object.entries(update.$inc || {})) doc[key] = (doc[key] || 0) + n;
      for (const [key, { $each, $slice }] of Object.entries(update.$push || {})) {
        doc[key] = [...(doc[key] || []), ...$each].slice($slice);
      }
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) { const doc = list(filter)[0]; if (doc) docs.delete(doc._id); },
  };
}

const OWNER = 500;
const USER = 700;
const OK = { ok: true, status: 200, ms: 12, error: null, body: "<b>done</b>" };
const FAIL = { ok: false, status: 500, ms: 20, error: "HTTP 500", body: "" };

function setup({ makeClient } = {}) {
  const bot = new BotConstructor("1:test", { disableLoading: true });
  const calls = [];
  bot.api = async (method, payload) => {
    calls.push({ method, payload });
    return { message_id: calls.length };
  };
  const doc = { _id: 1, ownerId: OWNER, username: "cron_bot", type: "cron-job", welcome: "Salom" };
  bot.config = doc;
  const db = { CronJobs: fakeCollection(), CronSettings: fakeCollection(), CronUsers: fakeCollection(), CronPayments: fakeCollection() };
  const state = { result: OK, requests: [] };
  const controls = registerCronJob(bot, {
    doc, ...db,
    createTelegramClient: makeClient,
    publicApiBaseUrl: "https://bot.example.com",
    encryptSecret: (text) => Buffer.from(text).toString("base64"),
    decryptSecret: (text) => Buffer.from(text, "base64").toString(),
    request: async (target, options) => {
      state.requests.push(target);
      state.options = options;
      return state.result;
    },
  });
  bot.templateControls = controls;
  registerAdminPanel(bot, {
    doc, Bots: fakeCollection(), Subs: fakeCollection(), onCancel: controls.cancelPending,
  });
  let id = 0;
  const say = (text, from = USER) => bot.processUpdate({
    update_id: ++id,
    message: { message_id: id, text, from: { id: from }, chat: { id: from, type: "private" } },
  });
  const press = (data, from = USER) => bot.processUpdate({
    update_id: ++id,
    callback_query: { id: "cb", data, from: { id: from }, message: { message_id: 9, chat: { id: from, type: "private" } } },
  });
  const last = (method) => calls.filter((call) => !method || call.method === method).at(-1).payload;
  const page = () => last("editMessageText").text ?? last("editMessageText").rich_message.html;
  const create = async (from = USER) => {
    await press("cr:new", from);
    await say("https://example.com/cron.php?key=secret", from);
    await press("cr:int:new:5", from);
    return [...db.CronJobs.docs.values()].at(-1);
  };
  const runDue = async (job) => {
    await new Promise((resolve) => setTimeout(resolve, 3)); // log kaliti uning vaqti (ms)
    db.CronJobs.docs.get(job._id).nextRunAt = new Date(Date.now() - 1000);
    await controls.processDue();
    await controls.idle();
    return db.CronJobs.docs.get(job._id);
  };
  return { bot, calls, db, state, controls, say, press, last, page, create, runDue };
}

test("cron-job type is registered with a price", () => {
  assert.equal(BOT_TYPES["cron-job"].module, "cron-job");
  assert.equal(getBillingSettings({}).prices["cron-job"].enabled, true);
});

test("cron expressions use Tashkent time", () => {
  const at = (expr, from) => nextRun({ kind: "cron", expr }, new Date(from))?.toISOString();
  assert.equal(at("30 9 * * *", "2026-12-25T04:29:00Z"), "2026-12-25T04:30:00.000Z");
  assert.equal(at("30 9 * * *", "2026-12-25T04:30:00Z"), "2026-12-26T04:30:00.000Z");
  assert.equal(at("0 2 * * *", "2026-12-25T20:00:00Z"), "2026-12-25T21:00:00.000Z");
  assert.equal(at("*/15 * * * *", "2026-12-25T04:31:10Z"), "2026-12-25T04:45:00.000Z");
  assert.equal(at("0 9 * * 1-5", "2026-12-25T05:00:00Z"), "2026-12-28T04:00:00.000Z"); // juma → dushanba
  assert.equal(at("0 0 29 2 *", "2026-12-25T00:00:00Z"), "2028-02-28T19:00:00.000Z");
  assert.equal(at("0 0 31 2 *", "2026-12-25T00:00:00Z"), undefined);
  assert.equal(at("0 0 * * 7", "2026-12-25T00:00:00Z"), at("0 0 * * 0", "2026-12-25T00:00:00Z"));
  for (const bad of ["", "* * * *", "60 * * * *", "*/0 * * * *", "5-1 * * * *", "a * * * *", "* * 0 * *"]) {
    assert.throws(() => parseCron(bad), undefined, bad);
  }
});

test("minimum gap covers irregular and midnight-crossing schedules", () => {
  const gap = (expr) => minGapMinutes({ kind: "cron", expr });
  assert.equal(gap("0 9 * * *"), 1440);
  assert.equal(gap("0,1 9 * * *"), 1);
  assert.equal(gap("59,0 23,0 * * *"), 1);
  assert.equal(gap("*/7 * * * *"), 4);
  assert.equal(describe({ kind: "cron", expr: "5 9 * * *" }), "har kuni 09:05 da");
  assert.equal(describe({ kind: "interval", minutes: 120 }), "har 2 soatda");
});

test("internal addresses are rejected", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0",
    "100.64.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "172.32.0.1", "2606:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
  for (const url of ["http://localhost", "http://127.0.0.1", "http://2130706433", "http://0x7f.1", "http://[::1]/",
    "http://[::ffff:127.0.0.1]/", "ftp://example.com", "https://a:b@example.com", "http://example.com:25", "http://db.internal", "a b"]) {
    assert.throws(() => parseTargetUrl(url), undefined, url);
  }
  assert.equal(parseTargetUrl("example.com/a?b=1").href, "https://example.com/a?b=1");
});

test("domains and redirects that lead to internal addresses are blocked", async () => {
  let sent = 0;
  const transport = async () => { sent++; return { status: 302, location: "http://127.0.0.1/admin", body: "" }; };
  const mixed = await runRequest({ url: "https://evil.example" }, { resolve: async () => ["8.8.8.8", "10.0.0.1"], transport });
  assert.equal(mixed.ok, false);
  assert.equal(sent, 0);
  const redirected = await runRequest({ url: "https://evil.example" }, { resolve: async () => ["8.8.8.8"], transport });
  assert.equal(redirected.ok, false);
  assert.match(redirected.error, /Ichki/);
  assert.equal(sent, 1);
});

test("requests are really sent, limited in size and time", async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, host: req.headers.host, type: req.headers["content-type"], body });
      if (req.url === "/slow") return;
      if (req.url === "/move") { res.writeHead(302, { location: "/final" }); res.end(); return; }
      if (req.url === "/big") { res.end("x".repeat(500_000)); return; }
      res.statusCode = req.url === "/bad" ? 503 : 200;
      res.end("hello");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  // Domen ommaviy IP deb ko'rsatiladi, ulanish esa test serveriga boradi.
  const run = (path, extra = {}, options = {}) => runRequest(
    { url: `http://site.example:${port}${path}`, ...extra },
    { resolve: async () => ["8.8.8.8"], transport: (url, _ip, rest) => send(url, "127.0.0.1", rest), ...options },
  );

  const post = await run("/hook", { method: "POST", body: '{"a":1}' });
  assert.deepEqual([post.ok, post.status, post.body], [true, 200, "hello"]);
  assert.deepEqual(seen[0], { method: "POST", url: "/hook", host: `site.example:${port}`, type: "application/json", body: '{"a":1}' });
  assert.equal((await run("/move")).ok, true);
  assert.equal(seen.at(-1).url, "/final");
  assert.equal((await run("/bad")).error, "HTTP 503");
  const big = await run("/big");
  assert.deepEqual([big.ok, big.truncated, big.body.length], [true, true, 2048]);
  assert.equal(post.truncated, false);
  const slow = await run("/slow", {}, { timeoutMs: 150 });
  assert.equal(slow.ok, false);
  assert.match(slow.error, /javob kelmadi/);
  assert.equal(slow.code, "timeout");
});

test("limiter never exceeds its concurrency", async () => {
  const run = registerCronJob.createLimiter(3);
  let active = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 20 }, () => run(async () => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
  })));
  assert.equal(peak, 3);
  assert.equal(active, 0);
});

test("a user creates a job and only they can open it", async () => {
  const s = setup();
  await s.press("cr:new");
  assert.match(s.page(), /Yangi cron ish/);
  const job = await s.create();
  assert.equal(job.userId, USER);
  assert.equal(job.title, "example.com");
  assert.deepEqual(job.schedule, { kind: "interval", minutes: 5 });
  assert.match(s.page(), /har 5 daqiqada/);

  for (const action of ["j", "off", "delok", "run", "l"]) await s.press(`cr:${action}:${job._id}`, 999);
  assert.equal(s.db.CronJobs.docs.get(job._id).enabled, true);
  assert.equal(s.state.requests.length, 0);
  assert.equal(s.last("answerCallbackQuery").text, "Cron ish topilmadi.");
});

test("daily time and cron expression inputs respect the minimum interval", async () => {
  const s = setup();
  const job = await s.create();
  await s.press(`cr:daily:${job._id}`);
  await s.say("25:00");
  assert.match(s.last("sendMessage").text, /09:30/);
  await s.say("09:30");
  assert.equal(s.db.CronJobs.docs.get(job._id).schedule.expr, "30 9 * * *");
  await s.press(`cr:expr:${job._id}`);
  await s.say("* * * * *");
  assert.match(s.last("sendMessage").text, /kamida 5 daqiqa/);
  await s.press(`cr:int:${job._id}:1`);
  assert.match(s.last("answerCallbackQuery").text, /kamida 5 daqiqa/);
  assert.equal(s.db.CronJobs.docs.get(job._id).schedule.expr, "30 9 * * *");
});

test("due job runs once, is rescheduled and its logs are shown escaped", async () => {
  const s = setup();
  const job = await s.create();
  s.db.CronJobs.docs.get(job._id).nextRunAt = new Date(Date.now() - 1000);
  await Promise.all([s.controls.processDue(), s.controls.processDue()]);
  await s.controls.processDue();
  await s.controls.idle();
  assert.equal(s.state.requests.length, 1);
  const saved = s.db.CronJobs.docs.get(job._id);
  assert.ok(saved.nextRunAt > new Date());
  assert.equal(saved.successes, 1);
  await s.press(`cr:l:${job._id}:0`);
  assert.match(s.page(), /HTTP 200/);
  await s.press(`cr:ld:${job._id}:${saved.logs[0].at.getTime()}`);
  assert.match(s.page(), /&lt;b&gt;done&lt;\/b&gt;/);
  await s.press("cr:logs");
  assert.match(s.page(), /example\.com/);
});

test("failure and recovery are reported once, then repeated failures stop the job", async () => {
  const s = setup();
  const job = await s.create();
  const sent = () => s.calls.filter((call) => call.method === "sendMessage" && /xato berdi|yana ishlayapti/.test(call.payload.text)).length;
  s.state.result = FAIL;
  await s.runDue(job);
  await s.runDue(job);
  assert.equal(sent(), 1);
  s.state.result = OK;
  await s.runDue(job);
  await s.runDue(job);
  assert.equal(sent(), 2);
  s.state.result = FAIL;
  let saved;
  for (let i = 0; i < 25; i++) saved = await s.runDue(job);
  assert.equal(saved.enabled, false);
  assert.equal(saved.nextRunAt, null);
  assert.match(s.last("sendMessage").text, /to'xtatildi/);
  for (let i = 0; i < 30; i++) {
    Object.assign(s.db.CronJobs.docs.get(job._id), { enabled: true, failures: 0 });
    saved = await s.runDue(job);
  }
  assert.equal(saved.logs.length, 50);
});

test("manual run is logged, rate limited and does not touch the schedule", async () => {
  const s = setup();
  const job = await s.create();
  s.state.result = FAIL;
  await s.press(`cr:run:${job._id}`);
  await s.press(`cr:run:${job._id}`);
  const saved = s.db.CronJobs.docs.get(job._id);
  assert.equal(s.state.requests.length, 1);
  assert.equal(saved.logs[0].manual, true);
  assert.equal(saved.failures, 0);
  assert.equal(+saved.nextRunAt, +job.nextRunAt);
});

test("admin manages limits, sees logs without secrets and blocks jobs", async () => {
  const s = setup();
  const job = await s.create();
  await s.runDue(job);
  await s.press("cra:max:3");
  assert.equal(s.db.CronSettings.docs.has("main"), false, "oddiy foydalanuvchi limitni o'zgartira olmaydi");

  await s.say("/admin", OWNER);
  assert.ok(s.last("sendMessage").reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "cra:home"));
  await s.press("cra:home", OWNER);
  assert.match(s.page(), /Bugun: ✅ <b>1<\/b>/);
  await s.press("cra:logs", OWNER);
  assert.match(s.page(), /<a href="https:\/\/example\.com">[\s\S]*700/);
  assert.doesNotMatch(s.page(), /secret/);
  await s.press("cra:list:0", OWNER);
  await s.press(`cra:j:${job._id}`, OWNER);
  assert.doesNotMatch(s.page(), /secret/);

  await s.press(`cra:block:${job._id}`, OWNER);
  await s.press(`cr:on:${job._id}`);
  assert.equal(s.db.CronJobs.docs.get(job._id).enabled, false);

  await s.press("cra:max:3", OWNER);
  await s.create();
  await s.create();
  await s.press("cr:new");
  assert.match(s.last("answerCallbackQuery").text, /3 ta/);
  assert.equal(s.db.CronJobs.docs.size, 3);
});

test("a link can be tested before the job is saved", async () => {
  const s = setup();
  await s.press("cr:test:new");
  assert.equal(s.state.requests.length, 0);
  await s.press("cr:new");
  await s.say("https://example.com/cron.php");
  await s.press("cr:test:new");
  assert.match(s.page(), /✅ <b>200 OK<\/b> · 12 ms/);
  await s.press("cr:test:new");
  assert.equal(s.state.requests.length, 1);
  assert.equal(s.db.CronJobs.docs.size, 0);
  await s.press("cr:int:new:5");
  assert.equal(s.db.CronJobs.docs.size, 1);

  s.state.result = FAIL;
  await s.press("cr:new", 701);
  await s.say("https://example.com", 701);
  await s.press("cr:test:new", 701);
  assert.match(s.page(), /❌ <b>HTTP 500 \(Server ichki xatosi\)<\/b> · 20 ms\n⚠️ <b>Sabab/);
});

test("headers are validated and never follow a redirect to another site", async () => {
  assert.deepEqual(parseHeaders("Authorization: Bearer a:b\nX-Key: 1"), { authorization: "Bearer a:b", "x-key": "1" });
  for (const bad of ["", "nope", "X:", "Host: a.com", "Content-Length: 5", "Proxy-Auth: 1", "Bad Name: 1", "X-A: салом",
    Array.from({ length: 11 }, (_, i) => `X-${i}: 1`).join("\n")]) {
    assert.throws(() => parseHeaders(bad), undefined, bad);
  }
  const seen = [];
  const replies = [{ status: 302, location: "/same" }, { status: 302, location: "https://other.example/" }, { status: 200, body: "" }];
  await runRequest({ url: "https://site.example", headers: { authorization: "k" } }, {
    resolve: async () => ["8.8.8.8"],
    transport: async (url, _ip, { headers }) => { seen.push([url.host, headers.authorization]); return replies.shift(); },
  });
  assert.deepEqual(seen, [["site.example", "k"], ["site.example", "k"], ["other.example", undefined]]);
});

test("job headers are stored encrypted, hidden, and sent with the chosen timeout", async () => {
  const s = setup();
  const job = await s.create();
  await s.press(`cr:headers:${job._id}`);
  await s.say("Authorization: Bearer topsecret");
  assert.ok(s.calls.some((call) => call.method === "deleteMessage"));
  assert.match(s.last("sendMessage").text, /authorization/);
  await s.press(`cr:timeout:${job._id}`);
  const saved = await s.runDue(job);
  assert.doesNotMatch(JSON.stringify([saved, s.calls]), /topsecret/);
  assert.deepEqual(s.state.requests[0].headers, { authorization: "Bearer topsecret" });
  assert.equal(s.state.options.timeoutMs, 30_000);
  await s.press(`cr:headers:${job._id}`);
  await s.say("-");
  await s.runDue(job);
  assert.deepEqual(s.state.requests[1].headers, {});
});

test("logs explain why a run failed", async () => {
  for (const [raw, code] of [["ENOTFOUND", "dns"], ["ECONNREFUSED", "refused"], ["CERT_HAS_EXPIRED", "ssl-expired"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "ssl-self"], ["EPROTO", "ssl"], ["HPE_INVALID_CONSTANT", "protocol"]]) {
    assert.equal(errorCode({ code: raw }), code);
    assert.ok(explain({ code }).hint);
  }
  assert.match(explain({ status: 418 }).title, /rad etildi/);
  assert.equal(explain({ ok: true, status: 200 }), null);

  const s = setup();
  const job = await s.create();
  s.state.result = { ...FAIL, status: 404, error: "HTTP 404" };
  let saved = await s.runDue(job);
  assert.match(s.last("sendMessage").text, /HTTP 404 \(Sahifa topilmadi\)[\s\S]*Sabab[\s\S]*Havolani tekshiring/);
  await s.press(`cr:l:${job._id}:0`);
  assert.match(s.page(), /HTTP 404 \(Sahifa topilmadi\)/);
  s.state.result = { ok: false, status: null, ms: 9, error: "10 soniyada javob kelmadi", code: "timeout", body: "" };
  saved = await s.runDue(job);
  await s.press(`cr:ld:${job._id}:${saved.logs.at(-1).at.getTime()}`);
  assert.match(s.page(), /10 soniyada javob kelmadi[\s\S]*Vaqt tugadi[\s\S]*30 soniya/);
  s.state.result = { ...OK, truncated: true };
  saved = await s.runDue(job);
  await s.press(`cr:ld:${job._id}:${saved.logs.at(-1).at.getTime()}`);
  assert.match(s.page(), /faqat boshi o'qildi/);
});

test("logs use small footer text inside a quote and fall back to plain text", async () => {
  const s = setup();
  const job = await s.create();
  await s.runDue(job);
  await s.press("cr:logs");
  const { rich_message: rich, text } = s.last("editMessageText");
  assert.equal(text, undefined);
  assert.match(rich.html, /<footer>✅ \d\d-\d\d [\d:]{8} · HTTP 200 · 12 ms · <a href="https:\/\/example\.com">example\.com<\/a><\/footer>/);
  assert.equal(rich.html.replace(/<footer>.*?<\/footer>/g, ""), "<blockquote></blockquote>");

  await s.press(`cr:run:${job._id}`);
  const sent = s.last("sendRichMessage").rich_message.html;
  assert.match(sent, /<blockquote><footer>🗓 .*<\/footer><\/blockquote>.*<\/footer><pre>&lt;b&gt;done&lt;\/b&gt;<\/pre>$/);
  assert.equal(s.calls.some((call) => call.method === "sendDocument"), false);

  const api = s.bot.api;
  s.bot.api = async (method, payload) => {
    if (payload.rich_message) throw new Error("Bad Request: rich messages are not allowed");
    return api(method, payload);
  };
  await s.press("cr:logs");
  assert.match(s.last("editMessageText").text, /HTTP 200/);
});

test("logs can also be exported as an HTML file", async () => {
  const s = setup();
  const files = [];
  s.bot.sendDocument = async (chat, file, name) => { files.push({ chat, name, text: file.toString() }); };
  const job = await s.create();
  s.db.CronJobs.docs.get(job._id).title = "<script>x</script>";
  await s.runDue(job);
  s.state.result = { ...FAIL, status: 405, error: "HTTP 405" };
  await s.runDue(job);
  await s.press("cr:html");
  await s.press(`cr:html:${job._id}`);
  await s.press(`cr:html:${job._id}`, 999);
  await s.press("cra:html");
  await s.press("cra:html", OWNER);
  assert.deepEqual(files.map((file) => file.chat), [USER, USER, OWNER]);
  assert.match(files[0].name, /^cron-log-[\d-]+\.html$/);
  assert.match(files[0].text, /<b>50%<\/b><span>muvaffaqiyatli/);
  assert.match(files[0].text, /Usul mos emas/);
  for (const file of files) assert.doesNotMatch(file.text, /<script|secret/);
});

async function plusSetup(t) {
  const before = { id: process.env.TELEGRAM_API_ID, hash: process.env.TELEGRAM_API_HASH };
  Object.assign(process.env, { TELEGRAM_API_ID: "1", TELEGRAM_API_HASH: "hash" });
  const inbox = [];
  const s = setup({
    makeClient: () => ({
      session: { save: () => "session" },
      async connect() {}, async disconnect() {}, async logOut() {},
      async checkAuthorization() { return true; },
      async getMe() { return { id: 77, username: "egasi" }; },
      async getEntity() { return { bot: true, id: 9 }; },
      addEventHandler() {},
      async getMessages() { return [...inbox].reverse(); },
    }),
  });
  await s.db.CronSettings.updateOne({ _id: "plus" }, {
    $set: { sessionEncrypted: Buffer.from("session").toString("base64"), account: { id: "77", username: "egasi" } },
  }, { upsert: true });
  await s.controls.start();
  await new Promise((resolve) => setTimeout(resolve, 20));
  t.after(async () => {
    await s.controls.stop();
    for (const [key, value] of [["TELEGRAM_API_ID", before.id], ["TELEGRAM_API_HASH", before.hash]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await s.press("cra:plusprice", OWNER);
  await s.say("15 000", OWNER);
  await s.press("cra:pluscard", OWNER);
  await s.say("8600 1234 5678 9012 Ali Valiyev", OWNER);
  const pay = async (amount, sign = "➕") => {
    inbox.push({ id: inbox.length + 1, date: Math.floor(Date.now() / 1000), peerId: { userId: 9 },
      message: `${sign} ${amount}.00 UZS\n💳 ***9012` });
    await s.controls.checkPayments();
  };
  return { ...s, pay };
}

test("a CardXabar transfer turns on Cron Plus once with higher limits", async (t) => {
  const s = await plusSetup(t);
  await s.say("/start");
  await s.press("cr:buy");
  assert.match(s.last("answerCallbackQuery").text, /qabul qilinmayapti/, "sotuv hali yoqilmagan");
  await s.press("cra:plustoggle");
  assert.equal(s.db.CronSettings.docs.get("plus").enabled, undefined, "begona yoqa olmaydi");
  await s.press("cra:plustoggle", OWNER);
  assert.match(s.page(), /🟢 yoqiq/);

  await s.press("cr:plus");
  assert.match(s.page(), /15 000 so'm \/ 30 kun/);
  await s.press("cr:buy");
  const [order] = s.db.CronPayments.docs.values();
  assert.ok(order.amount > 15000 && order.amount <= 15999);
  assert.match(s.page(), /8600 1234 5678 9012/);

  await s.pay(order.amount + 1);
  await s.pay(order.amount, "➖");
  assert.equal(s.db.CronUsers.docs.get(USER).plusUntil, undefined);
  await new Promise((resolve) => setTimeout(resolve, 1000)); // so'rovlar orasidagi tanaffus
  await s.pay(order.amount);
  const until = s.db.CronUsers.docs.get(USER).plusUntil;
  assert.ok(until > new Date(Date.now() + 29 * 86_400_000));
  await s.pay(order.amount);
  assert.equal(+s.db.CronUsers.docs.get(USER).plusUntil, +until, "bir buyurtma ikki marta hisoblanmaydi");

  await s.press("cr:home");
  assert.match(s.page(), /0\/30/);
  await s.press("cr:new");
  await s.say("https://example.com");
  await s.press("cr:int:new:1");
  assert.equal([...s.db.CronJobs.docs.values()][0].schedule.minutes, 1);
});

test("jobs over the free limit stop when Plus ends and return after renewal", async (t) => {
  const s = await plusSetup(t);
  await s.say("/start");
  await s.press("cra:plusgive", OWNER);
  await s.say(String(USER), OWNER);
  const jobs = [];
  for (let i = 0; i < 7; i++) {
    jobs.push(await s.create());
    s.db.CronJobs.docs.get(jobs[i]._id).createdAt = new Date(1000 + i);
  }
  await s.press(`cr:int:${jobs[0]._id}:1`);
  const enabled = () => jobs.map((job) => s.db.CronJobs.docs.get(job._id).enabled);
  await s.controls.checkExpired();
  assert.equal(enabled().filter(Boolean).length, 7);

  s.db.CronUsers.docs.get(USER).plusUntil = new Date(Date.now() - 1000);
  await s.controls.checkExpired();
  await s.controls.checkExpired();
  assert.deepEqual(enabled(), [false, true, true, true, true, true, false]);
  assert.equal(s.calls.filter((call) => /muddati tugadi/.test(call.payload.text || "")).length, 1);
  await s.press(`cr:on:${jobs[6]._id}`);
  assert.match(s.last("answerCallbackQuery").text, /ko'pi bilan 5 ta/);

  await s.press("cra:plusgive", OWNER);
  await s.say(String(USER), OWNER);
  assert.equal(enabled().filter(Boolean).length, 7);
});

test("bot logo replaces the clock in messages and the admin button", async () => {
  const s = setup();
  const id = "5291757144440356478";
  const bot = new BotConstructor("1:test");
  const sent = [];
  bot._apiRequest = async (method, body) => { sent.push(body); return {}; };
  await s.say("/start");
  await bot.api("sendMessage", s.last("sendMessage"));
  assert.ok(sent[0].text.includes(`emoji-id="${id}"`));
  assert.equal(sent[0].emojiIds, undefined);
  await s.say("/admin", OWNER);
  await bot.api("sendMessage", s.last("sendMessage"));
  const button = sent[1].reply_markup.inline_keyboard.flat().find((b) => b.callback_data === "cra:home");
  assert.equal(button.icon_custom_emoji_id, id);
});

test("stopped bot no longer sends requests", async () => {
  const s = setup();
  await s.controls.start();
  const job = await s.create();
  await s.controls.stop();
  await s.runDue(job);
  assert.equal(s.state.requests.length, 0);
});
