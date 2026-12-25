"use strict";

/**
 * Premium (custom) emoji qatlami.
 *
 * Botlar kodida oddiy emoji yoziladi; Telegram'ga yuborishdan oldin bu modul
 * ularni bot egasi bergan custom emoji ID'lari bilan almashtiradi:
 *  - matn/caption: custom_emoji entity (yoki HTML rejimida <tg-emoji>);
 *  - inline va pastki menyu tugmalari: bosh emoji icon_custom_emoji_id ga aylanadi.
 * Ro'yxatda yo'q emoji oddiyligicha qoladi. Kalitlar U+FE0F (variation
 * selector) siz saqlanadi.
 */
const EMOJI_IDS = Object.freeze({
  "⬅": "5971875759906626201",
  "👋": "5472055112702629499",
  "➕": "5397916757333654639",
  "🤖": "5974286039718567531",
  "💰": "5393163448307705594",
  "👤": "5972291697424473566",
  "🛠": "5215392879320505675",
  "🚫": "5393391124524067990",
  "✅": "5427009714745517609",
  "⏸": "5359543311897998264",
  "🎁": "5283041113903501132",
  "💳": "5418002854793229810",
  "🗑": "5460929111591525382",
  "🛒": "5244487464524992342",
  "➖": "5301240299085906131",
  "⭐": "5393380387105827492",
  "💵": "5409048419211682843",
  "🧪": "5411512278740640309",
  "🆔": "5280783172286582731",
  "✉": "5253742260054409879",
  "❌": "5391126096211110962",
  "📢": "5972335630644943766",
  "🔎": "5258396243666681152",
  "🔓": "5974547491557744567",
  "⚠": "5974422220246621698",
  "🏠": "5416041192905265756",
  "✏": "5395444784611480792",
  "ℹ": "5974375834599825576",
  "👥": "5974040135661002415",
  "👇": "5470177992950946662",
  "📊": "5460939698685898828",
  "🔒": "5258476306152038031",
  "🔄": "5264727218734524899",
  "⏳": "5213452215527677338",
  "➡": "5972181638887513495",
  "▶": "5974561351417212974",
  "⛔": "5971877739886549978",
  "📨": "5406631276042002796",
  "🌐": "5974475701179387553",
  "🔑": "5974282663874273425",
  "💱": "5402186569006210455",
  "📈": "5244837092042750681",
  "🏦": "5264895611517300926",
  "🔵": "5231031220317484418",
  "🟢": "5393585776736889461",
  "🔴": "5393257868868744252",
  "⚪": "5228913689771411439",
  "💬": "5393314064220843793",
  "🆕": "5972306957443276463",
  "🗓": "5974359633983186708",
  "🔗": "5393243708361567810",
  "✍": "5470060791883374114",
  "👁": "5253959125838090076",
  "⚙": "5974411495713294659",
  "🖼": "5971957540378910955",
  "🎤": "5391155671355910111",
  "🎵": "5974066871832421158",
  "⚡": "5393318303353563978",
  "✋": "5972270982797204347",
  "📥": "5433811242135331842",
  "⌛": "5386367538735104399",
  "⏱": "5375376343762511772",
  "🏆": "5458798455625380487",
  "📤": "5433614747381538714",
  "📭": "5352896944496728039",
  "❓": "5436113877181941026",
  "🔔": "5974065364298898185",
  "🔕": "5971843878364388155",
  "📋": "5974423955413409429",
  "❗": "5974557361392590882",
  "📝": "5334882760735598374",
  "📦": "5258134813302332906",
  "☎": "5465169893580086142",
  "🚀": "5282783664973849242",
  "↩": "5280815414606075365",
  "🔙": "5253997076169115797",
  "🔐": "5231153283288038709",
  "👀": "5424885441100782420",
  "📚": "5373098009640836781",
  "🖨": "5386494631112353009",
  "📍": "5974418891646967544",
  "👑": "5190599708157958435",
  "🛡": "5974572161849892294",
});

const EMOJI_PATTERN =
  /(?:\p{Regional_Indicator}{2})|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu;
