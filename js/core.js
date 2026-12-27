/* =====================================================================
   Core: state, embedded server bridge (Firebase), live data,
   navigation (with browser/Android back support), dialogs, notifications.
   Signing in and the subscription are in account.js.
   ===================================================================== */
const APP_VERSION = '1.0.0';
let fitRuns = 0;
const EMPTY_DATA = () => { const d = { VoidedSales: [] }; Server.TABLES.forEach(t => { d[t] = []; }); return d; };

window.CoreMixin = {
    // ---------- State ----------
    version: APP_VERSION,
    loading: false,
    loadingCount: 0,
    isLoggedIn: false,
    localMode: !!window.LOCAL_MODE,                          // the database lives on this device (no cloud project yet)
    isOnline: !!window.LOCAL_MODE || navigator.onLine,
    pendingSync: false,     // local writes not yet uploaded (offline)
    user: { username: '', role: '' },
    currentStore: U.memGet('store') || 'الرئيسي',
    data: EMPTY_DATA(),
    emptyData: EMPTY_DATA,
    dataVersion: 0,
    lastSync: null,
    shopCash: 0,
    notifications: [],
    _notifSeq: 0,

    // navigation: { screen: 'home'|'app'|'pos', app, stack: [{kind:'action'|'form', ...}] }
    nav: { screen: 'home', app: null, stack: [] },
    dialog: null,          // name of the open dialog (single slot)
    confirmState: { message: '', onConfirm: null, danger: true },
    userMenuOpen: false,
    payMore: false,
    editTotal: false,
    totalDraft: '',
    navMoreFrom: 999,
    navMoreOpen: false,
    /** Odoo-style overflow: top-bar sections that do not fit go to a "+" dropdown. */
    async fitMenus() {
        const run = ++fitRuns, before = this.navMoreFrom;
        this.navMoreFrom = 999;
        await this.$nextTick();
        // x-show reveals elements on the next animation frame: measure after it.
        await new Promise(r => document.visibilityState === 'visible' ? requestAnimationFrame(() => r()) : setTimeout(r, 0));
        if (run !== fitRuns) return;
        const box = document.querySelector('.o-navbar .o-menu-sections');
        if (!box || getComputedStyle(box).display === 'none') { this.navMoreOpen = false; return; }
        const nav = box.closest('.o-navbar'), tray = nav && nav.querySelector('.o-systray');
        if (!tray) return;
        const rtl = getComputedStyle(nav).direction === 'rtl';
        const b = box.getBoundingClientRect(), t = tray.getBoundingClientRect();
        const avail = (rtl ? b.right - t.right : t.left - b.left) - 8;
        const widths = Array.from(box.children).filter(el => el.tagName === 'BUTTON').map(el => el.getBoundingClientRect().width);
        if (widths.reduce((a, w) => a + w, 0) <= avail) { this.navMoreOpen = false; return; }
        let k = 0, acc = 0;
        while (k < widths.length && acc + widths[k] + 48 <= avail) { acc += widths[k]; k++; }
        this.navMoreFrom = Math.max(1, k);
        if (this.navMoreFrom !== before) this.navMoreOpen = false;
    },
    homeSearch: '',

    get isAdmin() { return this.user.role === 'admin'; },

    // ---------- Notifications (Odoo-style toasts) ----------
    showToast(message, type = 'success') {
        const id = ++this._notifSeq;
        this.notifications.push({ id, message, type });
        if (this.notifications.length > 4) this.notifications.shift();
        setTimeout(() => { this.notifications = this.notifications.filter(n => n.id !== id); }, type === 'error' ? 5000 : 3000);
    },
    dismissToast(id) { this.notifications = this.notifications.filter(n => n.id !== id); },

    // ---------- Dialogs (integrated with history so Android back closes them) ----------
    openDialog(name) {
        if (this.dialog === name) return;
        const replace = !!this.dialog;
        this.dialog = name;
        const state = { nav: U.clone(this.nav), dialog: name };
        replace ? history.replaceState(state, '') : history.pushState(state, '');
    },
    closeDialog() {
        if (!this.dialog) return;
        if (history.state && history.state.dialog) history.back();
        else this.dialog = null;
    },
    showConfirm(message, callback, danger = true) {
        this.confirmState = { message, onConfirm: callback, danger };
        this.openDialog('confirm');
    },
    executeConfirm() {
        const cb = this.confirmState.onConfirm;
        // run the callback after the dialog's history entry is gone, so it may open another dialog
        if (history.state && history.state.dialog) {
            if (cb) window.addEventListener('popstate', () => setTimeout(cb, 0), { once: true });
            history.back();
        } else { this.dialog = null; if (cb) setTimeout(cb, 0); }
    },

    // ---------- Server bridge ----------
    get apiCtx() { return { user: this.user.username, store: this.currentStore, uid: this.user.uid, isAdmin: this.isAdmin }; },
    async callApi(action, dataObj = {}) {
        const busy = on => { this.loadingCount = Math.max(0, this.loadingCount + (on ? 1 : -1)); this.loading = this.loadingCount > 0; };
        busy(true);
        try {
            let payload = U.clean(dataObj);
            let res = await Server.call(action, payload, this.apiCtx);
            // the manager approves on this device: ask for the PIN, then run the same operation again
            for (let tries = 0; res && !res.success && res.approval && tries < 5; tries++) {
                busy(false);
                const pin = await this.requestPin(res.reasons || [], res.badPin ? res.error : '');
                busy(true);
                if (!pin) return { success: false, error: 'أُلغيت العملية: لم تتم موافقة المدير', cancelled: true };
                payload = Object.assign({}, payload, { approvalPin: pin });
                res = await Server.call(action, payload, this.apiCtx);
            }
            if (res && res.success && res.queued) {
                this.showToast('تم الحفظ على هذا الجهاز وسيُرفع تلقائياً عند عودة الاتصال', 'warning');
                this.logOffline(action, res);
            }
            return res;
        } catch (e) {
            return { success: false, error: Server.errMsg(e) };
        } finally {
            busy(false);
        }
    },
    /** Run a write, toast. Returns true on success. */
    async apiWrite(action, payload, okMsg, errMsg) {
        const res = await this.callApi(action, payload);
        if (res && res.success) { this.showToast(okMsg); return true; }
        this.showToast((res && res.error) || errMsg || 'حدث خطأ غير متوقع', 'error');
        return false;
    },

    // ---------- Data (live: pushed by the server listeners) ----------
    onServerData(ev) {
        const t = Object.assign(EMPTY_DATA(), ev.tables);
        // voided invoices (and their installment contracts) are kept apart: no report or balance counts them
        t.VoidedSales = t.Sales.filter(s => s.Voided);
        if (t.VoidedSales.length) t.Sales = t.Sales.filter(s => !s.Voided);
        if (t.Installments.some(c => c.Voided)) t.Installments = t.Installments.filter(c => !c.Voided);
        // entries undone from the day book stay in the database only
        ['Expenses', 'CustPayments', 'SupplierPayments', 'ScrapIn', 'CustDebts'].forEach(k => { if (t[k].some(r => r.Cancelled)) t[k] = t[k].filter(r => !r.Cancelled); });
        this.data = t;
        this.shopCash = this.cashOf(this.currentStore);
        this.pendingSync = ev.pending;
        this._watchCloud(ev.offline);
        this.dataVersion++;
        if (ev.loaded && !ev.offline) this.lastSync = new Date();
        if (this.loadingData && ev.loaded) { this.loadingData = false; this.loadingCount = Math.max(0, this.loadingCount - 1); this.loading = this.loadingCount > 0; }
        this._followAccount(ev);
    },
    /** The device has a connection but the database does not answer (a weak network, the day's quota is used up): said after
        a while, because every start begins from the device's own copy. */
    cloudSilent: false, _cloudTimer: 0,
    _watchCloud(off) {
        if (!off) { clearTimeout(this._cloudTimer); this._cloudTimer = 0; this.cloudSilent = false; return; }
        if (!this._cloudTimer && !this.localMode) this._cloudTimer = setTimeout(() => { this.cloudSilent = true; }, 20000);
    },
    /** Cash drawer of a store (the main store keeps the historical Shop_Cash key). */
    cashKey(store) { return (!store || store === 'الرئيسي') ? 'Shop_Cash' : 'Shop_Cash|' + store; },
    cashOf(store) { const k = this.cashKey(store); const r = (this.data.Settings || []).find(s => s.Key === k); return r ? Number(r.Value || 0) : 0; },
    get cashByStore() { return (this.data.Settings || []).filter(s => /^Shop_Cash/.test(s.Key)).map(s => ({ store: s.Key === 'Shop_Cash' ? 'الرئيسي' : s.Key.slice(10), value: Number(s.Value || 0) })); },
    get totalCash() { return this.cashByStore.reduce((t, x) => t + x.value, 0); },
    loadingData: false,
    startLiveData() {
        this.loadingData = true; this.loadingCount++; this.loading = true;
        let warned = false;
        if (!this.localMode && this.isOnline) Server.checkClock();
        Server.startSync(this.isAdmin, ev => this.onServerData(ev), (table, err, msg) => {
            if (table === 'account') return this._kick(msg);
            if (this.loadingData) { this.loadingData = false; this.loadingCount = Math.max(0, this.loadingCount - 1); this.loading = this.loadingCount > 0; }
            if (!warned) { warned = true; this.showToast('تعذر تحميل البيانات: ' + msg, 'error'); }
        }, this.user.uid);
    },
    /** Data is live; this only refreshes the "last sync" mark (kept for the refresh buttons). */
    fetchData() { if (this.isOnline && !this.pendingSync) this.lastSync = new Date(); },

    // ---------- Start ----------
    initCore() {
        this.applyTheme();
        if (!this.localMode) window.addEventListener('online', () => { this.isOnline = true; Server.checkClock(); this.showToast('عاد الاتصال — تتم المزامنة تلقائياً'); });
        if (!this.localMode) window.addEventListener('offline', () => { this.isOnline = false; this.showToast('أنت الآن في وضع عدم الاتصال — العمليات تُحفظ على الجهاز', 'warning'); });
        window.addEventListener('popstate', (e) => this.onPopState(e));
        this.$watch('currentStore', v => { U.memSet('store', v); this.shopCash = this.cashOf(v); });
        Server.onLateError = msg => this.showToast('لم تُحفظ عملية على الخادم: ' + msg, 'error');

        this.initAccount();
    },

    // ---------- Navigation ----------
    _pushNav(nav, replace = false) {
        this.nav = nav;
        this.dialog = null;
        this.userMenuOpen = false;
        const hash = nav.screen === 'home' ? '#' : '#/' + (nav.screen === 'pos' ? 'pos' : nav.app + '/' + ((nav.stack.find(s => s.kind === 'action') || {}).action || ''));
        const state = { nav: U.clone(nav) };
        replace ? history.replaceState(state, '', hash) : history.pushState(state, '', hash);
    },
    onPopState(e) {
        const st = e.state;
        if (!st || !st.nav) { this.dialog = null; this.nav = { screen: 'home', app: null, stack: [] }; return; }
        this.dialog = st.dialog || null;
        this.nav = st.nav;
        this.syncFormDraft();
    },
    restoreFromHash() {
        const m = location.hash.match(/^#\/([^/]+)(?:\/(.+))?$/);
        if (m && m[1] === 'pos') { this.openPos(true); return; }
        if (m && this.appById(m[1])) { this.openApp(m[1], m[2], true); return; }
        history.replaceState({ nav: U.clone(this.nav) }, '', '#');
    },
    goHome() { this._pushNav({ screen: 'home', app: null, stack: [] }); },
    openApp(appId, actionId, replace = false) {
        const app = this.appById(appId);
        if (!app) return;
        if (!this.appAllowed(app)) return this.showToast(app.feature && !this.feat(app.feature) ? 'هذا التطبيق موقوف من الإعدادات › الخصائص' : 'هذا التطبيق غير متاح لصلاحيتك', 'error');
        if (app.id === 'pos') return this.openPos(replace);
        const menus = this.appMenus(app);
        const menu = app.menus.find(m => m.action === actionId);
        if (menu && !menus.includes(menu)) actionId = null;
        const act = (actionId && this.actions[actionId]) ? actionId : (menus[0] || app.menus[0]).action;
        this._pushNav({ screen: 'app', app: appId, stack: [this._actionEntry(act)] }, replace);
    },
    _actionEntry(actionId, extra = {}) {
        const a = this.actions[actionId];
        return Object.assign({ kind: 'action', action: actionId, title: a ? a.title : '' }, extra);
    },
    /** Switch top-level menu inside the current app (resets breadcrumbs, like Odoo). */
    doAction(actionId, opts = {}) {
        const a = this.actions[actionId];
        if (!a) return;
        const appId = a.app || this.nav.app;
        if (opts.filters || opts.groupBy || opts.query) {
            const st = this.searchState(actionId);
            if (opts.filters) st.filters = [...opts.filters];
            if (opts.groupBy !== undefined) st.groupBy = opts.groupBy ? [opts.groupBy] : [];
            if (opts.query !== undefined) st.terms = opts.query ? [opts.query] : [];
            st.page = 0;
        }
        this._pushNav({ screen: 'app', app: appId, stack: [this._actionEntry(actionId)] });
    },
    /** Push a form/sub-view on top of the breadcrumb stack. */
    pushEntry(entry) {
        const stack = [...this.nav.stack, entry];
        this._pushNav({ screen: 'app', app: this.nav.app, stack });
    },
    goBreadcrumb(index) {
        const stack = this.nav.stack.slice(0, index + 1);
        this._pushNav({ screen: 'app', app: this.nav.app, stack });
    },
    goBack() {
        if (this.nav.stack.length > 1) history.back();
        else this.goHome();
    },
    get current() { return this.nav.stack[this.nav.stack.length - 1] || null; },
    get currentApp() { return this.appById(this.nav.app); },
    get breadcrumbs() {
        return this.nav.stack.map((s, i) => ({ index: i, title: s.kind === 'action' ? (this.actions[s.action] || {}).title : this.formTitle(s) }));
    },

    // ---------- Barcode scanner ----------
    scanner: null,
    _scanCallback: null,
    openScanner(callback) {
        this._scanCallback = callback;
        this.openDialog('scanner');
        this.$nextTick(() => {
            if (typeof Html5Qrcode === 'undefined') { this.showToast('مكتبة الماسح غير متاحة', 'error'); return this.closeScanner(); }
            this.scanner = new Html5Qrcode('reader');
            this.scanner.start({ facingMode: 'environment' }, { fps: 10, qrbox: { width: 250, height: 160 } },
                (text) => this.handleScanResult(text), () => { })
                .catch(() => { this.showToast('يرجى إعطاء صلاحية الكاميرا للمتصفح', 'error'); this.closeScanner(); });
        });
    },
    handleScanResult(text) {
        const cb = this._scanCallback;
        this.closeScanner();
        if (cb) cb(text);
        this.showToast('تم المسح بنجاح');
    },
    closeScanner() {
        const s = this.scanner;
        this.scanner = null;
        if (s) s.stop().then(() => s.clear()).catch(() => { });
        if (this.dialog === 'scanner') this.closeDialog();
    }
};
