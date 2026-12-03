/**
 * 从 skinpan 抓取 C5Game 在售价，供 fetch_data.js 补充 CSQAQ 缺失的 C5 字段。
 *
 * 接口: GET https://skinpan.com/api/steam-balance?markets=c5game&exit=listing&size=100&page=N
 * 说明:
 *   - 只抓 C5 一个平台（markets=c5game），exit=listing 表示 C5 当前挂售最低价（在售价/ask）
 *   - API 价格单位为美分(USD cents)，人民币换算由 fetch_data.js 用两边共有的 Steam 在售价动态校准
 *   - 输出 c5data.js（中间产物，不提交），仅含 {hashName: {pay, sale}} 映射
 *   - 失败/件数异常时保留旧文件或跳过，不阻断 CSQAQ 主流程
 */
const fs = require('fs');
const path = require('path');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const CONC = 6;      // 并发数：实测 6 并发 191 页约 59 秒、零 503
const SIZE = 100;    // 服务端 size 上限 100
const MIN_ITEMS = 15000;

async function fetchPage(page) {
    const url = `https://skinpan.com/api/steam-balance?markets=c5game&exit=listing&size=${SIZE}&page=${page}`;
    for (let k = 0; k < 4; k++) {
        try {
            const r = await fetch(url);
            if (r.status === 503) { await sleep(1000 * (k + 1)); continue; }
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return await r.json();
        } catch (e) {
            await sleep(800 * (k + 1));
        }
    }
    return null;
}

async function main() {
    const first = await fetchPage(0);
    if (!first || !first.count) throw new Error('skinpan 首屏抓取失败');
    const totalPages = Math.min(200, Math.ceil(first.count / SIZE));
    console.log('skinpan C5 总数:', first.count, '页数:', totalPages);

    const map = new Map();
    const put = x => {
        if (x && x.marketName && x.pay > 0) {
            map.set(x.marketName, { pay: x.pay, sale: x.sale || 0 });
        }
    };
    (first.rows || []).forEach(put);

    for (let base = CONC; base < totalPages; base += CONC) {
        const pages = Array.from({ length: CONC }, (_, i) => base + i).filter(p => p < totalPages);
        const results = await Promise.all(pages.map(fetchPage));
        for (const d of results) if (d) (d.rows || []).forEach(put);
        if (base % 60 < CONC) console.log('  进度', base, '/', totalPages, '累计', map.size);
        await sleep(150);
    }

    console.log('skinpan C5 抓取完成:', map.size, '件');
    if (map.size < MIN_ITEMS) {
        console.log('⚠ 仅', map.size, '件，低于下限，疑似风控残缺；保留旧数据不覆盖');
        return;
    }

    const now = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const pad = n => String(n).padStart(2, '0');
    const fetched = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}:${pad(now.getUTCSeconds())}`;
    const out = { fetched_at: fetched, prices: Object.fromEntries(map) };
    fs.writeFileSync(path.join(__dirname, 'c5data.js'), 'window.C5DATA = ' + JSON.stringify(out) + ';\n');
    console.log('已写入 c5data.js，北京时间', fetched);
}

main().catch(e => { console.error(e); process.exit(1); });
