# متصفح ويب داخل Zoho (Zoho Web Browser)

أداة تتيح لك تصفّح **أي موقع إنترنت** من داخل **Zoho Creator** أو **Zoho Mail**.

---

## 1) لماذا لا يكفي وضع `<iframe>` مباشرة؟

لو وضعت `<iframe src="https://google.com">` في صفحة Zoho ستظهر لك صفحة فارغة أو رسالة رفض.
السبب أن أغلب المواقع ترسل رؤوس حماية تمنع عرضها داخل إطار:

| الرأس | المعنى |
|---|---|
| `X-Frame-Options: DENY / SAMEORIGIN` | ممنوع العرض داخل iframe |
| `Content-Security-Policy: frame-ancestors 'none'` | نفس المنع بصيغة أحدث |

هذا قرار من المتصفح نفسه، ولا يمكن تجاوزه من داخل Zoho (لا بـ HTML ولا بـ Deluge).
**الحل الوحيد العملي:** خادم وسيط (Proxy) يجلب الصفحة نيابةً عنك، ويحذف رؤوس المنع،
ويعيد كتابة كل الروابط لتبقى داخل المتصفح. هذا ما يقدمه هذا المشروع.

```
 ┌──────────── Zoho Creator / Zoho Mail ────────────┐
 │  صفحة أو Widget                                   │
 │   └── iframe ──► خادمك (server/)                  │
 │                   ├── واجهة المتصفح (شريط عنوان، رجوع، تحديث)
 │                   └── /p/https/site.com/...  ──► الموقع الحقيقي
 └───────────────────────────────────────────────────┘
```

## 2) محتويات المشروع

| المسار | الوظيفة |
|---|---|
| `server/server.js` | الخادم الوسيط (Node.js بدون أي مكتبات خارجية) |
| `server/public/index.html` | واجهة المتصفح: شريط عنوان، رجوع/تقدم، تحديث، مواقع سريعة، بحث |
| `server/public/client.js` | سكربت يُحقن في كل صفحة ليبقي التنقل وطلبات JavaScript داخل المتصفح |
| `server/test/` | اختبارات (`npm test`) |
| `zoho-creator/page-snippet.html` | كود جاهز للصق في **صفحة Creator** (أسهل طريقة) |
| `zoho-creator/widget/app/widget.html` | **Widget** لـ Creator |
| `zoho-mail/` | **eWidget** للوحة الجانبية في Zoho Mail |
| `deluge/fetch_page.deluge` | بديل بسيط بدون خادم (عرض نص الصفحة فقط) |

## 3) الخطوة الأولى: نشر الخادم

اختر **ACCESS_TOKEN** سرياً طويلاً (مثلاً ناتج `openssl rand -hex 24`). بدونه يصبح خادمك
بروكسي مفتوحاً لأي شخص على الإنترنت.

### الخيار (أ) داخل منظومة Zoho نفسها: Zoho Catalyst AppSail (موصى به)

