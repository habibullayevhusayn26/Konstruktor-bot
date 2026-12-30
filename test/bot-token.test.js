const test = require("node:test");
const assert = require("node:assert/strict");
const { createTokenManager } = require("../bot-token");

const token = (id) => `${id}:${"A".repeat(35)}`;

function setup({ bots, failStart = null } = {}) {
  const docs = bots || [
    { _id: 111111, ownerId: 1, username: "eski_bot", token: "enc:old", trialEndsAt: 5 },
    { _id: 222222, ownerId: 2, username: "birovniki_bot", token: "enc:other" },
  ];
  const matches = (doc, filter) => Object.entries(filter).every(([key, value]) =>
    key === "$or" ? value.some((item) => matches(doc, item))
      : value?.$exists === false ? doc[key] === undefined : doc[key] === value);
  const log = [];
  const manager = createTokenManager({
    Bots: {
      findOne: async (filter) => structuredClone(docs.find((doc) => matches(doc, filter)) || null),
      updateOne: async (filter, update) => {
        const doc = docs.find((item) => matches(item, filter));
        Object.assign(doc, update.$set);
        for (const key of Object.keys(update.$unset || {})) delete doc[key];
      },
    },
    encrypt: (value) => `enc:${value}`,
    getMe: async (value) => {
      const id = Number(value.split(":")[0]);
      if (id === 999999) throw new Error("Unauthorized");
      return { id, username: `bot_${id}` };
    },
    stop: async (id) => { log.push(`stop ${id}`); },
    start: async (doc) => {
      log.push(`start ${doc.token}`);
      if (doc.token === failStart) throw new Error("tarmoq");
    },
    motherToken: token(777777),
  });
  return { docs, log, manager };
}

test("a new token of the same bot restarts it", async () => {
  const { docs, log, manager } = setup();
  const result = await manager.change(1, 111111, token(111111));
  assert.equal(result.anotherBot, false);
  assert.equal(docs[0].token, `enc:${token(111111)}`);
  assert.deepEqual(log, ["stop 111111", `start enc:${token(111111)}`]);
});

test("another bot's token keeps the record and frees the old bot", async () => {
  const { docs, manager } = setup();
  const result = await manager.change(1, 111111, token(333333));
  assert.equal(result.anotherBot, true);
  assert.deepEqual(
    [docs[0]._id, docs[0].telegramId, docs[0].username, docs[0].trialEndsAt],
    [111111, 333333, "bot_333333", 5],
  );
  await assert.rejects(manager.verify(token(333333)), /allaqachon ulangan/);
  // Bo'shagan eski botni qayta ulash mumkin, yangi yozuv eskisining ustiga tushmaydi.
  assert.equal((await manager.verify(token(111111))).id, 111111);
  assert.notEqual(await manager.freeRecordId(111111), 111111);
  assert.equal(await manager.freeRecordId(444444), 444444);
});

test("foreign bots, used tokens and bad tokens are refused without stopping the bot", async () => {
  const { docs, log, manager } = setup();
  await assert.rejects(manager.change(1, 222222, token(333333)), /topilmadi/);
  await assert.rejects(manager.change(1, 111111, token(222222)), /allaqachon ulangan/);
  await assert.rejects(manager.change(1, 111111, token(777777)), /konstruktorning/);
  await assert.rejects(manager.change(1, 111111, token(999999)), /ishlamadi/);
  await assert.rejects(manager.change(1, 111111, "salom"), /formati/);
  assert.deepEqual(log, []);
  assert.equal(docs[0].token, "enc:old");
});

test("the old token is restored when the bot cannot start", async () => {
  const { docs, log, manager } = setup({ failStart: `enc:${token(333333)}` });
  await assert.rejects(manager.change(1, 111111, token(333333)), /avvalgisi qoldirildi/);
  assert.deepEqual([docs[0].token, docs[0].username, docs[0].telegramId], ["enc:old", "eski_bot", undefined]);
  assert.equal(log.at(-1), "start enc:old");
});

test("two changes of one bot do not overlap", async () => {
  const { manager } = setup();
  const first = manager.change(1, 111111, token(333333));
  await assert.rejects(manager.change(1, 111111, token(444444)), /biroz kuting/);
  await first;
});
