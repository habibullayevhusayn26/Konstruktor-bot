"use strict";

/**
 * Boshlang'ich sinf test boti (1–4-sinf): matematika, ingliz tili va ona tili.
 * Hammasi oddiy tugmalar bilan ishlaydi, Mini App yo'q. Belgilangan natijaga
 * yetgan o'quvchi sertifikat oladi. Savollarni Gemini tuzadi va har savol faqat
 * bir marta, bitta o'quvchiga tushadi (SchoolUsed). Savollar, natijalar va sertifikat
 * sozlamalari /admin → «🎓 Test boshqaruvi» bo'limida.
 */

const crypto = require("node:crypto");
const { createCertificate, designKey, formatDate, warmCertificate } = require("./school-test/certificate");
const { MODEL, createGemini } = require("./school-test/gemini");
const { BUILT_IN, GRADES, SUBJECTS, parseQuestions, questionKey } = require("./school-test/questions");

const SCHOOL_YEAR = "2026–2027";
const DEFAULT_SETTINGS = {
  questionCount: 10,
  passPercent: 60,
  certificates: true,
  organization: "",
  hidden: [],
  dailyLimit: 10,
};
const COUNT_OPTIONS = [5, 10, 15, 20, 25];
const PASS_OPTIONS = [0, 50, 60, 70, 80, 90];
const DAILY_OPTIONS = [3, 5, 10, 20, 50, 0];
const SHORT_OPTION = 14; // shundan qisqa javoblar ikki ustunda chiqadi
const LONG_OPTION = 32; // bundan uzuni telefonda qirqilishi mumkin
const AVOID_LIMIT = 80;
const NO_STOCK_NOTICE_MS = 60 * 60 * 1000;
const NO_QUESTIONS = "Yangi savollar hali tayyor emas. Birozdan keyin qayta urinib ko'ring.";
const RESULTS_PER_PAGE = 10;
const QUESTIONS_PER_PAGE = 5;
const USER_LIST_LIMIT = 10;
const MAX_IMPORT_BYTES = 512 * 1024;
const MAX_REVIEW_LENGTH = 3000;
const DEFAULT_WELCOME =
  "Assalomu alaykum! 👋\nBu yerda 1–4-sinf o'quvchilari matematika, ingliz tili va ona tili fanlaridan test ishlaydi.";
const ADD_HELP =
  "Savolni shu ko'rinishda yuboring:\n\n<code>2 + 2 = ?\n+4\n-3\n-5\n-6</code>\n\n" +
  "«+» — to'g'ri javob, «-» — noto'g'ri javob (1–3 ta). Bir nechta savolni bo'sh qator bilan ajrating " +
  "yoki .txt fayl qilib yuboring.\n\nTugatish: /cancel";

const esc = (value) =>
  String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const tashkentDay = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Tashkent" }).format(new Date());
const newId = () => crypto.randomBytes(6).toString("hex");
const chunk = (items, size) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const button = (text, callback_data) => ({ text, callback_data });
const subjectLabel = (subject) => `${SUBJECTS[subject].emoji} ${SUBJECTS[subject].label}`;
const HOME = [button("🏠 Bosh menyu", "st:home")];
const ADMIN_HOME = [button("⬅️ Test boshqaruvi", "sta:home")];

