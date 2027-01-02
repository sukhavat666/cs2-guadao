/* ========== 数据（来自 CSQAQ 挂刀行情，见 realdata.js / fetch_data.js） ==========
   purchase = BUFF/悠悠/C5 三平台最低现价（买入成本，吃卖单拿货）
   prices   = {buff, yyyp, c5} 各平台现价；bestPlatform 最低价来自哪个平台
   steam    = Steam 最高求购价（砸求购单卖出，非在售价）
   toHand   = 求购价扣 Steam 真实手续费后的到手（含每笔最低费，见 steamToHand）
   比例 = purchase(最低现价) ÷ toHand(到手余额)，与 CSQAQ 官网一致，越低越好
   利润 = toHand − purchase
   officialRatio / officialProfit = 抓取时算好的比例与净收益（优先采用）
   bidCount = Steam 求购单数(深度,量级上万) / volume 日成交量 / listings 在售数 = 流通深度(T+7)依据  */
/* 双数据源：CS2=realdata.js(window.REALDATA, 人民币 BUFF/悠悠盘)；DOTA2=dotadata.js(window.DOTADATA, 美元海外盘)
   DOTA2 采用懒加载：首屏不加载 dotadata.js（数 MB），仅切到 DOTA2 标签时才拉取。 */
const SOURCES = {
    cs2:  { items: (window.REALDATA && window.REALDATA.items) || [], meta: (window.REALDATA && window.REALDATA.meta) || {} },
    dota: { items: [], meta: {} },  // 懒加载：切换标签时由 loadDotaData() 填充
};
let REAL = SOURCES.cs2.items;
let META = SOURCES.cs2.meta;

// 把 DOTA2 原始数据映射到统一字段：bidCount 复用为 30 天成交量，volume=成交量，type 映射中文
function adaptDota(items) {
    return items.map(x => ({
        ...x,
        game: 'dota',
        steam: x.buyOrder,                 // 卖出侧求购价
        bidCount: x.sold30d,               // 门槛过滤复用：30 天成交量
        volume: x.sold30d,
        wear: '',
        size: '全部',
        type: dotaType(x.type, x.rarity),
    }));
}
function dotaType(type, rarity) {
    const t = String(type || '');
    if (/treasure|chest|cache/i.test(t)) return '宝箱';
    if (/taunt/i.test(t)) return '嘲讽';
    if (/wearable/i.test(t)) return '饰品';
    if (/courier/i.test(t)) return '信使';
    if (/gem|rune/i.test(t)) return '宝石';
    if (/autograph/i.test(t)) return '签名';
    // 按稀有度兜底
    if (/immortal|arcana/i.test(rarity || '')) return '饰品';
    return t || '其他';
}

// 切换游戏：替换数据源、重置筛选门槛、重渲染
// DOTA2 懒加载：首次切换时先拉取 dotadata.js（数 MB），期间显示 loading，失败则不切换
async function switchGame(game) {
    if (game !== 'cs2' && game !== 'dota') return;
    if (game === 'dota' && !SOURCES.dota.items.length) {
        const ok = await loadDotaData({ render: false, status: true });
        if (!ok || !SOURCES.dota.items.length) { alert('DOTA2 数据加载失败，请检查网络后重试。'); return; }
    }
    const src = SOURCES[game];
    state.game = game;
    isCustomData = false;
    REAL = game === 'dota' ? adaptDota(src.items) : src.items;
    META = src.meta;
    RAW = REAL.map(d => ({ ...d }));
    DATA = RAW.map(enrich);
    // 门槛口径重置：CS2 有效求购量 300；DOTA2 30天成交量 50
    state.type = '全部'; state.size = '全部'; state.ratioMax = 1;
    state.bidMin = game === 'dota' ? 50 : 300;
    state.liqMin = 0; state.priceMax = 20000; state.search = '';
    state.sortBy = 'score'; state.wRatio = 40; state.wLiq = 60;
    // 同步控件
    $('bidMin').max = game === 'dota' ? 5000 : 50000;
    $('bidMin').step = game === 'dota' ? 10 : 50;
    $('bidMin').value = state.bidMin; $('bidMinVal').textContent = state.bidMin;
    $('ratioMax').value = 1; $('ratioMaxVal').textContent = '1.00';
    $('liqMin').value = 0; $('liqMinVal').textContent = '0';
    $('priceMax').value = 20000; $('priceMaxVal').textContent = '2万';
    $('searchInput').value = ''; $('sortBy').value = 'score';
    $('wRatio').value = 40; $('wLiq').value = 60;
    $('wRatioVal').textContent = '40%'; $('wLiqVal').textContent = '60%';
    $('stickerOnly').classList.remove('active');
    $('stickerOnly').style.display = game === 'dota' ? 'none' : '';
    document.querySelectorAll('.game-tab').forEach(b => b.classList.toggle('active', b.dataset.game === game));
    $('siteTitle').textContent = game === 'dota' ? 'DOTA2 挂刀推荐系统' : 'CS2 挂刀推荐系统';
    $('siteSubtitle').textContent = game === 'dota'
        ? '海外盘 · 美元计价 · 按「比例 · 30天成交量」筛选（数据源 dotaledger，每天更新）'
        : '按「比例 · 流通性」双维度智能筛选，找出最适合挂刀的饰品';
    setRefreshStatus('ok', game === 'dota' ? 'DOTA2 海外盘' : '✓ 已更新');
    renderChips(); renderAll();
    autoRefreshOnOpen();   // 切换游戏时同样检测该游戏数据是否陈旧
}