1. ثبّت أداة Catalyst: `npm install -g zcatalyst-cli` ثم `catalyst login`.
2. أنشئ مشروعاً في [console.catalyst.zoho.com](https://console.catalyst.zoho.com).
3. من داخل مجلد `server/` شغّل `catalyst init` واختر **AppSail**، ثم:
   - Stack: **Node.js 20** أو أحدث
   - أمر التشغيل (Startup command): `node server.js`
4. `catalyst deploy`
5. من الكونسول: AppSail → خدمتك → **Environment Variables** → أضف `ACCESS_TOKEN`.
6. انسخ رابط الخدمة (مثل `https://web-browser-xxxx.development.catalystappsail.com`).

> الخادم يقرأ المنفذ تلقائياً من `X_ZOHO_CATALYST_LISTEN_PORT` كما تطلب Catalyst.

### الخيار (ب) أي استضافة أخرى (VPS، Render، Railway، Fly.io …)

```bash
cd server
docker build -t zoho-web-browser .
docker run -d -p 9000:9000 -e ACCESS_TOKEN=سرّك zoho-web-browser
```
أو بدون Docker: `ACCESS_TOKEN=سرّك node server.js` (يتطلب Node.js 20+).
**يجب** أن يعمل خلف **HTTPS** (Zoho يعمل على https ولن يعرض iframe بـ http).

### تجربة محلية

```bash
cd server
ACCESS_TOKEN=test node server.js
# افتح: http://localhost:9000/?zwb_token=test
```

## 4) الخطوة الثانية: إضافته داخل Zoho

### أ) Zoho Creator — صفحة HTML (أسرع طريقة، دقيقتان)

1. افتح تطبيقك → **Pages** → أنشئ صفحة جديدة (مثلاً `Web_Browser`).
2. أضف عنصر **HTML Snippet** والصق محتوى `zoho-creator/page-snippet.html`.
3. غيّر `YOUR-PROXY-DOMAIN` و `CHANGE-ME`.
4. لفتح موقع معين مباشرة أضف Page Parameter باسم `url`، ثم استخدم رابطاً مثل:
   `#Page:Web_Browser?url=https://example.com`
   (مفيد لزر داخل تقرير يفتح موقع العميل أو رابط الشحنة مثلاً).

### ب) Zoho Creator — Widget

1. ثبّت أداة ZET: `npm install -g zoho-extension-toolkit`
2. `zet init` → اختر **Zoho Creator** → ادخل المجلد الناتج.
3. استبدل `app/widget.html` بالملف `zoho-creator/widget/app/widget.html` وعدّل القيمتين في أعلاه.
4. `zet pack` → يُنشئ ملف zip داخل `dist/`.
5. في Creator: **Settings → Widgets → Create** → ارفع ملف الـ zip، واجعل مسار الصفحة الرئيسية `/widget.html`.
6. افتح أي صفحة → اسحب عنصر **Widget** واختر الـ widget.

### ج) Zoho Mail — eWidget في اللوحة الجانبية

1. `zet init` → اختر **Zoho Mail**.
2. انسخ `zoho-mail/plugin-manifest.json` و `zoho-mail/app/widget.html` فوق الملفات الناتجة (عدّل القيمتين).
3. `zet pack` ثم ارفع الحزمة من **Zoho Mail → Settings → Developer Space → Develop Extension**
   (أو Zoho Developer Console / Sigma)، وفعّلها لحسابك.
4. سيظهر المتصفح في **اللوحة الجانبية** أثناء قراءة أي رسالة.

## 5) كيف يعمل (للمطورين)

- كل موقع يُحمَّل عبر مسار بالشكل: `/p/https/example.com/path?x=1`
- الخادم يحذف `X-Frame-Options` و `Content-Security-Policy` (والنسخ داخل `<meta>`).
- يعيد كتابة: `href`, `src`, `action`, `srcset`, `poster`, `style`, `url()` في CSS، `@import`، `meta refresh`، `<base>`، وتحويلات `Location`.
- يحوّل ترميزات عربية قديمة مثل `windows-1256` إلى UTF-8 تلقائياً.
- الكوكيز: يعيد تحديد نطاق كوكيز كل موقع على مسار `/p/<scheme>/<host>/` مع `SameSite=None; Secure; Partitioned` لتعمل داخل iframe، فيمكن تسجيل الدخول في كثير من المواقع.
- السكربت المحقون `client.js` يعترض: `fetch`, `XMLHttpRequest`, `window.open`, `history.pushState`, وخصائص `src/href` للعناصر التي ينشئها JavaScript، ويمنع Service Workers.
- أي طلب "هارب" مثل `/api/data` يُعاد توجيهه للموقع الصحيح اعتماداً على `Referer`.
- الواجهة تستقبل/ترسل رسائل `postMessage`:
  - `{type:'zwb:nav', url, title}` عند كل تنقل (يمكن للـ widget حفظ السجل في Creator).
  - أرسل `{type:'zwb:open', url}` من الصفحة الأم لفتح موقع برمجياً.

### إعدادات الخادم (متغيرات البيئة)

| المتغير | الافتراضي | الوصف |
|---|---|---|
| `ACCESS_TOKEN` | — | **ضروري** في الإنتاج. يُمرَّر مرة واحدة عبر `?zwb_token=` ثم يُحفظ في كوكي |
| `PORT` | 9000 | (أو `X_ZOHO_CATALYST_LISTEN_PORT` في Catalyst) |
| `BLOCKED_HOSTS` | — | مواقع محظورة، مفصولة بفواصل: `facebook.com,tiktok.com` |
| `ALLOW_PRIVATE_NETWORKS` | 0 | اتركه 0: يمنع الوصول لعناوين داخلية (حماية SSRF) |
| `TIMEOUT_MS` | 25000 | مهلة جلب الصفحة |
| `MAX_REWRITE_BYTES` | 20MB | أقصى حجم لصفحة HTML/CSS |
| `USER_AGENT` | Chrome | هوية المتصفح المرسلة للمواقع |

## 6) حدود يجب أن تعرفها (بصراحة)

- **Google / Gmail / YouTube / Facebook / Microsoft / البنوك**: لديها حماية متقدمة ضد البروكسي
  (فحص JavaScript، CAPTCHA، WebSockets). التصفح العادي يعمل غالباً، لكن **تسجيل الدخول فيها لن يعمل**.
- **WebSockets** غير مدعومة (دردشة مباشرة، بعض التطبيقات اللحظية).
- قد تختلف بعض المواقع المعقدة جداً (تطبيقات SPA ثقيلة) في السلوك.
- كل الترافيك يمر بخادمك: أي شخص يملك الـ token يرى المواقع عبر IP خادمك. لا تشارك الـ token علناً.
  ملاحظة: الـ token مكتوب داخل كود الـ widget/الصفحة، فأي مستخدم للتطبيق يستطيع رؤيته — هذا مقبول
  للاستخدام الداخلي فقط.
- احترم شروط استخدام المواقع التي تتصفحها.

## 7) البديل بدون خادم (Deluge فقط)

`deluge/fetch_page.deluge` يجلب HTML بـ `invokeurl` ويعرضه في صفحة Creator. يعمل للصفحات النصية
البسيطة فقط: لا JavaScript، ولا تنقل حقيقي، ولا تسجيل دخول. لذلك الخادم الوسيط هو الحل الحقيقي.

## 8) الاختبارات

```bash
cd server && npm test
```
تشغّل موقعاً وهمياً يمنع الـ iframe وتتحقق من: إزالة رؤوس المنع، إعادة كتابة الروابط والـ CSS،
التحويلات، الكوكيز، طلبات POST، الترميز العربي، والحماية من الوصول للشبكة الداخلية.