const TEXT_METHODS = new Set(["sendMessage", "editMessageText"]);
const CAPTION_METHODS = new Set([
  "sendPhoto", "sendDocument", "sendAudio", "sendVideo", "sendAnimation",
  "sendVoice", "editMessageCaption",
]);

const normalize = (emoji) => emoji.replace(/\uFE0F/g, "");

/*
 * Tugma ranglari (Telegram style): vazifasiga qarab avtomatik tanlanadi.
 *  danger  (qizil)  — bekor qilish, o'chirish, rad etish, ban;
 *  success (yashil) — tasdiqlash, qabul, qo'shish, to'lov, buyurtma;
 *  rangsiz          — orqaga/oldinga, sahifa raqamlari;
 *  primary (ko'k)   — qolgan barcha amal tugmalari.
 * Kodda style aniq berilgan bo'lsa, u o'zgarmaydi.
 */
const DANGER_EMOJI = new Set(["❌", "🗑", "🚫", "⛔", "🔴", "🔕", "⏸"]);
const SUCCESS_EMOJI = new Set(["✅", "➕", "💳", "💰", "🛒", "🚀", "🟢", "💵", "🎁"]);
const NEUTRAL_EMOJI = new Set(["⬅", "➡", "◀", "▶", "🔙", "↩", "⏭", "🏠"]);
const DANGER_WORDS = /\b(bekor|o['‘’ʻ]?chir|rad\b|uzish|ban\b|kick|to['‘’ʻ]?xtat|yo['‘’ʻ]?q\b|chiqish|cancel|delete|remove)/i;
const SUCCESS_WORDS = /\b(tasdiq|qabul|saqla|qo['‘’ʻ]?sh|ulash|to['‘’ʻ]?la|sotib|buyurtma|davom|yoqish|ha\b|tayyor|confirm|approve)/i;
const NEUTRAL_WORDS = /^(orqaga|ortga|bosh menyu|asosiy menyu|keyingi|oldingi|back)\b/i;
const LEADING_EMOJI =
  /^\s*((?:\p{Regional_Indicator}{2})|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*))\s*/u;

function buttonStyle(text) {
  const match = text.match(LEADING_EMOJI);
  const emoji = match ? normalize(match[1]) : "";
  const label = (match ? text.slice(match[0].length) : text).trim();
  if (!label || /^[\d\s/•.]+$/.test(label) || NEUTRAL_EMOJI.has(emoji) || NEUTRAL_WORDS.test(label)) return null;
  if (DANGER_EMOJI.has(emoji)) return "danger";
  if (SUCCESS_EMOJI.has(emoji)) return "success";
  if (DANGER_WORDS.test(label)) return "danger";
  if (SUCCESS_WORDS.test(label)) return "success";
  return "primary";
}

function colorButton(button) {
  if (!button || typeof button !== "object" || typeof button.text !== "string" || button.style) return button;
  // Ulashish/web-app/request tugmalari ham rang oladi; to'lov tugmasi (pay) Telegram tomonidan bo'yaladi.
  if (button.pay) return button;
  const style = buttonStyle(button.text);
  return style ? { ...button, style } : button;
}

/** Barcha tugmalarga vazifasiga qarab rang beradi (premiumdan mustaqil). */
function colorizeMarkup(markup) {
  if (!markup || typeof markup !== "object") return markup;
  let changed = false;
  const result = { ...markup };
  for (const field of ["inline_keyboard", "keyboard"]) {
    if (!Array.isArray(markup[field])) continue;
    result[field] = markup[field].map((row) => Array.isArray(row)
      ? row.map((button) => {
          const colored = colorButton(button);
          if (colored !== button) changed = true;
          return colored;
        })
      : row);
  }
  return changed ? result : markup;
}

function colorize(payload) {
  if (!payload || typeof payload !== "object" || !payload.reply_markup) return payload;
  const markup = colorizeMarkup(payload.reply_markup);
  return markup === payload.reply_markup ? payload : { ...payload, reply_markup: markup };
}
/** own — shu xabar uchun maxsus emojilar ({ "🤖": id }), masalan botning logotipi. */
const emojiId = (emoji, own) => own?.[normalize(emoji)] || EMOJI_IDS[normalize(emoji)] || null;

function decorateEntities(text, entities = [], own = null) {
  const taken = new Set(
    entities.filter((entity) => entity?.type === "custom_emoji").map((entity) => entity.offset),
  );
  const additions = [];
  for (const match of text.matchAll(EMOJI_PATTERN)) {
    const id = emojiId(match[0], own);
    if (!id || taken.has(match.index)) continue;
    additions.push({ type: "custom_emoji", offset: match.index, length: match[0].length, custom_emoji_id: id });
  }
  if (!additions.length) return null;
  return [...entities, ...additions].sort(
    (left, right) => left.offset - right.offset || right.length - left.length,
  );
}

function decorateHtml(html, own = null) {
  let insideEmoji = 0;
  let changed = false;
  const result = html.split(/(<[^>]*>)/).map((part) => {
    if (part.startsWith("<")) {
      if (/^<tg-emoji\b/i.test(part)) insideEmoji++;
      else if (/^<\/tg-emoji>/i.test(part)) insideEmoji = Math.max(0, insideEmoji - 1);
      return part;
    }
    if (insideEmoji) return part;
    return part.replace(EMOJI_PATTERN, (emoji) => {
      const id = emojiId(emoji, own);
      if (!id) return emoji;
      changed = true;
      return `<tg-emoji emoji-id="${id}">${emoji}</tg-emoji>`;
    });
  }).join("");
  return changed ? result : null;
}

function decorateText(payload, textField, entitiesField, own) {
  const text = payload[textField];
  if (typeof text !== "string" || !text) return payload;
  if (payload.parse_mode === "HTML") {
    const html = decorateHtml(text, own);
    return html ? { ...payload, [textField]: html } : payload;
  }
  if (payload.parse_mode) return payload; // Markdown rejimlari o'zgarmaydi.
  const entities = decorateEntities(text, Array.isArray(payload[entitiesField]) ? payload[entitiesField] : [], own);
  return entities ? { ...payload, [entitiesField]: entities } : payload;
}

/** Tugma matni bosh emojidan boshlansa, uni ikonka qiladi. */
function decorateButton(button, onReplyLabel, own) {
  if (!button || typeof button !== "object" || typeof button.text !== "string" || button.icon_custom_emoji_id) {
    return button;
  }
  const match = button.text.match(/^\s*((?:\p{Regional_Indicator}{2})|(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*))\s*/u);
  const id = match && emojiId(match[1], own);
  if (!id) return button;
  const label = button.text.slice(match[0].length).trim();
  if (!label) return button;
  onReplyLabel?.(label, button.text);
  return { ...button, text: label, icon_custom_emoji_id: id };
}

function decorateMarkup(markup, onReplyLabel, own) {
  if (!markup || typeof markup !== "object") return markup;
  let changed = false;
  const result = { ...markup };
  for (const field of ["inline_keyboard", "keyboard"]) {
    if (!Array.isArray(markup[field])) continue;
    // Pastki menyu tugmasi bosilganda Telegram yangi matnni qaytaradi —
    // asl matnni tiklash uchun label eslab qolinadi.
    const remember = field === "keyboard" ? onReplyLabel : null;
    if (field === "keyboard" && !onReplyLabel) continue;
    result[field] = markup[field].map((row) => Array.isArray(row)
      ? row.map((button) => {
          const decorated = decorateButton(button, remember, own);
          if (decorated !== button) changed = true;
          return decorated;
        })
      : row);
  }
  return changed ? result : markup;
}

/**
 * Payloadni premium emoji bilan bezaydi. O'zgarmagan bo'lsa aynan o'sha
 * obyektni qaytaradi. onReplyLabel berilmasa, pastki menyu tugmalari tegilmaydi.
 */
function decoratePayload(method, payload, { onReplyLabel, emojiIds, rich = false } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  let result = payload;
  const richHtml = rich && payload.rich_message?.html && decorateHtml(payload.rich_message.html, emojiIds);
  if (richHtml) result = { ...result, rich_message: { ...result.rich_message, html: richHtml } };
  if (TEXT_METHODS.has(method)) result = decorateText(result, "text", "entities", emojiIds);
  else if (CAPTION_METHODS.has(method)) result = decorateText(result, "caption", "caption_entities", emojiIds);
  if (result.reply_markup) {
    // Rang asl matn (emoji bilan) bo'yicha tanlanadi, keyin emoji ikonkaga aylanadi.
    const markup = decorateMarkup(colorizeMarkup(result.reply_markup), onReplyLabel, emojiIds);
    if (markup !== result.reply_markup) result = { ...result, reply_markup: markup };
  }
  return result;
}

/**
 * Telegram premium emojini rad etsa ishlatiladigan oddiy variant. Bezalmagan
 * asl payloadga qo'llanadi: tugma matnlari o'zgarmaydi, faqat custom emoji olinadi.
 */
function stripPremium(payload) {
  if (!payload || typeof payload !== "object") return payload;
  const plain = { ...payload };
  for (const field of ["entities", "caption_entities"]) {
    if (Array.isArray(plain[field])) {
      plain[field] = plain[field].filter((entity) => entity?.type !== "custom_emoji");
    }
  }
  for (const field of ["text", "caption"]) {
    if (typeof plain[field] === "string" && plain.parse_mode === "HTML") {
      plain[field] = plain[field].replace(/<tg-emoji\b[^>]*>([\s\S]*?)<\/tg-emoji>/gi, "$1");
    }
  }
  if (plain.reply_markup && typeof plain.reply_markup === "object") {
    const markup = { ...plain.reply_markup };
    for (const field of ["inline_keyboard", "keyboard"]) {
      if (!Array.isArray(markup[field])) continue;
      markup[field] = markup[field].map((row) => Array.isArray(row)
        ? row.map((button) => {
            if (!button || typeof button !== "object" || !button.icon_custom_emoji_id) return button;
            const { icon_custom_emoji_id: _icon, ...rest } = button;
            return rest;
          })
        : row);
    }
    plain.reply_markup = markup;
  }
  return plain;
}

/**
 * 400 xatosi premium emoji sababli bo'lishi mumkinmi? "message is not modified"
 * kabi xatolarda oddiy variantni yuborish xabarni oddiy emojiga o'zgartirib
 * yuborardi (matn farq qilgani uchun Telegram uni qabul qiladi) — bunday
 * xatolar premium bilan bog'liq emas.
 */
function isPremiumRejection(errorCode, description) {
  if (errorCode !== 400) return false;
  return !/not modified|not found|too old|query is|MESSAGE_ID_INVALID|chat not found|blocked|deactivated|kicked|rights|not enough|retry after/i
    .test(String(description || ""));
}

/**
 * grammY uchun API transformer: payloadni bezaydi, Telegram 400 bilan rad etsa
 * oddiy variantni yuboradi va premiumni pauseMs davomida to'xtatadi.
 */
function createPremiumTransformer({ pauseMs = 10 * 60 * 1000, onFallback } = {}) {
  let blockedUntil = 0;
  return async (previous, method, payload, signal) => {
    if (!payload) return previous(method, payload, signal);
    if (Date.now() < blockedUntil) return previous(method, colorize(stripPremium(payload)), signal);
    const decorated = decoratePayload(method, payload);
    if (decorated === payload) return previous(method, payload, signal);
    const response = await previous(method, decorated, signal);
    if (response.ok || !isPremiumRejection(response.error_code, response.description)) return response;
    const plain = await previous(method, colorize(stripPremium(payload)), signal);
    if (plain.ok) {
      blockedUntil = Date.now() + pauseMs;
      onFallback?.(response.description);
    }
    return plain;
  };
}

/** Cron Job botning logotipi: faqat shu bot xabarlarida ⏰ o'rniga chiqadi. */
const CRON_LOGO = Object.freeze({ "⏰": "5291757144440356478" });

module.exports = {
  CRON_LOGO,
  EMOJI_IDS,
  buttonStyle,
  colorize,
  createPremiumTransformer,
  decoratePayload,
  emojiId,
  isPremiumRejection,
  stripPremium,
};
