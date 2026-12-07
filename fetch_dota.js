/**
 * 从 dotaledger.com 抓取 DOTA2 全量饰品挂刀行情，生成 dotadata.js
 *
 * 数据源：https://dotaledger.com/items?page=N  （Nuxt SSR，数据全嵌在 <script id="__NUXT_DATA__">）
 * 更新频率：源站每天更新（daily）；本脚本每次运行全量重抓约 4 万件。
 * 全量分页：/items 共约 1147 页，每页 35 件。
 *
 * ===== 挂刀口径（美元 USD，海外第三方市场盘）=====
 *   买入成本 = 各第三方市场最低挂价 min(mk.*.p)  （DMarket/lisskins/Skinport 等）
 *   卖出收入 = Steam 最高求购价 buyOrder（砸求购单，非在售价 steam）
 *   到手余额 = buyOrder 扣 Steam 真实手续费：交易费5% + DOTA2发行商费10%，
 *              每笔向下取整到分、最低 $0.01（源站 fee-calculator 2026-07-20 规则）
 *   比例     = 买入成本 ÷ 到手余额（越低越好）
 *   利润     = 到手余额 − 买入成本
 *   流通性   = sold30d（30 天成交量）
 *
 * 注意：这是【海外盘、美元计价】，与 CS2 的 BUFF/悠悠人民币盘不同，页面明确标注。
 */
const https = require('https');
const fs = require('fs');
const path = require('path');

const BASE = 'https://dotaledger.com';
const OUT = path.join(__dirname, 'dotadata.js');
const CONCURRENCY = 8;             // 云端境外 IP 访问较慢，提高并发缩短总时长（源站可承受）
const TOTAL_PAGES = 1160;         // 多抓几页兜底，实际到重复即停
const PER_PAGE = 35;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fetchText(url, timeout = 15000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(hardTimer); fn(v); };
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/122 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' } }, res => {
            // 源站会把 /items?page=1 301 到 /items（第1页），必须跟随重定向，否则第1页永远抓不到
            if (res.statusCode === 301 || res.statusCode === 302) {
                const loc = res.headers.location;
                res.resume();
                if (loc) {
                    const next = /^https?:\/\//.test(loc) ? loc : BASE + loc;
                    fetchText(next, timeout).then(v => done(resolve, v), e => done(reject, e));
                } else done(reject, new Error('redirect without location'));
                return;
            }
            if (res.statusCode !== 200) { res.resume(); done(reject, new Error('HTTP ' + res.statusCode)); return; }
            let data = '';
            res.setEncoding('utf8');
            res.on('data', c => data += c);
            res.on('end', () => done(resolve, data));
            res.on('error', e => done(reject, e));
        });
        // 硬总超时：从发出请求起算，无论是否有数据在流动，到点强制结束。
        // 防止 Cloudflare 挂起连接（数据涓涓流入但不 end）导致 req.setTimeout 不触发、永久卡死。
        const hardTimer = setTimeout(() => { req.destroy(new Error('hard-timeout')); done(reject, new Error('hard-timeout')); }, timeout);
        req.on('error', e => done(reject, e));
    });
}

// Nuxt 扁平数组解引用
function deref(d, v, depth = 0) {
    if (depth > 8) return null;
    if (typeof v === 'number' && v >= 0 && v < d.length) {
        const x = d[v];
        if (x && typeof x === 'object') return deref(d, x, depth + 1);
        return x;
    }
    if (Array.isArray(v)) return v.map(x => deref(d, x, depth + 1));
    if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v)) o[k] = deref(d, v[k], depth + 1);
        return o;
    }
    return v;
}

// DOTA2 Steam 手续费：每笔 floor 到分、最低 $0.01；反解卖家用433
function steamToHand(p) {
    p = Number(p) || 0;
    if (p <= 0) return 0;
    const feeS = Math.max(0.01, Math.floor(p * 0.05 * 100) / 100);
    const feeG = Math.max(0.01, Math.floor(p * 0.10 * 100) / 100);
    return Math.max(0, +(p - feeS - feeG).toFixed(2));
}

