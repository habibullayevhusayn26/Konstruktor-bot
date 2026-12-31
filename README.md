# Telegram bot konstruktori

## Bot yaratish

Foydalanuvchi konstruktor botda tayyor turini tanlaydi va BotFather tokenini
yuboradi. Qolgan sozlamalar avtomatik bajariladi:

Uzoq davom etadigan shaxsiy chat amallarida bot nuqtalari o'zgarib turadigan
loading matnini ko'rsatib, amal tugagach xabarni o'chiradi. Yangi bot tokenini
tekshirish va ishga tushirish paytida ham loading ko'rsatiladi.

- QR generator / scanner: standart qora-oq QR-kod yaratadi va rasm ichidagi
  QR-kodni ham o'qiydi.
- Nickname shrift generator: 17 xil Unicode variantini alohida bosiladigan,
  clipboard'ga nusxa oluvchi tugmalar bilan ko'rsatadi.
- Kanal postiga matn qo'shish: havola, format va emoji mavjud matnni tanlangan
  kanalning har bir yangi matnli postiga yoki media caption'iga qo'shadi.
- Watermark bot: bosh menyuda **Shablonlar** va **Pechat bosish** tugmalari
  mavjud. Yangi shablon yaratayotganda nom kiriting; mavjud shablon nomini ham
  o'zgartirish mumkin. Shablonni o'chirish uchun tasdiqlash talab qilinadi. Har
  bir shablon ichida logo, shakl, logo o'lchami (8%, 10%, 20%, 30%) va joylashuv
  alohida sozlanadi. Buyruqsiz yuborilgan rasm uchun bot ishlatiladigan shablonni
  so'raydi. Rasmni Telegram photo yoki PNG/JPG/WebP kabi image fayl qilib
  yuborish mumkin.
- AI Chat bot: Telegramda Gemini bilan suhbatlashadi. Rasm yasaydi,
  internetdan rasm va yangi ma'lumot topadi. Gemini tokenlari va limitlar bot
  ichidagi AI admin panelida boshqariladi. **Astra Plus** tarifi
  so'rov va rasm limitini 2 baravar oshiradi. To'lov kartaga o'tkaziladi, bot egasi
  Mini App orqali ulagan akkauntdagi @CardXabarBot xabarlaridan summani o'zi topib
  tasdiqlaydi (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH` va HTTPS manzil kerak).
- Zayavka bot: maxfiy va ommaviy kanal/guruhlarga kelgan qo'shilish so'rovlarini
  avtomatik (darhol yoki kechikish bilan) yoki admin panel orqali qo'lda qabul/rad
  qiladi. Bir nechta kanal ulash, har biriga alohida rejim, salom xabari,
  "so'rov bilan" havola yaratish, ommaviy qabul/rad, statistika (CSV eksport: zayavkalar ro'yxati va kunlik hisobot) va qo'shimcha
  adminlar mavjud. Botni chatga "Foydalanuvchilarni taklif qilish" huquqi bilan
  admin qiling, so'ng bot ichida /start bosing.
- Cron Job bot: foydalanuvchi bergan havolaga jadval bo'yicha GET yoki POST
  so'rov yuboradi (interval, har kuni belgilangan vaqtda yoki cron ifoda,
  Toshkent vaqti). Har bir ishning oxirgi 50 ta logi saqlanadi, sayt xato bersa
  va qayta tiklansa xabar keladi, ketma-ket 25 xatodan keyin ish to'xtaydi. Ish
  egasi har bir ishga header (shifrlab saqlanadi) qo'shib, kutish vaqtini 10 yoki
  30 soniya qilishi mumkin. Bot egasi `/admin` → **Cron ishlar** bo'limida barcha ishlar, loglar va limitlarni
  boshqaradi. **Cron Plus** tarifi ish soni va intervalni
  oshiradi: to'lov kartaga o'tkaziladi, bot egasi Mini App orqali ulagan akkauntdagi
  @CardXabarBot xabarlaridan o'zi tasdiqlanadi (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`
  va HTTPS manzil kerak). Ichki tarmoq manzillariga so'rov yuborilmaydi. Render'ning bepul
  tarifida server uxlab qolsa ishlar kechikadi: `/health` manziliga tashqi
  ping sozlang yoki pullik tarifdan foydalaning.

