"use strict";

/** Gemini kalitlari va savol yaratish: har savol ikkinchi so'rovda qayta yechib tekshiriladi. */

const crypto = require("node:crypto");
const { geminiRequest, keyHash, maskKey } = require("../ai-chat");
const { SUBJECTS, answerIsWrong, mathSigns } = require("./questions");

const MODEL = "gemini-3.5-flash-lite";
const BATCH_SIZE = 30;
const TOPICS_PER_BATCH = 5;
const MAX_KEY_ATTEMPTS = 5;
const MAX_TEXT = 250;
const MAX_OPTION = 40;
const RATE_COOLDOWN_MS = 60_000;
const SERVER_COOLDOWN_MS = 30_000;

const TOPICS = {
  math: {
    1: ["20 ichida qo'shish", "20 ichida ayirish", "sonlarni taqqoslash", "bir amalli hayotiy masala", "geometrik shakllar", "sonlar qatori", "o'nlik va birlik", "yaxlit o'nliklar", "pul bilan sodda masala"],
    2: ["100 ichida qo'shish", "100 ichida ayirish", "ko'paytirish jadvali", "bo'lish jadvali", "uzunlik birliklari", "vaqt birliklari", "ikki amalli hayotiy masala", "perimetr", "noma'lum sonni topish"],
    3: ["1000 ichida qo'shish va ayirish", "jadvaldan tashqari ko'paytirish", "bo'lish", "qoldiqli bo'lish", "to'g'ri to'rtburchak yuzi", "perimetr", "massa birliklari", "sonning ulushi", "narx va miqdorga oid masala", "amallar tartibi"],
    4: ["ko'p xonali sonlarni qo'shish va ayirish", "ko'p xonali ko'paytirish", "ko'p xonali bo'lish", "tezlik, vaqt, masofa", "kasrlar", "yuza va perimetr", "o'lchov birliklarini almashtirish", "tenglama", "yaxlitlash", "ko'p amalli hayotiy masala"],
  },
  english: {
    1: ["colours", "numbers 1-10", "animals", "family", "greetings", "school things", "toys", "food", "body parts"],
    2: ["verb to be", "have got", "can / can't", "clothes", "rooms of the house", "days of the week", "numbers 11-20", "in, on, under", "plural nouns", "opposites"],
    3: ["present simple", "there is / there are", "telling the time", "months and seasons", "weather", "jobs", "his / her / my", "irregular plurals", "daily routine", "places in town"],
    4: ["past simple", "comparatives and superlatives", "present continuous", "be going to", "much / many / some / any", "question words", "must / mustn't", "travel", "prepositions of time", "health and food"],
  },
  uzbek: {
    1: ["bo'g'in", "unli va undosh harflar", "gap oxiridagi tinish belgilari", "bosh harf bilan yozish", "kim? va nima? so'roqlari", "zid ma'noli so'zlar", "so'z ma'nosi", "sodda topishmoq", "odob so'zlari"],
    2: ["shaxs-narsa bildirgan so'zlar", "harakat bildirgan so'zlar", "belgi bildirgan so'zlar", "bo'g'in ko'chirish", "darak, so'roq, buyruq gap", "ma'nodosh so'zlar", "zid ma'noli so'zlar", "imlo", "maqol ma'nosi", "topishmoq"],
    3: ["ot", "sifat", "fe'l", "son", "o'zak va qo'shimcha", "o'zakdosh so'zlar", "ega va kesim", "atoqli va turdosh ot", "fe'l zamonlari", "imlo", "ma'nodosh so'zlar"],
    4: ["kelishiklar", "egalik qo'shimchalari", "kishilik olmoshlari", "sanoq va tartib son", "fe'l zamonlari", "bo'lishli va bo'lishsiz fe'l", "uyushiq bo'laklar", "undalma", "ibora va maqol", "imlo", "ikkinchi darajali bo'laklar"],
  },
};

