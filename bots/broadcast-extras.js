"use strict";

/**
 * Ommaviy xabarga qo'shimcha: matndagi o'zgaruvchilar ({ism}, {username}, {kun})
 * va vazifali tugmalar. Yuborish sikli admin-panel.js da qoladi, bu modul faqat
 * har bir foydalanuvchi uchun xabarni tayyorlaydi va tugma bosilganda ishlaydi.
 *
 * Formatlash HTML bilan emas, Telegram entity'lari bilan saqlanadi: ismdagi
 * < > & * _ kabi belgilar hech qachon format deb o'qilmaydi.
 */
const crypto = require("node:crypto");
const { escapeHtml } = require("./rich-panel");

const VARIABLES = Object.freeze({
  ism: "foydalanuvchining ismi",
  username: "username'i, @ bilan",
  kun: "oxirgi faolligidan beri o'tgan kunlar",
});
const TOKEN = /\{[ \t]*([\p{L}_][\p{L}\p{N}_'’‘ʻ]{0,31})[ \t]*(?:\|([^{}]*))?\}/dgu;
const TEXT_LIMIT = 4096;
const CAPTION_LIMIT = 1024;
const LABEL_LIMIT = 64;
const PROMPT_LIMIT = 3000;
const MAX_BUTTONS = 80; // Telegram bitta xabarda 100 tagacha tugma beradi, muharrir tugmalari ham shunga kiradi
const MAX_IN_ROW = 8;
const DAY_MS = 86_400_000;

const TYPES = Object.freeze({
  url: "🔗 Havola",
  reply: "💬 Javob xabari",
  ai: "🤖 AI vazifa",
  section: "⚙️ Bot bo'limi",
  poll: "📊 So'rovnoma",
});
const STYLES = Object.freeze({ primary: "Ko'k", success: "Yashil", danger: "Qizil", default: "Standart" });

/* ---------- O'zgaruvchilar ---------- */
function findTokens(text) {
  return [...String(text || "").matchAll(TOKEN)].map((match) => {
    const name = match[1].toLowerCase();
    let fallback = null;
    if (match[2]?.trim()) {
      const start = match.indices[2][0] + match[2].length - match[2].trimStart().length;
      fallback = { start, end: start + match[2].trim().length };
    }
    return {
      name, fallback, raw: match[0], known: Object.hasOwn(VARIABLES, name),
      start: match.index, end: match.index + match[0].length,
    };
  });
}
const hasVariables = (text) => findTokens(text).some((token) => token.known);
const unknownVariables = (text) => findTokens(text).filter((token) => !token.known).map((token) => token.raw);

/** Qiymat ham, zaxira ham yo'q: ortiqcha bo'shliq va vergul ham olinadi ("Salom, {ism}!" -> "Salom!"). */
function emptyRange(text, token, from) {
  let { start, end } = token;
  if (start > from && text[start - 1] === "@") start--;
  if (start === 0 || text[start - 1] === "\n") {
    end += /^[,!]?[ \t]+/.exec(text.slice(end))?.[0].length || 0;
  } else {
    const next = text[end];
    const gap = next === " " || next === "\t" ? /[ \t]+$/
      : next === undefined || /[\n.,!?;:)]/.test(next) ? /,?[ \t]+$/ : null;
    start -= gap?.exec(text.slice(from, start))?.[0].length || 0;
  }
  return { start, end };
}

/** O'zgaruvchilarni qiymatga almashtiradi va entity'larni yangi joyiga suradi. */
function render(source, entities, values) {
  const text = String(source || "");
  const edits = [];
  let result = "";
  let last = 0;
  for (const token of findTokens(text)) {
    if (!token.known) continue;
    let { start, end } = token;
    let value = String(values[token.name] ?? "");
    let copiedFrom = null;
    if (value) {
      // "@{username}" va "t.me/{username}" ichida @ ikki marta chiqmasin.
      if (token.name === "username" && /[@/]/.test(text[start - 1] || "")) value = value.replace(/^@/, "");
    } else if (token.fallback) {
      value = text.slice(token.fallback.start, token.fallback.end);
      copiedFrom = token.fallback.start;
    } else {
      ({ start, end } = emptyRange(text, token, last));
    }
    result += text.slice(last, start);
    edits.push({ start, end, at: result.length, size: value.length, copiedFrom });
    result += value;
    last = end;
  }
  result += text.slice(last);

  const move = (position, isEnd) => {
    let shift = 0;
    for (const edit of edits) {
      if (position <= edit.start) break;
      if (position < edit.end) {
        if (edit.copiedFrom === null) return edit.at + (isEnd ? edit.size : 0);
        return edit.at + Math.min(edit.size, Math.max(0, position - edit.copiedFrom));
      }
      shift = edit.at + edit.size - edit.end;
    }
    return position + shift;
  };
  const moved = (entities || []).flatMap((entity) => {
    const entityEnd = entity.offset + entity.length;
    // Zaxira matndagi premium emoji haqiqiy ism ustiga tushib qolmasin.
    if (entity.type === "custom_emoji" && edits.some((edit) =>
      edit.copiedFrom === null && entity.offset < edit.end && entityEnd > edit.start)) return [];
    const offset = move(entity.offset, false);
    const length = move(entityEnd, true) - offset;
    return length > 0 ? [{ ...entity, offset, length }] : [];
  });
  return { text: result, entities: moved };
}

/** Ko'rinmas belgilardan iborat ism "ismi yo'q" hisoblanadi. */
function cleanName(name) {
  const text = String(name ?? "").replace(/[\u202A-\u202E\u2066-\u2069]/g, "").replace(/\s+/g, " ").trim();
  return text.replace(/[\p{C}\p{Z}\u115F\u1160\u2800\u3164\uFFA0]/gu, "") ? text.slice(0, 64) : "";
}

function toValues({ firstName, username, lastActiveAt }, now = Date.now()) {
  const last = lastActiveAt ? new Date(lastActiveAt).getTime() : NaN;
  return {
    ism: cleanName(firstName),
    username: username ? `@${username}` : "",
    kun: Number.isFinite(last) ? String(Math.max(0, Math.floor((now - last) / DAY_MS))) : "",
  };
}
const valuesOf = (from) => toValues({ firstName: from.first_name, username: from.username, lastActiveAt: new Date() });

/** Eng uzun ism qo'yilganda ham matn Telegram chegarasidan oshmasligi kerak. */
function longestLength(text) {
  const longest = { ism: "x".repeat(64), username: "x".repeat(33), kun: "99999" };
  return Math.max(render(text, [], longest).text.length, render(text, [], {}).text.length);
}

/* ---------- Xabar va tugmalar ---------- */
const newId = () => crypto.randomBytes(6).toString("hex");

/** Admin xabaridan yuborish uchun kerakli qismini oladi. */
function readMessage(message) {
  const isText = typeof message.text === "string";
  return {
    id: message.message_id,
    isText,
    text: (isText ? message.text : message.caption) || "",
    entities: (isText ? message.entities : message.caption_entities) || [],
    ...(message.link_preview_options ? { linkPreview: message.link_preview_options } : {}),
    ...(message.show_caption_above_media ? { captionAbove: true } : {}),
  };
}

/** Media va matn bitta xabar bo'ladi: matn medianing ostiga yoziladi. Yangi media eskisining o'rnini oladi. */
function joinMessage(media, message) {
  return media && message.isText
    ? { ...media, text: message.text, entities: message.entities, newCaption: true }
    : message;
}

function lengthProblem(message) {
  const limit = message.isText ? TEXT_LIMIT : CAPTION_LIMIT;
  if (message.newCaption && longestLength(message.text) > limit) {
    return `Media ostiga ${limit} belgigacha matn sig'adi (ismlar bilan birga), sizniki ${longestLength(message.text)} ta. ` +
      "Qisqartirib qayta yuboring yoki xabarni mediasiz yuboring.";
  }
  if (!hasVariables(message.text)) return "";
  return longestLength(message.text) > limit
    ? `Matn juda uzun: ismlar qo'yilgach ${limit} belgidan oshib ketishi mumkin. Qisqartirib qayta yuboring.`
    : "";
}

function normalizeUrl(input) {
  let value = String(input || "").trim();
  if (/^@\w{4,32}$/.test(value)) value = `https://t.me/${value.slice(1)}`;
  else if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) value = `https://${value}`;
  if (/\s/.test(value)) return "";
  try {
    const { protocol, hostname } = new URL(value);
    if (protocol === "tg:") return value;
    return ["http:", "https:"].includes(protocol) && /[^.]\.[^.]/.test(hostname) ? value : "";
  } catch {
    return "";
  }
}

function locate(draft, id) {
  for (const [row, buttons] of draft.rows.entries()) {
    const column = buttons.findIndex((button) => button.id === id);
    if (column >= 0) return { row, column, button: buttons[column] };
  }
  return null;
}

/** Tugma uchun hozir mumkin bo'lgan ko'chirishlar. */
function possibleMoves(draft, { row, column }) {
  const { rows } = draft;
  return [
    column > 0 && ["left", "⬅️ Chapga"],
    column < rows[row].length - 1 && ["right", "➡️ O'ngga"],
    row > 0 && ["up", "🔼 Qatorni yuqoriga"],
    row < rows.length - 1 && ["down", "🔽 Qatorni pastga"],
    rows[row].length > 1 && ["newrow", "Yangi qatorga"],
    row > 0 && rows[row - 1].length < MAX_IN_ROW && ["beside", "Yuqoridagining yoniga"],
  ].filter(Boolean);
}

function moveButton(draft, id, direction) {
  const place = locate(draft, id);
  if (!place || !possibleMoves(draft, place).some(([name]) => name === direction)) return;
  const { rows } = draft;
  const { row, column, button } = place;
  const swap = (list, a, b) => { [list[a], list[b]] = [list[b], list[a]]; };
  if (direction === "left") swap(rows[row], column, column - 1);
  else if (direction === "right") swap(rows[row], column, column + 1);
  else if (direction === "up") swap(rows, row, row - 1);
  else if (direction === "down") swap(rows, row, row + 1);
  else {
    rows[row].splice(column, 1);
    if (direction === "newrow") rows.splice(row + 1, 0, [button]);
    else rows[row - 1].push(button);
    draft.rows = rows.filter((buttons) => buttons.length);
  }
}

const styleOf = (button) => (button.style && button.style !== "default" ? { style: button.style } : {});

function keyboard(draft, values) {
  return draft.rows.map((row) => row.map((button) => ({
    text: render(button.text, [], values).text.trim().slice(0, LABEL_LIMIT) || "👉",
    ...(button.type === "url" ? { url: button.url } : { callback_data: `bx:${button.id}` }),
    ...styleOf(button),
  })));
}

/** tools — botning o'zi beradigan imkoniyatlar: sections, openSection, startTask, hasTask. */
function createBroadcastExtras(bot, { doc, AiUsers, Buttons, Answers, tools }) {
  const html = (inline_keyboard) => ({
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...(inline_keyboard ? { reply_markup: { inline_keyboard } } : {}),
  });
  const backRow = [{ text: "⬅️ Orqaga", callback_data: "admin:bx:panel" }];
  const code = (value) => `<code>${escapeHtml(value)}</code>`;

  const variablesHelp =
    "Matnga qo'yish mumkin:\n" +
    Object.entries(VARIABLES).map(([name, about]) => `• ${code(`{${name}}`)} ${escapeHtml(about)}`).join("\n") +
    `\n\nMa'lumot bo'lmasa chiqadigan zaxira matn: ${code("{ism|do'stim}")}`;

  const newDraft = () => ({
    id: newId(), mediaMessageId: null, textMessageId: null, buttons: [], style: "default",
    media: null, text: null, rows: [], input: null,
  });

  /** Shunday xabar har bir foydalanuvchiga alohida tayyorlanadi, qolgani avvalgidek nusxalanadi. */
  const isPersonal = (draft) => Boolean(
    draft.rows?.length || draft.text?.newCaption || hasVariables(draft.text?.text),
  );

  async function valuesFor(subscriber) {
    if (subscriber.lastActiveAt) return toValues(subscriber);
    // Faollik vaqti yozila boshlashidan oldingi obunachi: AI suhbati bazasidagi ma'lumot olinadi.
    const user = await AiUsers.findOne({ _id: subscriber.userId }).catch((error) => {
      console.error(`@${doc.username} foydalanuvchi ma'lumoti o'qilmadi:`, error.message);
      return null;
    });
    return toValues({
      firstName: user?.firstName,
      username: user?.username,
      lastActiveAt: user?.lastAt || user?.firstAt || subscriber.createdAt,
    });
  }

  /** Matn (yoki ostida matni bor media) keldi. Muammo bo'lsa matnini qaytaradi va hech narsani o'zgartirmaydi. */
  function setText(draft, message) {
    const joined = joinMessage(draft.media, message);
    const problem = lengthProblem(joined);
    if (problem) return problem;
    if (!message.isText) draft.media = message;
    draft.text = joined;
    draft.textMessageId = joined.id;
    return "";
  }

  /** send(method, payload) — qayta urinish yuborish siklining o'zida. */
  async function deliver(send, chatId, draft, values) {
    const message = draft.text;
    const markup = draft.rows.length ? { reply_markup: { inline_keyboard: keyboard(draft, values) } } : {};
    const personal = hasVariables(message.text);
    if (message.isText && (personal || draft.rows.length)) {
      await send("sendMessage", {
        chat_id: chatId,
        ...render(message.text, message.entities, values),
        ...(message.linkPreview ? { link_preview_options: message.linkPreview } : {}),
        keepText: true,
        ...markup,
      });
      return;
    }
    const caption = personal || message.newCaption ? render(message.text, message.entities, values) : null;
    await send("copyMessage", {
      chat_id: chatId,
      from_chat_id: doc.ownerId,
      message_id: message.id,
      ...(caption ? {
        caption: caption.text,
        caption_entities: caption.entities,
        ...(message.captionAbove ? { show_caption_above_media: true } : {}),
      } : {}),
      ...markup,
    });
  }

  async function saveButtons(draft, sent) {
    for (const { id, ...button } of draft.rows.flat()) {
      await Buttons.updateOne(
        { _id: id },
        { $set: { ...button, broadcastId: draft.id, sent, savedAt: new Date() } },
        { upsert: true },
      );
    }
  }

  /* ---------- Muharrir ---------- */
  function warnings(draft) {
    const texts = [draft.text?.text];
    for (const button of draft.rows.flat()) texts.push(button.text, button.content?.text);
    const unknown = [...new Set(texts.flatMap(unknownVariables))];
    return unknown.length
      ? `⚠️ Noma'lum o'zgaruvchi: ${unknown.map(code).join(", ")}. Shu holicha qolsa, foydalanuvchiga aynan shunday ko'rinadi.\n` +
        `Mavjudlari: ${Object.keys(VARIABLES).map((name) => code(`{${name}}`)).join(", ")}`
      : "";
  }

  function aboutButton(button) {
    if (button.type === "url") return `${TYPES.url}: ${escapeHtml(button.url)}`;
    if (button.type === "section") {
      const section = tools.sections().find(({ name }) => name === button.section);
      return `${TYPES.section}: ${escapeHtml(section?.label || button.section)}`;
    }
    return TYPES[button.type];
  }

  function panel(draft, note = "") {
    const buttons = draft.rows.flat();
    const warning = warnings(draft);
    return [
      "📢 <b>Xabar tayyor</b>\n\n" +
        (note ? `${note}\n\n` : "") +
        (warning ? `${warning}\n\n` : "") +
        (buttons.length
          ? `Tugmalar:\n${buttons.map((button, index) => `${index + 1}. <b>${escapeHtml(button.text)}</b> (${aboutButton(button)})`).join("\n")}\n\n` +
            "Tahrirlash, o'chirish yoki joyini almashtirish uchun tugmaning ustiga bosing."
          : "Tugma qo'shish shart emas, shundayligicha ham yuborsa bo'ladi."),
      html([
        ...draft.rows.map((row) => row.map((button) => ({
          text: button.text, callback_data: `admin:bx:b:${button.id}`, ...styleOf(button),
        }))),
        [{ text: "➕ Tugma qo'shish", callback_data: "admin:bx:add" }, { text: "👁 Ko'rish", callback_data: "admin:bx:view" }],
        [{ text: "✏️ Matnni almashtirish", callback_data: "admin:bx:text" }],
        [{ text: "✅ Davom etish", callback_data: "admin:bx:next" }],
        [{ text: "❌ Bekor qilish", callback_data: "admin:broadcast:cancel" }],
      ]),
    ];
  }

  function buttonPanel(draft, place) {
    const { button } = place;
    const act = (text, action, extra = "") => ({ text, callback_data: `admin:bx:${action}:${button.id}${extra}` });
    const moves = possibleMoves(draft, place).map(([name, text]) => act(text, "mv", `:${name}`));
    const moveRows = [];
    for (let index = 0; index < moves.length; index += 2) moveRows.push(moves.slice(index, index + 2));
    const content = button.content?.text;
    return [
      `🔘 <b>${escapeHtml(button.text)}</b>\n\nVazifasi: ${aboutButton(button)}` +
        (content ? `\n\n${button.type === "ai" ? "Savol" : "Matn"}:\n<blockquote>${escapeHtml(content.slice(0, 1000))}</blockquote>` : "") +
        (button.prompt ? `\n\nYashirin ko'rsatma:\n<blockquote>${escapeHtml(button.prompt.slice(0, 1000))}</blockquote>` : ""),
      html([
        [act("✏️ Nomi", "ren"), act("🔄 Vazifasi", "fn")],
        ...moveRows,
        Object.entries(STYLES).map(([style, text]) => ({
          ...act(`${(button.style || "default") === style ? "• " : ""}${text}`, "c", `:${style}`),
          ...styleOf({ style }),
        })),
        [act("🗑 O'chirish", "del")],
        backRow,
      ]),
    ];
  }

  const typePanel = (button) => [
    `<b>${escapeHtml(button.text)}</b> tugmasi bosilganda nima bo'lsin?\n\n` +
      "• 🔗 Havola: sayt yoki kanalni ochadi\n" +
      "• 💬 Javob xabari: siz yozgan matnni yuboradi\n" +
      "• 🤖 AI vazifa: savol beradi, javobini AI siz yozgan ko'rsatma bo'yicha ishlaydi\n" +
      "• ⚙️ Bot bo'limi: botdagi bo'limni ochadi\n" +
      "• 📊 So'rovnoma: bosgan odamning javobi yoziladi, tugma nomi javob varianti bo'ladi",
    html([
      ...Object.entries(TYPES).map(([type, text]) => [{ text, callback_data: `admin:bx:type:${type}` }]),
      backRow,
    ]),
  ];

  const ask = (text) => [text, html([backRow])];
  const QUESTIONS = {
    name: ask("Tugmaning nomini yozing (64 belgigacha).\nMasalan: 🎁 Bonusni olish"),
    url: ask("🔗 Havolani yuboring.\nMasalan: https://sayt.uz yoki @kanal"),
    reply: ask(`💬 Tugma bosilganda yuboriladigan matnni yozing.\n\n${variablesHelp}`),
    question: ask(`🤖 1-qadam. Foydalanuvchiga beriladigan savolni yozing.\nMasalan: Qaysi fandan yordam kerak?\n\n${variablesHelp}`),
    prompt: ask(
      "🤖 2-qadam. AI uchun yashirin ko'rsatmani yozing. Foydalanuvchi uni ko'rmaydi.\n" +
        "Masalan: Foydalanuvchi aytgan fandan 5 ta qiziqarli test tuzib ber.",
    ),
  };

  function commit(draft, button) {
    const place = locate(draft, button.id);
    if (place) draft.rows[place.row][place.column] = button;
    else draft.rows.push([button]);
    draft.input = null;
    return panel(draft, place ? "✅ Tugma yangilandi." : "✅ Tugma qo'shildi.");
  }

  /** Admin yozgan matn: tugma nomi, havolasi, javobi va hokazo. */
  async function handleInput(ctx, draft) {
    const { input } = draft;
    const message = readMessage(ctx.message);
    // "AI Plus" kabi pastki menyu nomi buyruqqa aylantirilgan bo'lsa, asl yozuvi olinadi.
    const text = message.isText ? String(ctx.rawText || message.text).trim() : "";
    if (!input) {
      const quick = /^(.+?)\s*\|\s*(https?:\/\/\S+)$/i.exec(text);
      if (quick && normalizeUrl(quick[2]) && draft.rows.flat().length < MAX_BUTTONS) {
        return ctx.reply(...commit(draft, { id: newId(), text: quick[1].slice(0, LABEL_LIMIT), type: "url", url: quick[2] }));
      }
      return ctx.reply(...panel(draft, "Quyidagi tugmalardan birini tanlang."));
    }
    if (input.step === "type") return ctx.reply(...typePanel(input.button));
    if (!text) return ctx.reply(...ask("Iltimos, matn yuboring."));

    if (input.step === "name") {
      const label = text.replace(/\s+/g, " ");
      if (label.length > LABEL_LIMIT) return ctx.reply(...ask(`Nom ${LABEL_LIMIT} belgidan oshmasin. Qisqaroq yozing.`));
      if (input.button) return ctx.reply(...commit(draft, { ...input.button, text: label }));
      draft.input = { step: "type", button: { id: newId(), text: label } };
      return ctx.reply(...typePanel(draft.input.button));
    }
    const { button } = input;
    if (input.step === "url") {
      const url = normalizeUrl(text);
      if (!url) return ctx.reply(...ask("Bu havolaga o'xshamaydi. Masalan: https://sayt.uz yoki @kanal"));
      return ctx.reply(...commit(draft, { ...button, type: "url", url }));
    }
    if (input.step === "prompt") {
      if (text.length > PROMPT_LIMIT) return ctx.reply(...ask(`Ko'rsatma ${PROMPT_LIMIT} belgidan oshmasin.`));
      return ctx.reply(...commit(draft, { ...button, prompt: text }));
    }
    const problem = lengthProblem(message);
    if (problem) return ctx.reply(...ask(problem));
    const content = { text: message.text, entities: message.entities };
    if (input.step === "reply") return ctx.reply(...commit(draft, { ...button, type: "reply", content }));
    draft.input = { step: "prompt", button: { ...button, type: "ai", content } };
    return ctx.reply(...QUESTIONS.prompt);
  }

  /** Xabarni admin o'ziga, haqiqiy tugmalari bilan yuboradi. */
  async function preview(ctx, draft) {
    try {
      await saveButtons(draft, false);
      await deliver((method, payload) => bot.api(method, payload), doc.ownerId, draft, valuesOf(ctx.from));
      return true;
    } catch (error) {
      console.error(`@${doc.username} xabar ko'rinishi yuborilmadi:`, error.message);
      await ctx.reply(...panel(draft, `❌ Xabarni ko'rsatib bo'lmadi: ${escapeHtml(error.message)}`));
      return false;
    }
  }

  /** Muharrir tugmasi bosildi. Admin panelning keyingi holatini qaytaradi. */
  async function handleAction(ctx, draft, action, arg, value) {
    const editing = "broadcast-buttons";
    const place = arg ? locate(draft, arg) : null;
    const { input } = draft;
    if (action !== "type" && action !== "sec") draft.input = null;
    switch (action) {
      case "add":
        if (draft.rows.flat().length >= MAX_BUTTONS) {
          await ctx.edit(...panel(draft, `⚠️ Bitta xabarga ${MAX_BUTTONS} tagacha tugma sig'adi.`));
          return editing;
        }
        draft.input = { step: "name" };
        await ctx.edit(...QUESTIONS.name);
        return editing;
      case "type": {
        if (!input?.button || !Object.hasOwn(TYPES, arg)) break;
        const { id, text, style } = input.button;
        const button = { id, text, ...(style ? { style } : {}) };
        if (arg === "poll") {
          await ctx.edit(...commit(draft, { ...button, type: "poll" }));
        } else if (arg === "section") {
          draft.input = { step: "type", button };
          await ctx.edit("⚙️ Qaysi bo'lim ochilsin?", html([
            ...tools.sections().map(({ name, label }) => [{ text: label, callback_data: `admin:bx:sec:${name}` }]),
            backRow,
          ]));
        } else {
          const step = arg === "ai" ? "question" : arg;
          draft.input = { step, button };
          await ctx.edit(...QUESTIONS[step]);
        }
        return editing;
      }
      case "sec":
        if (!input?.button || !tools.sections().some(({ name }) => name === arg)) break;
        await ctx.edit(...commit(draft, { ...input.button, type: "section", section: arg }));
        return editing;
      case "b":
      case "mv":
      case "c":
        if (!place) break;
        if (action === "mv") moveButton(draft, arg, value);
        if (action === "c" && Object.hasOwn(STYLES, value)) place.button.style = value;
        await ctx.edit(...(action === "mv" ? panel(draft, "✅ Tugma joyi o'zgardi.") : buttonPanel(draft, place)));
        return editing;
      case "ren":
        if (!place) break;
        draft.input = { step: "name", button: place.button };
        await ctx.edit(...QUESTIONS.name);
        return editing;
      case "fn":
        if (!place) break;
        draft.input = { step: "type", button: place.button };
        await ctx.edit(...typePanel(place.button));
        return editing;
      case "del":
        if (!place) break;
        draft.rows[place.row].splice(place.column, 1);
        draft.rows = draft.rows.filter((row) => row.length);
        await ctx.edit(...panel(draft, "🗑 Tugma o'chirildi."));
        return editing;
      case "text":
        await ctx.edit(`✏️ Yangi matnni yuboring, media va tugmalar saqlanadi.\n\n${variablesHelp}`, html([backRow]));
        return "broadcast-text";
      case "view":
        if (await preview(ctx, draft)) await ctx.reply(...panel(draft));
        return editing;
      case "next": {
        if (!await preview(ctx, draft)) return editing;
        const warning = warnings(draft);
        await ctx.reply(
          "👆 Xabar shunday ko'rinadi. Har kimga o'zining ismi qo'yiladi, tugmalarni bosib sinab ko'rishingiz mumkin.\n\n" +
            (warning ? `${warning}\n\n` : "") +
            "Barchaga yuborilsinmi?",
          html([
            [{ text: "✅ Ha, barchaga yuborish", callback_data: "admin:broadcast:send" }],
            [{ text: "✏️ Tahrirlash", callback_data: "admin:bx:panel" }],
            [{ text: "❌ Bekor qilish", callback_data: "admin:broadcast:cancel" }],
          ]),
        );
        return "broadcast-preview";
      }
      default:
    }
    draft.input = null;
    await ctx.edit(...panel(draft));
    return editing;
  }

  /* ---------- So'rovnoma natijasi ---------- */
  const resultsMarkup = (draft) => (draft.rows?.flat().some((button) => button.type === "poll")
    ? { reply_markup: { inline_keyboard: [[{ text: "📊 So'rovnoma natijasi", callback_data: `admin:bx:res:${draft.id}` }]] } }
    : {});

  async function resultsPanel(broadcastId) {
    const options = await Buttons.find({ broadcastId, type: "poll" }).toArray();
    const rows = await Promise.all(options.map(async (button) => ({
      text: button.text, count: await Answers.countDocuments({ buttonId: button._id }),
    })));
    const total = rows.reduce((sum, row) => sum + row.count, 0);
    rows.sort((left, right) => right.count - left.count);
    return [
      `📊 <b>So'rovnoma natijasi</b>\n\nJami javob: <b>${total}</b>\n\n` +
        rows.map(({ text, count }, index) =>
          `${index + 1}. ${escapeHtml(text)}: <b>${count}</b> (${total ? Math.round(count / total * 100) : 0}%)`).join("\n"),
      html([[{ text: "🔄 Yangilash", callback_data: `admin:bx:res:${broadcastId}` }]]),
    ];
  }

  /* ---------- Foydalanuvchi tugmani bosdi ---------- */
  async function answerPoll(ctx, button) {
    if (!button.sent) {
      await ctx.reply("✅ Rahmat! Javobingiz qabul qilindi.\n\nBu sinov: xabar hali yuborilmagani uchun javob hisobga olinmadi.");
      return;
    }
    // Bitta odam bitta xabardagi so'rovnomaga bitta javob beradi, fikrini o'zgartirsa oxirgisi qoladi.
    const _id = `${button.broadcastId}:${ctx.from.id}`;
    const previous = await Answers.findOne({ _id });
    if (previous?.buttonId === button._id) {
      await ctx.reply("Bu javobingiz allaqachon qabul qilingan, rahmat!");
      return;
    }
    await Answers.updateOne({ _id }, {
      $set: {
        broadcastId: button.broadcastId, buttonId: button._id, answer: button.text,
        userId: ctx.from.id, answeredAt: new Date(),
      },
    }, { upsert: true });
    await ctx.reply(previous ? "✅ Rahmat! Javobingiz yangilandi." : "✅ Rahmat! Javobingiz qabul qilindi.");
  }

  // Telegram'ga "bosildi" javobi ai-chat.js dagi birinchi middleware'da, bazaga murojaatdan oldin beriladi.
  bot.onCallbackData(/^bx:([\w-]+)$/, async (ctx, match) => {
    if (ctx.chat?.type !== "private") return;
    try {
      const button = await Buttons.findOne({ _id: match[1] });
      const content = button?.content && render(button.content.text, button.content.entities, valuesOf(ctx.from));
      if (button?.type === "reply") await ctx.reply(content.text, { entities: content.entities, keepText: true });
      else if (button?.type === "ai") {
        await tools.startTask(ctx, { question: content.text, prompt: button.prompt });
        await ctx.reply(content.text, { entities: content.entities, keepText: true });
      } else if (button?.type === "poll") await answerPoll(ctx, button);
      else if (button?.type !== "section" || !await tools.openSection(ctx, button.section)) {
        await ctx.reply("Bu tugma endi ishlamaydi. /start ni bosing.");
      }
    } catch (error) {
      console.error(`@${doc.username} xabar tugmasi ishlamadi:`, error.message);
      await ctx.reply("❌ Xatolik yuz berdi. Tugmani birozdan keyin qayta bosing.").catch(() => {});
    }
  });

  return {
    deliver, handleAction, handleInput, isPersonal, newDraft, panel, resultsMarkup, resultsPanel, saveButtons, setText, valuesFor,
    variablesHelp, hasTask: tools.hasTask,
  };
}

module.exports = {
  createBroadcastExtras, hasVariables, lengthProblem, normalizeUrl, readMessage, render, toValues, unknownVariables,
};