function shuffle(items) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Sertifikatga yoziladigan ism: kamida ikki so'z, faqat harflar. Yaroqsiz bo'lsa null. */
function normalizeName(input) {
  const name = String(input || "").replace(/[`´‘’ʻʼ]/g, "'").replace(/\s+/g, " ").trim();
  if (name.length < 5 || name.length > 50 || !/^\p{L}[\p{L}'-]*(?: \p{L}[\p{L}'-]*)+$/u.test(name)) return null;
  return name.toLowerCase().replace(/(^|[ -])(\p{L})/gu, (_, start, letter) => start + letter.toUpperCase());
}

function registerSchoolTest(bot, {
  doc, SchoolUsers, SchoolResults, SchoolQuestions, SchoolSettings, SchoolUsed, AiKeys,
  encryptSecret, decryptSecret, fetchImpl = (...args) => fetch(...args),
}) {
  let stopSignal = new AbortController();
  let noStockNoticeAt = 0;
  const refills = new Map(); // sinf:fan -> bajarilayotgan savol yaratish
  const notifyOwner = (text) => bot.sendMessage(doc.ownerId, text).catch((error) =>
    console.error(`@${doc.username} egasiga xabar yuborilmadi:`, error.message));
  const gemini = createGemini({
    AiKeys, encryptSecret, decryptSecret, notifyOwner,
    // Bot to'xtaganda uzoq Gemini so'rovi ham darhol uziladi.
    fetchImpl: (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.any([init.signal, stopSignal.signal]) }),
  });
  // Foydalanuvchidan kutilayotgan matn: ism yoki admin kiritadigan ma'lumot.
  const states = new Map();
  const isOwner = (id) => id === doc.ownerId;

  const getSettings = async () => ({
    ...DEFAULT_SETTINGS,
    ...((await SchoolSettings.findOne({ _id: "main" })) || {}),
  });
  const saveSettings = (set) =>
    SchoolSettings.updateOne({ _id: "main" }, { $set: set }, { upsert: true });
  const getUser = async (id) => (await SchoolUsers.findOne({ _id: id })) || { _id: id };
  const saveUser = (id, update) =>
    SchoolUsers.updateOne({ _id: id }, { $setOnInsert: { createdAt: new Date() }, ...update }, { upsert: true });

  const usedKeys = async (keys) =>
    new Set((await SchoolUsed.find({ _id: { $in: keys } }).toArray()).map((item) => item._id));

  /** Hali hech kimga tushmagan savollar: admin yozgani, Gemini tuzgani, keyin tayyorlari. */
  async function getQuestions(grade, subject, settings) {
    const builtIn = BUILT_IN.filter((q) =>
      q.grade === grade && q.subject === subject && !settings.hidden.includes(q._id));
    const [stored, used] = await Promise.all([
      SchoolQuestions.find({ grade, subject, used: { $ne: true } }).sort({ createdAt: -1 }).toArray(),
      usedKeys(builtIn.map(questionKey)),
    ]);
    return [
      ...stored.filter((q) => !q.ai),
      ...stored.filter((q) => q.ai),
      ...builtIn.filter((q) => !used.has(questionKey(q))),
    ];
  }

  /** Avval chiqqan yoki bazada bor savollarni tashlab, qolganini saqlaydi. */
  async function storeQuestions(grade, subject, questions, ai) {
    const unique = new Map(questions.map((question) => [questionKey(question), question]));
    const keys = [...unique.keys()];
    const [used, existing] = await Promise.all([
      usedKeys(keys),
      SchoolQuestions.find({ key: { $in: keys } }).toArray(),
    ]);
    for (const key of [...used, ...existing.map((q) => q.key)]) unique.delete(key);
    const now = Date.now();
    const docs = [...unique].map(([key, question], i) => ({
      _id: `c${newId()}`, grade, subject, ...question, key, ai, used: false, createdAt: new Date(now - i),
    }));
    if (docs.length) await SchoolQuestions.insertMany(docs);
    return docs.length;
  }

  /** Gemini'dan yangi savollar oladi. Bir bo'lim uchun bir vaqtda bitta so'rov ketadi. */
  function refill(grade, subject) {
    const id = `${grade}:${subject}`;
    if (!refills.has(id)) {
      refills.set(id, (async () => {
        const recent = await SchoolQuestions.find({ grade, subject }).sort({ createdAt: -1 }).limit(AVOID_LIMIT).toArray();
        const questions = await gemini.createQuestions(grade, subject, recent.map((q) => q.text));
        return storeQuestions(grade, subject, questions, true);
      })().finally(() => refills.delete(id)));
    }
    return refills.get(id);
  }

  const storedCount = (grade, subject) =>
    SchoolQuestions.countDocuments({ grade, subject, used: { $ne: true } });

  /** Zaxirani kerakli songacha to'ldiradi; Gemini ishlamasa, xato yozib to'xtaydi. */
  async function ensureStock(grade, subject, target) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (stopSignal.signal.aborted || await storedCount(grade, subject) >= target || !(await gemini.hasReadyKey())) return;
      try {
        await refill(grade, subject);
      } catch (error) {
        console.error(`@${doc.username} Gemini savol tuza olmadi:`, error.message);
        return;
      }
    }
  }

  /** Keyingi o'quvchi kutmasligi uchun zaxira oldindan, orqa fonda to'ldiriladi. */
  function prepareStock(sections) {
    return (async () => {
      const { questionCount } = await getSettings();
      for (const [grade, subject] of sections) await ensureStock(grade, subject, questionCount * 2);
    })().catch((error) => console.error(`@${doc.username} savol zaxirasi to'ldirilmadi:`, error.message));
  }

  // Bir vaqtda boshlagan o'quvchilar zaxirani talashib, savolsiz qolmasligi uchun navbat.
  const turns = new Map();
  function inTurn(id, task) {
    const result = (turns.get(id) || Promise.resolve()).then(task);
    turns.set(id, result.catch(() => {}));
    return result;
  }

  /**
   * Savollarni band qiladi. SchoolUsed'dagi _id takrorlanmasligi bir savol ikki
   * o'quvchiga tushmasligini kafolatlaydi. Yetarli savol bo'lmasa null.
   */
  async function claimQuestions(userId, grade, subject, settings) {
    const available = await getQuestions(grade, subject, settings);
    const ordered = [
      ...shuffle(available.filter((q) => !q.ai && !q.builtIn)),
      ...shuffle(available.filter((q) => q.ai)),
      ...shuffle(available.filter((q) => q.builtIn)),
    ];
    const claimed = [];
    const release = () => SchoolUsed.deleteMany({ _id: { $in: claimed.map(questionKey) } });
    const markUsed = (questions) =>
      SchoolQuestions.updateMany({ _id: { $in: questions.map((q) => q._id) } }, { $set: { used: true } });
    for (const question of ordered) {
      if (claimed.length === settings.questionCount) break;
      try {
        await SchoolUsed.insertOne({ _id: questionKey(question), userId, usedAt: new Date() });
        claimed.push(question);
      } catch (error) {
        if (error.code !== 11000) {
          await release();
          throw error;
        }
        await markUsed([question]);
      }
    }
    if (claimed.length < settings.questionCount) {
      await release();
      return null;
    }
    await markUsed(claimed);
    return claimed;
  }

  const send = (ctx, page) =>
    ctx.reply(page.text, { parse_mode: "HTML", reply_markup: { inline_keyboard: page.rows } });
  async function safeEdit(ctx, page) {
    try {
      await ctx.edit(page.text, { parse_mode: "HTML", reply_markup: { inline_keyboard: page.rows } });
    } catch (error) {
      if (!/not modified/i.test(error.message)) await send(ctx, page);
    }
  }

  /* ---------- O'quvchi sahifalari ---------- */
  function homePage(user) {
    const resume = user.session
      ? [[button("▶️ Boshlangan testni davom ettirish", "st:resume")]]
      : [];
    return {
      text:
        `${esc(bot.config?.welcome || DEFAULT_WELCOME)}\n\n` +
        (user.name ? `👤 O'quvchi: <b>${esc(user.name)}</b>\n` : "") +
        `🗓 ${SCHOOL_YEAR}-o'quv yili\n\nSinfni tanlang 👇`,
      rows: [
        ...resume,
        ...chunk(GRADES.map((grade) => button(`${grade}-sinf`, `st:grade:${grade}`)), 2),
        [button("🏆 Sertifikatlarim", "st:certs"), button("📊 Natijalarim", "st:results")],
        [button("✏️ Ism-familiyani o'zgartirish", "st:name")],
      ],
    };
  }

  const gradePage = (grade) => ({
    text: `<b>${grade}-sinf</b>\n\nQaysi fandan test ishlaysiz?`,
    rows: [
      ...Object.keys(SUBJECTS).map((subject) => [button(subjectLabel(subject), `st:start:${grade}:${subject}`)]),
      HOME,
    ],
  });

  function questionPage(session, feedback = "") {
    const item = session.items[session.index];
    return {
      text:
        (feedback ? `${feedback}\n\n` : "") +
        `${SUBJECTS[session.subject].emoji} ${session.grade}-sinf · ${session.index + 1}/${session.items.length}-savol\n\n` +
        `<b>${esc(item.text)}</b>\n\n` +
        (item.options.some((option) => option.length > LONG_OPTION)
          ? `${item.options.map((option) => `▫️ ${esc(option)}`).join("\n")}\n\n`
          : "") +
        "Javobni tanlang 👇",
      rows: [
        // Rang bir xil beriladi: aks holda «yo'q» kabi javob qizil bo'lib, ajralib qolardi.
        ...chunk(
          item.options.map((option, i) => ({ ...button(option, `st:a:${session.id}:${session.index}:${i}`), style: "primary" })),
          item.options.every((option) => option.length <= SHORT_OPTION) ? 2 : 1,
        ),
        [button("❌ Testni to'xtatish", "st:stop")],
      ],
    };
  }

  async function askName(ctx, next = null) {
    states.set(ctx.from.id, { type: "name", next });
    await ctx.reply(
      "✏️ O'quvchining ism va familiyasini yuboring.\nMasalan: Aliyev Vali\n\nShu ism sertifikatga yoziladi.",
    );
  }

  const messagePage = (text) => ({ text, rows: [HOME] });

  /** Test sahifasini yoki test boshlanmaganining sababini qaytaradi. */
  async function startTest(userId, grade, subject) {
    const settings = await getSettings();
    const user = await getUser(userId);
    // Shu bo'limdagi tugallanmagan test davom etadi: yangi savollar bekorga sarflanmaydi.
    const current = user.session;
    if (current && current.grade === grade && current.subject === subject && current.index < current.items.length) {
      return questionPage(current);
    }
    const today = tashkentDay();
    const testsToday = user.testDay === today ? user.testCount || 0 : 0;
    if (settings.dailyLimit && testsToday >= settings.dailyLimit && !isOwner(userId)) {
      return messagePage(`Bugun ${testsToday} ta test ishladingiz. Zo'r! 👏 Ertaga davom ettiramiz.`);
    }
    const questions = await inTurn(`${grade}:${subject}`, async () => {
      await ensureStock(grade, subject, settings.questionCount);
      return claimQuestions(userId, grade, subject, settings);
    });
    void prepareStock([[grade, subject]]);
    if (settings.certificates) warmInBackground();
    if (!questions) {
      if (Date.now() - noStockNoticeAt > NO_STOCK_NOTICE_MS) {
        noStockNoticeAt = Date.now();
        await notifyOwner(
          `⚠️ ${grade}-sinf, ${SUBJECTS[subject].label}: yangi savol qolmadi, o'quvchi test boshlay olmadi. ` +
            "/admin → «🔑 Gemini API» bo'limida kalitlarni tekshiring.",
        );
      }
      return messagePage(NO_QUESTIONS);
    }
    const session = {
      id: newId(),
      grade,
      subject,
      index: 0,
      answers: [],
      // Savollar nusxasi saqlanadi: admin o'zgartirsa ham boshlangan test buzilmaydi.
      items: questions.map((question) => {
        const options = shuffle(question.options);
        return { text: question.text, options, correct: options.indexOf(question.options[0]) };
      }),
    };
    await saveUser(userId, { $set: { session, testDay: today, testCount: testsToday + 1 } });
    return questionPage(session);
  }

  async function nextCertificateNumber() {
    const counter = await SchoolSettings.findOneAndUpdate(
      { _id: "certificates" },
      { $inc: { count: 1 } },
      { upsert: true, returnDocument: "after" },
    );
    return `BT-2627-${String(counter.count).padStart(5, "0")}`;
  }

  let botInfo = null;
  /** Pechatdagi nom va inline rejim holati. fresh — Telegram'dan qayta so'raladi. */
  async function getBotInfo(fresh = false) {
    if (!botInfo || fresh) {
      const info = await bot.api("getMe").catch((error) => {
        console.error(`@${doc.username} bot ma'lumoti olinmadi:`, error.message);
        return null;
      });
      if (info?.first_name) botInfo = info;
    }
    return botInfo || {};
  }
  const getBotName = async () => (await getBotInfo()).first_name || doc.username;
  /** Inline yoqilgani eslab qolinadi; o'chiq bo'lsa, egasi yoqqan-yoqmagani har safar tekshiriladi. */
  const canShareImage = async () => Boolean(
    (await getBotInfo()).supports_inline_queries || (await getBotInfo(true)).supports_inline_queries,
  );

  const botLink = `https://t.me/${doc.username}`;
  const shareText = (r) =>
    `🏆 ${r.name} ${r.grade}-sinf ${SUBJECTS[r.subject].label.toLowerCase()} testidan ${r.percent}% natija bilan sertifikat oldi!\n\n` +
    "Siz ham bilimingizni sinab ko'ring 👇";
  const shareButton = async (result) => ({
    text: "📤 Ulashish",
    ...(await canShareImage()
      ? {
          switch_inline_query_chosen_chat: {
            query: result.certificate,
            allow_user_chats: true,
            allow_group_chats: true,
            allow_channel_chats: true,
          },
        }
      // Inline rejim yoqilmagan: rasmsiz, matn va havola ulashiladi.
      : { url: `https://t.me/share/url?url=${encodeURIComponent(botLink)}&text=${encodeURIComponent(shareText(result))}` }),
  });

  const certificateDesign = async (settings) => ({
    schoolYear: SCHOOL_YEAR,
    organization: settings.organization,
    botName: await getBotName(),
    botUsername: doc.username,
  });

  const warmUp = async () => warmCertificate(await certificateDesign(await getSettings()));
  const warmInBackground = () => {
    warmUp().catch((error) => console.error(`@${doc.username} sertifikat asosi tayyorlanmadi:`, error.message));
  };

  const certificateImage = (result, design, options) => createCertificate({
    ...design,
    name: result.name,
    grade: result.grade,
    subject: SUBJECTS[result.subject].label.toLowerCase(),
    correct: result.correct,
    total: result.total,
    percent: result.percent,
    number: result.certificate,
    date: result.createdAt,
  }, options);

  async function sendCertificate(ctx, result, { print = false, settings = null } = {}) {
    ctx.loadingText = "Sertifikat tayyorlanmoqda";
    const design = await certificateDesign(settings || await getSettings());
    const filename = `sertifikat-${result.certificate}.jpg`;
    if (print) {
      await bot.sendDocument(ctx.chat.id, await certificateImage(result, design, { print }), filename);
      return;
    }
    const options = {
      caption:
        `🏆 ${result.name}, bu sizning sertifikatingiz. Tabriklaymiz! 🎉\n\n№ ${result.certificate}\n\n` +
        "Natijangizni yaqinlaringizga ulashing 👇",
      reply_markup: {
        inline_keyboard: [[await shareButton(result)], [button("🖨 Chop etish uchun fayl", `st:file:${result.certificate}`)]],
      },
    };
    const key = designKey(design);
    if (result.photo?.key === key && result.photo.bot === doc.username) {
      // Avval yuborilgan rasm Telegram'da turibdi: qayta chizilmaydi va yuklanmaydi.
      try {
        await bot.api("sendPhoto", { chat_id: ctx.chat.id, photo: result.photo.id, ...options });
        return;
      } catch (error) {
        console.error(`@${doc.username} saqlangan sertifikat rasmi yuborilmadi:`, error.message);
      }
    }
    const message = await bot.sendPhoto(ctx.chat.id, await certificateImage(result, design), filename, options);
    const id = message?.photo?.at(-1)?.file_id;
    if (id) {
      SchoolResults.updateOne({ _id: result._id }, { $set: { photo: { id, key, bot: doc.username } } }).catch((error) =>
        console.error(`@${doc.username} sertifikat rasmi saqlanmadi:`, error.message));
    }
  }

  async function finishTest(ctx, session) {
    const userId = ctx.from.id;
    const [settings, user, existing] = await Promise.all([
      getSettings(),
      getUser(userId),
      SchoolResults.findOne({ _id: session.id }),
    ]);
    let result = existing;
    if (!result) {
      const total = session.items.length;
      const correct = session.items.filter((item, i) => item.correct === session.answers[i]).length;
      const percent = Math.round((correct / total) * 100);
      const passed = percent >= settings.passPercent;
      result = {
        _id: session.id,
        userId,
        name: user.name,
        grade: session.grade,
        subject: session.subject,
        correct,
        total,
        percent,
        passed,
        passPercent: settings.passPercent,
        certificate: passed && settings.certificates ? await nextCertificateNumber() : null,
        createdAt: new Date(),
      };
      await SchoolResults.insertOne(result);
    }
    await SchoolUsers.updateOne({ _id: userId, "session.id": session.id }, { $unset: { session: "" } });

    let review = "";
    session.items.forEach((item, i) => {
      if (item.correct === session.answers[i]) return;
      const entry = `\n\n${i + 1}. ${esc(item.text)}\n✅ ${esc(item.options[item.correct])}`;
      if (review.length + entry.length <= MAX_REVIEW_LENGTH) review += entry;
    });
    const summary = safeEdit(ctx, {
      text:
        `🏁 <b>Test tugadi!</b>\n\n👤 ${esc(result.name)}\n${subjectLabel(result.subject)}, ${result.grade}-sinf\n` +
        `Natija: <b>${result.correct}/${result.total}</b> (${result.percent}%)\n\n` +
        (result.passed
          ? "Barakalla! 👏"
          : `Sertifikat uchun kamida ${result.passPercent}% kerak. Mashq qilib, yana urinib ko'ring!`) +
        (review ? `\n\n<b>Xato qilingan savollar:</b>${review}` : ""),
      rows: [[button("🔄 Yana ishlash", `st:start:${result.grade}:${result.subject}`)], HOME],
    });
    // Natija matni yuborilayotganda sertifikat ham chiziladi.
    const certificate = result.certificate ? sendCertificate(ctx, result, { settings }) : Promise.resolve();
    certificate.catch(() => {}); // xato pastda, natija xabaridan keyin ko'riladi
    await summary;
    try {
      await certificate;
    } catch (error) {
      console.error(`@${doc.username} sertifikat yuborilmadi:`, error.message);
      await ctx.reply("Sertifikat rasmini yuborib bo'lmadi. Uni «🏆 Sertifikatlarim» bo'limidan qayta oling.");
    }
  }

  const showSession = (ctx, session, feedback) =>
    session.index >= session.items.length
      ? finishTest(ctx, session)
      : safeEdit(ctx, questionPage(session, feedback));

  async function answerQuestion(ctx, sessionId, index, option) {
    const userId = ctx.from.id;
    const { session } = await getUser(userId);
    if (!session || session.id !== sessionId || session.index !== index || !session.items[index]?.options[option]) {
      await ctx.answer({ text: "Bu savolga javob berilgan yoki test tugagan." });
      return;
    }
    const saved = await SchoolUsers.updateOne(
      { _id: userId, "session.id": sessionId, "session.index": index },
      { $set: { "session.index": index + 1, "session.answers": [...session.answers, option] } },
    );
    if (!saved.modifiedCount) return ctx.answer();
    session.index++;
    session.answers.push(option);
    await ctx.answer().catch(() => {});
    const item = session.items[index];
    await showSession(
      ctx,
      session,
      option === item.correct ? "✅ To'g'ri!" : `❌ Noto'g'ri. To'g'ri javob: <b>${esc(item.options[item.correct])}</b>`,
    );
  }

  async function userResults(userId, onlyCertificates) {
    const filter = { userId, ...(onlyCertificates ? { certificate: { $ne: null } } : {}) };
    const results = await SchoolResults.find(filter).sort({ createdAt: -1 }).limit(USER_LIST_LIMIT).toArray();
    if (onlyCertificates) {
      return {
        text: results.length
          ? "🏆 <b>Sertifikatlaringiz</b>\n\nQayta olish uchun tanlang 👇"
          : "🏆 Hali sertifikat yo'q. Test ishlab, birinchisini qo'lga kiriting!",
        rows: [
          ...results.map((r) => [button(
            `${SUBJECTS[r.subject].emoji} ${r.grade}-sinf · ${r.percent}% · ${r.name}`.slice(0, 60),
            `st:cert:${r.certificate}`,
          )]),
          HOME,
        ],
      };
    }
    return {
      text: "📊 <b>Oxirgi natijalar</b>\n\n" + (results.map(resultLine).join("\n\n") || "Hali test ishlanmagan."),
      rows: [HOME],
    };
  }

  const resultLine = (r) =>
    `${r.passed ? "✅" : "▫️"} <b>${esc(r.name)}</b>\n${r.grade}-sinf, ${SUBJECTS[r.subject].label}: ` +
    `${r.correct}/${r.total} (${r.percent}%) · ${formatDate(r.createdAt)}` +
    (r.certificate ? `\n№ ${r.certificate}` : "");

  /* ---------- Admin sahifalari ---------- */
  async function adminHome() {
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [students, tests, todayTests, passed, certificates, ...bySubject] = await Promise.all([
      SchoolUsers.countDocuments({}),
      SchoolResults.countDocuments({}),
      SchoolResults.countDocuments({ createdAt: { $gte: dayAgo } }),
      SchoolResults.countDocuments({ passed: true }),
      SchoolResults.countDocuments({ certificate: { $ne: null } }),
      ...Object.keys(SUBJECTS).map((subject) => SchoolResults.countDocuments({ subject })),
    ]);
    return {
      text:
        `🎓 <b>Test boshqaruvi</b>\n\n👥 O'quvchilar: ${students}\n📝 Ishlangan testlar: ${tests} (24 soatda ${todayTests})\n` +
        `✅ O'tganlar: ${passed}\n🏆 Sertifikatlar: ${certificates}\n\n` +
        Object.keys(SUBJECTS).map((subject, i) => `${subjectLabel(subject)}: ${bySubject[i]} ta test`).join("\n"),
      rows: [
        [button("📊 Natijalar", "sta:results:0"), button("📥 Excel (CSV)", "sta:csv")],
        [button("❓ Savollar", "sta:questions"), button("🔎 Sertifikat tekshirish", "sta:find")],
        [button("🔑 Gemini API", "sta:keys"), button("⚙️ Sozlamalar", "sta:settings")],
        [button("⬅️ Admin panel", "admin:home")],
      ],
    };
  }

  const pager = (page, total, perPage, prefix) => {
    const row = [];
    if (page > 0) row.push(button("⬅️ Oldingi", `${prefix}:${page - 1}`));
    if ((page + 1) * perPage < total) row.push(button("Keyingi ➡️", `${prefix}:${page + 1}`));
    return row.length ? [row] : [];
  };

  async function adminResults(page) {
    const total = await SchoolResults.countDocuments({});
    const results = await SchoolResults.find({}).sort({ createdAt: -1 })
      .skip(page * RESULTS_PER_PAGE).limit(RESULTS_PER_PAGE).toArray();
    return {
      text: `📊 <b>Natijalar</b> (jami ${total})\n\n${results.map(resultLine).join("\n\n") || "Hali natija yo'q."}`,
      rows: [...pager(page, total, RESULTS_PER_PAGE, "sta:results"), ADMIN_HOME],
    };
  }

  async function adminQuestions() {
    const settings = await getSettings();
    const rows = await Promise.all(GRADES.map((grade) => Promise.all(Object.keys(SUBJECTS).map(async (subject) => {
      const count = (await getQuestions(grade, subject, settings)).length;
      return button(`${grade}-sinf ${SUBJECTS[subject].emoji} ${count}`, `sta:list:${grade}:${subject}:0`);
    }))));
    return {
      text:
        "❓ <b>Savollar</b>\n\nSinf va fanni tanlang. Raqam — hali hech kimga tushmagan savollar soni.\n" +
        Object.keys(SUBJECTS).map(subjectLabel).join(" · "),
      rows: [
        ...rows,
        ...(settings.hidden.length
          ? [[button(`♻️ Yashirilganlarni qaytarish (${settings.hidden.length})`, "sta:restore")]]
          : []),
        ADMIN_HOME,
      ],
    };
  }

  async function adminList(grade, subject, requestedPage) {
    const questions = await getQuestions(grade, subject, await getSettings());
    const page = Math.min(requestedPage, Math.max(0, Math.ceil(questions.length / QUESTIONS_PER_PAGE) - 1));
    const start = page * QUESTIONS_PER_PAGE;
    const visible = questions.slice(start, start + QUESTIONS_PER_PAGE);
    return {
      text:
        `<b>${grade}-sinf, ${SUBJECTS[subject].label}</b> (ishlatilmagan ${questions.length} ta)\n\n` +
        (visible.map((q, i) =>
          `${start + i + 1}. ${q.ai ? "🤖 " : ""}${esc(q.text)}\n✅ ${esc(q.options[0])}\n▫️ ${q.options.slice(1).map(esc).join(" · ")}`)
          .join("\n\n") || "Savol yo'q."),
      rows: [
        ...(visible.length
          ? [visible.map((q, i) => button(`🗑 ${start + i + 1}`, `sta:del:${q._id}:${page}`))]
          : []),
        ...pager(page, questions.length, QUESTIONS_PER_PAGE, `sta:list:${grade}:${subject}`),
        [button("➕ Savol qo'shish", `sta:add:${grade}:${subject}`)],
        [button("⬅️ Savollar", "sta:questions")],
      ],
    };
  }

  async function adminSettings() {
    const [settings, imageShare] = await Promise.all([getSettings(), canShareImage()]);
    const options = (values, current, action, label) => chunk(
      values.map((value) => button(`${value === current ? "✅ " : ""}${label(value)}`, `sta:${action}:${value}`)), 3,
    );
    return {
      text:
        `⚙️ <b>Sozlamalar</b>\n\nTestdagi savollar: <b>${settings.questionCount} ta</b>\n` +
        `Sertifikat uchun natija: <b>${settings.passPercent ? `${settings.passPercent}%` : "testni tugatgan hammaga"}</b>\n` +
        `Bir o'quvchiga kuniga: <b>${settings.dailyLimit ? `${settings.dailyLimit} ta test` : "cheklanmagan"}</b>\n` +
        `Sertifikat: <b>${settings.certificates ? "yoqilgan" : "o'chirilgan"}</b>\n` +
        `Tashkilot: <b>${esc(settings.organization || "yozilmagan")}</b>\nPechat: <b>bot nomi va @${esc(doc.username)}</b>\n` +
        `Ulashish: <b>${imageShare ? "sertifikat rasmi bilan ✅" : "faqat havola ⚠️"}</b>` +
        (imageShare
          ? ""
          : `\n\n⚠️ Sertifikat rasmi bilan ulashilishi uchun @BotFather'da /setinline yuboring, @${esc(doc.username)} ni tanlang va ` +
            "«Sertifikat» deb yozing."),
      rows: [
        ...options(COUNT_OPTIONS, settings.questionCount, "count", (value) => `${value} savol`),
        ...options(PASS_OPTIONS, settings.passPercent, "pass", (value) => (value ? `${value}%` : "Hammaga")),
        ...options(DAILY_OPTIONS, settings.dailyLimit, "daily", (value) => (value ? `${value} test/kun` : "Cheksiz")),
        [button(settings.certificates ? "⛔ Sertifikatni o'chirish" : "✅ Sertifikatni yoqish", "sta:toggle")],
        [button("🏦 Tashkilot nomi", "sta:org")],
        [button("👁 Sertifikat namunasi", "sta:sample")],
        ADMIN_HOME,
      ],
    };
  }

  async function adminKeys() {
    const keys = await gemini.listKeys();
    const lines = keys.map((key, i) => {
      const status = !key.active ? "🔴 ishlamayapti" : gemini.isReady(key) ? "🟢 ishlayapti" : "⏳ kutmoqda";
      return `${i + 1}. <code>${esc(key.mask)}</code> — ${status}, ${key.uses || 0} so'rov` +
        (key.lastError ? `\n     ${esc(key.lastError)}` : "");
    });
    return {
      text:
        `🔑 <b>Gemini API</b>\n\nModel: <code>${MODEL}</code>\n\n` +
        (lines.join("\n") || "Hali kalit yo'q. Hozir faqat tayyor savollar beriladi, ular tugasa test to'xtaydi.") +
        "\n\nBirinchi kalitning limiti tugasa, bot keyingisiga o'tadi.",
      rows: [
        ...chunk(keys.map((key, i) => button(`🗑 ${i + 1}-kalit`, `sta:keydel:${key._id}`)), 3),
        [button("➕ Kalit qo'shish", "sta:keyadd"), button("🔄 Yangilash", "sta:keys")],
        ADMIN_HOME,
      ],
    };
  }

  async function addKeys(ctx) {
    // Kalit yozilgan xabar chatda qolmasin.
    await ctx.api("deleteMessage", { chat_id: ctx.chat.id, message_id: ctx.message.message_id })
      .catch(() => ctx.reply("⚠️ Kalit yozilgan xabaringizni o'chira olmadim, uni o'zingiz o'chiring."));
    const keys = (ctx.message.text || "").split(/\s+/).filter(Boolean).slice(0, 10);
    if (!keys.length) throw new Error("Kalitni matn qilib yuboring.");
    const labels = {
      added: "✅ qo'shildi",
      duplicate: "▫️ avval qo'shilgan",
      invalid: "❌ Google bu kalitni qabul qilmadi",
      format: "❌ kalitga o'xshamaydi",
    };
    const lines = [];
    let added = false;
    for (const key of keys) {
      const result = await gemini.addKey(key);
      added ||= result.status === "added";
      lines.push(`${result.mask ? `<code>${esc(result.mask)}</code> ` : ""}${labels[result.status]}`);
    }
    if (added) {
      states.delete(ctx.from.id);
      lines.push("", "Bot barcha sinf va fanlar uchun savol tayyorlashni boshladi.");
      void prepareStock(GRADES.flatMap((grade) => Object.keys(SUBJECTS).map((subject) => [grade, subject])));
    }
    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
    await send(ctx, await adminKeys());
  }

  async function sendCsv(ctx) {
    const rows = [["Sana", "Ism-familiya", "Sinf", "Fan", "To'g'ri", "Jami", "Foiz", "Sertifikat", "Telegram ID"]];
    for await (const r of SchoolResults.find({}).sort({ createdAt: -1 })) {
      rows.push([
        formatDate(r.createdAt), r.name, r.grade, SUBJECTS[r.subject].label, r.correct, r.total, r.percent,
        r.certificate || "", r.userId,
      ]);
    }
    // Ismda faqat harf, ' va - bor (normalizeName), shuning uchun katakni qo'shtirnoqlash shart emas.
    const csv = `\uFEFF${rows.map((row) => row.join(";")).join("\r\n")}`;
    await bot.sendDocument(ctx.chat.id, Buffer.from(csv, "utf8"), "test-natijalari.csv", {
      caption: `📥 Natijalar: ${rows.length - 1} ta`,
    });
  }

  async function readQuestionInput(ctx) {
    const file = ctx.message.document;
    if (!file) return ctx.message.text || "";
    if (!/\.txt$/i.test(file.file_name || "")) throw new Error("Faqat .txt fayl yuboring.");
    if (file.file_size > MAX_IMPORT_BYTES) throw new Error("Fayl 512 KB dan oshmasin.");
    const { file_path: filePath } = await bot.api("getFile", { file_id: file.file_id });
    return (await bot.downloadFile(filePath)).toString("utf8");
  }

  async function handleAdminInput(ctx, state) {
    const userId = ctx.from.id;
    if (state.type === "keys") return addKeys(ctx);
    if (state.type === "add") {
      const { questions, errors } = parseQuestions(await readQuestionInput(ctx));
      const added = await storeQuestions(state.grade, state.subject, questions, false);
      if (!questions.length && !errors.length) throw new Error("Savol topilmadi.");
      await send(ctx, {
        text:
          `${added ? "✅" : "❌"} Qo'shildi: ${added} ta` +
          (added < questions.length ? `\nTakror savollar o'tkazib yuborildi: ${questions.length - added} ta` : "") +
          (errors.length ? `\n\nQo'shilmadi: ${errors.length} ta\n${errors.slice(0, 15).map(esc).join("\n")}` : "") +
          "\n\nYana yuborishingiz mumkin yoki /cancel.",
        rows: [[button("📋 Ro'yxatni ko'rish", `sta:list:${state.grade}:${state.subject}:0`)]],
      });
      return;
    }

    const text = (ctx.message.text || "").replace(/\s+/g, " ").trim();
    if (!text) throw new Error("Matn yuboring.");
    if (state.type === "find") {
      const number = text.toUpperCase().replace(/^№\s*/, "");
      const result = await SchoolResults.findOne({ certificate: number });
      if (!result) throw new Error("Bunday sertifikat berilmagan. Raqam ko'rinishi: BT-2627-00001.");
      states.delete(userId);
      await send(ctx, {
        text: `✅ <b>Sertifikat haqiqiy</b>\n\n${resultLine(result)}\nTelegram ID: <code>${result.userId}</code>`,
        rows: [ADMIN_HOME],
      });
      return;
    }
    if (text.length > 60) throw new Error("60 belgidan oshmasin.");
    await saveSettings({ [state.type]: text === "-" ? "" : text });
    states.delete(userId);
    await send(ctx, await adminSettings());
  }

  /* ---------- Handlerlar ---------- */
  bot.command("start", async (ctx) => {
    states.delete(ctx.from.id);
    await send(ctx, homePage(await getUser(ctx.from.id)));
  });

  bot.onUpdate("message", async (ctx) => {
    if (ctx.chat?.type !== "private" || !ctx.from) return;
    ctx.handled = true;
    const userId = ctx.from.id;
    const state = states.get(userId);
    if (!state) {
      await send(ctx, homePage(await getUser(userId)));
      return;
    }
    if (state.type !== "name") {
      try {
        await handleAdminInput(ctx, state);
      } catch (error) {
        await ctx.reply(`❌ ${error.message}\nQayta yuboring yoki /cancel bosing.`);
      }
      return;
    }
    const name = normalizeName(ctx.message.text);
    if (!name) {
      await ctx.reply("❌ Ism va familiyani to'liq, faqat harflar bilan yozing.\nMasalan: Aliyev Vali");
      return;
    }
    await saveUser(userId, { $set: { name } });
    states.delete(userId);
    ctx.loadingText = "Savollar tayyorlanmoqda";
    const page = state.next && await startTest(userId, state.next.grade, state.next.subject);
    await send(ctx, page || homePage(await getUser(userId)));
  });

  bot.onCallbackData(/^st:([a-z]+)(?::([\w-]+))?(?::([\w-]+))?(?::(\d+))?$/, async (ctx, [, action, first, second, third]) => {
    const userId = ctx.from.id;
    if (action === "a") return answerQuestion(ctx, first, Number(second), Number(third));
    states.delete(userId);
    const show = async (page) => {
      await ctx.answer().catch(() => {});
      await safeEdit(ctx, page);
    };
    const grade = Number(first);
    switch (action) {
      case "grade":
        return GRADES.includes(grade) ? show(gradePage(grade)) : ctx.answer();
      case "start": {
        if (!GRADES.includes(grade) || !Object.hasOwn(SUBJECTS, second || "")) return ctx.answer();
        if (!(await getUser(userId)).name) {
          await ctx.answer().catch(() => {});
          return askName(ctx, { grade, subject: second });
        }
        await ctx.answer().catch(() => {});
        ctx.loadingText = "Savollar tayyorlanmoqda";
        return safeEdit(ctx, await startTest(userId, grade, second));
      }
      case "resume": {
        const user = await getUser(userId);
        if (!user.session) return show(homePage(user));
        await ctx.answer().catch(() => {});
        return showSession(ctx, user.session);
      }
      case "stop":
        await SchoolUsers.updateOne({ _id: userId }, { $unset: { session: "" } });
        return show(homePage(await getUser(userId)));
      case "name":
        await ctx.answer().catch(() => {});
        return askName(ctx);
      case "certs":
      case "results":
        return show(await userResults(userId, action === "certs"));
      case "cert":
      case "file": {
        const result = await SchoolResults.findOne({ userId, certificate: String(first) });
        if (!result) return ctx.answer({ text: "Sertifikat topilmadi.", show_alert: true });
        await ctx.answer({ text: "Tayyorlanmoqda..." }).catch(() => {});
        return sendCertificate(ctx, result, { print: action === "file" });
      }
      default:
        return show(homePage(await getUser(userId)));
    }
  });

  /** «Ulashish»: tanlangan chatda o'quvchining o'z sertifikati rasm bo'lib chiqadi. */
  bot.onUpdate("inline_query", async (ctx) => {
    ctx.handled = true;
    const number = ctx.text.trim().toUpperCase();
    const results = await SchoolResults.find({
      userId: ctx.from.id,
      certificate: number || { $ne: null },
      "photo.bot": doc.username, // rasm ID'si faqat uni yuborgan botda ishlaydi
    }).sort({ createdAt: -1 }).limit(USER_LIST_LIMIT).toArray();
    await ctx.api("answerInlineQuery", {
      inline_query_id: ctx.inlineQuery.id,
      is_personal: true,
      cache_time: 0,
      results: results.map((result) => ({
        type: "photo",
        id: result._id,
        photo_file_id: result.photo.id,
        caption: `${shareText(result)}\n${botLink}`,
        reply_markup: { inline_keyboard: [[{ text: "🚀 Testni boshlash", url: `${botLink}?start=ulashish` }]] },
      })),
      ...(results.length ? {} : { button: { text: "Sertifikatni botdan oling", start_parameter: "sertifikat" } }),
    });
  });

  const PROMPTS = {
    keyadd: [
      "keys",
      "🔑 Gemini API kalitini yuboring.\n\n1. https://aistudio.google.com/apikey sahifasini oching.\n" +
        "2. «Create API key» ni bosib, kalitni nusxalang.\n3. Shu yerga yuboring. Bir nechta bo'lsa, har birini yangi qatorda.\n\n" +
        "🔒 Kalit shifrlab saqlanadi, xabaringiz o'chiriladi.",
    ],
    find: ["find", "🔎 Sertifikat raqamini yuboring, masalan: BT-2627-00001"],
    org: ["organization", "🏦 Sertifikat tepasiga yoziladigan tashkilot yoki maktab nomini yuboring. O'chirish uchun «-»."],
  };

  bot.onCallbackData(/^sta:([a-z]+)(?::(\w+))?(?::(\w+))?(?::(\d+))?$/, async (ctx, [, action, first, second, third]) => {
    const userId = ctx.from.id;
    if (!isOwner(userId)) {
      await ctx.answer({ text: "Bu bo'lim faqat bot egasi uchun.", show_alert: true });
      return;
    }
    states.delete(userId);
    const show = async (page, answer = {}) => {
      await ctx.answer(answer).catch(() => {});
      await safeEdit(ctx, page);
    };
    if (Object.hasOwn(PROMPTS, action)) {
      const [type, prompt] = PROMPTS[action];
      states.set(userId, { type });
      await ctx.answer().catch(() => {});
      await ctx.reply(`${prompt}\n\nBekor qilish: /cancel`);
      return;
    }
    switch (action) {
      case "results":
        return show(await adminResults(Number(first) || 0));
      case "csv":
        await ctx.answer({ text: "Fayl tayyorlanmoqda..." }).catch(() => {});
        return sendCsv(ctx);
      case "questions":
        return show(await adminQuestions());
      case "restore":
        await saveSettings({ hidden: [] });
        return show(await adminQuestions(), { text: "Qaytarildi" });
      case "list":
      case "add": {
        const grade = Number(first);
        if (!GRADES.includes(grade) || !Object.hasOwn(SUBJECTS, second || "")) return ctx.answer();
        if (action === "list") return show(await adminList(grade, second, Number(third) || 0));
        states.set(userId, { type: "add", grade, subject: second });
        return show({
          text: `➕ <b>${grade}-sinf, ${SUBJECTS[second].label}</b>\n\n${ADD_HELP}`,
          rows: [[button("⬅️ Ro'yxat", `sta:list:${grade}:${second}:0`)]],
        });
      }
      case "del":
      case "delyes": {
        const question = BUILT_IN.find((q) => q._id === first) || await SchoolQuestions.findOne({ _id: String(first) });
        if (!question) return ctx.answer({ text: "Savol topilmadi.", show_alert: true });
        const { grade, subject } = question;
        const page = Number(second) || 0;
        if (question.builtIn) {
          await SchoolSettings.updateOne({ _id: "main" }, { $addToSet: { hidden: question._id } }, { upsert: true });
          return show(await adminList(grade, subject, page), { text: "Yashirildi" });
        }
        // O'zi yozgan savol butunlay o'chadi, shuning uchun avval so'raladi.
        if (action === "del") {
          return show({
            text: `🗑 Bu savol butunlay o'chirilsinmi?\n\n<b>${esc(question.text)}</b>`,
            rows: [[
              button("🗑 Ha, o'chirish", `sta:delyes:${question._id}:${page}`),
              button("⬅️ Yo'q", `sta:list:${grade}:${subject}:${page}`),
            ]],
          });
        }
        await SchoolQuestions.deleteOne({ _id: question._id });
        return show(await adminList(grade, subject, page), { text: "O'chirildi" });
      }
      case "keys":
        return show(await adminKeys());
      case "keydel": {
        const key = (await gemini.listKeys()).find((item) => item._id === first);
        if (!key) return show(await adminKeys());
        return show({
          text: `🗑 <code>${esc(key.mask)}</code> kaliti o'chirilsinmi?`,
          rows: [[button("🗑 Ha, o'chirish", `sta:keydelyes:${key._id}`), button("⬅️ Yo'q", "sta:keys")]],
        });
      }
      case "keydelyes":
        await gemini.deleteKey(String(first));
        return show(await adminKeys(), { text: "O'chirildi" });
      case "count":
      case "pass":
      case "daily": {
        const [field, allowed] = {
          count: ["questionCount", COUNT_OPTIONS],
          pass: ["passPercent", PASS_OPTIONS],
          daily: ["dailyLimit", DAILY_OPTIONS],
        }[action];
        const value = Number(first);
        if (!allowed.includes(value)) return ctx.answer();
        await saveSettings({ [field]: value });
        return show(await adminSettings(), { text: "Saqlandi" });
      }
      case "toggle":
        await saveSettings({ certificates: !(await getSettings()).certificates });
        return show(await adminSettings(), { text: "Saqlandi" });
      case "settings":
        return show(await adminSettings());
      case "sample": {
        await ctx.answer({ text: "Tayyorlanmoqda..." }).catch(() => {});
        const image = await certificateImage({
          name: "Aliyeva Gulnora", grade: 3, subject: "math", correct: 9, total: 10, percent: 90,
          certificate: "NAMUNA", createdAt: new Date(),
        }, await certificateDesign(await getSettings()));
        await bot.sendPhoto(ctx.chat.id, image, "namuna.jpg", { caption: "👁 Sertifikat namunasi" });
        return;
      }
      default:
        return show(await adminHome());
    }
  });

  return {
    async start() {
      if (stopSignal.signal.aborted) stopSignal = new AbortController();
      warmInBackground();
      await Promise.all([
        SchoolResults.createIndex({ userId: 1, createdAt: -1 }),
        SchoolResults.createIndex({ createdAt: -1 }),
        SchoolResults.createIndex({ certificate: 1 }),
        SchoolQuestions.createIndex({ grade: 1, subject: 1, createdAt: -1 }),
        SchoolQuestions.createIndex({ key: 1 }),
      ]);
    },
    async stop() {
      stopSignal.abort();
      await Promise.allSettled([...refills.values()]);
    },
    idle: () => Promise.allSettled([...refills.values()]),
    async cancelPending(ctx) {
      return states.delete(ctx?.from?.id);
    },
  };
}

module.exports = registerSchoolTest;
module.exports.normalizeName = normalizeName;
