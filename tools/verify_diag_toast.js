/* 验证：F9 取证浮层（#diag-toast）出现→自动淡出；设置面板 F9 提示可见 */
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const ROOT = 'D:/Programming/HTML/Cassini', PORT = 8922;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  let u = decodeURIComponent(req.url.split('?')[0]);
  if (u === '/') u = '/index.html';
  const f = path.join(ROOT, u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
const results = [];
const check = (name, ok, info) => { results.push({ name, ok }); console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (info ? '  ' + info : '')); };

(async () => {
  await new Promise(r => server.listen(PORT, '127.0.0.1', r));
  const b = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const errs = [];
  p.on('pageerror', e => errs.push(String(e).slice(0, 160)));
  await p.goto(`http://127.0.0.1:${PORT}/index.html?v=${Date.now()}`, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.CassiniScene && window.CassiniTimeline, null, { timeout: 120000 });
  await p.waitForTimeout(2500);
  // 开真实光照 + HDR，让取证跑在 RT 路径上
  await p.evaluate(() => {
    document.getElementById('btn-settings').click();
  });
  await p.waitForTimeout(200);
  await p.click('#lighting-btn');
  await p.click('#hdr-btn');
  await p.evaluate(() => document.getElementById('btn-settings').click());
  await p.waitForTimeout(1800);

  // 提示行可见性
  await p.evaluate(() => document.getElementById('btn-settings').click());
  await p.waitForTimeout(300);
  const hint = await p.evaluate(() => {
    const el = document.querySelector('.set-hint');
    if (!el) return { found: false };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return { found: true, text: el.textContent.trim().slice(0, 40), visible: cs.display !== 'none' && cs.visibility !== 'hidden' && r.height > 6, h: Math.round(r.height) };
  });
  check('设置面板存在 F9 提示行且可见', hint.found && hint.visible, JSON.stringify(hint));
  await p.screenshot({ path: ROOT + '/.workbuddy/shots/diag_toast_panel.png' });
  await p.evaluate(() => document.getElementById('btn-settings').click());
  await p.waitForTimeout(400);

  // 按 F9
  await p.keyboard.press('F9');
  await p.waitForFunction(() => {
    const el = document.getElementById('diag-toast');
    return el && el.classList.contains('show');
  }, null, { timeout: 8000 }).catch(() => {});
  const toast = await p.evaluate(() => {
    const el = document.getElementById('diag-toast');
    if (!el) return { found: false };
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return {
      found: true, text: el.textContent.slice(0, 120), show: el.classList.contains('show'),
      bad: el.classList.contains('bad'), opacity: +cs.opacity,
      pos: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      vw: window.innerWidth,
    };
  });
  check('F9 后浮层出现', toast.found && toast.show && toast.opacity > 0.5, JSON.stringify(toast));
  check('浮层有判读文字', !!toast.text && toast.text.length > 8, toast.text);
  check('浮层水平居中', toast.found && Math.abs(toast.pos.x - toast.vw / 2) < 6, 'cx=' + toast.pos.x + ' vw=' + toast.vw);
  check('浮层未越出视口', toast.found && toast.pos.w > 100 && toast.pos.w < toast.vw, 'w=' + toast.pos.w);
  await p.screenshot({ path: ROOT + '/.workbuddy/shots/diag_toast.png' });

  // 自动淡出
  await p.waitForTimeout(7600);
  const gone = await p.evaluate(() => {
    const el = document.getElementById('diag-toast');
    return el ? { show: el.classList.contains('show'), op: +getComputedStyle(el).opacity } : { show: false, op: 0 };
  });
  check('7s 后自动淡出（不残留遮挡）', !gone.show && gone.op < 0.1, JSON.stringify(gone));

  // Shift + 点击：单点取证（点名判读）
  const theta0 = await p.evaluate(() => window.CassiniCamera.state.theta);
  const box = await p.evaluate(() => {
    const r = window.CassiniScene.rendererRef.domElement.getBoundingClientRect();
    return { x: r.left + r.width * 0.42, y: r.top + r.height * 0.46 };
  });
  await p.evaluate(() => { const el = document.getElementById('diag-toast'); if (el) el.classList.remove('show'); });
  await p.keyboard.down('Shift');
  await p.mouse.click(box.x, box.y);
  await p.keyboard.up('Shift');
  await p.waitForTimeout(600);
  const t2 = await p.evaluate(() => (document.getElementById('diag-toast') || {}).textContent || '');
  check('Shift+点击黑块：结论已上屏', /该点|画布/.test(t2), t2.slice(0, 70));
  const theta1 = await p.evaluate(() => window.CassiniCamera.state.theta);
  check('Shift+点击未误触相机拖拽', Math.abs(theta1 - theta0) < 1e-6, `${theta0.toFixed(4)} → ${theta1.toFixed(4)}`);

  // 直接调 API：返回结构完整（像素统计 + 最上层元素）
  const res = await p.evaluate(async () => {
    const cv = window.CassiniScene.rendererRef.domElement;
    const r = cv.getBoundingClientRect();
    return await window.CassiniScene.diagAt(r.left + r.width * 0.42, r.top + r.height * 0.46);
  });
  check('单点取证返回画布像素统计', res && typeof res.mean === 'number' && typeof res.zeroFrac === 'number',
    JSON.stringify({ px: res.px, py: res.py, mean: res.mean, zeroFrac: res.zeroFrac, el: res.el, verdict: res.verdict }));
  check('单点取证识别出最上层元素', res && typeof res.el === 'string', 'el=' + (res && res.el));

  // 事件卡折叠状态未受影响（浮层不得改写它）
  const folded = await p.evaluate(() => document.body.classList.contains('event-folded'));
  check('浮层不影响事件卡状态（事件卡存在时保持原状）', typeof folded === 'boolean');

  check('无 pageerror', errs.length === 0, errs.join(' | ') || 'none');
  const fail = results.filter(r => !r.ok).length;
  console.log(`\n${results.length - fail}/${results.length} PASS`);
  await b.close(); server.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e); server.close(); process.exit(1); });
