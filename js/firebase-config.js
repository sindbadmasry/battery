/* =====================================================================
   إعدادات قاعدة البيانات السحابية (Firebase) — الخطوات في FIREBASE_SETUP.md

   مشروع Firebase واحد للبرنامج كله، وكل الورش المشتركة بداخله وكل ورشة
   معزولة عن غيرها.

   هذه القيم من: Project settings › General › Your apps › Config.
   ليست كلمة سر: كل موقع يستخدم Firebase يرسلها للمتصفح، والحماية من
   قواعد الأمان (firestore.rules).

   للتجربة بدون قاعدة البيانات اجعل apiKey فارغاً في نسختك المحلية: يعمل
   البرنامج في وضع المعاينة والبيانات على هذا الجهاز فقط.
   ===================================================================== */
window.FIREBASE_CONFIG = {
    apiKey: 'AIzaSyAXzVl8dORJAbJJgkThsIM7bjPcwJdeSfc',
    authDomain: 'korasat-hesap.firebaseapp.com',
    projectId: 'korasat-hesap',
    storageBucket: 'korasat-hesap.firebasestorage.app',
    messagingSenderId: '296597632313',
    appId: '1:296597632313:web:29f0c652ed4755faf2a4e8'
};
