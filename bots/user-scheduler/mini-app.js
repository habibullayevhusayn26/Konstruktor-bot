"use strict";

(() => {
  const telegram = window.Telegram?.WebApp;
  const appMatch = window.location.pathname.match(/\/user-scheduler\/app\/(\d+)\/?$/);
  const $ = (id) => document.getElementById(id);
  const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

  const STEP = { phone: 0, code: 1, password: 1, email: 1, "email-code": 1, done: 2 };
  const INPUT_PHASES = ["code", "password", "email", "email-code"];
  const POLL_MS = 1200;
  const REQUEST_TIMEOUT_MS = 40_000;
  const RESEND_SECONDS = 60;

  let view = "phone";
  let phoneNumber = "";
  let codeLength = 5;
  let epoch = 0; // har bir amal oshiradi: undan oldin ketgan so'rovning eski javobi tashlab yuboriladi
  let polling = false;
  let submitted = ""; // javobi kutilayotgan bosqich; o'sha bosqich qaytsa, kiritilgan qiymat noto'g'ri
  let resendTimer = null;

  /* ---------- Ko'rinish ---------- */
  function applyTheme() {
    const dark = telegram?.initData
      ? telegram.colorScheme === "dark"
      : window.matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    const base = dark ? "#06212b" : "#d3ecee";
    try {
      telegram.setHeaderColor(base);
      telegram.setBackgroundColor(base);
    } catch { /* eski Telegram: standart rang qoladi */ }
  }
  applyTheme();
  // Telegram kuchsiz Android qurilmani User-Agent'da LOW deb belgilaydi: u yerda shisha xiralashtirilmaydi.
  document.documentElement.classList.toggle("lite", /Telegram-Android.*;\s*LOW\)/i.test(navigator.userAgent));

  function haptic(kind) {
    try {
      if (kind === "tick") telegram.HapticFeedback.impactOccurred("light");
      else telegram.HapticFeedback.notificationOccurred(kind);
    } catch { /* qo'llanmaydi */ }
  }

  function replay(element, className) {
    element.classList.remove(className);
    void element.offsetWidth;
    element.classList.add(className);
  }

  function setStatus(name, message = "", type = "") {
    const status = $(`${name}Status`);
    status.textContent = message;
    status.className = `status${type ? ` ${type}` : ""}`;
  }

  function setBusy(name, busy) {
    if (name === "code") {
      $("otp").classList.toggle("join", busy);
      $("otpInput").readOnly = busy;
      return;
    }
    $(`${name}Btn`).classList.toggle("busy", busy);
    $(name).readOnly = busy;
    validate(name);
  }

  function showError(name, message) {
    setStatus(name, message, "bad");
    const target = name === "code" ? $("otp") : $(`${name}Group`);
    target.classList.add(name === "code" ? "bad" : "err");
    replay(target, "shake");
    haptic("error");
  }

  function clearError(name) {
    $(name === "code" ? "otp" : `${name}Group`).classList.remove("bad", "err");
    setStatus(name);
  }

  function show(name) {
    if (name === view) return;
    const back = STEP[name] < STEP[view];
    $(`v-${view}`).hidden = true;
    const next = $(`v-${name}`);
    next.classList.toggle("back", back);
    next.hidden = false;
    if (STEP[name] !== STEP[view]) {
      document.body.dataset.step = STEP[name];
      replay($("lens"), "flow");
      [...$("steps").querySelectorAll("span")].forEach((label, index) => {
        label.classList.toggle("on", index === STEP[name]);
      });
    }
    view = name;
    window.scrollTo(0, 0);
    try {
      // Kod olish uchun boshqa chatga o'tganda oyna bexosdan yopilib qolmasin.
      if (STEP[name] === 1) telegram.enableClosingConfirmation();
      else telegram.disableClosingConfirmation();
    } catch { /* qo'llanmaydi */ }
  }

  document.addEventListener("pointerdown", (event) => {
    const button = event.target.closest?.(".btn");
    if (!button) return;
    const box = button.getBoundingClientRect();
    button.style.setProperty("--px", `${event.clientX - box.left}px`);
    button.style.setProperty("--py", `${event.clientY - box.top}px`);
  }, { passive: true });

  /* ---------- Maydonlar ---------- */
  function normalizePhoneNumber(value) {
    let digits = String(value || "").replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
    if (digits.startsWith("00")) digits = `+${digits.slice(2)}`;
    if (digits && !digits.startsWith("+")) digits = `+${digits}`;
    return digits.slice(0, 16);
  }

  function formatPhone(number) {
    if (number.startsWith("+998")) {
      const rest = number.slice(4);
      return ["+998", rest.slice(0, 2), rest.slice(2, 5), rest.slice(5, 7), rest.slice(7)].filter(Boolean).join(" ");
    }
    return number.replace(/(\d{3})(?=\d)/g, "$1 ");
  }

  const rules = {
    phone: () => /^\+[1-9]\d{7,14}$/.test(phoneNumber) && $("agree").checked,
    password: () => $("password").value.length > 0,
    email: () => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test($("email").value.trim()),
    "email-code": () => /^\d{3,12}$/.test($("email-code").value.trim()),
  };
  function validate(name) {
    const button = $(`${name}Btn`);
    button.disabled = button.classList.contains("busy") || !rules[name]();
  }

  let previousPhone = "";
  $("phone").addEventListener("input", (event) => {
    const input = event.target;
    const typed = input.value;
    const raw = typed.replace(/\D/g, "");
    // Bir zumda 9 raqam tushsa (avto to'ldirish, qo'yish) — bu kodsiz O'zbekiston raqami.
    const pasted = raw.length === 9 && !typed.includes("+") && raw.length - previousPhone.length > 1;
    const digitsBeforeCaret = typed.slice(0, input.selectionStart).replace(/\D/g, "").length;
    const atEnd = input.selectionStart === typed.length;
    phoneNumber = normalizePhoneNumber(pasted ? `+998${raw}` : typed);
    input.value = formatPhone(phoneNumber);
    if (!atEnd) {
      // O'rtadan tahrirlanganda kursor joyida qoladi.
      let position = 0;
      for (let seen = 0; position < input.value.length && seen < digitsBeforeCaret; position++) {
        if (/\d/.test(input.value[position])) seen++;
      }
      input.setSelectionRange(position, position);
    }
    previousPhone = phoneNumber.replace(/\D/g, "");
    clearError("phone");
    validate("phone");
  });
  $("agree").addEventListener("change", () => {
    haptic("tick");
    validate("phone");
  });
  for (const name of ["password", "email", "email-code"]) {
    $(name).addEventListener("input", () => {
      clearError(name);
      validate(name);
    });
  }
  $("eye").addEventListener("click", () => {
    const shown = $("password").type === "password";
    $("password").type = shown ? "text" : "password";
    $("eye").setAttribute("aria-pressed", String(shown));
    $("eye").setAttribute("aria-label", shown ? "Parolni yashirish" : "Parolni ko'rsatish");
    $("password").focus();
  });

  /* ---------- Kod kataklari ---------- */
  function buildCells(length) {
    codeLength = Math.min(8, Math.max(3, Number(length) || 5));
    $("otpInput").maxLength = codeLength;
    $("otpCells").replaceChildren(...Array.from({ length: codeLength }, (_, index) => {
      const cell = document.createElement("div");
      cell.className = "cell";
      cell.style.setProperty("--shift", (codeLength - 1) / 2 - index);
      cell.style.setProperty("--n", index);
      return cell;
    }));
    renderCells();
  }

  function renderCells() {
    const { value } = $("otpInput");
    const focused = document.activeElement === $("otpInput") && !$("otpInput").readOnly;
    [...$("otpCells").children].forEach((cell, index) => {
      const digit = value[index] || "";
      if (cell.textContent !== digit) {
        cell.replaceChildren();
        if (digit) {
          const text = document.createElement("span");
          text.textContent = digit;
          cell.append(text);
          replay(cell, "pop");
        }
      }
      cell.classList.toggle("active", focused && index === Math.min(value.length, codeLength - 1));
    });
  }

  $("otpInput").addEventListener("input", () => {
    const input = $("otpInput");
    if (input.readOnly) return;
    input.value = input.value.replace(/\D/g, "").slice(0, codeLength);
    clearError("code");
    haptic("tick");
    renderCells();
    if (input.value.length === codeLength) void submit("code", input.value);
  });
  for (const type of ["focus", "blur"]) $("otpInput").addEventListener(type, renderCells);

  function startResendTimer() {
    window.clearInterval(resendTimer);
    const until = Date.now() + RESEND_SECONDS * 1000; // ilova fonda turganda ham to'g'ri sanaydi
    const tick = () => {
      const left = Math.ceil((until - Date.now()) / 1000);
      $("resend").disabled = left > 0;
      $("resend").textContent = left > 0
        ? `Qayta yuborish 0:${String(Math.min(left, 59)).padStart(2, "0")}`
        : "Kodni qayta yuborish";
      if (left <= 0) window.clearInterval(resendTimer);
    };
    resendTimer = window.setInterval(tick, 1000);
    tick();
  }

  /* ---------- Server ---------- */
  const pathPrefix = window.location.pathname.replace(/\/user-scheduler\/app\/\d+\/?$/, "");
  const apiBase = `${pathPrefix}/user-scheduler/api/${appMatch?.[1]}`;

  async function request(action, payload = {}) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let response;
    let result;
    try {
      response = await fetch(`${apiBase}/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        credentials: "omit",
        signal: controller.signal,
        body: JSON.stringify({ initData: telegram.initData, ...payload }),
      });
      result = await response.json().catch(() => null);
    } catch {
      throw new Error("Server bilan aloqa yo'q. Internetni tekshirib, qayta urinib ko'ring.");
    } finally {
      window.clearTimeout(timer);
    }
    if (!response.ok || !result) {
      const error = new Error(result?.error || "Server javob bermadi. Birozdan keyin qayta urinib ko'ring.");
      error.status = response.status;
      throw error;
    }
    return result;
  }

  /** Jarayon holatini kuzatadi; aloqa uzilsa to'xtamaydi, qayta urinadi. */
  async function poll() {
    if (polling) return;
    polling = true;
    let failures = 0;
    while (polling) {
      await wait(POLL_MS * Math.min(4, failures + 1));
      if (!polling) break;
      if (document.hidden) continue;
      const started = epoch;
      try {
        const state = await request("status");
        if (failures >= 3) setStatus(view, "");
        failures = 0;
        if (started === epoch && polling) render(state);
      } catch (error) {
        failures++;
        if (failures === 3 && started === epoch && view !== "done") setStatus(view, error.message, "bad");
      }
    }
  }

  async function submit(name, value) {
    epoch++;
    const mine = epoch;
    submitted = name;
    clearError(name);
    setBusy(name, true);
    if (name === "code") {
      setStatus("code", "Tekshirilmoqda");
      $("otpInput").blur();
    }
    try {
      const state = await request(name, { value });
      if (mine !== epoch) return;
      epoch++;
      render(state);
      void poll();
    } catch (error) {
      if (mine !== epoch) return;
      submitted = "";
      reject(name, error.message);
      // 409/429: server boshqa bosqichga o'tgan, haqiqiy holat olinadi.
      if (error.status === 409 || error.status === 429) void sync(error.message);
    }
  }

  /** Qiymat qabul qilinmadi: maydon tozalanib, qayta kiritishga ochiladi. */
  function reject(name, message) {
    setBusy(name, false);
    showError(name, message);
    if (name === "code") {
      $("otpInput").value = "";
      renderCells();
      $("otpInput").focus({ preventScroll: true });
      return;
    }
    if (name === "password" || name === "email-code") {
      $(name).value = "";
      validate(name);
    }
    $(name).focus({ preventScroll: true });
  }

  async function sync(message = "") {
    const started = epoch;
    try {
      const state = await request("status");
      if (started === epoch) render(message && state.phase !== view ? { ...state, message } : state);
    } catch { /* navbatdagi so'rov ko'rsatadi */ }
  }

  async function start() {
    epoch++;
    const mine = epoch;
    submitted = "";
    clearError("phone");
    setBusy("phone", true);
    $("phone").blur();
    try {
      const state = await request("start", { phoneNumber, consent: true });
      if (mine !== epoch) return;
      render(state);
      void poll();
    } catch (error) {
      if (mine !== epoch) return;
      show("phone");
      setBusy("phone", false);
      showError("phone", error.message);
      // Oldingi urinish hali ochiq yoki akkaunt allaqachon ulangan.
      if (error.status === 409) {
        await sync();
        void poll();
      }
    }
  }

  async function cancel() {
    epoch++;
    const mine = epoch;
    polling = false;
    submitted = "";
    window.clearInterval(resendTimer);
    try {
      await request("cancel");
      if (mine === epoch) render({ phase: "idle" });
    } catch (error) {
      if (mine === epoch) setStatus(view, error.message, "bad");
    }
  }

  function render(state) {
    const { phase, message = "" } = state;
    if (phase === "connecting" || phase === "processing") {
      setBusy(view, true);
      if (view !== "code") setStatus(view, message);
      return;
    }
    if (INPUT_PHASES.includes(phase)) {
      if (submitted === phase) {
        submitted = "";
        reject(phase, message);
        return;
      }
      if (view === phase) return; // o'zgarish yo'q: foydalanuvchi yozayotganiga tegilmaydi
      if (submitted) haptic("success");
      submitted = "";
      openInput(phase, state);
      return;
    }
    polling = false;
    submitted = "";
    window.clearInterval(resendTimer);
    if (phase === "success" || phase === "connected") {
      show("done");
      haptic("success");
      if (phase === "success") window.setTimeout(() => telegram.close(), 2500);
      return;
    }
    // idle, error, cancelled
    show("phone");
    setBusy("phone", false);
    if (phase === "error") showError("phone", message || "Akkauntni ulab bo'lmadi. Qaytadan urinib ko'ring.");
    else setStatus("phone");
  }

  function openInput(phase, state) {
    setBusy("phone", false);
    setBusy(phase, false);
    clearError(phase);
    if (phase === "code") {
      $("otpInput").value = "";
      buildCells(state.codeLength);
      $("codeSub").textContent = state.deliveryType === "sms"
        ? `${codeLength} xonali kod SMS orqali yuborildi. Uni hech kimga bermang.`
        : `${codeLength} xonali kod Telegram'dagi rasmiy chatga yuborildi. Uni hech kimga bermang.`;
      startResendTimer();
    } else {
      $(phase).value = "";
      validate(phase);
      if (phase === "password") {
        $("passwordSub").textContent = state.passwordHint
          ? `Telegram'da o'rnatgan parolingizni kiriting. Eslatma: ${state.passwordHint}`
          : "Telegram'da o'rnatgan parolingizni kiriting.";
      }
      if (phase === "email-code") {
        $("emailCodeSub").textContent = state.emailPattern
          ? `Kod ${state.emailPattern} manziliga yuborildi.`
          : "Kod emailingizga yuborildi.";
      }
    }
    show(phase);
    (phase === "code" ? $("otpInput") : $(phase)).focus({ preventScroll: true });
  }

  /* ---------- Tugmalar ---------- */
  $("phoneForm").addEventListener("submit", (event) => {
    event.preventDefault();
    if (!$("phoneBtn").disabled) void start();
  });
  for (const name of ["password", "email", "email-code"]) {
    $(`${name}Form`).addEventListener("submit", (event) => {
      event.preventDefault();
      if ($(`${name}Btn`).disabled) return;
      void submit(name, name === "password" ? $(name).value : $(name).value.trim());
    });
  }
  $("resend").addEventListener("click", async () => {
    $("resend").disabled = true;
    await cancel();
    if (view !== "phone") return;
    // Sahifa yangilangan bo'lsa raqam saqlanmagan: uni qayta kiritish kerak.
    if (phoneNumber) await start();
    else setStatus("phone", "Yangi kod olish uchun raqamni qayta kiriting.");
  });
  document.querySelectorAll("[data-cancel]").forEach((button) => button.addEventListener("click", cancel));
  $("closeBtn").addEventListener("click", () => telegram.close());

  if (!telegram?.initData || !appMatch) {
    $("phone").disabled = true;
    $("agree").disabled = true;
    setStatus("phone", "Bu sahifani Telegram'da, botdagi tugma orqali oching.", "bad");
    return;
  }
  telegram.ready();
  telegram.expand();
  telegram.onEvent("themeChanged", applyTheme);
  void sync().then(() => {
    if (view !== "phone" || $("phoneBtn").classList.contains("busy")) void poll();
  });
})();
