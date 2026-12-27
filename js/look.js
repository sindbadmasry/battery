/* =====================================================================
   Product look: what a product card shows instead of plain initials.
   1. the product photo (Inventory.Image, a small JPEG data URL)
   2. batteries and tires: the kind, the size in big letters (what the
      customer asks for) and the brand, each brand in its own colour
   3. an icon for the kind of product (service, oil, rims, scrap...)
   ===================================================================== */
(function () {
    /** Colours of the brands sold by the shop; any other brand gets a steady colour of its own. */
    const BRANDS = [
        { bg: ['#b91c1c', '#ef4444'], re: /نسر/ }, { bg: ['#166534', '#22c55e'], re: /كلورايد/ }, { bg: ['#1f2937', '#4b5563'], re: /جيرمن/ },
        { bg: ['#1d4ed8', '#3b82f6'], re: /جي ?بي/ }, { bg: ['#7c2d12', '#c2410c'], re: /يا ?ساكا|ياسا/ }, { bg: ['#0e7490', '#0891b2'], re: /اوتولين/ },
        { bg: ['#5b21b6', '#7c3aed'], re: /ادلر/ }, { bg: ['#1e3a8a', '#3b82f6'], re: /فارتا/ }, { bg: ['#991b1b', '#dc2626'], re: /بوش|بريد ?جستون/ },
        { bg: ['#0f766e', '#14b8a6'], re: /لاسا/ }, { bg: ['#9a3412', '#ea580c'], re: /لونج|لينج/ }, { bg: ['#1e40af', '#6366f1'], re: /اطلس/ },
        { bg: ['#334155', '#64748b'], re: /ديستون/ }, { bg: ['#3f6212', '#65a30d'], re: /ويست ?ليك/ }, { bg: ['#1e3a8a', '#2563eb'], re: /ميشلان/ },
        { bg: ['#854d0e', '#b45309'], re: /بيريللي/ }, { bg: ['#1e40af', '#3b82f6'], re: /جوديير/ }, { bg: ['#9d174d', '#ec4899'], re: /هايدا|برنكس/ }
    ];
    const DARK = ['#1D4ED8', '#0F766E', '#B45309', '#7C3AED', '#BE185D', '#0E7490', '#4D7C0F', '#9A3412', '#334155', '#4338CA'];
    /** Other products (icons): the first match wins. */
    const KINDS = [
        { icon: 'fa-plug-circle-bolt', c: '#b45309', re: /(شاحن|كابل|وصل[ةه]|كلابس)/ },
        { icon: 'fa-lightbulb', c: '#ca8a04', re: /(لمب|كشاف|ليد|زنون)/ },
        { icon: 'fa-oil-can', c: '#92400e', re: /(زيت|فلتر|تيل|سائل|مي[اةه].*(بطاري|رديتر)|كولنت)/ },
        { icon: 'fa-gauge', c: '#0369a1', re: /(بلف|ضغط|عيار)/ },
        { icon: 'fa-bolt', c: '#ca8a04', re: /(دينامو|مارش|كهرب|فيوز|كتاوت)/ }
    ];
    const memo = new Map();
    const tint = (hex, a) => {
        const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
        const mix = v => Math.round(v + (255 - v) * a);
        return 'rgb(' + mix(r) + ',' + mix(g) + ',' + mix(b) + ')';
    };
    const hash = s => { let h = 0; for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
    function compute(p) {
        if (p.Image && /^data:image\//.test(p.Image)) return { type: 'img', src: p.Image };
        const name = String(p.Product_Name || p.name || ''), k = Act.kindOf(p), K = Act.kind(k);
        const brand = String(p.Brand || '').trim(), size = Act.latin(p.Size || '').trim();
        if ((k === 'battery' || k === 'tire') && (brand || size)) {
            const b = BRANDS.find(x => x.re.test(Act.norm(brand || name)));
            const c = DARK[hash(brand || name) % DARK.length];
            const bg = b ? b.bg : [c, tint(c, .35)];
            const word = k === 'battery' && /^\d/.test(size) ? size + ' A' : size;
            return {
                type: 'brand', brand: word || brand, model: [word ? brand : '', p.Origin || p.Type || ''].filter(Boolean).join(' • '),
                kindIcon: K.icon, long: word.length > 9,
                style: 'background:linear-gradient(135deg,' + bg[0] + ',' + bg[1] + ');color:#fff'
            };
        }
        const special = k === 'service' || k === 'scrap' ? null : KINDS.find(x => x.re.test(Act.norm(name)) || x.re.test(name));
        const hex = special ? special.c : K.color;
        return {
            type: 'icon', icon: special ? special.icon : K.icon,
            style: 'background:linear-gradient(135deg,' + tint(hex, .86) + ',' + tint(hex, .72) + ');color:' + hex
        };
    }
    window.Look = {
        of(p) {
            if (!p) return { type: 'icon', icon: 'fa-box-open', style: '' };
            const key = [p.Code, p.Product_Name, p.Kind, p.Category, p.Brand, p.Size, p.Origin, p.Type, p.Image ? p.Image.length + p.Image.slice(-24) : ''].join('|');
            let v = memo.get(key);
            if (!v) { v = compute(p); if (memo.size > 3000) memo.clear(); memo.set(key, v); }
            return v;
        },
        /** Inner HTML of a card picture (the container takes class 'p-look is-<type>' and the style). */
        html(p) {
            const v = this.of(p), esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
            if (v.type === 'img') return '<img src="' + esc(v.src) + '" alt="" loading="lazy" decoding="async">';
            if (v.type === 'brand') {
                return '<span class="p-brand' + (v.long ? ' is-long' : '') + '">' + (v.brand ? '<b dir="auto">' + esc(v.brand) + '</b>' : '') +
                    (v.model ? '<small>' + esc(v.model) + '</small>' : '') + '</span><i class="fa-solid p-kind ' + esc(v.kindIcon) + '"></i>';
            }
            return '<i class="fa-solid p-icon ' + esc(v.icon) + '"></i>';
        },
        /** Shrink a picked photo to a small JPEG for the product card (longest side `max`, white background). */
        thumb(file, max = 256) {
            return new Promise((resolve, reject) => {
                if (!file || !/^image\//.test(file.type)) return reject(new Error('اختر صورة'));
                const img = new Image(), url = URL.createObjectURL(file);
                img.onload = () => {
                    const k = Math.min(1, max / Math.max(img.width, img.height));
                    const w = Math.max(1, Math.round(img.width * k)), h = Math.max(1, Math.round(img.height * k));
                    const c = document.createElement('canvas'); c.width = w; c.height = h;
                    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
                    URL.revokeObjectURL(url);
                    let q = 0.78, out = c.toDataURL('image/jpeg', q);
                    while (out.length > 60000 && q > 0.35) { q -= 0.1; out = c.toDataURL('image/jpeg', q); }
                    resolve(out);
                };
                img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('تعذر قراءة الصورة')); };
                img.src = url;
            });
        }
    };
})();
