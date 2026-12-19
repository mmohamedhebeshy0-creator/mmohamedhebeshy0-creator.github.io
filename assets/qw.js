/* قوائم مالية — الطبقة المشتركة بين كل الصفحات
   تعمل من غير أي بناء (no build step): سكربت عادي + مكتبة سوبابيز محلية. */
(function () {
    'use strict';

    var cfg = window.QW_CONFIG || {};
    // المفتاح بيتقرا من الإعدادات بس: publishable لو موجود، وإلا anon.
    var key = cfg.supabasePublishableKey || cfg.supabaseAnonKey || '';
    var configured = !!(cfg.supabaseUrl && key && window.supabase);
    var client = null;

    if (configured) {
        client = window.supabase.createClient(cfg.supabaseUrl, key, {
            auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        });
    }

    var QW = window.QW = {};

    QW.configured = configured;
    QW.brand = cfg.brandName || 'قوائم مالية';

    QW.sb = function () {
        if (!client) throw new Error('سوبابيز مش مضبوط');
        return client;
    };

    QW.esc = function (v) {
        return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    };

    var MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

    QW.fmtDate = function (iso) {
        if (!iso) return '—';
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '—';
        return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear();
    };

    QW.fmtMoney = function (v) {
        if (v === null || v === undefined || v === '') return 'لم يتحدد';
        var n = Number(v);
        if (isNaN(n)) return 'لم يتحدد';
        return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + ' ج.م';
    };

    QW.STATUS = {
        requested: { label: 'مطلوب', cls: 'chip-wait' },
        proof_uploaded: { label: 'مستني تأكيد', cls: 'chip-wait' },
        paid: { label: 'مدفوع', cls: 'chip-paid' },
        delivered: { label: 'متسلّم', cls: 'chip-paid' },
        cancelled: { label: 'ملغي', cls: 'chip-off' }
    };

    QW.chip = function (s) {
        var m = QW.STATUS[s] || { label: s || '—', cls: '' };
        return '<span class="chip ' + m.cls + '">' + QW.esc(m.label) + '</span>';
    };

    QW.METHODS = { bank_transfer: 'تحويل بنكي', vodafone_cash: 'فودافون كاش' };

    /* طرق الدفع اللي بياناتها متكاملة بس. البنك مش بيظهر غير لما يتحط رقم حساب أو آيبان. */
    QW.paymentMethods = function (settings) {
        var out = [];
        if (!settings) return out;
        if (settings.wallet_number) out.push({ key: 'vodafone_cash', label: QW.METHODS.vodafone_cash });
        if (settings.bank_account_number || settings.iban) out.push({ key: 'bank_transfer', label: QW.METHODS.bank_transfer });
        return out;
    };

    /* رسائل الخطأ: نحوّل أكواد سوبابيز لعربي مفهوم */
    QW.errText = function (err) {
        if (!err) return 'حصل خطأ غير متوقع.';
        var m = (err.message || '') + ' ' + (err.error_description || '') + ' ' + (err.code || '');
        var low = m.toLowerCase();
        if (low.indexOf('invalid login') > -1) return 'الإيميل أو كلمة السر غلط.';
        if (low.indexOf('email not confirmed') > -1) return 'لازم تأكد إيميلك الأول من الرسالة اللي بعتناها.';
        if (low.indexOf('already registered') > -1 || low.indexOf('user already') > -1) return 'الإيميل ده متسجل قبل كده. جرّب تدخل.';
        if (low.indexOf('password') > -1 && low.indexOf('6') > -1) return 'كلمة السر لازم 6 حروف على الأقل.';
        if (low.indexOf('rate limit') > -1) return 'حاولت كتير في وقت قصير. استنى شوية وجرّب تاني.';
        if (low.indexOf('not_owner_of_company') > -1) return 'الشركة دي مش على حسابك.';
        if (low.indexOf('order_not_open') > -1) return 'الطلب ده مقفول، مش بيقبل إثبات دفع جديد.';
        if (low.indexOf('not_owner') > -1) return 'العملية دي لصاحب المنتج بس.';
        if (low.indexOf('row-level security') > -1) return 'الصلاحيات مش سامحة بالعملية دي. راجع سياسات قاعدة البيانات.';
        if (low.indexOf('failed to fetch') > -1) return 'مش قادر أوصل للسيرفر. اتأكد من النت ومن supabaseUrl.';
        if (low.indexOf('bucket') > -1) return 'مخزن الملفات مش مضبوط في سوبابيز.';
        return err.message || 'حصل خطأ.';
    };

    QW.toast = function (msg, kind) {
        var host = document.querySelector('.toast-host');
        if (!host) {
            host = document.createElement('div');
            host.className = 'toast-host';
            document.body.appendChild(host);
        }
        var t = document.createElement('div');
        t.className = 'toast' + (kind === 'err' ? ' toast-err' : '');
        t.textContent = msg;
        host.appendChild(t);
        setTimeout(function () { t.remove(); }, 4200);
    };

    /* ---------- الحساب ---------- */
    QW.getSession = async function () {
        if (!configured) return null;
        var res = await client.auth.getSession();
        return (res && res.data && res.data.session) || null;
    };

    QW.getProfile = async function () {
        var s = await QW.getSession();
        if (!s) return null;
        var res = await client.from('profiles').select('*').eq('id', s.user.id).maybeSingle();
        if (res.error) return null;
        return res.data;
    };

    QW.signOut = async function () {
        try { await client.auth.signOut(); } catch (e) { /* ignore */ }
        location.href = '/';
    };

    QW.requireAuth = async function () {
        var s = await QW.getSession();
        if (!s) {
            var next = encodeURIComponent(location.pathname + location.search);
            location.replace('/login/?next=' + next);
            return null;
        }
        var profile = await QW.getProfile();
        return { session: s, profile: profile };
    };

    /* ---------- الهيدر ---------- */
    QW.renderNav = function (active, profile) {
        var host = document.getElementById('qw-nav');
        if (!host) return;

        var items = [
            { k: 'home', href: '/', label: 'الرئيسية' },
            { k: 'tools', href: '/tools/', label: 'الأدوات' },
            { k: 'blog', href: '/blog/', label: 'المدونة' }
        ];
        if (profile) {
            items.push({ k: 'orders', href: '/orders/', label: 'طلباتي' });
            items.push({ k: 'account', href: '/account/', label: 'حسابي' });
        }
        if (profile && profile.role === 'owner') {
            items.push({ k: 'admin', href: '/admin/', label: 'الإدارة' });
        }

        var links = items.map(function (it) {
            return '<a href="' + it.href + '"' + (it.k === active ? ' aria-current="page"' : '') + '>' + it.label + '</a>';
        }).join('');

        if (profile) {
            links += '<a href="#" id="qw-signout">خروج</a>';
        } else {
            links += '<a href="/login/"' + (active === 'login' ? ' aria-current="page"' : '') + '>دخول</a>';
        }

        host.className = 'nav';
        host.innerHTML = '<div class="nav-in">' +
            '<a class="brand" href="/"><span class="brand-mark" aria-hidden="true"></span>' + QW.esc(QW.brand) + '</a>' +
            '<nav class="nav-links">' + links +
            (profile ? '' : '<a class="btn btn-primary btn-sm nav-cta" href="/login/">ابدأ الآن</a>') +
            '</nav>' +
            '</div>';

        var out = document.getElementById('qw-signout');
        if (out) out.addEventListener('click', function (e) { e.preventDefault(); QW.signOut(); });
    };

    /* ---------- لافتة الإعداد ---------- */
    QW.setupBanner = function () {
        if (document.getElementById('qw-setup-banner')) return;
        var b = document.createElement('div');
        b.id = 'qw-setup-banner';
        b.className = 'banner banner-warn';
        b.style.maxWidth = '1060px';
        b.style.margin = '16px auto 0';
        b.innerHTML = '<h3>الموقع لسه مش متوصل بسوبابيز</h3>' +
            '<p class="small" style="margin:0">افتح ملف <b>assets/config.js</b> وحط فيه رابط المشروع والمفتاح العام. ' +
            'من غيرهم الصفحات بتشتغل للعرض بس، والحسابات والطلبات مش هتشتغل.</p>';
        document.body.insertBefore(b, document.body.firstChild);
    };

    /* ---------- تشغيل ---------- */
    QW.boot = async function (opts) {
        opts = opts || {};
        if (!configured) {
            QW.renderNav(opts.active, null);
            QW.setupBanner();
            return null;
        }
        var profile = null;
        if (opts.auth) {
            var r = await QW.requireAuth();
            if (!r) return null;
            profile = r.profile;
            if (opts.owner && (!profile || profile.role !== 'owner')) {
                location.replace('/');
                return null;
            }
            if (!profile) {
                /* الحساب موجود بس صف البروفايل لسه ماوصلش: نستنى لحظة ونجرب */
                await new Promise(function (r2) { setTimeout(r2, 800); });
                profile = await QW.getProfile();
            }
        } else {
            profile = await QW.getProfile();
        }
        QW.renderNav(opts.active, profile);
        return profile;
    };

    /* ---------- مساعدات الملفات ---------- */
    QW.safeName = function (name) {
        return String(name || 'file')
            .replace(/[^\w.\-\u0600-\u06FF]+/g, '-')
            .replace(/-+/g, '-')
            .slice(-80);
    };

    QW.upload = async function (bucket, path, file) {
        var res = await client.storage.from(bucket).upload(path, file, { upsert: true, contentType: file.type || undefined });
        if (res.error) throw res.error;
        return path;
    };

    QW.signedUrl = async function (bucket, path, seconds) {
        if (!path) return null;
        var res = await client.storage.from(bucket).createSignedUrl(path, seconds || 3600);
        if (res.error) return null;
        return res.data.signedUrl;
    };

    /* ---------- اسم الملف المختار ---------- */
    document.addEventListener('change', function (e) {
        var input = e.target;
        if (!input.classList || !input.classList.contains('filepick-input')) return;
        var box = input.closest('.filepick');
        if (!box) return;
        var name = box.querySelector('.fp-name');
        if (!name) return;
        var f = input.files && input.files[0];
        name.textContent = f ? f.name : 'مفيش ملف مختار';
        name.classList.toggle('has-file', !!f);
    });

    /* ---------- أدوات ---------- */
    QW.loadTools = async function () {
        if (!configured) return [];
        var res = await client.from('tools').select('*').order('sort_order');
        if (res.error) return [];
        return res.data || [];
    };
})();
