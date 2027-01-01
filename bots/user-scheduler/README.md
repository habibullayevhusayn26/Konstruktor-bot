# User Bot — rejalashtirilgan postlar

## Asosiy panel

`/start` bosilganda quyidagi qismlar ko'rinadi:

- **Auto xabar** — chatlarni tanlash, xabarni rejalashtirish, interval, jadval,
  ko'rib chiqish va yuborishni boshlash yoki to'xtatish
- **Shaxsiydan xabar** — akkauntdagi mavjud shaxsiy chatlardan bir nechtasini
  tanlash yoki barcha shaxsiy chatlarni tanlab, bittadan xabar yuborish: matn, izohli media, albom yoki yangi formatdagi xabar.
  Chatlarni tanlash alohida Telegram Mini App oynasida ochiladi; ro'yxatni
  qidirish va bir nechta chatni belgilash mumkin. Yuborishdan oldin xabar va
  qabul qiluvchilar soni ko'rib chiqilib tasdiqlanadi; guruhlar, kanallar va
  botlar chiqarib tashlanadi. Tasdiqlash oynasidagi **Keyinroq yuborish** orqali xabar
  bir marta, aytilgan vaqtda yuboriladi («ertaga 10:00 da»). Rejalar shu bo'limdagi
  **Rejalashtirilganlar** ro'yxatida turadi va vaqti kelguncha bekor qilinadi. Qabul
  qiluvchilar rejalashtirilgan paytdagi ro'yxat bo'yicha olinadi. Xabar Telegram'ning native
  copy/forward amali bilan o'zgarmasdan ketadi; buning uchun u ulangan akkauntning o'zidan
  botga yuborilishi va yuborilguncha chatdan o'chirilmasligi kerak (oddiy matn bundan mustasno).
  **Istisnolar** ro'yxatidagi chatlarga «Barcha shaxsiy chatlarga» yuborishda xabar bormaydi;
  ular shaxsiy chatlar yoki akkaunt kontaktlari orasidan tanlanadi.
- **Biznes ma'lumotlari** — AI agent mijozlarga javobda tayanadigan narx, manzil,
  ish vaqti, aloqa va savol-javoblar
- **Statistika** — bugungi, 7 kunlik va jami yuborishlar, AI javoblari, mijozlar
  hamda xato bergan chatlar
- **Premium tarif** — bepul va Premium imkoniyatlarini ko'rish, Stars, **Avto to'lov**
  yoki balans orqali tarif xarid qilish
- **Akkaunt** — Telegram sessiyasi holati, balans va balansni to'ldirish

## AI agent

- Ketma-ket kelgan xabarlar yig'iladi va 1,2 soniya jimlikdan keyin bitta javob beriladi.
- Egasi suhbatga o'zi yozsa, AI shu chatda 30 daqiqa jim turadi. Vaqtni **Akkaunt**
  bo'limida o'zgartirish yoki o'chirish mumkin. Server qayta ishga tushsa, pauza bekor bo'ladi.
- **Akkaunt → AI ish vaqti**: AI doim, faqat ish vaqtidan tashqari yoki faqat ish vaqtida
  javob beradi. Ish kunlari va soatlari Toshkent vaqti bo'yicha tanlanadi.
- Suhbatdosh telefon raqami qoldirsa yoki buyurtma bermoqchi bo'lsa, egasiga xabar boradi.
- Sinov yoki Premium tugaganda foydalanuvchiga bir marta xabar yuboriladi. Gemini
  kalitlari ishlamay qolsa, bot egasiga xabar boradi (bir sabab uchun soatiga bir marta).
- Server yangilanganda sinovi yoki Premium'i faol akkauntlar avtomatik qayta ulanadi.

## Bir nechta jadval

**Auto xabar → Jadvallar** bo'limida Premium foydalanuvchi 10 tagacha jadval yaratadi.
Har birining o'z xabari, chatlari va intervali bor. Bepul tarifda 1 ta jadval ishlaydi;
Premium tugasa, qo'shimcha jadvallar to'xtatiladi, lekin o'chirilmaydi.

## Tarif limitlari

Bot egasi **/admin → ⭐ Premium → 📏 Tarif limitlari** bo'limida Bepul va Premium
qoidalarini alohida o'zgartiradi: chatlar soni, jadvallar soni, eng qisqa interval, matn
variantlari va rejalashtirilgan shaxsiy xabarlar soni. Bepul tarif uchun AI sinov muddati
va xabar oxiridagi reklama ham shu yerda. Interval 10 soniyadan qisqa bo'lmaydi.
O'zgarish darhol kuchga kiradi va tarif matnlarida ham ko'rinadi. Limitdan ortiq jadvallar
navbatdagi yuborishda to'xtaydi, lekin o'chirilmaydi. Chatlar limiti yangi chat qo'shishda
tekshiriladi, tanlab bo'lingan chatlar qoladi. Quyidagi va yuqoridagi sonlar — standart qiymatlar.

