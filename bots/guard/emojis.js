"use strict";

/** Qorovul bot tugma va xabarlarida ishlatiladigan oddiy emojilar. */
const EMOJIS = Object.freeze({
  captcha: "✅",
  cancel: "❌",
  warn: "⚠️",
  ban: "🔒",
  panel: "👑",
  stats: "📊",
  welcome: "👋",
  settings: "⚙️",
  flood: "🌊",
  words: "🚫",
  group: "👥",
  admin: "🛡️",
});

function emoji(name) {
  const value = EMOJIS[name];
  if (!value) throw new Error(`Emoji sozlamasi topilmadi: ${name}`);
  return value;
}

function messageWithEmoji(name, text) {
  return { text: `${emoji(name)} ${text}` };
}

function emojiButton(name, text, callbackData, style) {
  return {
    text: `${emoji(name)} ${text}`,
    callback_data: callbackData,
    ...(style ? { style } : {}),
  };
}

module.exports = { EMOJIS, emojiButton, messageWithEmoji };