- Test bot (1–4-sinf): matematika, ingliz tili va ona tili savollarini Gemini
  (`gemini-3.5-flash-lite`) tuzadi va ikkinchi so'rovda qayta yechib tekshiradi. Bir
  o'quvchiga tushgan savol boshqa hech kimga chiqmaydi. Kalit `/admin` → **Gemini API**
  bo'limida qo'shiladi; kalit bo'lmasa yoki limiti tugasa, 300 ta tayyor savoldan
  ishlatilmaganlari beriladi. Hammasi oddiy tugmalar bilan, Mini App'siz ishlaydi.
  Belgilangan foizga (standart 60%) yetgan o'quvchi ismi yozilgan sertifikat oladi.
  `/admin` → **Test boshqaruvi**: natijalar va CSV, savol qo'shish (matn yoki .txt) va
  o'chirish, sertifikat raqamini tekshirish, savollar soni, o'tish foizi, maktab nomi.
  Sertifikatga imzo o'rniga botning nomi va @username'i yozilgan pechat bosiladi. «📤 Ulashish» tugmasi sertifikat rasmini tanlangan chatga yuboradi; buning uchun
  @BotFather'da `/setinline` yoqilishi kerak, aks holda faqat havola ulashiladi. Sertifikat foni `images/sertifikat-fon.png` (2480×1754) faylidan olinadi,
  fayl bo'lmasa oddiy fon chiziladi. Fonni almashtirgach serverni qayta ishga tushiring.
- Video muqova bot: foydalanuvchi video va rasm yuboradi (tartibi farqsiz), bot rasmni
  videoga muqova (preview) qilib qaytaradi. Video yuklab olinmaydi, `sendVideo` ga
  `file_id` va `cover` beriladi, shuning uchun hajm cheklovi yo'q va izoh saqlanadi.
  Fayl qilib yuborilgan video va dumaloq video qayta yuklanadi (20 MB gacha). Bir nechta
  videoga bitta rasm qo'yish yoki videoga rasm bilan javob berib muqovani almashtirish mumkin.

Kanal-footer botni ishga tushirgach `/start` yuboring, tag matnini o'rnating,
kanal tanlash tugmasini bosing va admin bo'lgan kanalingizni tanlang. Telegram
botni kanalga `can_edit_messages` huquqi bilan admin sifatida qo'shishni
tasdiqlashni so'raydi. Odatda botga admin huquqlarini berish uchun kanalda
`can_promote_members` huquqi talab qilinadi. Botni qo'shishni Telegram ichida
o'zingiz tasdiqlaysiz. O'rnatish, ko'rish, o'chirish va yoqib/o'chirish tugmalari
bot ichida mavjud.

Watermark botda `/start` yuboring. **Shablonlar** bo'limida Namuna1, Namuna2
**Shablonlar** bo'limida yangi shablon qo'shib, unga nom bering; nomini keyin
ham o'zgartira olasiz. Kerak bo'lmagan shablonni tasdiqlash oynasi orqali
o'chiring. Har bir shablon ichida logo, shakl, o'lcham (8%, 10%, 20%, 30%) va
joylashuvini sozlang. **Pechat bosish** tugmasi orqali shablonni tanlab rasm
yuboring. Rasmni buyruqsiz yuborsangiz ham bot shablon tanlashni taklif qiladi.
Tugmalarda rangli emoji ishlatiladi; ularning fon rangi Telegram tomonidan
boshqariladi.

## Balans, trial va tariflar

Har bir yangi bot 3 kunlik bepul sinov bilan ishga tushadi. Trial tugaganda
boshlang'ich va birinchi oylik to'lov balansdan olinadi; keyingi to'lovlar
kalendar oyida bir marta olinadi. Standart narx barcha bot turlari uchun
10 000 so'm boshlang'ich va 1 000 so'm/oy. Balans yetmasa bot vaqtincha
to'xtaydi; mablag' tushib, qarzdorlik yechilgach bot avtomatik qayta ishga tushadi.
Tariflar bot yaratilgan paytda belgilanadi, adminning keyingi tarif o'zgarishi
faqat yangi yaratiladigan botlarga ta'sir qiladi.

Konstruktor admini (`ADMIN_IDS`) `/start` → **Admin panel** → **Tariflar va
to'lovlar** bo'limida bot turlarini yoqib/o'chiradi, narxlarni
`boshlang'ich/oylik` shaklida o'zgartiradi, Stars kursini hamda karta orqali
to'lov ko'rsatmalarini sozlaydi. Shu tugmalar orqali bot turini marketga
qo'yish yoki marketdan olib tashlash mumkin. Standart Stars kursi 100
Stars = 25 000 so'm. Har bir bot turi uchun admin namuna bot username'ini yoki
`t.me` havolasini ham sozlaydi; foydalanuvchi marketda tavsifni va namuna botni
ko'radi. Namuna botni o'chirish uchun admin `/clear` yuboradi.

Ishlash tezligi uchun obunachi yozuvlari va foydalanuvchi profillari qisqa
muddat keshda saqlanadi, kanal a'zoligi qayta-qayta tekshirilmaydi va saqlangan
botlar cheklangan parallelizm bilan ishga tushiriladi.

