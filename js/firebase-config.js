/* =====================================================================
   إعدادات قاعدة البيانات السحابية (Firebase) — الخطوات في FIREBASE_SETUP.md

   مشروع Firebase واحد للبرنامج كله، وكل الورش المشتركة بداخله وكل ورشة
   معزولة عن غيرها.

   apiKey: من صفحة المشروع › Project settings › General › Web API Key.
   ليس كلمة سر: كل موقع يستخدم Firebase يرسله للمتصفح، والحماية من
   قواعد الأمان (firestore.rules).

   طالما apiKey فارغ يعمل البرنامج في وضع المعاينة: البيانات على هذا
   الجهاز فقط.
   ===================================================================== */
window.FIREBASE_CONFIG = {
    apiKey: '',
    authDomain: 'korasat-hesabat.firebaseapp.com',
    projectId: 'korasat-hesabat'
};
