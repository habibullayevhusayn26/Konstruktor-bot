"use strict";

/**
 * Admin panel xabarlarini Telegram'ning yangi Rich Message formatiga
 * (sarlavha, jadval, iqtibos, mayda izoh) o'giradi va yuboradi.
 * Telegram qabul qilmasa, o'sha xabar odatdagi matn bilan ketadi.
 */

const escapeHtml = (value) => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const DIVIDER = /^━+$/;
const HEADING = /^[^\p{L}\d<]*<b>[^<]*<\/b>:?(?:\s*<code>[^<]*<\/code>)?$/u;
const HEADING_WITH_TEXT = /^([^\p{L}\d<]*<b>[^<]*<\/b>) — (.+)$/u;
const STEP = /^(\d)\/(\d) — (.+)$/;
const STATUS = /^(?:✅|❌|⚠️|♻️|⛔|🚫)/u;
const HINT = /^(?:ℹ️|💡|📌|Bekor qilish:)|👇$/u;
const PRIVACY = /^🔒/u;
const PAIR = /^([^:<>]{1,40}): (.+)$/;
const NUMBERED = /^(?:<b>)?\d+\.(?:<\/b>)? (.+)$/;
const BULLET = /^• (.+)$/;
const QUOTE = /<blockquote>([\s\S]*?)<\/blockquote>/g;

const plainLength = (html) => html.replace(/<[^>]*>/g, "").replace(/&\w+;/g, "x").length;
const quote = (html) => `<blockquote>${html}</blockquote>`;

/** rows — tayyor HTML kataklar; headers bo'lmasa, birinchi ustun nom hisoblanadi. */
function richTable(rows, headers = null) {
  const cells = (row, tag) => row.map((cell, index) =>
    `<${tag}${headers && index ? ' align="center"' : ""}>${cell}</${tag}>`).join("");
  return "<table bordered striped>" +
    (headers ? `<tr>${cells(headers, "th")}</tr>` : "") +
    rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("") +
    "</table>";
}

/** Oddiy HTML xabarni (qatorlar) Rich Message bloklariga aylantiradi. */
function toRich(html) {
  const quotes = [];
  const lines = String(html)
    .replace(QUOTE, (_match, text) => `\u0000${quotes.push(text) - 1}`)
    .split("\n")
    .map((line) => line.trimEnd());
  const contentLines = lines.filter((line) => line && !DIVIDER.test(line)).length;
  const blocks = [];
  let group = null;
  let titled = false;
  let first = true;

  const flush = () => {
    if (!group) return;
    const { type, items } = group;
    group = null;
    if (type === "pair" && items.length > 1) blocks.push(richTable(items));
    else if (type === "pair") blocks.push(`<p>${items[0].join(": ")}</p>`);
    else if (type === "ol" || type === "ul") {
      blocks.push(`<${type}>${items.map((item) => `<li>${item}</li>`).join("")}</${type}>`);
    } else if (type === "status") blocks.push(quote(items.join("<br>")));
    else if (type === "footer") blocks.push(`<footer>${items.join("<br>")}</footer>`);
    else blocks.push(`<p>${items.join("<br>")}</p>`);
  };
  const add = (type, item) => {
    if (group?.type !== type) flush();
    group ||= { type, items: [] };
    group.items.push(item);
  };
  const heading = (text) => {
    flush();
    const tag = titled ? "h4" : "h2";
    titled = true;
    blocks.push(`<${tag}>${text.replace(/<\/?b>/g, "").replace(/:$/, "")}</${tag}>`);
  };

  lines.forEach((line, index) => {
    if (!line || DIVIDER.test(line)) return flush();
    const isFirst = first;
    first = false;
    let match;
    if (line.startsWith("\u0000")) {
      flush();
      blocks.push(quote(quotes[Number(line.slice(1))].replace(/\n/g, "<br>")));
    } else if (HEADING.test(line)) heading(line);
    else if (isFirst && (match = HEADING_WITH_TEXT.exec(line))) {
      heading(match[1]);
      add("p", match[2]);
    } else if (isFirst && (match = STEP.exec(line))) {
      heading("📢 Xabar yuborish");
      add("p", `<mark><b>${match[1]}/${match[2]}-qadam</b></mark> ${match[3]}`);
    } else if (isFirst && DIVIDER.test(lines[index + 1] || "")) heading(line);
    else if (STATUS.test(line)) add("status", line);
    else if (
      isFirst && contentLines > 1 && /^\p{Extended_Pictographic}/u.test(line) &&
      plainLength(line) <= 60 && !PAIR.test(line)
    ) heading(line);
    else if (HINT.test(line)) add("footer", line);
    else if ((match = NUMBERED.exec(line))) add("ol", match[1]);
    else if ((match = BULLET.exec(line))) add("ul", match[1]);
    else if (group?.type === "ol" && /^(?:\s|<code>)/.test(line)) {
      group.items[group.items.length - 1] += `<br>${line.trim()}`;
    } else if ((match = PAIR.exec(line)) && plainLength(match[2]) <= 110) add("pair", [match[1], match[2]]);
    else if (PRIVACY.test(line)) add("footer", line);
    else add("p", line);
  });
  flush();
  return blocks.join("");
}

/**
 * reply/edit/send oddiy usullar bilan bir xil chaqiriladi. options.rich —
 * tayyor Rich HTML; berilmasa, matnning o'zidan yasaladi.
 */
function createRichPanel(bot, label = "bot") {
  async function deliver(method, target, text, options, fallback) {
    const { rich, ...plain } = options;
    try {
      return await bot.api(method, {
        ...target,
        rich_message: { html: rich || toRich(plain.parse_mode === "HTML" ? text : escapeHtml(text)) },
        premiumRich: true,
        ...(plain.emojiIds ? { emojiIds: plain.emojiIds } : {}),
        ...(plain.reply_markup ? { reply_markup: plain.reply_markup } : {}),
      });
    } catch (error) {
      if (/not modified/i.test(error.message)) return undefined;
      console.error(`${label} rich panel o'tmadi:`, error.message);
      return fallback(plain);
    }
  }

  const send = (chatId, text, options = {}) =>
    deliver("sendRichMessage", { chat_id: chatId }, text, options, (plain) => bot.sendMessage(chatId, text, plain));

  /** Kontekstning o'zi o'zgarmaydi: shu qobiqdan yuborilgan xabarlargina boyitiladi. */
  const wrap = (ctx) => new Proxy(ctx, {
    get(target, field) {
      if (field === "reply") return (text, options = {}) => send(target.chat.id, text, options);
      if (field === "edit" && target.edit) {
        return (text, options = {}) => deliver(
          "editMessageText",
          { chat_id: target.chat.id, message_id: target.message.message_id },
          text, options, (plain) => target.edit(text, plain),
        );
      }
      return Reflect.get(target, field);
    },
  });

  return { send, wrap };
}

module.exports = { createRichPanel, escapeHtml, richTable, toRich };