/* ========== 计算逻辑 ========== */
// Steam 真实手续费反解到手：交易费5%+游戏费10%，各最低约¥0.07，低价件固定扣¥0.14（导入兜底用）
function steamToHand(p) {
    if (p <= 0.84) return Math.max(0, p - 0.14);
    if (p <= 1.49) return (p - 0.07) / 1.10;
    return p / 1.15;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function enrich(d) {
    // 紧凑抓取数据省略了可推导字段，此处补齐；自定义导入数据若自带则优先保留
    const ask = (typeof d.ask === 'number') ? d.ask : d.purchase;
    const wear = d.wear != null ? d.wear : '—';
    // 比例：优先用抓取时算好的比例（越低越好），否则用 最低现价 ÷ 到手余额
    const toHand = (typeof d.toHand === 'number' && d.toHand > 0) ? d.toHand : steamToHand(d.steam);
    const hasOfficial = typeof d.officialRatio === 'number' && d.officialRatio > 0;
    const ratio = hasOfficial ? d.officialRatio : d.purchase / toHand;
    // 利润：优先用抓取时算好的净收益，否则自算。保留小数（低价贴纸利润不足1元）
    const profitRaw = (typeof d.officialProfit === 'number')
        ? d.officialProfit
        : toHand - d.purchase;
    const profit = Math.abs(profitRaw) < 10 ? Math.round(profitRaw * 100) / 100 : Math.round(profitRaw);
    const profitRate = profit / d.purchase;
    // 有效求购量：CSQAQ 只给「最高求购价 + 所有价位求购总量」，其中大量求购单
    // 实际低于买入价，砸到那些档位是亏损的；用「利润空间 × 深度健康度」保守折算。
    //   marginFactor = clamp((1 - 比例)/0.3, 0, 1)：比例≤0.7 不打折，比例≥1 归零
    //   healthFactor = risk 0.2 / warn 0.5 / ok 1（求购总量÷成交量虚高折扣）
    // DOTA2 口径是 30 天成交量，无求购阶梯问题，保持原值。
    const rawBid = Number(d.bidCount) || 0;
    let effectiveBid = rawBid;
    if (d.game !== 'dota') {
        const marginFactor = clamp((1 - ratio) / 0.3, 0, 1);
        const healthFactor = d.bidHealth === 'risk' ? 0.2 : d.bidHealth === 'warn' ? 0.5 : 1;
        effectiveBid = Math.round(rawBid * marginFactor * healthFactor);
    }
    // 流通性（T+7 关键）：有效求购单深度为主 + 成交量 + 在售数
    // 求购单越多，能吃进的货越多、7天后越好出手；这是薄盘/厚盘的核心区分
    let liquidity = d.liquidity;
    if (liquidity == null || isNaN(liquidity)) {
        if (d.game === 'dota') {
            // DOTA2：用 30 天成交量(sold30d) + 在售数(offers) 衡量流通性
            const vol = Number(d.sold30d) || 0;
            const list = Number(d.offers) || 0;
            const volScore = clamp(Math.log10(vol + 1) / Math.log10(100000), 0, 1) * 100;
            const listScore = clamp(Math.log10(list + 1) / Math.log10(500), 0, 1) * 100;
            liquidity = Math.round(volScore * 0.8 + listScore * 0.2);
        } else {
            const bidN = effectiveBid;                  // 有效求购单数（按利润空间/虚高折扣）
            const vol = Number(d.volume) || 0;          // 日成交量
            const list = Number(d.listings) || 0;       // 在售数
            // Steam 求购数：log 刻度，100→~40分，1000→~60分，10000→~80分，50000+→满分
            const bidScore = clamp(Math.log10(bidN + 1) / Math.log10(50000), 0, 1) * 100;
            const volScore = clamp(Math.log10(vol + 1) / Math.log10(500), 0, 1) * 100;
            const listScore = clamp(Math.log10(list + 1) / Math.log10(2000), 0, 1) * 100;
            liquidity = Math.round(bidScore * 0.6 + volScore * 0.25 + listScore * 0.15);
        }
    }
    // 比例得分：最低现价÷到手余额 0.15→满分，0.65→0分（低价印花可达0.15深折）
    const ratioScore = clamp((0.65 - ratio) / 0.5, 0, 1) * 100;
    const bidRatio = (typeof d.bidRatio === 'number') ? d.bidRatio
        : (Number(d.volume) > 0 ? Number(d.bidCount) / Number(d.volume) : (Number(d.bidCount) > 0 ? 999 : 0));
    return { ...d, ask, wear, toHand, ratio, profit, profitRate, rawBid, effectiveBid, bidRatio, liquidity, ratioScore };
}
let RAW = REAL.map(d => ({ ...d }));   // 原始副本，供"恢复原始数据"用
let DATA = RAW.map(enrich);

/* ========== 状态 ========== */
const state = {
    game: 'cs2',         // 'cs2' | 'dota'
    type: '全部',
    size: '全部',
    ratioMax: 1,
    bidMin: 300,         // T+7 硬门槛：最低「有效求购量」（已按利润空间/虚高折算）；DOTA2 切到 30 天成交量口径
    liqMin: 0,
    priceMax: 20000,
    search: '',
    sortBy: 'score',
    wRatio: 40,          // 默认流通优先
    wLiq: 60,
    view: 'table',
};

/* ========== 工具函数 ========== */
const $ = id => document.getElementById(id);
const curSym = () => (state.game === 'dota' ? '$' : '¥');
const fmtY = n => {
    n = Number(n) || 0;
    const s = curSym();
    return s + (n < 10 ? n.toFixed(2) : Math.round(n).toLocaleString('zh-CN'));
};
const colorForScore = s => s >= 70 ? '#3fb950' : s >= 55 ? '#e3b341' : '#f85149';
const recForScore = s => s >= 70
    ? { text: '强烈推荐', cls: 'rec-strong' }
    : s >= 55 ? { text: '可以考虑', cls: 'rec-mid' }
    : { text: '谨慎', cls: 'rec-weak' };

/* ========== 购买辅助：一键直达各平台搜索 + 复制名称/买入价 ==========
   仅生成搜索链接、复制文本，不登录、不下单、不碰账号。
   各平台命名可能与 CSQAQ 略有差异，搜不到时用「复制名」自行粘贴。 */
function searchKeyOf(name) {
    return String(name || '').replace(/\s*\|\s*/g, ' | ').trim();
}
function platformLinks(d) {
    const name = d.name || d;
    const k = encodeURIComponent(searchKeyOf(name));
    // Steam 用英文 market_hash_name 精确搜索：避免中文名搜不到 / 搜索页重定向到登录。
    const steamKey = encodeURIComponent(d.hashName || searchKeyOf(name));
    if (state.game === 'dota') {
        // DOTA2 全平台链接。底价来源（lowestMarket）由 buyOpsHtml 决定是否高亮。
        // 海外盘链接格式取自 dotaledger 详情页自身的 Open↗ 链接（权威）。
        const q = k;  // encodeURIComponent(英文名)
        return {
            buff:       `https://buff.163.com/market/market_search?game=dota2&search=${q}`,
            c5:         `https://www.c5game.com/dota2?marketKeyword=${q}`,
            marketdota2:`https://market.dota2.net/?search=${q}`,
            lisskins:   `https://lisskins.com/?q=${q}`,
            dmarket:    `https://dmarket.com/ingame-items/item-list/dota2-skins?title=${q}`,
            skinport:   `https://skinport.com/dota2?search=${q}`,
            waxpeer:    `https://waxpeer.com/dota2?search=${q}`,
            csdeals:    `https://cs.deals/market/dota2?search=${q}`,
            cstrade:    `https://cs.trade/trade?market_name=${q}`,
            skinland:   `https://skinland.net/?search=${q}`,
            steam:      `https://steamcommunity.com/market/search?appid=570&q=${steamKey}`,
        };
    }
    return {
        buff:  `https://buff.163.com/market/market_search?game=csgo&search=${k}`,
        yyyp:  `https://www.youpin898.com/market/csgo?gameId=730&keyword=${k}`,
        c5:    `https://www.c5game.com/?marketKeyword=${k}`,
        // 规范直链：appid=730 + q=英文名。部分地区会跳登录/地区页，属 Steam 自身行为，
        // 故按钮旁另给「复制名」兜底。
        steam: `https://steamcommunity.com/market/search?appid=730&q=${steamKey}`,
    };
}
function copyFeedback(btn, ok) {
    const old = btn.dataset.label || btn.textContent;
    btn.dataset.label = old;
    btn.textContent = ok ? '✓ 已复制' : '⚠ 手动复制';
    btn.classList.add('copied');
    setTimeout(() => { btn.textContent = old; btn.classList.remove('copied'); }, 1500);
}
function promptCopy(text, btn) {
    copyFeedback(btn, false);
    window.prompt('自动复制不可用，请手动复制下方文本：', text);
}
async function copyToClipboard(text, btn) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            copyFeedback(btn, true);
        } else {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
            document.body.appendChild(ta);
            ta.focus(); ta.select();
            const ok = document.execCommand('copy');
            ta.remove();
            ok ? copyFeedback(btn, true) : promptCopy(text, btn);
        }
    } catch (e) {
        promptCopy(text, btn);
    }
}
// DOTA2 平台显示名映射（与数据里的 lowestMarket 值、platformLinks 的 key 对应）
const DOTA_PLATS = [
    { key: 'marketdota2', label: 'MDOTA', name: 'Market Dota 2' },
    { key: 'lisskins',    label: 'Liss',   name: 'Lisskins' },
    { key: 'dmarket',     label: 'DMKT',   name: 'DMarket' },
    { key: 'skinport',    label: 'SPort',  name: 'Skinport' },
    { key: 'waxpeer',     label: 'Wax',    name: 'Waxpeer' },
    { key: 'csdeals',     label: 'CSD',    name: 'CS.Deals' },
    { key: 'cstrade',     label: 'CST',    name: 'CS.TRADE' },
    { key: 'skinland',    label: 'SLand',  name: 'Skinland' },
];

