/* =====================================================================
   The platform owner's page (admin.html): the workshops and their
   subscriptions, renewal requests, payments, plans and prices.
   It has a session of its own (a Firebase app named "platform"), so it can
   stay open beside a workshop on the same device. It cannot read a
   workshop's sales or customers: the database rules refuse it.
   ===================================================================== */
(function () {
    'use strict';
    const DAY = Sub.DAY, num = v => { const n = Number(v); return isFinite(n) ? n : 0; };
    let fb = null, auth = null, db = null, FV = null, emulator = '', stops = [];

    function init() {
        if (fb) return;
        fb = firebase.initializeApp(window.FIREBASE_CONFIG, 'platform');
        auth = fb.auth(); db = fb.firestore(); FV = firebase.firestore.FieldValue;
        emulator = localStorage.getItem('wsh_emulator') || '';                // development only
        db.settings({ ignoreUndefinedProperties: true, merge: true });
        if (emulator) { db.useEmulator(emulator, 8080); auth.useEmulator('http://' + emulator + ':9099', { disableWarnings: true }); }
    }
    /** Accounts of the workshops are created beside this page's own session, not in its place. */
    async function helperAuth() {
        const x = firebase.apps.find(a => a.name === 'platform-users') || firebase.initializeApp(window.FIREBASE_CONFIG, 'platform-users'), a = x.auth();
        if (emulator && !a.__emu) { a.useEmulator('http://' + emulator + ':9099', { disableWarnings: true }); a.__emu = true; }
        await a.setPersistence(firebase.auth.Auth.Persistence.NONE);
        return a;
    }
    const errText = e => ({
        'auth/invalid-credential': 'البريد أو كلمة المرور غير صحيحة', 'auth/invalid-login-credentials': 'البريد أو كلمة المرور غير صحيحة', 'auth/wrong-password': 'البريد أو كلمة المرور غير صحيحة', 'auth/user-not-found': 'البريد أو كلمة المرور غير صحيحة',
        'auth/invalid-email': 'اكتب بريد إلكتروني صحيح', 'auth/email-already-in-use': 'الاسم أو البريد مسجل بالفعل', 'auth/weak-password': 'كلمة المرور 6 أحرف على الأقل', 'auth/too-many-requests': 'محاولات كثيرة: انتظر قليلاً',
        'auth/network-request-failed': 'لا يوجد اتصال بالإنترنت', 'auth/operation-not-allowed': 'فعّل Email/Password من Firebase › Authentication › Sign-in method',
        'auth/configuration-not-found': 'تسجيل الدخول لم يُفعّل في المشروع: Firebase › Authentication › Get started',
        'permission-denied': 'قاعدة البيانات رفضت العملية: تأكد إن ملف firestore.rules منشور', 'unavailable': /[\u0600-\u06FF]/.test((e && e.message) || '') ? e.message : 'قاعدة البيانات لا ترد: راجع الاتصال بالإنترنت'
    })[(e && e.code) || ''] || (/api-key/.test((e && e.code) || '') ? 'المفتاح apiKey في إعدادات Firebase غير صحيح' : (e && e.message) || String(e));

    // ---------------- is the Firebase project ready?
    const STEPS = { config: 'إعدادات المشروع', auth: 'تسجيل الدخول', db: 'قاعدة البيانات', rules: 'قواعد الأمان' };
    /** What the project still lacks, asked over plain HTTPS because the SDK reports most of it as "offline".
        Returns the steps [{ key, title, ok, text, link }]; ok: true | false | null (no clear answer, or it waits for the step before it),
        and nobody: true when it is certain that no one runs the platform yet. */
    async function checkProject() {
        const c = window.FIREBASE_CONFIG, page = 'https://console.firebase.google.com/project/' + c.projectId + '/';
        const accounts = emulator ? 'http://' + emulator + ':9099/identitytoolkit.googleapis.com/v1/' : 'https://identitytoolkit.googleapis.com/v1/';
        const docs = (emulator ? 'http://' + emulator + ':8080' : 'https://firestore.googleapis.com') + '/v1/projects/' + c.projectId + '/databases/(default)/documents/';
        const ask = async (url, body) => {
            const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 9000);
            try {
                const r = await fetch(url + '?key=' + encodeURIComponent(c.apiKey), Object.assign({ signal: stop.signal, cache: 'no-store' }, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}));
                const e = ((await r.json().catch(() => ({}))) || {}).error || {};
                return { http: r.status, why: (e.details || []).map(d => d.reason).filter(Boolean).join(' '), said: String(e.message || '') };
            } catch (e) { return { http: 0, why: '', said: '' }; } finally { clearTimeout(timer); }
        };
        // an account nobody has, the document every visitor may read, and one that the published rules hide from everybody
        const [a, d, o] = await Promise.all([ask(accounts + 'accounts:signInWithPassword', { email: Sub.emailFor('000000', 'check'), password: 'not-a-password', returnSecureToken: true }), ask(docs + 'Platform/setup'), ask(docs + 'Check/open')]);
        const has = (x, re) => re.test(x.why + ' ' + x.said), OFF = /SERVICE_DISABLED|has not been used|it is disabled/i, denied = x => x.http === 403 && !x.why, empty = x => x.http === 404 && /^Document .*not found/i.test(x.said), read = x => x.http === 200 || empty(x);
        const out = [], step = (key, ok, text, link) => out.push({ key, title: STEPS[key], ok, text: ok === true ? '' : text || '', link: /^https/.test(link) ? link : page + link });
        const badKey = [a, d].some(x => has(x, /API_KEY_INVALID|API key not valid|API key expired|API_KEY_EXPIRED/i)), blocked = [a, d].some(x => has(x, /REFERRER_BLOCKED|API_KEY_SERVICE_BLOCKED|referer/i));
        const enabled = has(a, /INVALID_LOGIN_CREDENTIALS|EMAIL_NOT_FOUND|INVALID_PASSWORD|TOO_MANY_ATTEMPTS/), unset = has(a, /CONFIGURATION_NOT_FOUND/) || has(a, OFF), shut = has(a, /PASSWORD_LOGIN_DISABLED|OPERATION_NOT_ALLOWED/);
        if (badKey) step('config', false, 'المفتاح apiKey غير صحيح: انسخ كود الإعداد من جديد من General › Your apps، وضعه في js/firebase-config.js', 'settings/general');
        else if (blocked) step('config', false, 'المفتاح مسموح لمواقع أو خدمات معينة: أضف عنوان الموقع ده في Browser key', 'https://console.cloud.google.com/apis/credentials?project=' + c.projectId);
        else step('config', enabled || unset || shut ? true : null, '', 'settings/general');
        step('auth', enabled ? true : unset || shut ? false : null, unset ? 'اضغط Get started، ومن Sign-in method افتح Email/Password وفعّل أول اختيار ثم Save' : shut ? 'من Sign-in method افتح Email/Password وفعّل أول اختيار ثم Save' : '', 'authentication/providers');
        const old = has(d, /Datastore Mode/i), none = has(d, /does not exist/i) || has(d, OFF), there = read(d) || denied(d);
        step('db', there ? true : old || none ? false : null, old ? 'القاعدة بنظام Datastore والبرنامج يحتاج Firestore: اعمل مشروع جديد' : none ? 'اضغط Create database: النوع Standard، والاسم (default)، ومكان قريب من عملائك، وابدأ بـ Production mode' : '', 'firestore');
        step('rules', read(d) && denied(o) ? true : denied(d) || (read(d) && read(o)) ? false : null,
            denied(d) ? 'قواعد البرنامج غير منشورة: انسخها، وافتح الصفحة، وامسح الموجود والصقها، ثم Publish' : read(o) ? 'القواعد الحالية مفتوحة لأي شخص: انسخ قواعد البرنامج والصقها مكانها، ثم Publish' : none ? 'بعد إنشاء قاعدة البيانات' : '', 'firestore/rules');
        return { steps: out, nobody: empty(d) };
    }
    const blankShop = () => ({ name: '', phone: '', username: 'admin', password: '', plan: '', months: '', days: 14, amount: '', method: '', ref: '' });
    /** Easy to read out, hard to guess: no letters that look alike. */
    function newPassword() { const a = 'abcdefghjkmnpqrstuvwxyz23456789'; return Array.from(crypto.getRandomValues(new Uint32Array(8)), n => a[n % a.length]).join(''); }
    const userRec = (name, role) => ({ Username: name, Username_Key: name.toLowerCase(), Role: role, Store: 'الرئيسي', Active: true, Created: new Date().toISOString(), U_: FV.serverTimestamp() });

    window.platformApp = () => ({
        U, Sub,
        localMode: !!window.LOCAL_MODE,
        /** wait | check (the Firebase project lacks something) | setup (nobody runs the platform yet) | login | in */
        gate: 'wait', gateNote: '',
        me: { uid: '', email: '' },
        f: { name: 'الورشة', email: '', password: '', password2: '', phone: '' },
        busy: false, toasts: [], ask: null,
        tab: 'shops', q: '', filter: 'all',
        shops: [], requests: [], payments: [], loaded: false, now: Date.now(),
        settings: Object.assign({}, Sub.DEFAULTS),
        /** The open workshop, and the forms of its dialog. */
        s: null, users: [], renew: {}, edit: {}, note: '', login: { user: null, password: '' },
        add: null, ready: null, sf: null,

        init() {
            document.documentElement.setAttribute('data-theme', localStorage.getItem('wsh_theme') || 'light');
            init();
            setInterval(() => { this.now = Date.now(); }, 60000);
            auth.onAuthStateChanged(u => this.signedIn(u));
        },
        async signedIn(u) {
            if (this.busy) return;                                            // setup() and signIn() go on by themselves
            try {
                if (u && (await db.collection('PlatformAdmins').doc(u.uid).get()).exists) return this.enter(u);
                const done = (await db.collection('Platform').doc('setup').get()).exists;
                if (u && done) { await auth.signOut(); this.gateNote = 'هذا الحساب ليس من إدارة المنصة'; }
                if (!done && await this.lacking()) return;
                this.gate = done ? 'login' : 'setup';
            } catch (e) {
                if (await this.lacking()) return;
                this.gate = this.nobody ? 'setup' : 'login'; this.gateNote = errText(e);         // a weak connection: the right card all the same
            }
        },
        // ---------------- the Firebase project before the first run
        steps: [], nobody: false, checking: false, project: (window.FIREBASE_CONFIG || {}).projectId || '',
        /** Shows what the project still lacks. False when nothing is known to be missing. */
        async lacking() {
            if (this.localMode) return false;
            this.checking = true;
            Object.assign(this, await checkProject().catch(() => ({ steps: [], nobody: false })), { checking: false });
            if (!this.steps.some(x => x.ok === false)) return false;
            this.gate = 'check';
            return true;
        },
        async recheck() { if (!(await this.lacking())) location.reload(); },
        async copyRules() {
            const text = await fetch('firestore.rules', { cache: 'no-store' }).then(r => (r.ok ? r.text() : '')).catch(() => '');
            if (/rules_version/.test(text)) this.copy(text); else this.toast('افتح ملف firestore.rules من مجلد البرنامج وانسخ كل اللي فيه', 'error');
        },
        async run(fn) {
            if (this.busy) return false;
            this.busy = true;
            try { await fn(); return true; } catch (e) { this.toast(errText(e), 'error'); return false; } finally { this.busy = false; }
        },
        toast(message, type) {
            const id = Date.now() + Math.random();
            this.toasts = this.toasts.concat({ id, message, type: type || 'success' }).slice(-3);
            setTimeout(() => { this.toasts = this.toasts.filter(t => t.id !== id); }, type === 'error' ? 6000 : 3000);
        },
        confirm(message, fn, danger) { this.ask = { message, fn, danger: !!danger }; },
        yes() { const a = this.ask; this.ask = null; if (a) a.fn(); },

        // ---------------- the owner
        /** First run: this account becomes the owner of the platform; nobody can register a workshop before that. */
        async setup() {
            const f = this.f;
            if (!f.name.trim()) return this.toast('اكتب اسم البرنامج', 'error');
            if (f.password !== f.password2) return this.toast('كلمتا المرور غير متطابقتين', 'error');
            await this.run(async () => {
                let u;
                try { u = (await auth.createUserWithEmailAndPassword(f.email.trim(), f.password)).user; }
                catch (e) { if (e.code !== 'auth/email-already-in-use') throw e; u = (await auth.signInWithEmailAndPassword(f.email.trim(), f.password)).user; }
                const b = db.batch(), now = Date.now();
                b.set(db.collection('PlatformAdmins').doc(u.uid), { Email: u.email, Created: now });
                b.set(db.collection('Platform').doc('setup'), { Uid: u.uid, Created: now });
                b.set(db.collection('Platform').doc('settings'), Object.assign({}, Sub.DEFAULTS, { Name: f.name.trim().slice(0, 60), Support_Phone: Act.latin(f.phone).replace(/[^\d+]/g, ''), Updated: now }));
                await b.commit();
                this.enter(u);
                this.toast('أهلاً بك: المنصة جاهزة لتسجيل الورش');
            });
        },
        async signIn() {
            await this.run(async () => {
                const u = (await auth.signInWithEmailAndPassword(this.f.email.trim(), this.f.password)).user;
                if (!(await db.collection('PlatformAdmins').doc(u.uid).get()).exists) { await auth.signOut(); throw new Error('هذا الحساب ليس من إدارة المنصة'); }
                this.enter(u);
            });
        },
        async forgot() {
            if (!this.f.email.trim()) return this.toast('اكتب البريد الأول', 'error');
            await this.run(async () => { await auth.sendPasswordResetEmail(this.f.email.trim()); this.toast('وصلك رابط تغيير كلمة المرور على البريد'); });
        },
        signOut() { this.confirm('تسجيل الخروج من لوحة الإدارة؟', async () => { stops.forEach(x => x()); stops = []; await auth.signOut(); location.reload(); }); },
        enter(u) {
            this.me = { uid: u.uid, email: u.email }; this.gate = 'in'; this.f.password = ''; this.f.password2 = '';
            const watch = (q, fn) => stops.push(q.onSnapshot(fn, e => this.toast(errText(e), 'error')));
            watch(db.collection('Shops'), s => { this.shops = s.docs.map(d => Object.assign({ Code: d.id }, d.data())); this.loaded = true; if (this.s) this.s = this.shops.find(x => x.Code === this.s.Code) || null; });
            watch(db.collection('SubRequests'), s => { this.requests = s.docs.map(d => d.data()).sort((a, b) => num(a.Created) - num(b.Created)); });
            watch(db.collection('SubPayments').orderBy('Created', 'desc').limit(1000), s => { this.payments = s.docs.map(d => d.data()); });
            watch(db.collection('Platform').doc('settings'), d => { if (d.exists) this.settings = Object.assign({}, Sub.DEFAULTS, d.data()); if (!this.sf) this.resetSettings(); });
        },

        // ---------------- the list
        st(shop) { return Sub.state(shop, this.now); },
        badge(shop) { return Sub.label(this.st(shop).state); },
        group(shop) { const x = this.st(shop); return x.state === 'suspended' ? 'off' : ['grace', 'expired'].includes(x.state) ? 'over' : x.state === 'trial' ? 'trial' : 'on'; },
        soon(shop) { const x = this.st(shop); return ['trial', 'active'].includes(x.state) && x.days <= 7; },
        get counts() {
            const c = { all: this.shops.length, on: 0, trial: 0, soon: 0, over: 0, off: 0 };
            this.shops.forEach(s => { c[this.group(s)]++; if (this.soon(s)) c.soon++; });
            return c;
        },
        filters: [['all', 'الكل'], ['on', 'مشتركة'], ['trial', 'تجربة'], ['soon', 'تنتهي خلال أسبوع'], ['over', 'منتهية'], ['off', 'موقوفة']],
        get list() {
            const q = U.norm(this.q.trim());
            const l = this.shops.filter(s => (this.filter === 'all' || (this.filter === 'soon' ? this.soon(s) : this.group(s) === this.filter)) && (!q || U.norm([s.Name, s.Code, s.Phone, s.Owner, s.City].join(' ')).includes(q)));
            return l.sort(['soon', 'over'].includes(this.filter) ? (a, b) => num(a.Paid_Until) - num(b.Paid_Until) : (a, b) => num(b.Created) - num(a.Created));
        },
        until(s) { return num(s.Paid_Until) ? U.date(num(s.Paid_Until)) : 'بدون نهاية'; },
        left(s) { const x = this.st(s); return !x.until ? '' : x.days > 0 ? 'باقي ' + x.days + ' يوم' : 'منتهي من ' + (1 - x.days) + ' يوم'; },
        seen(s) { const d = Math.floor((this.now - num(s.Last_Seen)) / DAY); return !num(s.Last_Seen) ? '—' : d < 1 ? 'اليوم' : d === 1 ? 'أمس' : 'من ' + d + ' يوم'; },
        paidBy(code) { return this.payments.filter(p => p.Shop === code); },
        monthKey: d => { const x = new Date(num(d)); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0'); },
        get months() {
            const m = {};
            this.payments.forEach(p => { const k = this.monthKey(p.Created); (m[k] = m[k] || { k, n: 0, sum: 0 }).n++; m[k].sum += num(p.Amount); });
            return Object.values(m).sort((a, b) => (a.k < b.k ? 1 : -1));
        },
        get thisMonth() { return (this.months.find(m => m.k === this.monthKey(this.now)) || { sum: 0 }).sum; },

        // ---------------- one workshop
        planOf(id) { return (this.settings.Plans || []).find(p => p.id === id) || null; },
        async open(shop, request) {
            this.s = shop; this.users = []; this.note = ''; this.login = { user: null, password: '' };
            this.edit = { until: num(shop.Paid_Until) ? U.dayKey(new Date(num(shop.Paid_Until))) : '', users: num(shop.Max_Users) || '', stop: shop.Stop_Note || '' };
            this.pick(request ? request.Plan : shop.Plan || ((this.settings.Plans || [])[0] || {}).id, request);
            try {
                const [u, n] = await Promise.all([this.shopRef(shop.Code).collection('Users').get(), db.collection('ShopNotes').doc(shop.Code).get()]);
                if (!this.s || this.s.Code !== shop.Code) return;
                this.users = u.docs.map(d => Object.assign({ uid: d.id }, d.data())).filter(x => !x.Replaced); this.note = n.exists ? n.data().Text || '' : '';
            } catch (e) { this.toast(errText(e), 'error'); }
        },
        shopRef: code => db.collection('Shops').doc(code),
        /** Choosing a plan fills the renewal: months, price and number of users (each can be changed). */
        pick(id, request) {
            const p = this.planOf(id) || {};
            this.renew = { plan: p.id || '', months: (request && request.Months) || p.months || 1, amount: request ? num(request.Price) || '' : p.price || '', users: p.users || '', method: (request && request.Method) || '', ref: (request && request.Ref) || '', note: '' };
        },
        get renewUntil() { return this.s ? Sub.extend(this.s.Status === 'suspended' ? 0 : this.s.Paid_Until, num(this.renew.months), 0, this.now) : 0; },
        async saveRenew() {
            const r = this.renew, s = this.s, p = this.planOf(r.plan) || {}, months = num(r.months);
            if (!(months > 0 && months <= 60)) return this.toast('اكتب عدد الشهور', 'error');
            const until = this.renewUntil, id = 'P' + Date.now().toString(36).toUpperCase();
            const rec = { ID: id, Shop: s.Code, Name: s.Name, Plan: r.plan, Plan_Name: p.name || months + ' شهر', Months: months, Amount: num(r.amount), Method: r.method, Ref: String(r.ref || '').trim(), From: num(s.Paid_Until), Until: until, Created: Date.now() };
            const ok = await this.run(async () => {
                const b = db.batch();
                b.update(this.shopRef(s.Code), { Status: 'active', Plan: r.plan, Paid_Until: until, Max_Users: num(r.users), Stop_Note: '' });
                b.set(db.collection('SubPayments').doc(id), Object.assign({ Note: String(r.note || '').trim(), By: this.me.email }, rec));
                b.set(this.shopRef(s.Code).collection('Billing').doc(id), rec);
                b.delete(db.collection('SubRequests').doc(s.Code));
                await b.commit();
            });
            if (ok) { this.s = null; this.toast('اتجدد اشتراك «' + s.Name + '» لحد ' + U.date(until)); }
        },
        /** More days without a payment (a longer trial, a favour). */
        async addDays(days) {
            const s = this.s, until = Sub.extend(s.Paid_Until, 0, days, this.now);
            if (await this.run(() => this.shopRef(s.Code).update({ Paid_Until: until }))) { this.edit.until = U.dayKey(new Date(until)); this.toast('ساري لحد ' + U.date(until)); }
        },
        async saveEdit() {
            const s = this.s, d = this.edit.until;
            const until = d ? new Date(d + 'T23:59:59').getTime() : 0;
            if (await this.run(() => this.shopRef(s.Code).update({ Paid_Until: until, Max_Users: num(this.edit.users) }))) this.toast('تم الحفظ');
        },
        toggleStop() {
            const s = this.s, stop = s.Status !== 'suspended';
            const go = async () => { if (await this.run(() => this.shopRef(s.Code).update(stop ? { Status: 'suspended', Stop_Note: String(this.edit.stop || '').trim().slice(0, 200) } : { Status: s.Plan ? 'active' : 'trial', Stop_Note: '' }))) this.toast(stop ? 'تم إيقاف الورشة' : 'الورشة شغالة تاني'); };
            if (stop) this.confirm('إيقاف «' + s.Name + '»؟ كل أجهزتها هتقفل فوراً، وبياناتها تفضل محفوظة.', go, true); else go();
        },
        async saveNote() { const s = this.s; if (await this.run(() => db.collection('ShopNotes').doc(s.Code).set({ Shop: s.Code, Text: String(this.note || '').slice(0, 2000), Updated: Date.now() }))) this.toast('تم حفظ الملاحظة'); },
        async toggleUser(u) {
            const rec = { Active: u.Active === false, U_: FV.serverTimestamp() };
            if (await this.run(() => this.shopRef(this.s.Code).collection('Users').doc(u.uid).update(rec))) { u.Active = rec.Active; this.toast(rec.Active ? 'تم تشغيل المستخدم' : 'تم إيقاف المستخدم'); }
        },
        /** Somebody forgot the password: a new account behind the same user name (see Sub.nextAccount), and the old one is closed. */
        async savePassword() {
            const s = this.s, u = this.login.user, pass = String(this.login.password || '').trim();
            if (!u) return;
            if (pass.length < 6) return this.toast('كلمة المرور 6 أحرف على الأقل', 'error');
            const ok = await this.run(async () => {
                const { uid, no } = await Sub.nextAccount(await helperAuth(), s.Code, u.Username, u.Login, pass), all = this.shopRef(s.Code).collection('Users'), b = db.batch(), rec = Object.assign({}, u, { Active: true, Login: no, U_: FV.serverTimestamp() });
                delete rec.uid;
                b.set(all.doc(uid), rec);
                b.update(all.doc(u.uid), { Active: false, Replaced: true, U_: FV.serverTimestamp() });
                b.set(this.shopRef(s.Code).collection('Track').doc('logins'), { [Sub.userKey(u.Username)]: no }, { merge: true });
                await b.commit();
                this.users = this.users.map(x => (x === u ? Object.assign({}, rec, { uid }) : x));
            });
            if (ok) { this.login = { user: null, password: '' }; this.ready = { name: s.Name, code: s.Code, phone: s.Phone, username: u.Username, password: pass }; }
        },
        askPassword(u) { this.login = this.login.user === u ? { user: null, password: '' } : { user: u, password: newPassword() }; },
        async newAccount(code, name, pass) {
            const a = await helperAuth(), email = Sub.emailFor(code, name);
            let cred;
            try { cred = await a.createUserWithEmailAndPassword(email, pass); }
            catch (e) { if (e.code !== 'auth/email-already-in-use') throw e; cred = await a.signInWithEmailAndPassword(email, pass).catch(() => { throw e; }); }     // made a moment ago and not finished
            const uid = cred.user.uid;
            await a.signOut();
            return uid;
        },

        // ---------------- a workshop opened for a customer
        openAdd() { this.add = Object.assign(blankShop(), { password: newPassword(), days: num(this.settings.Trial_Days) || 14 }); },
        pickAdd() { const p = this.planOf(this.add.plan); this.add.months = p ? p.months : ''; this.add.amount = p ? p.price || '' : ''; },
        async saveAdd() {
            const f = this.add, name = f.name.trim(), user = f.username.trim(), phone = Act.latin(f.phone).replace(/[^\d+]/g, ''), p = this.planOf(f.plan);
            if (name.length < 2) return this.toast('اكتب اسم الورشة', 'error');
            if (!user || user.length > 40) return this.toast('اكتب اسم المستخدم', 'error');
            if (p && !(num(f.months) > 0)) return this.toast('اكتب عدد الشهور', 'error');
            const ok = await this.run(async () => {
                let code;
                do { code = Sub.newCode(); } while (this.shops.some(s => s.Code === code));
                const uid = await this.newAccount(code, user, f.password), now = Date.now();
                const until = p ? Sub.extend(0, num(f.months), 0, now) : Sub.extend(0, 0, num(f.days), now), id = 'P' + now.toString(36).toUpperCase(), b = db.batch();
                b.set(this.shopRef(code), { Code: code, Name: name, Owner: user, Owner_Uid: uid, Phone: phone, Created: now, Status: p ? 'active' : 'trial', Plan: p ? p.id : '', Paid_Until: until, Max_Users: p ? num(p.users) : 0, Last_Seen: 0 });
                b.set(this.shopRef(code).collection('Users').doc(uid), userRec(user, 'admin'));
                if (p) {
                    const rec = { ID: id, Shop: code, Name: name, Plan: p.id, Plan_Name: p.name, Months: num(f.months), Amount: num(f.amount), Method: f.method, Ref: String(f.ref || '').trim(), From: now, Until: until, Created: now };
                    b.set(db.collection('SubPayments').doc(id), Object.assign({ Note: '', By: this.me.email }, rec));
                    b.set(this.shopRef(code).collection('Billing').doc(id), rec);
                }
                await b.commit();
                this.ready = { name, code, phone, username: user, password: f.password };
            });
            if (ok) this.add = null;
        },
        get base() { return location.origin + location.pathname.replace(/[^/]*$/, ''); },
        /** Opened from a site, not from a folder on this computer: its links can be sent. */
        hasSite: /^http/.test(location.protocol),
        readyText(r) { return ['بيانات دخول «' + r.name + '»', this.hasSite ? 'الرابط: ' + this.base + '?shop=' + r.code : '', 'كود الورشة: ' + r.code, 'اسم المستخدم: ' + r.username, 'كلمة المرور: ' + r.password, 'غيّر كلمة المرور بعد أول دخول.'].filter(Boolean).join('\n'); },
        wa(phone, text) { window.open('https://wa.me/' + (phone ? U.phoneForWa(phone) : '') + '?text=' + encodeURIComponent(text || ''), '_blank'); },
        copy(text) { const done = () => this.toast('تم النسخ'); if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => window.prompt('انسخ:', text)); else window.prompt('انسخ:', text); },
        remind(s) {
            const x = this.st(s), what = s.Status === 'active' ? 'اشتراك' : 'تجربة';
            this.wa(s.Phone, 'السلام عليكم، ' + what + ' برنامج الورشة لـ «' + s.Name + '» ' + (x.days > 0 ? 'هينتهي يوم ' : 'انتهى يوم ') + this.until(s) + '.\nللتجديد: من الإعدادات › الاشتراك داخل البرنامج، أو رد على الرسالة دي.');
        },

        // ---------------- requests
        shopOf(code) { return this.shops.find(s => s.Code === code) || null; },
        openRequest(r) { const s = this.shopOf(r.Shop); if (s) this.open(s, r); else this.toast('الورشة غير موجودة', 'error'); },
        dropRequest(r) { this.confirm('رفض طلب «' + r.Name + '» وحذفه؟', () => this.run(() => db.collection('SubRequests').doc(r.Shop).delete()), true); },

        // ---------------- settings
        resetSettings() { this.sf = U.clone(Object.assign({}, this.settings, { Plans: (this.settings.Plans || []).map(p => Object.assign({}, p, { price: p.price || '', users: p.users || '' })) })); },
        addPlan() { this.sf.Plans.push({ id: 'p' + Date.now().toString(36), name: '', months: 1, price: '', users: '' }); },
        async saveSettings() {
            const f = this.sf, plans = f.Plans.filter(p => String(p.name || '').trim()).map(p => ({ id: p.id, name: String(p.name).trim().slice(0, 40), months: Math.max(1, Math.round(num(p.months)) || 1), price: num(p.price), users: num(p.users) }));
            const days = Math.round(num(f.Trial_Days));
            if (!(days >= 1 && days <= 90)) return this.toast('أيام التجربة من 1 إلى 90', 'error');
            const ok = await this.run(() => db.collection('Platform').doc('settings').set({ Name: String(f.Name || '').trim().slice(0, 60) || 'الورشة', Trial_Days: days, Signup: !!f.Signup, Support_Phone: Act.latin(f.Support_Phone).replace(/[^\d+]/g, ''), Pay_Info: String(f.Pay_Info || '').trim().slice(0, 1000), Plans: plans, Updated: Date.now() }));
            if (ok) { this.sf = null; this.resetSettings(); this.toast('تم حفظ الإعدادات'); }
        },
        pw: { current: '', next: '', next2: '' },
        async changePassword() {
            const p = this.pw;
            if (p.next !== p.next2) return this.toast('كلمتا المرور غير متطابقتين', 'error');
            const ok = await this.run(async () => { const u = auth.currentUser; await u.reauthenticateWithCredential(firebase.auth.EmailAuthProvider.credential(u.email, p.current)); await u.updatePassword(p.next); });
            if (ok) { this.pw = { current: '', next: '', next2: '' }; this.toast('تم تغيير كلمة المرور'); }
        },

        // ---------------- files
        download(name, rows) {
            const cell = v => { const s = String(v === undefined || v === null ? '' : v), t = /^[=+\-@\t]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s) ? "'" + s : s; return '"' + t.replace(/"/g, '""') + '"'; };
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob(['\uFEFF' + rows.map(r => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
            a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        },
        exportShops() { this.download('workshops-' + U.today() + '.csv', [['الكود', 'الورشة', 'الموبايل', 'المستخدم', 'الحالة', 'ساري حتى', 'الباقة', 'تاريخ التسجيل', 'آخر استخدام', 'إجمالي المدفوع']].concat(this.list.map(s => [s.Code, s.Name, s.Phone, s.Owner, this.badge(s).text, this.until(s), (this.planOf(s.Plan) || {}).name || '', U.date(num(s.Created)), num(s.Last_Seen) ? U.date(num(s.Last_Seen)) : '', U.sum(this.paidBy(s.Code), p => p.Amount)]))); },
        exportPayments() { this.download('payments-' + U.today() + '.csv', [['التاريخ', 'الكود', 'الورشة', 'الباقة', 'الشهور', 'المبلغ', 'الطريقة', 'المرجع', 'ساري حتى', 'ملاحظة', 'سجّلها']].concat(this.payments.map(p => [U.date(num(p.Created)), p.Shop, p.Name, p.Plan_Name, p.Months, p.Amount, p.Method, p.Ref, U.date(num(p.Until)), p.Note, p.By]))); }
    });
})();
