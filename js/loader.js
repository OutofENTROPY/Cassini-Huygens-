/* loader.js — 启动加载器：接管全部脚本装载并驱动三条实时进度条
 *
 * ── 进度语义（20261128 重构）───────────────────────────────────────────
 * 主条 = 预计「耗时」占比，不是字节占比：每个资源组的工作量先折算成预计毫秒
 *  （下载 = 字节 / 带宽先验，解析 = 字节 × 每 MB 解析成本先验），槽宽按占比分配。
 *  实际完成量（done）用**实测**累加：下载按字节折算，解析按 eval 实测耗时，
 *  收尾阶段按相邻事件之间的真实墙钟时间——所以条子走的是真时间，不是猜的数字。
 *
 * 三段结构（颜色 = 资源组）：
 *   橙 = 框架脚本 · 青 = 贴图数据 · 蓝 = 轨道数据 · 紫 = 模型数据 · 灰 = 构建与解析
 *
 * 灰段（构建与解析）是旧版最大的谎：旧实现只给它 5% 权重、且在 scene.init
 *  返回时就置 1，于是「主条 100% → 还要等 3~5 秒」。现在它覆盖
 *  scene.init + 21 张贴图解码 + GLB 解析 + 首帧，权重按时间给，且只在
 *  全部收尾工作真正完成后才允许到 1。
 *
 * 99% 天花板：未全部完成时显示值与条位置都封顶 0.99，绝不出现「100% 还在转」。
 *
 * 平滑：主线程在整个启动期有 90%+ 时间被数据脚本 eval 占满（实测最长单次阻塞
 *  2 秒），JS 的逐帧动画、定时器全部停摆——只有合成器（transform/opacity）
 *  还能动。因此每个可见量都只走 transform: scaleX，并在长任务开始前用
 *  「预测时长」预排一次 transition：任务期间由合成器自己走完，任务返回后用
 *  实测值校正。填充头部带一颗呼吸光晕（纯 CSS 动画），条子被冻住时界面
 *  仍有「在工作」的视觉信号。
<<<<<<< HEAD
 *
 * 文案：下载期是 3 路并发，所以**不写「当前正在下载某文件」**（旧版按字节事件
 *  切标签，贴图与轨道同时在传 → 文案与速度每秒翻好几次）。现在阶段行恒定，
 *  每个在传文件各占一行（名称 + 自身字节），第 4 行依次留给「正在解析 / 最近
 *  完成」——列表始终 4 行填满，配合 CSS 里锁死的块高度，条子全程不会位移；
 *  速度只用一条聚合值（全部流字节总量 / 墙钟，1.5 s 窗 + 重平滑 + 0.5 刻度）。
=======
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
 *
 * 在线版：XHR 3 路并发下载真实字节进度，按 manifest 顺序经间接 eval 执行
 *（全局作用域语义与 <script> 一致）；file:// 或 XHR 失败：回退为 <script src>
 * 串行注入（onload 里程碑，靠预排动画补位）。
 */
