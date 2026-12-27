/* =====================================================================
   The workshops as customers of the platform: their codes, the internal
   address of their accounts, and their subscriptions (how many days are
   left, what happens when they run out, how a payment extends them).
   Pure helpers (no screen, no database): used by the embedded server, the
   workshop's screens and the platform owner's page (admin.html).

   A workshop's record (Shops/{code}):
     Status      trial | active | suspended
     Paid_Until  last paid moment in milliseconds; 0 = without an end
   The database rules (firestore.rules) hold the same dates on the server.
   ===================================================================== */
(function () {
    'use strict';
    const DAY = 86400000;
    /** Days a workshop goes on working normally after its last paid day; then it can read and print but not record. */
    const GRACE = 3;
    /** Used until the platform owner saves other values. */
    const DEFAULTS = {
        Name: 'الورشة', Trial_Days: 14, Signup: true, Support_Phone: '', Pay_Info: '',
        Plans: [{ id: 'm1', name: 'شهر', months: 1, price: 0, users: 0 }, { id: 'm6', name: '6 شهور', months: 6, price: 0, users: 0 }, { id: 'y1', name: 'سنة', months: 12, price: 0, users: 0 }]
    };
    const LABELS = {
        unknown: { text: '...', cls: '' }, trial: { text: 'تجربة مجانية', cls: 'badge-info' }, active: { text: 'ساري', cls: 'badge-success' }, open: { text: 'بدون حد', cls: 'badge-success' },
        grace: { text: 'منتهي (مهلة)', cls: 'badge-warning' }, expired: { text: 'منتهي', cls: 'badge-danger' }, suspended: { text: 'موقوف', cls: 'badge-danger' }
    };

    /** { state, days, until, locked, warn }: days left (negative after the end), and whether new records are refused. */
    function state(shop, now) {
        const t = now || Date.now();
        if (!shop) return { state: 'unknown', days: 0, until: 0, locked: false, warn: false };
        const until = Number(shop.Paid_Until) || 0;
        if (shop.Status === 'suspended') return { state: 'suspended', days: 0, until, locked: true, warn: true };
        if (!until) return { state: 'open', days: 0, until: 0, locked: false, warn: false };
        const days = Math.ceil((until - t) / DAY);
        if (t <= until) return { state: shop.Status === 'active' ? 'active' : 'trial', days, until, locked: false, warn: days <= 5 };
        return t <= until + GRACE * DAY ? { state: 'grace', days, until, locked: false, warn: true } : { state: 'expired', days, until, locked: true, warn: true };
    }
    const label = s => LABELS[s] || LABELS.unknown;

    /** The end of a period added after what is already paid (or after today when it ran out). */
    function extend(until, months, days, now) {
        const d = new Date(Math.max(now || Date.now(), Number(until) || 0)), day = d.getDate();
        d.setDate(1); d.setMonth(d.getMonth() + (Number(months) || 0));
        d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));      // 31 January + a month = the last day of February
        d.setDate(d.getDate() + (Number(days) || 0));
        d.setHours(23, 59, 59, 0);
        return d.getTime();
    }

    /** Six digits that are easy to say on the phone; the obvious ones are left out. */
    function newCode() {
        for (;;) {
            const n = 100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000), s = String(n);
            if (/^(\d)\1+$/.test(s) || '0123456789'.includes(s) || '9876543210'.includes(s)) continue;
            return s;
        }
    }
    /** The code as typed (Arabic digits, spaces and dashes accepted). */
    const readCode = v => String(v === undefined || v === null ? '' : v).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/\D/g, '').slice(0, 6);

    // ---------------- accounts: Firebase knows users by e-mail, so a name inside a workshop becomes an address nobody types
    const USER_DOMAIN = '@users.workshop-erp.app';
    /** A user name in letters that any address accepts. */
    function userKey(username) {
        const key = String(username || '').trim().toLowerCase();
        let hex = Array.from(new TextEncoder().encode(key)).map(b => b.toString(16).padStart(2, '0')).join('');
        if (hex.length > 48) {
            let h = 2166136261;
            for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
            hex = hex.slice(0, 40) + h.toString(16).padStart(8, '0');
        }
        return 'u' + hex;
    }
    /** no: how many times a forgotten password was replaced (see nextAccount). */
    const emailFor = (code, username, no) => userKey(username) + (Number(no) > 0 ? '-' + no : '') + '.' + code + USER_DOMAIN;
    /** Nobody can change the password of another account, so a forgotten one is replaced by a new account behind the same
        user name: the first free address after those used before. Returns { uid, no }. */
    async function nextAccount(auth, code, username, last, password) {
        for (let no = (Number(last) || 0) + 1; ; no++) {
            try {
                const uid = (await auth.createUserWithEmailAndPassword(emailFor(code, username, no), password)).user.uid;
                await auth.signOut();
                return { uid, no };
            } catch (e) { if (e.code !== 'auth/email-already-in-use' || no > (Number(last) || 0) + 8) throw e; }       // taken by a try that was cut short
        }
    }
    /** The workshop an account belongs to. */
    const codeOf = email => (/\.(\d{6})@/.exec(String(email || '')) || [])[1] || '';

    window.Sub = { DAY, GRACE, DEFAULTS, USER_DOMAIN, state, label, extend, newCode, readCode, userKey, emailFor, nextAccount, codeOf };
})();