const QUESTION_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: {
      question: { type: "STRING" },
      correct: { type: "STRING" },
      wrong: { type: "ARRAY", items: { type: "STRING" }, minItems: 3, maxItems: 3 },
    },
    required: ["question", "correct", "wrong"],
  },
};
const ANSWER_SCHEMA = {
  type: "ARRAY",
  items: {
    type: "OBJECT",
    properties: { number: { type: "INTEGER" }, option: { type: "INTEGER" } },
    required: ["number", "option"],
  },
};

const pick = (items, count) => {
  const rest = [...items];
  return Array.from({ length: Math.min(count, rest.length) }, () => rest.splice(crypto.randomInt(rest.length), 1)[0]);
};

function questionPrompt(grade, subject, avoid) {
  return (
    `O'zbekiston maktabining ${grade}-sinf o'quvchilari (${grade + 6}-${grade + 7} yosh) uchun ` +
    `"${SUBJECTS[subject].label}" fanidan ${BATCH_SIZE} ta yangi test savoli tuz.\n\n` +
    `Mavzular (teng taqsimla): ${pick(TOPICS[subject][grade], TOPICS_PER_BATCH).join("; ")}.\n\n` +
    "Qoidalar:\n" +
    "- Savol o'zbek tilida, lotin yozuvida, sodda va savodli bo'lsin" +
    (subject === "english" ? "; tekshirilayotgan so'z va gaplar ingliz tilida bo'lsin" : "") + ".\n" +
    "- Bitta aniq to'g'ri javob va 3 ta aniq noto'g'ri javob ber. Ikki xil talqin qilinadigan savol yozma.\n" +
    `- Har javob ${MAX_OPTION - 10} belgidan, savol 200 belgidan oshmasin. Javob oldiga A), B) qo'yma.\n` +
    "- Savol matnida javob aytilmasin. Rasm, jadval yoki tashqi matnga tayanma.\n" +
    "- Alifbodagi harflar soni, harf birikmalari va siyosat haqida so'rama.\n" +
    (subject === "math"
      ? "- Sof misolni «12 + 7 = ?» ko'rinishida yoz, ko'paytirish ×, bo'lish : bilan. Yarmidan ko'pi turli ism, buyum va sonli hayotiy masala bo'lsin. Har javobni hisoblab tekshir.\n"
      : "- Savollar bir-biridan so'zi va mazmuni bilan farq qilsin.\n") +
    (avoid.length ? `\nQuyidagi savollarni takrorlama va ularga juda o'xshatma:\n${avoid.map((text) => `- ${text.replace(/\s+/g, " ")}`).join("\n")}` : "")
  );
}

