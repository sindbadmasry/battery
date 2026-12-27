/* =====================================================================
   The trade: what a tire & battery workshop sells, repairs and charges.
   Kinds of products, brands, sizes and how they are written, workshop
   services, repair and charging stages, and the ready-made product list.
   Pure data and helpers (no screen, no database): used by the embedded
   server, the screens, the product cards and the public catalog.
   ===================================================================== */
(function () {
    'use strict';
    /** Product kinds. `cat` is the category name kept on the product; codes of a kind start from `base`. */
    const KINDS = [
        { key: 'battery', cat: 'بطارية', plural: 'بطاريات', icon: 'fa-car-battery', color: '#1D4ED8', base: 1000 },
        { key: 'tire', cat: 'كاوتش', plural: 'كاوتش', icon: 'fa-tire', color: '#374151', base: 2000 },
        { key: 'rim', cat: 'جنوط', plural: 'جنوط', icon: 'fa-compact-disc', color: '#0E7490', base: 3000 },
        { key: 'tube', cat: 'داخلي', plural: 'داخلي', icon: 'fa-life-ring', color: '#7C3AED', base: 3000 },
        { key: 'oil', cat: 'زيوت وسوائل', plural: 'زيوت وسوائل', icon: 'fa-oil-can', color: '#B45309', base: 3000 },
        { key: 'part', cat: 'قطع غيار', plural: 'قطع غيار', icon: 'fa-gears', color: '#475569', base: 3000 },
        { key: 'acc', cat: 'إكسسوارات', plural: 'إكسسوارات', icon: 'fa-plug-circle-bolt', color: '#BE185D', base: 3000 },
        { key: 'service', cat: 'خدمة', plural: 'خدمات الورشة', icon: 'fa-screwdriver-wrench', color: '#0F766E', base: 9000, noStock: true },
        { key: 'scrap', cat: 'سكراب', plural: 'سكراب (قديم)', icon: 'fa-recycle', color: '#15803D', base: 8000 },
        { key: 'other', cat: 'صنف عام', plural: 'أصناف عامة', icon: 'fa-box-open', color: '#6B7280', base: 3000 }
    ];
    const byKey = {}, byCat = {};
    KINDS.forEach(k => { byKey[k.key] = k; byCat[k.cat] = k; });

    const BRANDS = {
        battery: ['نسر', 'كلورايد', 'جيرمن', 'جي بي', 'يا ساكا', 'اوتولين', 'ادلر', 'فارتا', 'بوش', 'هانكوك', 'اكسايد', 'ايه سي ديلكو'],
        tire: ['لاسا', 'لونج لونج', 'لينج لونج', 'لونج', 'لونج مارش', 'بريد جستون', 'اطلس', 'ديستون', 'ويست ليك', 'لانكستر', 'رودنج', 'فورتين', 'وترفال', 'تارازان', 'هايدا', 'برنكس', 'جي تي', 'سومونو', 'فوكس', 'ميلر', 'سفاري', 'بيراميدز', 'شنابر', 'ميشلان', 'بيريللي', 'جوديير', 'هانكوك', 'كومهو', 'يوكوهاما', 'دنلوب', 'كونتيننتال']
    };
    const ORIGINS = ['مصري', 'تايلندي', 'صيني', 'تركي', 'اندونيسي', 'هندي', 'كوري', 'ياباني', 'ألماني', 'إيطالي', 'فرنسي', 'تشيكي'];
    const TYPES = {
        battery: ['جافة', 'مياه', 'جل (Gel)', 'AGM / ستارت ستوب'],
        tire: ['سلك', 'خط', 'تيوبلس', 'بداخلي', 'شتوي', 'كل المواسم']
    };
    const VOLTS = ['12', '6', '24', '48'];
    const SIZES = {
        battery: ['35', '40', '45', '50', '55', '60', '65', '70', '75', '80', '90', '100', '120', '135', '150', '170', '175', '180', '200', '225'],
        tire: ['توكتوك', '12/500', '13/70/175', '13/70/185', '14/60/185', '14/65/185', '14/70/175', '14/70/185', '14/70/195', '14/75/205', '14/195', '15/65/185', '15/65/195', '15/65/205', '15/70/225', '15/195', '15/215', '16/55/205', '16/60/215', '17/45/225', '17/50/225', '18/45/225']
    };

    // ------------------------------------------------------------------ text
    const latin = s => String(s === undefined || s === null ? '' : s).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
    /** Search form of a text: Arabic letters unified, Arabic digits turned to latin ones. */
    const norm = s => latin(s).toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[إأآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/ؤ/g, 'و').replace(/ئ/g, 'ي').trim();
    /** Car plate as a key: "س ص ع ١٢٣٤" and "سصع 1234" are the same car. */
    const plateKey = s => norm(s).replace(/[\s\-_.|/\\]+/g, '').toUpperCase();

    // ------------------------------------------------------------------ kinds
    function kindOf(p) {
        if (!p) return 'other';
        const k = p.Kind || p.kind;
        if (k && byKey[k]) return k;
        const c = String(p.Category || p.category || '').trim();
        if (byCat[c]) return byCat[c].key;
        if (/بطاري/.test(c)) return 'battery';
        if (/كاوتش|[اإ]طار/.test(c)) return 'tire';
        if (/خدم/.test(c)) return 'service';
        if (/سكراب|خرد/.test(c)) return 'scrap';
        return 'other';
    }
    const kind = k => byKey[k] || byKey.other;
    /** Kind of a category typed by hand ('' when it is none of ours). */
    const kindOfCat = c => (byCat[String(c || '').trim()] || {}).key || '';
    /** Services are sold without stock: no quantity, no cost, no count. */
    const noStock = p => !!kind(kindOf(p)).noStock;

    // ------------------------------------------------------------------ tire sizes
    /** Reads a tire size written the shop way (rim/profile/width: 13/70/185) or the way it is printed
        on the tire (185/70R13), and the short ones (14/195, 195R14, 12/500). null when it is not a size. */
    function parseTire(s) {
        const t = latin(s).trim();
        let n = (t.match(/\d+(?:\.\d+)?/g) || []).map(Number);
        if (n.length === 1 && /^\d{7}$/.test(t)) n = [Number(t.slice(0, 3)), Number(t.slice(3, 5)), Number(t.slice(5))];
        const rim = x => x >= 6 && x <= 24;
        if (n.length >= 3) {
            const [a, b, c] = n;
            if (rim(a) && c >= 100) return { r: a, a: b, w: c };
            if (rim(c) && a >= 100) return { r: c, a: b, w: a };
            return null;
        }
        if (n.length === 2) {
            const [a, b] = n;
            if (rim(a) && b >= 100) return { r: a, a: 0, w: b };
            if (rim(b) && a >= 100) return { r: b, a: 0, w: a };
            if (rim(b) && a < 12 && /\./.test(t)) return { r: b, a: 0, w: Math.round(a * 100) };   // 5.00-12
        }
        return null;
    }
    /** The way the shop writes it: rim / profile / width. */
    function shopSize(s) { const x = parseTire(s); return x ? x.r + '/' + (x.a ? x.a + '/' : '') + x.w : latin(s).trim(); }
    /** The way it is printed on the tire: width / profile R rim. */
    function tireMark(s) {
        const x = parseTire(s);
        if (!x) return '';
        if (x.w >= 400) return (x.w / 100).toFixed(2) + '-' + x.r;
        return x.w + (x.a ? '/' + x.a : '') + 'R' + x.r;
    }
    const rimOf = s => { const x = parseTire(s); return x ? x.r : 0; };
    /** Size as shown to people: a battery capacity or a tire size. */
    function sizeText(p) {
        const s = latin(p && (p.Size || p.size)).trim(), k = kindOf(p);
        if (!s) return '';
        return k === 'battery' && /^\d+(\.\d+)?$/.test(s) ? s + ' أمبير' : s;
    }
    /** Order of sizes: tires by rim, profile, width; batteries by capacity; words last. */
    function sizeOrder(s) {
        const x = parseTire(s);
        if (x) return x.r * 1e7 + x.a * 1e4 + x.w;
        const n = Number(latin(s));
        return isFinite(n) && String(s).trim() ? n : 1e12;
    }
    const bySize = (a, b) => (sizeOrder(a) - sizeOrder(b)) || String(a).localeCompare(String(b), 'ar');

    /** Product name made from its parts: «بطارية نسر جافة 90 أمبير», «كاوتش لاسا تركي 13/70/185». */
    function makeName(p) {
        const k = kindOf(p), one = v => String(v || '').trim();
        if (k === 'battery') return [byKey.battery.cat, one(p.Brand), one(p.Type), sizeText(p), one(p.Volt) && one(p.Volt) !== '12' ? one(p.Volt) + ' فولت' : ''].filter(Boolean).join(' ');
        if (k === 'tire') return [byKey.tire.cat, one(p.Brand), one(p.Origin), one(p.Size) ? shopSize(p.Size) : '', one(p.Type)].filter(Boolean).join(' ');
        return [one(p.Brand), one(p.Size)].filter(Boolean).join(' ');
    }

    // ------------------------------------------------------------------ search
    const memo = new WeakMap();
    /** Everything a product can be found by, a tire size in all its forms included. */
    function searchText(p) {
        let v = memo.get(p);
        if (v !== undefined) return v;
        const parts = [p.Product_Name, p.Code, p.Barcode, p.Category, p.Brand, p.Size, p.Type, p.Origin, p.Attrs];
        if (kindOf(p) === 'tire' && p.Size) {
            const x = parseTire(p.Size);
            if (x) parts.push(tireMark(p.Size), x.w + '/' + (x.a ? x.a + '/' : '') + x.r, '' + x.w + (x.a || '') + x.r);
        }
        v = norm(parts.filter(Boolean).join(' '));
        memo.set(p, v);
        return v;
    }
    /** Every word of the query must be found somewhere in the product. */
    function match(p, q) {
        const words = norm(q).split(/\s+/).filter(Boolean);
        if (!words.length) return true;
        const t = searchText(p);
        if (words.every(w => t.includes(w))) return true;
        const x = kindOf(p) === 'tire' ? parseTire(q) : null;                    // 185/70/13 or 185 70 13 finds 13/70/185
        const y = x && parseTire(p.Size);
        return !!(y && x.r === y.r && x.w === y.w && (!x.a || x.a === y.a));
    }

    // ------------------------------------------------------------------ workshop
    /** Repairs and battery charging share the same five steps (3 = ready, 4 = delivered) under different names. */
    const STAGES = {
        repair: ['تم الاستلام', 'جاري الفحص', 'جاري العمل', 'جاهز للتسليم', 'تم التسليم'],
        charge: ['في الانتظار', 'على الشاحن', 'اختبار بعد الشحن', 'جاهز للتسليم', 'تم التسليم']
    };
    const jobKind = m => (m && (m.Kind === 'charge' || m.kind === 'charge') ? 'charge' : 'repair');
    const stagesOf = m => STAGES[jobKind(m)];
    function stageIndex(m, status) {
        const s = String(status !== undefined ? status : (m && m.Status) || ''), i = stagesOf(m).indexOf(s);
        if (i >= 0) return i;
        return isDelivered(s) ? 4 : /جاهز|Ready/i.test(s) ? 3 : /العمل|[اإ]صلاح|اختبار/.test(s) ? 2 : /فحص|الشاحن/.test(s) ? 1 : 0;
    }
    /** «جاهز للتسليم» is not delivered yet: only the last step is. */
    const isDelivered = s => /^(تم التسليم|delivered)$/i.test(String(s || '').trim());
    /** Ways of charging: usual hours on the charger, and the service whose price is proposed. */
    const CHARGE_TYPES = [
        { key: 'normal', label: 'عادي (بطيء)', hours: 10, service: 'S12' },
        { key: 'fast', label: 'سريع', hours: 3, service: 'S13' },
        { key: 'revive', label: 'إنعاش / معالجة', hours: 24, service: 'S14' }
    ];
    /** What a resting 12 V battery says about its state of charge. */
    function voltState(v, volt) {
        const base = Number(volt) || 12, x = Number(v) * 12 / base;
        if (!(x > 0)) return null;
        if (x >= 12.6) return { pct: 100, text: 'مشحونة', cls: 'badge-success' };
        if (x >= 12.4) return { pct: 75, text: 'جيدة (75%)', cls: 'badge-success' };
        if (x >= 12.2) return { pct: 50, text: 'متوسطة (50%)', cls: 'badge-warning' };
        if (x >= 12) return { pct: 25, text: 'ضعيفة (25%)', cls: 'badge-warning' };
        if (x >= 10.5) return { pct: 0, text: 'فارغة', cls: 'badge-danger' };
        return { pct: 0, text: 'تالفة غالباً (خلية ميتة)', cls: 'badge-danger' };
    }
    const SERVICES = [
        ['S01', 'تركيب كاوتش'], ['S02', 'ترصيص كاوتش'], ['S03', 'ظبط زوايا'], ['S04', 'لحام كاوتش'], ['S05', 'تبديل وتدوير الكاوتش'],
        ['S06', 'تعبئة نيتروجين'], ['S07', 'تغيير بلف'], ['S08', 'تركيب بطارية'], ['S09', 'كشف كهرباء'], ['S10', 'صيانة دينامو'], ['S11', 'صيانة مارش'],
        ['S12', 'شحن بطارية عادي'], ['S13', 'شحن بطارية سريع'], ['S14', 'إنعاش بطارية'], ['S15', 'خدمة طريق / استدعاء']
    ];
    const SCRAP = { Code: 'SCRAP', Product_Name: 'بطارية قديمة (سكراب)', Category: 'سكراب', Kind: 'scrap' };

    // ------------------------------------------------------------------ ready-made product list
    const B = (brand, type, sizes) => String(sizes).split(',').map(s => ({ Kind: 'battery', Brand: brand, Type: type, Size: s.trim() }));
    const T = (size, list) => list.split('،').map(x => {
        const [brand, origin, type] = x.split(':').map(v => v.trim());
        return { Kind: 'tire', Brand: brand, Origin: origin || '', Size: size, Type: type || '' };
    });
    const LIST = [].concat(
        B('نسر', 'مياه', '150'), B('نسر', 'جافة', '150,200,90,80,70,40'), B('كلورايد', '', '150,100,90,80,70,40'), B('جيرمن', '', '175'),
        B('جي بي', '', '150,90'), B('يا ساكا', '', '90'), B('اوتولين', '', '200'), B('ادلر', '', '90'),
        T('توكتوك', 'ميلر:هندي،لونج مارش،فوكس:هندي،بيراميدز،شنابر،سفاري:هندي'),
        T('12/500', 'فوكس:هندي'),
        T('13/70/175', 'ويست ليك:تايلندي،لونج لونج:تايلندي،لاسا:تركي،اطلس:تايلندي'),
        T('13/70/185', 'لونج لونج:صيني،لونج لونج:تايلندي،لاسا:تركي'),
        T('14/60/185', 'لونج لونج:تايلندي'),
        T('14/65/185', 'لينج لونج:صيني،لونج لونج:تايلندي'),
        T('14/70/175', 'لونج لونج:تايلندي،تارازان:تايلندي'),
        T('14/70/185', 'لينج لونج:صيني،اطلس:تايلندي'),
        T('14/70/195', 'لونج لونج:تايلندي،فورتين:تايلندي،اطلس:تايلندي،وترفال:تركي'),
        T('14/75/205', 'جي تي:اندونيسي:خط'),
        T('14/195', 'هايدا:صيني:سلك،لينج لونج:صيني،لونج لونج:تايلندي،لاسا:تركي،ديستون:تايلندي،بريد جستون،برنكس:تايلندي'),
        T('15/65/185', 'لاسا:تركي'),
        T('15/65/195', 'لونج لونج:تايلندي،لانكستر:تايلندي،رودنج:صيني'),
        T('15/65/205', 'لونج لونج:تايلندي،لانكستر:تايلندي'),
        T('15/70/225', 'لونج لونج:تايلندي،لونج:صيني،لاسا:تركي'),
        T('15/195', 'سومونو:تايلندي،لاسا:تركي'),
        T('15/215', 'ديستون:تايلندي'),
        T('16/55/205', 'بريد جستون،ويست ليك:تايلندي')
    );
    const counters = {};
    /** Codes are fixed: adding the list twice (or on two devices) never makes duplicates. */
    const SEED = LIST.map(p => {
        const k = byKey[p.Kind];
        counters[p.Kind] = (counters[p.Kind] || k.base) + 1;
        const o = Object.assign({ Code: String(counters[p.Kind]), Category: k.cat }, p);
        if (o.Kind === 'battery') o.Volt = '12';
        o.Product_Name = makeName(o);
        return o;
    });
    const seedServices = () => SERVICES.map(([code, name]) => ({ Code: code, Product_Name: name, Kind: 'service', Category: byKey.service.cat }));

    /** Next free code of a kind: batteries from 1001, tires from 2001, everything else from 3001. */
    function nextCode(items, k) {
        const base = kind(k).base, used = new Set();
        let max = base, all = 0;
        (items || []).forEach(i => {
            const c = String(i.Code || '');
            if (!/^\d{1,7}$/.test(c)) return;
            const n = Number(c); used.add(n); all = Math.max(all, n);
            if (n > base && n < base + 1000) max = Math.max(max, n);
        });
        let n = max + 1;
        if (n >= base + 1000) n = Math.max(all, 9999) + 1;
        while (used.has(n)) n++;
        return String(n);
    }

    window.Act = {
        KINDS, BRANDS, ORIGINS, TYPES, VOLTS, SIZES, STAGES, CHARGE_TYPES, SERVICES, SCRAP, SEED, seedServices,
        latin, norm, plateKey, kindOf, kind, kindOfCat, noStock, parseTire, shopSize, tireMark, rimOf, sizeText, sizeOrder, bySize,
        makeName, searchText, match, jobKind, stagesOf, stageIndex, isDelivered, voltState, nextCode
    };
})();
