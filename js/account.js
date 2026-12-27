/* =====================================================================
   The workshop's account: signing in with its code, registering a new
   workshop, the session kept on this device (the program opens at once,
   with or without a connection), the code and link given to the staff,
   and the subscription (state, warning line, renewal request).
   ===================================================================== */
(function () {
    const blank = () => ({ shop: '', phone: '', username: '', password: '', password2: '', cash: '' });
    /** A word left for the page before it was reloaded. */
    const once = k => { try { const v = sessionStorage.getItem(k) || ''; sessionStorage.removeItem(k); return v; } catch (e) { return ''; } };
    const leave = (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) { /* private window: the message is lost, nothing else */ } };
    /** "today", "tomorrow", "in 5 days": days as counted by Sub.state. */
    const inDays = n => (n <= 1 ? 'اليوم' : n === 2 ? 'بكرة' : 'بعد ' + U.int(n - 1) + (n - 1 > 10 ? ' يوم' : ' أيام'));

    window.AccountMixin = {
        // ---------- State ----------
        authReady: false,
        /** The card shown before signing in: login | signup | cloud (connect a database). */
        gate: 'login', gateNote: '', gateUnsent: null, gateMove: false,
        loginForm: { shop: '', username: '', password: '' },
        /** The workshop remembered on this device: { code, name }. */
        knownShop: null,
        signForm: blank(),
        /** What the platform owner set: trial days, plans and prices, support phone. */
        plat: Object.assign({}, Sub.DEFAULTS),
        /** The workshop's own record: code, name, subscription. */
        shopRec: null,
        _signing: false, _liveStarted: false, _seedTried: false,

        // ---------- Start ----------
        initAccount() {
            const saved = U.parseJSON(localStorage.getItem('wsh_session'), null);
            this.gateNote = once('wsh_notice');
            this.gateUnsent = U.parseJSON(localStorage.getItem('wsh_unsent'), null);
            this.readLink();
            // go on with the last session while Firebase restores the sign-in (which works without a connection too)
            if (saved && saved.username && saved.uid && saved.shop) { this.user = saved; this.isLoggedIn = true; Server.resume(saved.shop); this.restoreFromHash(); }
            else this.openGate();
            Server.onAuth(u => this._onAuth(u));
        },
        /** ?shop=123456 : the link sent to the staff. ?signup : the link sent to a new customer. */
        readLink() {
            const q = new URLSearchParams(location.search), code = Sub.readCode(q.get('shop')), mine = U.shopNow();
            this.knownShop = mine ? { code: mine, name: U.memGet('name') || '' } : null;
            this.loginForm = { shop: mine, username: (mine && U.memGet('user')) || '', password: '' };
            if (code.length === 6 && code !== mine) { this.knownShop = null; this.loginForm = { shop: code, username: '', password: '' }; }
            if (q.has('signup')) this.gate = 'signup';
        },
        async openGate(name) {
            if (name) this.gate = name;
            else if (this.localMode && window.LocalDB) {
                const l = await LocalDB.shops().catch(() => []);
                if (!l.length) this.gate = 'signup';                            // nothing on this device yet
                else if (!this.loginForm.shop) this.loginForm.shop = l[l.length - 1].code;
            } else if (!this.localMode && !this.loginForm.shop && window.LocalDB) {
                // tried on this device before the database was connected: an account for the same workshop, then its records are moved
                const s = (await LocalDB.waiting().catch(() => []))[0];
                if (s && !this.isLoggedIn) { this.gate = 'signup'; this.gateMove = true; Object.assign(this.signForm, { shop: s.name, phone: s.phone, username: s.owner }); }
            }
            if (this.gate !== 'cloud') this.loadPlatform();
        },
        async loadPlatform() { try { this.plat = await Server.platform(); } catch (e) { /* the defaults */ } },
        async _onAuth(u) {
            if (this._signing) return;                                          // login() and submitSignup() go on by themselves
            if (!u) {
                if (this.isLoggedIn) this._endSession();
                this.authReady = true;
                return;
            }
            if (this.isLoggedIn && this.user.uid === u.uid) { this.authReady = true; this._beginSession(this.user); return; }
            let s = null;
            try { s = await Server.currentSession(); } catch (e) { s = null; }
            this.authReady = true;
            if (s && s.active) this._beginSession(s);
            else if (s) this._kick(s.why || 'هذا الحساب موقوف، راجع المدير');
            else if (this.isLoggedIn) this._endSession();
        },

        // ---------- Session ----------
        _beginSession(u) {
            const before = U.shopNow();
            this.user = { username: u.username, role: u.role, store: u.store, uid: u.uid, shop: u.shop };
            localStorage.setItem('wsh_session', JSON.stringify(this.user));
            localStorage.setItem('wsh_shop', u.shop);
            U.memSet('user', u.username);
            if (before && before !== u.shop) { location.replace(location.pathname); return; }     // what the screens remember belongs to the other workshop
            if (!U.memGet('store') && u.store) this.currentStore = u.store;
            const x = this.gateUnsent;
            if (x && x.shop === u.shop && x.uid === u.uid) { localStorage.removeItem('wsh_unsent'); this.gateUnsent = null; }
            this.isLoggedIn = true;
            if (this._liveStarted) return;
            this._liveStarted = true;
            this.startLiveData();
            if (location.search) history.replaceState(history.state, '', location.pathname + location.hash);
            const w = once('wsh_welcome');
            if (w) this.$nextTick(() => this.openWelcome({ fresh: true }));
        },
        _endSession() {
            Server.stopSync();
            this._liveStarted = false;
            localStorage.removeItem('wsh_session');
            this.isLoggedIn = false;
            this.user = { username: '', role: '' };
            this.shopRec = null;
            this.data = this.emptyData();
            this.openGate('login');
        },
        /** The session cannot go on: back to the sign-in card with the reason. */
        async _kick(why) {
            leave('wsh_notice', why);
            await Server.logout().catch(() => { });
            this._endSession();
            location.hash = ''; location.reload();
        },
        /** Called with every change of the data: the user's own record and the workshop's may have changed. */
        _followAccount(ev) {
            if (ev.shop) {
                const was = this.shopRec;
                this.shopRec = ev.shop;
                if (was && was.Paid_Until !== ev.shop.Paid_Until && this.subData.loaded) this.loadSubscription();        // renewed while its screen is open
                if (ev.shop.Name && ev.shop.Name !== U.memGet('name')) U.memSet('name', ev.shop.Name);
            }
            const me = ev.tables.Users.find(u => u._id === this.user.uid);
            if (me) {
                if (me.Active === false) return this._kick(me.Replaced ? 'كلمة المرور اتغيرت: ادخل بالجديدة اللي المدير حددها' : 'هذا الحساب موقوف، راجع المدير');
                const role = me.Role === 'admin' ? 'admin' : 'worker';
                if (role !== this.user.role) {                                  // other tables to follow: start again
                    localStorage.setItem('wsh_session', JSON.stringify(Object.assign({}, this.user, { role })));
                    location.reload(); return;
                }
            }
            if (ev.loaded && !ev.offline && this.isAdmin && !this._seedTried && this.sub.state !== 'suspended') { this._seedTried = true; Server.repairSeed(this.apiCtx); }
        },
        _busy(on) { this.loadingCount = Math.max(0, this.loadingCount + (on ? 1 : -1)); this.loading = this.loadingCount > 0; },
        async login() {
            const f = this.loginForm;
            if (Sub.readCode(f.shop).length !== 6) { this.knownShop = null; return this.showToast('اكتب كود الورشة (6 أرقام)', 'error'); }
            if (!f.username || !f.password) return this.showToast('اكتب اسم المستخدم وكلمة المرور', 'error');
            this._signing = true; this._busy(true);
            const res = await Server.login(f).catch(e => ({ success: false, error: Server.errMsg(e) }));
            this._busy(false); this._signing = false;
            if (!res.success) return this.showToast(res.error || 'بيانات غير صحيحة', 'error');
            f.password = ''; this.gateNote = '';
            this._beginSession(res.user);
            this.showToast('أهلاً ' + res.user.username);
        },
        async submitSignup() {
            const f = this.signForm;
            if (f.password !== f.password2) return this.showToast('كلمتا المرور غير متطابقتين', 'error');
            this._signing = true; this._busy(true);
            const res = await Server.signUp(f).catch(e => ({ success: false, error: Server.errMsg(e) }));
            this._busy(false); this._signing = false;
            if (!res.success) return this.showToast(res.error || 'تعذر فتح الحساب', 'error');
            this.signForm = blank();
            leave('wsh_welcome', res.code);
            this._beginSession(res.user);
        },
        async logout() {
            const busy = await Server.unsentNow(), again = this.isOnline ? '' : ' أنت من غير إنترنت، والدخول تاني محتاج اتصال.';
            this.showConfirm(busy ? 'فيه عمليات متسجلة على الجهاز ده لسه ما اترفعتش. لو خرجت هتفضل محفوظة هنا وتترفع لما تدخل بنفس الحساب من نفس الجهاز.' + again + ' تخرج برضه؟' : again ? 'تسجيل الخروج؟' + again : 'تسجيل الخروج؟', async () => {
                if (busy) localStorage.setItem('wsh_unsent', JSON.stringify({ shop: this.user.shop, uid: this.user.uid, username: this.user.username }));
                await Server.logout();
                this._endSession();
                location.hash = ''; location.reload();
            }, busy || !!again);
        },
        /** For a device that leaves the workshop: sign out and clear the copy of the data kept here. */
        async leaveDevice() {
            if (await Server.unsentNow()) return this.showToast('فيه عمليات لسه ما اترفعتش: وصّل الجهاز بالإنترنت الأول', 'error');
            this.showConfirm('الخروج ومسح نسخة البيانات من الجهاز ده؟ البيانات على السحابة وعلى باقي الأجهزة زي ما هي.', async () => {
                await Server.logout({ wipe: true });
                this._endSession();
                ['wsh_shop', 'wsh_unsent'].forEach(k => localStorage.removeItem(k));
                location.hash = ''; location.reload();
            });
        },
        pwForm: { current: '', next: '', next2: '' },
        openPasswordDialog() { this.pwForm = { current: '', next: '', next2: '' }; this.userMenuOpen = false; this.openDialog('password'); },
        async submitPassword() {
            const f = this.pwForm;
            if (f.next !== f.next2) return this.showToast('كلمتا المرور غير متطابقتين', 'error');
            const res = await this.callApi('changePassword', { current: f.current, next: f.next });
            if (res && res.success) { this.closeDialog(); this.showToast('تم تغيير كلمة المرور'); }
            else this.showToast((res && res.error) || 'تعذر تغيير كلمة المرور', 'error');
        },

        // ---------- The code and link of the workshop ----------
        /** The dialog with what somebody needs to sign in: after registering, after adding a user, or from the settings. */
        welcome: { fresh: false, username: '' },
        openWelcome(o) { this.welcome = Object.assign({ fresh: false, username: this.user.username }, o); this.openDialog('welcome'); },
        get shopCode() { return this.user.shop || ''; },
        get shopLink() { return this.publicBase + '?shop=' + this.shopCode; },
        loginText(username) { return [this.shopName, this.hasSite ? 'الرابط: ' + this.shopLink : '', 'كود الورشة: ' + this.shopCode, username ? 'اسم المستخدم: ' + username : ''].filter(Boolean).join('\n'); },
        shareLogin(username) { window.open('https://wa.me/?text=' + encodeURIComponent(this.loginText(username)), '_blank'); },

        // ---------- Subscription ----------
        get sub() { void this.clock; return Sub.state(this.shopRec, Server.now); },
        get subBadge() { return Sub.label(this.sub.state); },
        get subUntil() { return this.sub.until ? U.date(this.sub.until) : ''; },
        /** The line above the screens: the end is near, days of grace, or reading only. */
        get subNote() {
            const s = this.sub, trial = this.shopRec && this.shopRec.Status !== 'active';
            if (s.state === 'expired') return { cls: 'danger', text: (trial ? 'التجربة المجانية انتهت' : 'الاشتراك انتهى') + ' يوم ' + this.subUntil + ': ' + (this.isAdmin ? 'بياناتك محفوظة وتقدر تشوفها وتطبعها، والتسجيل واقف لحد التجديد.' : 'التسجيل واقف لحد التجديد، بلّغ صاحب الورشة.') };
            if (s.state === 'grace') return { cls: 'warning', text: (trial ? 'التجربة المجانية انتهت' : 'الاشتراك انتهى') + ' يوم ' + this.subUntil + '، والتسجيل هيقف ' + inDays(s.days + Sub.GRACE) + '.' };
            if (s.warn && s.state !== 'suspended' && this.isAdmin) return { cls: 'info', text: (trial ? 'التجربة المجانية' : 'الاشتراك') + ' هينتهي ' + inDays(s.days) + ' (' + this.subUntil + ').' };
            return null;
        },
        subForm: { plan: '', method: '', ref: '', note: '' },
        subData: { loaded: false, loading: false, request: null, payments: [] },
        planOf(id) { return (this.plat.Plans || []).find(p => p.id === id) || null; },
        async loadSubscription() {
            this.subData.loading = true;
            const [plat, bill] = await Promise.all([Server.platform(), Server.billing()]);
            this.plat = plat;
            this.subData = { loaded: true, loading: false, request: bill.request, payments: bill.payments };
            if (!this.planOf(this.subForm.plan)) this.subForm.plan = (this.planOf((this.shopRec || {}).Plan) || (plat.Plans || [])[0] || {}).id || '';
        },
        async sendRenewal() {
            const f = this.subForm, p = this.planOf(f.plan);
            if (!p) return this.showToast('اختر الباقة', 'error');
            this._busy(true);
            const res = await Server.requestRenewal({ plan: p.id, planName: p.name, months: p.months, price: p.price, method: f.method, ref: f.ref, note: f.note }, this.apiCtx);
            this._busy(false);
            if (!res.success) return this.showToast(res.error || 'تعذر إرسال الطلب', 'error');
            this.showToast('وصل طلبك: أول ما يتأكد الدفع الاشتراك بيتجدد لوحده');
            this.subForm.ref = ''; this.subForm.note = '';
            this.loadSubscription();
        },
        /** WhatsApp to the platform's support, with the code so they know who is writing. */
        askSupport() {
            const text = 'السلام عليكم، ورشة ' + ((this.shopRec || {}).Name || this.shopName) + ' — كود ' + this.shopCode;
            window.open(this.waLink(this.plat.Support_Phone, text), '_blank');
        }
    };
})();
