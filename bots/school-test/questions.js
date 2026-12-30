"use strict";

const crypto = require("node:crypto");

const GRADES = [1, 2, 3, 4];
const SUBJECTS = Object.freeze({
  math: { label: "Matematika", emoji: "🔢" },
  english: { label: "Ingliz tili", emoji: "🌐" },
  uzbek: { label: "Ona tili", emoji: "📚" },
});
const SOURCES = {
  math: require("./questions-math"),
  english: require("./questions-english"),
  uzbek: require("./questions-uzbek"),
};
const MAX_TEXT = 300;
const MAX_OPTION = 80;

/** Hisob belgilarini darslikdagidek ko'rsatadi: 3 * 4 -> 3 × 4. */
const mathSigns = (text) => text.replace(/(?<=[\d)x] )\*(?= [\dx(])/g, "×").replace(/(?<=[\d)x] )-(?= [\dx(])/g, "−");

/** Sof misol («12 + 7 = ?») javobini hisoblab tekshiradi; misol bo'lmasa false. */
function answerIsWrong(text, answer) {
  const match = text.match(/(?:^|\. )([\d\s()+−×:-]+) = \?$/);
  if (!match) return false;
  try {
    const value = Function(`return ${match[1].replace(/−/g, "-").replace(/×/g, "*").replace(/:/g, "/")}`)();
    return Number(answer.replace(/\s/g, "").replace("−", "-")) !== value;
  } catch {
    return true;
  }
}

/** Takrorni aniqlash kaliti: savol matni va to'g'ri javob bir xil bo'lsa, savol bitta. */
function questionKey({ text, options }) {
  const clean = (value) => value.toLowerCase().replace(/−/g, "-").replace(/×/g, "*").replace(/[^\p{L}\p{N}+\-*:/<>=]/gu, "");
  return crypto.createHash("sha1").update(`${clean(text)}|${clean(options[0])}`).digest("hex");
}

function parseLine(line, grade, subject) {
  const [text, ...options] = line.split(" | ").map((part) => part.trim());
  return {
    // Savol o'rni o'zgarsa ham admin yashirgan savol yashirinligicha qoladi.
    _id: `b${crypto.createHash("sha1").update(`${grade}:${subject}:${text}`).digest("hex").slice(0, 12)}`,
    grade,
    subject,
    text: subject === "math" ? mathSigns(text) : text,
    options, // birinchisi doim to'g'ri javob
    builtIn: true,
  };
}

const BUILT_IN = Object.keys(SUBJECTS).flatMap((subject) => GRADES.flatMap((grade) =>
  SOURCES[subject][grade].trim().split("\n").map((line) => parseLine(line, grade, subject))));

/**
 * Admin yuborgan savollarni o'qiydi. Savollar bo'sh qator bilan ajratiladi:
 * birinchi qator — savol, "+" — to'g'ri javob, "-" — noto'g'ri javoblar.
 */
function parseQuestions(input) {
  const blocks = String(input).replace(/^\uFEFF/, "").replace(/\r/g, "").split(/\n[ \t]*\n/)
    .map((block) => block.split("\n").map((line) => line.trim()).filter(Boolean))
    .filter((lines) => lines.length);
  const questions = [];
  const errors = [];
  blocks.forEach((lines, index) => {
    const isOption = (line) => /^[+\-–—−]/.test(line);
    const optionStart = lines.findIndex((line, i) => i > 0 && isOption(line));
    const optionLines = optionStart < 0 ? [] : lines.slice(optionStart);
    const text = lines.slice(0, optionStart < 0 ? undefined : optionStart).join("\n");
    const value = (line) => line.slice(1).trim();
    const correct = optionLines.filter((line) => line.startsWith("+")).map(value);
    const wrong = optionLines.filter((line) => isOption(line) && !line.startsWith("+")).map(value);
    const options = [...correct, ...wrong];
    let error = "";
    if (text.length > MAX_TEXT) error = `savol ${MAX_TEXT} belgidan oshmasin`;
    else if (optionLines.some((line) => !isOption(line))) error = "har bir javob + yoki - bilan boshlansin";
    else if (correct.length !== 1) error = "bitta to'g'ri javob (+) bo'lsin";
    else if (wrong.length < 1 || wrong.length > 3) error = "1–3 ta noto'g'ri javob (-) bo'lsin";
    else if (options.some((option) => !option || option.length > MAX_OPTION)) error = `javob 1–${MAX_OPTION} belgi bo'lsin`;
    else if (new Set(options.map((option) => option.toLowerCase())).size !== options.length) error = "javoblar takrorlanmasin";
    if (error) errors.push(`${index + 1}-savol: ${error}`);
    else questions.push({ text, options });
  });
  return { questions, errors };
}

module.exports = { BUILT_IN, GRADES, SUBJECTS, answerIsWrong, mathSigns, parseQuestions, questionKey };
