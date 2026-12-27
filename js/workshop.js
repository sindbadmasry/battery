/* =====================================================================
   The workshop itself: orders (car repairs and battery charging), the
   chargers board, lent batteries, customers' cars, old batteries (scrap),
   what each customer still owes (by document and by kind of goods), the
   day book with its quick entry, the revenue & expense settlement, the
   prices grid, the import of the old sheet, and the cloud connection.
   Everything written goes through js/server.js.
   ===================================================================== */
(function () {
    const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
    const real = n => !!n && n !== 'عميل نقدي';
    const wallets = app => [['', '— اختر —']].concat(app.dynamicWallets.map(w => [w.name, w.name]));
    let book = { key: '', v: null }, dayCache = { key: '', rows: [] }, boardCache = { key: '', v: null };

    /** Kinds of rows of the day book. */
    const DAY = {
        sale: { label: 'بيع', cls: 'badge-success', icon: 'fa-cart-shopping' }, ret: { label: 'مرتجع', cls: 'badge-danger', icon: 'fa-rotate-left' },
        buy: { label: 'إضافة بضاعة', cls: 'badge-info', icon: 'fa-truck-ramp-box' }, buyret: { label: 'مرتجع مشتريات', cls: 'badge-warning', icon: 'fa-truck-arrow-right' },
        collect: { label: 'تحصيل', cls: 'badge-success', icon: 'fa-hand-holding-dollar' }, inst: { label: 'قسط', cls: 'badge-success', icon: 'fa-calendar-check' },
        repair: { label: 'صيانة', cls: 'badge-brand', icon: 'fa-screwdriver-wrench' }, charge: { label: 'شحن', cls: 'badge-brand', icon: 'fa-charging-station' }, deposit: { label: 'عربون', cls: 'badge-info', icon: 'fa-coins' },
        scrap: { label: 'سكراب', cls: 'badge-secondary', icon: 'fa-recycle' }, debt: { label: 'مديونية سابقة', cls: 'badge-warning', icon: 'fa-book' },
        expense: { label: 'مصروف', cls: 'badge-danger', icon: 'fa-receipt' }, supplier: { label: 'سداد مورد', cls: 'badge-danger', icon: 'fa-truck' }, salary: { label: 'رواتب', cls: 'badge-danger', icon: 'fa-id-card' }
    };
    /** Columns of a customer's account by kind of goods, as in the shop's sheet. */
    const ACC = { battery: 'بطارية', tire: 'كاوتش', other: 'أصناف أخرى', work: 'خدمات وصيانة', charge: 'شحن', debt: 'مديونية سابقة', inst: 'فوائد أقساط' };

    window.WorkshopMixin = {
        Act, DAY_TYPES: DAY,
        /** Time shown on the chargers board (moves every half minute). */
        clock: Date.now(),
        initWorkshop() {
            setInterval(() => { this.clock = Date.now(); }, 30000);
            const seen = Number(U.memGet('local_note') || 0);
            this.localNote = Date.now() - seen > 7 * 86400000;
            this.checkLocalData();
            if (this.localMode && window.LocalDB && LocalDB.volatile) setTimeout(() => this.showToast('المتصفح يمنع حفظ البيانات (وضع التصفح الخفي): افتح البرنامج في نافذة عادية', 'error'), 1500);
        },

        /** Reminder on the home screen that the data lives on this device only (back a week after it is closed). */
        localNote: false,
        hideLocalNote() { this.localNote = false; U.memSet('local_note', String(Date.now())); },
        /** Cars in the workshop now, and what is ready to be collected (cars and batteries). */
        get inShop() {
            const cars = this.jobsOf('repair').filter(m => this.maintOpen(m) && this.inBranch(m));
            return { cars: cars.length, ready: cars.filter(m => this.maintStageIndex(m) === 3).length + this.chargeBoard.ready.length };
        },

        // =================================================================
        // What customers still owe, document by document
        // =================================================================
        /** Credit sales, earlier debts and delivered orders; payments settle the oldest first. */
        get accountsBook() {
            const sets = this.custSettlements, key = [this.dataVersion, sets.length, r2(U.sum(sets, x => x.Amount))].join('|');
            if (book.key === key) return book.v;
            const map = new Map(), docs = new Map();
            const get = name => { let x = map.get(name); if (!x) map.set(name, x = { name, all: [], open: [], credits: 0, due: 0, credit: 0, lastPay: '' }); return x; };
            const debit = (name, k, id, date, label, amount, rec) => {
                if (!real(name) || !(amount > 0.005)) return;
                const row = { k, id: String(id), date: date || '', label, amount: r2(amount), open: r2(amount), rec };
                get(name).all.push(row); docs.set(k + '|' + row.id, row);
            };
            const credit = (name, amount, date) => {
                if (!real(name) || !(amount > 0)) return;
                const x = get(name), k = U.toDayKey(date);
                x.credits = r2(x.credits + amount);
                if (k > x.lastPay) x.lastPay = k;
            };
            (this.data.CustDebts || []).forEach(d => debit(d.Customer, 'D', d.ID, d.Date, d.Note || 'مديونية سابقة', U.num(d.Amount), d));
            (this.data.Sales || []).forEach(s => debit(s.Customer, 'S', this.saleKey(s), s.Date, 'فاتورة ' + this.saleRef(s), this.saleDue(s), s));
            (this.data.Maintenance || []).forEach(m => { if (m.Collected) debit(m.Client_Name, 'M', m.ID, m.Collected_Date || m.Date, (Act.jobKind(m) === 'charge' ? 'شحن ' : 'صيانة ') + (m.Doc_No || m.ID), U.num(m.Due), m); });
            // goods returned against the debt settle their own invoice first
            (this.data.Returns || []).forEach(r => {
                if (r.Refund_Method !== 'Debt') return;
                const own = docs.get('S|' + r.Invoice_ID), use = own ? Math.min(own.open, U.num(r.Total)) : 0;
                if (own) own.open = r2(own.open - use);
                credit(r.Customer, r2(U.num(r.Total) - use), '');
            });
            (this.data.CustPayments || []).forEach(p => credit(p.Customer, U.num(p.Amount), p.Date));
            sets.forEach(p => credit(p.Customer, U.num(p.Amount), p.Date));
            map.forEach(x => {
                x.all.sort((a, b) => String(a.date).localeCompare(String(b.date)));
                let left = x.credits;
                x.all.forEach(d => { const use = Math.min(d.open, left); d.open = r2(d.open - use); left = r2(left - use); });
                x.open = x.all.filter(d => d.open > 0.005);
                x.credit = left;
                x.due = r2(U.sum(x.open, d => d.open) - left);
            });
            book = { key, v: { map, docs } };
            return book.v;
        },
        /** Still open on a document: 'S' invoice, 'D' earlier debt, 'M' workshop order. */
        openOf(k, id) { const d = this.accountsBook.docs.get(k + '|' + id); return d ? d.open : 0; },
        openDocs(name) { const x = this.accountsBook.map.get(name); return x ? x.open : []; },
        openDocRec(d) { if (d.k === 'S') this.openSale(d.rec); else if (d.k === 'M') this.openMaintenance(d.rec); else this.openEntry('CustDebts', d.rec); },
        /** Customers who owe money and paid nothing for that many days. */
        staleDebts(days) {
            const lim = U.addDays(U.today(), -days), out = [];
            this.accountsBook.map.forEach(x => { if (x.due > 0.5 && x.open.length && U.toDayKey(x.open[0].date) <= lim && (!x.lastPay || x.lastPay <= lim)) out.push({ name: x.name, debt: x.due, since: U.toDayKey(x.open[0].date), lastPay: x.lastPay }); });
            return out.sort((a, b) => b.debt - a.debt);
        },
        /** Account of a customer by what he bought: quantities, value, paid, remaining — the sheet's «حسابات العملاء». */
        customerByType(name, from, to) {
            const inR = v => { const k = U.toDayKey(v); return (!from || k >= from) && (!to || k <= to); };
            const C = {}, col = k => (C[k] = C[k] || { key: k, label: ACC[k], qty: 0, total: 0, open: 0 });
            ['battery', 'tire', 'debt'].forEach(col);
            if (!name) return { cols: ['battery', 'tire', 'debt'].map(k => Object.assign(col(k), { paid: 0 })), all: { qty: 0, total: 0, open: 0, paid: 0 }, credit: 0 };
            const kindCol = k => (k === 'battery' || k === 'tire' ? k : k === 'service' ? 'work' : 'other');
            const contracts = (this.data.Installments || []).filter(c => c.Customer === name), used = new Set();
            (this.data.Sales || []).forEach(s => {
                if (s.Customer !== name || !inR(s.Date)) return;
                const by = {};
                this.saleItems(s).forEach(it => { const k = kindCol(this.lineKind(it)); col(k).qty += U.num(it.qty); by[k] = (by[k] || 0) + this.saleLineNet(s, it); });
                this.returnsFor(s).forEach(r => this.returnItems(r).forEach(it => { const k = kindCol(this.lineKind(it)); col(k).qty -= U.num(it.qty); by[k] = (by[k] || 0) - U.num(it.price) * U.num(it.qty); }));
                const sum = U.sum(Object.values(by));
                let open = this.saleOpen(s);
                if (s.Payment_Type === 'Installment') {
                    const c = contracts.find(x => x.Invoice_ID == this.saleKey(s)), principal = r2(U.num(s.Total) - this.salePaid(s));
                    if (c) { used.add(c.ID); const left = this.contractRemaining(c); open = Math.min(left, principal); const extra = r2(U.num(c.Total) - principal); if (extra > 0) { const x = col('inst'); x.qty++; x.total += extra; x.open += Math.max(0, left - open); } }
                }
                Object.keys(by).forEach(k => { const x = col(k); x.total += by[k]; if (sum > 0) x.open += open * by[k] / sum; });
            });
            contracts.forEach(c => { if (used.has(c.ID) || !inR(c.Date || (this.generateInstallmentSchedule(c)[0] || {}).dueDate)) return; const x = col('inst'); x.label = 'عقود أقساط'; x.qty++; x.total += U.num(c.Total); x.open += this.contractRemaining(c); });
            (this.data.Maintenance || []).forEach(m => {
                if (m.Client_Name !== name || !m.Collected || !inR(m.Collected_Date || m.Date)) return;
                const charge = Act.jobKind(m) === 'charge', x = col(charge ? 'charge' : 'work');
                x.qty += charge ? U.num(m.Qty) || 1 : 1; x.total += U.num(m.Paid_Amount); x.open += this.openOf('M', m.ID);
            });
            (this.data.CustDebts || []).forEach(d => { if (d.Customer === name && inR(d.Date)) { const x = col('debt'); x.qty++; x.total += U.num(d.Amount); x.open += this.openOf('D', d.ID); } });
            const cols = Object.keys(ACC).map(k => C[k]).filter(x => x && (['battery', 'tire', 'debt'].includes(x.key) || x.qty || Math.abs(x.total) > 0.005)).map(x => Object.assign(x, { qty: r2(x.qty), total: r2(x.total), open: r2(x.open), paid: r2(x.total - x.open) }));
            const all = { qty: r2(U.sum(cols, x => x.qty)), total: r2(U.sum(cols, x => x.total)), open: r2(U.sum(cols, x => x.open)), paid: r2(U.sum(cols, x => x.paid)) };
            return { cols, all, credit: from || to ? 0 : (this.accountsBook.map.get(name) || { credit: 0 }).credit };
        },
        accountState(open, total) { return open > 0.005 ? { text: 'مدين', cls: 'badge-danger' } : total > 0.005 ? { text: 'خالص', cls: 'badge-success' } : { text: '—', cls: '' }; },

        // =================================================================
        // Workshop orders
        // =================================================================
        maintKey(r) { return r ? (r.ID || ('row' + r._i)) : ''; },
        isCharge(r) { return Act.jobKind(r) === 'charge'; },
        maintStages(r) { return Act.stagesOf(r); },
        maintStageIndex(r) { return Act.stageIndex(r); },
        maintCancelled(r) { return /ملغ/.test((r && r.Status) || ''); },
        /** Still in the workshop: not delivered, not cancelled. */
        maintOpen(r) { return !!r && !this.maintCancelled(r) && Act.stageIndex(r) < 4; },
        /** Stage of an order as one of the names used by filters and boards. */
        maintStageName(r) { return this.maintCancelled(r) ? 'ملغي' : Act.stagesOf(r)[Act.stageIndex(r)]; },
        maintNext(r) { return this.maintOpen(r) ? Act.stagesOf(r)[Act.stageIndex(r) + 1] : ''; },
        maintRef(r) { return r ? r.Doc_No || r.ID || '' : ''; },
        /** Cars and technicians typed before (suggestions). */
        get carNames() { return U.uniq((this.data.Vehicles || []).map(v => v.Car).concat(this.jobsOf('repair').map(m => m.Subject)).map(x => String(x || '').trim()).filter(Boolean)).slice(0, 300); },
        get techNames() { return U.uniq((this.data.Employees || []).map(e => e.Name).concat((this.data.Maintenance || []).map(m => m.Technician)).map(x => String(x || '').trim()).filter(Boolean)); },
        jobsOf(kind) { return (this.data.Maintenance || []).filter(m => Act.jobKind(m) === kind); },
        maintLog(r) { const k = String(this.maintKey(r)); return (this.data.MaintLog || []).filter(l => String(l.Maint_Key) === k).sort((a, b) => new Date(b.Time) - new Date(a.Time)); },
        maintServices(r) { return U.parseJSON(r && r.Services_JSON, []) || []; },
        maintParts(r) { const P = U.parseJSON(r && r.Parts_JSON, []) || []; P.forEach(x => { if (!x.external && !U.num(x.cost)) x.cost = this.lineCost(x); }); return P; },
        partsCost(r) { return r2(U.sum(this.maintParts(r), x => U.num(x.cost) * U.num(x.qty))); },
        maintPays(r) { return U.parseJSON(r && r.Payments_JSON, []) || []; },
        maintHeld(r) { return r2(U.sum(this.maintPays(r), p => p.amount)); },
        maintPayKind(p) { return p.kind === 'refund' ? 'رد عربون' : p.kind === 'deposit' ? 'عربون' : p.kind === 'later' ? 'تحصيل متبقي' : 'عند التسليم'; },
        /** Price agreed with the customer for the whole order. */
        maintPrice(r) { if (!r) return 0; return r.Final_Cost !== undefined && r.Final_Cost !== '' ? U.num(r.Final_Cost) : r.Warranty_Of ? 0 : U.num(r.Expected_Cost); },
        /** What the customer still owes on the order: before delivery the price less deposits, after it what is left on his account. */
        maintBalance(r) {
            if (!r || this.maintCancelled(r)) return 0;
            return r.Collected ? Math.min(U.num(r.Due), this.openOf('M', r.ID)) : Math.max(0, r2(this.maintPrice(r) - this.maintHeld(r)));
        },
        /** Services and parts of an order in one table. */
        jobLines(r) {
            return this.maintServices(r).map((x, i) => ({ k: 's' + i, i, type: 'service', name: x.name, qty: U.num(x.qty), price: U.num(x.price), total: r2(U.num(x.price) * U.num(x.qty)), cost: 0 }))
                .concat(this.maintParts(r).map(p => ({ k: p.key, part: p, type: p.external ? 'external' : 'part', name: p.name, qty: U.num(p.qty), price: U.num(p.price), total: r2(U.num(p.price) * U.num(p.qty)), cost: r2(U.num(p.cost) * U.num(p.qty)) })));
        },
        jobProfit(r) { return r2((r.Collected ? U.num(r.Paid_Amount) - U.num(r.VAT) : this.maintPrice(r)) - this.partsCost(r)); },

        // ---------- new order
        /** Services offered at reception, the ones used most first. */
        get serviceList() {
            const n = {};
            (this.data.Maintenance || []).forEach(m => this.maintServices(m).forEach(x => { if (x.code) n[x.code] = (n[x.code] || 0) + 1; }));
            const charging = Act.CHARGE_TYPES.map(t => t.service);
            return (this.data.Inventory || []).filter(p => Act.noStock(p) && !charging.includes(String(p.Code))).sort((a, b) => (n[b.Code] || 0) - (n[a.Code] || 0) || String(a.Code).localeCompare(String(b.Code)));
        },
        _maintenanceDraft(kind) {
            const base = { _key: null, Kind: kind === 'charge' ? 'charge' : 'repair', Client_Name: '', Phone: '', Subject: '', Issue: '', services: [], Warranty_Of: '', opDate: U.today() };
            if (kind !== 'charge') return Object.assign(base, { Plate: '', Odometer: '', Technician: '' });
            return Object.assign(base, { Brand: '', Amp: '', Volt: '12', Qty: 1, Tag_No: this.nextTagNo, Charge_Type: 'normal', Volt_In: '', Loaner: '', price: this.chargePrice('normal') });
        },
        newMaintenance(pre) { this.openForm('maintenance', null, Object.assign(this._maintenanceDraft('repair'), pre || {})); },
        newCharge(pre) { this.openForm('maintenance', null, Object.assign(this._maintenanceDraft('charge'), pre || {})); },
        hasService(f, p) { return f.services.some(x => x.code === String(p.Code)); },
        toggleService(f, p) {
            const i = f.services.findIndex(x => x.code === String(p.Code));
            if (i >= 0) f.services.splice(i, 1); else f.services.push({ code: String(p.Code), name: p.Product_Name, qty: 1, price: U.num(p.Selling_Price) || '' });
        },
        addFreeService(f) { f.services.push({ code: '', name: '', qty: 1, price: '' }); this.$nextTick(() => { const l = document.querySelectorAll('[data-service-name]'); if (l.length) l[l.length - 1].focus(); }); },
        draftTotal(f) { return !f ? 0 : f.Warranty_Of ? 0 : f.Kind === 'charge' ? r2(U.num(f.price) * Math.max(1, U.num(f.Qty))) : r2(U.sum(f.services, x => U.num(x.price) * (U.num(x.qty) || 1))); },
        /** A known plate fills the customer, the phone and the car. */
        onOrderPlate(f) {
            const v = this.vehicleByPlate(f.Plate);
            if (!v) return;
            f.Client_Name = f.Client_Name || v.Customer || ''; f.Phone = f.Phone || v.Phone || ''; f.Subject = f.Subject || v.Car || '';
        },
        onOrderCustomer(f) {
            if (!f.Phone) f.Phone = this.customerPhone(f.Client_Name) || '';
            const cars = f.Kind === 'repair' && !f.Plate ? this.customerVehicles(f.Client_Name) : [];
            if (cars.length === 1) { f.Plate = cars[0].Plate; f.Subject = f.Subject || cars[0].Car || ''; }
        },
        /** Usual price of a way of charging: the service's price, or the last one taken. */
        chargePrice(type) {
            const t = Act.CHARGE_TYPES.find(x => x.key === type) || Act.CHARGE_TYPES[0], p = this.invByCode(t.service);
            if (p && U.num(p.Selling_Price)) return U.num(p.Selling_Price);
            const last = this.jobsOf('charge').filter(m => (m.Charge_Type || 'normal') === t.key && U.num(m.Expected_Cost)).pop();
            return last ? r2(U.num(last.Expected_Cost) / (U.num(last.Qty) || 1)) : '';
        },
        setChargeType(f, k) { const was = this.chargePrice(f.Charge_Type); if (f.price === '' || f.price === was) f.price = this.chargePrice(k); f.Charge_Type = k; },
        async saveNewMaintenance() {
            const f = this.forms.maintenance, charge = f.Kind === 'charge';
            if (!String(f.Client_Name || '').trim()) return this.showToast('اكتب اسم العميل', 'error');
            const payload = Object.assign({}, f);
            if (charge) {
                const t = Act.CHARGE_TYPES.find(x => x.key === f.Charge_Type) || Act.CHARGE_TYPES[0], p = this.invByCode(t.service);
                payload.services = [{ code: p ? t.service : '', name: p ? p.Product_Name : 'شحن بطارية ' + t.label, qty: Math.max(1, U.num(f.Qty)), price: U.num(f.price) }];
            } else {
                if (!String(f.Subject || '').trim()) payload.Subject = f.Plate ? 'سيارة ' + f.Plate : '';
                if (!payload.Subject) return this.showToast('اكتب نوع السيارة أو رقمها', 'error');
                payload.services = f.services.filter(x => String(x.name || '').trim());
                if (!payload.services.length && !String(f.Issue || '').trim()) return this.showToast('اختر خدمة أو اكتب الشكوى', 'error');
            }
            const res = await this.callApi('saveMaintenance', payload);
            if (!(res && res.success)) return this.showToast((res && res.error) || 'خطأ أثناء الحفظ', 'error');
            this.showToast(f.Warranty_Of ? 'تم الاستلام بضمان الصيانة' : charge ? 'تم استلام البطارية للشحن' + (f.Tag_No ? ' — رقم ' + f.Tag_No : '') : 'تم فتح أمر الصيانة ' + (res.docNo || ''));
            this.formOrig.maintenance = U.clone(f);
            history.back();
            const m = await this.waitFor(() => (this.data.Maintenance || []).find(x => x.ID === res.id));
            if (m && !charge) this.openMaintenance(m);
        },
        /** Wait for a record just written to show up in the live data. */
        async waitFor(fn, ms = 3000) { await new Promise(r => setTimeout(r, 350)); for (let t = 0; t < ms; t += 100) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } return null; },

        // ---------- lines of an order
        maintPartSearch: '',
        get maintPartResults() { return this.findProducts(this.maintPartSearch, 9, p => Act.kindOf(p) !== 'scrap'); },
        async saveServices(r, services, msg) { return this.apiWrite('setMaintServices', { id: r.ID, services }, msg || 'تم الحفظ', 'تعذر الحفظ'); },
        /** A product or a service found by the search box goes on the order with its price. */
        pickJobLine(r, p) {
            this.maintPartSearch = '';
            const service = Act.noStock(p), have = service ? 0 : this.availableQty(p);
            this.openGForm({
                title: p.Product_Name, icon: service ? 'fa-screwdriver-wrench' : Act.kind(Act.kindOf(p)).icon, okLabel: 'إضافة', size: 'sm', data: { qty: 1, price: r.Warranty_Of ? 0 : U.num(p.Selling_Price) || '' },
                intro: service ? '' : 'المتاح في المخزون: ' + U.int(have),
                fields: [{ k: 'qty', label: 'الكمية', type: 'number', req: true }, { k: 'price', label: 'سعر الواحدة للعميل', type: 'number', req: true }],
                submit: d => (service ? this.saveServices(r, this.maintServices(r).concat({ code: String(p.Code), name: p.Product_Name, qty: d.qty, price: d.price }), 'تمت إضافة الخدمة')
                    : this.apiWrite('addMaintPart', { id: r.ID, code: p.Code, qty: d.qty, price: d.price }, 'تم صرف القطعة من المخزون', 'تعذر صرف القطعة'))
            });
        },
        openFreeService(r) {
            const name = this.maintPartSearch.trim(); this.maintPartSearch = '';
            this.openGForm({
                title: 'خدمة / أجرة على الأمر', icon: 'fa-screwdriver-wrench', okLabel: 'إضافة', size: 'sm', data: { name, qty: 1 },
                fields: [{ k: 'name', label: 'الخدمة', req: true, list: () => this.serviceList.map(p => ({ v: p.Product_Name })) }, { k: 'qty', label: 'الكمية', type: 'number', req: true }, { k: 'price', label: 'السعر', type: 'number', req: true }],
                submit: d => { const p = this.serviceList.find(x => x.Product_Name === d.name.trim()); return this.saveServices(r, this.maintServices(r).concat({ code: p ? String(p.Code) : '', name: d.name, qty: d.qty, price: d.price }), 'تمت إضافة الخدمة'); }
            });
        },
        openExternalPart(r) {
            const name = this.maintPartSearch.trim(); this.maintPartSearch = '';
            this.openGForm({
                title: 'قطعة من خارج المخزون', icon: 'fa-gears', okLabel: 'إضافة', data: { name, qty: 1, method: 'Cash' },
                intro: 'لقطعة اشتريتها لهذه السيارة ولا تُسجَّل في المخزون. تكلفتها تُخصم من ربح الأمر، وسعرها يُضاف على حساب العميل.',
                fields: [
                    { k: 'name', label: 'القطعة', req: true, ph: 'مثال: طقم تيل، رمان بلي' }, { k: 'qty', label: 'الكمية', type: 'number', req: true },
                    { k: 'cost', label: 'تكلفة الواحدة', type: 'number', req: true }, { k: 'price', label: 'سعر الواحدة للعميل', type: 'number', req: true },
                    { k: 'method', label: 'دُفع ثمنها من', type: 'select', options: [['Cash', 'الدرج (نقدي)'], ['Wallet', 'محفظة'], ['None', 'لم تُدفع من المحل']] },
                    { k: 'walletName', label: 'المحفظة', type: 'select', options: () => wallets(this), show: d => d.method === 'Wallet', req: true }, { k: 'supplier', label: 'المورد / المحل', ph: 'اختياري' }
                ],
                submit: d => this.apiWrite('addMaintPart', Object.assign({ id: r.ID, external: true }, d), 'تمت إضافة القطعة')
            });
        },
        editJobLine(r, l) {
            if (!this.maintOpen(r)) return;
            const service = l.type === 'service';
            this.openGForm({
                title: l.name, icon: 'fa-pen', size: 'sm', data: { qty: l.qty, price: l.price },
                fields: (service ? [{ k: 'qty', label: 'الكمية', type: 'number', req: true }] : []).concat({ k: 'price', label: 'سعر الواحدة للعميل', type: 'number', req: true }),
                submit: d => (service ? this.saveServices(r, this.maintServices(r).map((x, i) => (i === l.i ? Object.assign({}, x, { qty: d.qty, price: d.price }) : x)), 'تم تعديل الخدمة')
                    : this.apiWrite('setMaintServices', { id: r.ID, partPrices: { [l.k]: d.price } }, 'تم تعديل السعر'))
            });
        },
        removeJobLine(r, l) {
            if (l.type === 'service') return this.showConfirm('حذف «' + l.name + '» من الأمر؟', () => this.saveServices(r, this.maintServices(r).filter((x, i) => i !== l.i), 'تم الحذف'));
            const back = l.type === 'external' ? 'حذف القطعة الخارجية ' + l.name + (['Cash', 'Wallet'].includes(l.part.paid) ? ' ورد ثمنها؟' : '؟') : 'إرجاع ' + l.name + ' للمخزون وحذفها من الأمر؟';
            this.showConfirm(back, () => this.apiWrite('removeMaintPart', { id: r.ID, key: l.k }, l.type === 'external' ? 'تم حذف القطعة' : 'رجعت القطعة للمخزون', 'تعذر الحذف'));
        },
        /** The total agreed by hand: the difference from the lines is kept as a discount or an extra. */
        async setMaintPrice(r, v) {
            const n = U.num(v);
            if (v === '' || n < 0 || n === this.maintPrice(r)) return;
            await this.apiWrite('updateMaintenance', { id: r.ID, finalCost: n, note: 'السعر بعد الاتفاق ' + n }, 'تم حفظ السعر', 'تعذر حفظ السعر');
        },
        openMaintPayment(r) {
            const bal = this.maintBalance(r);
            this.openGForm({
                title: r.Collected ? 'تحصيل المتبقي — ' + (r.Client_Name || '') : 'تسجيل عربون / دفعة مقدمة', icon: 'fa-hand-holding-dollar', okLabel: 'تحصيل', size: 'sm',
                intro: (r.Collected ? 'المتبقي على العميل: ' : 'المتبقي من سعر الأمر: ') + U.money(bal), data: { amount: bal || '', method: 'Cash' },
                fields: [
                    { k: 'amount', label: 'المبلغ', type: 'number', req: true }, { k: 'method', label: 'طريقة الدفع', type: 'select', options: [['Cash', 'نقدي (الدرج)'], ['Wallet', 'محفظة إلكترونية']] },
                    { k: 'walletName', label: 'المحفظة', type: 'select', options: () => wallets(this), show: d => d.method === 'Wallet', req: true }, { k: 'note', label: 'ملاحظة' }
                ],
                submit: d => this.apiWrite('maintPayment', Object.assign({ id: r.ID }, d), 'تم تسجيل المبلغ')
            });
        },

        // ---------- moving an order from step to step
        maintTarget: null,
        maintForm: { status: '', finalCost: '', note: '', technician: '', notify: true, collect: '', method: 'Cash', walletName: '' },
        openMaintStatus(r, status) {
            const price = this.maintPrice(r), i = Act.stageIndex(r, status || r.Status);
            this.maintTarget = r;
            this.maintForm = {
                status: status || this.maintStatus(r), finalCost: price || (r.Warranty_Of ? 0 : ''), note: '', technician: r.Technician || '', notify: true, collect: Math.max(0, r2(price - this.maintHeld(r))), method: 'Cash', walletName: '', dueTo: false, refund: true, refundMethod: 'Cash',
                slot: r.Slot || (this.isCharge(r) && i === 1 ? String(this.freeSlots[0] || '') : ''), chargeType: r.Charge_Type || 'normal', hours: '', voltOut: r.Volt_Out || '', loanerBack: true
            };
            this.openDialog('maintStatus');
        },
        /** Step picked in the dialog (0…4, -1 when cancelling). */
        get maintStep() { return this.maintTarget && this.maintForm.status !== 'ملغي' ? Act.stageIndex(this.maintTarget, this.maintForm.status) : -1; },
        chargeHours(type) { return (Act.CHARGE_TYPES.find(x => x.key === type) || Act.CHARGE_TYPES[0]).hours; },
        /** Delivering an order not settled yet: the money is taken in the same step. */
        get maintCollecting() { return !!(this.maintTarget && Act.isDelivered(this.maintForm.status) && !this.maintTarget.Collected); },
        get maintRefunding() { return !!(this.maintTarget && this.maintForm.status === 'ملغي' && !this.maintTarget.Collected && this.maintHeld(this.maintTarget) > 0); },
        get maintDueAfter() { return this.maintCollecting ? r2(U.num(this.maintForm.finalCost) - this.maintHeld(this.maintTarget) - U.num(this.maintForm.collect)) : 0; },
        syncMaintCollect() { if (this.maintCollecting) this.maintForm.collect = Math.max(0, r2(U.num(this.maintForm.finalCost) - this.maintHeld(this.maintTarget))); },
        async submitMaintStatus() {
            const r = this.maintTarget, f = this.maintForm, charge = this.isCharge(r), step = this.maintStep;
            if (!r || !f.status) return;
            const payload = { id: r.ID, status: f.status, finalCost: f.finalCost, note: f.note, technician: f.technician };
            if (this.maintCollecting) {
                if (f.method === 'Wallet' && U.num(f.collect) && !f.walletName) return this.showToast('اختر المحفظة', 'error');
                if (this.maintDueAfter < -0.005) return this.showToast('المحصّل أكبر من السعر', 'error');
                if (this.maintDueAfter > 0.005 && !f.dueTo) return this.showToast('حصّل المبلغ كاملاً أو فعّل «الباقي آجل على حساب العميل»', 'error');
                Object.assign(payload, { collectAmount: f.collect === '' ? 0 : f.collect, collectMethod: f.method, walletName: f.walletName, dueTo: f.dueTo ? 'account' : '' });
            }
            if (this.maintRefunding && f.refund) {
                if (f.refundMethod === 'Wallet' && !f.walletName) return this.showToast('اختر المحفظة', 'error');
                Object.assign(payload, { refund: true, refundMethod: f.refundMethod, walletName: f.walletName });
            }
            if (charge && step === 1) Object.assign(payload, { slot: f.slot, chargeType: f.chargeType, hours: f.hours });
            if (charge && step >= 2) payload.voltOut = f.voltOut;
            if (r.Loaner && !r.Loaner_Returned && step === 4) payload.loanerBack = !!f.loanerBack;
            const res = await this.callApi('updateMaintenance', payload);
            if (!(res && res.success)) return this.showToast((res && res.error) || 'تعذر تحديث الحالة', 'error');
            this.closeDialog();
            this.showToast(step === 4 ? (charge ? 'تم تسليم البطارية' : 'تم تسليم السيارة') : 'الحالة: ' + f.status);
            if (f.notify && step === 3 && r.Phone) window.open(this.readyLink(r, f.finalCost), '_blank');
        },
        readyLink(r, cost) { return this.waLink(r.Phone, this.fillTpl('ready', { name: r.Client_Name || '', device: (this.isCharge(r) ? 'بطاريتك ' : 'سيارتك ') + (r.Subject || ''), cost: U.money(cost === undefined || cost === '' ? this.maintBalance(r) : Math.max(0, r2(U.num(cost) - this.maintHeld(r)))) })); },
        jobMsgLink(r) { return this.maintStageIndex(r) === 3 ? this.readyLink(r) : this.waLink(r.Phone, 'مرحباً ' + (r.Client_Name || '') + '، بخصوص ' + (this.isCharge(r) ? 'البطارية ' : 'السيارة ') + (r.Subject || '') + ' لدى ' + this.shopName + '.'); },
        daysIn(r) { return Math.max(0, Math.round((new Date(U.toDayKey(r.Collected ? r.Collected_Date : new Date())) - new Date(U.toDayKey(r.Date))) / 86400000)); },

        // ---------- a battery lent to the customer
        openLoaner(r) {
            this.openGForm({
                title: 'بطارية سلف مع العميل', icon: 'fa-hand-holding-heart', size: 'sm', data: { loaner: r.Loaner_Returned ? '' : r.Loaner || '' }, intro: 'بطارية من المحل يستخدمها العميل لحين تسليم بطاريته. لا تُخصم من المخزون.',
                fields: [{ k: 'loaner', label: 'البطارية', req: true, ph: 'مثال: نسر 70 مستعملة', list: () => U.uniq(this.jobsOf('charge').map(m => m.Loaner).filter(Boolean)).map(v => ({ v })) }],
                submit: d => this.apiWrite('setLoaner', { id: r.ID, loaner: d.loaner }, 'تم تسجيل السلف')
            });
        },
        loanerBack(r) { this.showConfirm('رجعت البطارية السلف «' + r.Loaner + '» من ' + (r.Client_Name || 'العميل') + '؟', () => this.apiWrite('setLoaner', { id: r.ID }, 'تم استلام السلف'), false); },
        loanerOut(r) { return !!(r && r.Loaner && !r.Loaner_Returned && !this.maintCancelled(r)); },
        get loanersOut() { return (this.data.Maintenance || []).filter(m => this.loanerOut(m)); },

        // ---------- receipt and sticker
        jobPrint: null,
        printJob(r, mode) { this.jobPrint = r; this.printAs(mode === 'tag' ? 'jobtag' : 'job'); },

        // =================================================================
        // Charging board
        // =================================================================
        get chargerSlots() { return Math.max(1, Math.min(60, Math.round(U.num(this.cfg('charger_slots', 6))) || 6)); },
        async setChargerSlots(n) { await this.setCfg('charger_slots', Math.max(1, Math.min(60, Math.round(U.num(n)) || 6)), 'تم حفظ عدد الشواحن'); },
        get chargeBoard() {
            const n = this.chargerSlots, key = [this.dataVersion, n, this.branchFilter].join('|');
            if (boardCache.key === key) return boardCache.v;
            const jobs = this.jobsOf('charge').filter(m => this.maintOpen(m) && this.inBranch(m)), step = i => jobs.filter(m => Act.stageIndex(m) === i);
            const on = step(1), slots = Array.from({ length: n }, (_, i) => ({ no: i + 1, jobs: on.filter(m => String(m.Slot) === String(i + 1)) }));
            const v = { waiting: step(0), on, slots, loose: on.filter(m => !slots.some(s => s.jobs.includes(m))), testing: step(2), ready: step(3), total: jobs.length };
            boardCache = { key, v };
            return v;
        },
        get freeSlots() { return this.chargeBoard.slots.filter(s => !s.jobs.length).map(s => s.no); },
        /** Smallest sticker number not on a battery still in the shop. */
        get nextTagNo() {
            const used = new Set(this.jobsOf('charge').filter(m => this.maintOpen(m)).map(m => String(m.Tag_No)));
            let n = 1; while (used.has(String(n))) n++;
            return String(n);
        },
        /** How far a battery is on the charger: { pct, text, done }. */
        chargeProgress(m) {
            const s = new Date(m.Start_Time).getTime(), d = new Date(m.Due_Time).getTime();
            if (!s || !d || d <= s) return { pct: 0, text: '', done: false };
            const left = d - this.clock, pct = Math.max(0, Math.min(100, Math.round((this.clock - s) / (d - s) * 100)));
            const hm = ms => { const t = Math.round(Math.abs(ms) / 60000), h = Math.floor(t / 60); return (h ? h + ' س ' : '') + (t % 60) + ' د'; };
            return left <= 0 ? { pct: 100, text: 'انتهى من ' + hm(left), done: true } : { pct, text: 'باقي ' + hm(left), done: false };
        },
        /** Batteries whose time on the charger is over (changes with the clock alone, so the bell rings without a new record). */
        get chargesDone() { return this.jobsOf('charge').filter(m => this.maintOpen(m) && Act.stageIndex(m) === 1 && this.chargeProgress(m).done).length; },
        voltState(m, out) { return Act.voltState(out ? m.Volt_Out : m.Volt_In, m.Volt); },
        chargeTypeLabel(k) { return (Act.CHARGE_TYPES.find(x => x.key === k) || Act.CHARGE_TYPES[0]).label; },
        /** Bell: work that waits for someone. */
        workshopAlerts(A, today) {
            const lim = U.addDays(today, -(U.num(this.fo('alerts', 'ready_days')) || 3));
            const stage = m => U.toDayKey((this.maintLog(m).find(l => Act.stageIndex(m, l.Status) === 3) || {}).Time || m.End_Time || m.Date);
            (this.data.Maintenance || []).forEach(m => {
                if (!this.maintOpen(m)) return;
                const i = Act.stageIndex(m), who = (m.Client_Name || '') + ' — ' + (m.Subject || '');
                if (this.isCharge(m) && i === 1 && m.Due_Time && new Date(m.Due_Time).getTime() <= Date.now()) A('chg:' + m.ID + ':' + m.Due_Time, 'fa-charging-station', 'info', 'انتهى وقت الشحن' + (m.Tag_No ? ' — رقم ' + m.Tag_No : ''), who, () => this.openMaintenance(m), m.Due_Time);
                if (i === 3) { const d = stage(m); if (d <= lim) A('rdy:' + m.ID + ':' + d, 'fa-box-archive', 'warning', (this.isCharge(m) ? 'بطارية جاهزة' : 'سيارة جاهزة') + ' لم تُستلم من ' + U.date(d), who + (m.Phone ? ' — ' + m.Phone : ''), () => this.openMaintenance(m), d); }
            });
            this.loanersOut.forEach(m => { const d = U.toDayKey(m.Date); if (d <= lim) A('loan:' + m.ID, 'fa-hand-holding-heart', 'warning', 'بطارية سلف لم ترجع', (m.Client_Name || '') + ' — ' + m.Loaner + ' من ' + U.date(d), () => this.openMaintenance(m), d); });
        },

        // =================================================================
        // Customers' cars
        // =================================================================
        vehicleByPlate(p) { const k = Act.plateKey(p); return k ? (this.data.Vehicles || []).find(v => v.ID === k) || null : null; },
        customerVehicles(name) { return real(name) ? (this.data.Vehicles || []).filter(v => v.Customer === name) : []; },
        _vehicleDraft(rec) { return Object.assign({ _key: rec ? rec.ID : null, Plate: '', Customer: '', Phone: '', Car: '', Year: '', Tire_Size: '', Battery: '', Odometer: '', Notes: '' }, rec ? U.clone(U.clean(rec)) : {}); },
        openVehicle(v) { this.openForm('vehicle', v, this._vehicleDraft(v)); },
        newVehicle(pre) { this.openForm('vehicle', null, Object.assign(this._vehicleDraft(null), pre || {})); },
        async saveVehicle() {
            const f = this.forms.vehicle;
            if (!Act.plateKey(f.Plate)) return this.showToast('اكتب رقم السيارة', 'error');
            const ok = await this.apiWrite('saveVehicle', Object.assign({}, f, f._key ? { ID: f._key } : {}), f._key ? 'تم حفظ بيانات السيارة' : 'تمت إضافة السيارة');
            if (ok) { this.formOrig.vehicle = U.clone(f); if (!f._key) this.goBack(); }
        },
        vehicleJobs(v) { return v ? (this.data.Maintenance || []).filter(m => m.Vehicle_ID === v.ID || Act.plateKey(m.Plate) === v.ID).reverse() : []; },
        vehicleSales(v) { return v ? (this.data.Sales || []).filter(s => s.Vehicle_ID === v.ID || (s.Plate && Act.plateKey(s.Plate) === v.ID)).reverse() : []; },
        /** Everything done on the car, the newest first. */
        vehicleHistory(v) {
            return this.vehicleSales(v).map(s => ({ k: 's' + s._i, date: s.Date, type: 'بيع', cls: 'badge-success', text: this.saleItems(s).map(i => i.name + (U.num(i.qty) !== 1 ? ' × ' + U.num(i.qty) : '')).join('، '), odo: s.Odometer, amount: U.num(s.Total), open: () => this.openSale(s) }))
                .concat(this.vehicleJobs(v).map(m => ({ k: 'm' + m.ID, date: m.Date, type: 'صيانة', cls: this.maintBadge(m).cls, text: [this.jobLines(m).map(l => l.name).join('، '), m.Issue].filter(Boolean).join(' — '), odo: m.Odometer, amount: this.maintPrice(m), open: () => this.openMaintenance(m) })))
                .sort((a, b) => new Date(b.date) - new Date(a.date));
        },
        /** Tires and batteries of the shop that fit the car, what is on the shelf first. */
        vehicleFits(v) {
            if (!v) return [];
            const size = v.Tire_Size ? Act.shopSize(v.Tire_Size) : '', amp = String(Act.latin(v.Battery || '').match(/\d+/) || '');
            return (this.data.Inventory || []).filter(p => { const k = Act.kindOf(p); return (k === 'tire' && size && Act.shopSize(p.Size) === size) || (k === 'battery' && amp && String(p.Size) === amp); })
                .sort((a, b) => (U.num(b.Stock) > 0) - (U.num(a.Stock) > 0) || Act.kindOf(a).localeCompare(Act.kindOf(b)) || String(a.Product_Name).localeCompare(String(b.Product_Name), 'ar')).slice(0, 12);
        },
        /** Start an invoice for the car (its owner and plate go with it). */
        sellToVehicle(v, p) {
            this.cart = []; this.checkout.customer = v.Customer || ''; this.pos.plate = v.Plate; this.openPos();
            if (p) this.addToCart(p);
        },
        fillCheckoutCustomer() {
            const c = this.checkout;
            c.phone = this.customerPhone(c.customer) || c.phone || '';
            if (this.pos.plate) { c.plate = this.pos.plate; this.pos.plate = ''; }
        },

        // =================================================================
        // Old batteries (scrap)
        // =================================================================
        get scrapStock() { const p = this.invByCode(Act.SCRAP.Code); return { qty: p ? U.num(p.Stock) : 0, cost: p ? U.num(p.Cost_Price) : 0, value: p ? r2(U.num(p.Stock) * U.num(p.Cost_Price)) : 0 }; },
        /** Everything that came in or went out, one row each. */
        get scrapMoves() {
            const out = [];
            (this.data.ScrapIn || []).forEach(x => out.push({ _k: 'i' + x._i, type: x.Source === 'TradeIn' ? 'trade' : 'buy', label: x.Source === 'TradeIn' ? 'استبدال' : 'شراء', date: x.Date, Store: x.Store, party: x.Customer || '', amps: x.Amps || '', qty: U.num(x.Qty), amount: U.num(x.Amount), ref: x.Doc_No || '', note: x.Source === 'TradeIn' ? 'على فاتورة ' + this.invoiceNo(x.Invoice_ID) : [x.Method === 'Account' ? 'خصم من حسابه' : '', x.Note].filter(Boolean).join(' • '), open: () => { const s = x.Invoice_ID && (this.data.Sales || []).find(i => i.Invoice_ID === x.Invoice_ID); if (s) this.openSale(s); else this.openEntry('ScrapIn', x); } }));
            (this.data.Sales || []).forEach(s => this.saleItems(s).forEach((it, i) => { if (this.lineKind(it) === 'scrap') out.push({ _k: 's' + s._i + '-' + i, type: 'sell', label: 'بيع', date: s.Date, Store: s.Store, party: s.Customer || '', amps: '', qty: -U.num(it.qty), amount: r2(this.saleLineNet(s, it)), cost: r2(this.lineCost(it) * U.num(it.qty)), ref: this.saleRef(s), note: s.Note || '', open: () => this.openSale(s) }); }));
            return out;
        },
        /** Old batteries of a period: in, out and the profit made on them. */
        scrapFigures(from, to) {
            const m = this.scrapMoves.filter(x => U.inRange(x.date, from, to) && this.inBranch(x)), of = t => m.filter(x => x.type === t);
            const sold = of('sell');
            return { inQty: U.sum(m.filter(x => x.qty > 0), x => x.qty), inValue: r2(U.sum(m.filter(x => x.qty > 0), x => x.amount)), trade: U.sum(of('trade'), x => x.qty), bought: U.sum(of('buy'), x => x.qty), soldQty: -U.sum(sold, x => x.qty), sold: r2(U.sum(sold, x => x.amount)), profit: r2(U.sum(sold, x => x.amount - x.cost)) };
        },
        openBuyScrap(pre) {
            this.openGForm({
                title: 'شراء بطاريات قديمة', icon: 'fa-recycle', okLabel: 'تسجيل الشراء', data: Object.assign({ qty: 1, method: 'Cash', opDate: U.today(), funds: true }, pre || {}),
                intro: 'تدخل مخزون السكراب بسعرها، وتخرج منه لما تبيعها للتاجر.',
                fields: [
                    { k: 'qty', label: 'العدد', type: 'number', req: true }, { k: 'amount', label: 'المبلغ المدفوع (للكل)', type: 'number', req: true },
                    { k: 'amps', label: 'الأمبير', ph: 'مثال: 70 أو 70 و90' }, { k: 'weight', label: 'الوزن (كجم)', type: 'number' },
                    { k: 'customer', label: 'اشتريتها من', list: () => this.customerNames.map(v => ({ v })), ph: 'اختياري' }, { k: 'phone', label: 'الهاتف', type: 'tel', show: d => !!d.customer && !this.customerPhone(d.customer) },
                    { k: 'method', label: 'الدفع', type: 'select', options: d => [['Cash', 'نقدي من الدرج'], ['Wallet', 'محفظة']].concat(d.customer ? [['Account', 'خصم من حساب العميل']] : []) },
                    { k: 'walletName', label: 'المحفظة', type: 'select', options: () => wallets(this), show: d => d.method === 'Wallet', req: true },
                    { k: 'note', label: 'ملاحظة' }, { k: 'opDate', label: 'التاريخ', type: 'date', show: () => this.isAdmin }
                ],
                submit: d => this.apiWrite('buyScrap', d, 'تم تسجيل شراء ' + U.int(d.qty) + ' بطارية قديمة')
            });
        },
        openSellScrap() {
            const s = this.scrapStock;
            this.openGForm({
                title: 'بيع السكراب للتاجر', icon: 'fa-truck-moving', okLabel: 'تسجيل البيع', data: { qty: s.qty || '', opDate: U.today(), method: 'Cash' },
                intro: 'الموجود: ' + U.int(s.qty) + ' بطارية بتكلفة ' + U.money(s.value),
                fields: [
                    { k: 'qty', label: 'العدد', type: 'number', req: true }, { k: 'total', label: 'المبلغ الإجمالي', type: 'number', req: true },
                    { k: 'customer', label: 'التاجر', list: () => this.customerNames.map(v => ({ v })) }, { k: 'paid', label: 'المدفوع الآن', type: 'number', help: 'اتركه فارغاً لو دفع كل المبلغ' },
                    { k: 'method', label: 'الدفع', type: 'select', options: [['Cash', 'نقدي في الدرج'], ['Wallet', 'محفظة']] }, { k: 'walletName', label: 'المحفظة', type: 'select', options: () => wallets(this), show: d => d.method === 'Wallet', req: true },
                    { k: 'note', label: 'ملاحظة' }, { k: 'opDate', label: 'التاريخ', type: 'date', show: () => this.isAdmin }
                ],
                submit: async d => {
                    const res = await this.quickSale({ code: Act.SCRAP.Code, name: Act.SCRAP.Product_Name, qty: d.qty, total: d.total, paid: d.paid === '' ? d.total : d.paid, customer: d.customer, method: d.method, walletName: d.walletName, note: d.note, opDate: d.opDate, funds: true });
                    if (!(res && res.success)) { this.showToast((res && res.error) || 'تعذر التسجيل', 'error'); return false; }
                    this.showToast('تم بيع ' + U.int(d.qty) + ' بطارية قديمة بمبلغ ' + U.money(d.total));
                }
            });
        },
        /** One-line sale (day book, scrap): the rest goes on the customer's account when not fully paid. */
        quickSale(o) {
            const qty = U.num(o.qty), total = r2(o.total), paid = Math.min(total, r2(U.num(o.paid))), full = paid > total - 0.005;
            if (!(qty > 0) || !(total >= 0)) return Promise.resolve({ success: false, error: 'راجع العدد والسعر' });
            if (!full && !real(String(o.customer || '').trim())) return Promise.resolve({ success: false, error: 'اكتب اسم العميل لتسجيل الباقي عليه' });
            // a unit price that does not divide evenly keeps the exact total through a small line discount
            const unit = Math.ceil(total / qty * 100) / 100, disc = r2(unit * qty - total);
            return this.callApi('processSale', {
                items: [{ code: o.code, name: o.name, qty, price: unit, disc: disc > 0 ? disc : 0 }], total, override: !!o.override, opDate: o.opDate,
                checkoutDetails: { customer: String(o.customer || '').trim(), type: full ? (o.method === 'Wallet' ? 'Wallet' : 'Cash') : 'Credit', paid, downpaymentType: o.method === 'Wallet' ? 'Wallet' : 'Cash', walletName: o.method === 'Wallet' ? o.walletName : '', updateCashOrWallet: o.funds !== false, note: o.note || '', phone: o.phone || '' }
            });
        },

        // =================================================================
        // Day book: everything that happened, a row per item, like the shop's notebook
        // =================================================================
        get dayRows() {
            const key = this.dataVersion + '|' + this.isAdmin;
            if (dayCache.key === key) return dayCache.rows;
            const D = this.data, rows = [];
            const put = (type, k, r, o) => {
                const x = Object.assign({ _k: type + k, type, date: r.Date, Store: r.Store, user: r.User || '', what: '', brand: '', size: '', party: '', qty: '', price: '', total: 0, paid: 0, rest: 0, note: '', ref: '' }, o);
                const m = x.money === undefined ? this.dayMoney(x) : x.money;          // what really came in or went out
                x.inn = Math.max(0, m); x.out = Math.max(0, -m);
                rows.push(x);
            };
            const goods = it => { const p = this.invByCode(it.code), k = this.lineKind(it); return { what: Act.kind(k).cat, brand: p ? p.Brand || (['battery', 'tire'].includes(k) ? '' : p.Product_Name) : it.name || '', size: p ? p.Size || '' : '', name: it.name || (p ? p.Product_Name : ''), kind: k }; };
            /** Shares what was paid over the lines, one after the other, as it is written by hand. */
            const share = (lines, money) => { let left = money; return lines.map((v, i) => { const x = i === lines.length - 1 ? left : Math.min(v, left); left = r2(left - x); return r2(x); }); };
            (D.Sales || []).forEach(s => {
                const items = this.saleItems(s), nets = items.map(it => r2(this.saleLineNet(s, it))), paid = share(nets, this.salePaid(s)), money = share(nets, this.saleMoney(s)), old = U.num(s.Scrap_Value);
                items.forEach((it, i) => put('sale', s._i + '-' + i, s, Object.assign(goods(it), { party: s.Customer || 'عميل نقدي', qty: U.num(it.qty), price: U.num(it.price), total: nets[i], paid: paid[i], money: money[i], rest: r2(nets[i] - paid[i]), note: i ? '' : [s.Payment_Type === 'Installment' ? 'تقسيط' : '', old ? 'خصم بطارية قديمة ' + U.money(old) : '', s.Plate ? 'سيارة ' + s.Plate : '', s.Note || ''].filter(Boolean).join(' • '), ref: this.saleRef(s), open: () => this.openSale(s) })));
            });
            (D.Returns || []).forEach(r => this.returnItems(r).forEach((it, i) => put('ret', r._i + '-' + i, r, Object.assign(goods(it), { party: r.Customer || 'عميل نقدي', qty: -U.num(it.qty), price: U.num(it.price), total: -r2(U.num(it.price) * U.num(it.qty)), paid: r.Refund_Method === 'Debt' ? 0 : -r2(U.num(it.price) * U.num(it.qty)), note: r.Reason || (r.Refund_Method === 'Debt' ? 'خصم من المديونية' : ''), ref: this.docRef(r), open: () => this.openReturnRec(r) }))));
            (D.Purchases || []).forEach(p => {
                const items = U.parseJSON(p.Items || p.Items_JSON, []) || [], totals = items.map(it => r2(U.num(it.cost) * U.num(it.qty))), paid = share(totals, U.num(p.Paid !== undefined && p.Paid !== '' ? p.Paid : p.Total));
                items.forEach((it, i) => put('buy', p._i + '-' + i, p, Object.assign(goods(it), { party: this.supplierName(p), qty: U.num(it.qty), price: U.num(it.cost), total: totals[i], paid: paid[i], rest: r2(totals[i] - paid[i]), note: i ? '' : p.Note || '', ref: this.docRef(p), open: () => this.openPurchase(p), admin: true })));
            });
            (D.PurchaseReturns || []).forEach(r => (U.parseJSON(r.Items_JSON, []) || []).forEach((it, i) => put('buyret', r._i + '-' + i, r, Object.assign(goods(it), { party: r.Supplier_Name || '', qty: -U.num(it.qty), price: U.num(it.cost), total: -r2(U.num(it.cost) * U.num(it.qty)), paid: r.Refund_Method === 'Cash' ? -r2(U.num(it.cost) * U.num(it.qty)) : 0, note: r.Reason || '', ref: this.docRef(r), admin: true }))));
            (D.CustDebts || []).forEach(d => put('debt', d._i, d, { what: 'مديونية', party: d.Customer, qty: 1, price: U.num(d.Amount), total: U.num(d.Amount), rest: U.num(d.Amount), note: d.Note || '', ref: d.Doc_No || '', open: () => this.openEntry('CustDebts', d) }));
            (D.CustPayments || []).forEach(p => { if (p.Method !== 'Scrap') put('collect', p._i, p, { what: 'سداد من الحساب', party: p.Customer, paid: U.num(p.Amount), note: p.Note || '', ref: p.Doc_No || '', wallet: p.Wallet_Name || '', open: () => this.openEntry('CustPayments', p) }); });
            (D.InstPayments || []).forEach(p => put('inst', p._i, p, { what: 'تحصيل قسط', party: p.Customer || '', paid: U.num(p.Amount), ref: this.contractNo(p.Contract_ID), wallet: p.Wallet_Name || '' }));
            (D.Maintenance || []).forEach(m => {
                const type = this.isCharge(m) ? 'charge' : 'repair', open = () => this.openMaintenance(m), pays = this.maintPays(m), what = this.jobLines(m).map(l => l.name).join('، ') || m.Issue || '';
                if (m.Collected) {
                    const now = r2(U.sum(pays.filter(p => p.kind === 'delivery'), p => p.amount)), before = r2(U.sum(pays.filter(p => p.kind === 'deposit' || p.kind === 'refund'), p => p.amount)), price = U.num(m.Paid_Amount);
                    put(type, m._i, m, { date: m.Collected_Date || m.Date, Store: m.Collected_Store || m.Store, user: m.Collected_By || m.User || '', what, brand: m.Subject || '', size: type === 'charge' && m.Amp ? m.Amp : '', party: m.Client_Name || '', qty: U.num(m.Qty) || 1, price: r2(price / (U.num(m.Qty) || 1)), total: price, paid: now, rest: r2(price - now - before), note: before ? 'عربون سابق ' + U.money(before) : '', ref: this.maintRef(m), open });
                }
                pays.forEach(p => { if (p.kind !== 'delivery' && U.num(p.amount)) put('deposit', p.key, m, { date: p.date, Store: p.store, user: p.user || '', what: this.maintPayKind(p), brand: m.Subject || '', party: m.Client_Name || '', paid: U.num(p.amount), ref: this.maintRef(m), note: p.note || '', open }); });
                this.maintParts(m).forEach(x => { if (x.external && U.num(x.cost)) put('expense', x.key, m, { date: x.date, Store: x.store, user: x.user || '', what: 'قطعة خارجية', brand: x.name, party: x.supplier || '', qty: U.num(x.qty), price: U.num(x.cost), total: r2(U.num(x.cost) * U.num(x.qty)), paid: ['Cash', 'Wallet'].includes(x.paid) ? r2(U.num(x.cost) * U.num(x.qty)) : 0, ref: this.maintRef(m), note: m.Subject || '', open }); });
            });
            (D.ScrapIn || []).forEach(x => put('scrap', x._i, x, { what: 'بطارية قديمة', size: x.Amps || '', party: x.Customer || '', qty: U.num(x.Qty), price: U.num(x.Qty) ? r2(U.num(x.Amount) / U.num(x.Qty)) : 0, total: U.num(x.Amount), paid: x.Source === 'Buy' && x.Method !== 'Account' ? U.num(x.Amount) : 0, note: x.Source === 'TradeIn' ? 'استبدال على فاتورة ' + this.invoiceNo(x.Invoice_ID) : [x.Method === 'Account' ? 'خصم من حسابه' : '', x.Note || ''].filter(Boolean).join(' • '), ref: x.Doc_No || '', open: () => this.openEntry('ScrapIn', x) }));
            (D.Expenses || []).forEach(e => put('expense', e._i, e, { what: 'مصروف', brand: this.expDesc(e), total: U.num(e.Amount), paid: U.num(e.Amount), ref: e.Doc_No || '', wallet: e.Wallet_Name || '', open: () => this.openEntry('Expenses', e) }));
            (D.SupplierPayments || []).forEach(p => put('supplier', p._i, p, { what: 'سداد مورد', party: p.Supplier_Name || '', paid: U.num(p.Amount), note: p.Note || '', ref: p.Doc_No || '', wallet: p.Wallet_Name || '', admin: true, open: () => this.openEntry('SupplierPayments', p) }));
            (D.EmpTx || []).forEach(t => { if (t.Type === 'advance') put('salary', 't' + t._i, t, { what: 'سلفة', party: t.Emp_Name || '', paid: U.num(t.Amount), note: t.Note || '', admin: true }); });
            (D.Payslips || []).forEach(p => { if (!p.Reversed) put('salary', 'p' + p._i, p, { what: 'راتب ' + (p.Month || ''), party: p.Emp_Name || '', total: U.num(p.Net), paid: U.num(p.Net), admin: true }); });
            const seen = this.isAdmin ? rows : rows.filter(r => !r.admin);
            seen.sort((a, b) => (new Date(a.date) - new Date(b.date)) || 0);
            dayCache = { key, rows: seen };
            return seen;
        },
        /** Goods sold and goods bought are not added up together. */
        daySameKind(rows) { const k = r => ({ ret: 'sale', debt: 'sale', buyret: 'buy' }[r.type] || r.type); return rows.every(r => k(r) === k(rows[0])); },
        dayBadge(r) { const t = DAY[r.type] || { label: r.type, cls: '' }; return { text: t.label, cls: t.cls }; },
        /** Money of a row as it entered (+) or left (−) the shop. */
        dayMoney(r) { const v = U.num(r.paid); return ['buy', 'buyret', 'expense', 'supplier', 'salary'].includes(r.type) || (r.type === 'scrap') ? -v : v; },

        // ---------- an entry without a page of its own: its details, and undoing it
        entryView: null,
        openEntry(table, r) {
            const names = { Expenses: 'مصروف', CustPayments: 'تحصيل من عميل', SupplierPayments: 'سداد مورد', ScrapIn: 'بطاريات قديمة', CustDebts: 'مديونية سابقة' };
            const L = [['التاريخ', U.datetime(r.Date)], ['العميل', r.Customer], ['المورد', r.Supplier_Name], ['البيان', table === 'Expenses' ? this.expDesc(r) : ''], ['العدد', table === 'ScrapIn' ? U.int(r.Qty) : ''], ['الأمبير', r.Amps], ['الوزن', r.Weight ? U.int(r.Weight) + ' كجم' : ''],
                ['الطريقة', table === 'CustDebts' ? '' : ({ Wallet: 'محفظة ' + (r.Wallet_Name || ''), Account: 'خصم من حساب العميل', Trade: 'استبدال على فاتورة ' + this.invoiceNo(r.Invoice_ID), Scrap: 'مقابل بطاريات قديمة' })[r.Method || r.Payment_Method] || 'نقدي (الدرج)'],
                ['ملاحظة', r.Note], ['سجّلها', r.User], ['وقت التسجيل', r.Entered ? U.datetime(r.Entered) : ''], ['الدرج', r.Funds_Updated === false ? 'لم تُحرّك رصيد الدرج أو المحفظة' : '']];
            this.entryView = { table, rec: r, title: names[table] + ' ' + (r.Doc_No || ''), amount: U.num(r.Amount), lines: L.filter(x => x[1]), can: this.isAdmin && !(table === 'ScrapIn' && r.Source === 'TradeIn') && !(table === 'CustPayments' && r.Method === 'Scrap'), reason: '' };
            this.openDialog('entry');
        },
        cancelEntry() {
            const e = this.entryView;
            this.showConfirm('إلغاء ' + e.title.trim() + ' بقيمة ' + U.money(e.amount) + '؟ ترجع الحركة كأنها لم تكن' + (e.table === 'CustDebts' ? '.' : ' ويُعدَّل رصيد الدرج أو المحفظة.'), () => this.apiWrite('cancelEntry', { table: e.table, id: e.rec.ID, reason: e.reason }, 'تم إلغاء الحركة'));
        },

        // ---------- quick entry: one row at a time, any kind, any day
        quick: null,
        get quickTypes() {
            return [['sale', 'بيع', 'sell'], ['buy', 'إضافة بضاعة', ''], ['collect', 'تحصيل', 'collect'], ['expense', 'مصروف', 'expenses'], ['debt', 'مديونية سابقة', ''], ['scrap', 'شراء قديم', 'scrap']]
                .filter(t => (t[2] ? this.can(t[2]) : this.isAdmin) && (t[0] !== 'scrap' || this.feat('app_scrap'))).map(([id, label]) => ({ id, label, icon: DAY[id].icon }));
        },
        _quickRow(type, keep) {
            const k = keep || {};
            return { type, opDate: k.opDate || U.today(), funds: k.funds !== false, kind: k.kind || 'battery', brand: '', size: '', code: '', search: '', customer: '', phone: '', supplierId: k.supplierId || '', qty: 1, price: '', paid: '', _paid: false, method: 'Cash', walletName: '', account: '5100', note: '', amps: '', err: '', override: false, make: null, done: k.done || [] };
        },
        openQuick(type, kind) { const t = this.quickTypes; if (!t.length) return; this.quick = this._quickRow(t.some(x => x.id === type) ? type : t[0].id, { kind }); this.checkQuickKind(); this.openDialog('quick'); },
        setQuickType(t) { this.quick = this._quickRow(t, this.quick); this.checkQuickKind(); },
        /** Kinds offered: what is in the shop when selling, every kind of goods when buying. */
        get quickKinds() { const q = this.quick; return !q ? [] : q.type === 'buy' ? Act.KINDS.filter(k => !k.noStock && k.key !== 'scrap') : this.posKinds.map(k => Act.kind(k.key)).filter(k => k.key !== 'scrap'); },
        _hasKind(k) { return (this.data.Inventory || []).some(p => Act.kindOf(p) === k); },
        /** Nothing of this kind in the shop yet: buying starts with a new product. */
        checkQuickKind() {
            const q = this.quick;
            if (q.type === 'sale' && !this._hasKind(q.kind)) { const k = this.quickKinds[0]; if (k && k.key !== 'service') q.kind = k.key; }
            if (q.type === 'buy' && !q.make && !this._hasKind(q.kind)) this.setQuickNew(true);
        },
        /** A product that is not in the list: described here and created with its first purchase. */
        setQuickNew(on) {
            const q = this.quick, brand = q.brand, size = q.size;
            this.setQuickProduct(null);
            q.make = on ? { Brand: brand, Size: size, Type: '', Origin: '', Volt: '12', Selling_Price: '', Product_Name: '' } : null;
            if (!on) { q.brand = ''; q.size = ''; this.onQuickFacet(); }
        },
        get quickNamed() { return !!this.quick && ['battery', 'tire'].includes(this.quick.kind); },
        /** The new product as a record, its name written from its parts unless it is of a kind named by hand. */
        get quickMake() {
            const q = this.quick, m = q && q.make; if (!m) return null;
            const o = { Kind: q.kind, Brand: m.Brand.trim(), Selling_Price: U.num(m.Selling_Price) };
            if (this.quickNamed) { Object.assign(o, { Size: String(m.Size).trim(), Type: m.Type.trim(), Origin: q.kind === 'tire' ? m.Origin.trim() : '' }); if (q.kind === 'battery') o.Volt = m.Volt; else o.Size = Act.shopSize(o.Size); }
            else delete o.Brand;
            o.Product_Name = this.quickNamed ? Act.makeName(o) : m.Product_Name.trim();
            return o;
        },
        /** The new product is already in the shop: its quantity grows instead of being written twice. */
        get quickSame() {
            const o = this.quickMake; if (!o || (this.quickNamed ? !o.Size : !o.Product_Name)) return null;
            const key = Act.sameKey(o), name = Act.norm(o.Product_Name);
            return (this.data.Inventory || []).find(p => Act.kindOf(p) === o.Kind && (this.quickNamed ? Act.sameKey(p) === key : Act.norm(p.Product_Name) === name)) || null;
        },
        /** Products of the kind picked, narrowed by brand and size (or by what was typed). */
        get quickMatches() {
            const q = this.quick; if (!q) return [];
            if (q.search.trim()) return this.findProducts(q.search, 30, p => (q.type === 'sale' || !Act.noStock(p)) && Act.kindOf(p) !== 'scrap');
            return (this.data.Inventory || []).filter(p => Act.kindOf(p) === q.kind && (!q.brand || p.Brand === q.brand) && (!q.size || p.Size === q.size));
        },
        quickFacet(field) {
            const q = this.quick; if (!q) return [];
            const other = field === 'Brand' ? 'Size' : 'Brand', pick = field === 'Brand' ? q.size : q.brand;
            const list = U.uniq((this.data.Inventory || []).filter(p => Act.kindOf(p) === q.kind && (!pick || p[other] === pick)).map(p => String(p[field] || '')).filter(Boolean));
            return field === 'Size' ? list.sort(Act.bySize) : list.sort((a, b) => a.localeCompare(b, 'ar'));
        },
        get quickProduct() { return this.quick && this.quick.code ? this.invByCode(this.quick.code) : null; },
        onQuickFacet() { const m = this.quickMatches; this.setQuickProduct(m.length === 1 ? m[0] : null); },
        setQuickKind(k) { const q = this.quick, was = !!q.make; q.kind = k; q.brand = ''; q.size = ''; q.search = ''; q.make = null; this.setQuickProduct(null); this.onQuickFacet(); if (was) this.setQuickNew(true); else this.checkQuickKind(); },
        setQuickProduct(p) {
            const q = this.quick;
            q.code = p ? String(p.Code) : ''; q.err = ''; q.override = false;
            if (p) { q.search = ''; q.kind = Act.kindOf(p); q.brand = p.Brand || ''; q.size = p.Size || ''; q.price = (q.type === 'buy' ? U.num(p.Last_Cost || p.Cost_Price) : U.num(p.Selling_Price)) || q.price; }
            this.syncQuick();
        },
        get quickTotal() { const q = this.quick; return q ? r2(U.num(q.price) * (['sale', 'buy'].includes(q.type) ? U.num(q.qty) : 1)) : 0; },
        get quickRest() { return this.quick ? Math.max(0, r2(this.quickTotal - U.num(this.quick.paid))) : 0; },
        /** Paid follows the total until someone types another amount. */
        syncQuick() { const q = this.quick; if (q && !q._paid) q.paid = this.quickTotal || ''; },
        async submitQuick(again) {
            const q = this.quick, name = String(q.customer || '').trim(), base = { opDate: this.isAdmin ? q.opDate : U.today(), funds: this.isAdmin ? q.funds : true };
            q.err = '';
            const bad = t => { q.err = t; };
            if (q.method === 'Wallet' && !q.walletName) return bad('اختر المحفظة');
            let res, text;
            if (q.type === 'sale' || q.type === 'buy') {
                const fresh = q.type === 'buy' ? this.quickMake : null, p = fresh ? this.quickSame || fresh : this.quickProduct;
                if (fresh && (this.quickNamed ? !fresh.Size : !fresh.Product_Name)) return bad(this.quickNamed ? 'اكتب الماركة والمقاس' : 'اكتب اسم الصنف');
                if (!p) return bad('اختر الصنف');
                if (!(U.num(q.qty) > 0)) return bad('اكتب العدد');
                if (q.type === 'sale') {
                    if (!U.num(q.price)) return bad('اكتب السعر');
                    res = await this.quickSale(Object.assign({ code: p.Code, name: p.Product_Name, qty: q.qty, total: this.quickTotal, paid: q.paid === '' ? 0 : q.paid, customer: name, phone: q.phone, method: q.method, walletName: q.walletName, note: q.note, override: q.override }, base));
                    if (res && res.stock && this.isAdmin) { q.askOverride = true; return bad(res.error + ' — علّم «بيع رغم نقص المخزون» ثم احفظ'); }
                } else {
                    if (this.quickRest > 0 && !q.supplierId) return bad('اختر المورد لتسجيل الباقي على حسابه');
                    res = await this.callApi('savePurchaseInvoice', { supplierId: q.supplierId, date: base.opDate, funds: base.funds, vat: false, items: [Object.assign({ code: p.Code || '', name: p.Product_Name, qty: U.num(q.qty), cost: U.num(q.price) }, p.Code ? {} : { make: fresh })], total: this.quickTotal, paymentType: this.quickRest > 0 ? 'Credit' : 'Cash', paid: U.num(q.paid), note: q.note });
                }
                text = (q.type === 'sale' ? 'بيع ' : 'إضافة ') + U.int(q.qty) + ' × ' + p.Product_Name + (this.quickTotal ? ' = ' + U.money(this.quickTotal) : '') + (name ? ' — ' + name : '');
            } else {
                const amount = U.num(q.price);
                if (!(amount > 0) && !(q.type === 'scrap' && q.price !== '')) return bad('اكتب المبلغ');
                if (['collect', 'debt'].includes(q.type) && !real(name)) return bad('اكتب اسم العميل');
                if (q.type === 'collect') res = await this.callApi('receiveCustomerPayment', Object.assign({ customer: name, amount, method: q.method, walletName: q.walletName, note: q.note }, base));
                if (q.type === 'debt') res = await this.callApi('saveDebt', { customer: name, amount, note: q.note, phone: q.phone, opDate: base.opDate });
                if (q.type === 'expense') { if (!q.note.trim()) return bad('اكتب بيان المصروف'); res = await this.callApi('addExpense', Object.assign({ description: q.note.trim(), amount, paymentMethod: q.method, walletName: q.walletName, account: q.account }, base)); }
                if (q.type === 'scrap') res = await this.callApi('buyScrap', Object.assign({ qty: q.qty, amount, method: q.method, walletName: q.walletName, customer: name, phone: q.phone, amps: q.amps, note: q.note }, base));
                text = DAY[q.type].label + ' ' + U.money(amount) + (name ? ' — ' + name : '') + (q.type === 'expense' ? ' — ' + q.note : '');
            }
            if (!(res && res.success)) return bad((res && res.error) || 'تعذر التسجيل');
            if (!again) { this.closeDialog(); return this.showToast('تم تسجيل: ' + text); }
            q.done = [{ text, ref: res.docNo || '', date: base.opDate }].concat(q.done).slice(0, 30);
            const next = q.make && this.quickNamed ? { Brand: q.make.Brand, Size: '', Type: q.make.Type, Origin: q.make.Origin, Volt: q.make.Volt, Selling_Price: '', Product_Name: '' } : null;
            this.quick = this._quickRow(q.type, q);
            if (next) this.quick.make = next; else this.checkQuickKind();          // a brand is usually typed size after size
            this.$nextTick(() => { const el = document.querySelector('[data-quick-first]'); if (el) el.focus(); });
        },

        // =================================================================
        // Revenue & expense settlement of a period, against the cash in custody
        // =================================================================
        stl: { from: U.monthStart(), to: U.today(), opening: '', custody: '', holder: '', note: '', customer: '' },
        setStlPeriod(p) { const t = U.today(); Object.assign(this.stl, p === 'today' ? { from: t, to: t } : p === 'week' ? { from: U.weekStart(), to: t } : p === 'month' ? { from: U.monthStart(), to: t } : p === 'all' ? { from: this.firstDay || t, to: t } : {}); },
        get firstDay() { let d = ''; this.dayRows.forEach(r => { const k = U.toDayKey(r.date); if (k && (!d || k < d)) d = k; }); return d; },
        /** Continue from the day after the last settlement, starting with what was left in custody. */
        stlFromLast() { const s = this.settlementList[0]; if (!s) return; Object.assign(this.stl, { from: U.addDays(s.To, 1), to: U.today(), opening: U.num(s.Custody), holder: s.Holder || this.stl.holder }); },
        get settlementList() { return (this.data.Settlements || []).slice().sort((a, b) => String(b.Date).localeCompare(String(a.Date))); },
        /** Money received and paid in the period, by where it came from. */
        settleFigures(from, to) {
            const inn = {}, out = {}, add = (m, k, cash, wallet) => { const x = m[k] = m[k] || { label: k, cash: 0, wallet: 0, total: 0, count: 0 }; x.cash += cash; x.wallet += wallet; x.total += cash + wallet; x.count++; };
            const names = { 'المبيعات': 'المحصّل من المبيعات', 'تحصيلات العملاء': 'تحصيل مديونيات العملاء', 'الصيانة': 'إيراد الصيانة', 'الشحن': 'إيراد شحن البطاريات', 'الأقساط': 'تحصيل الأقساط', 'الأصول': 'بيع أصول', 'المشتريات': 'مرتجع مشتريات نقدي' };
            const outs = { 'المشتريات': 'بضاعة وسداد موردين', 'المرتجعات': 'مرتجعات مبيعات', 'السكراب': 'شراء بطاريات قديمة', 'الصيانة': 'قطع خارجية ورد عربون (صيانة)', 'الشحن': 'رد عربون (شحن)', 'الأصول': 'شراء أصول' };
            let moved = 0, off = 0;
            this.journal.forEach(j => {
                if (j.journal === 'المحافظ' || !U.inRange(j.date, from, to) || !this.inBranch(j)) return;
                if (j.transfer || j.journal === 'الخزينة') { moved += j.debit - j.credit; return; }
                const w = j.method === 'محفظة';
                if (j.debit) add(inn, names[j.journal] || j.journal, w ? 0 : j.debit, w ? j.debit : 0);
                if (j.credit) add(out, outs[j.journal] || j.journal, w ? 0 : j.credit, w ? j.credit : 0);
                if (j.noFunds) off += j.debit - j.credit;
            });
            // wallets' own movements: the commission is revenue, the owner's money in or out is only moved
            (this.data.Wallets || []).forEach(w => {
                const sign = this.walletTxSign(w);
                if (!sign || w.Source || !U.inRange(w.Date, from, to) || !this.inBranch(w)) return;
                const fee = U.num(w.Fee), net = r2(sign * U.num(w.Amount) + U.num(w.Cash_Effect));
                if (fee) add(inn, 'عمولات المحافظ', 0, fee);
                moved += net - fee;
            });
            const list = m => Object.values(m).map(x => Object.assign(x, { cash: r2(x.cash), wallet: r2(x.wallet), total: r2(x.total) })).sort((a, b) => b.total - a.total);
            const I = list(inn), O = list(out), revenue = r2(U.sum(I, x => x.total)), expenses = r2(U.sum(O, x => x.total));
            return { inn: I, out: O, revenue, expenses, net: r2(revenue - expenses), moved: r2(moved), off: r2(off) };
        },
        get settle() { return this.settleFigures(this.stl.from, this.stl.to); },
        get settleExpected() { return r2(U.num(this.stl.opening) + this.settle.net + this.settle.moved); },
        get settleDiff() { return this.stl.custody === '' ? null : r2(U.num(this.stl.custody) - this.settleExpected); },
        async saveSettlement() {
            const s = this.stl, f = this.settle;
            if (!s.from || !s.to || s.from > s.to) return this.showToast('راجع تاريخ الفترة', 'error');
            if (s.custody === '') return this.showToast('اكتب المبلغ الموجود في العهدة', 'error');
            const ok = await this.apiWrite('saveSettlement', { from: s.from, to: s.to, revenue: f.revenue, expenses: f.expenses, opening: U.num(s.opening), moved: f.moved, custody: U.num(s.custody), holder: s.holder, note: s.note }, 'تم حفظ التصفية');
            if (ok) { s.note = ''; s.custody = ''; }
        },
        settleBadge(d) { return Math.abs(U.num(d)) < 0.01 ? { text: 'مطابق', cls: 'badge-success' } : { text: (U.num(d) < 0 ? 'عجز ' : 'زيادة ') + U.money(Math.abs(U.num(d))), cls: 'badge-danger' }; },

        // =================================================================
        // Prices and stock of many products in one table
        // =================================================================
        grid: { kind: 'battery', brand: '', q: '', edits: {}, pct: '' },
        get gridRows() {
            const g = this.grid;
            return (this.data.Inventory || []).filter(p => Act.kindOf(p) === g.kind && (!g.brand || p.Brand === g.brand) && (!g.q.trim() || Act.match(p, g.q)))
                .sort((a, b) => Act.bySize(a.Size || '', b.Size || '') || String(a.Product_Name).localeCompare(String(b.Product_Name), 'ar'));
        },
        get gridBrands() { return U.uniq((this.data.Inventory || []).filter(p => Act.kindOf(p) === this.grid.kind).map(p => p.Brand).filter(Boolean)).sort((a, b) => a.localeCompare(b, 'ar')); },
        gridVal(p, k) { const e = this.grid.edits[p.Code]; return e && e[k] !== undefined ? e[k] : p[k] === undefined || p[k] === null ? '' : p[k]; },
        gridSet(p, k, v) {
            const e = Object.assign({}, this.grid.edits[p.Code] || {});
            if (v === '' || U.num(v) === U.num(p[k])) delete e[k]; else e[k] = U.num(v);
            const all = Object.assign({}, this.grid.edits);
            if (Object.keys(e).length) all[p.Code] = e; else delete all[p.Code];
            this.grid.edits = all;
        },
        gridEdited(p, k) { const e = this.grid.edits[p.Code]; return !!(e && e[k] !== undefined); },
        get gridCount() { return Object.keys(this.grid.edits).length; },
        /** Raise or lower the shown sale prices by a percentage (rounded to 5 pounds). */
        gridRaise() {
            const pct = U.num(this.grid.pct); if (!pct) return;
            let n = 0;
            this.gridRows.forEach(p => { const v = U.num(this.gridVal(p, 'Selling_Price')); if (v) { this.gridSet(p, 'Selling_Price', Math.round(v * (1 + pct / 100) / 5) * 5); n++; } });
            this.grid.pct = '';
            this.showToast(n ? 'تم تعديل سعر ' + n + ' صنف في الجدول — راجعها ثم احفظ' : 'لا توجد أسعار مسجلة لتعديلها', n ? 'success' : 'warning');
        },
        async saveGrid() {
            const E = this.grid.edits, rows = Object.keys(E).map(code => { const p = this.invByCode(code); return Object.assign({ Code: code, Stock_Was: p ? U.num(p.Stock) : 0 }, E[code]); });
            for (let i = 0; i < rows.length; i += 400) {
                const res = await this.callApi('savePrices', { rows: rows.slice(i, i + 400) });
                if (!(res && res.success)) return this.showToast((res && res.error) || 'تعذر الحفظ', 'error');
            }
            this.grid.edits = {};
            this.showToast('تم حفظ ' + rows.length + ' صنف');
        },

        // =================================================================
        // Import: a data file, or cells pasted from the old sheet
        // =================================================================
        imp: { busy: false, name: '', plan: null, log: [], kind: 'products', text: '', rows: [] },
        IMPORT_KINDS: { products: 'أصناف', customers: 'عملاء', debts: 'مديونيات سابقة', sales: 'فواتير سابقة' },
        async pickImport(ev) {
            const file = ev.target.files && ev.target.files[0]; ev.target.value = '';
            if (!file) return;
            const o = U.parseJSON(await file.text(), null);
            if (o && o.tables) return this.showToast('هذا ملف نسخة احتياطية: استعده من «النسخ الاحتياطي»', 'warning');
            const plan = o ? Object.keys(this.IMPORT_KINDS).filter(k => Array.isArray(o[k]) && o[k].length).map(k => ({ kind: k, rows: o[k] })) : [];
            if (!plan.length) return this.showToast('الملف لا يحتوي بيانات يمكن استيرادها', 'error');
            this.imp = Object.assign(this.imp, { name: file.name, plan, log: [] });
        },
        async runImport(plan) {
            if (this.imp.busy) return;
            this.imp.busy = true; this.imp.log = [];
            try {
                for (const step of plan) {
                    const t = { kind: step.kind, added: 0, skipped: 0, bad: 0, error: '' };
                    for (let i = 0; i < step.rows.length && !t.error; i += 200) {
                        const res = await this.callApi('importRows', { kind: step.kind, rows: step.rows.slice(i, i + 200) });
                        if (res && res.success) { t.added += U.num(res.added); t.skipped += U.num(res.skipped); t.bad += U.num(res.bad); } else t.error = (res && res.error) || 'تعذر الاستيراد';
                        await new Promise(r => setTimeout(r, 250));          // the live data catches up before the next batch looks for duplicates
                    }
                    if (step.kind === 'products' && !t.error) t.updated = await this.fillProducts(step.rows);
                    this.imp.log = this.imp.log.concat(t);
                    if (t.error) break;
                }
                this.imp.plan = null;
                const bad = this.imp.log.find(x => x.error);
                this.showToast(bad ? bad.error : 'تم الاستيراد', bad ? 'error' : 'success');
            } finally { this.imp.busy = false; }
        },
        /** A product that is already here is not added twice; its empty prices, and its stock if it never moved, are filled from the file. */
        async fillProducts(rows) {
            const sign = Act.sameKey;
            const all = this.data.Inventory || [], bySign = {}, byName = {}, moved = new Set(), edits = {};
            all.forEach(p => { if (p.Brand || p.Size) bySign[sign(p)] = p; byName[Act.norm(p.Product_Name)] = p; });
            (this.data.Sales || []).forEach(s => this.saleItems(s).forEach(i => moved.add(String(i.code))));
            (this.data.Purchases || []).forEach(x => (U.parseJSON(x.Items || x.Items_JSON, []) || []).forEach(i => moved.add(String(i.code))));
            rows.forEach(r => {
                const o = Object.assign({}, r, { Kind: r.Kind || Act.kindOf(r) }), p = (r.Code && this.invByCode(r.Code)) || ((o.Brand || o.Size) && bySign[sign(o)]) || byName[Act.norm(r.Product_Name || Act.makeName(o))];
                if (!p || Act.noStock(p)) return;
                const e = {};
                ['Cost_Price', 'Selling_Price', 'Wholesale_Price'].forEach(k => { if (U.num(r[k]) > 0 && !U.num(p[k])) e[k] = U.num(r[k]); });
                if (U.num(r.Stock) && !U.num(p.Stock) && !moved.has(String(p.Code))) e.Stock = U.num(r.Stock);
                if (Object.keys(e).length) edits[p.Code] = Object.assign({ Code: p.Code, Stock_Was: U.num(p.Stock) }, e);
            });
            const list = Object.values(edits);
            for (let i = 0; i < list.length; i += 400) { const res = await this.callApi('savePrices', { rows: list.slice(i, i + 400) }); if (!(res && res.success)) return 0; }
            return list.length;
        },
        /** Cells copied from the sheet (tab separated). The first row may hold the headings. */
        parsePaste(kind, text) {
            const H = {
                Product_Name: /^(الصنف|المنتج|اسم (الصنف|المنتج))$/, Kind: /^(البيان|التصنيف|القسم|الفئه)$/, Brand: /^(الماركه|النوع|الشركه)$/, Type: /^(الوصف|نوع البطاريه|الطراز)$/, Origin: /^(المنشا|بلد المنشا|البلد|بلد الصنع)$/, Size: /^(المقاس|الامبير|السعه)$/,
                Stock: /^(المخزون|الكميه|الرصيد|العدد)$/, Cost_Price: /^(سعر الشراء|التكلفه|الشراء)$/, Selling_Price: /^(سعر البيع|السعر|البيع)$/, Code: /^(الكود|كود)$/,
                Name: /^(الاسم|العميل|اسم العميل)$/, Phone: /^(الهاتف|التليفون|الموبايل|رقم الهاتف)$/, Address: /^(العنوان)$/, Notes: /^(ملاحظات|ملاحظه)$/, Amount: /^(المديونيه|المتبقي|المبلغ|الرصيد|عليه)$/, Date: /^(التاريخ|تاريخ)$/
            };
            const def = { products: ['Kind', 'Brand', 'Size', 'Stock', 'Cost_Price', 'Selling_Price'], customers: ['Name', 'Phone', 'Address', 'Notes'], debts: ['Name', 'Amount', 'Date', 'Notes'] }[kind];
            const lines = String(text || '').split(/\r?\n/).map(l => l.split('\t').map(c => c.trim())).filter(l => l.some(Boolean));
            if (!lines.length) return [];
            const allowed = kind === 'products' ? ['Product_Name', 'Kind', 'Brand', 'Type', 'Origin', 'Size', 'Stock', 'Cost_Price', 'Selling_Price', 'Code'] : kind === 'customers' ? ['Name', 'Phone', 'Address', 'Notes', 'Amount'] : ['Name', 'Amount', 'Date', 'Notes', 'Phone'];
            const heads = lines[0].map(h => allowed.find(k => H[k].test(Act.norm(h))) || '');
            const titled = heads.filter(Boolean).length >= Math.min(2, lines[0].filter(Boolean).length), cols = titled ? heads : def;
            const number = v => { const n = Act.latin(v).replace(/[^\d.\-]/g, ''); return n === '' ? '' : Number(n); };
            const day = v => { const p = Act.latin(v).split(/[^\d]+/).filter(Boolean); if (p.length !== 3) return ''; const [y, m, d] = p[0].length === 4 ? p : [p[2], p[1], p[0]]; return y.length === 4 ? y + '-' + m.padStart(2, '0') + '-' + d.padStart(2, '0') : ''; };
            return (titled ? lines.slice(1) : lines).map(l => {
                const o = {}; cols.forEach((k, i) => { if (k && l[i]) o[k] = l[i]; });
                ['Stock', 'Cost_Price', 'Selling_Price', 'Amount'].forEach(k => { if (o[k] !== undefined) o[k] = number(o[k]); });
                if (o.Date) o.Date = day(o.Date);
                if (kind === 'products') { const k = Act.kindOf({ Category: String(o.Kind || '').replace(/^(بطاريات|بطاريه)$/, 'بطارية') }); o.Kind = k; if (!o.Product_Name && !o.Brand && !o.Size) return null; return o; }
                if (!o.Name) return null;
                return kind === 'debts' ? { Customer: o.Name, Amount: o.Amount, Date: o.Date || '', Note: o.Notes || '', Phone: o.Phone || '' } : o;
            }).filter(Boolean);
        },
        readPaste() {
            const i = this.imp; i.rows = this.parsePaste(i.kind, i.text); i.log = [];
            if (!i.rows.length) this.showToast('لم أجد صفوفاً: انسخ الخلايا من الشيت والصقها هنا', 'warning');
        },
        async runPaste() { const i = this.imp, rows = i.rows; await this.runImport([{ kind: i.kind, rows }]); if (!i.log.some(x => x.error)) { i.rows = []; i.text = ''; } },
        importRowText(kind, r) { return kind === 'products' ? [r.Product_Name || Act.makeName(r), r.Stock !== undefined && r.Stock !== '' ? 'مخزون ' + r.Stock : '', r.Selling_Price ? 'بيع ' + r.Selling_Price : ''].filter(Boolean).join(' — ') : kind === 'debts' ? r.Customer + ' — ' + U.money(r.Amount) + (r.Date ? ' — ' + r.Date : '') : [r.Name, r.Phone, r.Address].filter(Boolean).join(' — '); },

        // =================================================================
        // Where the data lives: this device, or the platform's Firebase project
        // =================================================================
        cloud: { open: false, text: '', error: '', shops: [], pick: '', moving: false },
        get dbProject() { return (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.projectId) || ''; },
        get cloudFixed() { return !!(window.LocalDB && LocalDB.fixed); },
        /** Workshops recorded on this device before it was connected, not moved yet. */
        async checkLocalData() {
            if (this.localMode || !window.LocalDB) return;
            this.cloud.shops = await LocalDB.waiting().catch(() => []);
            this.cloud.pick = (this.cloud.shops[0] || {}).code || '';
        },
        async connectCloud() {
            const cfg = LocalDB.parseConfig(this.cloud.text);
            if (!cfg) { this.cloud.error = 'النص غير مكتمل: انسخ كود الإعداد كاملاً من Firebase (فيه apiKey و projectId).'; return; }
            this.cloud.error = '';
            const go = async () => {
                await Server.logout().catch(() => { });
                localStorage.removeItem('wsh_session');
                LocalDB.setConfig(cfg);
                location.hash = ''; location.reload();
            };
            if (!this.isLoggedIn && !(await LocalDB.shops()).length) return go();          // nothing on this device yet: nothing to warn about
            this.showConfirm('ربط هذا الجهاز بمشروع Firebase «' + cfg.projectId + '»؟ بيانات الجهاز الحالية تبقى محفوظة عليه، ويمكنك نقلها للسحابة بعد الدخول.', go, false);
        },
        disconnectCloud() {
            this.showConfirm('فصل هذا الجهاز عن المشروع السحابي والرجوع لبيانات الجهاز؟ بيانات السحابة لا تتأثر.', async () => {
                await Server.logout().catch(() => { });
                localStorage.removeItem('wsh_session');
                LocalDB.setConfig(null);
                location.hash = ''; location.reload();
            });
        },
        /** Something was recorded in this account already (more than what every new workshop starts with): moving the device's
            data over it would replace its stock, its customers' debts and its drawer. */
        get accountUsed() {
            const own = ['Users', 'Audit', 'Config', 'Settings', 'Counters'];
            return Server.TABLES.some(t => !own.includes(t) && (this.data[t] || []).some(r => t !== 'Inventory' || !['service', 'scrap'].includes(r.Kind)));
        },
        /** False when the account has its own work, unless it came from this same move, cut short before it ended. */
        get canMove() { return !this.accountUsed || localStorage.getItem('wsh_moving') === this.cloud.pick + '>' + this.shopCode; },
        async moveToCloud() {
            if (!this.canMove) return this.showToast('الحساب ده عليه شغل متسجل، والنقل هيستبدل أرصدته: انقل لحساب ورشة جديد', 'error');
            if (!this.isOnline) return this.showToast('نقل البيانات يحتاج اتصالاً بالإنترنت', 'error');
            const from = this.cloud.pick, dump = await LocalDB.exportData(from);
            this.showConfirm('نقل ' + dump.count + ' سجل من هذا الجهاز إلى حساب «' + this.shopName + '» على السحابة؟ السجلات بنفس الرقم تُستبدل. المستخدمون لا يُنقلون: أضفهم من الإعدادات.', async () => {
                this.cloud.moving = true; this.loadingCount++; this.loading = true;
                localStorage.setItem('wsh_moving', from + '>' + this.shopCode);
                const res = await Server.restoreData(dump, this.apiCtx);
                if (!res || res.success || (!res.partial && !this.accountUsed)) localStorage.removeItem('wsh_moving');
                this.cloud.moving = false; this.loadingCount = Math.max(0, this.loadingCount - 1); this.loading = this.loadingCount > 0;
                if (res && res.success) { localStorage.setItem('wsh_moved_' + from, U.today()); this.checkLocalData(); }
                this.showToast(res && res.success ? 'تم نقل ' + res.count + ' سجل إلى السحابة' : (res && res.error) || 'تعذر النقل', res && res.success ? 'success' : 'error');
            }, false);
        }
    };
})();
