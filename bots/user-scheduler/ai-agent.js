"use strict";

/** AI agentning Telegram'ga bog'liq bo'lmagan qismi: biznes ma'lumotlari va mijozni aniqlash. */

const BUSINESS_FIELD_MAX = 3000;
const BUSINESS_FIELDS = Object.freeze({
  about: { label: "🏢 Biznes haqida", hint: "Biznes nomi va nima bilan shug'ullanishini yozing." },
  prices: { label: "💵 Mahsulot va narxlar", hint: "Har qatorga bittadan yozing.\nMasalan: Pitsa Margarita — 65 000 so'm" },
  address: { label: "📍 Manzil", hint: "Manzil, mo'ljal va yetkazib berish hududini yozing." },
  hours: { label: "⏱ Ish vaqti", hint: "Masalan: Dushanba–shanba 09:00–20:00, yakshanba dam olish." },
  contact: { label: "☎️ Aloqa va to'lov", hint: "Telefon, sayt va to'lov turlarini yozing." },
  faq: { label: "❓ Savol-javoblar", hint: "Ko'p so'raladigan savollar va ularning javobini yozing." },
});

const cleanLabel = (label) => label.replace(/^\S+\s+/, "");

function buildBusinessPrompt(business) {
  const sections = Object.entries(BUSINESS_FIELDS)
    .filter(([field]) => typeof business?.[field] === "string" && business[field].trim())
    .map(([field, { label }]) => `${cleanLabel(label)}:\n${business[field].trim().slice(0, BUSINESS_FIELD_MAX)}`);
  if (!sections.length) return "";
  return "Akkaunt egasining biznesi haqida ma'lumot:\n\n" + sections.join("\n\n") +
    "\n\nNarx, manzil, ish vaqti va xizmatlar haqida faqat shu ma'lumotga tayan. Bu yerda yo'q narx yoki va'dani " +
    "o'ylab topma: aniqlashtirib javob berilishini ayt.";
}

const LEAD_PROMPT =
  "Agar suhbatdoshning oxirgi xabarlarida buyurtma berish, sotib olish, band qilish yoki egasi bilan bog'lanish " +
  "istagi aniq bilinsa, javobing oxiriga alohida qatorda [[LEAD: nima xohlayotgani, bitta qisqa gap]] deb qo'sh. " +
  "Oddiy savol yoki salomlashishda qo'shma. Bu belgi suhbatdoshga ko'rsatilmaydi, u haqda gapirma.";

/** AI javobidan ichki [[LEAD: ...]] belgisini ajratadi (yopilmay qolgan bo'lsa ham). */
function extractLead(answer) {
  let lead = "";
  const text = String(answer || "")
    .replace(/\[\[\s*LEAD\b\s*:?([\s\S]*?)(?:\]\]|$)/gi, (_, summary) => {
      lead ||= summary.trim() || "Mijoz qiziqish bildirdi";
      return "";
    })
    .trim();
  return { text, lead: lead.slice(0, 300) };
}

const UZ_CODES = "(?:20|33|50|55|61|62|65|66|67|69|7\\d|88|9\\d)";
const PHONE_PATTERNS = [
  /\+\d(?:[\s()-]{0,2}\d){9,13}(?!\d)/g,
  new RegExp(`(?<![\\d+])(?:998[\\s-]?)?\\(?${UZ_CODES}\\)?[\\s-]?\\d{3}[\\s-]?\\d{2}[\\s-]?\\d{2}(?!\\d)`, "g"),
];

/** Matndagi telefon raqamlari, faqat raqam ko'rinishida (998901234567). */
function findPhones(text) {
  const phones = new Set();
  let rest = String(text || "");
  for (const pattern of PHONE_PATTERNS) {
    rest = rest.replace(pattern, (match) => {
      const digits = match.replace(/\D/g, "");
      // 900000000 kabi yaxlit son — raqam emas, narx.
      if (!/0{6}$/.test(digits)) phones.add(digits.length === 9 ? `998${digits}` : digits);
      return " ";
    });
  }
  return [...phones];
}

module.exports = {
  BUSINESS_FIELDS,
  BUSINESS_FIELD_MAX,
  LEAD_PROMPT,
  buildBusinessPrompt,
  extractLead,
  findPhones,
};