// DOTA2 购买辅助：把「底价来源平台」放第一个并高亮（★），其余海外平台 + BUFF/C5 供比价
function dotaBuyLinks(d, L) {
    const src = d.lowestMarket || '';
    const srcKey = DOTA_PLATS.some(p => p.key === src) ? src : '';
    const srcLabel = srcKey ? DOTA_PLATS.find(p => p.key === srcKey).name : '第三方市场';
    let html = '';
    // 底价来源：第一个，高亮
    if (srcKey) {
        html += `<a class="buy-link bl-lowest" href="${L[srcKey]}" target="_blank" rel="noopener noreferrer" title="★ 底价来源：${srcLabel}，本单买入价 ${fmtY(d.purchase)} 就来自这里（点击直达该饰品）">★${DOTA_PLATS.find(p => p.key === srcKey).label}</a>`;
    }
    // 其他海外平台（比价）
    for (const p of DOTA_PLATS) {
        if (p.key === srcKey) continue;
        html += `<a class="buy-link bl-other" href="${L[p.key]}" target="_blank" rel="noopener noreferrer" title="${p.name} 比价该饰品">${p.label}</a>`;
    }
    // BUFF / C5 人民币盘
    html += `<a class="buy-link bl-cny" href="${L.buff}" target="_blank" rel="noopener noreferrer" title="BUFF DOTA2 人民币盘（按平台实际价买）">BUFF</a>`;
    html += `<a class="buy-link bl-cny" href="${L.c5}" target="_blank" rel="noopener noreferrer" title="C5 DOTA2 人民币盘（按平台实际价买）">C5</a>`;
    // Steam 卖出侧
    html += `<a class="buy-link bl-steam" href="${L.steam}" target="_blank" rel="noopener noreferrer" title="Steam 市场搜索（卖出侧看求购价）">Steam</a>`;
    return html;
}

function buyOpsHtml(d, cls = '') {
    const L = platformLinks(d);
    const price = Number(d.purchase);
    const isDota = state.game === 'dota';
    const links = isDota ? dotaBuyLinks(d, L) :
        `<a class="buy-link bl-buff" href="${L.buff}" target="_blank" rel="noopener noreferrer" title="BUFF 搜索该饰品（买入首选比价）">BUFF</a>
         <a class="buy-link bl-yyyp" href="${L.yyyp}" target="_blank" rel="noopener noreferrer" title="悠悠有品 搜索该饰品">悠悠</a>
         <a class="buy-link bl-c5" href="${L.c5}" target="_blank" rel="noopener noreferrer" title="C5 搜索该饰品">C5</a>
         <a class="buy-link bl-steam" href="${L.steam}" target="_blank" rel="noopener noreferrer" title="Steam 市场搜索（卖出侧看求购价）">Steam</a>`;
    return `<div class="buy-ops ${cls}">
        <div class="buy-links">${links}</div>
        <div class="buy-links">
            <button class="buy-copy" data-act="copyName" data-idx="${d.idx}" title="复制饰品名称，去平台粘贴搜索">⧉ 复制名</button>
            <button class="buy-copy" data-act="copyPrice" data-idx="${d.idx}" title="复制${isDota ? '海外盘美元' : ''}买入目标价 ${fmtY(price)}${isDota ? '；BUFF/C5 是人民币盘，价格不同请自行比价' : ''}">⧉ 复制价 ${fmtY(price)}</button>
        </div>
    </div>`;
}

/* ========== 筛选 + 排序 ========== */
function getResults() {
    const wSum = state.wRatio + state.wLiq || 1;
    let list = DATA.filter(d =>
        (state.type === '全部' || d.type === state.type) &&
        (state.size === '全部' || d.size === state.size) &&
        d.ratio <= state.ratioMax + 1e-9 &&
        d.effectiveBid >= state.bidMin &&   // T+7 硬门槛：有效求购量（已折算）
        d.liquidity >= state.liqMin &&
        d.purchase <= state.priceMax &&
        d.name.toLowerCase().includes(state.search.toLowerCase())
    ).map(d => ({
        ...d,
        score: d.ratioScore * (state.wRatio / wSum) + d.liquidity * (state.wLiq / wSum)
    }));

    const sorters = {
        score: (a, b) => b.score - a.score,
        ratio: (a, b) => a.ratio - b.ratio,
        liquidity: (a, b) => b.liquidity - a.liquidity,
        profit: (a, b) => b.profit - a.profit,
        profitRate: (a, b) => b.profitRate - a.profitRate,
        ask: (a, b) => (b.ask || 0) - (a.ask || 0),
    };
    return list.sort(sorters[state.sortBy] || sorters.score);
}

/* ========== 渲染：类型 / 规格筛选 ========== */
function renderChips() {
    const types = ['全部', ...new Set(DATA.map(d => d.type))];
    $('typeChips').innerHTML = types.map(t =>
        `<span class="chip ${t === state.type ? 'active' : ''}" data-type="${t}">${t}</span>`
    ).join('');
    document.querySelectorAll('#typeChips .chip').forEach(el => el.onclick = () => {
        state.type = el.dataset.type; renderChips(); renderAll();
    });

    const sizes = ['全部', '大件', '中件', '小件'];
    $('sizeChips').innerHTML = sizes.map(s =>
        `<span class="chip ${s === state.size ? 'active' : ''}" data-size="${s}">${s}</span>`
    ).join('');
    document.querySelectorAll('#sizeChips .chip').forEach(el => el.onclick = () => {
        state.size = el.dataset.size; renderChips(); renderAll();
    });
}

/* ========== 渲染：数据来源 ========== */
function renderSource() {
    const m = META || {};
    const n = DATA.length;
    const isDota = state.game === 'dota';
    $('dataBadge').innerHTML = n
        ? `<span class="dot"></span> ${isDota ? 'DOTA2 海外盘' : 'CSQAQ 实时挂刀'} · ${n} 件`
        : `<span class="dot" style="background:#e3b341"></span> 等待导入数据`;
    if (isDota) {
        $('sourceBar').innerHTML = n
            ? `<span class="src-label">DOTA2 海外盘 · 美元</span>
               <span>dotaledger.com 全量行情 · 抓取 ${m.fetched_at || '—'}</span>
               <span class="src-sep">|</span>
               <span>买入=DMarket/Skinport 等第三方最低挂价 · 卖出=Steam 最高求购价(砸求购单)</span>
               <span class="src-sep">|</span>
               <span>到手=求购价扣 Steam 手续费(5%+10%，每笔最低$0.01)</span>
               <span class="src-sep">|</span>
               <span>${m.count || n} 件 · 源站每天更新 · 已剔除卖价≈求购价</span>
               <span class="src-sep">|</span>
               <span class="src-note">⚠ 海外盘、美元计价，与 CS2 人民币 BUFF 盘口径不同，勿直接比较</span>`
            : `<span class="src-label" style="background:#3a2f12;color:#e3b341">等待数据</span>
               <span class="src-note">DOTA2 数据未就绪。点顶部「立即更新」重新抓取。</span>`;
        return;
    }
    $('sourceBar').innerHTML = n
        ? `<span class="src-label">数据来源</span>
           <span>CSQAQ 挂刀行情 · 抓取 ${m.fetched_at || '—'}</span>
           <span class="src-sep">|</span>
           <span>${m.fx || '人民币 CNY'}</span>
           <span class="src-sep">|</span>
           <span>买入=BUFF/悠悠/C5最低现价 · 卖出=Steam求购价(扣真实手续费到手)</span>
           <span class="src-sep">|</span>
           <span>全量保留 ${m.count != null ? m.count : '—'} 件 · 求购价均为估算</span>
           <span class="src-sep">|</span>
           <span class="src-note">${m.platforms || 'C5 数据源未提供'}</span>
           <span class="src-sep">|</span>
           <span class="src-warn">⚠⚠ 求购价是 CSQAQ 估算值（非真实买单簿），求购量为全档总量（非最高价可成交量）——砸单前务必到 Steam 实盘核实</span>`
        : `<span class="src-label" style="background:#3a2f12;color:#e3b341">等待数据</span>
           <span class="src-note">当前无饰品数据。请点左侧「导入我的数据」粘贴真实数据，网站只负责按求购价和流通性计算排名。</span>`;
}

/* ========== 渲染：统计 ========== */
function renderStats(list) {
    const n = list.length;
    const avgRatio = n ? list.reduce((s, d) => s + d.ratio, 0) / n : 0;
    const avgLiq = n ? list.reduce((s, d) => s + d.liquidity, 0) / n : 0;
    const good = list.filter(d => d.score >= 70).length;
    const cards = [
        { label: '筛选结果', value: n, sub: '件饰品', c: '#58a6ff' },
        { label: '平均比例', value: avgRatio.toFixed(3), sub: '越低差价越大', c: '#ffb020' },
        { label: '平均流通性', value: Math.round(avgLiq), sub: '/ 100 分', c: '#bc8cff' },
        { label: '强烈推荐', value: good, sub: '件高性价比', c: '#3fb950' },
    ];
    $('stats').innerHTML = cards.map(c => `
        <div class="stat-card" style="--c:${c.c}">
            <div class="stat-label">${c.label}</div>
            <div class="stat-value">${c.value}</div>
            <div class="stat-sub">${c.sub}</div>
        </div>`).join('');
}

