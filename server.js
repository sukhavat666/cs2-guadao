/**
 * 挂刀推荐网站本地服务
 *  - 静态托管 index.html / app.js / realdata.js / styles.css
 *  - 每 3 分钟调用 fetch_data.js 重抓 CSQAQ 行情，覆盖 realdata.js
 *  - /api/refresh  手动立即触发一次抓取
 *  - /api/status   返回数据文件最后修改时间(ms)，供前端判断是否有新数据
 *
 * 启动：node server.js  （默认 8899 端口）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 8899;
const DATA_FILE = path.join(__dirname, 'realdata.js');
const FETCH_SCRIPT = path.join(__dirname, 'fetch_data.js');
const DOTA_FILE = path.join(__dirname, 'dotadata.js');
const DOTA_FETCH_SCRIPT = path.join(__dirname, 'fetch_dota.js');
const INTERVAL = 3 * 60 * 1000;   // 3 分钟（CS2）
const STALE_MS = 3 * 60 * 1000;   // CS2 数据超过 3 分钟视为陈旧
const DOTA_INTERVAL = 24 * 60 * 60 * 1000;  // DOTA2 源站每天更新，24h 抓一次

let fetching = false;
let lastFetchAt = 0;
let fetchNote = '';
let dotaFetching = false;
let dotaLastFetchAt = 0;
let dotaFetchNote = '';

// 数据文件年龄（毫秒）；无文件视为无限旧
function dataAgeMs() {
    try { return Date.now() - fs.statSync(DATA_FILE).mtimeMs; } catch (e) { return Infinity; }
}

// 按需刷新：数据陈旧且当前没在抓取时触发。解决云端休眠后 setInterval 不跑、
// 以及发布重启后死等第一轮的问题——用户一访问就把过期数据补上。
function maybeRefresh(reason) {
    if (fetching) return false;
    if (dataAgeMs() <= STALE_MS) return false;
    log('数据已陈旧 ' + Math.round(dataAgeMs() / 60000) + ' 分钟，触发刷新' + (reason ? '（' + reason + '）' : ''));
    return doFetch();
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.ico': 'image/x-icon',
};

function log(...a) { console.log('[' + new Date().toLocaleTimeString('zh-CN') + ']', ...a); }

// 触发一次抓取（串行，避免并发写坏文件）
function doFetch() {
    if (fetching) { log('抓取进行中，跳过本次触发'); return false; }
    fetching = true;
    fetchNote = '抓取中…';
    log('开始抓取 CSQAQ…');
    const child = spawn('node', [FETCH_SCRIPT], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { out += d.toString(); });
    child.on('exit', code => {
        fetching = false;
        lastFetchAt = Date.now();
        fetchNote = code === 0 ? '抓取成功' : ('抓取失败 code=' + code);
        log('抓取结束:', fetchNote);
        const m = out.match(/共 (\d+) 件（印花 (\d+)）/);
        if (m) log(`  → ${m[1]} 件，印花 ${m[2]} 件`);
    });
    return true;
}

// DOTA2 抓取全量约 6 分钟，独立状态，避免阻塞 CS2
function doDotaFetch() {
    if (dotaFetching) { log('DOTA2 抓取进行中，跳过'); return false; }
    dotaFetching = true;
    dotaFetchNote = 'DOTA2 抓取中…';
    log('开始抓取 dotaledger DOTA2…');
    const child = spawn('node', [DOTA_FETCH_SCRIPT], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', d => { out += d.toString(); });
    child.stderr.on('data', d => { out += d.toString(); });
        child.on('exit', code => {
            dotaFetching = false;
            dotaLastFetchAt = Date.now();
            const m = out.match(/完成：(\d+) 件[^\n]*/);
            if (code !== 0) {
                dotaFetchNote = 'DOTA2 抓取失败 code=' + code;
            } else if (m && /保留旧数据/.test(m[0])) {
                dotaFetchNote = 'DOTA2 抓取不完整，已保留旧数据';
            } else {
                dotaFetchNote = 'DOTA2 抓取成功' + (m ? ' ' + m[1] + ' 件' : '');
            }
            log('DOTA2 抓取结束:', dotaFetchNote);
            if (m) log('  → ' + m[0].trim());
        });
    return true;
}
function dotaAgeMs() {
    try { return Date.now() - fs.statSync(DOTA_FILE).mtimeMs; } catch (e) { return Infinity; }
}
function maybeDotaRefresh() {
    if (dotaFetching || dotaAgeMs() <= DOTA_INTERVAL) return;
    log('DOTA2 数据已超过 24h，触发刷新');
    doDotaFetch();
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/api/status') {
        let lastWriteMs = 0, dotaWriteMs = 0;
        try { lastWriteMs = fs.statSync(DATA_FILE).mtimeMs; } catch (e) {}
        try { dotaWriteMs = fs.statSync(DOTA_FILE).mtimeMs; } catch (e) {}
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({
            lastWriteMs, fetching, lastFetchAt, fetchNote, intervalMs: INTERVAL, ageMs: dataAgeMs(),
            dotaWriteMs, dotaFetching, dotaLastFetchAt, dotaFetchNote, dotaAgeMs: dotaAgeMs(),
        }));
        return;
    }
    if (pathname === '/api/refresh') {
        const game = url.searchParams.get('game');
        if (game === 'dota') {
            // 源站每天更新，6 小时内数据几乎不可能变。若数据新鲜则秒回，不做 8 分钟全量抓取。
            const DOTA_FRESH_MS = 6 * 60 * 60 * 1000;
            if (dotaFetching) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: false, fetching: true, msg: 'DOTA2 抓取进行中' }));
                return;
            }
            if (dotaAgeMs() <= DOTA_FRESH_MS) {
                res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: true, fresh: true, ageMs: dotaAgeMs(), msg: '数据已是最新（源站每天更新）' }));
                return;
            }
            const started = doDotaFetch();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: started, msg: started ? 'DOTA2 抓取已触发（约 6 分钟）' : 'DOTA2 抓取进行中' }));
        } else {
            const started = doFetch();
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: started, msg: started ? '已触发抓取' : '抓取进行中' }));
        }
        return;
    }

    // 前端（或用户）来取数据时，若数据已陈旧就顺手触发一次刷新。
    // 本次请求仍先返回当前文件，抓完写入后前端下一轮 reload 即拿到新数据。
    if (pathname === '/realdata.js' || pathname === '/' || pathname === '/index.html') {
        maybeRefresh('访问触发');
    }
    if (pathname === '/dotadata.js') {
        maybeDotaRefresh();
    }

    // 静态文件（白名单到项目目录，防目录穿越）
    let rel = pathname === '/' ? '/index.html' : pathname;
    const fp = path.join(__dirname, rel);
    if (!fp.startsWith(__dirname)) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(fp, (err, data) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        const ext = path.extname(fp);
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': 'no-store',   // 保证前端每次拿到最新 realdata.js
        });
        res.end(data);
    });
});

server.listen(PORT, '0.0.0.0', () => {
    log(`服务已启动: http://0.0.0.0:${PORT}/`);
    log(`自动更新已开启：每 ${INTERVAL / 60000} 分钟重抓 CSQAQ`);
    // 启动即检查：数据陈旧（如发布重启、休眠恢复）立即补抓，不再死等第一轮
    maybeRefresh('服务启动');
    setInterval(doFetch, INTERVAL);
    // DOTA2：源站每天更新，启动检查 + 每 24h 抓一次
    maybeDotaRefresh();
    setInterval(doDotaFetch, DOTA_INTERVAL);
});
