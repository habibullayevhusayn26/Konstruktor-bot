"use strict";

/**
 * Log sabablari: xato kodi yoki HTTP javob kodi -> qisqa sabab va nima qilish
 * kerakligi. Kalitlar logda `code` bo'lib saqlanadi, matn ko'rsatishda tanlanadi.
 */

const ERRORS = {
  timeout: ["Vaqt tugadi", "Server belgilangan vaqtda javob bermadi va so'rov to'xtatildi. Kutish vaqtini 30 soniya qiling yoki skript darhol javob qaytarib, ishni fonda davom ettirsin."],
  dns: ["Domen topilmadi", "Bunday domen yo'q yoki DNS sozlanmagan. Havolada xato yo'qligini va domen muddati tugamaganini tekshiring."],
  dnsfail: ["DNS javob bermadi", "Domen manzilini aniqlab bo'lmadi. Ko'pincha vaqtinchalik holat; takrorlansa, domenning DNS sozlamalarini tekshiring."],
  refused: ["Ulanish rad etildi", "Server ishlayapti, lekin bu portda hech narsa javob bermayapti. Sayt dasturi ishga tushganini va port to'g'riligini tekshiring."],
  reset: ["Ulanish uzildi", "Server javobni tugatmasdan ulanishni yopdi. Dastur qulagan yoki firewall so'rovni to'sgan bo'lishi mumkin."],
  unreachable: ["Serverga yetib bo'lmadi", "Server o'chiq yoki tarmoqda muammo bor. Hosting holatini tekshiring."],
  "ssl-expired": ["SSL sertifikat muddati tugagan", "Sayt sertifikatini yangilang."],
  "ssl-host": ["SSL sertifikat boshqa domenniki", "Sertifikat bu domen uchun berilmagan. Havoladagi domenni yoki sertifikatni to'g'rilang."],
  "ssl-self": ["SSL sertifikat ishonchsiz", "Sertifikat o'zi imzolangan yoki zanjiri to'liq emas. Let's Encrypt kabi ishonchli sertifikat o'rnating."],
  ssl: ["SSL xatosi", "Xavfsiz ulanish o'rnatilmadi. Sertifikatni tekshiring; sayt HTTPS'ni qo'llamasa, havolani http:// bilan yozing."],
  blocked: ["Ichki manzil bloklandi", "Domen ichki tarmoq manziliga olib boradi. Faqat internetda ochiq saytlarga so'rov yuboriladi."],
  redirects: ["Redirectlar juda ko'p", "Sayt ketma-ket boshqa manzilga yo'naltirmoqda. Havolaga oxirgi, yakuniy manzilni yozing."],
  protocol: ["Noto'g'ri HTTP javob", "Server tushunarsiz javob qaytardi. Havoladagi port va http/https to'g'riligini tekshiring."],
  headers: ["Headerlar o'qilmadi", "Saqlangan headerlarni ochib bo'lmadi. Ish sahifasida ularni qayta kiriting."],
};

const STATUSES = {
  400: ["Noto'g'ri so'rov", "Server so'rov ma'lumotini qabul qilmadi. Havola parametrlari va POST ma'lumotini tekshiring."],
  401: ["Ruxsat yo'q", "Kalit yoki login kerak. «🔑 Headerlar» ga to'g'ri Authorization kalitini kiriting."],
  403: ["Taqiqlangan", "Server so'rovni rad etdi. Kalit huquqlarini tekshiring; Cloudflare kabi himoya botni to'sayotgan bo'lishi ham mumkin."],
  404: ["Sahifa topilmadi", "Bu manzilda sahifa yo'q. Havolani tekshiring."],
  405: ["Usul mos emas", "Sahifa bu so'rov turini qabul qilmaydi. GET va POST ni almashtirib ko'ring."],
  408: ["Server kutib charchadi", "Server so'rovni o'z vaqtida qabul qilib ulgurmadi. Takrorlansa, server yuklamasini tekshiring."],
  413: ["Yuborilgan ma'lumot katta", "POST ma'lumotini kichraytiring."],
  429: ["So'rovlar juda ko'p", "Sayt so'rovlar sonini chekladi. Jadvalda intervalni kattaroq qiling."],
  500: ["Server ichki xatosi", "Saytdagi skript xato bilan tugadi. Saytning o'z loglarini tekshiring."],
  502: ["Sayt dasturi javob bermadi", "Oraliq server ishlayapti, lekin ortidagi dastur ishlamayapti yoki qayta ishga tushmoqda."],
  503: ["Xizmat vaqtincha ishlamayapti", "Server band, ta'mirda yoki bepul hostingda uxlab qolgan. Takrorlansa, hosting holatini tekshiring."],
  504: ["Sayt dasturi kechikdi", "Oraliq server ortidagi dasturni kutib charchadi. Skriptni tezlashtiring yoki ishni fonda bajaring."],
};

function errorCode(error) {
  const code = String(error.code || "");
  if (code in ERRORS) return code;
  if (["ENOTFOUND", "ENODATA"].includes(code)) return "dns";
  if (["ETIMEOUT", "ESERVFAIL", "EREFUSED", "EAI_AGAIN"].includes(code)) return "dnsfail";
  if (code === "ETIMEDOUT") return "timeout";
  if (code === "ECONNREFUSED") return "refused";
  if (["ECONNRESET", "EPIPE"].includes(code)) return "reset";
  if (["EHOSTUNREACH", "ENETUNREACH"].includes(code)) return "unreachable";
  if (code === "CERT_HAS_EXPIRED") return "ssl-expired";
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return "ssl-host";
  if (/SELF_SIGNED|UNABLE_TO_(VERIFY|GET_ISSUER)/.test(code)) return "ssl-self";
  if (code === "EPROTO" || /CERT|SSL|TLS/.test(code)) return "ssl";
  if (code.startsWith("HPE_")) return "protocol";
  return null;
}

/** { title, hint } — muvaffaqiyatli natija uchun null. */
function explain({ ok, status, code, error }) {
  if (ok) return null;
  if (status) {
    const [title, hint] = STATUSES[status] || (
      status >= 500 ? ["Server xatosi", "Muammo sayt tomonida. Saytning o'z loglarini tekshiring."]
        : status >= 400 ? ["So'rov rad etildi", "Havola, headerlar va so'rov turini tekshiring."]
          : ["Kutilmagan javob", "Faqat 200-299 kodli javob muvaffaqiyatli hisoblanadi. Yakuniy manzilni kiriting."]);
    return { title, hint };
  }
  const known = ERRORS[code];
  return known ? { title: known[0], hint: known[1] } : { title: error || "Noma'lum xato", hint: null };
}

module.exports = { errorCode, explain };