/* ========== 渲染：散点图 ========== */
function renderChart(list) {
    if (!list.length) { $('scatter').innerHTML = `<text x="400" y="170" text-anchor="middle" fill="#8b98a9" font-size="14">导入数据后显示分布图</text>`; return; }
    const W = 800, H = 340;
    const L = 52, R = 14, T = 16, B = 44;
    const pw = W - L - R, ph = H - T - B;
    // X 轴范围随筛选结果自适应，避免大片留白
    const ratios = list.map(d => d.ratio);
    let xMin = ratios.length ? Math.floor(Math.min(...ratios) * 20) / 20 - 0.01 : 0.70;
    let xMax = ratios.length ? Math.ceil(Math.max(...ratios) * 20) / 20 + 0.01 : 0.90;
    if (xMax - xMin < 0.1) { const mid = (xMin + xMax) / 2; xMin = mid - 0.05; xMax = mid + 0.05; }
    const yMin = 0, yMax = 100;
    const X = v => L + (clamp(v, xMin, xMax) - xMin) / (xMax - xMin) * pw;
    const Y = v => T + (1 - clamp(v, yMin, yMax) / yMax) * ph;
    let svg = '';

    // 网格 + Y 轴
    for (let i = 0; i <= 5; i++) {
        const y = T + i * ph / 5;
        svg += `<line class="grid-line" x1="${L}" y1="${y}" x2="${W - R}" y2="${y}"/>`;
        svg += `<text class="axis-label" x="${L - 8}" y="${y + 4}" text-anchor="end">${100 - i * 20}</text>`;
    }
    // X 轴刻度（动态）
    for (let i = 0; i <= 6; i++) {
        const v = xMin + (xMax - xMin) * i / 6;
        const x = X(v);
        svg += `<line class="grid-line" x1="${x}" y1="${T}" x2="${x}" y2="${T + ph}"/>`;
        svg += `<text class="axis-label" x="${x}" y="${T + ph + 20}" text-anchor="middle">${v.toFixed(2)}</text>`;
    }
    svg += `<line class="axis-line" x1="${L}" y1="${T + ph}" x2="${W - R}" y2="${T + ph}"/>`;
    svg += `<line class="axis-line" x1="${L}" y1="${T}" x2="${L}" y2="${T + ph}"/>`;
    svg += `<text class="axis-label" x="${L + pw / 2}" y="${H - 6}" text-anchor="middle">比例（BUFF现价 ÷ Steam求购价）→ 越低越好</text>`;
    svg += `<text class="axis-label" transform="translate(14 ${T + ph / 2}) rotate(-90)" text-anchor="middle">流通性评分 → 越高越好</text>`;

    // 气泡：超过 600 个时均匀抽样，保留整体分布但避免几千个 SVG 节点拖慢渲染
    const maxProfit = Math.max(1, ...list.map(d => d.profit));
    const step = Math.max(1, Math.ceil(list.length / 600));
    const sampled = list.filter((_, i) => i % step === 0);
    [...sampled].reverse().forEach(d => {
        const x = X(d.ratio), y = Y(d.liquidity);
        const r = 3 + Math.sqrt(Math.max(d.profit, 0) / maxProfit) * 9;
        const c = colorForScore(d.score);
        svg += `<circle class="bubble" cx="${x}" cy="${y}" r="${r}" fill="${c}" fill-opacity="0.42" stroke="${c}" stroke-width="1.2" data-idx="${d.idx}"><title>${d.name}（${d.size}）\n最低售价 ${fmtY(d.purchase)}（${d.bestPlatform}）· Steam求购价 ${fmtY(d.steam)} · 到手 ${fmtY(d.toHand != null ? d.toHand : steamToHand(d.steam))}\n比例 ${d.ratio.toFixed(3)} · 流通 ${Math.round(d.liquidity)} · 利润 ${fmtY(d.profit)} · 评分 ${d.score.toFixed(1)}</title></circle>`;
    });
    $('scatter').innerHTML = svg;
    // 事件委托：2600 个气泡不逐个绑定，减少初始化开销
    $('scatter').onclick = e => {
        const el = e.target.closest('.bubble');
        if (!el) return;
        const pos = visibleList.findIndex(d => String(d.idx) === String(el.dataset.idx));
        if (pos < 0) return;
        // 目标行若未渲染，先分批加载到覆盖它
        while (shownRows <= pos && shownRows < visibleList.length) loadMore();
        const row = document.querySelector(`[data-row="${el.dataset.idx}"]`);
        if (row) { row.scrollIntoView({ behavior: 'smooth', block: 'center' }); row.style.background = '#3a2f12'; setTimeout(() => row.style.background = '', 1200); }
    };
}

/* ========== 渲染：表格（分批渲染，滚动到底自动追加，避免一次性塞几万 DOM 节点） ========== */
const INITIAL_ROWS = 100;   // 首屏只渲染 100 行
const MORE_ROWS = 200;      // 每次追加 200 行
let visibleList = [];       // 当前筛选结果的完整列表
let shownRows = INITIAL_ROWS;

function tableRowHtml(d, i, isDota) {
        const rec = recForScore(d.score);
        const c = colorForScore(d.score);
        // 三平台比价：hover 显示明细，主格显示最低价 + 来源平台角标
        const p = d.prices || {};
        const tip = `BUFF ${p.buff != null ? fmtY(p.buff) : '—'} · 悠悠 ${p.yyyp != null ? fmtY(p.yyyp) : '—'} · C5 ${p.c5 != null ? fmtY(p.c5) : '无数据'}`;
        const platCls = d.bestPlatform === 'BUFF' ? 'pb-buff' : d.bestPlatform === '悠悠有品' ? 'pb-yyyp' : d.bestPlatform === 'C5' ? 'pb-c5' : 'pb-na';
        // DOTA2 用 lowestMarket 作来源角标；CS2 用 bestPlatform
        const srcPlat = isDota ? (d.lowestMarket || '市场') : d.bestPlatform;
        const srcTip = isDota ? `最低挂价来自 ${d.lowestMarket || '第三方市场'} · Steam求购价 ${fmtY(d.steam)} · 30天成交 ${d.sold30d}` : tip;
        const priceCell = `<td class="num price-compare" title="${srcTip}">${fmtY(d.purchase)}<span class="plat-tag ${isDota ? 'pb-na' : platCls}">${isDota ? (srcPlat === 'marketdota2' ? 'MDOTA' : srcPlat.slice(0,8)) : (d.bestPlatform === '悠悠有品' ? '悠悠' : d.bestPlatform || '')}</span></td>`;
        return `<tr data-row="${d.idx}">
            <td class="rank ${i < 3 ? 'top' + (i + 1) : ''}">${i + 1}</td>
            <td><span class="item-name">${d.name}<small>${d.wear}${d.volume ? ' · 成交 ' + d.volume : ''}${d.listings ? ' · 在售 ' + d.listings : ''}</small></span></td>
            <td><span class="type-tag">${d.type}</span></td>
            <td><span class="size-tag size-${d.size}">${d.size}</span></td>
            <td class="num ratio" style="color:${d.ratio <= 0.4 ? '#3fb950' : d.ratio <= 0.6 ? '#e3b341' : '#8b98a9'}">${d.ratio.toFixed(3)}</td>
            ${priceCell}
            <td class="num${isDota ? '' : ' est-price'}" title="${isDota
                ? 'Steam最高求购价 ' + fmtY(d.steam) + '（阶梯买单顶格价，该档可能仅几单）'
                : '⚠ 求购价 ' + fmtY(d.steam) + ' 是 CSQAQ 估算值（在售价×0.85~0.97），非 Steam 真实买单簿最高价；比值高低不代表真假。' + (d.steamSell != null ? 'Steam在售价 ' + fmtY(d.steamSell) + (d.buySellRatio != null ? '，估算比值 ' + d.buySellRatio : '') + '。' : '') + '砸单前务必到 Steam 市场确认该求购价真实存在！'}">${fmtY(d.steam)}${isDota ? '' : '<span class="est-badge">估</span>'}</td>
            <td class="num dim" title="到手=最高求购价扣手续费后的单价。⚠ 这是「每按最高价成交1件」的到手，不是总量能成交的金额：Steam求购阶梯式，最高价档可能只有几单，砸穿后要按更低价成交，实际到手更低。">${fmtY(d.toHand != null ? d.toHand : steamToHand(d.steam))}</td>
            <td class="num profit" style="color:${c}">${d.profit > 0 ? '+' : ''}${fmtY(d.profit)}</td>
            <td class="num">${isDota
                ? `<span class="bid-depth">${Number(d.bidCount)||0} 件</span>`
                : `<span class="bid-depth ${d.effectiveBid >= 10000 ? 'deep' : d.effectiveBid >= 3000 ? 'mid' : 'thin'}" title="原始求购总量 ${Number(d.rawBid)||0} 单，其中大量低于买入价；有效求购量=原始总量×利润空间系数×健康系数">${d.effectiveBid} 有效</span><span class="dim" style="font-size:11px"> / ${Number(d.rawBid)||0} 总</span>`}${d.bidHealth ? `<span class="bid-health bh-${d.bidHealth}" title="求购深度健康度：求购总量÷成交量=${d.bidRatio ?? '—'}。${d.bidHealth === 'risk' ? '虚高存疑：求购远大于成交，最高价档可能只有几单' : d.bidHealth === 'warn' ? '偏高：求购多为低价档堆积，最高价可成交量存疑' : '正常：求购与成交匹配度尚可'}">${d.bidHealth === 'risk' ? '虚高' : d.bidHealth === 'warn' ? '偏高' : '✓'}</span>` : ''}</td>
            <td class="num"><span class="liq-bar"><span class="liq-bar-inner" style="width:${d.liquidity}%"></span></span>${Math.round(d.liquidity)}</td>
            <td><div class="score-bar-wrap"><div class="score-bar"><div class="score-bar-inner" style="width:${d.score}%;background:${c}"></div></div><span class="score-num" style="color:${c}">${d.score.toFixed(0)}</span></div></td>
            <td><span class="recommend ${rec.cls}">${rec.text}</span></td>
            <td>${buyOpsHtml(d)}</td>
        </tr>`;
}

