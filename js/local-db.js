/* =====================================================================
   Local mode: the program works on one device without any cloud project.
   - Offers the part of the Firebase SDK that server.js uses (Auth +
     Firestore: live listeners, atomic batches, transactions, increments),
     stored in the browser's IndexedDB. server.js does not know the difference.
   - Installed only when no Firebase project is configured. With a project
     the real SDK is used, and LocalDB is still there to read what was
     recorded on this device before, so it can be moved to the cloud.
   - Several tabs share the same data: every write is one IndexedDB
     transaction and is announced to the other tabs.
   Load order: firebase SDK → firebase-config → local-db → server.
   ===================================================================== */
(function () {
    'use strict';
    const DB_NAME = 'wsh-db', CFG_KEY = 'wsh_fb_config', UID_KEY = 'wsh_local_uid', TRIES_KEY = 'wsh_auth_tries';

    // ------------------------------------------------------------------ which database?
    const readJson = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
    const validConfig = c => !!(c && typeof c === 'object' && /^[a-z0-9-]{4,40}$/.test(String(c.projectId || '')) && String(c.apiKey || '').length > 10);
    const fixed = validConfig(window.FIREBASE_CONFIG);      // written in js/firebase-config.js: every device uses it
    const noKey = !fixed && String((window.FIREBASE_CONFIG || {}).projectId || '');          // the project is written there, its key is not yet
    if (!fixed) { const c = readJson(CFG_KEY); window.FIREBASE_CONFIG = validConfig(c) ? c : null; }
    const cloud = !!window.FIREBASE_CONFIG;
    // another database than the last time (connected, disconnected, a new project): the session and the workshop remembered belong to that one
    try {
        const home = cloud ? String(window.FIREBASE_CONFIG.projectId) : 'local', last = localStorage.getItem('wsh_home');
        if (last !== home) { if (last) ['wsh_session', 'wsh_shop', 'wsh_unsent'].forEach(k => localStorage.removeItem(k)); localStorage.setItem('wsh_home', home); }
    } catch (e) { /* storage refused: nothing is remembered anyway */ }

    /** Accepts what the Firebase console shows (a JS object, with or without "const firebaseConfig =") or JSON. */
    function parseConfig(text) {
        const s = String(text || ''), out = {};
        ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId', 'measurementId'].forEach(k => {
            const m = s.match(new RegExp('["\']?' + k + '["\']?\\s*:\\s*["\'`]([^"\'`]+)["\'`]'));
            if (m) out[k] = m[1].trim();
        });
        return validConfig(out) ? out : null;
    }

    // ------------------------------------------------------------------ IndexedDB
    let volatile = false;                                   // the browser refuses to store: memory only
    let idbPromise = null;
    function openIdb() {
        if (!idbPromise) idbPromise = new Promise(resolve => {
            let req;
            try { req = indexedDB.open(DB_NAME, 1); } catch (e) { volatile = true; return resolve(null); }
            req.onupgradeneeded = () => {
                const d = req.result;
                if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'k' });
                if (!d.objectStoreNames.contains('auth')) d.createObjectStore('auth', { keyPath: 'email' });
            };
            req.onsuccess = () => {
                const d = req.result;
                d.onversionchange = () => { d.close(); idbPromise = null; };
                d.onclose = () => { idbPromise = null; };   // closed by the browser: opened again on the next use
                resolve(d);
            };
            req.onerror = () => { volatile = true; resolve(null); };
        });
        return idbPromise;
    }
    const reqP = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
    const err = (code, message) => Object.assign(new Error(message || code), { code });
    const copy = v => (v === null || typeof v !== 'object' ? v : Array.isArray(v) ? v.map(copy) : Object.keys(v).reduce((o, k) => { o[k] = copy(v[k]); return o; }, {}));

    // ------------------------------------------------------------------ field values
    class Op { constructor(kind, v) { this.kind = kind; this.v = v; } }
    const FieldValue = {
        increment: n => new Op('inc', Number(n) || 0),
        arrayUnion: (...a) => new Op('union', a),
        arrayRemove: (...a) => new Op('remove', a),
        delete: () => new Op('delete'),
        serverTimestamp: () => new Op('time')
    };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Op);
    /** Write src over dst the way Firestore does (merge: nested maps are merged too). */
    function assign(dst, src, merge) {
        Object.keys(src).forEach(k => {
            const v = src[k];
            if (v === undefined) return;
            if (v instanceof Op) {
                const old = dst[k];
                if (v.kind === 'inc') dst[k] = (typeof old === 'number' ? old : 0) + v.v;
                else if (v.kind === 'union') dst[k] = (Array.isArray(old) ? old : []).concat(v.v.filter(x => !(Array.isArray(old) ? old : []).some(y => same(x, y))).map(copy));
                else if (v.kind === 'remove') dst[k] = (Array.isArray(old) ? old : []).filter(x => !v.v.some(y => same(x, y)));
                else if (v.kind === 'time') dst[k] = new Date().toISOString();
                else delete dst[k];
            } else if (isMap(v)) dst[k] = assign(merge && isMap(dst[k]) ? dst[k] : {}, v, merge);
            else dst[k] = copy(v);
        });
        return dst;
    }

    // ------------------------------------------------------------------ store
    const mem = new Map();                                  // collection path (Shops, Shops/123456/Records...) → Map(id → data)
    const splitKey = key => { const cut = key.lastIndexOf('/'); return [key.slice(0, cut), key.slice(cut + 1)]; };
    const colOf = c => { let m = mem.get(c); if (!m) mem.set(c, m = new Map()); return m; };
    let loaded = null;
    function load() {
        if (!loaded) loaded = openIdb().then(async d => {
            if (!d) return;
            const rows = await reqP(d.transaction('docs').objectStore('docs').getAll());
            rows.forEach(r => colOf(r.c).set(r.id, r.d));
        });
        return loaded;
    }
    const watchers = new Set();                             // { col, id?, fire(changedIds) }
    function announce(changes) {
        const byCol = {};
        changes.forEach(([c, id]) => { (byCol[c] = byCol[c] || []).push(id); });
        Array.from(watchers).forEach(w => { const ids = byCol[w.col]; if (ids && (!w.id || ids.includes(w.id))) w.fire(ids); });
    }
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(DB_NAME);
    if (channel) channel.onmessage = ev => {
        const ch = ev.data && ev.data.changes;
        if (!ch || !loaded) return;
        loaded.then(() => { ch.forEach(([c, id, d]) => { if (d === null) colOf(c).delete(id); else colOf(c).set(id, d); }); announce(ch); });
    };

    /** Apply a list of writes atomically: { t: 'set'|'update'|'delete', c, id, d, merge }. */
    async function write(ops) {
        await load();
        const keys = Array.from(new Set(ops.map(o => o.c + '/' + o.id)));
        const apply = current => {
            const draft = new Map(current);
            ops.forEach(o => {
                const k = o.c + '/' + o.id, old = draft.get(k);
                if (o.t === 'delete') { draft.set(k, undefined); return; }
                if (o.t === 'update' && !old) throw err('not-found', 'المستند غير موجود');
                draft.set(k, assign(o.t === 'update' || o.merge ? copy(old || {}) : {}, o.d, o.merge));
            });
            return draft;
        };
        let result;
        const d = await openIdb();
        if (!d) {
            result = apply(new Map(ops.map(o => [o.c + '/' + o.id, colOf(o.c).get(o.id)])));
        } else {
            result = await new Promise((ok, no) => {
                const tx = d.transaction('docs', 'readwrite'), st = tx.objectStore('docs');
                const current = new Map(); let out = null, failure = null, left = keys.length;
                tx.oncomplete = () => ok(out);
                tx.onerror = tx.onabort = () => no(failure || (tx.error && tx.error.name === 'QuotaExceededError' ? err('resource-exhausted', 'مساحة التخزين على الجهاز ممتلئة') : tx.error) || err('unavailable'));
                keys.forEach(k => {
                    const g = st.get(k);
                    g.onsuccess = () => {
                        current.set(k, g.result ? g.result.d : undefined);
                        if (--left) return;
                        try {
                            out = apply(current);
                            out.forEach((v, key) => {
                                const [c, id] = splitKey(key);
                                if (v === undefined) st.delete(key); else st.put({ k: key, c, id, d: v });
                            });
                        } catch (e) { failure = e; tx.abort(); }
                    };
                });
            });
        }
        const changes = [];
        result.forEach((v, key) => {
            const [c, id] = splitKey(key);
            if (v === undefined) colOf(c).delete(id); else colOf(c).set(id, v);
            changes.push([c, id, v === undefined ? null : v]);
        });
        if (channel) channel.postMessage({ changes });
        announce(changes);
    }

    // ------------------------------------------------------------------ Firestore interface
    const META = { hasPendingWrites: false, fromCache: false };
    const autoId = () => Array.from(crypto.getRandomValues(new Uint8Array(20)), b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]).join('');
    const docSnap = (id, d) => ({ id, exists: d !== undefined, metadata: META, data: () => (d === undefined ? undefined : copy(d)), get: f => (d === undefined ? undefined : copy(d[f])) });

    class DocRef {
        constructor(col, id) { this.col = col; this.id = id; this.path = col + '/' + id; }
        collection(name) { return new Collection(this.path + '/' + name); }
        async get() { await load(); return docSnap(this.id, colOf(this.col).get(this.id)); }
        set(d, o) { return write([{ t: 'set', c: this.col, id: this.id, d, merge: !!(o && o.merge) }]); }
        update(d) { return write([{ t: 'update', c: this.col, id: this.id, d }]); }
        delete() { return write([{ t: 'delete', c: this.col, id: this.id }]); }
        onSnapshot(a, b, c) {
            const cb = typeof a === 'function' ? a : b, onErr = typeof a === 'function' ? b : c;
            const w = { col: this.col, id: this.id, fire: () => cb(docSnap(this.id, colOf(this.col).get(this.id))) };
            let live = true;
            load().then(() => { if (live) { watchers.add(w); w.fire(); } }).catch(e => onErr && onErr(e));
            return () => { live = false; watchers.delete(w); };
        }
    }
    class Query {
        constructor(col, q) { this.col = col; this.q = q || { where: [], order: null, limit: 0 }; }
        _with(p) { return new Query(this.col, Object.assign({}, this.q, p)); }
        where(f, op, v) { return this._with({ where: this.q.where.concat([[f, op, v]]) }); }
        orderBy(f, dir) { return this._with({ order: [f, dir === 'desc' ? -1 : 1] }); }
        limit(n) { return this._with({ limit: n }); }
        _fits(d) {
            const test = (x, op, v) => (op === '==' ? x === v : op === '>=' ? x >= v : op === '<=' ? x <= v : op === '>' ? x > v : op === '<' ? x < v : op === '!=' ? x !== v : op === 'in' ? v.includes(x) : false);
            return this.q.where.every(([f, op, v]) => test(d[f], op, v));
        }
        _rows() {
            let rows = Array.from(colOf(this.col).entries()).filter(([, d]) => this._fits(d));
            rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            if (this.q.order) { const [f, s] = this.q.order; rows = rows.filter(([, d]) => d[f] !== undefined).sort((a, b) => (a[1][f] < b[1][f] ? -s : a[1][f] > b[1][f] ? s : 0)); }
            return this.q.limit ? rows.slice(0, this.q.limit) : rows;
        }
        /** changed: ids written just now (none: everything is new to the listener). */
        _snap(changed) {
            let docs = null;
            const all = () => docs || (docs = this._rows().map(([id, d]) => docSnap(id, d)));
            const change = id => { const d = colOf(this.col).get(id), here = d !== undefined && this._fits(d); return { type: here ? 'modified' : 'removed', doc: docSnap(id, here ? d : undefined) }; };
            return {
                get docs() { return all(); }, get size() { return all().length; }, get empty() { return !all().length; }, metadata: META,
                docChanges: () => (changed ? changed.map(change) : all().map(doc => ({ type: 'added', doc }))), forEach: fn => all().forEach(fn)
            };
        }
        async get() { await load(); return this._snap(); }
        onSnapshot(a, b, c) {
            const cb = typeof a === 'function' ? a : b, onErr = typeof a === 'function' ? b : c;
            const w = { col: this.col, fire: ids => cb(this._snap(ids)) };
            let live = true;
            load().then(() => { if (live) { watchers.add(w); w.fire(); } }).catch(e => onErr && onErr(e));
            return () => { live = false; watchers.delete(w); };
        }
    }
    class Collection extends Query {
        doc(id) { return new DocRef(this.col, id === undefined ? autoId() : String(id)); }
        async add(d) { const r = this.doc(); await r.set(d); return r; }
    }
    /** Transactions of all tabs run one after the other. */
    let queue = Promise.resolve();
    function exclusive(fn) {
        if (navigator.locks && navigator.locks.request) return navigator.locks.request('wsh-db-tx', fn);
        const p = queue.then(fn, fn);
        queue = p.catch(() => { });
        return p;
    }
    const firestoreApi = {
        settings() { }, useEmulator() { }, enablePersistence: () => Promise.resolve(), waitForPendingWrites: () => Promise.resolve(),
        collection: c => new Collection(c),
        batch() {
            const ops = [];
            return {
                set(r, d, o) { ops.push({ t: 'set', c: r.col, id: r.id, d, merge: !!(o && o.merge) }); return this; },
                update(r, d) { ops.push({ t: 'update', c: r.col, id: r.id, d }); return this; },
                delete(r) { ops.push({ t: 'delete', c: r.col, id: r.id }); return this; },
                commit: () => (ops.length ? write(ops) : Promise.resolve())
            };
        },
        runTransaction: fn => exclusive(async () => {
            await load();
            const ops = [], d = await openIdb();
            const res = await fn({
                /* read from the database itself: another tab may have written a moment ago */
                get: async r => {
                    if (!d) return docSnap(r.id, colOf(r.col).get(r.id));
                    const row = await reqP(d.transaction('docs').objectStore('docs').get(r.path));
                    return docSnap(r.id, row ? row.d : undefined);
                },
                set(r, v, o) { ops.push({ t: 'set', c: r.col, id: r.id, d: v, merge: !!(o && o.merge) }); },
                update(r, v) { ops.push({ t: 'update', c: r.col, id: r.id, d: v }); },
                delete(r) { ops.push({ t: 'delete', c: r.col, id: r.id }); }
            });
            if (ops.length) await write(ops);
            return res;
        })
    };

    // ------------------------------------------------------------------ passwords
    const hex = buf => Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
    /** SHA-256 for pages opened without https, where the browser hides its own implementation. */
    function sha256(bytes) {
        const K = [], H = []; let n = 0;
        for (let c = 2; n < 64; c++) {
            let prime = true;
            for (let f = 2; f * f <= c; f++) if (c % f === 0) { prime = false; break; }
            if (!prime) continue;
            const frac = x => ((x - Math.floor(x)) * 4294967296) | 0;
            if (n < 8) H[n] = frac(Math.pow(c, 1 / 2));
            K[n++] = frac(Math.pow(c, 1 / 3));
        }
        const len = bytes.length, total = ((len + 9 + 63) >> 6) << 6, m = new Uint8Array(total), v = new DataView(m.buffer);
        m.set(bytes); m[len] = 0x80;
        v.setUint32(total - 8, Math.floor(len / 536870912)); v.setUint32(total - 4, (len << 3) >>> 0);
        const w = new Int32Array(64), rot = (x, k) => (x >>> k) | (x << (32 - k));
        for (let p = 0; p < total; p += 64) {
            for (let i = 0; i < 16; i++) w[i] = v.getInt32(p + i * 4);
            for (let i = 16; i < 64; i++) {
                const a = w[i - 15], b = w[i - 2];
                w[i] = (w[i - 16] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + w[i - 7] + (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10))) | 0;
            }
            let [a, b, c, d, e, f, g, h] = H;
            for (let i = 0; i < 64; i++) {
                const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
                const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
                h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
            }
            [a, b, c, d, e, f, g, h].forEach((x, i) => { H[i] = (H[i] + x) | 0; });
        }
        const out = new DataView(new ArrayBuffer(32));
        H.forEach((x, i) => out.setInt32(i * 4, x));
        return new Uint8Array(out.buffer);
    }
    const utf8 = s => new TextEncoder().encode(s);
    async function hash(password, salt, algo) {
        if (algo === 'pbkdf2') {
            const key = await crypto.subtle.importKey('raw', utf8(password), 'PBKDF2', false, ['deriveBits']);
            return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: utf8(salt), iterations: 150000 }, key, 256));
        }
        let h = sha256(utf8(salt + '\u0000' + password));
        for (let i = 0; i < 4000; i++) h = sha256(h);
        return hex(h);
    }
    const algoNow = () => (window.crypto && crypto.subtle ? 'pbkdf2' : 'sha256');

    const memAuth = new Map();
    async function authGet(email) {
        const d = await openIdb();
        return d ? reqP(d.transaction('auth').objectStore('auth').get(email)) : memAuth.get(email);
    }
    async function authPut(rec) {
        const d = await openIdb();
        if (!d) { memAuth.set(rec.email, rec); return; }
        await reqP(d.transaction('auth', 'readwrite').objectStore('auth').put(rec));
    }
    async function authDrop(email) {
        const d = await openIdb();
        if (d) await reqP(d.transaction('auth', 'readwrite').objectStore('auth').delete(email)); else memAuth.delete(email);
    }
    async function authByUid(uid) {
        const d = await openIdb();
        const all = d ? await reqP(d.transaction('auth').objectStore('auth').getAll()) : Array.from(memAuth.values());
        return all.find(u => u.uid === uid) || null;
    }
    /** After 6 wrong passwords in a row the account waits a minute (reloading the page does not reset it). */
    function tries(email, wrong) {
        const all = readJson(TRIES_KEY) || {}, r = all[email] || { n: 0, t: 0 };
        if (wrong === undefined) return r.n >= 6 && Date.now() - r.t < 60000;
        if (wrong) all[email] = { n: Date.now() - r.t > 600000 ? 1 : r.n + 1, t: Date.now() }; else delete all[email];
        localStorage.setItem(TRIES_KEY, JSON.stringify(all));
        return false;
    }

    class LocalAuth {
        /** key: where the signed-in user is remembered ('' = forgotten with the page). */
        constructor(key) {
            this.key = key; this.currentUser = null; this.subs = new Set();
            this.ready = (async () => {
                const uid = key && localStorage.getItem(key);
                const rec = uid ? await authByUid(uid) : null;
                if (rec && !this.currentUser) this.currentUser = this._user(rec);
            })();
        }
        _user(rec) {
            const self = this;
            return {
                uid: rec.uid, email: rec.email,
                async updatePassword(pw) {
                    if (String(pw).length < 6) throw err('auth/weak-password');
                    const cur = await authGet(rec.email), algo = algoNow(), salt = autoId();
                    await authPut(Object.assign({}, cur, { algo, salt, hash: await hash(String(pw), salt, algo) }));
                },
                async reauthenticateWithCredential(c) { await self._check(c.email, c.password); },
                async delete() { await authDrop(rec.email); self._set(null); }
            };
        }
        async _check(email, password) {
            if (tries(email)) throw err('auth/too-many-requests');
            const rec = await authGet(email);
            if (!rec || (await hash(String(password), rec.salt, rec.algo)) !== rec.hash) { tries(email, true); throw err('auth/invalid-credential'); }
            tries(email, false);
            return rec;
        }
        _set(user) {
            this.currentUser = user;
            if (this.key) { if (user) localStorage.setItem(this.key, user.uid); else localStorage.removeItem(this.key); }
            this.subs.forEach(f => f(user));
        }
        useEmulator() { }
        async setPersistence() { }
        onAuthStateChanged(cb) {
            let live = true;
            this.ready.then(() => { if (!live) return; this.subs.add(cb); cb(this.currentUser); });
            return () => { live = false; this.subs.delete(cb); };
        }
        async signInWithEmailAndPassword(email, password) {
            const rec = await this._check(String(email).toLowerCase(), password);
            this._set(this._user(rec));
            return { user: this.currentUser };
        }
        async createUserWithEmailAndPassword(email, password) {
            const e = String(email).toLowerCase();
            if (String(password).length < 6) throw err('auth/weak-password');
            if (await authGet(e)) throw err('auth/email-already-in-use');
            const algo = algoNow(), salt = autoId();
            const rec = { email: e, uid: autoId(), algo, salt, hash: await hash(String(password), salt, algo), created: new Date().toISOString() };
            await authPut(rec);
            this._set(this._user(rec));
            return { user: this.currentUser };
        }
        async signOut() { this._set(null); }
        async sendPasswordResetEmail() { throw err('unavailable', 'إرسال البريد يحتاج قاعدة البيانات السحابية'); }
    }

    // ------------------------------------------------------------------ window.firebase replacement
    function install() {
        const apps = [];
        const makeApp = name => {
            const a = { name, _auth: null, auth() { return (this._auth = this._auth || new LocalAuth(name === '[DEFAULT]' ? UID_KEY : name === 'platform' ? UID_KEY + '_platform' : '')); }, firestore: () => firestoreApi };
            apps.push(a);
            return a;
        };
        const main = () => apps.find(a => a.name === '[DEFAULT]') || makeApp('[DEFAULT]');
        const auth = () => main().auth();
        auth.Auth = { Persistence: { NONE: 'none', LOCAL: 'local', SESSION: 'session' } };
        auth.EmailAuthProvider = { credential: (email, password) => ({ email, password }) };
        const firestore = () => firestoreApi;
        firestore.FieldValue = FieldValue;
        firestore.CACHE_SIZE_UNLIMITED = -1;
        window.firebase = { apps, initializeApp: (cfg, name) => makeApp(name || '[DEFAULT]'), app: () => main(), auth, firestore };
        // ask the browser not to clear the data when the device runs out of space
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => { });
    }

    window.LocalDB = {
        cloud, fixed, noKey, parseConfig,
        get volatile() { return volatile; },
        /** Connect this device to a Firebase project (null: back to local mode). The page must be reloaded. */
        setConfig(c) { if (c) localStorage.setItem(CFG_KEY, JSON.stringify(c)); else localStorage.removeItem(CFG_KEY); },
        /** Workshops recorded on this device by local mode. count: their records; work: those that are more than what every new
            workshop starts with. */
        async shops() {
            await load();
            return Array.from(colOf('Shops').entries()).map(([code, d]) => {
                const all = colOf('Shops/' + code + '/Records'); let work = 0;
                all.forEach((r, id) => { const t = id.split('~')[0]; if (!['Config', 'Settings', 'Counters'].includes(t) && !(t === 'Inventory' && ['service', 'scrap'].includes(r.Kind))) work++; });
                return { code, name: String(d.Name || ''), phone: String(d.Phone || ''), owner: String(d.Owner || ''), count: all.size, work };
            });
        },
        /** Those with something recorded that was not moved to the cloud yet, the largest first. */
        async waiting() { return (await LocalDB.shops()).filter(s => s.work && !localStorage.getItem('wsh_moved_' + s.code)).sort((a, b) => b.work - a.work); },
        /** Records of one of them, in the format of a backup file. */
        async exportData(code) {
            await load();
            const tables = {}, base = 'Shops/' + code + '/'; let count = 0;
            const add = (t, id, d) => { const r = Object.assign({ _id: id }, copy(d)); delete r.U_; (tables[t] = tables[t] || []).push(r); count++; };
            ['Records', 'Private'].forEach(c => colOf(base + c).forEach((d, id) => { const cut = id.indexOf('~'); add(id.slice(0, cut), id.slice(cut + 1), d); }));
            colOf(base + 'Attachments').forEach((d, id) => add('Attachments', id, d));
            return { app: 'workshop-erp', format: 1, exported: new Date().toISOString(), projectId: 'local', shop: code, count, tables };
        }
    };
    window.LOCAL_MODE = !cloud;
    if (!cloud) install();
})();