## Aniq vaqtda yuborish

Foydalanuvchi vaqtni bot chatiga oddiy gap bilan yozadi, tugma kerak emas: «har kuni
09:00 da yubor», «dushanba va juma kechki 6 da», «ertaga 15:00 da bir marta», «to'xtat».
AI uni jadvalga aylantiradi, bot natijani ko'rsatadi va jadvalni ishga tushiradi (xabar yoki
chat tanlanmagan bo'lsa, nima yetishmayotganini aytadi). Vaqt Toshkent bo'yicha. Bot
belgilangan vaqtda ishlamay, 1 soatdan ko'p kechiksa, o'sha post yuborilmaydi va egasiga
xabar boradi. **Interval** tugmasi orqali interval kiritilsa, aniq vaqtlar bekor bo'ladi.

## Akkaunt cheklangan bo'lsa

Telegram `USER_BANNED_IN_CHANNEL` yoki `PEER_FLOOD` qaytarsa va bunday chatlar xabar
yetib borganlaridan kam bo'lmasa, jadval o'zi to'xtaydi va egasiga @SpamBot orqali
tekshirish tushuntiriladi. Birorta ham xabar ketmay 3 ta shunday javob kelsa, qolgan
chatlarga urinilmaydi. Faqat ayrim guruhlar bloklagan bo'lsa, jadval davom etadi.

## Matn variantlari

**Auto xabar → Matn variantlari** bo'limida bitta jadvalga 10 tagacha xabar qo'shiladi.
Har yuborishda navbatdagi variant barcha chatlarga ketadi.

## Akkaunt va xabar yuborish

Auto xabar va shaxsiy xabar bo'limlari uchun avval **Akkaunt** ichidan sessiya
orqali o'zingizga tegishli Telegram akkauntni ulang. Balansni to'ldirish uchun
bot egasi TolovAPI'ni sozlagan bo'lishi kerak.

Marketdan **User Bot — rejalashtirilgan postlar** turini yarating va yangi
botning shaxsiy chatida `/start` yuboring. Botdan istalgan foydalanuvchi
foydalanishi mumkin: har bir odam o'z akkaunti, xabari, chatlari va jadvalini
alohida boshqaradi. Foydalanuvchilar bir-birining akkaunt sessiyasi yoki
sozlamalarini ko'rmaydi. **Mini App orqali akkauntni ulash** tugmasini bosib,
telefon raqamingizni xalqaro formatda kiriting. Telegram yuborgan bir martalik
login kodini Mini App ichiga yozing; 2FA yoqilgan bo'lsa, parol ham shu Mini
App'da so'raladi. Kod va parol bot chatiga yuborilmaydi.

Mini App login kodi va 2FA parolini ulanish vaqtida serverga uzatadi. Har bir
foydalanuvchining ulangan akkaunt sessiyasi mavjud `TOKEN_SECRET` kaliti bilan
shifrlanib alohida MongoDB yozuvida saqlanadi. Mini App rozilik tasdig'ini
talab qiladi, Telegram `initData` ni serverda tekshiradi, login ma'lumotlari log
yoki bazaga yozilmaydi. Kalit yo'qolsa yoki almashtirilsa, sessiyani tiklab
bo'lmaydi. Faqat o'zingizga tegishli akkauntni ulang.

Mini App Telegram ichida ochiladi va ommaviy **HTTPS** manzil talab qiladi.
Render'da `RENDER_EXTERNAL_URL` avtomatik ishlatiladi; boshqa hostingda
`PUBLIC_API_URL` ni sozlang. Lokal sinov uchun HTTPS tunnel kerak.

