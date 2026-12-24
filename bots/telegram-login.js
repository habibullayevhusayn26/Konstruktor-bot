"use strict";

// Mini App orqali Telegram akkauntga kirish bosqichlari (telefon -> kod -> 2FA).
// Kod va parol hech qayerga yozilmaydi, faqat Telegram'ga uzatiladi.
const { httpError } = require("./user-scheduler");

const LOGIN_TIMEOUT_MS = 8 * 60_000;
const MAX_STARTS_PER_HOUR = 5;
const MIN_START_GAP_MS = 20_000;
const MAX_TRIES = 5;
const FINISHED = new Set(["success", "error", "cancelled"]);

const RETRYABLE = {
  PHONE_CODE_INVALID: "Login kodi noto'g'ri. Qaytadan kiriting.",
  PASSWORD_HASH_INVALID: "2FA paroli noto'g'ri. Qaytadan kiriting.",
  EMAIL_CODE_INVALID: "Email kodi noto'g'ri. Qaytadan kiriting.",
};
const FATAL = {
  PHONE_NUMBER_INVALID: "Telefon raqami noto'g'ri formatda.",
  PHONE_NUMBER_BANNED: "Telegram bu akkauntga login kod yuborishni rad etdi.",
  PHONE_CODE_EXPIRED: "Login kodi eskirdi. Yangi urinish boshlang.",
  PHONE_NUMBER_FLOOD: "Telegram login urinishlarini vaqtincha chekladi. Keyinroq urinib ko'ring.",
  FLOOD_WAIT: "Telegram login urinishlarini vaqtincha chekladi. Keyinroq urinib ko'ring.",
};
const INPUT_RULES = {
  code: [/^\d{3,12}$/, "Login kodi faqat raqamlardan iborat bo'lishi kerak."],
  "email-code": [/^\d{3,12}$/, "Email kodi faqat raqamlardan iborat bo'lishi kerak."],
  email: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Email manzil noto'g'ri formatda."],
  password: [/[\s\S]/, "Parolni kiriting."],
};