function parsePage(html) {
    const m = html.match(/<script[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return [];
    let d;
    try { d = JSON.parse(m[1]); } catch (e) { return []; }
    const out = [];
    for (const v of d) {
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
        if (!('buyOrder' in v) || !('name' in v) || !('sold30d' in v)) continue;
        const o = deref(d, v);
        if (!o || typeof o.name !== 'string') continue;
        // 各第三方市场最低挂价
        let lowest = null, lowestMarket = '';
        if (o.mk && typeof o.mk === 'object') {
            for (const [mk, info] of Object.entries(o.mk)) {
                const p = info && (info.p != null ? info.p : info.price);
                if (typeof p === 'number' && p > 0 && (lowest == null || p < lowest)) { lowest = p; lowestMarket = mk; }
            }
        }
        const buyOrder = Number(o.buyOrder) || 0;         // 最高求购价
        const steamSell = Number(o.steam) || 0;           // Steam 在售价
        const sold30d = Number(o.sold30d) || 0;           // 30天成交量
        const offers = Number(o.offers) || 0;
        if (buyOrder <= 0 || lowest == null || lowest <= 0) continue;
        // 剔除卖价≈求购价（无价差）
        if (steamSell - buyOrder <= 0.01) continue;
        const toHand = steamToHand(buyOrder);
        const ratio = lowest / toHand;
        const profit = toHand - lowest;
        if (!isFinite(ratio) || ratio <= 0) continue;
        out.push({
            name: o.name,
            hashName: o.name,
            type: o.type || 'DOTA2',
            hero: o.hero || '',
            rarity: o.rarity || '',
            buyOrder: +buyOrder.toFixed(2),
            steamSell: +steamSell.toFixed(2),
            toHand,
            purchase: +lowest.toFixed(2),
            lowestMarket,
            ratio: +ratio.toFixed(4),
            profit: +profit.toFixed(3),
            sold30d,
            offers,
            stableId: o.stableId || '',
            currency: 'USD',
        });
    }
    return out;
}

async function main() {
    console.log('开始抓取 dotaledger DOTA2 全量行情…');
    const all = new Map();
    let page = 1, failed = 0, consecutiveEmpty = 0;
    const t0 = Date.now();

    const MAX_RUN_MS = 20 * 60 * 1000;  // 整体硬上限 20 分钟（GitHub Actions 境外 IP 访问源站慢，留足时间抓全；workflow timeout 25 分钟）
    async function worker() {
        while (page <= TOTAL_PAGES && Date.now() - t0 < MAX_RUN_MS) {
            const p = page++;
            let html, ok = false;
            for (let attempt = 0; attempt < 3 && !ok; attempt++) {
                try { html = await fetchText(`${BASE}/items?page=${p}`); ok = true; }
                catch (e) { failed++; if (attempt < 2) await sleep(400 * (attempt + 1)); }
            }
            if (!ok) continue;
            const rows = parsePage(html);
            if (!rows.length) { consecutiveEmpty++; if (consecutiveEmpty >= 5) { page = TOTAL_PAGES + 1; break; } }
            else consecutiveEmpty = 0;
            for (const r of rows) all.set(r.name + '|' + r.rarity, r);
            if (p % 100 === 0) console.log(`  已抓 ${p} 页，累计 ${all.size} 件，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
        }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    const allItems = [...all.values()].sort((a, b) => a.ratio - b.ratio);
    const meta = {
        // 统一记为北京时间(UTC+8)，避免 GitHub Actions 的 UTC 时区显示成"凌晨"
        fetched_at: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' '),
        count: 0, // 下面填瘦身后件数
        source: 'dotaledger.com (/items 全量分页)',
        currency: 'USD',
        feeRule: 'Steam交易费5%+DOTA2发行商费10%，每笔向下取整到分、最低$0.01；到手按最高求购价扣费',
        note: '',
        pages: page - 1,
    };
    // 防劣化：若本次抓到的件数明显少于旧数据（<70%），说明抓取不完整，保留旧数据不覆盖
    // 注意：旧文件可能已被瘦身，比较基准用 meta.totalScanned(全量) 回退到 count，避免基准变小误判
    let prevCount = 0;
    try {
        const old = fs.readFileSync(OUT, 'utf8');
        const mm = old.match(/DOTADATA\s*=\s*(\{.*\})\s*;/);
        if (mm) { const om = JSON.parse(mm[1]).meta || {}; prevCount = om.totalScanned || om.count || 0; }
    } catch (e) {}
    if (prevCount > 0 && allItems.length < prevCount * 0.70) {
        console.log(`完成：全量 ${allItems.length} 件，保留旧数据（本次低于旧数据 ${prevCount} 件的70%，疑似抓取不完整），用时 ${((Date.now() - t0) / 1000).toFixed(0)}s，失败页 ${failed}`);
        return;
    }

    // ===== 瘦身：只保留有挂刀价值的 ratio ≤ KEEP_MAX 的件 =====
    // ratio = 买入÷到手；≥1 表示买入比到手还贵，是亏损件，对挂刀无任何价值
    // 全量约 1.3 万件里 2/3 都是 ratio>1 的亏损件，砍掉后文件从 4.5MB 降到约 1.2MB
    const KEEP_MAX = 1.05; // 留一点临界缓冲（1.0~1.05 接近持平，可能仍有人要）
    const kept = allItems.filter(x => (typeof x.ratio === 'number' ? x.ratio : 99) <= KEEP_MAX);
    meta.count = kept.length;
    meta.totalScanned = allItems.length;
    meta.keepRule = `仅保留 ratio ≤ ${KEEP_MAX} 的有价值件（ratio=买入÷到手，≥1 为亏损件已剔除）`;
    meta.note = `DOTA2 海外盘：买入=各第三方市场最低挂价(美元)，卖出=Steam最高求购价(砸求购单)，到手=求购价扣Steam真实手续费，比例=买入÷到手，利润=到手−买入，流通性=30天成交量。源站每天更新，全量扫描 ${allItems.length} 件，保留 ratio≤${KEEP_MAX} 的 ${kept.length} 件（亏损件已剔除以加速加载）。失败页 ${failed}。`;

    const js = 'window.DOTADATA = ' + JSON.stringify({ meta, items: kept }) + ';\n';
    fs.writeFileSync(OUT, js, 'utf8');
    console.log(`完成：全量 ${allItems.length} 件 → 保留 ${kept.length} 件(ratio≤${KEEP_MAX})，写入 ${OUT}，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s，失败页 ${failed}，文件大小 ${(js.length / 1048576).toFixed(2)}MB`);
    console.log('比例最低的 3 件：', kept.slice(0, 3).map(x => `${x.name} ${x.ratio}`).join(' | '));
}
main().catch(e => { console.error('抓取失败:', e); process.exit(1); });
