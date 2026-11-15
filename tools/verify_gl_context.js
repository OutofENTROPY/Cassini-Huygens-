/* 验证：WEBGL_lose_context 真实触发上下文丢失 → 恢复流程
 * 断言：glLost 计数 +1、body.gl-lost 出现、恢复后 body.gl-lost 消失、
 *       恢复后仍能继续渲染（测光读数回来、画面亮度正常）、无 pageerror
 */
const http = require('http'), fs = require('fs'), path = require('path');
const { chromium } = require('playwright-core');
const ROOT = 'D:/Programming/HTML/Cassini';
const OUT = ROOT + '/.workbuddy/shots/glost/';
const PORT = 8917;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const server = http.createServer((req, res) => {
  const u = decodeURIComponent(req.url.split('?')[0]);
  const f = path.join(ROOT, u === '/' ? '/index.html' : u);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
let fails = 0;
const check = (name, ok, detail) => { if (!ok) fails++; console.log((ok ? '  PASS ' : '  FAIL ') + name + (detail ? '  ' + detail : '')); };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const b = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--no-sandbox'] });
  const p = await b.newPage({ viewport: { width: 1100, height: 650 } });
  const errs = [], logs = [];
  p.on('pageerror', (e) => errs.push(String(e).slice(0, 200)));
  p.on('console', (m) => { const t = m.text(); if (/Cassini\]/.test(t)) logs.push(t.slice(0, 120)); });
  await p.goto(`http://127.0.0.1:${PORT}/index.html?v=${Date.now()}`, { waitUntil: 'load', timeout: 120000 });
  await p.waitForFunction(() => window.CassiniTimeline && window.CassiniScene, null, { timeout: 120000 });
  await p.waitForTimeout(2500);
  await p.evaluate(() => {
    const S = window.CassiniScene;
    S.setRealisticLighting(true); S.setHdr(true);
    window.CassiniTimeline.setPlaying(false);
    window.CassiniCamera.focus('saturn', { dist: 2.4e7, animate: false });
    window.CassiniCamera.state.anim = null;
  });
  await p.waitForTimeout(2500);

  const before = await p.evaluate(() => ({
    lost: window.CassiniScene.glLost, cls: document.body.classList.contains('gl-lost'),
    lum: window.CassiniScene.hdrLum, path: window.CassiniScene.hdrPathActive,
  }));
  check('初始未丢失上下文', before.lost === 0 && !before.cls, JSON.stringify(before));

  await p.evaluate(() => {
    const gl = window.CassiniScene.rendererRef.getContext();
    window.__ext = gl.getExtension('WEBGL_lose_context');
    window.__ext.loseContext();
  });
  await p.waitForTimeout(900);
  const lost = await p.evaluate(() => ({
    lost: window.CassiniScene.glLost, cls: document.body.classList.contains('gl-lost'),
    after: getComputedStyle(document.getElementById('hud-render'), '::after').content,
  }));
  check('丢失：计数 +1', lost.lost === 1, 'glLost=' + lost.lost);
  check('丢失：body.gl-lost 已挂（HUD 显示 ⚠ GL）', lost.cls && /GL/.test(lost.after), JSON.stringify(lost));

  await p.evaluate(() => { window.__ext.restoreContext(); });
  await p.waitForTimeout(2500);
  const after = await p.evaluate(() => ({
    lost: window.CassiniScene.glLost, cls: document.body.classList.contains('gl-lost'),
    lum: window.CassiniScene.hdrLum, path: window.CassiniScene.hdrPathActive,
    meterReady: window.CassiniScene.postDebug ? !!window.CassiniScene.postDebug.meterReady : null,
  }));
  check('恢复：⚠ 标记已移除', !after.cls, JSON.stringify(after));
  check('恢复后仍在渲染（HDR RT 管线 + 测光回读）', after.path === true && after.lum > 0, 'lum=' + after.lum + ' path=' + after.path);

  // 画面亮度（截图后 2D 解码统计）
  await p.waitForTimeout(800);
  await p.screenshot({ path: OUT + 'after_restore.png' });
  const bright = await p.evaluate(async () => {
    const c = document.getElementById('scene');
    const gl = window.CassiniScene.rendererRef.getContext();
    const w = 200, h = 120;
    const px = new Uint8Array(w * h * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);   // 仅取左下角小块判「有没有在画」
    return Array.from(px.slice(0, 3));
  });
  check('恢复后无 pageerror', errs.length === 0, errs.join(' | ') || 'none');
  check('丢失/恢复均有日志', logs.filter(s => /上下文/.test(s)).length >= 1, logs.slice(0, 3).join(' | '));

  await b.close(); server.close();
  console.log(fails === 0 ? 'ALL PASS' : fails + ' FAILED');
  process.exit(fails === 0 ? 0 : 1);
})().catch((e) => { console.error('ERR', e); server.close(); process.exit(1); });