/** onConnected(client, me) sessiyani saqlaydi; xato bersa sessiya bekor qilinadi. */
function createTelegramLogin({ makeClient, apiId, apiHash, isConnected, onConnected }) {
  let attempt = null;
  const starts = [];

  function status() {
    if (!attempt) {
      return isConnected()
        ? { phase: "connected", message: "Telegram akkaunt ulangan." }
        : { phase: "idle", message: "Ulashga tayyor." };
    }
    return { phase: attempt.phase, message: attempt.message, ...attempt.details };
  }

  async function finish(current, phase, message) {
    if (current.closed) return;
    current.closed = true;
    clearTimeout(current.timer);
    Object.assign(current, { phase, message, details: {} });
    current.waiter?.reject(new Error(message));
    current.waiter = null;
    if (phase !== "success") await current.client.disconnect().catch(() => {});
    current.timer = setTimeout(() => { if (attempt === current) attempt = null; }, 60_000);
    current.timer.unref?.();
  }

  function ask(current, phase, message, details = {}) {
    if (current.closed) return Promise.reject(new Error("Login jarayoni yopildi."));
    Object.assign(current, { phase, message: current.notice || message, details, notice: "" });
    return new Promise((resolve, reject) => { current.waiter = { resolve, reject }; });
  }

  async function complete(current, me) {
    if (current.closed) return void await current.client.logOut().catch(() => {});
    current.saving = true;
    clearTimeout(current.timer);
    try {
      await onConnected(current.client, me);
      await finish(current, "success", "Akkaunt ulandi.");
    } catch (error) {
      console.error("Telegram sessiyasi saqlanmadi:", error.message);
      await current.client.logOut().catch(() => {});
      await finish(current, "error", "Sessiyani saqlab bo'lmadi. Ulanish bekor qilindi.");
    } finally {
      current.saving = false;
    }
  }

  async function start(phoneNumber) {
    if (!Number.isSafeInteger(apiId) || apiId < 1 || !apiHash) {
      throw httpError("Serverda TELEGRAM_API_ID va TELEGRAM_API_HASH sozlanmagan.", 503);
    }
    if (isConnected()) throw httpError("Telegram akkaunt allaqachon ulangan.", 409);
    if (attempt && !FINISHED.has(attempt.phase)) throw httpError("Login jarayoni allaqachon ketmoqda.", 409);
    const now = Date.now();
    while (starts.length && starts[0] < now - 60 * 60_000) starts.shift();
    if (starts.length >= MAX_STARTS_PER_HOUR || now - (starts.at(-1) || 0) < MIN_START_GAP_MS) {
      throw httpError("Login urinishlari ko'p. Birozdan keyin qayta urinib ko'ring.", 429);
    }
    starts.push(now);
    clearTimeout(attempt?.timer);

    const current = {
      client: makeClient("", apiId, apiHash),
      phase: "connecting", message: "Telegram serveriga ulanmoqda...", details: {},
      waiter: null, closed: false, saving: false, notice: "", tries: {},
    };
    attempt = current;
    current.timer = setTimeout(
      () => void finish(current, "error", "Login vaqti tugadi. Qaytadan urinib ko'ring."), LOGIN_TIMEOUT_MS,
    );
    current.timer.unref?.();
    try {
      await current.client.connect();
    } catch {
      await finish(current, "error", "Telegram serveriga ulanib bo'lmadi.");
      throw httpError("Telegram serveriga ulanib bo'lmadi.", 502);
    }
    let failure = "";
    Promise.resolve().then(() => current.client.signInUser({ apiId, apiHash }, {
      phoneNumber,
      phoneCode: (viaApp, info) => ask(current, "code", "Telegram yuborgan login kodini kiriting.", {
        deliveryType: viaApp ? "app" : "sms", codeLength: info?.length,
      }),
      password: (passwordHint) => ask(current, "password", "Telegram 2FA parolini kiriting.", { passwordHint }),
      emailAddress: () => ask(current, "email", "Telegram login uchun email manzil so'radi."),
      emailVerification: ({ emailPattern }) =>
        ask(current, "email-code", "Emailga kelgan kodni kiriting.", { emailPattern }),
      onError: (error) => {
        const code = error?.errorMessage || "";
        if (RETRYABLE[code]) {
          current.notice = RETRYABLE[code];
          return false;
        }
        failure = FATAL[code] || "";
        return true;
      },
    })).then(
      (me) => complete(current, me),
      (error) => finish(current, "error",
        failure || FATAL[error?.errorMessage] || "Akkauntni ulab bo'lmadi. Qaytadan urinib ko'ring."),
    );
    return status();
  }

  async function submit(phase, raw) {
    const current = attempt;
    if (!current?.waiter || current.closed || current.phase !== phase) {
      throw httpError("Bu bosqichda kiritish qabul qilinmaydi. Holatni yangilang.", 409);
    }
    const value = phase === "password" ? String(raw ?? "") : String(raw ?? "").trim();
    const [rule, message] = INPUT_RULES[phase];
    if (value.length > 512 || !rule.test(value)) throw httpError(message, 400);
    current.tries[phase] = (current.tries[phase] || 0) + 1;
    if (current.tries[phase] > MAX_TRIES) {
      await finish(current, "error", "Urinishlar limiti tugadi. Keyinroq urinib ko'ring.");
      throw httpError("Urinishlar limiti tugadi. Keyinroq urinib ko'ring.", 429);
    }
    const { resolve } = current.waiter;
    current.waiter = null;
    current.phase = "processing";
    current.message = "Tasdiqlanmoqda...";
    resolve(value);
    return status();
  }

  async function cancel() {
    if (attempt && !attempt.saving && !FINISHED.has(attempt.phase)) {
      await finish(attempt, "cancelled", "Akkaunt ulash bekor qilindi.");
    }
    return status();
  }

  function reset() {
    clearTimeout(attempt?.timer);
    attempt = null;
  }

  return { status, start, submit, cancel, reset };
}

module.exports = { createTelegramLogin };