function renderTable(list) {
    const isDota = state.game === 'dota';
    const head = `<thead><tr>
        <th>#</th><th>饰品名称</th><th>类型</th><th>规格</th><th>比例</th><th>最低售价(买入)</th>
        <th>${isDota ? 'Steam求购价' : '求购价<span class="est-mark" title="CSQAQ 估算价，非真实买单簿，砸单前请到 Steam 实盘核实">估⚠</span>'}</th><th>到手</th><th>预估利润</th><th>${isDota ? '30天成交' : '有效求购 / 总量⚠'}</th><th>流通性</th><th>综合评分</th><th>建议</th><th>购买辅助</th>
    </tr></thead>`;
    const rows = list.slice(0, shownRows).map((d, i) => tableRowHtml(d, i, isDota)).join('');
    $('tableWrap').innerHTML = `<table>${head}<tbody>${rows}</tbody></table>`;
}

function appendTableRows(list, from, to) {
    const isDota = state.game === 'dota';
    const tbody = $('tableWrap').querySelector('tbody');
    if (!tbody) return;
    tbody.insertAdjacentHTML('beforeend', list.slice(from, to).map((d, i) => tableRowHtml(d, i + from, isDota)).join(''));
}

/* ========== 渲染：卡片 ========== */
function cardHtml(d, i) {
        const rec = recForScore(d.score);
        const c = colorForScore(d.score);
        return `<div class="skin-card" data-row="${d.idx}">
            <div class="card-head">
                <div><div class="card-rank">#${i + 1} · ${d.type} · ${d.size} · ${d.wear}</div><div class="card-title">${d.name}</div></div>
                <span class="recommend ${rec.cls}">${rec.text}</span>
            </div>
            <div class="card-grid">
                <div class="card-metric"><div class="k">比例</div><div class="v" style="color:${d.ratio <= 0.4 ? '#3fb950' : '#e3b341'}">${d.ratio.toFixed(3)}</div></div>
                <div class="card-metric"><div class="k">最低售价</div><div class="v">${fmtY(d.purchase)}<small style="font-size:10px;color:#8b98a9"> ${d.bestPlatform}</small></div></div>
                <div class="card-metric"><div class="k">Steam求购价</div><div class="v">${fmtY(d.steam)}</div></div>
                <div class="card-metric"><div class="k">预估利润</div><div class="v" style="color:${c}">${fmtY(d.profit)}</div></div>
                <div class="card-metric"><div class="k">有效求购量${d.bidHealth ? ` <span class="bid-health bh-${d.bidHealth}">${d.bidHealth === 'risk' ? '虚高' : d.bidHealth === 'warn' ? '偏高' : '✓'}</span>` : ''}</div><div class="v" style="color:#bc8cff">${d.effectiveBid} <small style="font-size:10px;color:#8b98a9">/ 总 ${Number(d.rawBid)||0}</small></div></div>
                <div class="card-metric"><div class="k">流通性</div><div class="v" style="color:#58a6ff">${Math.round(d.liquidity)}</div></div>
            </div>
            ${buyOpsHtml(d, 'card-buy-ops')}
        </div>`;
}

function renderCards(list) {
    $('cardWrap').innerHTML = list.slice(0, shownRows).map((d, i) => cardHtml(d, i)).join('');
}

function appendCards(list, from, to) {
    $('cardWrap').insertAdjacentHTML('beforeend', list.slice(from, to).map((d, i) => cardHtml(d, i + from)).join(''));
}

/* ========== 分批加载 ========== */
function updateLoadMore() {
    const bar = $('loadMoreBar');
    const total = visibleList.length;
    const shown = Math.min(shownRows, total);
    bar.classList.toggle('hidden', shown >= total);
    $('loadMoreInfo').textContent = `已显示 ${shown} / 共 ${total} 件 · 滚动到底自动加载`;
}

function loadMore() {
    if (shownRows >= visibleList.length) return;
    const from = shownRows;
    shownRows = Math.min(shownRows + MORE_ROWS, visibleList.length);
    if (state.view === 'table') appendTableRows(visibleList, from, shownRows);
    else appendCards(visibleList, from, shownRows);
    updateLoadMore();
}

/* ========== 主渲染 ========== */
function renderAll() {
    visibleList = getResults();
    shownRows = INITIAL_ROWS;
    const list = visibleList;
    renderSource();
    $('resultCount').textContent = `共 ${list.length} 件`;
    $('emptyState').classList.toggle('hidden', list.length > 0);
    renderStats(list);
    renderChart(list);
    if (state.view === 'table') {
        renderTable(list);
        $('tableWrap').classList.remove('hidden');
        $('cardWrap').classList.add('hidden');
    } else {
        renderCards(list);
        $('cardWrap').classList.remove('hidden');
        $('tableWrap').classList.add('hidden');
    }
    updateLoadMore();
}

/* ========== 数据管理：导入 / 导出 / 恢复 ========== */
function guessSize(type, steam) {
    if (['印花', '音乐盒', '探员'].includes(type)) return '小件';
    if (steam < 500) return '小件';
    if (['刀具', '手套'].includes(type)) return '大件';
    return '中件';
}

