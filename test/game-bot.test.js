const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

const registerGameBot = require("../bots/game-bot");
const { buildGameUrl } = require("../bots/game-bot");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");

test("game bot type is registered with its own module and price", () => {
  assert.equal(BOT_TYPES.game.module, "game-bot");
  assert.equal(getBillingSettings({}).prices.game.enabled, true);
});

test("game URL is built only for public HTTPS base URLs", () => {
  assert.equal(
    buildGameUrl("https://example.com/base/", 42),
    "https://example.com/base/game/app/42",
  );
  assert.equal(buildGameUrl("http://example.com", 42), null);
  assert.equal(buildGameUrl("https://example.com/?x=1", 42), null);
  assert.equal(buildGameUrl("", 42), null);
});

test("/start sends a Web App button that opens the game", async () => {
  const handlers = {};
  const calls = [];
  const bot = {
    config: { welcome: "Salom" },
    command: (name, fn) => { handlers[name] = fn; },
    onCallbackData: () => {},
    onText: () => {},
    api: async (method, payload) => { calls.push([method, payload]); },
  };
  const controls = registerGameBot(bot, {
    doc: { _id: 7, username: "demo" },
    publicApiBaseUrl: "https://example.com",
  });
  let sent;
  await handlers.start({ reply: async (text, options) => { sent = { text, options }; } });
  assert.equal(sent.text, "Salom");
  assert.equal(
    sent.options.reply_markup.inline_keyboard[0][0].web_app.url,
    "https://example.com/game/app/7",
  );
  await controls.start();
  assert.equal(calls[0][0], "setChatMenuButton");
});

test("game page loads its script relative to the app route", async () => {
  const html = await fs.readFile(path.join(__dirname, "..", "bots", "game", "index.html"), "utf8");
  assert.match(html, /<script src="\.\.\/game\.js"><\/script>/);
});
