const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { BotConstructor } = require("../bot-constructor");
const { keepConnectionsAlive } = require("../bots/http-keepalive");

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (id, userId, extra = {}) => ({
  update_id: id,
  message: { message_id: id, chat: { id: userId, type: "private" }, from: { id: userId }, text: String(id), ...extra },
});

/** Update'larni navbat bilan beradi; tugagach stop() gacha kutadi. */
function pollingBot(batches, options) {
  const bot = new BotConstructor("test", { disableLoading: true, retryDelay: 1, ...options });
  const polls = [];
  bot._apiRequest = async (method, payload) => {
    if (method !== "getUpdates") return {};
    polls.push(payload);
    if (payload.timeout === 0) return [];
    if (batches.length) return batches.shift();
    const { signal } = bot.pollAbort;
    return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  return { bot, polls };
}

test("one user's slow action does not hold up others, and each user keeps their order", async () => {
  const { bot } = pollingBot([[message(1, 10), message(2, 10), message(3, 20)]]);
  const log = [];
  let release;
  const slow = new Promise((resolve) => { release = resolve; });
  bot.onUpdate("message", async (ctx) => {
    if (ctx.text === "1") await slow;
    log.push(ctx.text);
  });
  const running = bot.launch();
  await tick();
  assert.deepEqual(log, ["3"]);
  release();
  await tick();
  assert.deepEqual(log, ["3", "1", "2"]);
  bot.stop();
  await running;
});

test("the number of parallel actions is limited and an error does not block the queue", async () => {
  const { bot } = pollingBot([[1, 2, 3, 4, 5].map((id) => message(id, id))], { concurrency: 2 });
  let active = 0;
  let peak = 0;
  let done = 0;
  bot.onUpdate("message", async (ctx) => {
    peak = Math.max(peak, ++active);
    await tick();
    active--;
    done++;
    if (ctx.text === "1") throw new Error("sinov");
  });
  const running = bot.launch();
  for (let i = 0; i < 200 && done < 5; i++) await tick();
  assert.equal(peak, 2);
  assert.equal(done, 5);
  bot.stop();
  await running;
});

test("a payment is saved before Telegram is told it was received", async () => {
  const { bot, polls } = pollingBot([[message(7, 10, { text: undefined, successful_payment: {} })]]);
  let saved = false;
  bot.onUpdate("successful_payment", async () => { await tick(20); saved = true; });
  const running = bot.launch();
  await tick(5);
  assert.equal(polls.length, 1, "no further poll until the payment is stored");
  await tick(40);
  assert.equal(saved, true);
  assert.equal(polls[1].offset, 8);
  bot.stop();
  await running;
});

test("stopping finishes started work and confirms it so it is not delivered twice", async () => {
  const { bot, polls } = pollingBot([[message(4, 10)]], { maxPending: 1 });
  let finished = false;
  bot.onUpdate("message", async () => { await tick(20); finished = true; });
  const running = bot.launch();
  await tick(5);
  bot.stop();
  await running;
  assert.equal(finished, true);
  assert.deepEqual(polls.at(-1), { offset: 5, limit: 1, timeout: 0 });
});

test("messages rejected with 429 are resent, live edits are not", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => { global.fetch = originalFetch; });
  let requests = 0;
  global.fetch = async () => {
    requests++;
    const limited = requests === 1;
    return {
      ok: !limited, status: limited ? 429 : 200,
      json: async () => (limited
        ? { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } }
        : { ok: true, result: { message_id: 9 } }),
    };
  };
  const bot = new BotConstructor("test");
  assert.equal((await bot.sendMessage(1, "salom")).message_id, 9);
  assert.equal(requests, 2);
  requests = 0;
  await assert.rejects(bot.editMessageText(1, 2, "salom"), /Too Many/);
  assert.equal(requests, 1);
});

test("idle connections are reused instead of being opened again", async (t) => {
  const key = Symbol.for("undici.globalDispatcher.1");
  assert.equal(await keepConnectionsAlive(), true);
  let connections = 0;
  const server = http.createServer((_request, response) => response.end("ok"));
  server.keepAliveTimeout = 0; // muddatni server emas, mijoz belgilaydi
  server.on("connection", () => connections++);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await globalThis[key].close();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  await (await fetch(url)).text();
  await tick(4500);
  await (await fetch(url)).text();
  assert.equal(connections, 1);
});
