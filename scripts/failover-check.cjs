/* ===== scripts/failover-check.cjs — 正式網址的後端路由測試（開發用，需要 playwright 與執行中的本機伺服器）=====
 * 以本機內容模擬 GitHub Pages，並注入 Render 網址作為 GAME_SERVER_URL。
 * 驗證 Render 優先、Render 無法連線時切換至 Cloudflare，以及備援房間的邀請連結。
 * 「後端」由 playwright 轉接到本機伺服器，記錄實際連到哪一台。
 */
'use strict';
const { chromium } = require('playwright');
const assert = require('assert/strict');
const LOCAL = process.env.BASE || 'http://localhost:3120/';
const SITE = 'https://pjh-eric.github.io/schulte-table/';
const RENDER = 'schulte-table-hy9r.onrender.com';
const CF = 'schulte-table-backup.eric-games.workers.dev';

async function open(b, renderUp, query) {
  const ctx = await b.newContext({ viewport: { width: 1180, height: 820 } });
  const p = await ctx.newPage();
  const hits = [];
  await ctx.route(SITE + '**', async route => {
    const u = new URL(route.request().url());
    const r = await fetch(LOCAL + u.pathname.replace('/schulte-table/', '') + u.search);
    let body = Buffer.from(await r.arrayBuffer());
    if (/\/config\.js$/.test(u.pathname)) body = Buffer.from(body.toString().replace("var INJECTED = '';", "var INJECTED = 'https://" + RENDER + "';"));
    await route.fulfill({ status: r.status, headers: { 'content-type': r.headers.get('content-type') || 'text/html' }, body });
  });
  await ctx.route('https://www.googletagmanager.com/**', r => r.abort());
  await ctx.route(/onrender\.com\/health|workers\.dev\/health/, async route => {
    const host = new URL(route.request().url()).host;
    if (host === RENDER && !renderUp) return route.abort('connectionrefused');
    const r = await fetch(LOCAL + 'health');
    return route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' }, body: await r.text() });
  });
  await ctx.routeWebSocket(/onrender\.com|workers\.dev/, ws => {
    const host = new URL(ws.url()).host;
    hits.push(host);
    if (host === RENDER && !renderUp) { ws.close({ code: 1011 }); return; }
    const up = new WebSocket(LOCAL.replace('http', 'ws') + 'ws');
    const queue = [];
    up.onopen = () => { queue.splice(0).forEach(m => up.send(m)); };
    up.onmessage = e => ws.send(e.data);
    up.onclose = () => { try { ws.close(); } catch (e) { /* ignore */ } };
    ws.onMessage(m => { if (up.readyState === 1) up.send(m); else queue.push(m); });
    ws.onClose(() => up.close());
  });
  await p.goto(SITE + (query || ''));
  await p.waitForTimeout(400);
  return { ctx, p, hits };
}

(async () => {
  const b = await chromium.launch({ executablePath: process.env.PW_CHROME || undefined });
  const ok = [];
  try {
    const primary = await open(b, true);
    assert.ok(await primary.p.evaluate(() => !!window.GameBackend), '正式網址啟用路由');
    await primary.p.evaluate(() => OnlineUI.enterLobby());
    await primary.p.waitForFunction(() => Net.status === 'open', null, { timeout: 15000 });
    assert.deepEqual(Array.from(new Set(primary.hits)), [RENDER], 'Render 正常時只連 Render');
    await primary.ctx.close();
    ok.push('render');

    /* Render 無法連線時切換至 Cloudflare。 */
    const s = await open(b, false);
    await s.p.evaluate(() => OnlineUI.enterLobby());
    await s.p.waitForFunction(() => Net.status === 'open', null, { timeout: 20000 });
    assert.deepEqual(Array.from(new Set(s.hits)), [RENDER, CF], '先嘗試 Render，再連 Cloudflare');
    ok.push('cloudflare');

    /* 開房後，邀請連結釘選 Cloudflare。 */
    await s.p.evaluate(() => Net.send({ type: 'create', name: '備援房主' }));
    await s.p.waitForFunction(() => !!OnlineUI.room, null, { timeout: 5000 });
    await s.p.waitForTimeout(300);
    const inv = await s.p.evaluate(() => document.getElementById('inv-url').textContent);
    assert.match(inv, /backend=cloudflare/, '邀請連結釘選備援');
    ok.push('invite');

    /* Render 恢復後，邀請連結仍會加入 Cloudflare 上的原房間。 */
    const q = inv.slice(inv.indexOf('?'));
    const g = await open(b, true, q);
    await g.p.waitForFunction(() => Net.status === 'open', null, { timeout: 15000 });
    assert.deepEqual(Array.from(new Set(g.hits)), [CF], '邀請連結只連備援');
    await g.p.click('#inv-play');
    await g.p.waitForFunction(() => OnlineUI.room && OnlineUI.room.seats.filter(Boolean).length === 2, null, { timeout: 5000 });
    ok.push('pinnedInvite');
    await g.ctx.close(); await s.ctx.close();
    console.log('failover-check OK:', ok.join(', '));
  } catch (e) {
    console.error('failover-check FAILED after [' + ok.join(', ') + ']:', e.message.split('\n')[0]);
    process.exitCode = 1;
  } finally { await b.close(); }
})();