Foydalanuvchi balansni Telegram Stars bilan avtomatik yoki karta o'tkazmasi
qilib, chekni yuborish orqali to'ldiradi. Karta o'tkazmasi admin tomonidan
tekshirilib tasdiqlanmaguncha balansga qo'shilmaydi. Stars to'lovlari Telegram
invoice orqali tekshiriladi. Chek va tasdiqlash xabari admin bilan shaxsiy
chatda pin qilinadi.

Foydalanuvchi **Profil** bo'limida Telegram ID'si, balansi va ishlayotgan
botlari sonini ko'radi. Konstruktor admin panelida foydalanuvchini ID orqali
topib, balansini o'rnatish, botlarini ko'rish, foydalanuvchini bloklash yoki
unga xabar yuborish mumkin. Admin yuborgan xabarlar Telegram `copyMessage`
orqali ko'chiriladi; format, media va custom emoji entitilari saqlanadi.

Bot matnlari va tugmalaridagi emojilar yuborishdan oldin premium (custom)
emojiga aylantiriladi (bots/premium-emojis.js dagi ID ro'yxati). Tugmalarda
bosh emoji ikonka bo'ladi. Telegram premium emojini rad etsa, xabar oddiy
emoji bilan qayta yuboriladi va 10 daqiqa premium urinilmaydi.

Har bir yaratilgan bot uchun `bots/generated/<bot-id>.js` fayli hosil bo'ladi.
Token bu faylga yozilmaydi; u MongoDB'da shifrlangan holda saqlanadi. Fayl deploy
yoki restart'dan keyin bazadagi bot yozuvidan qayta yaratiladi. Tayyor bot
shablonlari `bots/qr-generator.js` va `bots/nickname-font.js` fayllarida.

**Botlarim** → bot → **API tokenni almashtirish**: bot egasi istalgan turdagi botining
tokenini yangilaydi yoki uni boshqa botga o'tkazadi. Yozuvning `_id` si o'zgarmaydi,
shuning uchun ma'lumotlar va to'lov muddati saqlanadi; Telegram ID `telegramId` maydonida
turadi. Yangi token bilan bot ishga tushmasa, avvalgisi qaytariladi.

## Bot admin paneli

Har bir tayyor bot egasi o'z botida `/admin` yuborib:

- foydalanuvchilar statistikasini ko'radi;
- salomlashuv matnini o'zgartiradi;
- obunachilarga xabar yuboradi;
- majburiy obuna kanalini sozlaydi yoki o'chiradi.

AI Chat botda ommaviy xabarga qo'shimcha imkoniyatlar bor (`bots/broadcast-extras.js`):

- matnda va media ostidagi matnda `{ism}`, `{username}`, `{kun}`; zaxira matn: `{ism|do'stim}`;
- tugmalar: havola, javob xabari, AI vazifa, bot bo'limi, so'rovnoma;
- tugmalar `broadcast_buttons_<bot-id>`, so'rovnoma javoblari `broadcast_answers_<bot-id>`
  kolleksiyasida saqlanadi. O'zgaruvchisiz va tugmasiz xabar avvalgidek `copyMessage` bilan ketadi.

Majburiy obuna uchun admin panelda kanalning `@username` yoki ID'sini yuboring.
Bot o'sha kanalga administrator qilib qo'shilgan bo'lishi kerak. Shunda bot
foydalanuvchi kanal a'zoligini tekshiradi.

## Lokal ishga tushirish

1. `.env.example` faylidan `.env` nusxa oling:
   `Copy-Item .env.example .env`.
2. `TELEGRAM_BOT_TOKEN`, `MONGODB_URI`, `TOKEN_SECRET` va `CRON_SECRET`
   qiymatlarini kiriting. `CRON_SECRET` uchun
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   bajaring.
   `TOKEN_SECRET` yaratish uchun:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   Kalitni doimiy saqlang; almashtirilsa bazadagi tokenlarni ochib bo'lmaydi.
3. Ixtiyoriy `ADMIN_IDS` qiymatiga konstruktor adminlarining Telegram ID'larini
   vergul bilan yozing.
4. `npm install`, so'ng `npm start` bajaring (Node.js 20.9 yoki yangiroq).

## Render va cron

Render Blueprint'ni `render.yaml` orqali yarating. `TELEGRAM_BOT_TOKEN`,
`MONGODB_URI` va `TOKEN_SECRET` secret'larini Render sozlamalariga kiriting.
`TOKEN_SECRET` lokal `.env` va Render'da bir xil bo'lishi kerak.
Cron-job.org'da har 14 daqiqada HTTP GET so'rovini
`https://<render-xizmati>.onrender.com/cron` manziliga yuboring va
`X-Cron-Secret` header'iga Render'dagi `CRON_SECRET` qiymatini kiriting. Endpoint
kechikkan trial va oylik to'lovlarni tekshiradi hamda balansni yechadi. `/health`
Render health check uchun; u billing amalini bajarmaydi.
#   K o n s t r u k t o r - b o t  
 