Serverda `TELEGRAM_API_ID` va `TELEGRAM_API_HASH` ni
[my.telegram.org](https://my.telegram.org) dan olib sozlang. Render deployida
`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_BOT_TOKEN`, `MONGODB_URI` va
`TOKEN_SECRET` environment secrets sifatida kiriting.

Chat tanlash bo'limida Telegram'ning guruh va kanal tanlash tugmalari chiqadi.
Telegram ro'yxatidan tanlangan chat botga `chat_shared` orqali yuboriladi;
akkaunt chat a'zosi bo'lishi kifoya, admin huquqi talab qilinmaydi. Tanlangan
chatni qayta tanlash uni jadvaldan olib tashlaydi. Telegram akkauntda yozish
huquqi bo'lmagan joyga post yuborilmasligi mumkin; xato egasiga bildiriladi.

Takrorlanadigan xabar uchun matn, media, fayl yoki forwardni botga yuboring.
Xabar nusxasi o'rniga uning shaxsiy chatdagi Telegram xabar ID'si saqlanadi;
yuborishda Telegram'ning native copy/forward amallari ishlatiladi. Shuning
uchun media va formatlash saqlanadi, boshqa foydalanuvchidan forward qilingan
xabar forward holida qoladi, akkaunt egasining o'z xabari esa forward belgisisiz
nusxalanadi. Premium emoji va manba xabaridagi tugmalar ham Telegram native
copy/forward amallari orqali uzatiladi. Albom bir nechta xabar ID'si bilan birga
saqlanadi. Manba xabar o'chirilgan yoki Telegram tomonidan nusxalashga ruxsat
berilmagan bo'lsa, yuborish xato sifatida egasiga bildiriladi.

Saqlashdan oldin Telegram botdagi manba xabar bilan shaxsiy akkauntdagi MTProto
xabar ID'si moslashtiriladi. Agar Bot API va MTProto xabar ID'lari farq qilsa,
matnli xabarlar matn bo'yicha xavfsiz qayta yuborilishi uchun fallback ishlaydi;
media/fayl uchun xabar qayta yuborilishi talab qilinishi mumkin.

Xabar, manzillar va intervalni tanlab, oldindan ko'rib, tasdiqlagandan keyin
birinchi post darhol yuboriladi; keyingilari 10 soniyadan 30 kungacha tanlangan
intervalda takrorlanadi. **Jadvalni to'xtatish** keyingi yuborishlarni to'xtatadi;
allaqachon yuborilayotgan xabar tugashi mumkin. Akkauntni uzish Telegram
sessiyasini ham bekor qiladi.

Intervalni `soat:daqiqa:soniya` formatida kiriting (masalan, `00:00:10`).
Telegram tez-tez yuborishni cheklashi mumkin; 10 soniyalik oraliq qo'yilgan
bo'lsa ham, Telegram tomonidan vaqtinchalik limit qo'llanishi ehtimoli bor.

User Bot egasi `/admin` panelidagi **Foydalanuvchini boshqarish** bo'limida
Telegram ID orqali shu bot foydalanuvchisini qidirishi, balansini belgilashi,
Premium'ni 1/3/12 oyga uzaytirishi yoki o'chirishi mumkin. User ID asosiy
boshqaruv paneli va Premium/balans ko'rinishlarida ko'rsatiladi.

User Bot Premium’ni Telegram Stars, TolovAPI orqali karta yoki avval to'ldirilgan
User Bot balansi bilan sotib olish mumkin. Balansni ham TolovAPI orqali to'ldirish
mumkin. Bot egasi admin panelidan 1, 3 va 12 oylik Stars hamda so'm narxlarini
o'zgartiradi.

TolovAPI ulanishini User Bot egasi botning `/admin` panelidagi Premium
sozlamalaridan o'rnatadi: Shop ID va Shop Key alohida kiritiladi. Shop Key
`TOKEN_SECRET` yordamida shifrlanib bazada saqlanadi, panelda qayta ko'rsatilmaydi
va kiritilgan xabar o'chiriladi. `TOKEN_SECRET` qiymatini o'zgartirish
shifrlangan kalitlarni ochib bo'lmasligiga olib keladi; kalitni almashtirish
uchun paneldan Shop Key'ni qayta kiriting. TolovAPI to'lov holati har 3 soniyada
tekshiriladi; har bir to'lov ko'pi bilan 5 daqiqa amal qiladi. Balans to'ldirish
uchun bu muddat summa yuborilgan zahoti boshlanadi; TolovAPI qaytargan amal
qilish vaqti muddatni qisqartirmaydi. Public webhook talab qilinmaydi. Balans
to'ldirishda foydalanuvchi kiritgan summaga kamida 1 so'm qo'shiladi; faol
to'lovlar bilan takrorlanmasligi uchun keyingi to'lovlarda summa oshirib
boriladi. Bot foydalanuvchiga yuborilishi kerak bo'lgan aniq summani ko'rsatadi.
Har bir yaratilgan to'lov uchun Tranzaksiya ID beriladi;
bot egasi `/admin` → Premium bo'limidan ID bo'yicha qidirib, to'lov holati va
tafsilotlarini ko'rishi mumkin. Summa band bo'lsa, TolovAPI taklif qilgan
summani foydalanuvchi tasdiqlagandan keyingina yangi to'lov yaratiladi.
