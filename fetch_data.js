/**
 * 从 CSQAQ 挂刀行情抓取真实数据，生成 realdata.js
 *
 * 数据源：https://www.csqaq.com/exchange
 * 接口：  POST https://www.csqaq.com/proxies/api/v1/info/exchange_detail
 * 抓法：  puppeteer 打开挂刀页，监听页面【自身】发出的 exchange_detail 响应并收集，
 *         点击分页驱动翻页；令牌由页面自己管理，稳定返回 200。
 *         低价印花：用 CDP 请求拦截把 body.min_price 改成 0.01、max_price 改成 1，
 *         保留页面自身的 authorization 头，从而抓到几毛钱的印花。
 *
 * ===== 挂刀口径（用户最终确认，勿再搞反）=====
 *   买入成本 = BUFF / 悠悠有品【现价/在售价】取最低 -> buff_sell_price / yyyp_sell_price
 *   C5      = CSQAQ 数据源不提供（platforms 仅 BUFF/YYYP，返回字段无 c5_*），如实标注
 *   卖出收入 = Steam【最高求购价】-> steam_buy_price（砸求购单秒成交，非在售价）
 *   到手余额 = 求购价扣 Steam 真实手续费（见下方 steamToHand，含每笔最低费！）
 *   比例     = 买入成本 ÷ 到手余额（与 CSQAQ 官网显示一致，越低越好）
 *   利润     = 到手余额 − 买入成本
 *   求购单数 = steam_buy_num（Steam 求购深度，T+7 硬门槛依据）
 *
 * ===== Steam 手续费真实规则（2025-12 起，勿再无脑乘 0.87）=====
 *   Steam 交易费 5%（最低 $0.01）+ CS2 游戏费 10%（最低 $0.01）。
 *   低价件两笔都触底 = 固定扣约 $0.02 ≈ ¥0.14（按 7.1 汇率），比例法严重高估到手！
 *   反解卖家到手：P≤¥0.84→P−0.14；¥0.84<P≤¥1.49→(P−0.07)/1.10；P>¥1.49→P/1.15
 *   验证：¥0.24→到手¥0.10（用户实测）；¥3.15→到手¥2.74（CSQAQ官网）
 *
 * 抓取分两轮：① 主流区间(min1~5000)覆盖大中小件  ② 低价区间(0.01~1)专抓低折扣印花
 */
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');

// 本地沙箱用 /usr/bin/chromium；GitHub Actions 用 setup-chrome 注入 CHROME_PATH
const CHROME = process.env.CHROME_PATH || process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium';

// Steam 真实手续费：反解卖家到手。低价件固定扣两笔最低费约¥0.14，而非按比例15%。
function steamToHand(p) {
    if (p <= 0.84) return Math.max(0, p - 0.14);
    if (p <= 1.49) return (p - 0.07) / 1.10;
    return p / 1.15;
}

/**
 * C5 补充：CSQAQ 数据源没有 C5 现价字段，用 skinpan 的 C5 挂售价补齐。
 * c5data.js 由 fetch_c5.js 生成（shopName -> {pay:美分, sale:美分}）。
 * 返回 null 表示无可用 C5 数据，主流程照常（纯 CSQAQ）运行。
 */
