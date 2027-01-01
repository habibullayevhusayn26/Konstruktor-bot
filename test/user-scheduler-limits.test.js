"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { BotConstructor } = require("../bot-constructor");
const { registerAdminPanel } = require("../bots/admin-panel");
const { registerUserScheduler } = require("../bots/user-scheduler");
const { durationText, getTariffLimits, parseLimitValue } = require("../bots/user-scheduler/tariff-limits");

const OWNER = 77;
const USER = 88;

/** Admin paneli va User Bot bitta doc bilan ishlaydi — bot.js dagidek. */
function setup(t, record = {}) {
  const doc = { _id: 1, ownerId: OWNER, username: "test_bot", type: "user-scheduler", premiumSettings: { stars: { 1: 5, 3: 6, 12: 7 } } };
  const user = { botId: 1, userId: USER, ...record };
  const replies = [];
  const invoices = [];
  const fake = (bot) => {
    bot.sendMessage = async (chatId, text, options) => { replies.push({ chatId, text, options }); return { message_id: replies.length }; };
    bot.answerCallbackQuery = async () => true;
    bot.api = async (method, payload) => {
      if (method === "sendInvoice") invoices.push(payload);
      else if (payload?.text) replies.push({ text: payload.text, options: payload });
      return { message_id: 1 };
    };
    return bot;
  };
  const bot = fake(new BotConstructor("test-token"));
  bot.config = doc;
  const Bots = { updateOne: async () => ({ matchedCount: 1 }) };
  const runtime = registerUserScheduler(bot, {
    doc, Bots,
    UserSchedulerUsers: {
      async updateOne(_filter, { $set = {} }) {
        for (const [path, value] of Object.entries($set)) {
          const keys = path.split(".");
          keys.slice(0, -1).reduce((parent, key) => (parent[key] ||= {}), user)[keys.at(-1)] = value;
        }
        return { matchedCount: 1 };
      },
      findOne: async () => structuredClone(user),
      find: () => ({ toArray: async () => [] }),
    },
    createSessionBot: (token, options) => fake(new BotConstructor(token, options)),
  });
  registerAdminPanel(bot, { doc, Bots, Subs: { countDocuments: async () => 0 } });
  t.after(() => runtime.stop());
  const chat = (id) => ({ id, type: "private" });
  return {
    doc, user, replies, invoices,
    last: () => replies.at(-1).text,
    press: (id, data) => bot.processUpdate({ callback_query: { id: "q", from: { id }, message: { chat: chat(id), message_id: 1 }, data } }),
    text: (id, text) => bot.processUpdate({ message: { message_id: 5, chat: chat(id), from: { id }, text } }),
  };
}

test("limits fall back to defaults when missing or broken", () => {
  const defaults = getTariffLimits();
  assert.equal(defaults.free.chats, 20);
  assert.equal(defaults.premium.chats, 0);
  assert.deepEqual(getTariffLimits({ limits: { free: { chats: -1, intervalSeconds: "x", ad: 1 } } }), defaults);
  assert.equal(getTariffLimits({ limits: { free: { ad: false } } }).free.ad, false);
  assert.equal(durationText(5_400), "1 soat 30 daqiqa");
  assert.equal(parseLimitValue("chats", "Cheksiz"), 0);
  assert.throws(() => parseLimitValue("schedules", "0"), /1 dan 50 gacha/);
  assert.throws(() => parseLimitValue("intervalSeconds", "00:00:05"), /10 soniya/);
});

test("the owner changes a limit and a running user session follows it at once", async (t) => {
  const s = setup(t);
  await s.press(USER, "userbot:sched-new");
  assert.match(s.last(), /Bepul tarifda 1 ta jadval bor/);
  await s.press(USER, "userbot:interval");
  await s.text(USER, "00:05:00");
  assert.match(s.last(), /Bepul tarifda eng qisqa interval — 10 daqiqa/);

  await s.press(OWNER, "admin:limits:set:free:intervalSeconds");
  assert.match(s.last(), /Hozir: 10 daqiqa/);
  await s.text(OWNER, "besh");
  assert.match(s.last(), /soat:daqiqa:soniya/);
  await s.text(OWNER, "00:05:00");
  assert.match(s.last(), /Saqlandi/);
  await s.press(OWNER, "admin:limits:set:free:schedules");
  await s.text(OWNER, "2");
  assert.deepEqual(s.doc.premiumSettings.stars, { 1: 5, 3: 6, 12: 7 }, "narxlar saqlanib qoladi");

  await s.text(USER, "00:05:00");
  assert.equal(s.user.userSchedule.intervalSeconds, 300);
  await s.press(USER, "userbot:sched-new");
  assert.equal(Object.keys(s.user.extraSchedules).length, 1);
  await s.press(USER, "userbot:sched-new");
  assert.match(s.last(), /Bepul tarifda 2 ta jadval bor/);

  await s.press(OWNER, "admin:limits:ad");
  await s.press(USER, "premium:show");
  assert.match(s.last(), /20 ta chat • 2 ta jadval/);
  assert.match(s.last(), /kamida 5 daqiqa\nReklamasiz/);

  await s.press(OWNER, "admin:limits:reset");
  assert.deepEqual(getTariffLimits(s.doc.premiumSettings), getTariffLimits());
});

test("Premium limits apply to Premium users and the invoice text", async (t) => {
  const s = setup(t, { premiumUntil: new Date(Date.now() + 86_400_000) });
  await s.press(OWNER, "admin:limits:set:premium:intervalSeconds");
  await s.text(OWNER, "00:01:00");
  await s.press(OWNER, "admin:limits:set:premium:chats");
  await s.text(OWNER, "100");
  await s.press(USER, "userbot:interval");
  await s.text(USER, "00:00:30");
  assert.match(s.last(), /Premium tarifda eng qisqa interval — 1 daqiqa/);
  await s.press(USER, "premium:buy:1");
  assert.match(s.invoices[0].description, /^100 ta chat, 1 daqiqa interval/);
});

test("only the owner can open or change the limits", async (t) => {
  const s = setup(t);
  for (const data of ["admin:limits", "admin:limits:ad", "admin:limits:set:free:chats"]) await s.press(USER, data);
  await s.text(USER, "500");
  assert.equal(s.doc.premiumSettings.limits, undefined);
  assert.ok(!s.replies.some(({ text }) => /Tarif limitlari/.test(text)));
});