function normalizeRow(o) {
    const name = o.name ?? o['名称'] ?? o['饰品名称'];
    const type = o.type ?? o['类型'] ?? '其他';
    const wear = o.wear ?? o['磨损'] ?? '未知';
    // steam = Steam最高求购价(卖出)；三平台现价取最低为买入成本
    const steam = Number(o.steam ?? o['Steam求购价'] ?? o['Steam价'] ?? o['steam价']);
    const numOrNull = v => (v == null || v === '' || !isFinite(Number(v)) || Number(v) <= 0) ? null : Number(v);
    const pBuff = numOrNull(o.buff ?? o['BUFF现价'] ?? o['求购价'] ?? (typeof o.purchase === 'number' ? o.purchase : null));
    const pYyyp = numOrNull(o.yyyp ?? o['悠悠现价']);
    const pC5 = numOrNull(o.c5 ?? o['C5现价']);
    const sellers = [pBuff, pYyyp, pC5].filter(v => v != null);
    const purchase = sellers.length ? Math.min(...sellers) : Number(o.purchase);
    const prices = { buff: pBuff, yyyp: pYyyp, c5: pC5 };
    let bestPlatform = o.bestPlatform ?? o['最低价来源'] ?? '';
    if (!bestPlatform) {
        if (purchase === pC5 && pC5 != null) bestPlatform = 'C5';
        else if (purchase === pYyyp && pYyyp != null) bestPlatform = '悠悠有品';
        else if (purchase === pBuff && pBuff != null) bestPlatform = 'BUFF';
    }
    const ask = Number(o.ask ?? o['BUFF在售价'] ?? o['在售价'] ?? 0) || null;
    const volume = Number(o.volume ?? o['成交量'] ?? 0) || 0;
    const listings = Number(o.listings ?? o['在售数量'] ?? o['在售'] ?? 0) || 0;
    const bidCount = Number(o.bidCount ?? o['求购单数'] ?? 0) || 0;
    const officialRatio = Number(o.officialRatio ?? NaN);
    const officialProfit = Number(o.officialProfit ?? NaN);
    if (!name || !isFinite(steam) || !isFinite(purchase) || steam <= 0 || purchase <= 0) return null;
    const size = o.size ?? o['规格'] ?? guessSize(String(type), steam);
    return {
        name: String(name), type: String(type), size: String(size), wear: String(wear),
        steam, purchase, ask, prices, bestPlatform: String(bestPlatform), volume, listings, bidCount,
        officialRatio: isFinite(officialRatio) && officialRatio > 0 ? officialRatio : undefined,
        officialProfit: isFinite(officialProfit) ? officialProfit : undefined,
        // liquidity 不在这里算，交给 enrich 统一按求购单数/成交量算，保持一致
    };
}

function parseImport(text) {
    const t = text.trim();
    if (!t) return { err: '内容为空，请先粘贴数据。' };
    let rows = [];
    if (t.startsWith('[') || t.startsWith('{')) {
        try {
            const parsed = JSON.parse(t);
            rows = (Array.isArray(parsed) ? parsed : [parsed]).map(normalizeRow).filter(Boolean);
        } catch (e) { return { err: 'JSON 解析失败：' + e.message }; }
    } else {
        t.split(/\r?\n/).forEach(line => {
            const p = line.trim().split(',').map(s => s.trim().replace(/^"|"$/g, ''));
            if (p.length < 5) return;
            if (/名称|name|饰品/i.test(p[0]) && /类型|type/i.test(p[1])) return; // 跳过表头
            // 12列(三平台)：名称,类型,规格,磨损,Steam求购价,BUFF现价,悠悠现价,C5现价,最低价来源,求购单数,成交量,在售数量
            // 10列(旧)：名称,类型,规格,磨损,Steam求购价,BUFF现价,求购单数,成交量,在售数量
            // 9列(旧)：名称,类型,规格,磨损,Steam求购价,BUFF现价,成交量,在售数量
            let r;
            if (p.length >= 12) {
                r = normalizeRow({ name: p[0], type: p[1], size: p[2], wear: p[3], steam: p[4], buff: p[5], yyyp: p[6], c5: p[7], bestPlatform: p[8], bidCount: p[9], volume: p[10], listings: p[11] });
            } else if (p.length >= 10) {
                r = normalizeRow({ name: p[0], type: p[1], size: p[2], wear: p[3], steam: p[4], purchase: p[5], bidCount: p[7], volume: p[8], listings: p[9] });
            } else if (p.length === 9) {
                r = normalizeRow({ name: p[0], type: p[1], size: p[2], wear: p[3], steam: p[4], purchase: p[5], ask: p[6], volume: p[7], listings: p[8] });
            } else if (p.length === 8) {
                r = normalizeRow({ name: p[0], type: p[1], size: p[2], wear: p[3], steam: p[4], purchase: p[5], ask: p[6], volume: p[7] });
            } else if (p.length >= 6) {
                // 简格式：名称,类型,规格,磨损,Steam价,求购价
                r = normalizeRow({ name: p[0], type: p[1], size: p[2], wear: p[3], steam: p[4], purchase: p[5] });
            } else {
                // 最简：名称,类型,Steam价,求购价
                r = normalizeRow({ name: p[0], type: p[1], steam: p[2], purchase: p[3] });
            }
            if (r) rows.push(r);
        });
    }
    if (!rows.length) return { err: '未识别到有效数据，请检查格式（至少需要名称、Steam价、求购价）。' };
    return { rows };
}

function applyData(rows) {
    DATA.splice(0, DATA.length, ...rows.map((d, i) => ({ ...enrich(d), idx: i })));
    state.type = '全部';
    renderChips();
    renderAll();
}

