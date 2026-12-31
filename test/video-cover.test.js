const assert = require("node:assert/strict");
const test = require("node:test");
const sharp = require("sharp");
const { BotConstructor } = require("../bot-constructor");
const { BOT_TYPES } = require("../bots/generated-file");
const { getBillingSettings } = require("../billing");
const registerVideoCover = require("../bots/video-cover");

function setup() {
  const bot = new BotConstructor("test-token", { disableLoading: true });
  bot.config = {};
  const sent = [];
  const uploads = [];
  const replies = [];
  bot._apiRequest = async (method, payload) => {
    if (method === "sendVideo") sent.push(payload);
    if (method === "getFile") return { file_path: payload.file_id };
    return {};
  };
  bot.sendMessage = async (_chat, text) => replies.push(text);
  bot._sendFileUpload = async (method, _field, _mime, _chat, file, _name, options) => {
    uploads.push({ method, file, options });
    return { photo: [{ file_id: "converted" }] };
  };
  bot.templateControls = registerVideoCover(bot);
  const send = (message, id = 7) =>
    bot.processUpdate({ message: { chat: { id, type: "private" }, from: { id }, ...message } });
  return { bot, sent, uploads, replies, send };
}
const video = (id, extra) => ({ video: { file_id: id, file_size: 1e9 }, ...extra });
const photo = (id, extra) => ({ photo: [{ file_id: "small" }, { file_id: id }], ...extra });
const pairs = (sent) => sent.map((item) => [item.video, item.cover]);

test("video-cover type is registered with a price", () => {
  assert.equal(BOT_TYPES["video-cover"].module, "video-cover");
  assert.equal(getBillingSettings({}).prices["video-cover"].enabled, true);
});

test("cover is applied in either order without mixing pairs or users", async () => {
  const { sent, send } = setup();
  const entities = [{ type: "bold", offset: 0, length: 5 }];
  await send(video("v1", { caption: "Salom ✅", caption_entities: entities }));
  await send(photo("other"), 8);
  await send(photo("p1"));
  await send(video("v2"));
  await send(photo("p2"));
  await send(photo("p3"));
  await send(video("v3"));
  assert.deepEqual(pairs(sent), [["v1", "p1"], ["v2", "p2"], ["v3", "p3"]]);
  assert.equal(sent[0].caption, "Salom ✅");
  assert.deepEqual(sent[0].caption_entities, entities);
  assert.equal("keepCustomEmoji" in sent[0], false);
});

test("one photo covers a whole album, whichever comes first", async () => {
  const { sent, replies, send } = setup();
  await send(video("a", { media_group_id: "g1" }));
  await send(video("b", { media_group_id: "g1" }));
  assert.equal(replies.length, 1);
  await send(photo("p1"));
  await send(photo("p2"));
  await send(video("c", { media_group_id: "g2" }));
  await send(video("d", { media_group_id: "g2" }));
  await send(video("e"));
  assert.deepEqual(pairs(sent), [["a", "p1"], ["b", "p1"], ["c", "p2"], ["d", "p2"]]);
});

test("replying to a video with a photo replaces its cover", async () => {
  const { sent, send } = setup();
  await send(photo("p", { reply_to_message: video("old") }));
  assert.deepEqual(pairs(sent), [["old", "p"]]);
});

test("video files are re-uploaded and oversized ones are refused", async () => {
  const { bot, sent, uploads, replies, send } = setup();
  bot.downloadFile = async () => Buffer.from("video");
  const file = (size) => ({ document: { file_id: "d", mime_type: "video/mp4", file_name: "a.mp4", file_size: size } });
  await send(photo("p"));
  await send(file(30 * 1024 * 1024));
  assert.match(replies.at(-1), /20 MB/);
  await send(file(1000));
  assert.equal(sent.length, 0);
  assert.equal(uploads[0].method, "sendVideo");
  assert.equal(uploads[0].options.cover, "p");
});

test("image files are converted to a photo first", async () => {
  const { bot, sent, send } = setup();
  const png = await sharp({ create: { width: 20, height: 20, channels: 4, background: "red" } }).png().toBuffer();
  bot.downloadFile = async () => png;
  await send(video("v"));
  await send({ document: { file_id: "i", mime_type: "image/png", file_size: png.length } });
  assert.deepEqual(pairs(sent), [["v", "converted"]]);
});

test("cancelPending forgets the waiting video", async () => {
  const { bot, sent, send } = setup();
  await send(video("v"));
  assert.equal(bot.templateControls.cancelPending({ from: { id: 7 } }), true);
  await send(photo("p"));
  assert.equal(sent.length, 0);
});