(function () {
  'use strict';

  /* ---------- 资源清单（执行顺序 = 原index.html脚本顺序，勿乱） ---------- */
  var V = {
    three: '2026094', gltf: '2026103', tex: '2026401', stars: '2026094',
    cassini: '2026105', moons: '2026105', attitude: '2026301', models: '20261011d',
    events: '2026405', jtex: '2026103',     huygens: '20261011e', cmodel: '20261011d',
    scene: '20261128a', camera: '20261004b', timeline: '20261004c', main: '20261128a',
  };
  console.log('[Cassini] module versions:', JSON.stringify(V));   // 自查缓存：控制台应出现本行且 scene 为最新
  window.CassiniVersions = V;   // HUD 徽标展示用：截图自证运行版本（20261010h）
  var MANIFEST = [
    ['lib/three.min.js?v=' + V.three, 'lib', 607784],
    ['lib/GLTFLoader.js?v=' + V.gltf, 'lib', 103311],
    ['data/textures.js?v=' + V.tex, 'tex', 17882421],
    ['data/stars.js?v=' + V.stars, 'tex', 454907],
    ['data/cassini_data.p00.js?v=' + V.cassini + 'p0', 'orbit', 4000155],
    ['data/cassini_data.p01.js?v=' + V.cassini + 'p1', 'orbit', 957883],
    ['data/cassini_data.p02.js?v=' + V.cassini + 'p2', 'orbit', 4000154],
    ['data/cassini_data.p03.js?v=' + V.cassini + 'p3', 'orbit', 3436746],
    ['data/cassini_data.p04.js?v=' + V.cassini + 'p4', 'orbit', 4000166],
    ['data/cassini_data.p05.js?v=' + V.cassini + 'p5', 'orbit', 2606406],
    ['data/cassini_data.asm.js?v=' + V.cassini + 'a', 'orbit', 5734485],
    ['data/moons_data.p00.js?v=' + V.moons + 'm0', 'orbit', 4000152],
    ['data/moons_data.p01.js?v=' + V.moons + 'm1', 'orbit', 190600],
    ['data/moons_data.p02.js?v=' + V.moons + 'm2', 'orbit', 4000148],
    ['data/moons_data.p03.js?v=' + V.moons + 'm3', 'orbit', 1587412],
    ['data/moons_data.asm.js?v=' + V.moons + 'a', 'orbit', 9160446],
    ['data/models.js?v=' + V.models, 'model', 5822067],
    ['data/attitude_data.js?v=' + V.attitude, 'orbit', 8986981],
    ['js/events.js?v=' + V.events, 'lib', 10112],
    ['js/textures.js?v=' + V.jtex, 'lib', 28186],
    ['js/huygens.js?v=' + V.huygens, 'lib', 32142],
    ['js/cassini_model.js?v=' + V.cmodel, 'lib', 45893],
    ['js/scene.js?v=' + V.scene, 'lib', 314707],
    ['js/camera.js?v=' + V.camera, 'lib', 16538],
    ['js/timeline.js?v=' + V.timeline, 'lib', 6625],
    ['js/main.js?v=' + V.main, 'lib', 31414],
  ];

  /* ---------- 工作量先验（毫秒）----------
   * 带宽先验 20 MB/s：部署目标是 GitHub Pages 的普通宽带用户；本机 localhost
   * 会快得多，此时下载段提前走满、收尾段占的时间比例自然变大（完成即置 1，
   * 不会出现「永远到不了的段」）。解析成本 10 ms/MB 取桌面实测中位；收尾段
   * 2.6 s 覆盖 21 张贴图解码 + GLB 解析 + 首帧（软渲染实测 4.8 s、真机 GPU
   * 约 1.5 s，取中间偏保守值，宁可早到 99% 也不早到 100%）。 */
  var SPEED_PRIOR = 20 * 1048576;
  var K_EVAL = 10;
  var W_TAIL = 2600;
  var ETAIL_MARKS = 26;          // 收尾段可预期的进度事件数（21 贴图 + GLB + 首帧）

  function dlW(b) { return b / SPEED_PRIOR * 1000; }
  function evW(b) { return b / 1048576 * K_EVAL; }
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }

  /* ---------- 资源组 ---------- */
  var GROUPS = {
    lib:   { dl: '下载框架脚本', ev: '解析框架脚本', color: '#f0a13c' },
    tex:   { dl: '下载贴图数据', ev: '解析贴图数据', color: '#35c99a' },
    orbit: { dl: '下载轨道数据', ev: '解析轨道数据', color: '#5c9dff' },
    model: { dl: '下载模型数据', ev: '解析模型数据', color: '#b07ef0' },
    scene: { dl: '构建场景',     ev: '解析资源',     color: '#8fa3bf' },
  };
  var ORDER = ['lib', 'tex', 'orbit', 'model', 'scene'];
  var DL_GROUPS = ['lib', 'tex', 'orbit', 'model'];

  ORDER.forEach(function (k) {
    var g = GROUPS[k];
    g.files = [];
    g.bytes = 0;
    g.loaded = 0;          // 已下载字节
    g.done = 0;            // 已完成工作量（ms，实测累计）
    g.prior = 0;           // 预计总工作量（ms）
    g.disp = 0;            // 显示进度（单调，可含预排爬行）
    g.evaled = 0;          // 已解析文件数
    g.complete = false;
  });
  MANIFEST.forEach(function (f) {
    var g = GROUPS[f[1]];
    g.files.push(f); g.bytes += f[2];
  });
  DL_GROUPS.forEach(function (k) {
    var g = GROUPS[k];
    g.prior = dlW(g.bytes) + evW(g.bytes);
  });
  GROUPS.scene.prior = W_TAIL;

  /* 槽宽 = 时间占比；框架脚本组实测仅 ~1%，设下限否则窄到不可见 */
  var MIN_SLOT = 0.04;
  var totalPrior = 0;
  ORDER.forEach(function (k) { totalPrior += GROUPS[k].prior; });
  var floorSum = 0, flexSum = 0;
  ORDER.forEach(function (k) {
    var s = GROUPS[k].prior / totalPrior;
    if (s < MIN_SLOT) floorSum += MIN_SLOT; else flexSum += s;
  });
  var flexAvail = 1 - floorSum;
  var acc = 0;
  ORDER.forEach(function (k, i, arr) {
    var s = GROUPS[k].prior / totalPrior;
    var w = s < MIN_SLOT ? MIN_SLOT : s / flexSum * flexAvail;
    GROUPS[k].slot = w;
    acc += w;
    if (i === arr.length - 1) GROUPS[k].slot += 1 - acc;   // 尾组吸收舍入
  });

  /* ---------- DOM ---------- */
  var loadingEl = document.getElementById('loading');
  var textEl = document.getElementById('loading-text');
  var stageEl = document.getElementById('load-stage');
<<<<<<< HEAD
  var itemsEl = document.getElementById('ld-items');
  var metaEl = document.getElementById('ld-meta');
=======
  var detailEl = document.getElementById('load-detail');
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
  var mainBarEl = document.getElementById('loadbar-main');
  var pctEl = document.getElementById('load-pct');
  var texFillEl = document.getElementById('loadbar-tex-fill');
  var texPctEl = document.getElementById('load-pct-tex');
  var modelFillEl = document.getElementById('loadbar-model-fill');
  var modelPctEl = document.getElementById('load-pct-model');
  var fills = {};

  ORDER.forEach(function (k) {
    var seg = document.createElement('div');
    seg.className = 'load-seg';
    // 段间 2px 间隙由 CSS gap 提供；每段扣除 1.6px（5 段共 8px = 4 道间隙），
    // 总宽恰好铺满且不溢出（此前 padding 方案曾把末段挤出裁剪区）
    seg.style.width = 'calc(' + (GROUPS[k].slot * 100).toFixed(2) + '% - 1.6px)';
    var fill = document.createElement('div');
    fill.className = 'load-fill';
    fill.style.background = GROUPS[k].color;
    fill.style.transform = 'scaleX(0)';
    seg.appendChild(fill);
    mainBarEl.appendChild(seg);
    fills[k] = fill;
  });

  /* ---------- 显示层 ---------- */
  var lastStage = '', lastDetail = '';
  function setStage(text) {
    if (text === lastStage) return;
    lastStage = text;
    stageEl.textContent = text;
    stageEl.classList.remove('swap');        // 交叉淡入：只是 opacity/transform，合成器可跑
    void stageEl.offsetWidth;
    stageEl.classList.add('swap');
  }
  function setDetail(text) {
<<<<<<< HEAD
    // 只负责底部那一行；列表内容由 refreshText 统一渲染（高度恒定，不随阶段伸缩）
    setMeta(text);
=======
    if (text === lastDetail) return;
    lastDetail = text;
    detailEl.textContent = text;
    detailEl.classList.toggle('empty', !text);
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
  }

  /* 单调爬行：目标必须 ≥ 当前显示值；只写 transform（合成器动画，
   * 主线程被 eval 占满时仍由合成器推进） */
  function paintFill(el, frac) {
    el.style.transform = 'scaleX(' + frac.toFixed(4) + ')';
<<<<<<< HEAD
  }
  function show(k, target, ms, ease) {
    var g = GROUPS[k];
    target = Math.min(1, Math.max(0, target));
    if (target > g.disp) g.disp = target;
    var el = fills[k];
    el.style.transitionDuration = (ms || 0) + 'ms';
    el.style.transitionTimingFunction = ease || 'cubic-bezier(.25,.1,.25,1)';
    paintFill(el, g.disp);
    paint();
  }
  var CEIL = 0.99;    // 未全部完成时的天花板
  function groupFill(g) {
    var f = g.prior > 0 ? g.done / g.prior : 1;
    return g.complete ? 1 : Math.min(CEIL, f);
  }

  /* ---------- 百分比 / 速度 / 剩余时间 ---------- */
  var shownPct = -1;
  var hist = [{ t: 0, w: 0 }];          // 工作量-时间采样，用于速率与剩余时间
  var etaMs = -1, etaSuffix = '';

  /* ---------- 聚合下载速度 ----------
   * 一条数字，覆盖全部并发流：取「已收字节总量」在 1.5 s 窗口内的斜率再走
   * EMA。旧实现按单个 XHR 的 onprogress 取瞬时值，三路交错到达 + 文件完成时
   * 补记剩余字节，会让数字每秒上下乱跳好几次（用户实测反馈「速度来回切换」）。
   */
  var speedEMA = 0;
  var speedShow = 0, speedShowT = 0;   // 显示用采样值（700 ms + 死区，避免末位狂跳）
  var dlHist = [{ t: 0, b: 0 }];
  var totalBytes = 0;
  MANIFEST.forEach(function (f) { totalBytes += f[2]; });
  function loadedBytes() {
    var s = 0;
    for (var i = 0; i < DL_GROUPS.length; i++) s += GROUPS[DL_GROUPS[i]].loaded;
    return s;
  }
  function trackSpeed() {
    if (!byteProgress) return;         // 回退路径的字节来自 onload 里程碑，不是真实速率
    var t = now(), b = loadedBytes();
    var last = dlHist[dlHist.length - 1];
    if (t - last.t >= 200) {
      dlHist.push({ t: t, b: b });
      if (dlHist.length > 16) dlHist.shift();
    }
    // 1.5 s 窗口 + 重平滑（α=0.2）：三路并发下瞬时速率本身就在抖，窗口太短会
    // 把网络抖动直接搬到界面上（实测 800 ms 窗口时数字在 2.2~2.8 之间摆）
    var ref = dlHist[0];
    for (var i = dlHist.length - 1; i >= 0; i--) {
      if (t - dlHist[i].t >= 1500) { ref = dlHist[i]; break; }
    }
    var dt = t - ref.t, db = b - ref.b;
    if (dt >= 600 && db > 0) {
      var inst = db / dt * 1000;
      speedEMA = speedEMA > 0 ? speedEMA * 0.8 + inst * 0.2 : inst;
    }
  }

  function doneTotal() {
    var s = 0;
    ORDER.forEach(function (k) { s += GROUPS[k].done; });
    return s;
  }
  function remainingW() {
    var s = 0;
    ORDER.forEach(function (k) {
      var g = GROUPS[k];
      if (!g.complete) s += Math.max(0, g.prior - g.done);
    });
    return s;
  }
  function trackRate() {
    var t = now(), w = doneTotal();
    var last = hist[hist.length - 1];
    if (t - last.t >= 200) {
      hist.push({ t: t, w: w });
      if (hist.length > 12) hist.shift();
    }
    // ~1.2 s 滑窗速率（ms 工作量 / ms 墙钟）
    var ref = hist[0];
    for (var i = hist.length - 1; i >= 0; i--) {
      if (t - hist[i].t >= 1200) { ref = hist[i]; break; }
    }
    var dt = t - ref.t, dw = w - ref.w;
    if (dt > 300 && dw > 0) etaMs = remainingW() / (dw / dt);
  }
  function fmtEta(ms) {
    if (!isFinite(ms) || ms <= 0) return '';
    var s = Math.round(ms / 1000);
    if (s <= 0) return '';
    if (s < 60) return '约 ' + s + ' 秒';
    return '约 ' + Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
  }
  function fmtMB(b) {
    if (!(b >= 52429)) return '0';           // < 0.05 MB 一律显示 0（避免满屏「0.0」）
    return (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
  }
  function fmtSize(b) {
    if (b >= 1048576) return fmtMB(b) + ' MB';
    return Math.max(1, Math.round((b || 0) / 1024)) + ' KB';
  }

  function paint() {
    var p = 0;
    ORDER.forEach(function (k) { p += GROUPS[k].slot * GROUPS[k].disp; });
    trackRate();
    var all = allDone();
    if (!all) p = Math.min(p, CEIL);
    var pct = all ? 100 : Math.floor(p * 100 + 1e-6);
    if (pct !== shownPct) { shownPct = pct; pctEl.textContent = pct + '%'; }
    etaSuffix = (all || etaMs < 0 || !isFinite(etaMs)) ? '' : fmtEta(etaMs);
  }

  /* ---------- 阶段文字 ----------
   * 下载期是**三路并发**：①阶段行不再跟随「某一个文件」来回跳（旧版按字节
   *  事件切文件名，贴图与轨道同时在传 → 文案与速度都在两秒内翻好几次）；
   *  ②改为把每个在传的文件各列一行，谁在传一目了然，行序固定按 manifest
   *  顺序，消失/新增不打乱其余行；③速度只用一条聚合值。
   */
  var rowEls = [], collapsed = false;
  var DL_ROWS = 3;                 // 并发下载行数（= CONC）
  var ROW_MAX = 4;                 // 列表固定 4 槽：3 路下载 + 1 行（解析中 / 最近完成）

  function rowAt(i) {
    if (!rowEls[i]) {
      var r = document.createElement('div');
      r.className = 'ld-item';
      var nm = document.createElement('span'); nm.className = 'ld-name';
      var num = document.createElement('span'); num.className = 'ld-num';
      r.appendChild(nm); r.appendChild(num);
      itemsEl.appendChild(r);
      rowEls[i] = { el: r, nm: nm, num: num, n: null, v: null, c: null };
    }
    return rowEls[i];
  }
  function setRow(i, name, num, cls) {
    if (collapsed) { itemsEl.classList.remove('collapsed'); collapsed = false; }
    var r = rowAt(i);
    if (r.el.style.display === 'none') r.el.style.display = '';
    if (r.n !== name) { r.n = name; r.nm.textContent = name; }
    if (r.v !== num) { r.v = num; r.num.textContent = num; }
    if (r.c !== cls) { r.c = cls; r.el.className = 'ld-item' + (cls ? ' ' + cls : ''); }
  }
  function hideRows(from) {
    for (var i = from; i < rowEls.length; i++) {
      if (rowEls[i].el.style.display !== 'none') rowEls[i].el.style.display = 'none';
    }
    // 整块收起（收尾阶段）：留着 41px 预留高度会在「解析资源」下面挖个空洞
    if (from === 0 && !collapsed) { itemsEl.classList.add('collapsed'); collapsed = true; }
  }
  function setMeta(text) {
    if (text === lastDetail) return;
    lastDetail = text;
    metaEl.textContent = text;
    metaEl.classList.toggle('empty', !text);
  }

  /* ---------- 在传 / 在解析的文件（列表数据源） ---------- */
  var dlActive = {}, dlCount = 0;   // idx → { group, name, bytes, got }
  var dlRecent = [];                // 最近完成的下载（新的在前），用来填满固定行数
  var evActive = null;              // 正在 eval 的文件（阻塞期画面冻结，这行就是「在解析谁」）
  function dlBegin(i) {
    if (dlActive[i]) return;
    var f = MANIFEST[i];
    dlActive[i] = { group: f[1], name: shortName(f[0]), bytes: f[2], got: 0 };
    dlCount++;
  }
  function dlEnd(i) {
    var a = dlActive[i];
    if (!a) return;
    delete dlActive[i]; dlCount--;
    dlRecent.unshift({ name: a.name, bytes: a.bytes });
    if (dlRecent.length > 6) dlRecent.pop();
  }

  function dlMeta() {
    var bits = [];
    if (!byteProgress) {
      // file:// 回退：拿不到字节进度，只报体积与项数（不编数字）
      var doneN = 0;
      ORDER.forEach(function (k) { doneN += GROUPS[k].evaled; });
      bits.push('共 ' + fmtMB(totalBytes) + ' MB');
      bits.push('已加载 ' + doneN + ' / ' + MANIFEST.length + ' 项');
      return bits.join(' · ');
    }
    var got = loadedBytes();
    var tNow = now();
    if (speedEMA > 0) {
      // 400 ms 采样 + 0.12 MB/s 死区：实测 20 Mbps 下末位会在 2.4/2.5 之间来回
      // 闪（纯舍入噪声），加死区后只在速率真的变了才动
      if (tNow - speedShowT > 700 &&
          (!speedShow || Math.abs(speedEMA - speedShow) > 0.2 * 1048576 || tNow - speedShowT > 3000)) {
        speedShow = speedEMA; speedShowT = tNow;
      }
      var mb = speedShow / 1048576;
      // ≥1 MB/s 只报到 0.5 的刻度（2.4/2.5/2.6 在界面上是同一个数），慢网才报小数
      if (mb >= 0.05) bits.push((mb >= 1 ? (Math.round(mb * 2) / 2).toFixed(1) : mb.toFixed(1)) + ' MB/s');
    }
    bits.push(fmtMB(got) + ' / ' + fmtMB(totalBytes) + ' MB');
    var left = totalBytes - got;
    // 前 1.2 s 窗口还没铺满，速率是爬升中的低估 → 不报剩余时间（否则开局会闪
    // 一下「约 9 分」再一路掉到「约 1 分」）
    var stable = dlHist.length >= 3 && now() - dlHist[0].t >= 1200;
    if (stable && speedEMA > 0 && left > 0) {
      var s = Math.round(left / speedEMA);
      if (s >= 1) bits.push('约 ' + (s < 60 ? s + ' 秒' : Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒'));
    }
    return bits.join(' · ');
  }

  /* 行列表永远填满 ROW_MAX 个槽：空槽会让「正在加载数据」下面出现空洞，
   * 而槽数变化（3↔4）会让整个居中布局重新居中 → 条子上下跳 7px（实测）。
   * 所以：在传文件 → 正在解析 → 最近完成，依次填，直到填满。 */
  function fillRecent(n, limit) {
    for (var j = 0; j < dlRecent.length && n < limit; j++) {
      setRow(n++, dlRecent[j].name, '已完成 · ' + fmtSize(dlRecent[j].bytes), 'done');
    }
    return n;
  }

  function refreshText() {
    if (finished) return;
    if (!dlDone) {
      trackSpeed();
      // 阶段行恒定一句，换行只由「下载期 → 收尾期」这一处发生，杜绝来回跳
      setStage(dlCount || evActive ? '正在加载数据' : '正在准备…');
      var n = 0;
      // 数字串键按升序遍历 = manifest 顺序，行不会因到达顺序而重排
      for (var key in dlActive) {
        var a = dlActive[key];
        // 回退路径拿不到字节进度：只报体积，不写「0 / x MB」这种假读数
        setRow(n++, a.name, byteProgress
          ? fmtMB(a.got) + ' / ' + fmtMB(a.bytes) + ' MB'
          : fmtSize(a.bytes), '');
        if (n >= DL_ROWS) break;
      }
      if (evActive && n < ROW_MAX) setRow(n++, evActive.name, '解析中 · ' + fmtSize(evActive.bytes), 'ev');
      hideRows(fillRecent(n, ROW_MAX));
      setMeta(dlMeta());
      return;
    }
    // 收尾阶段：主行说在做什么，行列表换成当前阶段真正在做的事
    if (!sceneDone) {
      // 场景构建还没开始解码贴图：列表保留刚下载完的那几项
      setStage('构建场景');
      hideRows(fillRecent(0, ROW_MAX));
      setDetail('天体几何 · 材质 · 轨道线');
    } else {
      setStage('解析资源');
      // 逐张贴图解码，最近 4 张（旧的在上、新的在下，删除时只有最上一行消失）
      var keys = Object.keys(texInitiated);
      var m = 0, start = Math.max(0, keys.length - ROW_MAX);
      for (var i = start; i < keys.length; i++) {
        var nm = keys[i], ok = !!texDone[nm];
        setRow(m++, nm, ok ? '已解码' : '解码中', ok ? 'done' : 'ev');
      }
      hideRows(m);
      var sub = [];
      if (texTotal) sub.push('纹理 ' + texDoneCount + '/' + texTotal);
      sub.push(modelFrac >= 1 ? '模型 就绪' : (modelFrac > 0 ? '模型 解析中' : '模型 等待中'));
      if (etaSuffix && !allDone()) sub.push(etaSuffix);
      setDetail(sub.join(' · '));
    }
  }

=======
  }
  function show(k, target, ms, ease) {
    var g = GROUPS[k];
    target = Math.min(1, Math.max(0, target));
    if (target > g.disp) g.disp = target;
    var el = fills[k];
    el.style.transitionDuration = (ms || 0) + 'ms';
    el.style.transitionTimingFunction = ease || 'cubic-bezier(.25,.1,.25,1)';
    paintFill(el, g.disp);
    paint();
  }
  var CEIL = 0.99;    // 未全部完成时的天花板
  function groupFill(g) {
    var f = g.prior > 0 ? g.done / g.prior : 1;
    return g.complete ? 1 : Math.min(CEIL, f);
  }

  /* ---------- 百分比 / 速度 / 剩余时间 ---------- */
  var shownPct = -1;
  var hist = [{ t: 0, w: 0 }];          // 工作量-时间采样，用于速率与剩余时间
  var speedEMA = 0, lastSpeedT = 0;
  var etaMs = -1, etaSuffix = '';

  function doneTotal() {
    var s = 0;
    ORDER.forEach(function (k) { s += GROUPS[k].done; });
    return s;
  }
  function remainingW() {
    var s = 0;
    ORDER.forEach(function (k) {
      var g = GROUPS[k];
      if (!g.complete) s += Math.max(0, g.prior - g.done);
    });
    return s;
  }
  function trackRate() {
    var t = now(), w = doneTotal();
    var last = hist[hist.length - 1];
    if (t - last.t >= 200) {
      hist.push({ t: t, w: w });
      if (hist.length > 12) hist.shift();
    }
    // ~1.2 s 滑窗速率（ms 工作量 / ms 墙钟）
    var ref = hist[0];
    for (var i = hist.length - 1; i >= 0; i--) {
      if (t - hist[i].t >= 1200) { ref = hist[i]; break; }
    }
    var dt = t - ref.t, dw = w - ref.w;
    if (dt > 300 && dw > 0) etaMs = remainingW() / (dw / dt);
  }
  function fmtEta(ms) {
    if (!isFinite(ms) || ms <= 0) return '';
    var s = Math.round(ms / 1000);
    if (s <= 0) return '';
    if (s < 60) return '约 ' + s + ' 秒';
    return '约 ' + Math.floor(s / 60) + ' 分 ' + (s % 60) + ' 秒';
  }
  function fmtMB(b) {
    return (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
  }

  function paint() {
    var p = 0;
    ORDER.forEach(function (k) { p += GROUPS[k].slot * GROUPS[k].disp; });
    trackRate();
    var all = allDone();
    if (!all) p = Math.min(p, CEIL);
    var pct = all ? 100 : Math.floor(p * 100 + 1e-6);
    if (pct !== shownPct) { shownPct = pct; pctEl.textContent = pct + '%'; }
    etaSuffix = (all || etaMs < 0 || !isFinite(etaMs)) ? '' : fmtEta(etaMs);
  }

  /* ---------- 阶段文字 ---------- */
  var curFile = null, curAction = null;   // 'dl' | 'ev'
  function stageFor(k, action) {
    var g = GROUPS[k];
    return action === 'ev' ? g.ev : g.dl;
  }
  function refreshText() {
    if (finished) return;
    if (!dlDone) {
      // 阶段行跟随「当前正在下载/解析的那一项」；文件切换才更新（三路并发时
      // 跟字节事件会高频跳变）
      var k = curFile ? curFile.group : null;
      if (!k) {
        for (var i = 0; i < ORDER.length; i++) {
          if (!GROUPS[ORDER[i]].complete) { k = ORDER[i]; break; }
        }
      }
      setStage(k ? stageFor(k, curAction || 'dl') : '正在准备…');
      if (!curFile) { setDetail(''); return; }
      var bits = [curFile.name];
      if (curAction === 'dl' && byteProgress) {
        // 显示**当前文件**的字节，不是整组字节：标签是文件名，配整组数字会读错
        var got = Math.min(curFile.bytes, bytesSeen[curFile.idx] || 0);
        bits.push(fmtMB(got) + ' / ' + fmtMB(curFile.bytes) + ' MB');
        if (speedEMA > 0) bits.push((speedEMA / 1048576).toFixed(1) + ' MB/s');
        if (etaSuffix) bits.push(etaSuffix);
      } else {
        // file:// 回退：<script> 注入拿不到字节进度，只报体积（不编数字）
        bits.push(fmtMB(curFile.bytes) + ' MB');
        if (etaSuffix) bits.push(etaSuffix);
      }
      setDetail(bits.join(' · '));
      return;
    }
    // 收尾阶段：主行说在做什么，副行说做到哪了
    if (!sceneDone) {
      setStage('构建场景');
      setDetail('天体几何 · 材质 · 轨道线');
    } else {
      setStage('解析资源');
      var sub = [];
      if (texTotal) sub.push('纹理 ' + texDoneCount + '/' + texTotal);
      sub.push(modelFrac >= 1 ? '模型 就绪' : (modelFrac > 0 ? '模型 解析中' : '模型 等待中'));
      if (etaSuffix && !allDone()) sub.push(etaSuffix);
      setDetail(sub.join(' · '));
    }
  }

>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
  /* ---------- 并行细条 ---------- */
  var texInitiated = {}, texDone = {}, texTotal = 0, texDoneCount = 0;
  var texTimeout = false;
  function refreshTex(ms) {
    if (!texTotal) { texPctEl.textContent = '准备中'; return; }
    var f = texTimeout ? 1 : texDoneCount / texTotal;
    texFillEl.style.transitionDuration = (ms || 500) + 'ms';
    texFillEl.style.transitionTimingFunction = 'cubic-bezier(.2,.65,.4,1)';
    paintFill(texFillEl, f);
    texPctEl.textContent = texDoneCount + '/' + texTotal;
    texFillEl.classList.toggle('lit', texDoneCount >= texTotal);
  }
  var modelFrac = 0;
  function refreshModel(ms) {
    modelFillEl.style.transitionDuration = (ms || 700) + 'ms';
    modelFillEl.style.transitionTimingFunction = 'cubic-bezier(.2,.65,.4,1)';
    paintFill(modelFillEl, modelFrac);
    modelPctEl.textContent = modelFrac >= 1 ? '完成' :
      (modelFrac >= 0.7 ? '解析几何' : (modelFrac > 0 ? '读取数据' : '等待中'));
    modelFillEl.classList.toggle('lit', modelFrac >= 1);
  }

  /* ---------- 完成判定 ---------- */
  var dlDone = false, sceneDone = false, firstFrameSeen = false;
  var finished = false;
  function allDone() {
    return dlDone && sceneDone && firstFrameSeen &&
      modelFrac >= 1 && texTotal > 0 && (texDoneCount >= texTotal || texTimeout);
  }
  function check() {
    if (finished) return;
    refreshText();
    if (!allDone()) return;
    finished = true;
    setStage('准备就绪');
<<<<<<< HEAD
    // 终态直接呈现：overlay 160 ms 后就开始淡出，别让这四个字还在淡入途中
    stageEl.classList.remove('swap');
=======
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
    setDetail('纹理 ' + texDoneCount + '/' + texTotal + ' · 模型 完成');
    // 五段全部到 1（含末段灰条），再停留一瞬让「准备就绪」被看见
    ORDER.forEach(function (k) {
      GROUPS[k].complete = true;
      GROUPS[k].done = GROUPS[k].prior;
      show(k, 1, 320);
    });
    refreshTex(320); refreshModel(320);
    shownPct = 100; pctEl.textContent = '100%';
    // 100% 只停留一瞬：旧版停 1 s 以上像卡死，这里 160 ms 后开始淡出（淡出本身
    // 500 ms，期间场景已经可见，用户看到的是「加载页淡出」而不是「100% 干等」）
    setTimeout(function () { loadingEl.classList.add('done'); }, 160);
    setTimeout(function () { loadingEl.style.display = 'none'; }, 720);
  }

  /* ---------- 下载 + 按序执行 ---------- */
  var CONC = 3;
  var results = new Array(MANIFEST.length);
  var bytesSeen = MANIFEST.map(function () { return 0; });
  var nextDl = 0, nextExec = 0, inflight = 0;
  var failed = false;
  var byteProgress = true;   // <script> 注入回退时无字节事件，明细只报体积
  var tailMark = 0;

  function fail(msg) {
    if (failed) return;
    failed = true;
    textEl.textContent = '启动失败: ' + msg;
    textEl.style.color = '#ff8f8f';
    setStage('启动失败');
<<<<<<< HEAD
    hideRows(0);
=======
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
    setDetail(String(msg));
  }

  function shortName(url) {
    // 保留一级目录：data/textures.js 与 js/textures.js 同名，只取 basename 会歧义
    return url.split('?')[0].split('/').slice(-2).join('/');
  }

  function addBytes(i, loaded) {
    var f = MANIFEST[i];
    loaded = +loaded || 0;                       // 进度事件异常时退化为文件完成里程碑
    var capped = Math.min(f[2], loaded);
    var g = GROUPS[f[1]];
    var delta = Math.max(0, capped - bytesSeen[i]);
    bytesSeen[i] = capped;
    g.loaded += delta;

<<<<<<< HEAD
    var a = dlActive[i];
    if (a && capped > a.got) a.got = capped;

    g.done += dlW(delta);
    show(f[1], groupFill(g), 220);
    markGroupDone(f[1]);
    refreshText();                               // 内部做聚合测速（150 ms 采样）
=======
    // 瞬时速度（EMA，120 ms 节流）
    var t = now();
    if (!lastSpeedT) lastSpeedT = t;
    else if (delta > 0 && t - lastSpeedT >= 120) {
      var inst = delta / (t - lastSpeedT) * 1000;
      speedEMA = speedEMA ? speedEMA * 0.72 + inst * 0.28 : inst;
      lastSpeedT = t;
    }

    g.done += dlW(delta);
    // 文件名标签：三路并发时字节事件交错到达，按 400 ms 节流择一显示，
    // 否则标签会每秒跳变十几次（用户反馈过的抖动）
    if (delta > 0 && (!curFile || curFile.idx !== i) &&
        (!curFile || curAction !== 'dl' || t - curFile.t > 400)) {
      curFile = { group: f[1], idx: i, name: shortName(f[0]), bytes: f[2], t: t };
      curAction = 'dl';
    }
    show(f[1], groupFill(g), 220);
    markGroupDone(f[1]);
    refreshText();
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
  }

  function markGroupDone(k) {
    var g = GROUPS[k];
    if (g.complete || k === 'scene') return;
    if (g.loaded >= g.bytes && g.evaled >= g.files.length) {
      g.complete = true;
      show(k, 1, 300, 'cubic-bezier(.3,.7,.4,1)');   // 整组完成：收到满格
      refreshText();
      check();
    }
  }

  function execCode(code) { (0, eval)(code); }

  /* 进入 scene.init 前的灰段预排（收尾段建模部分占 W_TAIL 的比例）。
   * 用线性、时长取整段的量级：目标是「让条在整个阻塞期一直在动」，而不是
   * 尽快到位——缓出曲线会提前落点，后面反而冻住。真跑得快就由事件跳上去。 */
  function scenePreCrawl() {
    show('scene', 0.5, W_TAIL, 'linear');
  }

  /* 让出两帧：预排的 transition 要真正「跑起来」，需要①样式变更被提交
   * ②下一帧才拿到起始时间。实测只让一帧时，紧接的长任务把这两件事一起
   * 吞掉——整个阻塞期 transform 一动不动（892 ms 内采样恒为 0），
   * 两帧之后动画才会交给合成器自己走。代价 ~2 帧 / 大文件。 */
  var YIELDED = [], yielding = false;
  function yieldFrame(i, next) {
    YIELDED[i] = 1;
    yielding = true;
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        setTimeout(function () { yielding = false; next(); }, 0);
      });
    });
  }

  /* 单个文件 eval 前的预排：按预测走一半份额（缓出），阻塞期间条子自己往前爬 */
  function execPreCrawl(f) {
    var g = GROUPS[f[1]];
    var pre = Math.min(CEIL, (g.done + 0.5 * evW(f[2])) / g.prior);
    show(f[1], pre, Math.min(3200, Math.max(320, 1.5 * evW(f[2]))), 'cubic-bezier(.15,.6,.35,1)');
  }

  function tryExec() {
    if (yielding) return;
    while (nextExec < MANIFEST.length && results[nextExec] != null) {
      var i = nextExec;
      var f = MANIFEST[i];
      // 大文件（eval 会长时间占住主线程）与最后一个文件（跑完立刻 scene.init，
      // 同样是一次长阻塞）之前：先写好预排，再让两帧给它提交
      if (!YIELDED[i] && (f[2] > 1500000 || i === MANIFEST.length - 1)) {
<<<<<<< HEAD
        evActive = { group: f[1], name: shortName(f[0]), bytes: f[2] };
=======
        curFile = { group: f[1], idx: i, name: shortName(f[0]), bytes: f[2], t: now() };
        curAction = 'ev';
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
        if (i === MANIFEST.length - 1) scenePreCrawl();
        execPreCrawl(f);
        refreshText();
        yieldFrame(i, tryExec);
        return;
      }
      var code = results[i];
      results[i] = null;
      var g = GROUPS[f[1]];
      var t0 = now();
      if (code) {
<<<<<<< HEAD
        evActive = { group: f[1], name: shortName(f[0]), bytes: f[2] };
=======
        curFile = { group: f[1], idx: i, name: shortName(f[0]), bytes: f[2], t: t0 };
        curAction = 'ev';
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
        // 预排：这段 eval 会阻塞主线程（实测大文件 0.5~2 s），先让条按预测
        // 走一半份额，缓出曲线 → 阻塞期间条仍在动，返回时再按实测校正
        execPreCrawl(f);
        refreshText();
        execCode(code);
        // 实测耗时计入 done：条子计量的是真实工作时间，不是估计
        g.done += Math.max(1, now() - t0);
<<<<<<< HEAD
        evActive = null;
=======
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
      }
      g.evaled++;
      show(f[1], groupFill(g), 200);
      markGroupDone(f[1]);
      nextExec++;
      if (i === MANIFEST.length - 1) {
        dlDone = true;
        window.__DP = undefined;          // 释放分片缓冲
        tailMark = now();
<<<<<<< HEAD
        evActive = null;
=======
        curFile = null;
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
        setStage('构建场景');
        setDetail('天体几何 · 材质 · 轨道线');
        // 即将进入 scene.init 的长任务：灰段先按预测爬到「建模占收尾段的比例」，
        // 否则主条会在 64% 附近整段冻住（实测 0.7~1.5 s）
        scenePreCrawl();
        check();
      }
    }
  }

  function xhrGet(url, onProgress) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.onprogress = function (e) { onProgress(e.loaded); };
      xhr.onload = function () {
        if (xhr.status === 200 || xhr.status === 0) resolve(xhr.responseText);
        else reject(new Error('HTTP ' + xhr.status + ' ' + url));
      };
      xhr.onerror = function () { reject(new Error('网络错误 ' + url)); };
      xhr.send();
    });
  }

  function pump() {
    while (inflight < CONC && nextDl < MANIFEST.length) {
      (function (i) {
        inflight++;
        var f = MANIFEST[i];
        dlBegin(i);                                  // 多行列出一项「在传」
        refreshText();
        xhrGet(f[0], function (loaded) { if (!failed) addBytes(i, loaded); })
          .then(function (text) {
            inflight--;
            results[i] = text;
            addBytes(i, f[2]);
            dlEnd(i);
            pump();
            tryExec();
            refreshText();
          })
          .catch(function (err) {
            inflight--;
            dlEnd(i);
            // 已执行的脚本无法安全重复执行：只在尚未执行任何脚本时允许整体回退
            if (!failed && nextExec === 0) {
              failed = true;
              fallbackToScriptTags(err);
            } else if (!failed) {
              fail(String(err && err.message || err));
            }
          });
      })(nextDl++);
    }
  }

  /* file:// 回退：XHR/Fetch 被禁，退回 <script src> 串行注入（onload 里程碑） */
  function fallbackToScriptTags(err) {
    if (location.protocol !== 'file:') console.warn('loader: 转回脚本注入模式', err);
    failed = false;
    byteProgress = false;
    nextDl = MANIFEST.length;                        // 停掉 XHR 泵的新任务
    results = new Array(MANIFEST.length);
    bytesSeen = MANIFEST.map(function () { return 0; });
    nextExec = 0;
    dlActive = {}; dlCount = 0; evActive = null;     // 清掉泵已登记的「在传」行
    speedEMA = 0; dlHist.length = 1; dlHist[0] = { t: 0, b: 0 };
    ORDER.forEach(function (k) {
      var g = GROUPS[k];
      g.loaded = 0; g.done = 0; g.disp = 0; g.evaled = 0; g.complete = false;
      show(k, 0, 0);
    });

    var i = 0;
    function step() {
      if (failed) return;
      if (i >= MANIFEST.length) {
        dlDone = true;
        tailMark = now();
        setStage('构建场景');
        setDetail('天体几何 · 材质 · 轨道线');
        scenePreCrawl();
        check();
        return;
      }
      var f = MANIFEST[i];
      var g = GROUPS[f[1]];
<<<<<<< HEAD
      dlBegin(i);                      // 串行注入：列表里始终只有当前这一项
=======
      curFile = { group: f[1], idx: i, name: shortName(f[0]), bytes: f[2], t: now() };
      curAction = 'dl';
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
      // 注入 + 执行在同一个长任务里完成：按「下载 + 解析」整份预测预排
      var pre = Math.min(CEIL, (g.done + dlW(f[2]) + evW(f[2])) / g.prior);
      show(f[1], pre, Math.min(3000, Math.max(300, dlW(f[2]) + 1.5 * evW(f[2]))), 'cubic-bezier(.15,.6,.35,1)');
      refreshText();
      var t0 = now();
      var s = document.createElement('script');
      s.src = f[0];
      s.onload = function () {
        g.loaded += f[2];
        g.done += dlW(f[2]) + Math.max(1, now() - t0);
        g.evaled++;
<<<<<<< HEAD
        dlEnd(i);
=======
>>>>>>> 124913c4c06664551bc7887f49da8a65001f6f29
        show(f[1], groupFill(g), 200);
        markGroupDone(f[1]);
        refreshText();
        i++;
        step();
      };
      s.onerror = function () { fail('脚本加载失败 ' + f[0]); };
      document.head.appendChild(s);
    }
    step();
  }

  /* ---------- 收尾阶段计时 ----------
   * 收尾（scene.init + 贴图解码 + GLB + 首帧）没有字节可数，用「相邻事件之间的
   * 真实墙钟时间」累加：21 张贴图 + 3 个 GLB 里程碑 + 首帧 ≈ 25 次刻度，
   * 每个刻度都推进一次条子——这就是旧版「100% 之后还有 5 秒」的修复。
   */
  var txDoneMarks = 0;
  function tailTick() {
    var t = now();
    if (tailMark) GROUPS.scene.done += Math.max(0, t - tailMark);
    tailMark = t;
    return t;
  }
  /* 收尾段没有可数进度，需预排：按「平均刻度间隔」往前爬一小步 */
  function tailCrawl() {
    var g = GROUPS.scene;
    var marks = txDoneMarks + (modelFrac > 0 ? 1 : 0) + (sceneDone ? 1 : 0);
    var avg = marks >= 3 ? g.done / marks : W_TAIL / ETAIL_MARKS;
    var pre = Math.min(CEIL, (g.done + avg * 0.9) / g.prior);
    show('scene', pre, Math.min(2400, Math.max(260, avg * 1.6)), 'cubic-bezier(.15,.6,.35,1)');
  }

  /* ---------- 对外接口（scene.js / cassini_model.js / main.js 使用） ---------- */
  var api = {};
  window.CassiniLoader = api;
  api.texStart = function (name) { if (!(name in texInitiated)) texInitiated[name] = 1; };
  api.texDone = function (name) {
    if (name in texDone) return;
    texDone[name] = 1;
    texDoneCount++;
    txDoneMarks++;
    if (!texTotal) { for (var k in texInitiated) texTotal++; }   // 防御：sceneBuilt 未到也能计程
    if (sceneDone) { tailTick(); tailCrawl(); }
    refreshTex(520);
    refreshText();
    check();
  };
  /* 贴图加载失败（404/超时）：不阻塞收尾，条子照常走完并显示降级 */
  api.texFail = function (name) {
    if (name in texDone) return;
    console.warn('[loader] 贴图加载失败，按完成计:', name);
    texDone[name] = 1;
    texDoneCount++;
    txDoneMarks++;
    if (!texTotal) { for (var k in texInitiated) texTotal++; }
    if (sceneDone) { tailTick(); tailCrawl(); }
    refreshTex(520);
    refreshText();
    check();
  };
  /* 场景构建完成：锁定纹理总数，正式开始并行细条计程 */
  api.sceneBuilt = function () {
    if (sceneDone) return;
    sceneDone = true;
    tailTick();
    texTotal = 0;
    for (var k in texInitiated) texTotal++;
    refreshTex(500);
    show('scene', groupFill(GROUPS.scene), 300);
    setStage('解析资源');
    refreshText();
    check();
    // 兜底：贴图既没 onload 也没 onerror（连接挂死）时，25 s 后放行，
    // 否则加载页会永久停在 99%（旧版真实存在的死锁）
    setTimeout(function () {
      if (!finished && texTotal && texDoneCount < texTotal) {
        texTimeout = true;
        console.warn('[loader] 纹理解码超时，按完成放行');
        refreshTex(300);
        show('scene', groupFill(GROUPS.scene), 300);
        check();
      }
    }, 25000);
  };
  api.modelStep = function (frac) {
    if (frac > modelFrac) {
      modelFrac = frac;
      if (sceneDone) { tailTick(); tailCrawl(); }
      refreshModel(700);
      refreshText();
      check();
    }
  };
  /* 首帧已渲染（main.js 在第一个 rAF 里调用）：这才是「可以开始看了」的判据 */
  api.firstFrame = function () {
    if (firstFrameSeen) return;
    firstFrameSeen = true;
    tailTick();
    GROUPS.scene.done = Math.max(GROUPS.scene.done, GROUPS.scene.prior * 0.9);
    refreshText();
    check();
  };
  /* main.js 走到主循环末尾的收尾信号；给个安全阀，主循环没起来也不至于卡住 */
  api.finish = function () {
    api.sceneBuilt();
    setTimeout(function () {
      if (!finished && !firstFrameSeen) { console.warn('[loader] 首帧超时，放行'); api.firstFrame(); }
    }, 8000);
    check();
  };
  /* 调试：控制台 CassiniLoader._dbg() 查看各组真实/显示进度与加载模式 */
  api._dbg = function () {
    return ORDER.map(function (k) {
      var g = GROUPS[k];
      return {
        group: k, bytes: g.bytes, loaded: g.loaded,
        real: +groupFill(g).toFixed(4), disp: +g.disp.toFixed(4), slot: +g.slot.toFixed(4),
        doneW: Math.round(g.done), priorW: Math.round(g.prior), complete: g.complete,
      };
    }).concat([{
      nextExec: nextExec, nextDl: nextDl, inflight: inflight,
      dlDone: dlDone, sceneDone: sceneDone, firstFrame: firstFrameSeen,
      failed: failed, pct: shownPct, etaMs: Math.round(etaMs), speed: Math.round(speedEMA),
    }]);
  };

  refreshTex(0);
  refreshModel(0);
  paint();

  /* ---------- 启动 ---------- */
  if (location.protocol === 'file:') {
    fallbackToScriptTags(null);
  } else {
    pump();
  }
})();