function loadC5() {
    try {
        const file = path.join(__dirname, 'c5data.js');
        if (!fs.existsSync(file)) return null;
        const src = fs.readFileSync(file, 'utf8');
        const m = src.match(/window\.C5DATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
        if (!m) return null;
        const o = JSON.parse(m[1]);
        if (!o.prices || !Object.keys(o.prices).length) return null;
        return o;
    } catch (e) { return null; }
}

/**
 * 动态校准 skinpan 美分 -> 人民币元的汇率 FX。
 * 用两边共有的 Steam 在售价：CSQAQ.steam_sell_price(元) / skinpan.sale(美分)，取大件(>¥10)中位数，
 * 避开低价件手续费触底带来的失真。skinpan 的 pay(美分) 乘此 FX 即为 C5 人民币现价。
 */
function calibrateFX(raw, c5) {
    const pairs = [];
    for (const x of raw) {
        const sp = c5.prices[x.market_hash_name];
        if (!sp || !sp.sale) continue;
        const steamSell = Number(x.steam_sell_price) || 0;
        if (steamSell > 10) pairs.push(steamSell / sp.sale);
    }
    if (pairs.length < 20) return 0.0683; // 样本不足用实测兜底值
    pairs.sort((a, b) => a - b);
    return +pairs[Math.floor(pairs.length / 2)].toFixed(6);
}

// 单轮抓取：interceptLow=true 时把请求价格区间改为 0.01~1 专抓低价印花
async function collect(browser, { interceptLow, maxPages, label }) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 1000 });
    if (interceptLow) {
        await page.setRequestInterception(true);
        page.on('request', req => {
            if (/exchange_detail/.test(req.url())) {
                try {
                    const body = JSON.parse(req.postData() || '{}');
                    body.min_price = 0.01;
                    body.max_price = 1;
                    req.continue({ postData: JSON.stringify(body) });
                } catch (e) { req.continue(); }
            } else req.continue();
        });
    }
    const pages = new Map();
    page.on('response', async r => {
        if (!/exchange_detail/.test(r.url())) return;
        try {
            const j = await r.json();
            let pg = 1;
            try { pg = JSON.parse(r.request().postData() || '{}').page_index || 1; } catch (e) {}
            if (j.code === 200 && j.data && j.data.length) pages.set(pg, j.data);
        } catch (e) {}
    });

    await page.goto('https://www.csqaq.com/exchange', { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 2200));
    console.log(`[${label}] 初始页:`, pages.size);

    // 逐页点击「下一页」顺序推进：每页确认拿到数据再前进，丢了就重试（应对风控偶发空响应）
    let cursor = 1;
    let stall = 0;
    while (cursor < maxPages) {
        const target = cursor + 1;
        if (pages.has(target)) { cursor = target; stall = 0; continue; }

        const ok = await page.evaluate(() => {
            const el = document.querySelector('.ant-pagination-next');
            if (el && !el.classList.contains('ant-pagination-disabled')) { (el.querySelector('a') || el).click(); return true; }
            return false;
        });
        if (!ok) { console.log(`[${label}] 无「下一页」控件，停在 ${cursor}`); break; }
        await new Promise(r => setTimeout(r, 700 + stall * 500));

        if (pages.has(target)) { cursor = target; stall = 0; }
        else {
            stall++;
            if (stall >= 4) { console.log(`[${label}] 第${target}页连续${stall}次失败，跳过继续`); cursor = target; stall = 0; }
        }
        if (target % 10 === 0) console.log(`  [${label}] 到第${target}页, 累计${pages.size}页`);
    }
    console.log(`[${label}] 完成: ${pages.size} 页`);
    await page.close();
    return pages;
}

function classify(x) {
    const low = (x.market_hash_name || '').toLowerCase();
    const nm = x.name || '';
    if (nm.includes('★') || /knife|dagger|bayonet/.test(low)) return ['刀具', '大件'];
    if (/glove/.test(low) || /手套|裹手/.test(nm)) return ['手套', '大件'];
    if (/胶囊|宝箱|武器箱/.test(nm.slice(0, 12)) || /capsule|case/i.test(low)) return ['武器箱', '小件'];
    if (/印花|涂鸦|喷漆|布章/.test(nm.slice(0, 12)) || /^sticker|graffiti|sealed|patch/i.test(low)) return ['印花', '小件'];
    if (/音乐盒/.test(nm) || /music kit/i.test(low)) return ['音乐盒', '小件'];
    if (/探员/.test(nm) || /agent/i.test(low)) return ['探员', '小件'];
    return ['枪械', 0];
}

// Chrome 启动偶发卡住（WS endpoint 超时），带重试
async function launchBrowser() {
    const opts = {
        executablePath: CHROME, headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
        protocolTimeout: 120000,
        timeout: 60000,
    };
    for (let i = 1; i <= 3; i++) {
        try {
            console.log(`启动 Chrome（第 ${i} 次）...`);
            return await puppeteer.launch(opts);
        } catch (e) {
            console.log(`Chrome 启动失败: ${e.message}`);
            if (i === 3) throw e;
            await new Promise(r => setTimeout(r, 3000));
        }
    }
}