function exportData() {
    const header = '名称,类型,规格,磨损,Steam求购价,BUFF现价,悠悠现价,C5现价,最低价来源,求购单数,成交量,在售数量';
    const lines = DATA.map(d => {
        const p = d.prices || {};
        return [d.name, d.type, d.size, d.wear, d.steam, p.buff != null ? p.buff : '', p.yyyp != null ? p.yyyp : '', p.c5 != null ? p.c5 : '', d.bestPlatform || '', d.bidCount || '', d.volume || '', d.listings || ''].join(',');
    });
    const blob = new Blob(['\ufeff' + [header, ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'guadao_data.csv';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(a.href);
}

/* ========== 自动刷新：以「真实数据写入时间」为准，而非前端本地计时 ==========
   后端每 3 分钟重抓；用户访问 / 页面回到前台时后端也会按需补抓陈旧数据。
   前端倒计时用数据文件的 mtime 对齐，避免休眠后显示假倒计时。 */
const REFRESH_MS = 3 * 60 * 1000;
let isCustomData = false;     // 用户导入自有数据后暂停自动刷新，避免覆盖
let lastWriteMs = Date.now(); // 数据文件真实写入时间（由 /api/status 校准）
let refreshState = 'ok';      // ok | loading | err
// 静态托管模式（GitHub Pages）：无 /api 后端，数据由 GitHub Actions 定时抓取并提交。
// 更新按钮降级为「带时间戳重新拉取静态数据文件破 CDN 缓存」，倒计时显示云端更新频率。
// GitHub Pages / 本地文件打开时没有 /api 后端，直接进静态模式，
// 避免首屏发出 3 次必失败的 /api/status 请求（每次都要等国际链路往返）
let STATIC_MODE = /\.github\.io$/i.test(location.hostname) || location.protocol === 'file:';

let _btnResetTimer = null;
function setRefreshStatus(state, text) {
    refreshState = state;
    if (_btnResetTimer) { clearTimeout(_btnResetTimer); _btnResetTimer = null; }
    const el = $('autoRefresh');
    if (el && text) el.textContent = text;
    if (el) el.className = 'auto-refresh ' + state;
    // 顶部大更新按钮：显示同样的进度/结果，抓取中禁用防重复点击
    const btn = $('updateBtn'), lab = $('updateBtnLabel');
    if (btn) { btn.className = 'update-btn ' + state; btn.disabled = (state === 'loading'); }
    if (lab && text) lab.textContent = text.replace(/^⏳\s*/, '').replace(/^✓\s*/, '').replace(/^⚠\s*/, '');
    // 成功/失败后几秒恢复默认标签，避免按钮停在结果文字上
    if (state !== 'loading') {
        _btnResetTimer = setTimeout(() => {
            const b = $('updateBtn'), l = $('updateBtnLabel');
            if (b && !b.disabled) b.className = 'update-btn';
            if (l) l.textContent = '立即更新';
        }, 2500);
    }
}

function tickCountdown() {
    const el = $('autoRefresh');
    if (!el || isCustomData) return;
    if (refreshState === 'loading') return;
    if (STATIC_MODE) { el.textContent = state.game === 'dota' ? '☁ 云端每天更新' : '☁ 云端每10分钟更新'; return; }
    if (state.game === 'dota') { el.textContent = '源站每天更新'; return; }
    const remain = Math.max(0, REFRESH_MS - (Date.now() - lastWriteMs));
    const s = Math.ceil(remain / 1000);
    el.textContent = s > 0 ? `⏳ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} 后更新` : '⏳ 更新中…';
}

// 向后端对齐数据真实时间；返回后端状态。
// 静态托管（GitHub Pages）没有 /api 后端 → /api/status 返回非 JSON，fetch().json() 抛错，
// 此处判定为静态模式并返回 null，前端所有刷新逻辑据此走「重载静态文件」分支。
async function syncServerTime() {
    if (STATIC_MODE) return null;
    try {
        const st = await fetch('/api/status?_t=' + Date.now(), { cache: 'no-store' }).then(r => r.json());
        STATIC_MODE = false;
        if (st.lastWriteMs) lastWriteMs = st.lastWriteMs;
        return st;
    } catch (e) { STATIC_MODE = true; return null; }
}

async function reloadFromServer() {
    if (isCustomData) return;
    try {
        setRefreshStatus('loading', '⏳ 更新中…');
        const resp = await fetch('realdata.js?_t=' + Date.now(), { cache: 'no-store' });
        const txt = await resp.text();
        const m = txt.match(/window\.REALDATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
        if (!m) throw new Error('数据格式解析失败');
        const obj = JSON.parse(m[1]);
        if (!obj.items || !obj.items.length) throw new Error('数据为空');
        REAL = obj.items; META = obj.meta || {};
        RAW = REAL.map(d => ({ ...d }));
        DATA = RAW.map(enrich);
        DATA.forEach((d, i) => d.idx = i);
        // 用真实写入时间重置倒计时基准（而非本地时间），避免休眠错位
        const st = await syncServerTime();
        lastWriteMs = (st && st.lastWriteMs) || Date.now();
        renderChips(); renderAll();
        setRefreshStatus('ok', '✓ 已更新');
        setTimeout(tickCountdown, 1500);
    } catch (e) {
        setRefreshStatus('err', '⚠ 更新失败，点↻重试');
    }
}

// 拉取 dotadata.js 并填充 SOURCES.dota（懒加载核心）。返回 true/false。
// render=true 时顺带把当前视图切到 DOTA2 数据并重渲染；标签切换时传 false，由 switchGame 统一渲染。
let dotaLoadPromise = null;   // 防重复加载：并发点击只拉一次
async function loadDotaData({ render = true, status = true } = {}) {
    if (dotaLoadPromise) return dotaLoadPromise;
    dotaLoadPromise = (async () => {
        try {
            if (status) setRefreshStatus('loading', '⏳ DOTA2 数据加载中…');
            const resp = await fetch('dotadata.js?_t=' + Date.now(), { cache: 'no-store' });
            const txt = await resp.text();
            const m = txt.match(/window\.DOTADATA\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
            if (!m) throw new Error('DOTA2 数据格式解析失败');
            const obj = JSON.parse(m[1]);
            if (!obj.items || !obj.items.length) throw new Error('DOTA2 数据为空');
            SOURCES.dota = { items: obj.items, meta: obj.meta || {} };
            if (render) {
                REAL = adaptDota(obj.items); META = obj.meta || {};
                RAW = REAL.map(d => ({ ...d }));
                DATA = RAW.map(enrich);
                DATA.forEach((d, i) => d.idx = i);
                renderChips(); renderAll(); renderSource();
            }
            if (status) setRefreshStatus('ok', '✓ 已更新');
            return true;
        } catch (e) {
            if (status) setRefreshStatus('err', '⚠ DOTA2 载入失败，点↻重试');
            console.error('DOTA2 加载失败:', e);
            return false;
        } finally {
            dotaLoadPromise = null;
        }
    })();
    return dotaLoadPromise;
}

async function reloadDotaFromServer() {
    await loadDotaData({ render: true, status: true });
}

async function requestDotaRefresh() {
    // 静态托管：云端 Actions 每 10 分钟抓一次，这里只重新拉取静态文件破 CDN 缓存
    if (STATIC_MODE) {
        await reloadDotaFromServer();
        $('autoRefresh').textContent = '☁ 云端每天更新';
        return;
    }
    setRefreshStatus('loading', '⏳ 检查 DOTA2 数据…');
    let t0 = 0;
    try {
        const st = await syncServerTime();
        t0 = (st && st.dotaWriteMs) || 0;
        if (st && st.dotaFetching) {
            // 后端已在抓，直接等结果
            setRefreshStatus('loading', '⏳ DOTA2 抓取中…');
        } else {
            const r = await fetch('/api/refresh?game=dota&_t=' + Date.now(), { cache: 'no-store' }).then(r => r.json());
            if (r.fresh) {
                // 源站每天更新，数据还新鲜 → 秒回，不做 8 分钟全量抓取
                const mins = Math.round((r.ageMs || 0) / 60000);
                setRefreshStatus('ok', '✓ 已是最新');
                $('autoRefresh').textContent = `源站每天更新 · ${mins}分钟前更新`;
                return;
            }
        }
    } catch (e) { setRefreshStatus('err', '⚠ 刷新服务不可用'); return; }
    // DOTA2 全量约 6 分钟，轮询给足 12 分钟
    let tries = 0;
    const poll = setInterval(async () => {
        tries++;
        try {
            const st = await fetch('/api/status?_t=' + Date.now(), { cache: 'no-store' }).then(r => r.json());
            if (st.dotaFetching) { setRefreshStatus('loading', '⏳ DOTA2抓取中 ' + Math.round(tries * 5 / 60) + '分…'); return; }
            if (st.dotaWriteMs > t0) { clearInterval(poll); await reloadDotaFromServer(); return; }
        } catch (e) {}
        if (tries * 5 >= 720) { clearInterval(poll); setRefreshStatus('err', '⚠ DOTA2抓取超时'); }
    }, 5000);
}

async function requestRefresh() {
    if (isCustomData) { alert('当前是导入的数据；点「恢复原始数据」后可继续自动更新。'); return; }
    if (state.game === 'dota') { requestDotaRefresh(); return; }
    // 静态托管：云端 Actions 每 10 分钟抓一次，这里只重新拉取静态文件破 CDN 缓存
    if (STATIC_MODE) {
        await reloadFromServer();
        tickCountdown();
        return;
    }
    setRefreshStatus('loading', '⏳ 正在抓取…');
    let t0 = 0;
    try {
        const st = await syncServerTime();
        t0 = (st && st.lastWriteMs) || 0;
        if (st && st.fetching) {
            // 后端已在抓，直接等结果，不重复触发
        } else {
            await fetch('/api/refresh?_t=' + Date.now(), { cache: 'no-store' });
        }
    } catch (e) { setRefreshStatus('err', '⚠ 刷新服务不可用'); return; }
    // 轮询：数据时间推进即重载（抓取通常约 1 分钟，给足 4 分钟）
    let tries = 0;
    const poll = setInterval(async () => {
        tries++;
        try {
            const st = await fetch('/api/status?_t=' + Date.now(), { cache: 'no-store' }).then(r => r.json());
            if (st.fetching) { setRefreshStatus('loading', '⏳ 抓取中 ' + (tries * 5) + 's…'); return; }
            if (st.lastWriteMs > t0) { clearInterval(poll); await reloadFromServer(); return; }
        } catch (e) {}
        if (tries * 5 >= 240) { clearInterval(poll); setRefreshStatus('err', '⚠ 抓取较慢，稍后点↻重试'); tickCountdown(); }
    }, 5000);
}

// 页面打开即自检：数据陈旧则自动触发补抓并等待完成，确保用户不会看到冻结的旧数据。
// 后端在访问 / 与 /realdata.js 时本就会按需补抓（maybeRefresh），这里负责等待其完成并重载，
// 这样即使沙箱休眠过、数据被冻结，用户一打开页面也能拿到最新数据而非昨天的旧货。
async function autoRefreshOnOpen() {
    if (isCustomData) return;
    try {
        const st = await syncServerTime();
        if (!st) return;   // 后端不可用（纯静态托管）时跳过，不影响页面展示
        const isDota = state.game === 'dota';
        const ageMs = isDota ? st.dotaAgeMs : st.ageMs;
        const fetching = isDota ? st.dotaFetching : st.fetching;
        const freshMs = isDota ? 24 * 60 * 60 * 1000 : REFRESH_MS;
        if (fetching || (typeof ageMs === 'number' && ageMs > freshMs)) {
            requestRefresh();   // 已在抓→等待其完成；陈旧→触发+等待，完成后自动重载
        }
    } catch (e) {}
}

/* ========== 事件绑定 ========== */
// 复制按钮用事件委托（表格/卡片会反复重渲染）
document.addEventListener('click', e => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const d = DATA.find(x => String(x.idx) === String(btn.dataset.idx));
    if (!d) return;
    if (btn.dataset.act === 'copyName') copyToClipboard(d.name, btn);
    else if (btn.dataset.act === 'copyPrice') copyToClipboard(String(d.purchase), btn);
});

// 滑块/搜索防抖：拖动时数值实时更新，重渲染延迟到停手后，避免每帧重建整表
let renderTimer = null;
function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(renderAll, 120);
}

function bindEvents() {
    // 游戏切换
    document.querySelectorAll('.game-tab').forEach(btn => btn.onclick = () => switchGame(btn.dataset.game));

    $('ratioMax').oninput = e => { state.ratioMax = +e.target.value; $('ratioMaxVal').textContent = (+e.target.value).toFixed(2); scheduleRender(); };
    $('bidMin').oninput = e => { state.bidMin = +e.target.value; $('bidMinVal').textContent = e.target.value; scheduleRender(); };
    $('liqMin').oninput = e => { state.liqMin = +e.target.value; $('liqMinVal').textContent = e.target.value; scheduleRender(); };
    $('priceMax').oninput = e => { state.priceMax = +e.target.value; $('priceMaxVal').textContent = (+e.target.value >= 10000 ? (+e.target.value / 10000).toFixed(1) + '万' : e.target.value); scheduleRender(); };
    $('searchInput').oninput = e => { state.search = e.target.value.trim(); scheduleRender(); };
    $('sortBy').onchange = e => { state.sortBy = e.target.value; renderAll(); };

    const syncWeight = () => {
        state.wRatio = +$('wRatio').value;
        state.wLiq = +$('wLiq').value;
        $('wRatioVal').textContent = state.wRatio + '%';
        $('wLiqVal').textContent = state.wLiq + '%';
        scheduleRender();
    };
    $('wRatio').oninput = syncWeight;
    $('wLiq').oninput = syncWeight;

    $('viewToggle').onclick = () => {
        state.view = state.view === 'table' ? 'card' : 'table';
        $('viewToggle').textContent = '视图：' + (state.view === 'table' ? '表格' : '卡片');
        renderAll();
    };

    // 印花专区：只看印花 + 按比例升序（低折扣优先）+ 放宽求购单门槛（印花求购单天然偏低）
    $('stickerOnly').onclick = () => {
        const on = !$('stickerOnly').classList.contains('active');
        $('stickerOnly').classList.toggle('active', on);
        if (on) {
            state.type = '印花'; state.size = '全部'; state.sortBy = 'ratio'; state.bidMin = 2;
            $('sortBy').value = 'ratio'; $('bidMin').value = 2; $('bidMinVal').textContent = '2';
        } else {
            Object.assign(state, { type: '全部', size: '全部', sortBy: 'score', bidMin: 300 });
            $('sortBy').value = 'score'; $('bidMin').value = 300; $('bidMinVal').textContent = '300';
        }
        renderChips(); renderAll();
    };

    $('refreshNow').onclick = requestRefresh;
    $('updateBtn').onclick = requestRefresh;

    $('resetBtn').onclick = () => {
        $('stickerOnly').classList.remove('active');
        Object.assign(state, { type: '全部', size: '全部', ratioMax: 1, bidMin: 300, liqMin: 0, priceMax: 20000, search: '', sortBy: 'score', wRatio: 40, wLiq: 60 });
        $('ratioMax').value = 1; $('ratioMaxVal').textContent = '1.00';
        $('bidMin').value = 300; $('bidMinVal').textContent = '300';
        $('liqMin').value = 0; $('liqMinVal').textContent = '0';
        $('priceMax').value = 20000; $('priceMaxVal').textContent = '2万';
        $('searchInput').value = ''; $('sortBy').value = 'score';
        $('wRatio').value = 40; $('wLiq').value = 60;
        $('wRatioVal').textContent = '40%'; $('wLiqVal').textContent = '60%';
        renderChips(); renderAll();
    };

    // 数据管理
    const modal = $('importModal');
    const closeModal = () => { modal.classList.add('hidden'); $('importError').classList.add('hidden'); };
    $('importBtn').onclick = () => { $('importText').value = ''; modal.classList.remove('hidden'); $('importText').focus(); };
    $('closeModal').onclick = closeModal;
    $('cancelImport').onclick = closeModal;
    modal.onclick = e => { if (e.target === modal) closeModal(); };
    $('doImport').onclick = () => {
        const res = parseImport($('importText').value);
        if (res.err) { $('importError').textContent = res.err; $('importError').classList.remove('hidden'); return; }
        isCustomData = true;    // 导入后暂停自动刷新，避免覆盖用户数据
        applyData(res.rows);
        setRefreshStatus('ok', '⏸ 自定义数据');
        closeModal();
    };
    $('exportBtn').onclick = exportData;
    $('restoreBtn').onclick = () => {
        isCustomData = false;
        applyData(RAW.map(r => ({ ...r })));
        syncServerTime();
        setRefreshStatus('ok', '✓ 已恢复');
        setTimeout(tickCountdown, 1500);
    };

    // 分批加载：点按钮或滚动到底部附近自动追加下一批
    $('loadMoreBtn').onclick = loadMore;
    let scrollTick = false;
    window.addEventListener('scroll', () => {
        if (scrollTick || shownRows >= visibleList.length) return;
        scrollTick = true;
        requestAnimationFrame(() => {
            scrollTick = false;
            const bar = $('loadMoreBar');
            if (bar.classList.contains('hidden')) return;
            if (bar.getBoundingClientRect().top < window.innerHeight + 400) loadMore();
        });
    }, { passive: true });
}

/* ========== 初始化 ========== */
DATA.forEach((d, i) => d.idx = i);
renderSource();
renderChips();
bindEvents();
renderAll();
setInterval(tickCountdown, 1000);
// 自动刷新按当前游戏走：CS2 每 3 分钟，DOTA2 只在源站更新(24h)后重载，不强制重抓
setInterval(() => {
    if (isCustomData) return;
    if (state.game === 'dota') reloadDotaFromServer();
    else reloadFromServer();
}, REFRESH_MS);
// 启动即与后端真实数据时间对齐（页面 meta 的 fetched_at 也是真实时间，先据此显示）
(function initTime() {
    const m = META && META.fetched_at && META.fetched_at.match(/(\d{2}):(\d{2}):(\d{2})/);
    if (m) {
        const now = new Date();
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), +m[1], +m[2], +m[3]);
        lastWriteMs = d.getTime();
    }
    syncServerTime().then(() => tickCountdown());  // 后端在线时以 mtime 精确校准
})();
tickCountdown();
autoRefreshOnOpen();   // 打开页面即检测：数据陈旧就自动补抓并等待，杜绝"打开还是旧货"

// 页面回到前台（手机切回 App / 电脑切回标签）时：对齐时间 + 数据陈旧则重抓
document.addEventListener('visibilitychange', () => {
    if (document.hidden || isCustomData) return;
    syncServerTime().then(st => {
        tickCountdown();
        if (state.game === 'dota') { reloadDotaFromServer(); return; }
        if (st && st.ageMs > REFRESH_MS && !st.fetching) reloadFromServer();
    });
});
window.addEventListener('pageshow', () => {
    if (isCustomData) return;
    syncServerTime().then(() => tickCountdown());
});