function readQuestions(items, subject) {
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const clean = (value) => {
      const text = String(value ?? "").replace(/[ʻʼ‘’`]/g, "'").trim();
      return subject === "math" ? mathSigns(text) : text;
    };
    const text = clean(item?.question);
    const options = [item?.correct, ...(Array.isArray(item?.wrong) ? item.wrong : [])]
      .map((option) => clean(option).replace(/\s+/g, " "));
    const valid = text && text.length <= MAX_TEXT && options.length === 4 &&
      options.every((option) => option && option.length <= MAX_OPTION) &&
      new Set(options.map((option) => option.toLowerCase())).size === 4 &&
      !(subject === "math" && answerIsWrong(text, options[0]));
    return valid ? [{ text, options }] : [];
  });
}

function createGemini({ AiKeys, encryptSecret, decryptSecret, fetchImpl, notifyOwner }) {
  const listKeys = () => AiKeys.find({}).sort({ addedAt: 1 }).toArray();
  const isReady = (key) => key.active && !(key.cooldownUntil && new Date(key.cooldownUntil) > new Date());

  async function addKey(key) {
    if (!/^[A-Za-z0-9_.-]{20,200}$/.test(key)) return { status: "format" };
    const hash = keyHash(key);
    const mask = maskKey(key);
    if (await AiKeys.findOne({ hash })) return { status: "duplicate", mask };
    try {
      await geminiRequest(fetchImpl, "models?pageSize=1", key, { method: "GET" });
    } catch (error) {
      if (error.kind === "invalid" || error.status === 400) return { status: "invalid", mask };
      // Limit yoki tarmoq xatosi kalit yaroqsiz degani emas.
    }
    await AiKeys.insertOne({
      _id: crypto.randomBytes(6).toString("hex"),
      hash,
      mask,
      keyEncrypted: encryptSecret(key),
      active: true,
      uses: 0,
      lastError: null,
      cooldownUntil: null,
      addedAt: new Date(),
    });
    return { status: "added", mask };
  }

  /** Kalitlarni navbat bilan sinab, JSON javob qaytaradi. */
  async function generateJson(prompt, schema) {
    const keys = (await listKeys()).filter(isReady).slice(0, MAX_KEY_ATTEMPTS);
    let lastError = new Error("Ishlaydigan Gemini kaliti yo'q.");
    for (const keyDoc of keys) {
      const update = ($set, $inc) => AiKeys.updateOne({ _id: keyDoc._id }, { $set, ...($inc ? { $inc } : {}) });
      try {
        const data = await geminiRequest(fetchImpl, `models/${MODEL}:generateContent`, decryptSecret(keyDoc.keyEncrypted), {
          body: {
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: "application/json",
              responseSchema: schema,
              thinkingConfig: { thinkingLevel: "LOW" },
            },
          },
        });
        await update({ lastError: null, cooldownUntil: null, lastUsedAt: new Date() }, { uses: 1 });
        const text = (data?.candidates?.[0]?.content?.parts || [])
          .filter((part) => typeof part.text === "string" && !part.thought).map((part) => part.text).join("");
        return JSON.parse(text);
      } catch (error) {
        lastError = error;
        if (error.kind === "invalid") {
          await update({ active: false, lastError: "Google kalitni rad etdi" });
          await notifyOwner(`⚠️ Gemini kaliti ${keyDoc.mask} ishlamayapti: Google uni rad etdi. /admin → «🔑 Gemini API» bo'limida yangisini qo'shing.`);
        } else if (error.kind === "rate") {
          await update({ cooldownUntil: new Date(Date.now() + (error.retryAfterMs || RATE_COOLDOWN_MS)), lastError: "Limit tugagan" });
        } else if (error.kind === "retry") {
          await update({ cooldownUntil: new Date(Date.now() + SERVER_COOLDOWN_MS), lastError: "Google vaqtincha javob bermadi" });
        } else {
          await update({ lastError: String(error.message).slice(0, 150) });
        }
      }
    }
    throw lastError;
  }

  async function createQuestions(grade, subject, avoid) {
    const drafts = readQuestions(await generateJson(questionPrompt(grade, subject, avoid), QUESTION_SCHEMA), subject);
    if (!drafts.length) return [];
    // Javob kaliti ko'rsatilmaydi: ikkinchi yechim mos kelmagan savol tashlanadi.
    const shuffled = drafts.map((draft) => pick(draft.options, 4));
    const answers = await generateJson(
      "Quyidagi maktab testini diqqat bilan yech. Har savol uchun number (savol raqami) va option (to'g'ri javob raqami, 1-4) ber. " +
        "Savol noto'g'ri tuzilgan yoki bittadan ortiq javob to'g'ri bo'lsa, option = 0.\n\n" +
        drafts.map((draft, i) =>
          `${i + 1}. ${draft.text}\n${shuffled[i].map((option, j) => `${j + 1}) ${option}`).join("\n")}`).join("\n\n"),
      ANSWER_SCHEMA,
    );
    const solved = new Map((Array.isArray(answers) ? answers : []).map((item) => [item?.number, item?.option]));
    return drafts.filter((draft, i) => shuffled[i][solved.get(i + 1) - 1] === draft.options[0]);
  }

  return {
    addKey,
    listKeys,
    isReady,
    createQuestions,
    hasReadyKey: async () => (await listKeys()).some(isReady),
    deleteKey: (id) => AiKeys.deleteOne({ _id: id }),
  };
}

module.exports = { MODEL, createGemini, readQuestions };