async function main() {
    const browser = await launchBrowser();

    // ① 主流区间（大中小件 + 常规印花）
    const pMain = await collect(browser, { interceptLow: false, maxPages: 30, label: '主流' });
    // ② 低价区间（几毛钱的低折扣印花）
    const pLow = await collect(browser, { interceptLow: true, maxPages: 22, label: '低价印花' });
    await browser.close();

    // 合并两轮，去重
    const merged = new Map();
    [pMain, pLow].forEach(pages => {
        [...pages.keys()].sort((a, b) => a - b).forEach(k => {
            (pages.get(k) || []).forEach(x => {
                const key = x.market_hash_name || x.name;
                if (key && !merged.has(key)) merged.set(key, x);
            });
        });
    });
    const raw = [...merged.values()];
    console.log('去重后合计:', raw.length, '件');

    // C5 补充：skinpan 提供 CSQAQ 缺失的 C5 在售价；用 Steam 在售价动态校准汇率
    const c5src = loadC5();
    const c5fx = c5src ? calibrateFX(raw, c5src) : null;
    let c5Matched = 0, c5Cheapest = 0;
    if (c5src) console.log(`C5 补充已加载 ${Object.keys(c5src.prices).length} 件，汇率FX=${c5fx}（${c5src.fetched_at}）`);
    else console.log('C5 补充不可用，本轮仅用 CSQAQ 的 BUFF/悠悠价');

    const items = [];
    let skippedFlat = 0;   // 卖价≈求购价(无挂刀价差)剔除计数
    for (const x of raw) {
        // 三比价：BUFF / 悠悠有品现价取最低；C5 由 skinpan 补充（CSQAQ 本身无此字段）
        const buff = Number(x.buff_sell_price) > 0 ? Number(x.buff_sell_price) : null;
        const yyyp = Number(x.yyyp_sell_price) > 0 ? Number(x.yyyp_sell_price) : null;
        const c5sp = c5src ? c5src.prices[x.market_hash_name] : null;
        const c5 = c5sp && c5sp.pay > 0 ? +(c5sp.pay * c5fx).toFixed(3) : null;
        if (c5 != null) c5Matched++;
        const sellers = [buff, yyyp, c5].filter(v => v != null);
        if (!sellers.length) continue;
        const cost = Math.min(...sellers);
        if (c5 != null && cost === c5) c5Cheapest++;
        const steamBuy = Number(x.steam_buy_price) || 0;
        const steamSell = Number(x.steam_sell_price) || 0;
        if (!x.name || cost <= 0 || steamBuy <= 0) continue;

        // 剔除「Steam 求购价≈在售价」的假求购价：
        // 经核实 CSQAQ 的 steam_buy_price 普遍是「在售价×0.85~0.99」估算出来的，非真实买单簿最高价。
        // 其中求购价/在售价 > 0.95（差不到 5%）几乎全是「在售价−1分」凑数，砸不出真实价差，
        // 且这类件往往 Steam 实际无求购单（skinpan 交叉验证 sellBids=0）。一律剔除，避免误导。
        const buySellRatio = steamSell > 0 ? steamBuy / steamSell : 0;
        if (steamSell > 0 && buySellRatio > 0.95) { skippedFlat++; continue; }

        const toHand = steamToHand(steamBuy);
        const ratio = toHand > 0 ? cost / toHand : 9.9999;
        const profit = toHand - cost;
        const bidCount = parseInt(x.steam_buy_num || 0, 10);
        const volume = parseInt(x.turnover_number || 0, 10);
        const listings = parseInt(x.buff_sell_num || 0, 10) + parseInt(x.yyyp_sell_num || 0, 10);

        // 求购深度健康度：CSQAQ 只给「最高求购价 + 求购总量」，而 Steam 求购是阶梯式的。
        // 求购总量(bidCount)是所有价位相加，最高价那一档可能只有几单，其余堆在更低价位。
        // 用 求购总量/成交量 比值做风险提示：比值越高，越可能是低价档虚高堆积，
        // 能按「最高求购价」成交的量越存疑。不编造分档数字，只做保守标注。
        const bidRatio = volume > 0 ? bidCount / volume : (bidCount > 0 ? 999 : 0);
        let bidHealth = 'ok';   // ok 正常 | warn 偏高 | risk 虚高存疑
        if (bidRatio > 100) bidHealth = 'risk';
        else if (bidRatio > 20) bidHealth = 'warn';

        let [type, size] = classify(x);
        if (size === 0) size = cost < 50 ? '小件' : cost < 500 ? '中件' : '大件';

        // 最低价来自哪个平台
        let bestPlatform = '—';
        if (cost === c5 && c5 != null) bestPlatform = 'C5';
        else if (cost === buff && buff != null && (yyyp == null || buff <= yyyp)) bestPlatform = 'BUFF';
        else if (cost === yyyp && yyyp != null) bestPlatform = '悠悠有品';

        items.push({
            name: (x.name || '').replace('★ ', ''),
            hashName: x.market_hash_name || '',   // 英文名，用于 Steam 市场精确搜索直链
            type, size, wear: '—',
            purchase: +cost.toFixed(3),
            steam: +steamBuy.toFixed(3),
            steamSell: +steamSell.toFixed(3),
            toHand: +toHand.toFixed(3),
            ask: +cost.toFixed(3),
            prices: { buff: buff != null ? +buff.toFixed(3) : null, yyyp: yyyp != null ? +yyyp.toFixed(3) : null, c5: c5 != null ? +c5.toFixed(3) : null },
            bestPlatform,
            bidCount, volume, listings,
            bidRatio: +bidRatio.toFixed(1), bidHealth,
            buyEst: true,                          // 求购价为 CSQAQ 估算值，非真实买单簿（前端需标注）
            buySellRatio: +buySellRatio.toFixed(3), // 求购价/在售价，供核验提示
            officialRatio: +ratio.toFixed(4),
            officialProfit: +profit.toFixed(3),
        });
    }

    items.sort((a, b) => a.officialRatio - b.officialRatio);
    const nStamp = items.filter(d => d.type === '印花').length;

    // 统一记为北京时间(UTC+8)：GitHub Actions 服务器时区是 UTC，直接用本地时间会显示成"凌晨"，误导用户
    const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const pad = n => String(n).padStart(2, '0');
    const fetched = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
    const out = {
        meta: {
            source: 'CSQAQ 挂刀行情 (csqaq.com/exchange) + skinpan C5Game 现价补充',
            fetched_at: fetched,
            fx: '价格均为人民币 CNY；CSQAQ 实时数据，C5 由 skinpan 美分按 Steam 在售价动态换算',
            platforms: c5src
                ? `买入比价：BUFF / 悠悠有品 / C5Game 现价取最低（匹配 ${c5Matched} 件，其中 ${c5Cheapest} 件 C5 为最低；C5 源 ${c5src.fetched_at}）`
                : '买入比价：BUFF / 悠悠有品现价取最低（本轮 C5 补充源不可用）',
            note: `买入=BUFF/悠悠/C5现价取最低(吃卖单)；卖出=Steam求购价(砸求购单)；到手=求购价扣Steam真实手续费；比例=买入÷到手；利润=到手−买入。印花 ${nStamp} 件，已剔除「求购价≈在售价」的假求购件 ${skippedFlat} 件。`,
            feeRule: 'Steam交易费5%(最低$0.01)+CS2游戏费10%(最低$0.01)，按约7.1汇率：求购价≤¥0.84扣¥0.14；¥0.84~1.49扣(10%比例+¥0.07)；>¥1.49按15%比例。C5 现价来自 skinpan，到手仍按本网站手续费规则计算（未采用 skinpan 的12.65%）。',
            bidNote: '⚠⚠ 求购价/求购量双重失真，务必自行核实：①【求购价是估算】经交叉验证，CSQAQ 的 steam_buy_price 普遍是「在售价×0.85~0.99」估算值，并非 Steam 真实买单簿最高价；已剔除求购价/在售价>0.95 的假求购件（如 SG553 军队之辉略磨，报0.27 但 Steam 实际无求购单）。剩余的求购价也仅供量级参考，砸单前请在 Steam 市场实盘确认「最高求购价」真实存在。②【求购量失真】CSQAQ 只给最高求购价+求购总量(所有价位相加)，最高价那档往往只有几单，其余堆在更低价位。本表用 求购总量/成交量 比值标注：>20 偏高、>100 虚高存疑。到手/利润是按该估算价成交的理想值，实际可能更低。',
            skippedFlat,
            count: items.length,
        },
        items,
    };
    const file = path.join(__dirname, 'realdata.js');

    // 防劣化：只挡真正的残缺（件数极少或相对上次腰斩再腰斩）。
    // 正常波动（如上轮异常偏多3850、本轮回归正常2489，约65%）不应误判为风控。
    // 绝对下限 1200：历史正常值 2400~2500，低于 1200 才基本可断定是风控/抓取失败。
    // 相对阈值 0.55：低于上次的一半多才拦。
    const MIN_ITEMS = 1200;
    let prevCount = 0, prevTime = '';
    try {
        const old = fs.readFileSync(file, 'utf8');
        const m = old.match(/window\.REALDATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
        if (m) { const o = JSON.parse(m[1]); prevCount = (o.items || []).length; prevTime = (o.meta || {}).fetched_at || ''; }
    } catch (e) {}
    if (items.length < MIN_ITEMS || (prevCount > 0 && items.length < prevCount * 0.55)) {
        console.log(`\n⚠ 本轮仅 ${items.length} 件（上次 ${prevCount} 件 ${prevTime}），低于下限或大幅腰斩，疑似风控残缺；保留旧数据，本次不覆盖。`);
        return;
    }

    fs.writeFileSync(file, 'window.REALDATA = ' + JSON.stringify(out, null, 1) + ';\n');
    console.log(`\n已写入 ${file}，共 ${items.length} 件（印花 ${nStamp}），抓取时间 ${fetched}`);
}

main().catch(e => { console.error(e); process.exit(1); });
