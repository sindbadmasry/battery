/* =====================================================================
   Embedded server: the whole backend runs inside the app on Firebase
   (or, before a Firebase project is connected, on js/local-db.js which
   offers the same interface over the browser's own database).
   - Many workshops share one database. Each one is a tenant with a six
     digit code: all its records live under Shops/{code}/… and the database
     rules (firestore.rules) let nobody else read or write them.
   - Authentication: Firebase Auth (email/password; the workshop's code and
     the username are mapped to an internal e-mail address, so staff log in
     with a plain username, and two workshops may both have an "ahmed").
   - Database: Cloud Firestore. The tables of a workshop share two
     collections: Records (read by all its staff) and Private (administrators
     only); a record's document is called "table~id". A device keeps a full
     copy and asks the cloud only for what changed since it last looked (U_ =
     server time of a record's last write), so it starts at once, works
     offline, and uploads pending writes when the connection returns.
   - Every business operation (sale, purchase, return...) is one atomic
     batch: stock, cash drawer, wallets and the audit log change together.
   - When the subscription runs out the workshop can read but not record.
   Public API: window.Server (init, login, signUp, logout, call, startSync...).
   ===================================================================== */
(function () {
    const MAIN_STORE = 'الرئيسي';
    const TABLES = ['Inventory', 'Maintenance', 'Wallets', 'Sales', 'Settings', 'Users', 'Expenses', 'Customers', 'Installments',
        'Suppliers', 'Purchases', 'SupplierPayments', 'InstPayments', 'Returns', 'Serials', 'StockCounts', 'Shifts', 'Audit',
        'Config', 'BranchStock', 'Transfers', 'ProductExtras', 'MaintLog', 'WalletAccounts', 'WalletChecks', 'Counters', 'PurchaseReturns', 'Shortages',
        'CustPayments', 'CashAdjustments', 'JournalEntries', 'Accounts',
        // optional features (Settings › Features)
        'Employees', 'Attendance', 'EmpTx', 'Payslips', 'PurchaseOrders', 'Promotions', 'Coupons', 'Loyalty',
        'BankAccounts', 'BankTx', 'Cheques', 'Assets',
        // the workshop: customers' cars, earlier debts, old batteries bought, revenue & expense settlements
        'Vehicles', 'CustDebts', 'ScrapIn', 'Settlements'];
    /** Read by administrators only (staff devices do not download them). */
    const ADMIN_TABLES = ['Audit', 'Employees', 'EmpTx', 'Payslips', 'PurchaseOrders', 'BankAccounts', 'BankTx', 'Assets', 'Settlements'];
    const NO_RESTORE = ['Users', 'Audit', 'Counters'];
    /** Documents that get a sequential, gap-free number (per year) once they reach the server. */
    const NUMBERED = { Sales: { key: 'Invoice_ID', prefix: 'INV' }, Returns: { key: 'ID', prefix: 'RET' }, Purchases: { key: 'ID', prefix: 'PUR' }, PurchaseReturns: { key: 'ID', prefix: 'PRT' }, JournalEntries: { key: 'ID', prefix: 'JE' }, CustPayments: { key: 'ID', prefix: 'RCV' }, PurchaseOrders: { key: 'ID', prefix: 'PO' }, Installments: { key: 'ID', prefix: 'CON' },
        Maintenance: { key: 'ID', prefix: 'JOB', prefixOf: r => (r.Kind === 'charge' ? 'CHG' : 'JOB') } };
    const { USER_DOMAIN, emailFor, codeOf } = Sub;

    let app = null, auth = null, db = null, FV = null, emulator = null;
    const cache = {}, rows = {};                             // table → sorted records, table → Map(id → record)
    TABLES.forEach(t => { cache[t] = []; rows[t] = new Map(); });
    const meta = { pending: {}, fromCache: {}, loaded: {} };
    let unsubs = [], onDataCb = null, emitTimer = null, numberTimer = null;

    // ------------------------------------------------------------------ the workshop signed in (tenant)
    let shop = '', shopDoc = null, skew = 0;
    const shopRef = () => db.collection('Shops').doc(shop);
    /** Tables with a collection of their own: the accounts (the rules look them up), and what is opened one by one or by customers. */
    const OWN = ['Users', 'Audit', 'Attachments', 'Track', 'Catalog', 'Billing'];
    /** All the others share two collections, so a device follows the whole workshop with three listeners instead of fifty
        (each listener costs reads every time the program is opened). */
    const place = t => (OWN.includes(t) ? t : ADMIN_TABLES.includes(t) ? 'Private' : 'Records');
    const inShop = c => shopRef().collection(c);
    /** A record of a table, by its document id. */
    const docAt = (t, id) => { const c = place(t); return inShop(c).doc(c === t ? id : t + '~' + id); };
    const autoId = () => db.collection('Shops').doc().id;
    /** Time by the server's clock, as far as it is known (never before the last record it confirmed): subscriptions do not
        follow a wrong clock on the device. */
    const nowMs = () => Math.max(Date.now() + skew, (marks.Records || {}).at || 0);
    const stamped = o => Object.assign(o, { U_: FV.serverTimestamp() });

    // ------------------------------------------------------------------ utils
    const num = v => { const n = Number(v); return isFinite(n) ? n : 0; };
    const round2 = v => Math.round(num(v) * 100) / 100;
    const nowIso = () => new Date().toISOString();
    const pad = n => String(n).padStart(2, '0');
    const todayKey = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const list = v => { if (Array.isArray(v)) return v; try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch (e) { return []; } };
    /** Firestore document id from any business key (codes, names...). */
    const docId = k => encodeURIComponent(String(k).trim()).replace(/\./g, '%2E') || '_';
    function newId(prefix) {
        const d = new Date();
        const stamp = String(d.getFullYear()).slice(2) + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
        return prefix + '-' + stamp + '-' + Math.random().toString(36).slice(2, 5).toUpperCase();
    }
    function fail(msg) { return { success: false, error: msg }; }
    /** Short steady id of a text: importing the same row twice writes the same record. */
    function hashOf(text) {
        let a = 2166136261, b = 5381;
        for (const ch of String(text)) { const c = ch.codePointAt(0); a = Math.imul(a ^ c, 16777619) >>> 0; b = (Math.imul(b, 33) ^ c) >>> 0; }
        return a.toString(36) + b.toString(36);
    }
    const find = (t, fn) => cache[t].find(fn) || null;
    const byKey = (t, field, v) => find(t, r => String(r[field]) === String(v));
    /** Local mode needs no connection: what is saved on this device is saved. */
    const online = () => !!window.LOCAL_MODE || navigator.onLine;

    function errMsg(e) {
        const code = (e && e.code) || '';
        const map = {
            'auth/invalid-credential': 'كود الورشة أو اسم المستخدم أو كلمة المرور غير صحيح',
            'auth/wrong-password': 'كود الورشة أو اسم المستخدم أو كلمة المرور غير صحيح',
            'auth/user-not-found': 'كود الورشة أو اسم المستخدم أو كلمة المرور غير صحيح',
            'auth/invalid-login-credentials': 'كود الورشة أو اسم المستخدم أو كلمة المرور غير صحيح',
            'auth/too-many-requests': 'محاولات كثيرة خاطئة، انتظر قليلاً ثم أعد المحاولة',
            'auth/network-request-failed': 'لا يوجد اتصال بالإنترنت',
            'auth/email-already-in-use': 'اسم المستخدم مسجل بالفعل',
            'auth/weak-password': 'كلمة المرور ضعيفة (6 أحرف على الأقل)',
            'auth/operation-not-allowed': 'تسجيل الدخول بالبريد وكلمة المرور غير مفعّل في مشروع Firebase',
            'auth/configuration-not-found': 'تسجيل الدخول لم يُفعّل بعد في مشروع Firebase (Authentication)',
            'auth/requires-recent-login': 'لأسباب أمنية سجّل الخروج ثم الدخول مرة أخرى قبل تغيير كلمة المرور',
            'permission-denied': 'لا تملك صلاحية تنفيذ هذه العملية',
            'unavailable': 'تعذر الاتصال بقاعدة البيانات',
            'resource-exhausted': 'تم تجاوز الحد المسموح من قاعدة البيانات مؤقتاً'
        };
        return map[code] || (/api-key/.test(code) ? 'إعدادات Firebase غير صحيحة (apiKey)' : (e && e.message) || String(e));
    }

    // ------------------------------------------------------------------ init
    function init() {
        if (app) return;
        if (typeof firebase === 'undefined') throw new Error('Firebase SDK not loaded');
        app = firebase.initializeApp(window.FIREBASE_CONFIG);
        auth = firebase.auth();
        db = firebase.firestore();
        FV = firebase.firestore.FieldValue;
        emulator = localStorage.getItem('wsh_emulator'); // development only: "host" of a local Firebase emulator
        db.settings({ ignoreUndefinedProperties: true, cacheSizeBytes: firebase.firestore.CACHE_SIZE_UNLIMITED, merge: true });
        if (emulator) { db.useEmulator(emulator, 8080); auth.useEmulator('http://' + emulator + ':9099', { disableWarnings: true }); }
        db.enablePersistence({ synchronizeTabs: true }).catch(() => { /* private mode / old browser: memory cache only */ });
    }

    // ------------------------------------------------------------------ auth
    function onAuth(cb) { init(); return auth.onAuthStateChanged(cb); }
    async function profile(uid) {
        const s = await docAt('Users', uid).get();
        return s.exists ? Object.assign({ uid }, s.data()) : null;
    }
    function sessionFrom(p) { return { username: p.Username, role: p.Role === 'admin' ? 'admin' : 'worker', store: p.Store || MAIN_STORE, uid: p.uid, shop }; }
    const WRONG = ['auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/wrong-password', 'auth/user-not-found', 'auth/too-many-requests'];
    const OLD_PASSWORD = 'كلمة المرور اتغيرت: ادخل بالجديدة اللي المدير حددها';
    async function enter(code, f, no) {
        let cred;
        try { cred = await auth.signInWithEmailAndPassword(emailFor(code, f.username, no), f.password); }
        catch (e) { return Object.assign(fail(errMsg(e)), { again: WRONG.includes(e.code) }); }
        shop = code;
        const p = await profile(cred.user.uid);
        if (p && p.Active !== false) return { success: true, user: sessionFrom(p) };
        await auth.signOut();
        if (p && p.Replaced) return Object.assign(fail(OLD_PASSWORD), { again: true });
        return fail(p ? 'هذا الحساب موقوف، راجع المدير' : 'هذا الحساب غير مسجل في الورشة');
    }
    /** f: { shop: code of the workshop, username, password } */
    async function login(f) {
        init();
        const code = Sub.readCode(f.shop);
        if (code.length !== 6) return fail('اكتب كود الورشة (6 أرقام)');
        try {
            let r = await enter(code, f, 0);
            if (r.again) {                                                      // a password that was replaced belongs to a later account of the same name
                const d = await db.collection('Shops').doc(code).collection('Track').doc('logins').get().catch(() => null), no = d && d.exists ? num(d.data()[Sub.userKey(f.username)]) : 0;
                if (no) r = await enter(code, f, no);
            }
            return r;
        } catch (e) { return fail(errMsg(e)); }
    }
    /** Is something recorded on this device still waiting for the connection? */
    async function unsentNow() {
        if (window.LOCAL_MODE || !db) return false;
        return pending() || Promise.race([db.waitForPendingWrites().then(() => false, () => false), sleep(1500).then(() => true)]);
    }
    /** Signs out. The copy of the data stays for the next time, unless the user asks to clear it (and all of it was uploaded). */
    async function logout(opts) {
        const clear = !!(opts && opts.wipe) && !window.LOCAL_MODE && !(await unsentNow());
        stopSync();
        if (auth) await auth.signOut();
        if (!clear) return;
        U.memDel('sync');
        try { await db.terminate(); await db.clearPersistence(); } catch (e) { /* open in another tab: it stays */ }
    }
    async function currentSession() {
        const u = auth && auth.currentUser;
        if (!u) return null;
        shop = codeOf(u.email) || shop;
        const p = await profile(u.uid);
        return p ? Object.assign(sessionFrom(p), { active: p.Active !== false, why: p.Replaced ? OLD_PASSWORD : '' }) : null;
    }
    /** Go on with the session kept on this device before the server answers. */
    function resume(code) { init(); shop = String(code || ''); }

    /** What the platform owner decided: trial days, plans and prices, support phone (readable before signing in). */
    async function platform() {
        init();
        let s = {}, unready = false;                                         // unready: nobody has opened the platform's page yet
        try { const d = await db.collection('Platform').doc('settings').get(); if (d.exists) s = d.data(); else unready = !window.LOCAL_MODE && !d.metadata.fromCache; } catch (e) { unready = e.code === 'permission-denied'; }
        const p = Object.assign({}, Sub.DEFAULTS, s, { Unready: unready });
        if (!Array.isArray(p.Plans)) p.Plans = Sub.DEFAULTS.Plans;
        return p;
    }
    /** Compares the device's clock with the time the site's server reports. Milliseconds to add to the device's clock. */
    async function checkClock() {
        try {
            const from = Date.now(), r = await fetch('manifest.json?t=' + from, { method: 'HEAD', cache: 'no-store' }), at = Date.parse(r.headers.get('date') || ''), to = Date.now();
            if (at && to - from < 20000) { const d = at - (from + to) / 2; skew = Math.abs(d) > 90000 ? Math.round(d) : 0; }
        } catch (e) { /* offline: the device's own clock */ }
        return skew;
    }

    /** The first records of a workshop: its drawer, its name, the services and the old-battery item (goods start empty). */
    async function seedShop(f, username) {
        const b = db.batch(), t = nowIso();
        b.set(docAt('Settings', 'Shop_Cash'), stamped({ Key: 'Shop_Cash', Value: num(f.cash) }));
        if (f.shop) b.set(docAt('Config', 'shop_name'), stamped({ Key: 'shop_name', Value: String(f.shop) }));
        if (f.phone) b.set(docAt('Config', 'shop_phone'), stamped({ Key: 'shop_phone', Value: String(f.phone) }));
        b.set(docAt('Config', 'seeded'), stamped({ Key: 'seeded', Value: t }));
        [Act.SCRAP].concat(Act.seedServices()).forEach(p => b.set(docAt('Inventory', docId(p.Code)), stamped(productSeed(p, t))));
        b.set(docAt('Audit', autoId()), stamped({ Time: t, User: username, Store: MAIN_STORE, Action: 'setup', Details: 'إعداد الورشة لأول مرة' }));
        await b.commit();
    }
    /** A new workshop registers itself: f = { shop: its name, username, password, phone, cash }. */
    async function signUp(f) {
        init();
        const name = String(f.shop || '').trim().replace(/\s+/g, ' '), username = String(f.username || '').trim(), phone = Act.latin(f.phone).replace(/[^\d+]/g, '');
        if (name.length < 2) return fail('اكتب اسم الورشة');
        if (!/^\+?\d{8,15}$/.test(phone)) return fail('اكتب رقم الموبايل كامل');
        if (!username) return fail('اكتب اسم المستخدم');
        if (username.length > 40) return fail('اسم المستخدم طويل');
        if (String(f.password || '').length < 6) return fail('كلمة المرور 6 أحرف على الأقل');
        const p = await platform();
        if (p.Signup === false) return fail('التسجيل من هنا مقفول حالياً: كلّم الدعم يفتح لك حساب');
        await checkClock();
        for (let tries = 0; ; tries++) {
            const code = Sub.newCode();
            let cred;
            try { cred = await auth.createUserWithEmailAndPassword(emailFor(code, username), f.password); }
            catch (e) { if (e.code === 'auth/email-already-in-use' && tries < 5) continue; return fail(errMsg(e)); }
            shop = code;
            const uid = cred.user.uid, now = nowMs(), days = num(p.Trial_Days) || Sub.DEFAULTS.Trial_Days;
            try {
                const b = db.batch();
                b.set(shopRef(), { Code: code, Name: name, Owner: username, Owner_Uid: uid, Phone: phone, Created: now, Status: 'trial', Plan: '', Paid_Until: window.LOCAL_MODE ? 0 : Sub.extend(now, 0, days, now), Max_Users: 0, Last_Seen: now });
                b.set(docAt('Users', uid), stamped({ Username: username, Username_Key: username.toLowerCase(), Role: 'admin', Store: MAIN_STORE, Active: true, Created: nowIso() }));
                await b.commit();
            } catch (e) {
                await cred.user.delete().catch(() => { });
                shop = '';
                if (e.code === 'permission-denied') { if (tries < 2) continue; return fail('تعذر فتح الحساب: المنصة لم تُجهَّز بعد أو التسجيل مقفول. كلّم الدعم'); }
                return fail(errMsg(e));
            }
            try { await seedShop({ cash: f.cash, shop: name, phone }, username); } catch (e) { /* done again at the first start (repairSeed) */ }
            return { success: true, code, user: sessionFrom({ Username: username, Role: 'admin', Store: MAIN_STORE, uid }) };
        }
    }
    /** A workshop opened by the platform owner, or whose registration was cut short, gets its first records now. */
    async function repairSeed(ctx) {
        if (!ctx.isAdmin || cfgValue('seeded') || cache.Inventory.length || !online()) return false;
        try { await seedShop({ cash: 0, shop: cfgValue('shop_name') ? '' : (shopDoc || {}).Name, phone: cfgValue('shop_phone') ? '' : (shopDoc || {}).Phone }, ctx.user); return true; } catch (e) { return false; }
    }

    // ---------------- the workshop's own subscription
    const subNow = () => Sub.state(shopDoc, nowMs());
    /** Asks the platform owner to renew: one open request per workshop. */
    async function requestRenewal(d, ctx) {
        if (!ctx.isAdmin) return fail('هذه العملية للمديرين فقط');
        const text = (v, n) => String(v === undefined || v === null ? '' : v).trim().slice(0, n);
        try {
            await db.collection('SubRequests').doc(shop).set({
                Shop: shop, Name: text((shopDoc || {}).Name, 120), Phone: text(d.phone || (shopDoc || {}).Phone, 30), Plan: text(d.plan, 40), Plan_Name: text(d.planName, 60), Months: num(d.months), Price: num(d.price),
                Method: text(d.method, 40), Ref: text(d.ref, 80), Note: text(d.note, 300), By: ctx.user, Created: nowMs(), Status: 'new'
            });
            return { success: true };
        } catch (e) { return fail(errMsg(e)); }
    }
    /** The open request and the payments recorded for this workshop. */
    async function billing() {
        const out = { request: null, payments: [] };
        try { const r = await db.collection('SubRequests').doc(shop).get(); out.request = r.exists ? r.data() : null; } catch (e) { /* offline */ }
        try { const s = await inShop('Billing').get(); out.payments = s.docs.map(x => x.data()).sort((a, b) => num(b.Created) - num(a.Created)); } catch (e) { /* offline */ }
        return out;
    }

    /** A new inventory record: no quantity and no price yet. */
    function productSeed(p, t) { return Object.assign({ Cost_Price: 0, Selling_Price: 0, Stock: 0, Min_Stock: ['battery', 'tire'].includes(p.Kind) ? 1 : 0, Created: t }, p); }

    // ------------------------------------------------------------------ live data
    function sortKey(r) { return String(r.Date || r.Time || r.Open_Time || r.Added_Date || r.Created || ''); }
    const hidden = (o, k, value) => Object.defineProperty(o, k, { value, enumerable: false, writable: true, configurable: true });
    let seq = 0;
    const heard = new Map();                                 // table/id → when a listener last spoke about it
    /** [table, id] of a document found in one of the collections. */
    function split(g, id) {
        if (OWN.includes(g)) return [g, id];
        const cut = id.indexOf('~');
        return [id.slice(0, cut), id.slice(cut + 1)];
    }
    /** Server time of a record's last write; 0 while a change of ours is still on its way. */
    const writtenAt = (d, at) => (at && at.toMillis && !d.metadata.hasPendingWrites ? at.toMillis() : 0);
    /** Keep a record; returns its table. */
    function put(g, d) {
        const [t, id] = split(g, d.id);
        if (!rows[t]) return '';
        const o = d.data(), at = o.U_;
        delete o.U_;
        hidden(o, '_id', id); hidden(o, '_i', 0); hidden(o, '_u', writtenAt(d, at));
        rows[t].set(id, o);
        return t;
    }
    function rebuild(t) {
        const list = Array.from(rows[t].values()), dir = t === 'Audit' ? -1 : 1;
        list.sort((a, b) => { const x = sortKey(a), y = sortKey(b); return x < y ? -dir : x > y ? dir : a._id < b._id ? -1 : 1; });
        list.forEach((o, i) => { o._i = i; });
        cache[t] = list;
    }
    let openWrites = 0, leftover = false;
    /** Something recorded here has not reached the server yet. */
    const pending = () => openWrites > 0 || leftover || Object.values(meta.pending).some(Boolean);
    const offlineNow = () => Object.values(meta.fromCache).some(Boolean);
    function emit() {
        clearTimeout(emitTimer);
        emitTimer = setTimeout(() => {
            if (!onDataCb) return;
            const tables = {};
            TABLES.forEach(t => { tables[t] = cache[t]; });
            onDataCb({
                tables, shop: shopDoc, now: nowMs(),
                pending: pending(),
                offline: offlineNow(),
                loaded: GROUPS.every(g => meta.loaded[g] || !watched(g))
            });
            if (!pending() && !offlineNow()) { clearTimeout(numberTimer); numberTimer = setTimeout(numberPending, 1500); }
        }, 40);
    }

    // ---------------- the collections a device follows, and up to when its copy of each is complete (at) with how many records (n)
    const GROUPS = ['Records', 'Private', 'Users'], MARGIN = 10 * 60000;
    let syncAdmin = false, syncGen = 0, onErrorCb = null, shopUnsub = null, meUnsub = null, asleep = false, auditOn = false;
    let marks = {}, markTimer = null, unsent = [];
    const dirty = new Set();
    const watched = g => GROUPS.includes(g) && (g !== 'Private' || syncAdmin);
    const readMarks = () => { try { return JSON.parse(U.memGet('sync') || '{}') || {}; } catch (e) { return {}; } };
    function markLater(g) {
        dirty.add(g);
        clearTimeout(markTimer);
        markTimer = setTimeout(() => {
            if (!shop || !onDataCb) return;
            dirty.forEach(x => {
                let at = 0, n = 0;
                TABLES.forEach(t => { if (place(t) === x) rows[t].forEach(o => { if (o._u) { n++; if (o._u > at) at = o._u; } }); });
                marks[x] = { at, n };
            });
            dirty.clear();
            U.memSet('sync', JSON.stringify(marks));
        }, 800);
    }
    /** Read records again from the device's copy: after a write of ours, and when the server refuses one. */
    async function reread(refs) {
        const asked = seq, gen = syncGen, hit = new Set();
        await Promise.all(refs.map(async ([t, id]) => {
            let d = null;
            try { d = await docAt(t, id).get({ source: 'cache' }); } catch (e) { /* not in the copy */ }
            if (gen !== syncGen || (heard.get(t + '/' + id) || 0) > asked) return;       // a listener knows better by now
            if (d && d.exists) put(place(t), d); else rows[t].delete(id);
            hit.add(t);
        }));
        if (gen !== syncGen || !hit.size) return;
        hit.forEach(rebuild); emit();
    }
    const tabs = typeof BroadcastChannel === 'undefined' || window.LOCAL_MODE ? null : new BroadcastChannel('wsh-sync');
    const followed = refs => refs.filter(r => rows[r[0]] && watched(place(r[0])));
    if (tabs) tabs.onmessage = ev => { const m = ev.data; if (m && m.shop === shop && onDataCb) reread(followed(m.refs)); };
    /** Our own write shows at once, here and in the other tabs, before the server answers. A listener that asks for "written
        after such a time" does not see it: until the server answers the record has no time. */
    async function touch(refs) {
        const list = window.LOCAL_MODE || !onDataCb ? [] : followed(refs);
        if (!list.length) return;
        await reread(list);
        if (tabs) tabs.postMessage({ shop, refs: list });
    }

    /** Refusals that pass by themselves: the day's free quota is used up, the server is busy or cannot be reached. */
    const PASSING = ['resource-exhausted', 'unavailable', 'deadline-exceeded', 'internal', 'aborted', 'cancelled', 'unknown'];
    /** A listener can be refused while the user's own profile is still on its way to the server (right after
        registering or signing in): it is tried a few times before that is reported. */
    function listen(g, from, attempt, gen) {
        let q = inShop(g);
        if (g === 'Audit') q = q.orderBy('Time', 'desc').limit(500);
        else if (from > 0) q = q.where('U_', '>', firebase.firestore.Timestamp.fromMillis(from));
        unsubs.push(q.onSnapshot({ includeMetadataChanges: true }, snap => {
            if (gen !== syncGen) return;
            const fresh = new Set(snap.docChanges().map(c => c.doc.id)), hit = new Set(), gone = [];
            seq++;
            snap.docChanges({ includeMetadataChanges: true }).forEach(c => {
                const [t, id] = split(g, c.doc.id), key = t + '/' + id;
                if (!rows[t]) return;
                if (c.type === 'removed') {
                    if (from > 0) { heard.delete(key); gone.push([t, id]); }         // changed here a moment ago, or a change that was refused: see the copy
                    else { heard.set(key, seq); rows[t].delete(id); hit.add(t); }
                    return;
                }
                heard.set(key, seq);
                const known = rows[t].get(id);
                if (known && !fresh.has(c.doc.id)) known._u = writtenAt(c.doc, c.doc.get('U_'));     // same content, now confirmed
                else { put(g, c.doc); hit.add(t); }
            });
            if (gone.length) reread(gone);
            meta.pending[g] = snap.metadata.hasPendingWrites;
            meta.fromCache[g] = snap.metadata.fromCache;
            meta.loaded[g] = true;
            hit.forEach(rebuild);
            if (!snap.metadata.fromCache && !window.LOCAL_MODE && g !== 'Audit') markLater(g);
            emit();
        }, err => {
            if (gen !== syncGen || asleep) return;
            const code = (err && err.code) || '', wait = code === 'permission-denied' ? (attempt < 6 ? 700 * (attempt + 1) : 0) : PASSING.includes(code) ? Math.min(300000, 10000 * Math.pow(2, attempt)) : 0;
            if (!wait) return refused(g, err, gen);
            if (code !== 'permission-denied') { meta.fromCache[g] = true; emit(); }                // the copy on the device goes on working
            setTimeout(() => { if (gen === syncGen && onDataCb) listen(g, meta.loaded[g] && marks[g] && marks[g].at ? Math.max(1, marks[g].at - MARGIN) : from, attempt + 1, gen); }, wait);
        }));
    }
    /** The server refuses to show the data: an account that was stopped, or old database rules. */
    async function refused(g, err, gen) {
        let p;
        if (err && err.code === 'permission-denied' && auth.currentUser) try { p = await profile(auth.currentUser.uid); } catch (e) { /* cannot tell */ }
        if (gen !== syncGen || !onErrorCb) return;
        const out = p === null || (p && p.Active === false);
        onErrorCb(out ? 'account' : g, err, out ? (p && p.Replaced ? OLD_PASSWORD : 'هذا الحساب موقوف، راجع المدير') : errMsg(err));
    }
    async function openGroup(g, gen) {
        const m = marks[g];
        let from = 0;
        if (!window.LOCAL_MODE && m) {
            try {
                const snap = await inShop(g).get({ source: 'cache' }), hit = new Set();
                if (gen !== syncGen) return;
                if (snap.size >= m.n) {
                    snap.docs.forEach(d => { const t = put(g, d); if (t) hit.add(t); if (t && d.metadata.hasPendingWrites) unsent.push(split(g, d.id)); });
                    if (m.at) from = Math.max(1, m.at - MARGIN);
                    meta.loaded[g] = true; meta.fromCache[g] = true;
                    hit.forEach(rebuild); emit();
                }
            } catch (e) { /* no copy here: everything is read again */ }
        }
        if (gen === syncGen) listen(g, from, 0, gen);
    }
    function openAll() {
        const gen = ++syncGen;
        unsent = []; marks = readMarks();
        const opened = Promise.all(GROUPS.filter(watched).map(g => openGroup(g, gen)));
        if (window.LOCAL_MODE) return;
        // what an earlier session recorded offline: when it is through, those records are read as the server left them
        let through = false;
        db.waitForPendingWrites().catch(() => { }).then(async () => {
            through = true;
            if (gen !== syncGen) return;
            leftover = false;
            await opened; await reread(unsent); emit();
        });
        setTimeout(() => { if (!through && gen === syncGen) { leftover = true; emit(); } }, 300);
    }
    function startSync(isAdmin, cb, onError, uid) {
        init();
        stopSync();
        onDataCb = cb; onErrorCb = onError; syncAdmin = !!isAdmin; asleep = false;
        openAll();
        // the workshop's own record: its name, code and subscription
        const watchShop = attempt => {
            shopUnsub = shopRef().onSnapshot({ includeMetadataChanges: true }, d => {
                if (!onDataCb) return;
                if (!d.exists && d.metadata.fromCache) return;                  // not known here yet
                shopDoc = d.exists ? d.data() : null;
                const off = !!shopDoc && shopDoc.Status === 'suspended';
                if (off && !asleep) { asleep = true; closeAll(); }              // nothing else can be read until it is opened again
                else if (!off && asleep) { asleep = false; openAll(); }
                if (shopDoc && !d.metadata.fromCache) seen();
                emit();
            }, err => { if (err && err.code === 'permission-denied' && attempt < 6 && onDataCb) setTimeout(() => { if (onDataCb) watchShop(attempt + 1); }, 700 * (attempt + 1)); });
        };
        watchShop(0);
        // the user's own record: once an account is stopped the list of users is closed to it, and this is how its device knows
        const watchMe = attempt => {
            meUnsub = docAt('Users', uid).onSnapshot(d => {
                if (!onDataCb || !d.exists || d.metadata.fromCache || !rows.Users) return;
                put('Users', d); rebuild('Users'); emit();
            }, err => { if (err && err.code === 'permission-denied' && attempt < 6 && onDataCb) setTimeout(() => { if (onDataCb) watchMe(attempt + 1); }, 700 * (attempt + 1)); });
        };
        if (uid && !window.LOCAL_MODE) watchMe(0);
    }
    /** Once in a while the platform owner's list learns that the workshop is in use. */
    let seenAt = 0;
    function seen() {
        const now = nowMs();
        if (now - Math.max(seenAt, num(shopDoc.Last_Seen)) < 12 * 3600000) return;
        seenAt = now;
        shopRef().update({ Last_Seen: now }).catch(() => { });
    }
    /** The audit log is read only when someone opens it. */
    function watchAudit() {
        if (!onDataCb || !syncAdmin || asleep || auditOn) return;
        auditOn = true;
        listen('Audit', 0, 0, syncGen);
    }
    function closeAll() {
        syncGen++;
        unsubs.forEach(u => { try { u(); } catch (e) { } });
        unsubs = []; heard.clear(); dirty.clear(); leftover = false; auditOn = false; clearTimeout(markTimer);
        TABLES.forEach(t => { rows[t] = new Map(); cache[t] = []; });
        ['pending', 'fromCache', 'loaded'].forEach(k => { meta[k] = {}; });
    }
    function stopSync() {
        closeAll();
        [shopUnsub, meUnsub].forEach(u => { if (u) try { u(); } catch (e) { } }); shopUnsub = meUnsub = null;
        onDataCb = null; onErrorCb = null; shopDoc = null;
    }

    // ------------------------------------------------------------------ write batch
    class Batch {
        /** t: time of the operation (an administrator may record an earlier day); now: when it was typed. */
        constructor(ctx, day) {
            this.b = db.batch(); this.n = 0; this.refs = []; this.ctx = ctx; this.now = nowIso();
            this.day = day || todayKey();
            const d = new Date();
            this.t = this.day === todayKey() ? this.now : new Date(this.day + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())).toISOString();
        }
        _put(t, id, obj, opts) { this.b.set(docAt(t, id), stamped(Object.assign({}, obj)), opts); this.refs.push([t, id]); this.n++; return id; }
        set(t, id, obj, merge = true) { this._put(t, docId(id), obj, merge ? { merge: true } : {}); }
        add(t, obj) { return this._put(t, autoId(), obj, {}); }
        inc(t, id, field, delta, base) { this.set(t, id, Object.assign({}, base || {}, { [field]: FV.increment(num(delta)) })); }
        /** Who and where; an operation written under an earlier day also keeps when it was typed. */
        stamp(o) { return Object.assign(o, { User: this.ctx.user, Store: this.ctx.store }, this.t === this.now ? {} : { Entered: this.now }); }
        /** Cash drawer of a store (each branch has its own drawer). */
        cash(delta, store) { const k = cashKey(store || this.ctx.store); if (round2(delta)) this.inc('Settings', k, 'Value', round2(delta), { Key: k }); }
        /** Automatic wallet movement created by another operation (Source keeps the journal from counting it twice). */
        wallet(name, type, amount, notes, source) {
            if (!name || !round2(amount)) return;
            this.add('Wallets', this.stamp({ ID: newId('W'), Date: this.t, Wallet_Name: name, Type: type, Amount: round2(amount), Profit_Margin: 0, Notes: notes || '', Source: source }));
        }
        stock(code, delta, store) {
            const p = byKey('Inventory', 'Code', code);
            if (!round2(delta) || !p || Act.noStock(p)) return;
            this.inc('Inventory', code, 'Stock', delta);
            this.branch(code, store || this.ctx.store, delta);
        }
        /** Goods coming in at a price: quantity and average cost in one write. */
        receive(p, qty, unitCost, store) {
            this.inc('Inventory', p.Code, 'Stock', qty, { Cost_Price: avgCost(p, qty, unitCost), Last_Cost: round2(unitCost) });
            this.branch(p.Code, store || this.ctx.store, qty);
        }
        /** Goods that come back at the cost they left with (a cancelled invoice): the average follows, so the stock's value grows by exactly that cost. */
        putBack(lines, store) {
            const sum = {};
            lines.forEach(l => { const q = num(l.qty), k = String(l.code), x = sum[k] = sum[k] || { qty: 0, value: 0 }; x.qty += q; x.value += q * num(l.cost); });
            Object.keys(sum).forEach(k => {
                const p = byKey('Inventory', 'Code', k), x = sum[k], unit = x.qty ? x.value / x.qty : 0;
                if (unit > 0 && p && !Act.noStock(p)) { const cost = avgCost(p, x.qty, unit); if (Math.abs(cost - num(p.Cost_Price)) > 0.0001) this.set('Inventory', k, { Cost_Price: cost }); }
                this.stock(k, x.qty, store);
            });
        }
        /** Goods sent back at the price they came in at: the average becomes what it is without them. Returns the difference the average could not carry (they were sold in the meantime). */
        sendBack(p, qty, value, store) {
            const have = num(p.Stock), cost = num(p.Cost_Price), left = round2(have - qty), rest = left > 0 ? Math.round((have * cost - value) / left * 10000) / 10000 : 0;
            const after = rest > 0 ? rest : cost;
            if (Math.abs(after - cost) > 0.0001) this.set('Inventory', p.Code, { Cost_Price: after });
            this.stock(p.Code, -qty, store);
            const diff = round2(value - (have * cost - left * after));
            return Math.abs(diff) > 0.05 ? diff : 0;
        }
        branch(code, store, delta) {
            if (!store || store === MAIN_STORE || !round2(delta)) return;
            this.inc('BranchStock', code + '|' + store, 'Qty', delta, { Code: String(code), Store: store });
        }
        customer(name, phone) {
            if (!name || name === 'عميل نقدي' || byKey('Customers', 'Name', name)) return;
            this.set('Customers', name, { Name: name, Phone: phone || '', Created: this.t });
        }
        audit(action, data) {
            const d = Object.assign({}, data);
            ['password', 'Password', 'current', 'next', 'pin', 'approvalPin'].forEach(k => { if (d[k] !== undefined) d[k] = '***'; });
            if (d.data !== undefined && String(d.data).length > 200) d.data = '[ملف]';
            if (d.Image) d.Image = '[صورة]';
            let s = ''; try { s = JSON.stringify(d); } catch (e) { s = ''; }
            this.add('Audit', { Time: this.now, User: this.ctx.user, Store: this.ctx.store, Action: action, Details: s.slice(0, 1500) });
        }
        /** Commit. Resolves true when the write is only stored on this device (offline), false when the server confirmed it. */
        async commit() {
            const refs = Array.from(new Map(this.refs.map(r => [r.join('/'), r])).values()), p = this.b.commit();
            let answered = false;
            openWrites++;
            p.catch(e => { if (answered && Server.onLateError) Server.onLateError(errMsg(e)); touch(refs); }).then(() => { openWrites--; emit(); });
            await touch(refs).catch(() => { });
            const r = await Promise.race([p.then(() => 'ok'), sleep(online() ? 8000 : 60).then(() => 'queued')]);
            answered = true;
            return r === 'queued';
        }
    }

    // ------------------------------------------------------------------ business operations
    const IN = 'وارد', OUT = 'سحب';
    const addDays = (k, n) => { const d = new Date(String(k).slice(0, 10) + 'T00:00:00'); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
    function addMonths(dateKey, n, weekly) {
        const d = new Date(dateKey + 'T00:00:00'), day = d.getDate();
        if (weekly) d.setDate(day + 7 * n);
        else { d.setDate(1); d.setMonth(d.getMonth() + n); d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); }      // 31 January + a month = the last day of February
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    }
    function markSerialSold(B, it, invoiceId, customer) {
        const prod = byKey('Inventory', 'Code', it.code);
        const extra = byKey('ProductExtras', 'Code', it.code);
        const months = num(it.warrantyMonths) || (extra ? num(extra.Warranty_Months) : 0);
        let end = '';
        if (months) { const e = new Date(B.t); e.setMonth(e.getMonth() + months); end = e.toISOString(); }
        B.set('Serials', String(it.serial).trim(), {
            Serial: String(it.serial).trim(), Code: String(it.code), Product_Name: prod ? prod.Product_Name : (it.name || ''),
            Status: 'Sold', Invoice_ID: invoiceId, Customer: customer, Sold_Date: B.t, Warranty_Months: months || '', Warranty_End: end, Store: B.ctx.store
        });
    }
    function addSerialRows(B, code, serials) {
        const prod = byKey('Inventory', 'Code', code);
        const seen = new Set();
        let added = 0; const duplicates = [];
        serials.map(s => String(s).trim()).filter(Boolean).forEach(s => {
            if (seen.has(s)) return; seen.add(s);
            const ex = byKey('Serials', 'Serial', s);
            if (ex && ex.Status !== 'Returned') { duplicates.push(s); return; }
            const rec = { Serial: s, Code: String(code), Product_Name: prod ? prod.Product_Name : '', Status: 'InStock', Store: B.ctx.store, Invoice_ID: '', Customer: '', Sold_Date: '', Warranty_End: '' };
            if (!ex) rec.Added_Date = B.t;
            B.set('Serials', s, rec);
            added++;
        });
        return { added, duplicates };
    }
    const cashKey = store => (!store || store === MAIN_STORE) ? 'Shop_Cash' : 'Shop_Cash|' + store;
    /** The plan may limit the number of working accounts. */
    function usersFull() {
        const max = num((shopDoc || {}).Max_Users);
        return max && cache.Users.filter(u => u.Active !== false).length >= max ? fail('باقة الورشة تسمح بـ ' + max + ' مستخدم. أوقف حساباً غير مستخدم أو كبّر الباقة من «الاشتراك»') : null;
    }
    const isAdminOnly = (c) => (c.isAdmin ? null : fail('هذه العملية للمديرين فقط'));
    /** The checked record of a product as typed by the user: { code, rec }, or a failure. */
    function productRec(d, t, items) {
        const kind = d.Kind && Act.kind(d.Kind).key === d.Kind ? d.Kind : Act.kindOf({ Category: d.Category });
        let code = String(d.Code === undefined ? '' : d.Code).trim();
        if (!code) code = Act.nextCode(items, kind);
        const name = String(d.Product_Name || '').trim() || Act.makeName(Object.assign({}, d, { Kind: kind }));
        if (!name) return fail('اسم المنتج مطلوب');
        if (/[\/]/.test(code) || code.length > 64) return fail('الكود لا يقبل الشرطة المائلة /');
        const exists = byKey('Inventory', 'Code', code), service = !!Act.kind(kind).noStock;
        const rec = {
            Code: code, Product_Name: name, Kind: kind, Category: String(d.Category || '').trim() || Act.kind(kind).cat,
            Cost_Price: service ? 0 : num(d.Cost_Price), Selling_Price: num(d.Selling_Price), Min_Stock: service ? 0 : num(d.Min_Stock)
        };
        ['Brand', 'Type', 'Origin', 'Size', 'Volt'].forEach(k => { if (d[k] !== undefined) rec[k] = String(d[k] || '').trim().slice(0, 60); });
        if (rec.Size && kind === 'tire') rec.Size = Act.shopSize(rec.Size);
        // quantity: a product already in stock moves by what the user changed, so a sale made meanwhile is not lost
        if (!exists) rec.Stock = service ? 0 : num(d.Stock);
        else if (!service && d.Stock !== undefined) {
            const was = d.Stock_Was === undefined || d.Stock_Was === '' ? num(exists.Stock) : num(d.Stock_Was);
            if (round2(num(d.Stock) - was)) rec.Stock = FV.increment(round2(num(d.Stock) - was));
        }
        if (!exists) rec.Created = t;
        if (d.Wholesale_Price !== undefined) rec.Wholesale_Price = num(d.Wholesale_Price);
        if (d.Parent !== undefined) rec.Parent = String(d.Parent || '').trim();
        if (d.Attrs !== undefined) rec.Attrs = String(d.Attrs || '').trim();
        if (d.Barcode !== undefined) {
            const bc = String(d.Barcode || '').trim();
            if (bc.length > 64) return fail('الباركود طويل جداً');
            const clash = bc && find('Inventory', i => String(i.Code) !== code && (String(i.Code) === bc || String(i.Barcode || '') === bc));
            if (clash) return fail('الباركود ' + bc + ' مستخدم للمنتج ' + clash.Product_Name);
            rec.Barcode = bc;
        }
        if (d.Image !== undefined) {
            const img = String(d.Image || '');
            if (img && (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img) || img.length > 90000)) return fail('صورة المنتج غير صالحة أو حجمها كبير');
            rec.Image = img;
        }
        return { code, rec };
    }
    function cfgValue(key) { const r = byKey('Config', 'Key', key); return r ? r.Value : undefined; }
    /** Quantity on hand of a product in a store (the main store holds what no branch holds). */
    function storeQty(code, store) {
        const item = byKey('Inventory', 'Code', code);
        const total = item ? num(item.Stock) : 0;
        if (list(cfgValue('branches')).length <= 1) return total;
        const rows = cache.BranchStock.filter(r => String(r.Code) === String(code));
        if (!store || store === MAIN_STORE) return total - rows.reduce((t, r) => t + num(r.Qty), 0);
        const r = rows.find(x => x.Store === store);
        return r ? num(r.Qty) : 0;
    }
    /** Lines that would take a product below zero in the seller's store. */
    function stockShortages(items, store) {
        const need = {};
        items.forEach(i => { const k = String(i.code); need[k] = (need[k] || 0) + num(i.qty); });
        const out = [];
        Object.keys(need).forEach(code => {
            const p = byKey('Inventory', 'Code', code);
            if (!p || Act.noStock(p)) return;
            const have = storeQty(code, store);
            if (need[code] > have) out.push({ code, name: p.Product_Name, need: need[code], have });
        });
        return out;
    }
    const allowNegative = () => { const v = cfgValue('allow_negative_stock'); return v === true || v === 'true' || v === 1 || v === '1'; };
    /** Weighted average cost after receiving qty at unitCost. */
    function avgCost(p, qty, unitCost) {
        const oldQty = Math.max(0, num(p.Stock)), oldCost = num(p.Cost_Price);
        if (oldQty + qty <= 0 || oldQty <= 0 || !oldCost) return round2(unitCost);
        return Math.round(((oldQty * oldCost + qty * unitCost) / (oldQty + qty)) * 10000) / 10000;
    }

    /** Goods sold, or used on an order, before anyone wrote what they cost take the first cost written for them ({ code: cost }). */
    function costBefore(B, costs) {
        const known = l => !num(l.cost) && costs[String(l.code)] > 0;
        const fill = (t, field, more) => cache[t].forEach(r => {
            if (r.Voided || B.n > 440 || lockedFail(r.Date)) return;
            const L = list(r[field]); if (!L.some(known)) return;
            L.forEach(l => { if (known(l)) l.cost = round2(costs[String(l.code)]); });
            B.set(t, r._id, Object.assign({ [field]: JSON.stringify(L) }, more ? more(L) : {}));
        });
        if (!Object.keys(costs).length) return;
        fill('Sales', 'Items_JSON');
        fill('Maintenance', 'Parts_JSON', L => ({ Parts_Cost: round2(L.reduce((t, x) => t + num(x.cost) * num(x.qty), 0)) }));
    }

    // ---------------- old batteries (scrap): taken in exchange on a sale, or bought
    /** Stock comes in at the price paid; the record keeps who brought it and for how much. */
    function takeScrap(B, o) {
        const code = Act.SCRAP.Code, p = byKey('Inventory', 'Code', code);
        if (!p) B.set('Inventory', code, productSeed(Act.SCRAP, B.now));
        B.receive(p || productSeed(Act.SCRAP, B.now), o.qty, o.value / o.qty);
        const id = newId('SCR');
        B.set('ScrapIn', id, B.stamp({
            ID: id, Date: B.t, Source: o.source, Qty: o.qty, Amount: round2(o.value), Amps: String(o.amps || '').trim(), Weight: num(o.weight) || '', Customer: o.customer || '', Phone: o.phone || '',
            Method: o.method || '', Wallet_Name: o.wallet || '', Invoice_ID: o.invoice || '', Payment_ID: o.payment || '', Note: String(o.note || ''), Funds_Updated: o.funds !== false
        }), false);
        return id;
    }
    /** Undo a scrap record: quantity and average cost go back to what they were without it. */
    function dropScrap(B, r, reason) {
        const code = Act.SCRAP.Code, p = byKey('Inventory', 'Code', code), qty = num(r.Qty), store = r.Store || B.ctx.store;
        if (!p || (storeQty(code, store) < qty && !allowNegative())) return fail('البطارية القديمة خرجت من المخزن (اتباعت سكراب)، فلا يمكن إلغاء استلامها. استخدم المرتجع بدلاً من الإلغاء');
        const left = num(p.Stock) - qty;
        if (left > 0) B.set('Inventory', code, { Cost_Price: Math.max(0, Math.round((num(p.Stock) * num(p.Cost_Price) - num(r.Amount)) / left * 10000) / 10000) });
        B.stock(code, -qty, store);
        B.set('ScrapIn', r._id, { Cancelled: true, Cancelled_By: B.ctx.user, Cancelled_At: B.now, Cancel_Reason: String(reason || '') });
        return null;
    }

    // ---------------- what a customer owes on account
    /** Credit sales, earlier debts and delivered repairs, less what the customer paid or returned. */
    function custDue(name) {
        const sum = (t, field, fn) => cache[t].reduce((x, r) => x + (r[field] === name && !r.Voided && !r.Cancelled ? num(fn(r)) : 0), 0);
        const c = byKey('Customers', 'Name', name);
        return round2(sum('Sales', 'Customer', r => (r.Payment_Type === 'Credit' ? Math.max(0, num(r.Total) - num(r.Paid) - num(r.Scrap_Value)) : 0))
            + sum('CustDebts', 'Customer', r => r.Amount) + sum('Maintenance', 'Client_Name', r => (r.Collected ? r.Due : 0))
            - sum('CustPayments', 'Customer', r => r.Amount) - sum('Returns', 'Customer', r => (r.Refund_Method === 'Debt' ? r.Total : 0))
            - sum('Cheques', 'Customer', q => (q.Dir === 'in' && !['مرفوض', 'ملغي'].includes(q.Status) ? q.Amount : 0)) - num(c && c.Bank_Paid));
    }

    // ---------------- workshop orders: price = services + parts sold, give or take what was agreed by hand
    const jobServices = m => list(m && m.Services_JSON), jobParts = m => list(m && m.Parts_JSON);
    const linesTotal = (services, parts) => round2(services.reduce((t, x) => t + num(x.price) * num(x.qty), 0) + parts.reduce((t, x) => t + num(x.price) * num(x.qty), 0));
    const jobPrice = m => (m.Final_Cost !== undefined && m.Final_Cost !== '' ? num(m.Final_Cost) : m.Warranty_Of ? 0 : num(m.Expected_Cost));
    /** Price after its lines changed: an agreed discount or extra is kept. */
    const repriced = (m, services, parts) => Math.max(0, round2(linesTotal(services, parts) + num(m.Price_Diff)));
    function cleanServices(v) {
        return list(v).map(x => ({ code: String(x.code || ''), name: String(x.name || '').trim().slice(0, 120), qty: num(x.qty) || 1, price: round2(Math.max(0, num(x.price))) })).filter(x => x.name && x.qty > 0).slice(0, 60);
    }
    /** The customer's car, remembered by its plate. */
    function keepVehicle(B, o) {
        const plate = String(o.plate || '').trim(), key = Act.plateKey(plate);
        if (!key) return '';
        const ex = byKey('Vehicles', 'ID', key), rec = { ID: key, Plate: plate };
        if (o.customer) rec.Customer = o.customer;
        if (o.phone) rec.Phone = String(o.phone);
        if (o.car) rec.Car = String(o.car);
        if (num(o.odometer) > num(ex && ex.Odometer)) { rec.Odometer = num(o.odometer); rec.Odometer_Date = B.t; }
        if (!ex) rec.Created = B.t;
        B.set('Vehicles', key, rec);
        return key;
    }

    // ---------------- VAT and closed periods
    /** VAT rate in percent (0 = VAT not used). Sales prices include it; purchase costs are before it. */
    const vatRate = () => Math.min(100, Math.max(0, num(cfgValue('vat_rate'))));
    /** VAT contained in an amount that includes it. */
    const vatIn = (amount, rate) => (rate > 0 ? round2(num(amount) * rate / (100 + rate)) : 0);
    const lockDate = () => String(cfgValue('lock_date') || '').slice(0, 10);
    /** Error when a date (ISO / YYYY-MM-DD) falls in a closed period. */
    function lockedFail(date) {
        const l = lockDate();
        const k = String(date || todayKey()).slice(0, 10);
        return l && k <= l ? fail('الفترة حتى ' + l + ' مقفلة محاسبياً: لا يمكن تسجيل أو تعديل عمليات بتاريخ ' + k) : null;
    }
    /** Operations that post money or stock: refused while today is inside a closed period. */
    const LEDGER_ACTIONS = ['processSale', 'voidSale', 'processReturn', 'addExpense', 'walletTransaction', 'walletTransfer', 'reconcileWallet', 'reverseWalletTx',
        'payInstallment', 'paySupplier', 'savePurchaseInvoice', 'returnPurchase', 'saveJournalEntry', 'reverseJournalEntry', 'receiveCustomerPayment', 'saveStockCount',
        'saveNewInstallmentContract', 'closeShift', 'addMaintPart', 'removeMaintPart', 'maintPayment',
        'addEmpTx', 'paySalary', 'receivePO', 'bankTransaction', 'saveCheque', 'setChequeStatus', 'saveAsset', 'disposeAsset', 'applyLateFees',
        'saveDebt', 'buyScrap', 'cancelEntry'];
    /** Operations an administrator may record under an earlier day (opDate), as they were written in the shop's notebook. */
    const DATED_ACTIONS = ['processSale', 'addExpense', 'receiveCustomerPayment', 'paySupplier', 'buyScrap', 'saveDebt', 'saveMaintenance'];
    const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'];
    const accountOf = code => (window.COA ? COA.ACCOUNTS.find(a => a.code === String(code)) : null) || byKey('Accounts', 'Code', String(code));

    // ---------------- optional features (Settings › Features): switched on/off by the administrator
    const parseObj = v => { if (v && typeof v === 'object') return v; try { const o = JSON.parse(v || '{}'); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } };
    const featOn = key => parseObj(cfgValue('features'))[key] === true;
    /** A setting of a feature (Config "feat_<key>"). */
    function fopt(key, opt, def) { const o = parseObj(cfgValue('feat_' + key)); return o[opt] === undefined || o[opt] === '' || o[opt] === null ? optDefault(key, opt, def) : o[opt]; }
    /** Default of an option as the Settings › Features page shows it (one source of truth for screen and server). */
    function optDefault(key, opt, def) {
        const all = window.FeaturesMixin && window.FeaturesMixin.FEATURES;
        const f = all && all.find(x => x.key === key);
        const o = f && (f.opts || []).find(x => x.k === opt);
        return o && o.def !== undefined ? o.def : def;
    }
    const truthy = v => v === true || v === 'true' || v === 1 || v === '1';
    /** Operation → feature it belongs to (refused while the feature is off). */
    const FEATURE_OF = {
        saveEmployee: 'hr', checkIn: 'hr', checkOut: 'hr', saveAttendance: 'hr', addEmpTx: 'hr', paySalary: 'hr',
        savePO: 'po', setPOStatus: 'po', receivePO: 'po', createVariants: 'variants', savePromotion: 'promotions', saveCoupon: 'coupons',
        adjustPoints: 'loyalty', updateContractInfo: 'inst_plus', applyLateFees: 'inst_plus', markReminded: 'inst_plus', enableTracking: 'tracking',
        saveBankAccount: 'banks', bankTransaction: 'banks', reconcileBank: 'banks', saveCheque: 'banks', setChequeStatus: 'banks',
        closeYear: 'year_close', reopenYear: 'year_close', saveAsset: 'assets', disposeAsset: 'assets', publishCatalog: 'catalog'
    };
    const FEATURE_NAMES = { hr: 'شؤون الموظفين', po: 'أوامر الشراء', variants: 'عدة مقاسات مرة واحدة', promotions: 'العروض', coupons: 'الكوبونات', loyalty: 'نقاط الولاء', inst_plus: 'ملف التقسيط', tracking: 'تتبع الصيانة', banks: 'البنوك والشيكات', year_close: 'إقفال السنة', assets: 'الأصول الثابتة', catalog: 'الكتالوج' };

    // ---------------- staff permissions (feature "perms"): administrators can do everything
    const PERM_DEFAULTS = { sell: true, discount: true, credit: true, returns: true, maintenance: true, maint_collect: true, wallets: true, expenses: true, collect: true, shortages: true, scrap: true, see_cost: false, view_stock: false, view_customers: false };
    const PERM_LABELS = { sell: 'البيع', discount: 'منح الخصم', credit: 'البيع الآجل والتقسيط', returns: 'المرتجعات', maintenance: 'الصيانة والشحن', maint_collect: 'تسليم الصيانة والشحن وتحصيلها', scrap: 'شراء البطاريات القديمة', wallets: 'عمليات المحافظ', expenses: 'تسجيل المصروفات', collect: 'التحصيل من العملاء', shortages: 'النواقص' };
    /** Operation → permission it needs. */
    const PERM_OF = { processSale: 'sell', processReturn: 'returns', saveMaintenance: 'maintenance', updateMaintenance: 'maintenance', addMaintPart: 'maintenance', maintPayment: 'maint_collect', walletTransaction: 'wallets', walletTransfer: 'wallets', reconcileWallet: 'wallets', addExpense: 'expenses', payInstallment: 'collect', receiveCustomerPayment: 'collect', addInstallmentPenalty: 'collect', saveShortage: 'shortages', setShortageStatus: 'shortages',
        setMaintServices: 'maintenance', setLoaner: 'maintenance', saveVehicle: 'maintenance', buyScrap: 'scrap' };
    function userPerms(c) {
        const u = c && c.uid ? cache.Users.find(x => x._id === c.uid) : null;
        return Object.assign({}, PERM_DEFAULTS, parseObj(u && u.Perms));
    }
    /** A clean permissions map from the user dialog (unknown keys dropped). */
    function permsRec(src) {
        const p = {};
        Object.keys(PERM_DEFAULTS).forEach(k => { if (src[k] !== undefined) p[k] = !!src[k]; });
        p.wallet_list = list(src.wallet_list).map(String).slice(0, 50);
        return p;
    }
    function denyPerm(c, key) {
        if (!c || c.isAdmin || !featOn('perms')) return null;
        return userPerms(c)[key] ? null : fail('لا تملك صلاحية ' + (PERM_LABELS[key] || key) + ' — راجع المدير');
    }
    function walletAllowed(c, name) {
        if (!c || c.isAdmin || !featOn('perms')) return true;
        const allowed = list(userPerms(c).wallet_list);
        return !allowed.length || allowed.includes(name);
    }

    // ---------------- manager approval (feature "approvals")
    // The PIN is the password of a dedicated Firebase Auth account: nothing that could be guessed is stored
    // in the database, and Firebase limits wrong attempts. Checking it needs the internet.
    const pinPass = pin => 'wsh-approve:' + String(pin);
    async function secondaryAuth(name) {
        const sec = firebase.apps.find(a => a.name === name) || firebase.initializeApp(window.FIREBASE_CONFIG, name);
        const sa = sec.auth();
        if (emulator && !sa.__emu) { sa.useEmulator('http://' + emulator + ':9099', { disableWarnings: true }); sa.__emu = true; }
        await sa.setPersistence(firebase.auth.Auth.Persistence.NONE);
        return sa;
    }
    async function verifyPin(pin) {
        const email = cfgValue('approval_email');
        if (!email) return { ok: false, error: 'لم يُضبط رمز موافقة المدير بعد (الإعدادات › الخصائص)' };
        if (!/^\d{4,8}$/.test(String(pin || ''))) return { ok: false, error: 'رمز موافقة المدير غير صحيح' };
        if (!online()) return { ok: false, error: 'التحقق من رمز المدير يحتاج اتصالاً بالإنترنت' };
        try {
            const sa = await secondaryAuth('approval');
            await sa.signInWithEmailAndPassword(String(email), pinPass(pin));
            await sa.signOut();
            return { ok: true };
        } catch (e) {
            const code = (e && e.code) || '';
            return { ok: false, error: code === 'auth/too-many-requests' ? 'محاولات خاطئة كثيرة: انتظر قليلاً ثم أعد المحاولة' : code === 'auth/network-request-failed' ? 'لا يوجد اتصال بالإنترنت للتحقق من الرمز' : 'رمز موافقة المدير غير صحيح' };
        }
    }
    /** null when allowed; otherwise a refusal the screen answers by asking the manager's PIN. */
    async function approvalGate(c, d, reasons) {
        if (!reasons.length || (c && c.isAdmin) || !featOn('approvals')) return null;
        if (!d.approvalPin) return Object.assign(fail('يلزم موافقة المدير: ' + reasons.join(' • ')), { approval: true, reasons });
        const v = await verifyPin(d.approvalPin);
        return v.ok ? null : Object.assign(fail(v.error), { approval: true, reasons, badPin: true });
    }
    const approvalOn = () => featOn('approvals');

    // ---------------- loyalty points (feature "loyalty")
    const pointsOf = customer => round2(cache.Loyalty.filter(l => l.Customer === customer).reduce((t, l) => t + num(l.Points), 0));
    const customerSpent = customer => cache.Sales.filter(s => !s.Voided && s.Customer === customer).reduce((t, s) => t + num(s.Total), 0);
    // ---------------- public maintenance tracking (feature "tracking")
    function randomToken(n) { const a = new Uint8Array(n || 16); crypto.getRandomValues(a); return Array.from(a, b => b.toString(36).padStart(2, '0').slice(-2)).join(''); }
    const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';
    /** Public status card of an order (Track/<token>): no phone number, no full name. */
    function trackDoc(m, status, B, isNew) {
        const st = String(status || m.Status || Act.stagesOf(m)[0]), stage = Act.stageIndex(m, st);
        const o = {
            Ref: m.Doc_No || m.ID, Device: m.Subject || '', Kind: Act.jobKind(m), Client: firstName(m.Client_Name), Status: st, Stage: stage, Cancelled: /ملغ|رفض|Cancel/i.test(st),
            Updated: B.t, Shop: String(cfgValue('shop_name') || 'الورشة'), Phone: String(fopt('tracking', 'phone', '') || cfgValue('shop_phone') || ''),
            Cost: truthy(fopt('tracking', 'show_cost', true)) ? jobPrice(m) : null, Warranty: !!m.Warranty_Of,
            History: FV.arrayUnion({ s: st, t: B.t })
        };
        if (isNew) o.Created = m.Date || B.t;
        return o;
    }
    /** Outstanding salary advances of an employee (paid advances − advances deducted from salaries). */
    const advancesOf = empId => round2(cache.EmpTx.filter(t => t.Emp_ID === empId && t.Type === 'advance').reduce((s, t) => s + num(t.Amount), 0)
        - cache.Payslips.filter(p => p.Emp_ID === empId && !p.Reversed).reduce((s, p) => s + num(p.Advances), 0));
    /** Money leaving / entering through cash or a wallet for the optional modules. */
    function payOut(B, method, wallet, amount, note, source) {
        if (method === 'Wallet') { if (!wallet) return fail('اختر المحفظة'); B.wallet(wallet, OUT, amount, note, source); }
        else B.cash(-amount);
        return null;
    }
    function payIn(B, method, wallet, amount, note, source) {
        if (method === 'Wallet') { if (!wallet) return fail('اختر المحفظة'); B.wallet(wallet, IN, amount, note, source); }
        else B.cash(amount);
        return null;
    }
    const BANK_TYPES = { deposit: 'إيداع من الخزينة', withdraw: 'سحب إلى الخزينة', fee: 'مصروفات بنكية', interest: 'فوائد دائنة', owner_in: 'إيداع من المالك', owner_out: 'سحب للمالك', supplier: 'تحويل لمورد', customer: 'تحويل من عميل', cheque_in: 'تحصيل شيك', cheque_out: 'صرف شيك', asset: 'شراء أصل' };
    const bankBalance = name => {
        const a = byKey('BankAccounts', 'Name', name);
        const sign = t => (['deposit', 'interest', 'owner_in', 'customer', 'cheque_in'].includes(t.Type) ? 1 : -1);
        return round2(num(a && a.Opening) + cache.BankTx.filter(t => t.Bank === name).reduce((s, t) => s + sign(t) * num(t.Amount), 0));
    };

    const SHORT_OPEN = 'مطلوب';
    const SHORT_STATUSES = ['مطلوب', 'تم الطلب', 'وصل', 'تم إبلاغ العميل', 'ملغي'];
    const ACTIONS = {
        // ---------------- sales
        async processSale(d, B, c) {
            const co = d.checkoutDetails || {};
            const items = list(d.items).filter(i => num(i.qty) > 0);
            if (!items.length) return fail('السلة فارغة');
            const type = co.type || 'Cash';
            const day = B.day;
            const customer = String(co.customer || '').trim() || 'عميل نقدي';
            if ((type === 'Credit' || type === 'Installment') && customer === 'عميل نقدي') return fail('اسم العميل إلزامي في البيع الآجل والتقسيط');
            if (type === 'Credit' || type === 'Installment') { const deny = denyPerm(c, 'credit'); if (deny) return deny; }
            // automatic promotions: the screen's discounts are accepted only when the rules grant them
            const promoOn = featOn('promotions');
            const P = promoOn ? Pricing.promotions(items.map(i => ({ code: i.code, price: num(i.price), qty: num(i.qty), disc: num(i.disc) })), cache.Promotions, code => byKey('Inventory', 'Code', code), day) : null;
            items.forEach((i, k) => {
                const claim = promoOn ? round2(Math.max(0, num(i.promoDisc))) : 0;
                i.promoDisc = P && claim <= P.lines[k].disc + 0.01 ? claim : (claim ? -1 : 0);
                i.promo = i.promoDisc > 0 ? P.lines[k].promo : '';
            });
            if (items.some(i => i.promoDisc < 0)) return fail('تغيّرت العروض المتاحة: حدّث السلة وأعد المحاولة');
            const promoOrder = promoOn ? round2(Math.max(0, num(co.promoOrder))) : 0;
            if (promoOn && promoOrder > P.order + 0.01) return fail('تغيّرت العروض المتاحة: حدّث السلة وأعد المحاولة');
            // discounts: per line (amount on the line) and on the whole invoice
            const gross = round2(items.reduce((t, i) => t + num(i.price) * num(i.qty), 0));
            const manualLine = round2(items.reduce((t, i) => t + Math.max(0, num(i.disc)), 0));
            const promoLine = round2(items.reduce((t, i) => t + i.promoDisc, 0));
            const manualInv = round2(Math.max(0, num(co.discount)));
            if (items.some(i => Math.max(0, num(i.disc)) + i.promoDisc > num(i.price) * num(i.qty) + 0.001)) return fail('خصم السطر أكبر من قيمته');
            // coupon and loyalty points: valued here, never trusted from the screen
            let couponDisc = 0, coupon = null;
            const net0 = round2(gross - manualLine - promoLine - manualInv - promoOrder);
            if (co.coupon) {
                if (!featOn('coupons')) return fail('كوبونات الخصم غير مفعلة');
                coupon = byKey('Coupons', 'Code', String(co.coupon).trim().toUpperCase());
                const v = Pricing.couponValue(coupon, net0, day);
                if (v.error) return fail(v.error);
                couponDisc = v.value;
                if (co.couponDisc !== undefined && Math.abs(couponDisc - num(co.couponDisc)) > 0.01) return fail('تغيّرت قيمة كود الخصم إلى ' + couponDisc + ': راجع الفاتورة وأعد المحاولة');
            }
            let pointsDisc = 0, redeem = 0;
            if (num(co.redeemPoints) > 0) {
                if (!featOn('loyalty')) return fail('نقاط الولاء غير مفعلة');
                if (customer === 'عميل نقدي') return fail('استبدال النقاط يحتاج اسم العميل');
                redeem = Math.floor(num(co.redeemPoints));
                const bal = pointsOf(customer);
                if (redeem > bal) return fail('رصيد نقاط العميل ' + bal + ' فقط');
                if (redeem < num(fopt('loyalty', 'min_redeem', 0))) return fail('الحد الأدنى للاستبدال ' + num(fopt('loyalty', 'min_redeem', 0)) + ' نقطة');
                pointsDisc = round2(Math.min(redeem * num(fopt('loyalty', 'point_value', 0.1)), Math.max(0, net0 - couponDisc)));
            }
            const autoDisc = round2(promoLine + promoOrder + couponDisc + pointsDisc);
            const invDisc = round2(manualInv + promoOrder + couponDisc + pointsDisc);
            const lineDisc = round2(manualLine + promoLine);
            const discount = round2(lineDisc + invDisc);
            const manualDisc = round2(manualLine + manualInv);
            if (discount > gross + 0.001) return fail('الخصم أكبر من قيمة الفاتورة');
            if (manualDisc > 0) { const deny = denyPerm(c, 'discount'); if (deny) return deny; }
            // the manager approves: a big discount, selling below cost (the employee's own discounts only)
            const reasons = [];
            const maxPct = num(cfgValue('max_discount_pct'));
            const pct = gross > 0 ? manualDisc / gross * 100 : 0;
            if (!c.isAdmin && maxPct > 0 && pct > maxPct + 0.001) {
                if (!approvalOn()) return fail('الخصم يتجاوز الحد المسموح للموظف (' + maxPct + '%) — يلزم المدير');
                reasons.push('خصم ' + round2(pct) + '% أكبر من حد الموظف ' + maxPct + '%');
            }
            if (approvalOn()) {
                const lim = num(fopt('approvals', 'discount_pct', 10));
                if (lim > 0 && pct > lim + 0.001 && !reasons.length) reasons.push('خصم ' + round2(pct) + '% (الحد ' + lim + '%)');
                if (truthy(fopt('approvals', 'below_cost', true))) {
                    items.forEach(i => {
                        const p = byKey('Inventory', 'Code', i.code);
                        const unit = (num(i.price) * num(i.qty) - Math.max(0, num(i.disc))) / num(i.qty);
                        if (p && num(p.Cost_Price) > 0 && unit < num(p.Cost_Price) - 0.001) reasons.push('بيع ' + (i.name || p.Product_Name) + ' بأقل من التكلفة');
                    });
                }
            }
            const gate = await approvalGate(c, d, reasons);
            if (gate) return gate;
            const total = round2(gross - discount);
            // an old battery taken in exchange settles part of the price; the rest is paid or owed
            const old = co.scrap && num(co.scrap.qty) > 0 ? { qty: Math.round(num(co.scrap.qty)), value: round2(Math.max(0, num(co.scrap.value))) } : null;
            if (old && old.value > total + 0.001) return fail('قيمة البطارية القديمة (' + old.value + ') أكبر من الفاتورة (' + total + '): سجّلها شراء سكراب منفصل');
            const net = round2(total - (old ? old.value : 0));
            const short = stockShortages(items, B.ctx.store);
            if (short.length && !allowNegative() && !(d.override && c.isAdmin)) {
                return Object.assign(fail('الكمية غير متوفرة: ' + short.map(x => x.name + ' (المتاح ' + x.have + ' والمطلوب ' + x.need + ')').join('، ')), { stock: true, shortages: short });
            }
            const id = newId('INV');
            const paid = (type === 'Cash' || type === 'Wallet' || type === 'Mixed') ? net : Math.min(net, round2(Math.max(0, num(co.paid))));
            const upd = co.updateCashOrWallet !== false;
            let walletName = '';
            let payments = [];
            if (type === 'Mixed') {
                payments = list(co.payments).map(p => ({ method: p.method === 'Wallet' ? 'Wallet' : 'Cash', wallet: p.method === 'Wallet' ? String(p.wallet || '') : '', amount: round2(p.amount) })).filter(p => p.amount > 0);
                if (payments.length < 1) return fail('أدخل مبالغ الدفع');
                if (payments.some(p => p.method === 'Wallet' && !p.wallet)) return fail('حدد المحفظة لكل دفعة محفظة');
                const sum = round2(payments.reduce((t, p) => t + p.amount, 0));
                if (Math.abs(sum - net) > 0.009) return fail('مجموع الدفعات (' + sum + ') لا يساوي المطلوب (' + net + ')');
                if (upd) payments.forEach(p => { if (p.method === 'Wallet') B.wallet(p.wallet, IN, p.amount, 'فاتورة ' + id, 'sale'); else B.cash(p.amount); });
                walletName = (payments.find(p => p.method === 'Wallet') || {}).wallet || '';
            }
            if (type === 'Cash' && upd) B.cash(paid);
            if (type === 'Wallet') { walletName = co.walletName || ''; if (!walletName) return fail('حدد المحفظة'); if (upd) B.wallet(walletName, IN, paid, 'فاتورة ' + id, 'sale'); }
            if (type === 'Credit' && paid > 0 && upd) {
                if (co.downpaymentType === 'Wallet') { walletName = co.walletName || ''; if (!walletName) return fail('حدد المحفظة'); B.wallet(walletName, IN, paid, 'مدفوع من فاتورة ' + id, 'sale'); }
                else B.cash(paid);
            }
            let contractId = '';
            if (type === 'Installment') {
                if (paid > 0 && upd) {
                    if (co.downpaymentType === 'Wallet') { walletName = co.walletName || ''; if (!walletName) return fail('حدد المحفظة'); B.wallet(walletName, IN, paid, 'مقدم فاتورة ' + id, 'sale'); }
                    else B.cash(paid);
                }
                const principal = round2(net - paid);
                if (principal <= 0) return fail('مبلغ التقسيط يجب أن يكون أكبر من الصفر');
                const n = Math.max(1, Math.min(120, Math.round(num(co.months) || 1)));
                const weekly = co.installmentDurationType === 'Weekly';
                const totalI = round2(principal * (1 + num(co.interestRate) / 100));
                const each = round2(totalI / n);
                const start = B.day;
                const schedule = Array.from({ length: n }).map((_, i) => ({ dueDate: addMonths(start, i + 1, weekly), amount: i === n - 1 ? round2(totalI - each * (n - 1)) : each, status: 'Pending' }));
                contractId = newId('C');
                B.set('Installments', contractId, B.stamp({
                    ID: contractId, Date: B.t, Customer: customer, Invoice_ID: id, Total: totalI, Paid: 0, Principal: principal,
                    Deposit: paid, Interest_Rate: num(co.interestRate), Months: n, Period: weekly ? 'Weekly' : 'Monthly', Schedule: JSON.stringify(schedule)
                }), false);
            }
            const lines = items.map(i => {
                const p = byKey('Inventory', 'Code', i.code);
                const o = { code: String(i.code), name: i.name || (p ? p.Product_Name : ''), price: num(i.price), qty: num(i.qty), cost: p && !Act.noStock(p) ? round2(p.Cost_Price) : 0, kind: Act.kindOf(p || { Category: i.category }) };
                const ld = round2(Math.max(0, num(i.disc)) + i.promoDisc);
                if (ld > 0) o.disc = ld;
                if (i.promoDisc > 0) { o.promo = i.promo; o.promoDisc = i.promoDisc; }
                if (i.serial) { o.serial = String(i.serial).trim(); o.warrantyMonths = num(i.warrantyMonths); }
                if (i.listPrice !== undefined && num(i.listPrice) !== num(i.price)) o.listPrice = num(i.listPrice);
                return o;
            });
            const rec = { Invoice_ID: id, Date: B.t, Customer: customer, Payment_Type: type, Total: total, Paid: paid, Wallet_Name: walletName, Contract_ID: contractId, Items_JSON: JSON.stringify(lines), Funds_Updated: upd, Gross: gross, Discount: discount, Invoice_Discount: invDisc, Payments_JSON: payments.length ? JSON.stringify(payments) : '', Negative_Stock: short.length ? short.map(x => x.code).join(',') : '', VAT: vatIn(total, vatRate()), VAT_Rate: vatRate() };
            if (autoDisc) Object.assign(rec, { Promo_Discount: round2(promoLine + promoOrder), Coupon: coupon ? coupon.Code : '', Coupon_Discount: couponDisc, Points_Redeemed: redeem, Points_Discount: pointsDisc });
            if (promoOrder) rec.Order_Promo = P.orderPromo;
            if (old) {
                rec.Scrap_ID = takeScrap(B, { source: 'TradeIn', qty: old.qty, value: old.value, amps: co.scrap.amps, customer: customer === 'عميل نقدي' ? '' : customer, method: 'Trade', invoice: id });
                Object.assign(rec, { Scrap_Qty: old.qty, Scrap_Value: old.value });
            }
            if (String(co.note || '').trim()) rec.Note = String(co.note).trim().slice(0, 500);
            if (co.plate && Act.plateKey(co.plate)) {
                rec.Plate = String(co.plate).trim();
                if (num(co.odometer) > 0) rec.Odometer = num(co.odometer);
                rec.Vehicle_ID = keepVehicle(B, { plate: co.plate, odometer: co.odometer, customer: customer === 'عميل نقدي' ? '' : customer, car: co.car });
            }
            if (co.priceList) rec.Price_List = String(co.priceList);
            if (reasons.length) Object.assign(rec, { Approved: reasons.join(' • '), Approved_At: B.t });
            if (!online()) rec.Offline = true;
            B.set('Sales', id, B.stamp(rec), false);
            lines.forEach(it => {
                B.stock(it.code, -it.qty);
                if (it.serial) markSerialSold(B, it, id, customer);
            });
            B.customer(customer, co.phone);
            if (coupon) B.inc('Coupons', coupon.Code, 'Used', 1);
            // loyalty: points used and earned on this invoice
            let earned = 0;
            if (featOn('loyalty') && customer !== 'عميل نقدي') {
                if (redeem) B.add('Loyalty', B.stamp({ ID: newId('LP'), Date: B.t, Customer: customer, Points: -redeem, Type: 'redeem', Ref: id, Value: pointsDisc, Note: 'استبدال على فاتورة' }));
                const tier = Pricing.tierOf(customerSpent(customer), fopt('loyalty', 'tiers', ''));
                earned = Pricing.earnPoints(total, fopt('loyalty', 'earn_per', 10), tier ? tier.mult : 1);
                if (earned) B.add('Loyalty', B.stamp({ ID: newId('LP'), Date: B.t, Customer: customer, Points: earned, Type: 'earn', Ref: id, Note: tier ? 'فئة ' + tier.name : '' }));
            }
            return { invoiceId: id, contractId, total, net, earned, approved: reasons.length ? reasons : undefined };
        },
        voidSale(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const s = byKey('Sales', 'Invoice_ID', d.id);
            if (!s) return fail('الفاتورة غير موجودة');
            if (s.Voided) return fail('الفاتورة ملغاة من قبل');
            const lk = lockedFail(s.Date); if (lk) return lk;
            if (cache.Returns.some(r => String(r.Invoice_ID) === String(s.Invoice_ID))) return fail('على الفاتورة مرتجعات: لا يمكن إلغاؤها، استخدم المرتجع');
            const contract = s.Contract_ID ? byKey('Installments', 'ID', s.Contract_ID) : null;
            if (contract && num(contract.Paid) > 0) return fail('تم تحصيل أقساط على هذه الفاتورة: لا يمكن إلغاؤها');
            const reason = String(d.reason || '').trim();
            const store = s.Store || B.ctx.store;
            const old = s.Scrap_ID ? byKey('ScrapIn', 'ID', s.Scrap_ID) : null;
            if (old && !old.Cancelled) { const bad = dropScrap(B, old, 'إلغاء فاتورة ' + (s.Doc_No || s.Invoice_ID)); if (bad) return bad; }
            B.putBack(list(s.Items_JSON), store);
            list(s.Items_JSON).forEach(it => {
                if (it.serial) B.set('Serials', String(it.serial).trim(), { Status: 'InStock', Invoice_ID: '', Customer: '', Sold_Date: '', Warranty_End: '', Notes: 'إلغاء فاتورة ' + s.Invoice_ID });
            });
            const paid = round2(s.Paid !== undefined && s.Paid !== '' ? s.Paid : s.Total);
            if (s.Funds_Updated !== false && paid) {
                if (s.Payment_Type === 'Mixed') list(s.Payments_JSON).forEach(p => { if (p.method === 'Wallet') B.wallet(p.wallet, OUT, p.amount, 'إلغاء فاتورة ' + (s.Doc_No || s.Invoice_ID), 'void'); else B.cash(-num(p.amount), store); });
                else if (s.Wallet_Name && ['Wallet', 'Installment', 'Credit'].includes(s.Payment_Type)) B.wallet(s.Wallet_Name, OUT, paid, 'إلغاء فاتورة ' + (s.Doc_No || s.Invoice_ID), 'void');
                else B.cash(-paid, store);
            }
            if (contract) B.set('Installments', contract._id, { Voided: true, Voided_At: B.t });
            B.set('Sales', s._id, { Voided: true, Voided_By: B.ctx.user, Voided_At: B.t, Void_Reason: reason });
            if (s.Coupon && byKey('Coupons', 'Code', s.Coupon)) B.inc('Coupons', s.Coupon, 'Used', -1);
            // loyalty points of the invoice go back: earned ones are taken, redeemed ones returned
            cache.Loyalty.filter(l => String(l.Ref) === String(s.Invoice_ID) && num(l.Points)).forEach(l => {
                B.add('Loyalty', B.stamp({ ID: newId('LP'), Date: B.t, Customer: l.Customer, Points: -num(l.Points), Type: 'reverse', Ref: s.Invoice_ID, Note: 'إلغاء فاتورة' }));
            });
            return {};
        },
        async processReturn(d, B, c) {
            const items = list(d.items).filter(i => num(i.qty) > 0);
            if (!items.length) return fail('لا توجد أصناف للمرتجع');
            const sale = d.invoiceId ? byKey('Sales', 'Invoice_ID', d.invoiceId) : null;
            if (d.invoiceId && !sale) return fail('الفاتورة الأصلية غير موجودة');
            if (sale && sale.Voided) return fail('الفاتورة ملغاة ولا يمكن الإرجاع منها');
            const reasons = [];
            if (approvalOn()) {
                const maxDays = num(fopt('approvals', 'return_days', 14));
                const age = sale ? Math.floor((Date.now() - new Date(sale.Date).getTime()) / 86400000) : 0;
                if (sale && maxDays > 0 && age > maxDays) reasons.push('مرتجع بعد ' + age + ' يوم من البيع (الحد ' + maxDays + ')');
                if (!sale && truthy(fopt('approvals', 'return_noinv', true))) reasons.push('مرتجع بدون فاتورة');
            }
            const gate = await approvalGate(c, d, reasons);
            if (gate) return gate;
            const saleLines = sale ? list(sale.Items_JSON) : [];
            if (sale) {
                const prev = cache.Returns.filter(r => String(r.Invoice_ID) === String(d.invoiceId));
                const returned = code => prev.reduce((t, r) => t + list(r.Items_JSON).reduce((x, it) => x + (String(it.code) === String(code) ? num(it.qty) : 0), 0), 0);
                const asked = {};
                items.forEach(i => { asked[String(i.code)] = (asked[String(i.code)] || 0) + num(i.qty); });
                for (const code of Object.keys(asked)) {
                    const sold = saleLines.filter(l => String(l.code) === code).reduce((t, l) => t + num(l.qty), 0);
                    const left = sold - returned(code);
                    if (asked[code] > left) return fail('الكمية المرتجعة من الصنف ' + code + ' أكبر من المتاح للإرجاع (' + Math.max(0, left) + ')');
                }
                const soldSerials = saleLines.filter(l => l.serial).map(l => String(l.serial));
                const bad = items.find(i => i.serial && !soldSerials.includes(String(i.serial).trim()));
                if (bad) return fail('السيريال ' + bad.serial + ' ليس من هذه الفاتورة');
            }
            let total = 0, cost = 0;
            const store = sale ? (sale.Store || B.ctx.store) : B.ctx.store;
            items.forEach(it => {
                total += num(it.price) * num(it.qty);
                const line = saleLines.find(l => String(l.code) === String(it.code) && l.cost !== undefined);
                const p = byKey('Inventory', 'Code', it.code);
                const unit = p && Act.noStock(p) ? 0 : (p && num(p.Cost_Price)) || num(line && line.cost);     // back on the shelf at what the shelf costs today
                it.cost = unit;
                cost += unit * num(it.qty);
                B.stock(it.code, num(it.qty), store);
                if (it.serial) B.set('Serials', String(it.serial).trim(), { Serial: String(it.serial).trim(), Code: String(it.code), Status: 'Returned', Notes: 'مرتجع من ' + (d.invoiceId || '') });
            });
            total = round2(total);
            const method = d.refundMethod || 'Cash';
            if (method === 'Cash') B.cash(-total, store);
            else if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); B.wallet(d.walletName, OUT, total, 'مرتجع فاتورة ' + ((sale && sale.Doc_No) || d.invoiceId || ''), 'return'); }
            const id = newId('RET');
            B.set('Returns', id, B.stamp({
                ID: id, Date: B.t, Invoice_ID: d.invoiceId || '', Customer: d.customer || '', Items_JSON: JSON.stringify(items),
                Total: total, Cost: round2(cost), Refund_Method: method, Wallet_Name: d.walletName || '', Reason: d.reason || '',
                VAT: vatIn(total, sale ? num(sale.VAT_Rate) : vatRate()), VAT_Rate: sale ? num(sale.VAT_Rate) : vatRate(),
                Approved: reasons.join(' • ')
            }), false);
            // loyalty: the points earned on the returned part are taken back
            if (sale && num(sale.Total) > 0) {
                const earned = cache.Loyalty.filter(l => String(l.Ref) === String(sale.Invoice_ID) && l.Type === 'earn').reduce((t, l) => t + num(l.Points), 0);
                const back = Math.min(earned, Math.round(earned * total / num(sale.Total)));
                if (back > 0) B.add('Loyalty', B.stamp({ ID: newId('LP'), Date: B.t, Customer: sale.Customer, Points: -back, Type: 'reverse', Ref: id, Note: 'مرتجع من ' + (sale.Doc_No || sale.Invoice_ID) }));
            }
            return { id, total };
        },

        // ---------------- inventory
        saveProduct(d, B) {
            const x = productRec(d, B.t, cache.Inventory);
            if (x.success === false) return x;
            const { code, rec } = x, was = byKey('Inventory', 'Code', code);
            B.set('Inventory', code, rec);
            if (was && !num(was.Cost_Price) && rec.Cost_Price > 0) costBefore(B, { [code]: rec.Cost_Price });
            if (d.Warranty_Months !== undefined || d.Track_Serial !== undefined) {
                B.set('ProductExtras', code, { Code: code, Warranty_Months: num(d.Warranty_Months), Track_Serial: !!d.Track_Serial });
            }
            return { code };
        },
        addSerials(d, B) {
            if (!d.code || !list(d.serials).length) return fail('الكود والأرقام التسلسلية مطلوبة');
            return addSerialRows(B, d.code, list(d.serials));
        },
        saveStockCount(d, B) {
            const lines = list(d.lines);
            if (!lines.length) return fail('لا توجد بنود جرد');
            let diffQty = 0, diffValue = 0;
            lines.forEach(l => {
                const p = byKey('Inventory', 'Code', l.code);
                if (p && Act.noStock(p)) return;
                const expected = p ? num(p.Stock) : num(l.expected);
                const diff = num(l.counted) - expected;
                l.expected = expected; l.diff = diff;
                diffQty += diff; diffValue += diff * (p ? num(p.Cost_Price) : 0);
                if (d.apply && p && diff !== 0) B.set('Inventory', l.code, { Stock: num(l.counted) });
            });
            const id = newId('CNT');
            B.set('StockCounts', id, B.stamp({ ID: id, Date: B.t, Lines_JSON: JSON.stringify(lines), Diff_Qty: diffQty, Diff_Value: round2(diffValue), Applied: !!d.apply, Note: d.note || '' }), false);
            return { id, diffQty, diffValue };
        },
        stockTransfer(d, B) {
            const items = list(d.items).filter(i => num(i.qty) > 0);
            if (!d.from || !d.to || d.from === d.to) return fail('حدد فرعين مختلفين');
            if (!items.length) return fail('لا توجد أصناف للتحويل');
            items.forEach(it => { B.branch(it.code, d.from, -num(it.qty)); B.branch(it.code, d.to, num(it.qty)); });
            const id = newId('TR');
            B.set('Transfers', id, B.stamp({ ID: id, Date: B.t, From: d.from, To: d.to, Items_JSON: JSON.stringify(items), Note: d.note || '' }), false);
            return { id };
        },

        // ---------------- workshop orders: car repairs (Kind repair) and battery charging (Kind charge)
        saveMaintenance(d, B) {
            const charge = d.Kind === 'charge', kind = charge ? 'charge' : 'repair';
            const client = String(d.Client_Name || '').trim();
            if (!client) return fail('اسم العميل مطلوب');
            const text = k => String(d[k] === undefined || d[k] === null ? '' : d[k]).trim();
            const amp = text('Amp'), subject = text('Subject') || (charge ? ['بطارية', text('Brand'), amp ? amp + ' أمبير' : ''].filter(Boolean).join(' ') : '');
            if (!subject) return fail('اكتب السيارة (النوع والموديل)');
            const warranty = !!d.Warranty_Of;
            const services = cleanServices(d.services).map(x => (warranty ? Object.assign(x, { price: 0 }) : x));
            if (!charge && !text('Issue') && !services.length) return fail('اكتب الشكوى أو اختر خدمة واحدة على الأقل');
            // a price agreed without choosing services is kept as one line, so parts add to it
            if (!services.length && !warranty && num(d.Expected_Cost) > 0) services.push({ code: '', name: charge ? 'شحن بطارية' : 'أجرة الصيانة', qty: 1, price: round2(d.Expected_Cost) });
            const id = newId(charge ? 'B' : 'M'), stage0 = Act.STAGES[kind][0];
            const rec = {
                ID: id, Kind: kind, Date: B.t, Client_Name: client, Phone: text('Phone'), Subject: subject, Issue: text('Issue'),
                Services_JSON: JSON.stringify(services), Expected_Cost: warranty ? 0 : linesTotal(services, []), Status: stage0
            };
            if (charge) {
                Object.assign(rec, {
                    Brand: text('Brand'), Amp: amp, Volt: text('Volt') || '12', Qty: Math.max(1, Math.round(num(d.Qty)) || 1), Tag_No: text('Tag_No'), Charge_Type: (Act.CHARGE_TYPES.find(x => x.key === d.Charge_Type) || Act.CHARGE_TYPES[0]).key,
                    Volt_In: num(d.Volt_In) || '', Loaner: text('Loaner')
                });
                if (rec.Tag_No && find('Maintenance', m => m.Kind === 'charge' && String(m.Tag_No) === rec.Tag_No && Act.stageIndex(m) < 4 && !/ملغي/.test(m.Status || ''))) return fail('رقم الملصق ' + rec.Tag_No + ' على بطارية أخرى لم تُسلَّم بعد');
            } else {
                Object.assign(rec, { Plate: text('Plate'), Odometer: num(d.Odometer) || '', Technician: text('Technician') });
                rec.Vehicle_ID = keepVehicle(B, { plate: rec.Plate, odometer: rec.Odometer, customer: client, phone: rec.Phone, car: subject });
            }
            // repair warranty: the same car back within the warranty days is repaired free of charge
            if (warranty) {
                if (!featOn('repair_warranty')) return fail('ضمان الإصلاح غير مفعل');
                const prev = byKey('Maintenance', 'ID', d.Warranty_Of);
                if (!prev || !Act.isDelivered(prev.Status)) return fail('الإصلاح السابق غير موجود أو لم يُسلَّم');
                const days = num(fopt('repair_warranty', 'days', 30));
                const age = Math.floor((Date.now() - new Date(prev.Delivered_Date || prev.Collected_Date || prev.Date).getTime()) / 86400000);
                if (days > 0 && age > days) return fail('انتهى ضمان الإصلاح السابق (' + age + ' يوم من التسليم، والضمان ' + days + ' يوم)');
                rec.Warranty_Of = prev.ID;
            }
            let token = '';
            if (featOn('tracking')) { token = randomToken(12); rec.Track_Token = token; }
            B.set('Maintenance', id, B.stamp(rec), false);
            B.add('MaintLog', { Time: B.t, Maint_Key: id, Status: stage0, Note: rec.Warranty_Of ? 'استلام بضمان إصلاح ' + ((byKey('Maintenance', 'ID', rec.Warranty_Of) || {}).Doc_No || rec.Warranty_Of) : charge ? 'استلام بطارية للشحن' : 'استلام السيارة', User: B.ctx.user });
            if (token) B.set('Track', token, trackDoc(rec, stage0, B, true), false);
            B.customer(client, rec.Phone);
            return { id, token };
        },
        enableTracking(d, B) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (m.Track_Token) return { token: m.Track_Token };
            const token = randomToken(12);
            B.set('Maintenance', m.ID, { Track_Token: token });
            B.set('Track', token, trackDoc(m, m.Status || '', B, true), false);
            return { token };
        },
        updateMaintenance(d, B, c) {
            const id = d.id || d.key;
            const m = byKey('Maintenance', 'ID', id);
            if (!m) return fail('الطلب غير موجود');
            const rec = {}, charge = Act.jobKind(m) === 'charge', what = charge ? 'شحن ' : 'صيانة ', ref = m.Doc_No || id;
            const delivering = !!d.status && Act.isDelivered(d.status) && !m.Collected;
            if (delivering) { const deny = denyPerm(c, 'maint_collect'); if (deny) return deny; }
            if (d.status && d.status !== 'ملغي' && !Act.stagesOf(m).includes(d.status)) return fail('حالة غير معروفة: ' + d.status);
            if (d.status && m.Collected && !Act.isDelivered(d.status)) return fail('الطلب اتسلّم واتحاسب عليه، فلا يمكن تغيير حالته');
            // cancelled: parts must be back on the shelf, and the deposit can be given back to the customer
            if (d.status === 'ملغي' && jobParts(m).length) return fail('على الطلب قطع مصروفة: رجّعها للمخزون قبل الإلغاء');
            if (d.status === 'ملغي' && d.refund && !m.Collected) {
                const pays = list(m.Payments_JSON), held = round2(pays.reduce((t, p) => t + num(p.amount), 0));
                if (held <= 0) return fail('لا يوجد عربون لرده');
                const deny = denyPerm(c, 'maint_collect'); if (deny) return deny;
                const lk = lockedFail(); if (lk) return lk;
                const method = d.refundMethod === 'Wallet' ? 'Wallet' : 'Cash';
                if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); if (!walletAllowed(c, d.walletName)) return fail('غير مسموح لك بالعمل على المحفظة ' + d.walletName); B.wallet(d.walletName, OUT, held, 'رد عربون ' + what + ref, 'maintenance'); }
                else B.cash(-held);
                pays.push({ key: newId('MPay'), date: B.t, amount: -held, method, wallet: method === 'Wallet' ? d.walletName : '', kind: 'refund', user: B.ctx.user, store: B.ctx.store });
                Object.assign(rec, { Payments_JSON: JSON.stringify(pays), Deposit: 0, Refunded: held });
                B.add('MaintLog', { Time: B.t, Maint_Key: id, Status: '', Note: 'رد العربون ' + held + (method === 'Wallet' ? ' (محفظة ' + d.walletName + ')' : ' (نقدي)'), User: B.ctx.user });
            }
            // delivery: the price is earned now; what was not paid (deposits + paid now) can go on the customer's account
            if (delivering) {
                const price = round2(d.finalCost !== undefined && d.finalCost !== '' ? d.finalCost : jobPrice(m));
                const pays = list(m.Payments_JSON), deposit = round2(pays.reduce((t, p) => t + num(p.amount), 0));
                const now = round2(d.collectAmount !== undefined && d.collectAmount !== '' ? d.collectAmount : Math.max(0, price - deposit));
                if (price < 0 || now < 0) return fail('مبلغ التحصيل غير صحيح');
                if (round2(deposit + now) > price + 0.005) return fail('المحصّل (' + round2(deposit + now) + ') أكبر من السعر (' + price + ')');
                const due = round2(price - deposit - now);
                if (due > 0.005) {
                    if (d.dueTo !== 'account') return fail('المتبقي ' + due + ' لم يُحصّل: حصّله كاملاً أو اختر «الباقي آجل على حساب العميل»');
                    if (!m.Client_Name) return fail('اكتب اسم العميل لتسجيل الباقي على حسابه');
                    const deny2 = denyPerm(c, 'credit'); if (deny2) return deny2;
                }
                const method = d.collectMethod === 'Wallet' ? 'Wallet' : 'Cash';
                if (now > 0) {
                    const lk = lockedFail(); if (lk) return lk;
                    if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); if (!walletAllowed(c, d.walletName)) return fail('غير مسموح لك بالعمل على المحفظة ' + d.walletName); B.wallet(d.walletName, IN, now, what + ref, 'maintenance'); }
                    else B.cash(now);
                    pays.push({ key: newId('MPay'), date: B.t, amount: now, method, wallet: method === 'Wallet' ? d.walletName : '', kind: 'delivery', user: B.ctx.user, store: B.ctx.store });
                }
                if (due > 0.005) B.customer(m.Client_Name, m.Phone);
                Object.assign(rec, {
                    Collected: true, Paid_Amount: price, Deposit: deposit, Collected_Now: now, Due: due > 0.005 ? due : 0, Payments_JSON: JSON.stringify(pays),
                    Pay_Method: method, Wallet_Name: method === 'Wallet' ? d.walletName : '', Collected_Date: B.t, Collected_By: B.ctx.user, Collected_Store: B.ctx.store,
                    VAT: vatIn(price, vatRate()), VAT_Rate: vatRate()
                });
            }
            if (d.status) rec.Status = d.status;
            if (d.finalCost !== undefined && d.finalCost !== '' && !m.Collected) {
                rec.Final_Cost = round2(Math.max(0, num(d.finalCost)));
                rec.Price_Diff = round2(rec.Final_Cost - linesTotal(jobServices(m), jobParts(m)));
            }
            if (d.technician !== undefined) rec.Technician = String(d.technician || '');
            if (d.status && Act.isDelivered(d.status)) rec.Delivered_Date = B.t;
            if (charge) {
                const stage = d.status && d.status !== 'ملغي' ? Act.stageIndex(m, d.status) : -1;
                if (d.slot !== undefined) rec.Slot = String(d.slot || '');
                if (d.chargeType && Act.CHARGE_TYPES.some(x => x.key === d.chargeType)) rec.Charge_Type = d.chargeType;
                if (stage === 1) {
                    const hours = num(d.hours) || (Act.CHARGE_TYPES.find(x => x.key === (rec.Charge_Type || m.Charge_Type)) || Act.CHARGE_TYPES[0]).hours;
                    rec.Start_Time = B.t; rec.End_Time = '';
                    rec.Due_Time = new Date(new Date(B.t).getTime() + hours * 3600000).toISOString();
                } else if (stage >= 2 && m.Start_Time && !m.End_Time) rec.End_Time = B.t;
                if (stage === 0 || stage >= 2) rec.Slot = '';                                  // off the charger: its place is free
                if (num(d.voltOut) > 0) rec.Volt_Out = num(d.voltOut);
                if (d.loanerBack && m.Loaner && !m.Loaner_Returned) rec.Loaner_Returned = B.t;
            }
            B.set('Maintenance', id, rec);
            B.add('MaintLog', { Time: B.t, Maint_Key: id, Status: d.status || '', Note: d.note || '', User: B.ctx.user });
            if (m.Track_Token && (d.status || rec.Final_Cost !== undefined)) B.set('Track', m.Track_Token, trackDoc(Object.assign({}, m, rec), rec.Status || m.Status, B, false));
            return {};
        },
        /** The services of an order (what was done and its price). The order's price follows its lines. */
        setMaintServices(d, B) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (m.Collected || /ملغي/.test(m.Status || '')) return fail('الطلب مُسلَّم أو ملغي ولا يمكن تعديل خدماته');
            const services = d.services === undefined ? jobServices(m) : cleanServices(d.services), parts = jobParts(m);
            if (d.partPrices) parts.forEach(p => { const v = d.partPrices[p.key]; if (v !== undefined && v !== '') p.price = round2(Math.max(0, num(v))); });
            B.set('Maintenance', m.ID, { Services_JSON: JSON.stringify(services), Parts_JSON: JSON.stringify(parts), Final_Cost: repriced(m, services, parts) });
            if (d.note) B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: String(d.note), User: B.ctx.user });
            return {};
        },
        /** The battery lent to a charging customer came back (or was given now). */
        setLoaner(d, B) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (d.loaner !== undefined) {
                B.set('Maintenance', m.ID, { Loaner: String(d.loaner || '').trim(), Loaner_Returned: '' });
                B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: d.loaner ? 'سلف العميل: ' + d.loaner : 'إلغاء السلف', User: B.ctx.user });
            } else {
                if (!m.Loaner || m.Loaner_Returned) return fail('لا يوجد سلف مع العميل على هذا الطلب');
                B.set('Maintenance', m.ID, { Loaner_Returned: B.t });
                B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: 'رجعت السلف: ' + m.Loaner, User: B.ctx.user });
            }
            return {};
        },
        saveVehicle(d, B) {
            const plate = String(d.Plate || '').trim(), key = Act.plateKey(plate);
            if (!key) return fail('رقم السيارة مطلوب');
            const ex = byKey('Vehicles', 'ID', key);
            if (!d.ID && ex) return fail('السيارة ' + ex.Plate + ' مسجلة بالفعل' + (ex.Customer ? ' باسم ' + ex.Customer : ''));
            if (d.ID && d.ID !== key) return fail('رقم السيارة لا يتغير: سجّل الرقم الصحيح كسيارة جديدة');
            const rec = { ID: key, Plate: plate };
            ['Customer', 'Phone', 'Car', 'Year', 'Tire_Size', 'Battery', 'Notes'].forEach(k => { if (d[k] !== undefined) rec[k] = String(d[k] || '').trim().slice(0, 200); });
            if (rec.Tire_Size) rec.Tire_Size = Act.shopSize(rec.Tire_Size);
            if (d.Odometer !== undefined && d.Odometer !== '') { rec.Odometer = num(d.Odometer); rec.Odometer_Date = B.t; }
            if (!ex) rec.Created = B.t;
            B.set('Vehicles', key, rec);
            if (rec.Customer) B.customer(rec.Customer, rec.Phone);
            return { id: key };
        },

        // ---------------- old batteries bought (scrap)
        buyScrap(d, B, c) {
            const qty = Math.round(num(d.qty)), value = round2(d.amount), customer = String(d.customer || '').trim();
            if (!(qty > 0)) return fail('أدخل عدد البطاريات');
            if (value < 0) return fail('أدخل المبلغ المدفوع');
            const method = ['Cash', 'Wallet', 'Account'].includes(d.method) ? d.method : 'Cash', funds = d.funds !== false;
            if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); if (!walletAllowed(c, d.walletName)) return fail('غير مسموح لك بالعمل على المحفظة ' + d.walletName); }
            if (method === 'Account' && (!customer || customer === 'عميل نقدي')) return fail('اكتب اسم العميل لخصم القيمة من حسابه');
            const pid = method === 'Account' && value > 0 ? newId('CP') : '';
            const id = takeScrap(B, { source: 'Buy', qty, value, amps: d.amps, weight: d.weight, customer, phone: d.phone, method, wallet: method === 'Wallet' ? d.walletName : '', payment: pid, note: d.note, funds });
            if (pid) B.set('CustPayments', pid, B.stamp({ ID: pid, Date: B.t, Customer: customer, Amount: value, Method: 'Scrap', Wallet_Name: '', Scrap_ID: id, Note: 'بطاريات قديمة × ' + qty }), false);
            else if (funds) payOut(B, method, d.walletName, value, 'شراء بطاريات قديمة × ' + qty, 'scrap');
            if (customer) B.customer(customer, d.phone);
            return { id };
        },

        // ---------------- earlier debts of customers (from the notebook)
        saveDebt(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.customer || '').trim(), amount = round2(d.amount);
            if (!name || name === 'عميل نقدي') return fail('اكتب اسم العميل');
            if (amount <= 0) return fail('أدخل مبلغ المديونية');
            const id = newId('DBT');
            B.set('CustDebts', id, B.stamp({ ID: id, Date: B.t, Customer: name, Amount: amount, Note: String(d.note || '').trim() }), false);
            B.customer(name, d.phone);
            return { id };
        },
        /** Undo an entry of the day book: the money goes back where it was and the entry leaves every report. */
        cancelEntry(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            if (!['Expenses', 'CustPayments', 'SupplierPayments', 'ScrapIn', 'CustDebts'].includes(d.table)) return fail('لا يمكن إلغاء هذا النوع من الحركات');
            const r = byKey(d.table, 'ID', d.id);
            if (!r) return fail('الحركة غير موجودة');
            if (r.Cancelled) return fail('الحركة ملغاة من قبل');
            const lk = lockedFail(r.Date); if (lk) return lk;
            const amount = num(r.Amount), store = r.Store || B.ctx.store, note = 'إلغاء ' + (r.Doc_No || r.ID), reason = String(d.reason || '').trim();
            const back = (method, wallet, sign) => { if (r.Funds_Updated === false) return; if (method === 'Wallet') B.wallet(wallet, sign > 0 ? IN : OUT, amount, note, 'cancel'); else B.cash(sign * amount, store); };
            if (d.table === 'Expenses') back(r.Payment_Method, r.Wallet_Name, 1);
            if (d.table === 'CustPayments') {
                if (r.Method === 'Scrap') return fail('هذا الخصم مقابل بطاريات قديمة: ألغِ شراء البطاريات نفسه');
                back(r.Method, r.Wallet_Name, -1);
            }
            if (d.table === 'SupplierPayments') { back(r.Method, r.Wallet_Name, 1); B.inc('Suppliers', r.Supplier_ID, 'Balance', amount); }
            if (d.table === 'ScrapIn') {
                if (r.Source === 'TradeIn') return fail('البطارية القديمة مستبدلة في فاتورة: ألغِ الفاتورة نفسها');
                const bad = dropScrap(B, r, reason); if (bad) return bad;
                if (r.Payment_ID) B.set('CustPayments', r.Payment_ID, { Cancelled: true, Cancelled_By: B.ctx.user, Cancelled_At: B.now, Cancel_Reason: note });
                else back(r.Method, r.Wallet_Name, 1);
                return {};
            }
            B.set(d.table, r._id, { Cancelled: true, Cancelled_By: B.ctx.user, Cancelled_At: B.now, Cancel_Reason: reason });
            return {};
        },
        /** Revenue & expense settlement of a period, compared with the cash in custody. */
        saveSettlement(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');
            if (!day(d.from) || !day(d.to) || d.from > d.to) return fail('حدد فترة التصفية');
            const revenue = round2(d.revenue), expenses = round2(d.expenses), net = round2(revenue - expenses), custody = round2(d.custody);
            // what should be there: the custody it started with, the net of the period, and money moved to or from other places
            const opening = round2(d.opening), moved = round2(d.moved), expected = round2(opening + net + moved), diff = round2(custody - expected);
            const id = newId('STL');
            B.set('Settlements', id, B.stamp({ ID: id, Date: B.t, From: d.from, To: d.to, Revenue: revenue, Expenses: expenses, Net: net, Opening: opening, Moved: moved, Expected: expected, Custody: custody, Holder: String(d.holder || '').trim(), Diff: diff, Note: String(d.note || '').trim() }), false);
            return { id, diff };
        },

        // ---------------- prices and opening stock in one screen, imported records
        savePrices(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const rows = list(d.rows).slice(0, 400), first = {};
            let count = 0;
            rows.forEach(r => {
                const p = byKey('Inventory', 'Code', r.Code);
                if (!p) return;
                const rec = {}, service = Act.noStock(p);
                ['Cost_Price', 'Selling_Price', 'Wholesale_Price', 'Min_Stock'].forEach(k => { if (r[k] !== undefined && r[k] !== '' && !(service && k !== 'Selling_Price' && k !== 'Wholesale_Price')) rec[k] = Math.max(0, num(r[k])); });
                if (!service && r.Stock !== undefined && r.Stock !== '') { const diff = round2(num(r.Stock) - num(r.Stock_Was === undefined ? p.Stock : r.Stock_Was)); if (diff) rec.Stock = FV.increment(diff); }
                if (rec.Cost_Price > 0 && !num(p.Cost_Price)) first[String(p.Code)] = rec.Cost_Price;
                if (Object.keys(rec).length) { B.set('Inventory', p.Code, rec); count++; }
            });
            if (!count) return fail('لا توجد تعديلات للحفظ');
            costBefore(B, first);
            B.noAudit = true;
            B.audit('savePrices', { count });
            return { count };
        },
        /** Adds records that are not there yet (never twice): products, customers, earlier debts, past sales. */
        importRows(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const rows = list(d.rows).slice(0, 200), res = { added: 0, skipped: 0 }, bad = [];
            const when = v => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || '')); return m ? new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T12:00:00').toISOString() : B.t; };
            if (d.kind === 'products') {
                const same = Act.sameKey;
                const known = new Set(cache.Inventory.filter(p => p.Brand || p.Size).map(same)), names = new Set(cache.Inventory.map(p => Act.norm(p.Product_Name)));
                const taken = cache.Inventory.map(p => ({ Code: p.Code }));
                rows.forEach(r => {
                    const kind = r.Kind && Act.kind(r.Kind).key === r.Kind ? r.Kind : Act.kindOf(r), o = { Kind: kind };
                    ['Brand', 'Type', 'Origin', 'Size', 'Volt', 'Barcode'].forEach(k => { if (r[k] !== undefined && r[k] !== '') o[k] = String(r[k]).trim(); });
                    if (kind === 'tire' && o.Size) o.Size = Act.shopSize(o.Size);
                    const name = String(r.Product_Name || '').trim() || Act.makeName(o);
                    if (!name) { bad.push(r); return; }
                    if (((o.Brand || o.Size) && known.has(same(o))) || names.has(Act.norm(name))) { res.skipped++; return; }
                    let code = String(r.Code || '').trim();
                    if (!code || /\//.test(code) || taken.some(p => String(p.Code) === code)) code = Act.nextCode(taken, kind);
                    taken.push({ Code: code }); names.add(Act.norm(name)); known.add(same(o));
                    const service = !!Act.kind(kind).noStock;
                    B.set('Inventory', code, Object.assign(productSeed({ Kind: kind }, B.now), o, {
                        Code: code, Product_Name: name, Category: String(r.Category || '').trim() || Act.kind(kind).cat, Cost_Price: service ? 0 : num(r.Cost_Price), Selling_Price: num(r.Selling_Price),
                        Stock: service ? 0 : num(r.Stock)
                    }, r.Wholesale_Price ? { Wholesale_Price: num(r.Wholesale_Price) } : {}, r.Min_Stock !== undefined && r.Min_Stock !== '' ? { Min_Stock: num(r.Min_Stock) } : {}), false);
                    res.added++;
                });
            } else if (d.kind === 'customers') {
                const seen = new Set();
                rows.forEach(r => {
                    const name = String(r.Name || '').trim().replace(/\s+/g, ' ');
                    if (!name || seen.has(name)) return;
                    seen.add(name);
                    const ex = byKey('Customers', 'Name', name), rec = {};
                    ['Phone', 'Address', 'Notes'].forEach(k => { const v = String(r[k] || '').trim(); if (v && !(ex && ex[k])) rec[k] = v; });
                    if (ex && !Object.keys(rec).length) { res.skipped++; return; }
                    B.set('Customers', name, Object.assign(ex ? {} : { Name: name, Phone: '', Created: B.now }, rec));
                    res.added++;
                });
            } else if (d.kind === 'debts') {
                rows.forEach(r => {
                    const name = String(r.Customer || '').trim().replace(/\s+/g, ' '), amount = round2(r.Amount), id = 'DBT-IMP-' + hashOf([name, amount, String(r.Date || '').slice(0, 10), r.Note || '', r.n || 0].join('|'));
                    if (!name || amount <= 0) { bad.push(r); return; }
                    if (byKey('CustDebts', 'ID', id)) { res.skipped++; return; }
                    B.set('CustDebts', id, B.stamp({ ID: id, Date: when(r.Date), Customer: name, Amount: amount, Note: String(r.Note || 'مديونية سابقة') }), false);
                    B.customer(name, r.Phone);
                    res.added++;
                });
            } else if (d.kind === 'sales') {
                // sales already made before the program: they enter the customer's account and the reports, not the drawer or the stock
                rows.forEach(r => {
                    const customer = String(r.Customer || '').trim().replace(/\s+/g, ' ') || 'عميل نقدي';
                    const lines = list(r.Items).filter(i => num(i.qty) > 0).map(i => {
                        const p = (i.code && byKey('Inventory', 'Code', i.code)) || find('Inventory', x => Act.norm(x.Product_Name) === Act.norm(i.name));
                        return { code: p ? String(p.Code) : String(i.code || ''), name: p ? p.Product_Name : String(i.name || ''), price: round2(i.price), qty: num(i.qty), cost: p ? round2(p.Cost_Price) : 0, kind: p ? Act.kindOf(p) : (i.kind || 'other') };
                    });
                    const total = round2(lines.reduce((t, i) => t + i.price * i.qty, 0)), paid = Math.min(total, round2(Math.max(0, num(r.Paid))));
                    if (!lines.length || !(total > 0)) { bad.push(r); return; }
                    const id = 'INV-IMP-' + hashOf([customer, String(r.Date || '').slice(0, 10), total, paid, lines.map(l => l.name + l.qty).join(), r.n || 0].join('|'));
                    if (byKey('Sales', 'Invoice_ID', id)) { res.skipped++; return; }
                    B.set('Sales', id, B.stamp({
                        Invoice_ID: id, Date: when(r.Date), Customer: customer, Payment_Type: paid + 0.001 < total ? 'Credit' : 'Cash', Total: total, Paid: paid, Wallet_Name: '', Contract_ID: '', Items_JSON: JSON.stringify(lines),
                        Funds_Updated: false, Gross: total, Discount: 0, Invoice_Discount: 0, Payments_JSON: '', Negative_Stock: '', VAT: 0, VAT_Rate: 0, Note: String(r.Note || 'فاتورة سابقة'), Imported: true
                    }), false);
                    B.customer(customer, r.Phone);
                    res.added++;
                });
            } else return fail('نوع بيانات غير معروف');
            B.noAudit = true;
            if (res.added) B.audit('importRows', { kind: d.kind, added: res.added });
            return Object.assign(res, { bad: bad.length });
        },

        // ---------------- cash, expenses, wallets
        async addExpense(d, B, c) {
            const amount = round2(d.amount);
            if (!d.description || amount <= 0) return fail('أدخل البيان والمبلغ');
            const expMax = approvalOn() ? num(fopt('approvals', 'expense_max', 0)) : 0;
            const reasons = expMax > 0 && amount > expMax ? ['مصروف ' + amount + ' أكبر من ' + expMax] : [];
            const gate = await approvalGate(c, d, reasons);
            if (gate) return gate;
            const method = d.paymentMethod === 'Wallet' ? 'Wallet' : 'Cash';
            if (method === 'Wallet' && !d.walletName) return fail('اختر المحفظة');
            const account = String(d.account || '5100');
            const acc = accountOf(account);
            if (!acc || acc.control || !/^5\d{3}$/.test(account)) return fail('حساب المصروف غير صالح');
            const id = newId('EXP');
            B.set('Expenses', id, B.stamp({ ID: id, Date: B.t, Description: d.description, Amount: amount, Payment_Method: method, Wallet_Name: method === 'Wallet' ? d.walletName : '', Account: account, Funds_Updated: d.funds !== false }), false);
            if (d.funds === false) return { id };
            if (method === 'Cash') B.cash(-amount); else B.wallet(d.walletName, OUT, amount, 'مصروف: ' + d.description, 'expense');
            return { id };
        },
        updateSettings(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            if (!d.key) return fail('المفتاح مطلوب');
            const key = d.key === 'Shop_Cash' ? cashKey(B.ctx.store) : d.key;
            if (/^Shop_Cash/.test(key)) {
                const old = num((byKey('Settings', 'Key', key) || {}).Value), val = round2(d.value);
                if (round2(val - old)) B.add('CashAdjustments', B.stamp({ ID: newId('CA'), Date: B.t, Old: old, New: val, Diff: round2(val - old), Source: 'manual', Note: d.note || 'تسوية رصيد الدرج' }));
            }
            B.set('Settings', key, { Key: key, Value: /^Shop_Cash/.test(key) ? num(d.value) : d.value });
            return {};
        },
        // ---------------- wallets
        saveWalletAccount(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.name || '').trim();
            if (!name) return fail('اسم المحفظة مطلوب');
            const exists = byKey('WalletAccounts', 'Name', name);
            if (d.isNew && exists) return fail('توجد محفظة بنفس الاسم');
            const rec = {
                Name: name, Provider: d.provider || 'other', Phone: d.phone || '', Store: d.store || MAIN_STORE, Active: d.active !== false, Notes: d.notes || '',
                Daily_In: num(d.daily_in), Daily_Out: num(d.daily_out), Monthly_In: num(d.monthly_in), Monthly_Out: num(d.monthly_out), Max_Balance: num(d.max_balance),
                Fee_CashOut_Per1000: num(d.fee_cashout_per1000), Fee_CashOut_Min: num(d.fee_cashout_min), Fee_CashIn_Per1000: num(d.fee_cashin_per1000), Fee_CashIn_Min: num(d.fee_cashin_min),
                Fee_Service_Fixed: num(d.fee_service_fixed), Cost_Out_Per1000: num(d.cost_out_per1000), Cost_Out_Max: num(d.cost_out_max), Cost_In_Per1000: num(d.cost_in_per1000)
            };
            if (!exists) rec.Created = B.t;
            B.set('WalletAccounts', name, rec);
            const hasTx = cache.Wallets.some(t => WalletCalc.walletOf(t) === name);
            if (!exists && !hasTx && round2(d.opening)) {
                const o = round2(d.opening);
                B.add('Wallets', B.stamp({ ID: newId('W'), Date: B.t, Wallet_Name: name, Type: o > 0 ? 'رصيد افتتاحي' : 'تسوية عجز', Service: 'opening', Amount: Math.abs(o), Profit_Margin: 0, Notes: 'رصيد افتتاحي' }));
            }
            return {};
        },
        async walletTransaction(d, B, c) {
            const name = String(d.wallet || '').trim();
            const amount = round2(d.amount);
            if (!name || amount <= 0) return fail('اختر المحفظة وأدخل المبلغ');
            const acct = byKey('WalletAccounts', 'Name', name);
            // services (new) or a plain manual movement (type: وارد / سحب)
            let svcKey = d.service;
            if (!svcKey || !WalletCalc.SERVICES[svcKey]) svcKey = (d.type === OUT || d.type === 'صادر') ? 'manual_out' : 'manual_in';
            const svc = WalletCalc.SERVICES[svcKey];
            const calc = WalletCalc.fee(acct, svcKey, amount);
            const fee = d.fee !== undefined && d.fee !== '' ? round2(d.fee) : (d.profit !== undefined && d.profit !== '' ? round2(d.profit) : calc.fee);
            const cost = d.cost !== undefined && d.cost !== '' ? round2(d.cost) : calc.cost;
            const ref = String(d.ref || '').trim();
            if (!walletAllowed(c, name)) return fail('غير مسموح لك بالعمل على المحفظة ' + name);
            let override = !!d.override && c.isAdmin;
            if (d.override && !c.isAdmin && approvalOn() && truthy(fopt('approvals', 'wallet_override', true))) {
                const gate = await approvalGate(c, d, ['تجاوز حدود المحفظة أو رقم عملية مكرر']);
                if (gate) return gate;
                override = true;
            }
            if (ref && !override) {
                const dup = find('Wallets', t => !t.Reversed && String(t.Ref_No || '') === ref);
                if (dup) return Object.assign(fail('رقم العملية ' + ref + ' مسجل من قبل (' + (dup.Wallet_Name || '') + ')'), { duplicate: true });
            }
            const u = WalletCalc.usage(cache.Wallets, name);
            const issues = WalletCalc.check(acct, u, svc.dir, amount);
            if (issues.length && !override) return Object.assign(fail(issues.map(i => i.msg).join(' • ')), { limit: true, issues });
            // drawer: the amount per the service, the fee is collected in cash
            let cashEffect = 0;
            const useCash = svc.cash !== 0 ? d.cashEffect !== false : !!d.fromCash;
            if (useCash) cashEffect = svc.cash !== 0 ? svc.cash * amount + fee : (svc.dir > 0 ? amount : -amount);
            const id = newId('W');
            B.set('Wallets', id, B.stamp({
                ID: id, Date: B.t, Wallet_Name: name, Type: svc.dir > 0 ? IN : OUT, Service: svcKey, Amount: amount,
                Fee: fee, Cost: cost, Profit_Margin: round2(fee - cost), Customer_Phone: String(d.phone || '').trim(), Ref_No: ref,
                Notes: d.notes || '', Cash_Effect: round2(cashEffect), Over_Limit: issues.length ? issues.map(i => i.key).join(',') : ''
            }), false);
            if (cashEffect) B.cash(cashEffect);
            return { id, fee, cost, cashEffect: round2(cashEffect), balance: round2(u.balance + svc.dir * amount) };
        },
        walletTransfer(d, B, c) {
            const from = String(d.from || '').trim(), to = String(d.to || '').trim();
            const amount = round2(d.amount), cost = round2(d.cost);
            if (!from || !to || from === to) return fail('اختر محفظتين مختلفتين');
            if (amount <= 0) return fail('أدخل المبلغ');
            const override = !!d.override && c.isAdmin;
            const issues = WalletCalc.check(byKey('WalletAccounts', 'Name', from), WalletCalc.usage(cache.Wallets, from), -1, amount + cost)
                .concat(WalletCalc.check(byKey('WalletAccounts', 'Name', to), WalletCalc.usage(cache.Wallets, to), 1, amount));
            if (issues.length && !override) return Object.assign(fail(issues.map(i => i.msg).join(' • ')), { limit: true, issues });
            const tid = newId('WT');
            const base = { Service: 'transfer', Transfer_ID: tid, Notes: d.notes || '', Cash_Effect: 0, Fee: 0 };
            B.set('Wallets', tid + '-O', B.stamp(Object.assign({ ID: tid + '-O', Date: B.t, Wallet_Name: from, Type: 'تحويل صادر', Amount: round2(amount + cost), Cost: cost, Profit_Margin: -cost, Counterpart: to }, base)), false);
            B.set('Wallets', tid + '-I', B.stamp(Object.assign({ ID: tid + '-I', Date: B.t, Wallet_Name: to, Type: 'تحويل وارد', Amount: amount, Cost: 0, Profit_Margin: 0, Counterpart: from }, base)), false);
            return { id: tid };
        },
        reconcileWallet(d, B) {
            const name = String(d.wallet || '').trim();
            if (!name || d.actual === '' || d.actual === undefined) return fail('أدخل الرصيد الفعلي');
            const actual = round2(d.actual);
            const system = WalletCalc.usage(cache.Wallets, name).balance;
            const diff = round2(actual - system);
            if (diff) {
                B.add('Wallets', B.stamp({ ID: newId('W'), Date: B.t, Wallet_Name: name, Type: diff > 0 ? 'تسوية زيادة' : 'تسوية عجز', Service: 'adjust', Amount: Math.abs(diff), Profit_Margin: 0, Fee: 0, Cost: 0, Cash_Effect: 0, Notes: 'مطابقة رصيد' + (d.note ? ' - ' + d.note : '') }));
            }
            B.add('WalletChecks', B.stamp({ ID: newId('WC'), Date: B.t, Wallet_Name: name, System: system, Actual: actual, Diff: diff, Note: d.note || '' }));
            B.set('WalletAccounts', name, { Name: name, Last_Check: B.t, Last_Actual: actual });
            return { diff, system };
        },
        reverseWalletTx(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const tx = byKey('Wallets', 'ID', d.id);
            if (!tx) return fail('الحركة غير موجودة');
            if (tx.Reversed) return fail('تم إلغاء هذه الحركة من قبل');
            if (tx.Service === 'reversal') return fail('لا يمكن إلغاء حركة إلغاء');
            if (tx.Source) return fail('هذه الحركة ناتجة عن عملية أخرى (بيع / مصروف / مرتجع): ألغِ العملية الأصلية');
            const legs = tx.Transfer_ID ? cache.Wallets.filter(t => t.Transfer_ID === tx.Transfer_ID) : [tx];
            const opposite = { 'وارد': OUT, 'إيداع': OUT, 'تحويل وارد': 'تحويل صادر', 'تسوية زيادة': 'تسوية عجز', 'رصيد افتتاحي': 'تسوية عجز', 'سحب': IN, 'صادر': IN, 'تحويل صادر': 'تحويل وارد', 'تسوية عجز': 'تسوية زيادة' };
            legs.forEach(t => {
                const id = newId('WR');
                B.set('Wallets', id, B.stamp({
                    ID: id, Date: B.t, Wallet_Name: t.Wallet_Name, Type: opposite[t.Type] || (WalletCalc.sign(t) > 0 ? OUT : IN), Service: 'reversal', Amount: num(t.Amount),
                    Fee: -num(t.Fee), Cost: -num(t.Cost), Profit_Margin: -num(t.Profit_Margin), Cash_Effect: -num(t.Cash_Effect), Reversal_Of: t.ID,
                    Notes: 'إلغاء حركة ' + t.ID + (d.reason ? ' - ' + d.reason : '')
                }), false);
                B.set('Wallets', t._id, { Reversed: true, Reversed_By: B.ctx.user, Reversed_At: B.t, Reverse_Reason: d.reason || '' });
                if (num(t.Cash_Effect)) B.cash(-num(t.Cash_Effect), t.Store);
            });
            return {};
        },
        setConfig(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            if (!d.key) return fail('المفتاح مطلوب');
            B.set('Config', d.key, { Key: d.key, Value: d.value !== null && typeof d.value === 'object' ? JSON.stringify(d.value) : (d.value === undefined ? '' : d.value) }, false);
            return {};
        },
        openShift(d, B) {
            const store = B.ctx.store;
            if (find('Shifts', s => s.Status === 'Open' && (s.Store || MAIN_STORE) === store)) return fail('توجد وردية مفتوحة بالفعل لهذا الفرع');
            const id = newId('SH');
            B.set('Shifts', id, B.stamp({ ID: id, Open_Time: B.t, Opening_Cash: num(d.openingCash), Status: 'Open', Notes: d.note || '' }), false);
            return { id };
        },
        closeShift(d, B) {
            const s = byKey('Shifts', 'ID', d.id);
            if (!s || s.Status !== 'Open') return fail('الوردية غير موجودة أو مغلقة');
            const expected = num(d.expected), counted = num(d.counted);
            B.set('Shifts', d.id, { Close_Time: B.t, Expected_Cash: expected, Counted_Cash: counted, Difference: round2(counted - expected), Notes: [s.Notes, d.note].filter(Boolean).join(' | '), Status: 'Closed', Closed_By: B.ctx.user });
            if (d.adjustCash) {
                const k = cashKey(s.Store || B.ctx.store);
                const old = num((byKey('Settings', 'Key', k) || {}).Value);
                if (round2(counted - old)) B.add('CashAdjustments', Object.assign(B.stamp({ ID: newId('CA'), Date: B.t, Old: old, New: counted, Diff: round2(counted - old), Source: 'shift', Shift_ID: s.ID, Note: 'جرد نقدية عند إغلاق الوردية' }), { Store: s.Store || B.ctx.store }));
                B.set('Settings', k, { Key: k, Value: counted });
            }
            return { difference: counted - expected };
        },

        // ---------------- installments
        payInstallment(d, B) {
            const c = byKey('Installments', 'ID', d.id);
            if (!c || c.Voided) return fail(c ? 'العقد ملغي' : 'العقد غير موجود');
            const amount = round2(d.amount), rest = round2(num(c.Total) - num(c.Paid));
            if (amount <= 0) return fail('أدخل مبلغ الدفعة');
            if (amount > rest + 0.009) return fail('المبلغ أكبر من المتبقي على العقد (' + rest + ')');
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (method === 'Wallet' && !d.walletName) return fail('اختر المحفظة');
            const sched = list(c.Schedule);
            let left = amount; const today = todayKey();
            sched.forEach(s => {
                if (left <= 0 || s.status === 'Paid') return;
                const due = round2(num(s.amount) - num(s.paidAmount));
                if (left + 0.009 >= due) { s.paidAmount = num(s.amount); s.status = 'Paid'; s.paidDate = today; left = round2(left - due); }
                else { s.paidAmount = round2(num(s.paidAmount) + left); s.lastPaidDate = today; left = 0; }
            });
            B.set('Installments', d.id, { Schedule: JSON.stringify(sched), Paid: FV.increment(amount) });
            B.add('InstPayments', B.stamp({ ID: newId('IP'), Date: B.t, Contract_ID: d.id, Customer: c.Customer || '', Amount: amount, Method: method, Wallet_Name: method === 'Wallet' ? d.walletName : '' }));
            if (method === 'Cash') B.cash(amount); else B.wallet(d.walletName, IN, amount, 'قسط عقد ' + (c.Doc_No || d.id), 'installment');
            return {};
        },
        addInstallmentPenalty(d, B) {
            const c = byKey('Installments', 'ID', d.id);
            if (!c) return fail('العقد غير موجود');
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل مبلغ الغرامة');
            const sched = list(c.Schedule);
            sched.push({ dueDate: todayKey(), amount, status: 'Pending', penalty: true });
            B.set('Installments', d.id, { Schedule: JSON.stringify(sched), Total: FV.increment(amount) });
            return {};
        },
        saveNewInstallmentContract(d, B) {
            const customer = String(d.customer || '').trim();
            const financed = round2(num(d.total) - num(d.deposit));
            if (!customer || financed <= 0) return fail('أكمل بيانات العقد');
            const sched = list(d.schedule);
            if (!sched.length) return fail('حدد عدد الأقساط وتاريخ أول قسط');
            const id = newId('C');
            B.set('Installments', id, B.stamp({
                ID: id, Date: B.t, Customer: customer, Invoice_ID: d.invoiceId || '', Total: financed, Paid: 0, Deposit: num(d.deposit),
                Months: sched.length, Period: 'Monthly', Schedule: JSON.stringify(sched)
            }), false);
            B.customer(customer);
            return { id };
        },

        // ---------------- customers & suppliers
        saveCustomer(d, B) {
            const name = String(d.name || '').trim();
            if (!name) return fail('اسم العميل مطلوب');
            if (!d.editing && byKey('Customers', 'Name', name)) return fail('العميل مسجل بالفعل');
            const rec = { Name: name, Phone: d.phone || '', Address: String(d.address || '').trim(), Notes: d.notes || '' };
            if (!byKey('Customers', 'Name', name)) rec.Created = B.t;
            if (d.priceList !== undefined) rec.Price_List = String(d.priceList || '');
            B.set('Customers', name, rec);
            return {};
        },
        saveSupplier(d, B) {
            const name = String(d.name || '').trim();
            if (!name) return fail('اسم المورد مطلوب');
            if (!d.id && find('Suppliers', s => String(s.Name).trim() === name)) return fail('المورد مسجل بالفعل');
            const id = d.id || newId('S');
            const rec = { ID: id, Name: name, Phone: d.phone || '' };
            if (!d.id) { rec.Balance = 0; rec.Created = B.t; }
            B.set('Suppliers', id, rec);
            return { id };
        },
        paySupplier(d, B) {
            const s = byKey('Suppliers', 'ID', d.supplierId);
            if (!s) return fail('المورد غير موجود');
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل المبلغ');
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (method === 'Wallet' && !d.walletName) return fail('اختر المحفظة');
            const id = newId('SP');
            B.set('SupplierPayments', id, B.stamp({ ID: id, Date: B.t, Supplier_ID: s.ID, Supplier_Name: s.Name, Amount: amount, Method: method, Wallet_Name: method === 'Wallet' ? d.walletName : '', Note: d.note || '', Funds_Updated: d.funds !== false }), false);
            B.inc('Suppliers', s.ID, 'Balance', -amount);
            if (d.funds === false) return { id };
            if (method === 'Cash') B.cash(-amount); else B.wallet(d.walletName, OUT, amount, 'سداد مورد ' + s.Name, 'supplier');
            return { id };
        },
        // ---------------- shortages (customer requests for items we don't have)
        saveShortage(d, B, c) {
            const item = String(d.item || '').trim();
            if (!item) return fail('اكتب اسم الصنف المطلوب');
            const qty = Math.max(1, num(d.qty) || 1);
            const id = d.id || newId('N');
            const rec = { Item: item, Code: String(d.code || ''), Qty: qty, Customer: String(d.customer || '').trim(), Phone: String(d.phone || '').trim(), Note: String(d.note || '') };
            if (d.id) {
                if (!byKey('Shortages', 'ID', d.id)) return fail('الطلب غير موجود');
            } else Object.assign(rec, B.stamp({ ID: id, Date: B.t, Status: SHORT_OPEN }));
            B.set('Shortages', id, rec);
            return { id };
        },
        setShortageStatus(d, B, c) {
            const r = byKey('Shortages', 'ID', d.id);
            if (!r) return fail('الطلب غير موجود');
            if (!SHORT_STATUSES.includes(d.status)) return fail('حالة غير معروفة');
            B.set('Shortages', r.ID, { Status: d.status, Status_Date: B.t, Status_By: (c && c.user) || '' });
            return {};
        },
        // ---------------- customer payments (credit sales)
        receiveCustomerPayment(d, B) {
            const name = String(d.customer || '').trim();
            const amount = round2(d.amount);
            if (!name || name === 'عميل نقدي') return fail('حدد العميل');
            if (amount <= 0) return fail('أدخل المبلغ');
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (method === 'Wallet' && !d.walletName) return fail('اختر المحفظة');
            const id = newId('CP');
            B.set('CustPayments', id, B.stamp({ ID: id, Date: B.t, Customer: name, Amount: amount, Method: method, Wallet_Name: method === 'Wallet' ? d.walletName : '', Note: d.note || '', Funds_Updated: d.funds !== false }), false);
            if (d.funds === false) return { id };
            if (method === 'Cash') B.cash(amount); else B.wallet(d.walletName, IN, amount, 'تحصيل من ' + name, 'customer');
            return { id };
        },

        // ---------------- accounting (manual entries, extra accounts)
        saveJournalEntry(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const date = String(d.date || todayKey()).slice(0, 10);
            const lk = lockedFail(date); if (lk) return lk;
            const lines = list(d.lines).map(l => ({ account: String(l.account || ''), debit: round2(l.debit), credit: round2(l.credit), note: String(l.note || '') }))
                .filter(l => l.account && (l.debit || l.credit));
            if (lines.length < 2) return fail('القيد يحتاج سطرين على الأقل');
            for (const l of lines) {
                const a = accountOf(l.account);
                if (!a) return fail('حساب غير معروف: ' + l.account);
                if (a.control) return fail('الحساب «' + a.name + '» يُحرَّك من عملياته فقط (بيع، شراء، محفظة...) وليس بقيد يدوي');
                if (l.debit < 0 || l.credit < 0 || (l.debit && l.credit)) return fail('كل سطر مدين أو دائن فقط بمبلغ موجب');
            }
            const dr = round2(lines.reduce((t, l) => t + l.debit, 0)), cr = round2(lines.reduce((t, l) => t + l.credit, 0));
            if (Math.abs(dr - cr) > 0.009) return fail('القيد غير متوازن: المدين ' + dr + ' والدائن ' + cr);
            const label = String(d.label || '').trim();
            if (!label) return fail('اكتب بيان القيد');
            const cashNet = round2(lines.filter(l => l.account === '1010').reduce((t, l) => t + l.debit - l.credit, 0));
            if (cashNet) B.cash(cashNet);
            const id = newId('JE');
            const t = new Date();
            B.set('JournalEntries', id, B.stamp({
                ID: id, Date: date === todayKey() ? B.t : date + 'T' + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':00', Label: label, Ref: String(d.ref || ''),
                Lines_JSON: JSON.stringify(lines), Total: dr, Reversal_Of: d.reversal || ''
            }), false);
            return { id };
        },
        reverseJournalEntry(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const je = byKey('JournalEntries', 'ID', d.id);
            if (!je) return fail('القيد غير موجود');
            if (je.Reversed) return fail('تم عكس هذا القيد من قبل');
            if (je.Reversal_Of) return fail('لا يمكن عكس قيد عكسي');
            const lines = list(je.Lines_JSON).map(l => ({ account: l.account, debit: num(l.credit), credit: num(l.debit), note: l.note }));
            const res = ACTIONS.saveJournalEntry({ date: todayKey(), label: 'عكس قيد ' + (je.Doc_No || je.ID) + (d.reason ? ' - ' + d.reason : ''), lines, reversal: je.ID }, B, c);
            if (res.success === false) return res;
            B.set('JournalEntries', je._id, { Reversed: true, Reversed_By: B.ctx.user, Reversed_At: B.t });
            return res;
        },
        saveAccount(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const code = String(d.code || '').trim(), name = String(d.name || '').trim();
            if (!/^[1-5]\d{3}$/.test(code)) return fail('رقم الحساب 4 أرقام يبدأ برقم نوعه (1 أصول … 5 مصروفات)');
            if (!name) return fail('اسم الحساب مطلوب');
            const type = ACCOUNT_TYPES[Number(code[0]) - 1];
            const sys = window.COA && COA.ACCOUNTS.find(a => a.code === code);
            if (sys) return fail('رقم الحساب محجوز لحساب النظام «' + sys.name + '»');
            const exists = byKey('Accounts', 'Code', code);
            if (exists && !d.editing) return fail('رقم الحساب مستخدم');
            B.set('Accounts', code, { Code: code, Name: name, Type: type, Active: d.active !== false });
            return { code };
        },

        savePurchaseInvoice(d, B) {
            const s = d.supplierId ? byKey('Suppliers', 'ID', d.supplierId) : { ID: '', Name: 'شراء نقدي' };
            if (!s) return fail('المورد غير موجود');
            if (!s.ID && d.paymentType === 'Credit') return fail('حدد المورد لتسجيل الباقي على حسابه');
            const items = list(d.items).filter(i => num(i.qty) > 0), fresh = {};
            if (!items.length) return fail('أضف صنفاً واحداً على الأقل');
            // a product bought for the first time is created with this invoice (it.make: its brand, size, sale price...)
            for (const it of items) {
                if (it.code || !it.make) continue;
                const goods = ['battery', 'tire'].includes(it.make.Kind), key = goods ? Act.sameKey(it.make) : Act.norm(it.make.Product_Name);
                const all = cache.Inventory.concat(Object.values(fresh));
                const same = all.find(p => (goods ? Act.sameKey(p) === key : Act.norm(p.Product_Name) === key && !Act.noStock(p)));
                if (same) { it.code = String(same.Code); it.name = same.Product_Name; }
                else {
                    const x = productRec(Object.assign({ Min_Stock: 1 }, it.make, { Code: '', Stock: 0, Cost_Price: 0 }), B.t, all);
                    if (x.success === false) return x;
                    if (Act.noStock(x.rec) || x.rec.Kind === 'scrap') return fail('هذا الصنف لا يُشترى كبضاعة');
                    fresh[x.code] = x.rec; it.code = x.code; it.name = x.rec.Product_Name;
                }
                delete it.make;
            }
            const rate = d.vat === false || d.vat === 'false' ? 0 : vatRate();
            const subtotal = round2(items.reduce((t, i) => t + num(i.cost) * num(i.qty), 0));
            const vat = round2(subtotal * rate / 100);
            const total = rate ? round2(subtotal + vat) : round2(d.total !== undefined ? d.total : subtotal);
            if (d.date) { const lk = lockedFail(d.date); if (lk) return lk; }
            const paid = d.paymentType === 'Credit' ? Math.min(total, round2(d.paid)) : total;
            const debt = round2(total - paid);
            const id = newId('P');
            const t = new Date();
            const date = d.date && d.date !== todayKey() ? d.date + 'T' + pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':00' : B.t;
            B.set('Purchases', id, B.stamp({
                ID: id, Date: date, Supplier_ID: s.ID, Supplier_Name: s.Name, Total: total, Paid: paid,
                Payment_Type: d.paymentType === 'Credit' ? 'Credit' : 'Cash', Items: JSON.stringify(items), Note: d.note || '',
                Subtotal: rate ? subtotal : total, VAT: vat, VAT_Rate: rate, Funds_Updated: d.funds !== false
            }), false);
            const qtyIn = {}, first = {};
            items.forEach(it => {
                const n = fresh[it.code];
                if (n) {                                                        // nothing in stock before it: its cost is what was paid
                    n.Cost_Price = avgCost(n, num(it.qty), num(it.cost)); n.Last_Cost = round2(it.cost); n.Stock = round2(num(n.Stock) + num(it.qty));
                    B.branch(it.code, B.ctx.store, num(it.qty));
                    if (it.serials && it.serials.length) addSerialRows(B, it.code, it.serials);
                    return;
                }
                const p = byKey('Inventory', 'Code', it.code);
                if (p && num(it.cost) > 0 && !Act.noStock(p)) {
                    const k = String(it.code), prevQty = num(p.Stock) + (qtyIn[k] || 0);
                    const newCost = avgCost(Object.assign({}, p, { Stock: prevQty, Cost_Price: qtyIn[k] ? p.__avg : p.Cost_Price }), num(it.qty), num(it.cost));
                    if (!num(p.Cost_Price)) first[k] = newCost;
                    Object.defineProperty(p, '__avg', { value: newCost, writable: true, configurable: true });
                    qtyIn[k] = (qtyIn[k] || 0) + num(it.qty);
                    B.set('Inventory', it.code, { Cost_Price: newCost, Last_Cost: round2(it.cost) });
                }
                B.stock(it.code, num(it.qty));
                if (it.serials && it.serials.length) addSerialRows(B, it.code, it.serials);
            });
            Object.values(fresh).forEach(n => B.set('Inventory', n.Code, n, false));
            costBefore(B, first);
            if (d.funds !== false) B.cash(-paid);
            if (debt) B.inc('Suppliers', s.ID, 'Balance', debt);
            const codes = items.map(i => String(i.code));
            cache.Shortages.filter(r => r.Code && codes.includes(String(r.Code)) && [SHORT_OPEN, 'تم الطلب'].includes(r.Status))
                .forEach(r => B.set('Shortages', r.ID, { Status: 'وصل', Status_Date: B.t, Purchase_ID: id }));
            return { id };
        },

        returnPurchase(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const pur = byKey('Purchases', 'ID', d.purchaseId);
            if (!pur) return fail('فاتورة الشراء غير موجودة');
            const items = list(d.items).filter(i => num(i.qty) > 0);
            if (!items.length) return fail('حدد كمية مرتجعة لصنف واحد على الأقل');
            const lines = list(pur.Items || pur.Items_JSON);
            const prev = cache.PurchaseReturns.filter(r => String(r.Purchase_ID) === String(pur.ID));
            let total = 0;
            for (const it of items) {
                const bought = lines.filter(l => String(l.code) === String(it.code)).reduce((t, l) => t + num(l.qty), 0);
                const back = prev.reduce((t, r) => t + list(r.Items_JSON).reduce((x, l) => x + (String(l.code) === String(it.code) ? num(l.qty) : 0), 0), 0);
                if (num(it.qty) > bought - back) return fail('الكمية المرتجعة من ' + (it.name || it.code) + ' أكبر من المتاح (' + Math.max(0, bought - back) + ')');
                const line = lines.find(l => String(l.code) === String(it.code)) || {};
                it.cost = round2(line.cost !== undefined ? line.cost : it.cost);
                total += it.cost * num(it.qty);
                if (storeQty(it.code, pur.Store || B.ctx.store) < num(it.qty) && !allowNegative()) return fail('رصيد ' + (it.name || it.code) + ' في المخزون أقل من الكمية المرتجعة');
            }
            const pRate = num(pur.VAT_Rate);
            const pVat = round2(total * pRate / 100);
            total = round2(total + pVat);
            const method = d.refundMethod === 'Cash' ? 'Cash' : 'Debt';
            if (method === 'Debt' && !pur.Supplier_ID) return fail('الفاتورة دي شراء نقدي بدون مورد: المبلغ يُسترد نقدي');
            const id = newId('PR');
            const store = pur.Store || B.ctx.store, out = {};
            items.forEach(i => { const x = out[String(i.code)] = out[String(i.code)] || { qty: 0, value: 0 }; x.qty += num(i.qty); x.value += num(i.qty) * i.cost; });
            const diff = round2(Object.keys(out).reduce((t, k) => { const p = byKey('Inventory', 'Code', k); return t + (p && !Act.noStock(p) ? B.sendBack(p, out[k].qty, out[k].value, store) : 0); }, 0));
            B.set('PurchaseReturns', id, B.stamp({
                ID: id, Date: B.t, Purchase_ID: pur.ID, Supplier_ID: pur.Supplier_ID, Supplier_Name: pur.Supplier_Name || '',
                Items_JSON: JSON.stringify(items.map(i => ({ code: String(i.code), name: i.name || '', qty: num(i.qty), cost: i.cost }))), Total: total, Refund_Method: method, Reason: d.reason || '', VAT: pVat, VAT_Rate: pRate, Cost_Diff: diff
            }), false);
            if (method === 'Cash') B.cash(total, store);
            else B.inc('Suppliers', pur.Supplier_ID, 'Balance', -total);
            return { id, total };
        },
        /** Something sold or used on an order: from stock (its price joins the bill), bought outside, or a ready-made service. */
        addMaintPart(d, B, c) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (m.Collected || /ملغي/.test(m.Status || '')) return fail('الطلب مُسلَّم أو ملغي ولا يمكن الإضافة عليه');
            const parts = jobParts(m), services = jobServices(m), qty = num(d.qty) || 1;
            const price = def => (d.price !== undefined && d.price !== '' ? round2(Math.max(0, num(d.price))) : m.Warranty_Of ? 0 : round2(def));
            const save = note => {
                B.set('Maintenance', m.ID, { Parts_JSON: JSON.stringify(parts), Services_JSON: JSON.stringify(services), Parts_Cost: round2(parts.reduce((t, x) => t + num(x.cost) * num(x.qty), 0)), Final_Cost: repriced(m, services, parts) });
                B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: note, User: B.ctx.user });
                return {};
            };
            if (qty <= 0) return fail('أدخل الكمية');
            if (d.external) {
                const name = String(d.name || '').trim(), cost = round2(d.cost);
                if (!name || cost < 0) return fail('اكتب اسم القطعة وتكلفتها');
                const method = ['Cash', 'Wallet'].includes(d.method) ? d.method : 'None', total = round2(cost * qty);
                if (method !== 'None' && total > 0) {
                    const lk = lockedFail(); if (lk) return lk;
                    if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); if (!walletAllowed(c, d.walletName)) return fail('غير مسموح لك بالعمل على المحفظة ' + d.walletName); B.wallet(d.walletName, OUT, total, 'قطعة خارجية: ' + name, 'maintenance'); }
                    else B.cash(-total);
                }
                parts.push({ key: newId('MP'), code: '', name, qty, cost, price: price(0), external: true, paid: method, wallet: method === 'Wallet' ? d.walletName : '', supplier: String(d.supplier || '').trim(), date: B.t, user: B.ctx.user, store: B.ctx.store });
                return save('قطعة خارجية: ' + name + ' × ' + qty + ' بتكلفة ' + total + (method === 'Cash' ? ' (من الدرج)' : method === 'Wallet' ? ' (من ' + d.walletName + ')' : ' (لم تُدفع من المحل)'));
            }
            const p = byKey('Inventory', 'Code', d.code);
            if (!p) return fail('الصنف غير موجود بالمخزون');
            if (Act.noStock(p)) {
                services.push({ code: String(p.Code), name: p.Product_Name, qty, price: price(p.Selling_Price) });
                return save('خدمة: ' + p.Product_Name + (qty !== 1 ? ' × ' + qty : ''));
            }
            if (storeQty(p.Code, B.ctx.store) < qty && !allowNegative()) return fail('رصيد ' + p.Product_Name + ' غير كافٍ');
            parts.push({ key: newId('MP'), code: String(p.Code), name: p.Product_Name, kind: Act.kindOf(p), qty, cost: round2(p.Cost_Price), price: price(p.Selling_Price), date: B.t, user: B.ctx.user, store: B.ctx.store });
            B.stock(p.Code, -qty);
            return save('صرف من المخزون: ' + p.Product_Name + ' × ' + qty);
        },
        removeMaintPart(d, B, c) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (m.Collected) { const deny = isAdminOnly(c); if (deny) return deny; }
            const parts = jobParts(m), part = parts.find(x => x.key === d.key);
            if (!part) return fail('القطعة غير موجودة');
            // money already paid for an outside part goes back to the drawer: the manager decides
            if (part.external && ['Cash', 'Wallet'].includes(part.paid) && num(part.cost) > 0) { const deny = isAdminOnly(c); if (deny) return deny; }
            const rest = parts.filter(x => x.key !== d.key), rec = { Parts_JSON: JSON.stringify(rest), Parts_Cost: round2(rest.reduce((t, x) => t + num(x.cost) * num(x.qty), 0)) };
            if (!m.Collected) rec.Final_Cost = repriced(m, jobServices(m), rest);
            B.set('Maintenance', m.ID, rec);
            if (part.external) {
                const total = round2(num(part.cost) * num(part.qty));
                if (part.paid === 'Cash' && total > 0) B.cash(total, part.store);
                if (part.paid === 'Wallet' && total > 0) B.wallet(part.wallet, IN, total, 'إلغاء قطعة خارجية: ' + part.name, 'maintenance');
            } else B.stock(part.code, num(part.qty), part.store);
            B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: (part.external ? 'حذف قطعة خارجية: ' : 'إرجاع للمخزون: ') + part.name + ' × ' + part.qty, User: B.ctx.user });
            return {};
        },

        /** A payment from the repair customer: a deposit before delivery, or settling what was left on account after it. */
        maintPayment(d, B, c) {
            const m = byKey('Maintenance', 'ID', d.id);
            if (!m) return fail('الطلب غير موجود');
            if (/ملغي/.test(m.Status || '')) return fail('الطلب ملغي');
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل المبلغ');
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (method === 'Wallet') { if (!d.walletName) return fail('حدد المحفظة'); if (!walletAllowed(c, d.walletName)) return fail('غير مسموح لك بالعمل على المحفظة ' + d.walletName); }
            const pays = list(m.Payments_JSON), rec = {};
            let kind = 'deposit';
            if (m.Collected) {
                const due = num(m.Due);
                if (due <= 0) return fail('لا يوجد مبلغ متبقٍ على هذا الطلب');
                if (amount > due + 0.005) return fail('المبلغ أكبر من المتبقي (' + due + ')');
                const owes = custDue(m.Client_Name);                                          // part of it may have been paid on his account
                if (amount > owes + 0.005) return fail('المتبقي على العميل ' + Math.max(0, owes) + ' فقط بعد ما سدده على حسابه');
                kind = 'later'; rec.Due = round2(due - amount);
            } else {
                const price = jobPrice(m), paid = pays.reduce((t, p) => t + num(p.amount), 0);
                if (price > 0 && paid + amount > price + 0.005) return fail('العربون أكبر من سعر الطلب (' + price + ')');
            }
            if (method === 'Wallet') B.wallet(d.walletName, IN, amount, (kind === 'deposit' ? 'عربون ' : 'تحصيل ') + (Act.jobKind(m) === 'charge' ? 'شحن ' : 'صيانة ') + (m.Doc_No || m.ID), 'maintenance'); else B.cash(amount);
            pays.push({ key: newId('MPay'), date: B.t, amount, method, wallet: method === 'Wallet' ? d.walletName : '', kind, user: B.ctx.user, store: B.ctx.store, note: String(d.note || '') });
            rec.Payments_JSON = JSON.stringify(pays);
            if (kind === 'deposit') rec.Deposit = round2(pays.filter(p => p.kind === 'deposit' || p.kind === 'refund').reduce((t, p) => t + num(p.amount), 0));
            B.set('Maintenance', m.ID, rec);
            B.add('MaintLog', { Time: B.t, Maint_Key: m.ID, Status: '', Note: (kind === 'deposit' ? 'عربون ' : 'تحصيل المتبقي ') + amount + (method === 'Wallet' ? ' (محفظة ' + d.walletName + ')' : ' (نقدي)'), User: B.ctx.user });
            return {};
        },

        // ================================================================ optional features (Settings › Features)
        // ---------------- manager approval PIN
        async setApprovalPin(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const pin = String(d.pin || '');
            if (!/^\d{4,8}$/.test(pin)) return fail('الرمز من 4 إلى 8 أرقام');
            if (/^(\d)\1+$/.test(pin) || '01234567890'.includes(pin) || '98765432109'.includes(pin)) return fail('اختر رمزاً أصعب من الأرقام المكررة أو المتتالية');
            const email = 'pin-' + randomToken(10) + USER_DOMAIN;
            const sa = await secondaryAuth('approval');
            await sa.createUserWithEmailAndPassword(email, pinPass(pin));
            await sa.signOut();
            B.set('Config', 'approval_email', { Key: 'approval_email', Value: email }, false);
            return {};
        },
        /** Manager approval for a check done on the screen (credit limit...). */
        async verifyApproval(d, B) {
            const reasons = [String(d.reason || 'عملية تحتاج موافقة المدير').slice(0, 200)];
            if (!d.approvalPin) return Object.assign(fail('يلزم موافقة المدير: ' + reasons[0]), { approval: true, reasons });
            const v = await verifyPin(d.approvalPin);
            if (!v.ok) return Object.assign(fail(v.error), { approval: true, reasons, badPin: true });
            B.audit('approval', { reason: reasons[0] });
            B.noAudit = true;
            return {};
        },

        // ---------------- HR: employees, attendance, advances, payroll
        saveEmployee(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.Name || '').trim();
            if (!name) return fail('اسم الموظف مطلوب');
            if (!d.ID && find('Employees', e => String(e.Name).trim() === name)) return fail('يوجد موظف بنفس الاسم');
            const id = d.ID || newId('EMP');
            const uname = String(d.Username || '').trim();
            if (uname && find('Employees', e => e.Username === uname && e.ID !== id)) return fail('هذا المستخدم مرتبط بموظف آخر');
            const rec = {
                ID: id, Name: name, Phone: String(d.Phone || ''), Job: String(d.Job || ''), Username: uname, Salary: round2(d.Salary),
                Commission_Pct: d.Commission_Pct === '' || d.Commission_Pct === undefined || d.Commission_Pct === null ? '' : num(d.Commission_Pct), Tech_Pct: num(d.Tech_Pct),
                Start_Date: String(d.Start_Date || '').slice(0, 10), Active: !(d.Active === false || d.Active === 'false'), Notes: String(d.Notes || '')
            };
            if (!d.ID) rec.Created = B.t;
            B.set('Employees', id, rec);
            return { id };
        },
        checkIn(d, B) {
            const day = todayKey(), key = B.ctx.user + '|' + day;
            const ex = find('Attendance', a => a.User === B.ctx.user && a.Day === day);
            if (ex && ex.In) return fail('تم تسجيل حضورك اليوم الساعة ' + new Date(ex.In).toTimeString().slice(0, 5));
            B.set('Attendance', key, B.stamp({ ID: key, Day: day, In: B.t, Out: '', Hours: 0, Status: 'present' }), false);
            return {};
        },
        checkOut(d, B) {
            const day = todayKey();
            const ex = find('Attendance', a => a.User === B.ctx.user && a.Day === day);
            if (!ex || !ex.In) return fail('سجّل الحضور أولاً');
            const hours = round2((Date.now() - new Date(ex.In).getTime()) / 3600000);
            B.set('Attendance', ex.ID, { User: ex.User, Out: B.t, Hours: hours });
            return { hours };
        },
        saveAttendance(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const user = String(d.user || '').trim(), day = String(d.day || '').slice(0, 10);
            if (!user || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return fail('حدد الموظف واليوم');
            const status = ['present', 'late', 'absent', 'leave'].includes(d.status) ? d.status : 'present';
            const at = hm => (/^\d{1,2}:\d{2}$/.test(String(hm || '')) ? new Date(day + 'T' + String(hm).padStart(5, '0') + ':00').toISOString() : '');
            const tin = ['present', 'late'].includes(status) ? at(d.in) : '', tout = ['present', 'late'].includes(status) ? at(d.out) : '';
            const hours = tin && tout ? Math.max(0, round2((new Date(tout) - new Date(tin)) / 3600000)) : 0;
            const key = user + '|' + day;
            B.set('Attendance', key, { ID: key, Day: day, User: user, Store: d.store || B.ctx.store, In: tin, Out: tout, Hours: hours, Status: status, Note: String(d.note || ''), Edited_By: B.ctx.user, Edited_At: B.t });
            return {};
        },
        addEmpTx(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const e = byKey('Employees', 'ID', d.empId);
            if (!e) return fail('اختر الموظف');
            const type = ['advance', 'bonus', 'deduction'].includes(d.type) ? d.type : '';
            if (!type) return fail('نوع الحركة غير معروف');
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل المبلغ');
            const month = /^\d{4}-\d{2}$/.test(String(d.month || '')) ? String(d.month) : todayKey().slice(0, 7);
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (type === 'advance') { const bad = payOut(B, method, d.walletName, amount, 'سلفة ' + e.Name, 'hr'); if (bad) return bad; }
            const id = newId('ET');
            B.set('EmpTx', id, B.stamp({
                ID: id, Date: B.t, Emp_ID: e.ID, Emp_Name: e.Name, Type: type, Amount: amount, Month: month,
                Method: type === 'advance' ? method : '', Wallet_Name: type === 'advance' && method === 'Wallet' ? String(d.walletName) : '', Note: String(d.note || '')
            }), false);
            return { id };
        },
        paySalary(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const e = byKey('Employees', 'ID', d.empId);
            if (!e) return fail('الموظف غير موجود');
            const month = String(d.month || '');
            if (!/^\d{4}-\d{2}$/.test(month)) return fail('حدد الشهر');
            if (find('Payslips', p => p.Emp_ID === e.ID && p.Month === month && !p.Reversed)) return fail('تم صرف راتب ' + e.Name + ' عن شهر ' + month + ' من قبل');
            const base = round2(d.base), commission = round2(d.commission), bonus = round2(d.bonus), deductions = round2(d.deductions);
            if ([base, commission, bonus, deductions].some(v => v < 0)) return fail('القيم لا تكون سالبة');
            const gross = round2(base + commission + bonus - deductions);
            if (gross < 0) return fail('الخصومات أكبر من المستحق');
            const adv = round2(Math.min(Math.max(0, num(d.advances)), Math.max(0, advancesOf(e.ID)), gross));
            const net = round2(gross - adv);
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (net > 0) { const bad = payOut(B, method, d.walletName, net, 'راتب ' + e.Name + ' ' + month, 'hr'); if (bad) return bad; }
            const id = newId('PS');
            B.set('Payslips', id, B.stamp({
                ID: id, Date: B.t, Month: month, Emp_ID: e.ID, Emp_Name: e.Name, Base: base, Commission: commission, Bonus: bonus, Deductions: deductions,
                Gross: gross, Advances: adv, Net: net, Method: method, Wallet_Name: method === 'Wallet' ? String(d.walletName || '') : '', Days: num(d.days), Note: String(d.note || '')
            }), false);
            return { id, net };
        },

        // ---------------- purchase orders
        savePO(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const s = byKey('Suppliers', 'ID', d.supplierId);
            if (!s) return fail('حدد المورد');
            const items = list(d.items).filter(i => num(i.qty) > 0).map(i => ({ code: String(i.code), name: String(i.name || ''), qty: num(i.qty), cost: round2(i.cost), received: 0 }));
            if (!items.length) return fail('أضف صنفاً واحداً على الأقل');
            const ex = d.id ? byKey('PurchaseOrders', 'ID', d.id) : null;
            if (d.id && !ex) return fail('أمر الشراء غير موجود');
            if (ex && ex.Status !== 'مسودة') return fail('لا يمكن تعديل أمر شراء بعد تأكيده');
            const id = ex ? ex.ID : newId('PO');
            const rec = { Supplier_ID: s.ID, Supplier_Name: s.Name, Items_JSON: JSON.stringify(items), Total: round2(items.reduce((t, i) => t + i.qty * i.cost, 0)), Expected_Date: String(d.expected || '').slice(0, 10), Note: String(d.note || '') };
            if (!ex) Object.assign(rec, B.stamp({ ID: id, Date: B.t, Status: 'مسودة' }));
            if (d.confirm) Object.assign(rec, { Status: 'مؤكد', Confirmed_At: B.t, Confirmed_By: B.ctx.user });
            B.set('PurchaseOrders', id, rec);
            return { id };
        },
        setPOStatus(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const po = byKey('PurchaseOrders', 'ID', d.id);
            if (!po) return fail('أمر الشراء غير موجود');
            if (d.status === 'مؤكد') {
                if (po.Status !== 'مسودة') return fail('أمر الشراء ليس مسودة');
                B.set('PurchaseOrders', po.ID, { Status: 'مؤكد', Confirmed_At: B.t, Confirmed_By: B.ctx.user });
            } else if (d.status === 'ملغي') {
                if (['مستلم', 'ملغي', 'مغلق'].includes(po.Status)) return fail('أمر الشراء ' + po.Status);
                const anyIn = list(po.Items_JSON).some(i => num(i.received) > 0);
                B.set('PurchaseOrders', po.ID, { Status: anyIn ? 'مغلق' : 'ملغي', Cancel_Reason: String(d.reason || ''), Cancelled_At: B.t, Cancelled_By: B.ctx.user });
            } else return fail('حالة غير معروفة');
            return {};
        },
        receivePO(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const po = byKey('PurchaseOrders', 'ID', d.id);
            if (!po) return fail('أمر الشراء غير موجود');
            if (!['مؤكد', 'استلام جزئي'].includes(po.Status)) return fail('أكّد أمر الشراء أولاً');
            const lines = list(po.Items_JSON);
            const take = list(d.items).filter(i => num(i.qty) > 0);
            if (!take.length) return fail('حدد الكميات المستلمة');
            const items = [];
            for (const t of take) {
                const l = lines.find(x => String(x.code) === String(t.code));
                if (!l) return fail('الصنف ' + t.code + ' ليس في أمر الشراء');
                const left = round2(num(l.qty) - num(l.received));
                if (num(t.qty) > left + 0.0001) return fail('الكمية المستلمة من ' + (l.name || l.code) + ' أكبر من المتبقي (' + left + ')');
                l.received = round2(num(l.received) + num(t.qty));
                const it = { code: l.code, name: l.name, qty: num(t.qty), cost: t.cost !== undefined && t.cost !== '' ? round2(t.cost) : num(l.cost) };
                if (t.serials && list(t.serials).length) it.serials = list(t.serials);
                items.push(it);
            }
            const res = ACTIONS.savePurchaseInvoice({ supplierId: po.Supplier_ID, items, paymentType: d.paymentType, paid: d.paid, vat: d.vat, note: 'استلام أمر الشراء ' + (po.Doc_No || po.ID) + (d.note ? ' — ' + d.note : '') }, B, c);
            if (res.success === false) return res;
            const done = lines.every(x => num(x.received) >= num(x.qty));
            B.set('PurchaseOrders', po.ID, { Items_JSON: JSON.stringify(lines), Status: done ? 'مستلم' : 'استلام جزئي', Purchase_IDs: FV.arrayUnion(res.id), Last_Receipt: B.t });
            return { id: po.ID, purchaseId: res.id };
        },

        // ---------------- product variants
        createVariants(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const parent = String(d.parent || '').trim();
            if (!parent) return fail('اسم المنتج الأساسي مطلوب');
            const rows = list(d.rows).filter(r => String(r.code || '').trim() && String(r.attrs || '').trim());
            if (!rows.length) return fail('لا توجد مقاسات لإضافتها');
            if (rows.length > 200) return fail('الحد الأقصى 200 صنف في المرة الواحدة');
            const seen = new Set();
            for (const r of rows) {
                const code = String(r.code).trim();
                if (seen.has(code)) return fail('الكود ' + code + ' مكرر');
                seen.add(code);
                if (byKey('Inventory', 'Code', code)) return fail('الكود ' + code + ' مستخدم لمنتج آخر');
            }
            const kind = ['battery', 'tire'].includes(d.kind) ? d.kind : '';
            rows.forEach(r => {
                const code = String(r.code).trim(), attrs = String(r.attrs).trim(), own = {};
                ['Brand', 'Origin', 'Type', 'Size', 'Volt'].forEach(k => { const v = String((r.fields && r.fields[k]) || (d.base && d.base[k]) || '').trim(); if (v) own[k] = k === 'Size' && kind === 'tire' ? Act.shopSize(v) : v; });
                if (kind) own.Kind = kind; else { const k = Act.kindOfCat(d.category); if (k) own.Kind = k; }
                // a battery or a tire is named by its own parts, anything else by the main product
                const name = kind && own.Size ? Act.makeName(Object.assign({ Kind: kind }, own)) : parent + ' — ' + attrs;
                B.set('Inventory', code, Object.assign({}, own, {
                    Code: code, Product_Name: name, Category: d.category || 'صنف عام', Cost_Price: num(r.cost), Selling_Price: num(r.price),
                    Wholesale_Price: num(r.wholesale), Stock: 0, Min_Stock: num(d.minStock), Parent: parent, Attrs: attrs, Created: B.t
                }), false);
            });
            return { count: rows.length };
        },

        // ---------------- promotions & coupons
        savePromotion(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.Name || '').trim();
            if (!name) return fail('اسم العرض مطلوب');
            const type = Pricing.PROMO_TYPES[d.Type] ? d.Type : '';
            if (!type) return fail('اختر نوع العرض');
            if (type === 'pct' && !(num(d.Pct) > 0 && num(d.Pct) <= 100)) return fail('نسبة الخصم من 1 إلى 100');
            if (type === 'bxgy' && !(num(d.Min_Qty) >= 1 && num(d.Free_Qty) >= 1)) return fail('حدد كمية الشراء والكمية المخفضة');
            if (type === 'bxgy' && !(num(d.Pct) > 0 && num(d.Pct) <= 100)) return fail('نسبة الخصم على الكمية المخفضة من 1 إلى 100 (100 = مجاناً)');
            if (type === 'order' && !(num(d.Pct) > 0 || num(d.Amount) > 0)) return fail('حدد نسبة أو مبلغ الخصم');
            if (d.Start && d.End && String(d.End) < String(d.Start)) return fail('تاريخ النهاية قبل البداية');
            const id = d.ID || newId('PRM');
            B.set('Promotions', id, {
                ID: id, Name: name, Type: type, Code: type === 'order' ? '' : String(d.Code || '').trim(), Category: type === 'order' ? '' : String(d.Category || ''),
                Min_Qty: num(d.Min_Qty), Free_Qty: num(d.Free_Qty), Pct: num(d.Pct), Amount: num(d.Amount), Min_Total: num(d.Min_Total),
                Start: String(d.Start || '').slice(0, 10), End: String(d.End || '').slice(0, 10), Active: !(d.Active === false || d.Active === 'false'), Updated: B.t
            });
            return { id };
        },
        saveCoupon(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const code = String(d.Code || '').trim().toUpperCase();
            if (!/^[A-Z0-9_-]{3,24}$/.test(code)) return fail('الكود من 3 إلى 24 حرفاً لاتينياً أو رقماً');
            const ex = byKey('Coupons', 'Code', code);
            if (ex && d.isNew) return fail('الكود مستخدم من قبل');
            const type = d.Type === 'pct' ? 'pct' : 'amount', value = num(d.Value);
            if (value <= 0 || (type === 'pct' && value > 100)) return fail('قيمة الخصم غير صحيحة');
            const rec = { Code: code, Type: type, Value: value, Max_Disc: num(d.Max_Disc), Min_Total: num(d.Min_Total), Max_Uses: Math.max(0, Math.floor(num(d.Max_Uses))), Expiry: String(d.Expiry || '').slice(0, 10), Active: !(d.Active === false || d.Active === 'false'), Note: String(d.Note || '') };
            if (!ex) Object.assign(rec, { Used: 0, Created: B.t });
            B.set('Coupons', code, rec);
            return { code };
        },
        adjustPoints(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.customer || '').trim();
            const pts = Math.round(num(d.points));
            if (!name || name === 'عميل نقدي') return fail('حدد العميل');
            if (!pts) return fail('أدخل عدد النقاط (موجب للإضافة وسالب للخصم)');
            B.add('Loyalty', B.stamp({ ID: newId('LP'), Date: B.t, Customer: name, Points: pts, Type: 'adjust', Ref: '', Note: String(d.note || 'تسوية يدوية') }));
            return {};
        },

        // ---------------- installment file: customer & guarantor, documents, late fees, reminders
        updateContractInfo(d, B) {
            const ct = byKey('Installments', 'ID', d.id);
            if (!ct) return fail('العقد غير موجود');
            const f = k => String(d[k] === undefined ? '' : d[k]).trim();
            B.set('Installments', ct.ID, { Phone: f('Phone'), National_ID: f('National_ID'), Address: f('Address'), Job: f('Job'), Guarantor_Name: f('Guarantor_Name'), Guarantor_Phone: f('Guarantor_Phone'), Guarantor_ID: f('Guarantor_ID'), Guarantor_Address: f('Guarantor_Address'), Notes: f('Notes') });
            return {};
        },
        addAttachment(d, B) {
            const ref = String(d.refId || '').trim();
            if (!ref) return fail('المستند غير محدد');
            const data = String(d.data || '');
            if (!/^data:image\/(jpeg|png|webp);base64,/.test(data)) return fail('المرفق يجب أن يكون صورة');
            if (data.length > 900000) return fail('الصورة كبيرة جداً بعد الضغط');
            const id = newId('ATT');
            B.set('Attachments', id, B.stamp({ ID: id, Date: B.t, Ref_Type: String(d.refType || ''), Ref_ID: ref, Name: String(d.name || 'صورة').slice(0, 80), Data: data }), false);
            return { id };
        },
        applyLateFees(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const fee = num(fopt('inst_plus', 'late_fee', 0)), pct = fopt('inst_plus', 'late_type', 'fixed') === 'pct', grace = Math.max(0, num(fopt('inst_plus', 'grace_days', 3)));
            if (fee <= 0) return fail('حدد قيمة غرامة التأخير من إعدادات الخاصية');
            const today = todayKey(), ids = d.ids ? list(d.ids).map(String) : null;
            let count = 0, total = 0;
            cache.Installments.filter(ct => !ct.Voided && (!ids || ids.includes(String(ct.ID)))).forEach(ct => {
                const sched = list(ct.Schedule);
                let add = 0;
                sched.forEach(s => {
                    if (s.penalty || s.status === 'Paid' || s.feeApplied || !s.dueDate) return;
                    if (addDays(s.dueDate, grace) >= today) return;
                    const f = round2(pct ? (num(s.amount) - num(s.paidAmount)) * fee / 100 : fee);
                    if (f <= 0) return;
                    s.feeApplied = today; add = round2(add + f);
                });
                if (!add) return;
                sched.push({ dueDate: today, amount: add, status: 'Pending', penalty: true, auto: true });
                B.set('Installments', ct.ID, { Schedule: JSON.stringify(sched), Total: FV.increment(add) });
                count++; total = round2(total + add);
            });
            if (!count) return fail('لا توجد أقساط متأخرة تستحق غرامة');
            return { count, total };
        },
        markReminded(d, B) {
            const ct = byKey('Installments', 'ID', d.id);
            if (!ct) return fail('العقد غير موجود');
            B.set('Installments', ct.ID, { Last_Reminder: B.t, Reminders: FV.increment(1) });
            return {};
        },

        // ---------------- banks & cheques
        saveBankAccount(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.Name || '').trim();
            if (!name) return fail('اسم الحساب البنكي مطلوب');
            const ex = byKey('BankAccounts', 'Name', name);
            if (d.isNew && ex) return fail('يوجد حساب بنكي بنفس الاسم');
            const rec = { Name: name, Bank: String(d.Bank || ''), Number: String(d.Number || ''), IBAN: String(d.IBAN || ''), Active: !(d.Active === false || d.Active === 'false'), Notes: String(d.Notes || '') };
            if (!ex) Object.assign(rec, { Opening: round2(d.Opening), Created: B.t });
            B.set('BankAccounts', name, rec);
            return {};
        },
        bankTransaction(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const bank = byKey('BankAccounts', 'Name', d.bank);
            if (!bank) return fail('اختر الحساب البنكي');
            const type = BANK_TYPES[d.type] && !['cheque_in', 'cheque_out', 'asset'].includes(d.type) ? d.type : '';
            if (!type) return fail('نوع الحركة غير معروف');
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل المبلغ');
            const date = String(d.date || todayKey()).slice(0, 10);
            const lk = lockedFail(date); if (lk) return lk;
            const incoming = ['deposit', 'interest', 'owner_in', 'customer'].includes(type);
            if (!incoming && amount > bankBalance(bank.Name) + 0.001 && !d.force) return Object.assign(fail('رصيد الحساب البنكي ' + bankBalance(bank.Name) + ' لا يكفي'), { balance: true });
            const id = newId('BT');
            const rec = { ID: id, Date: date === todayKey() ? B.t : date + 'T12:00:00', Bank: bank.Name, Type: type, Amount: amount, Note: String(d.note || ''), Reconciled: false, Method: '', Wallet_Name: '' };
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (type === 'deposit' || type === 'withdraw') {
                const bad = type === 'deposit' ? payOut(B, method, d.walletName, amount, 'إيداع بالبنك ' + bank.Name, 'bank') : payIn(B, method, d.walletName, amount, 'سحب من البنك ' + bank.Name, 'bank');
                if (bad) return bad;
                rec.Method = method; rec.Wallet_Name = method === 'Wallet' ? String(d.walletName) : '';
            }
            if (type === 'supplier') {
                const s = byKey('Suppliers', 'ID', d.supplierId);
                if (!s) return fail('حدد المورد');
                B.inc('Suppliers', s.ID, 'Balance', -amount);
                Object.assign(rec, { Supplier_ID: s.ID, Supplier_Name: s.Name });
            }
            if (type === 'customer') {
                const name = String(d.customer || '').trim();
                if (!name || name === 'عميل نقدي') return fail('حدد العميل');
                rec.Customer = name;
                // staff devices do not download bank movements: keep the customer's own total of bank receipts
                B.inc('Customers', name, 'Bank_Paid', amount, { Name: name });
            }
            B.set('BankTx', id, B.stamp(rec), false);
            return { id };
        },
        reconcileBank(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const bank = byKey('BankAccounts', 'Name', d.bank);
            if (!bank) return fail('اختر الحساب البنكي');
            const mark = new Set(list(d.ids).map(String));
            cache.BankTx.filter(t => t.Bank === bank.Name).forEach(t => {
                const on = mark.has(String(t.ID));
                if (on !== !!t.Reconciled) B.set('BankTx', t.ID, { Reconciled: on, Recon_Date: on ? B.t : '' });
            });
            B.set('BankAccounts', bank.Name, { Last_Statement: round2(d.statement), Last_Statement_Date: String(d.date || todayKey()).slice(0, 10), Last_Recon: B.t, Last_Recon_By: B.ctx.user });
            return {};
        },
        saveCheque(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const dir = d.dir === 'out' ? 'out' : 'in';
            const amount = round2(d.amount);
            if (amount <= 0) return fail('أدخل مبلغ الشيك');
            const no = String(d.number || '').trim();
            if (!no) return fail('رقم الشيك مطلوب');
            const due = String(d.due || '').slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return fail('تاريخ الاستحقاق مطلوب');
            const id = newId('CHQ');
            const rec = { ID: id, Date: B.t, Dir: dir, Number: no, Amount: amount, Due_Date: due, Drawee: String(d.drawee || '').trim(), Status: 'معلق', Note: String(d.note || '') };
            if (dir === 'in') {
                const name = String(d.customer || '').trim();
                if (!name || name === 'عميل نقدي') return fail('حدد العميل');
                rec.Customer = name;
            } else {
                const s = byKey('Suppliers', 'ID', d.supplierId);
                if (!s) return fail('حدد المورد');
                const bank = byKey('BankAccounts', 'Name', d.bank);
                if (!bank) return fail('حدد الحساب البنكي المسحوب عليه الشيك');
                Object.assign(rec, { Supplier_ID: s.ID, Supplier_Name: s.Name, Bank: bank.Name });
            }
            const dup = find('Cheques', x => x.Dir === dir && String(x.Number) === no && !['مرفوض', 'ملغي'].includes(x.Status) && (dir === 'out' ? x.Bank === rec.Bank : x.Drawee === rec.Drawee));
            if (dup) return fail('الشيك رقم ' + no + ' مسجل من قبل');
            if (dir === 'out') B.inc('Suppliers', rec.Supplier_ID, 'Balance', -amount);
            B.set('Cheques', id, B.stamp(rec), false);
            return { id };
        },
        setChequeStatus(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const q = byKey('Cheques', 'ID', d.id);
            if (!q) return fail('الشيك غير موجود');
            if (q.Status !== 'معلق') return fail('حالة الشيك «' + q.Status + '» ولا يمكن تغييرها');
            if (d.status === 'محصل' || d.status === 'مصروف') {
                const bankName = q.Dir === 'in' ? d.bank : q.Bank;
                const bank = byKey('BankAccounts', 'Name', bankName);
                if (!bank) return fail('اختر الحساب البنكي');
                const tid = newId('BT');
                B.set('BankTx', tid, B.stamp({ ID: tid, Date: B.t, Bank: bank.Name, Type: q.Dir === 'in' ? 'cheque_in' : 'cheque_out', Amount: num(q.Amount), Note: (q.Dir === 'in' ? 'تحصيل شيك ' : 'صرف شيك ') + q.Number + ' — ' + (q.Customer || q.Supplier_Name || ''), Ref: q.ID, Reconciled: false }), false);
                B.set('Cheques', q.ID, { Status: q.Dir === 'in' ? 'محصل' : 'مصروف', Status_Date: B.t, Deposit_Bank: bank.Name });
            } else if (d.status === 'مرفوض' || d.status === 'ملغي') {
                if (q.Dir === 'out') B.inc('Suppliers', q.Supplier_ID, 'Balance', num(q.Amount));
                B.set('Cheques', q.ID, { Status: d.status, Status_Date: B.t, Status_Note: String(d.note || '') });
            } else return fail('حالة غير معروفة');
            return {};
        },

        // ---------------- fiscal year closing
        closeYear(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const year = String(d.year || '');
            if (!/^\d{4}$/.test(year)) return fail('حدد السنة');
            if (year >= todayKey().slice(0, 4)) return fail('لا يمكن إقفال سنة لم تنتهِ بعد');
            if (find('JournalEntries', j => String(j.Closing) === year && !j.Reversed && !j.Reversal_Of)) return fail('تم إقفال سنة ' + year + ' من قبل');
            const end = year + '-12-31';
            if (lockDate() && lockDate() >= end) return fail('الفترة مقفلة حتى ' + lockDate() + ': افتح القفل قبل الإقفال');
            const lines = list(d.lines).map(l => ({ account: String(l.account), debit: round2(l.debit), credit: round2(l.credit), note: '' })).filter(l => l.debit || l.credit);
            if (!lines.length) return fail('لا توجد أرصدة إيرادات ومصروفات لإقفالها');
            for (const l of lines) {
                const a = accountOf(l.account);
                const type = a ? (a.type || a.Type) : '';
                if (!a) return fail('حساب غير معروف: ' + l.account);
                if (!['income', 'expense'].includes(type) && l.account !== '3900') return fail('قيد الإقفال يخص الإيرادات والمصروفات والأرباح المرحلة فقط');
                if (l.debit < 0 || l.credit < 0) return fail('مبالغ القيد لا تكون سالبة');
            }
            const dr = round2(lines.reduce((t, l) => t + l.debit, 0)), cr = round2(lines.reduce((t, l) => t + l.credit, 0));
            if (Math.abs(dr - cr) > 0.009) return fail('قيد الإقفال غير متوازن');
            const id = newId('JE');
            B.set('JournalEntries', id, B.stamp({ ID: id, Date: end + 'T23:59:00', Label: 'قيد إقفال السنة المالية ' + year, Ref: 'CLOSE-' + year, Lines_JSON: JSON.stringify(lines), Total: dr, Closing: year }), false);
            if (d.lock !== false) B.set('Config', 'lock_date', { Key: 'lock_date', Value: end }, false);
            return { id };
        },
        reopenYear(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const year = String(d.year || '');
            const je = find('JournalEntries', j => String(j.Closing) === year && !j.Reversed && !j.Reversal_Of);
            if (!je) return fail('لا يوجد قيد إقفال قائم لسنة ' + year);
            if (find('JournalEntries', j => j.Closing && String(j.Closing) > year && !j.Reversed && !j.Reversal_Of)) return fail('ألغِ إقفال السنوات التالية أولاً');
            const lines = list(je.Lines_JSON).map(l => ({ account: l.account, debit: num(l.credit), credit: num(l.debit), note: '' }));
            const id = newId('JE');
            B.set('JournalEntries', id, B.stamp({ ID: id, Date: year + '-12-31T23:59:30', Label: 'إلغاء إقفال السنة المالية ' + year, Ref: 'REOPEN-' + year, Lines_JSON: JSON.stringify(lines), Total: num(je.Total), Closing: year, Reversal_Of: je.ID }), false);
            B.set('JournalEntries', je.ID, { Reversed: true, Reversed_By: B.ctx.user, Reversed_At: B.t });
            const prev = find('JournalEntries', j => String(j.Closing) === String(Number(year) - 1) && !j.Reversed && !j.Reversal_Of);
            if (lockDate() >= year + '-12-31') B.set('Config', 'lock_date', { Key: 'lock_date', Value: prev ? (Number(year) - 1) + '-12-31' : '' }, false);
            return { id };
        },

        // ---------------- fixed assets
        saveAsset(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const name = String(d.Name || '').trim();
            if (!name) return fail('اسم الأصل مطلوب');
            const cost = round2(d.Cost), salvage = round2(d.Salvage), life = Math.round(num(d.Life_Months));
            if (cost <= 0) return fail('أدخل تكلفة الأصل');
            if (salvage < 0 || salvage >= cost) return fail('قيمة الخردة يجب أن تكون أقل من التكلفة');
            if (life < 1 || life > 600) return fail('العمر الإنتاجي بالشهور من 1 إلى 600');
            const date = String(d.Date || todayKey()).slice(0, 10);
            const lk = lockedFail(date); if (lk) return lk;
            const method = ['Cash', 'Wallet', 'Bank', 'Credit', 'Owner'].includes(d.Pay_Method) ? d.Pay_Method : 'Cash';
            const id = newId('FA');
            const rec = { ID: id, Name: name, Category: String(d.Category || ''), Date: date + 'T12:00:00', Cost: cost, Salvage: salvage, Life_Months: life, Pay_Method: method, Wallet_Name: method === 'Wallet' ? String(d.Wallet_Name || '') : '', Bank: method === 'Bank' ? String(d.Bank || '') : '', Status: 'active', Notes: String(d.Notes || '') };
            if (method === 'Cash' || method === 'Wallet') { const bad = payOut(B, method, d.Wallet_Name, cost, 'شراء أصل: ' + name, 'asset'); if (bad) return bad; }
            if (method === 'Bank') {
                const bank = byKey('BankAccounts', 'Name', d.Bank);
                if (!bank) return fail('اختر الحساب البنكي');
                const tid = newId('BT');
                B.set('BankTx', tid, B.stamp({ ID: tid, Date: rec.Date, Bank: bank.Name, Type: 'asset', Amount: cost, Note: 'شراء أصل: ' + name, Ref: id, Reconciled: false }), false);
            }
            B.set('Assets', id, B.stamp(rec), false);
            return { id };
        },
        disposeAsset(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const a = byKey('Assets', 'ID', d.id);
            if (!a) return fail('الأصل غير موجود');
            if (a.Status === 'disposed') return fail('تم استبعاد الأصل من قبل');
            const amount = round2(d.amount);
            if (amount < 0) return fail('مبلغ البيع غير صحيح');
            const date = String(d.date || todayKey()).slice(0, 10);
            if (date < String(a.Date).slice(0, 10)) return fail('تاريخ الاستبعاد قبل تاريخ الشراء');
            const lk = lockedFail(date); if (lk) return lk;
            const method = d.method === 'Wallet' ? 'Wallet' : 'Cash';
            if (amount > 0) { const bad = payIn(B, method, d.walletName, amount, 'بيع أصل: ' + a.Name, 'asset'); if (bad) return bad; }
            B.set('Assets', a.ID, { Status: 'disposed', Disposed_Date: date + 'T12:00:00', Disposal_Amount: amount, Disposal_Method: method, Disposal_Wallet: method === 'Wallet' ? String(d.walletName || '') : '', Disposal_Note: String(d.note || '') });
            return {};
        },

        // ---------------- public online catalog (names, prices and availability only)
        publishCatalog(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const items = list(d.items).slice(0, 6000).map(i => ({ n: String(i.n || '').slice(0, 120), p: d.noPrice ? 0 : round2(i.p), c: String(i.c || '').slice(0, 60), a: !!i.a, g: String(i.g || '').slice(0, 80), k: String(i.k || '').slice(0, 10), b: String(i.b || '').slice(0, 40), t: String(i.t || '').slice(0, 40), s: String(i.s || '').slice(0, 30), o: String(i.o || '').slice(0, 30) })).filter(i => i.n);
            const per = 1200, pages = Math.max(1, Math.ceil(items.length / per));
            for (let k = 0; k < pages; k++) B.set('Catalog', 'p' + k, { Page: k, Items: items.slice(k * per, (k + 1) * per) }, false);
            B.set('Catalog', 'main', { Shop: String(cfgValue('shop_name') || 'الورشة'), Phone: String(d.phone || cfgValue('shop_phone') || ''), Note: String(d.note || '').slice(0, 300), NoPrice: !!d.noPrice, Updated: B.t, Pages: pages, Count: items.length }, false);
            B.noAudit = true;
            B.audit('publishCatalog', { count: items.length, pages });
            return { count: items.length, pages };
        },

        // ---------------- users (admin)
        async addUser(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const username = String(d.username || '').trim();
            if (!username) return fail('اسم المستخدم مطلوب');
            if (String(d.password || '').length < 6) return fail('كلمة المرور 6 أحرف على الأقل');
            if (username.length > 40) return fail('اسم المستخدم طويل');
            if (find('Users', u => String(u.Username_Key || u.Username || '').toLowerCase() === username.toLowerCase())) return fail('اسم المستخدم مسجل بالفعل');
            const full = usersFull(); if (full) return full;
            if (!online()) return fail('إضافة مستخدم تحتاج اتصالاً بالإنترنت');
            const sa = await secondaryAuth('user-admin');
            const mail = emailFor(shop, username);
            let uid = '';
            try { uid = (await sa.createUserWithEmailAndPassword(mail, d.password)).user.uid; }
            catch (e) {
                if (e.code !== 'auth/email-already-in-use') throw e;
                // the login was made before but its record was never saved (the connection dropped in between): finish it now
                try { uid = (await sa.signInWithEmailAndPassword(mail, d.password)).user.uid; }
                catch (x) { return fail('الاسم ده محجوز من محاولة سابقة لم تكتمل: اكتب نفس كلمة المرور التي كتبتها وقتها، أو اختر اسماً آخر'); }
            }
            await sa.signOut();
            const urec = { Username: username, Username_Key: username.toLowerCase(), Role: d.role === 'admin' ? 'admin' : 'worker', Store: d.store || MAIN_STORE, Active: true, Created: B.t };
            if (d.perms && typeof d.perms === 'object') urec.Perms = permsRec(d.perms);
            B.set('Users', uid, urec, false);
            return { uid };
        },
        async updateUser(d, B, c) {
            const deny = isAdminOnly(c); if (deny) return deny;
            const u = find('Users', x => !x.Replaced && String(x.Username) === String(d.username));
            if (!u) return fail('المستخدم غير موجود');
            const self = u._id === c.uid;
            if (self && (d.active === false || d.role !== 'admin')) return fail('لا يمكنك إيقاف حسابك أو إلغاء صلاحية المدير عن نفسك');
            if (u.Active === false && d.active !== false) { const full = usersFull(); if (full) return full; }
            const urec = { Role: d.role === 'admin' ? 'admin' : 'worker', Store: d.store || MAIN_STORE, Active: d.active !== false };
            if (d.perms && typeof d.perms === 'object') urec.Perms = permsRec(d.perms);
            if (d.password && String(d.password).length < 6) return fail('كلمة المرور 6 أحرف على الأقل');
            if (d.password && self) await auth.currentUser.updatePassword(d.password);
            if (!d.password || self) { B.set('Users', u._id, urec); return {}; }
            // forgotten by its owner: a new account behind the same name, and the old one is closed
            if (!online()) return fail('تغيير كلمة المرور يحتاج اتصالاً بالإنترنت');
            const { uid, no } = await Sub.nextAccount(await secondaryAuth('user-admin'), shop, u.Username, u.Login, d.password);
            B.set('Users', uid, Object.assign({ Username: u.Username, Username_Key: String(u.Username).toLowerCase(), Created: u.Created || B.t, Login: no }, u.Perms ? { Perms: u.Perms } : {}, urec), false);
            B.set('Users', u._id, { Active: false, Replaced: true });
            B.set('Track', 'logins', { [Sub.userKey(u.Username)]: no });
            return { uid };
        },
        async changePassword(d) {
            const u = auth.currentUser;
            if (!u) return fail('سجّل الدخول أولاً');
            if (String(d.next || '').length < 6) return fail('كلمة المرور الجديدة 6 أحرف على الأقل');
            const cred = firebase.auth.EmailAuthProvider.credential(u.email, d.current || '');
            await u.reauthenticateWithCredential(cred);
            await u.updatePassword(d.next);
            return {};
        }
    };

    /** Run a business operation. ctx: { user, store, uid, isAdmin }. */
    // ------------------------------------------------------------------ sequential numbering
    const NUMBER_AFTER = { processSale: { table: 'Sales', res: 'invoiceId' }, processReturn: { table: 'Returns', res: 'id' }, savePurchaseInvoice: { table: 'Purchases', res: 'id' }, returnPurchase: { table: 'PurchaseReturns', res: 'id' }, saveJournalEntry: { table: 'JournalEntries', res: 'id' }, reverseJournalEntry: { table: 'JournalEntries', res: 'id' }, receiveCustomerPayment: { table: 'CustPayments', res: 'id' }, saveMaintenance: { table: 'Maintenance', res: 'id' },
        saveNewInstallmentContract: { table: 'Installments', res: 'id' }, savePO: { table: 'PurchaseOrders', res: 'id' }, receivePO: { table: 'Purchases', res: 'purchaseId' }, closeYear: { table: 'JournalEntries', res: 'id' }, reopenYear: { table: 'JournalEntries', res: 'id' } };
    /** Give a document the next number of its series (transaction: gap-free, safe across devices). */
    async function assignNumber(table, id) {
        const cfg = NUMBERED[table];
        const ref = docAt(table, docId(id));
        let link = '';
        const got = await db.runTransaction(async tx => {
            const doc = await tx.get(ref);
            if (!doc.exists) return '';
            const r = doc.data();
            if (r.Doc_No) return r.Doc_No;
            link = r.Track_Token || '';
            const year = String(r.Date || nowIso()).slice(0, 4), prefix = cfg.prefixOf ? cfg.prefixOf(r) : cfg.prefix;
            const cref = docAt('Counters', prefix + '-' + year);
            const c = await tx.get(cref);
            const next = (c.exists ? num(c.data().Last) : 0) + 1;
            const no = prefix + '-' + year + '-' + String(next).padStart(5, '0');
            tx.set(cref, stamped({ Series: prefix, Year: year, Last: next }));
            tx.update(ref, stamped({ Doc_No: no }));
            return no;
        });
        if (got && link) docAt('Track', link).update({ Ref: got }).catch(() => { });         // the customer's page shows the short number
        return got;
    }
    let numbering = false;
    /** Number documents saved offline (or before numbering existed), oldest first. */
    async function numberPending() {
        if (numbering || !online() || !auth || !auth.currentUser || !onDataCb || subNow().locked) return;
        numbering = true;
        try {
            for (const table of Object.keys(NUMBERED)) {
                const key = NUMBERED[table].key;
                const todo = cache[table].filter(r => !r.Doc_No && r[key]).sort((a, b) => String(a.Date).localeCompare(String(b.Date))).slice(0, 200);
                for (const r of todo) await assignNumber(table, r._id ? decodeURIComponent(r._id) : r[key]);
            }
        } catch (e) { /* retried on the next sync */ }
        finally { numbering = false; }
    }

    /** Settings the platform owner's list shows too. */
    const SHOP_FIELD = { shop_name: 'Name', shop_phone: 'Phone' };
    async function call(action, data, ctx) {
        init();
        const fn = ACTIONS[action];
        if (!fn) return fail('عملية غير معروفة: ' + action);
        if (!auth.currentUser || !shop) return fail('انتهت الجلسة، سجّل الدخول مرة أخرى');
        const sub = subNow();
        if (sub.locked && action !== 'changePassword') return Object.assign(fail(sub.state === 'suspended' ? 'حساب الورشة موقوف: كلّم الدعم' : 'الاشتراك انتهى: جدّده لتسجيل عمليات جديدة. بياناتك محفوظة وتقدر تشوفها وتطبعها'), { locked: true });
        const day = String((data && data.opDate) || '').slice(0, 10) || todayKey();
        if (day !== todayKey()) {
            if (!DATED_ACTIONS.includes(action)) return fail('هذه العملية تُسجَّل بتاريخ اليوم فقط');
            if (!ctx.isAdmin) return fail('التسجيل بتاريخ سابق للمدير فقط');
            if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || isNaN(new Date(day + 'T00:00:00')) || day > todayKey()) return fail('التاريخ غير صحيح');
        }
        if (LEDGER_ACTIONS.includes(action)) { const lk = lockedFail(day); if (lk) return lk; }
        const feat = FEATURE_OF[action];
        if (feat && !featOn(feat)) return fail('خاصية «' + (FEATURE_NAMES[feat] || feat) + '» غير مفعلة (الإعدادات › الخصائص)');
        if (PERM_OF[action]) { const deny = denyPerm(ctx, PERM_OF[action]); if (deny) return deny; }
        try {
            const B = new Batch(ctx, day);
            const res = (await fn(Object.assign({}, data), B, ctx)) || {};
            if (res.success === false) return res;
            let queued = false;
            if (B.n) { if (!B.noAudit) B.audit(action, data); queued = await B.commit(); }
            if (action === 'setConfig' && SHOP_FIELD[data.key] && shopDoc) shopRef().update({ [SHOP_FIELD[data.key]]: String(data.value || '').slice(0, 120) }).catch(() => { });
            const nb = NUMBER_AFTER[action];
            if (nb && !queued && res[nb.res]) { try { res.docNo = await assignNumber(nb.table, res[nb.res]); if (action === 'processSale' && res.contractId) await assignNumber('Installments', res.contractId); } catch (e) { /* numbered later */ } }
            return Object.assign(res, { success: true, queued });
        } catch (e) {
            return fail(errMsg(e));
        }
    }

    // ------------------------------------------------------------------ backup / restore (JSON file)
    function exportData() {
        const tables = {};
        TABLES.forEach(t => { tables[t] = cache[t].map(r => Object.assign({ _id: r._id }, r)); });
        return { app: 'workshop-erp', format: 1, exported: nowIso(), projectId: (window.FIREBASE_CONFIG || {}).projectId, shop, tables };
    }
    async function restoreData(obj, ctx) {
        if (!ctx.isAdmin) return fail('هذه العملية للمديرين فقط');
        if (!obj || !obj.tables) return fail('ملف النسخة غير صالح');
        if (subNow().locked) return fail('الاشتراك انتهى: جدّده قبل الاستعادة');
        if (!online()) return fail('استعادة البيانات تحتاج اتصالاً بالإنترنت');
        let count = 0, batch = db.batch(), n = 0, partial = false;
        try {
            for (const t of Object.keys(obj.tables)) {
                if (!(TABLES.includes(t) || t === 'Attachments') || NO_RESTORE.includes(t)) continue;
                for (const r of obj.tables[t] || []) {
                    if (!r || typeof r !== 'object') continue;
                    if (t === 'Config' && r.Key === 'approval_email') continue;     // that account belongs to the other database
                    if (t === 'Config' && ['shop_name', 'shop_phone'].includes(r.Key) && cfgValue(r.Key)) continue;     // as registered here
                    const rec = Object.assign({}, r); const id = rec._id; delete rec._id; delete rec.U_;
                    batch.set(docAt(t, id ? String(id) : autoId()), stamped(rec));
                    n++; count++;
                    if (n >= 400) { await batch.commit(); partial = true; batch = db.batch(); n = 0; }
                }
            }
            // number series go on after the restored documents (a new database starts its counters from zero)
            const last = {};
            Object.keys(NUMBERED).forEach(t => (obj.tables[t] || []).forEach(r => { const m = /^([A-Z]+-\d{4})-(\d+)$/.exec(String((r && r.Doc_No) || '')); if (m) last[m[1]] = Math.max(last[m[1]] || 0, Number(m[2])); }));
            Object.keys(last).forEach(k => { if (!cache.Counters.some(c => c.Series + '-' + c.Year === k && num(c.Last) >= last[k])) batch.set(docAt('Counters', k), stamped({ Series: k.slice(0, -5), Year: k.slice(-4), Last: last[k] })); });
            batch.set(docAt('Audit', autoId()), stamped({ Time: nowIso(), User: ctx.user, Store: ctx.store, Action: 'restore', Details: 'استعادة ' + count + ' سجل من نسخة ' + (obj.exported || '') }));
            await batch.commit();
            if (!window.LOCAL_MODE) { closeAll(); U.memDel('sync'); openAll(); }        // many records at once: read them all again
            return { success: true, count };
        } catch (e) { return Object.assign(fail(errMsg(e)), { partial }); }      // partial: some of it was written already
    }

    /** Pictures attached to a document (kept apart: they are loaded when the document is opened). */
    async function listAttachments(refId) {
        init();
        try {
            const snap = await inShop('Attachments').where('Ref_ID', '==', String(refId)).get();
            return snap.docs.map(d => Object.assign({ _id: d.id }, d.data())).sort((a, b) => String(a.Date).localeCompare(String(b.Date)));
        } catch (e) { return []; }
    }

    window.Server = {
        MAIN_STORE, TABLES, PERM_DEFAULTS, BANK_TYPES,
        init, onAuth, login, signUp, logout, unsentNow, resume, currentSession, platform, checkClock,
        startSync, stopSync, watchAudit, call, exportData, restoreData, repairSeed, requestRenewal, billing, errMsg, listAttachments,
        onLateError: null,
        get shop() { return shop; },
        get now() { return nowMs(); },
        get ready() { return !!app; }
    };
})();
