/* scene.js — Solar system scene (true scale + floating origin + real ephemeris)
 * Data frame: ecliptic J2000 heliocentric, km (moons: parent-centered).
 * three.js mapping: three.x = x, three.y = z, three.z = -y (right-handed, +Y = ecliptic north).
 * Precision: double on CPU, meshes positioned relative to camera (floating origin);
 * trail vertices re-based every frame; inside a planet's sphere of influence
 * (Venus/Earth/Jupiter/Saturn) an additional planet-relative trail is shown
 * (NASA Eyes behavior) — the intersection of the two trails IS Cassini's actual
 * rendered position (SOI arcs are baked against the runtime-interpolated planet
 * track, so anchor + relative point reproduces the heliocentric trail exactly).
 */
(function () {
  'use strict';

  /* item 1（真实光照后处理链）前置补丁：本版 three 渲染到 RT 时输出编码强制
   * 线性（outputEncoding 只对画布生效），太阳 bloom 的 rtSun 便拿不到与画布
   * 一致的显示空间值。把编码 chunk 换成硬编码 LinearTosRGB——画布路径（
   * outputEncoding=sRGB）逐位不变，RT 路径从恒等变为与画布相同的编码。
   * 深度/阴影材质（depth/distance RGBA）不以该 chunk 收尾，不受影响；
   * 自定义 ShaderMaterial 不含该 chunk，同样不受影响。须在首个材质程序
   * 编译前执行（模块加载即生效）。 */
  THREE.ShaderChunk.encodings_fragment = 'gl_FragColor = LinearTosRGB( gl_FragColor );';

  /* 真 HDR 管线的 WebKit 禁用（2026-10-07 探针裁决）：
   * 连续帧循环下 WebKit 渲入 16F RT 的银河带/星点内容比单帧隔离渲染亮 3-4 倍
   * （隔离渲染+采样+读回逐位正确；同页循环内 readback 证实偏亮；Chrome/真实 GPU
   * 逐位一致且盘面跨引擎相同）——WebKit 引擎级缺陷，非本管线可修。旧材质注入
   * 路径（uHdrOn 分支）在 WebKit 已验证可用，故 UA 探测到 WebKit 时整条 RT
   * 管线关闭，走回退（rtSun 16F 不受影响，沿用作 bloom 掩膜）。 */
  const IS_WEBKIT_UA = /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent);
  const DATA = window.CASSINI_DATA;
  // 卫星细网格（data/moons_data.js，运行时 Catmull-Rom 插值）并入天体表
  if (window.MOONS_DATA) {
    for (const k in window.MOONS_DATA.bodies) DATA.bodies[k] = window.MOONS_DATA.bodies[k];
  }
  const TEXDATA = window.TEXTURE_DATA || {};
  const J2000Ms = DATA.meta.j2000Ms;
  const OBL_E = 23.4392911 * Math.PI / 180;
  const D2R = Math.PI / 180;
  const TAU = Math.PI * 2;

  // ---------- utils ----------
  function b64ToFloat32(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  }
  function b64ToFloat64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float64Array(bytes.buffer);
  }
  function eclToThree(v) { return [v[0], v[2], -v[1]]; }
  function texLoader() {
    const l = new THREE.TextureLoader();
    l.setCrossOrigin('anonymous');
    return l;
  }
  function lowerBound(arr, t) {
    let lo = 0, hi = arr.length - 1;
    if (t <= arr[0]) return 0;
    if (t > arr[hi]) return hi;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (arr[mid] <= t) lo = mid; else hi = mid; }
    return lo;
  }
  /* 首个 arr[i] >= t 的下标（bisect_left） */
  function idxGte(arr, t) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < t) lo = mid + 1; else hi = mid; }
    return lo;
  }

  // ---------- motion tracks ----------
  // interp='cr'：Catmull-Rom 三次插值（卫星细网格）。与烘焙端 moon_cr 复刻
  // 逐位一致（f32 顶点 + f64 算术、相同公式与边界钳制），是卫星 SOI 相对
  // 轨迹 "anchor + rel ≡ 日心轨迹顶点" 零偏差的前提。
  function makeTrack(segsRaw, interp) {
    if (!segsRaw || !segsRaw.length) {
      return { segs: [], min: -Infinity, max: Infinity, at(t, out) { out[0] = 0; out[1] = 0; out[2] = 0; return out; } };
    }
    const useCR = interp === 'cr';
    const useCRP = interp === 'crp';
    const segs = segsRaw.map(s => ({
      t0: s.t0, dt: s.dt, n: s.n, xyz: b64ToFloat32(s.d), cr: useCR, crp: useCRP,
    })).sort((a, b) => b.dt - a.dt);
    const last = segs[segs.length - 1];
    return {
      segs,
      min: last.t0,
      max: last.t0 + last.dt * (last.n - 1),
      at(t, out) {
        let seg = null;
        for (const s of segs) {
          const end = s.t0 + s.dt * (s.n - 1);
          if (t >= s.t0 && t <= end) { seg = s; break; }
        }
        if (!seg) {
          let best = segs[segs.length - 1], bd = Infinity;
          for (const s of segs) {
            const end = s.t0 + s.dt * (s.n - 1);
            const d = t < s.t0 ? s.t0 - t : (t > end ? t - end : 0);
            if (d < bd) { bd = d; best = s; }
          }
          seg = best;
        }
        let f = (t - seg.t0) / seg.dt;
        if (f < 0) f = 0; if (f > seg.n - 1) f = seg.n - 1;
        const i = Math.min(seg.n - 2, Math.floor(f));
        if (seg.cr || seg.crp) {
          const s = f - i;
          const i0 = i > 0 ? i - 1 : 0;
          const i3 = i + 2 <= seg.n - 1 ? i + 2 : seg.n - 1;
          const o0 = i0 * 3, o1 = i * 3, o2 = (i + 1) * 3, o3 = i3 * 3;
          for (let k = 0; k < 3; k++) {
            let a0 = seg.xyz[o0 + k], a1 = seg.xyz[o1 + k], a2 = seg.xyz[o2 + k], a3 = seg.xyz[o3 + k];
            if (seg.crp) {
              // 行星变体：端点区间用镜像外推切线（a0=2a1−a2 / a3=2a2−a1）。标准钳制
              // （a0=a1 / a3=a2）使端点切线只有半弦速——地球段首区间恰好覆盖发射
              // 逃逸段，t=起+67s 处即产生 5,294 km 的欠速偏差。卫星不得改用：烘焙端
              // moon_cr 与本函数钳制版逐位一致（卫星 SOI 零偏差前提）。
              if (i === 0) a0 = 2 * a1 - a2;
              if (i === seg.n - 2) a3 = 2 * a2 - a1;
            }
            out[k] = 0.5 * ((2.0 * a1) + (a2 - a0) * s
              + (2.0 * a0 - 5.0 * a1 + 4.0 * a2 - a3) * s * s
              + (3.0 * a1 - a0 - 3.0 * a2 + a3) * s * s * s);
          }
          return out;
        }
        const a = f - i;
        const o = i * 3, o2 = (i + 1) * 3;
        out[0] = seg.xyz[o] + (seg.xyz[o2] - seg.xyz[o]) * a;
        out[1] = seg.xyz[o + 1] + (seg.xyz[o2 + 1] - seg.xyz[o + 1]) * a;
        out[2] = seg.xyz[o + 2] + (seg.xyz[o2 + 2] - seg.xyz[o + 2]) * a;
        return out;
      },
    };
  }

  // ---------- Cassini trail data ----------
  const sc = DATA.spacecraft.cassini;
  const trailT = b64ToFloat64(sc.trailT);
  const trailN = sc.trailN;
  const trailThree = (function () {
    const xyz = b64ToFloat32(sc.trail);
    const a = new Float64Array(trailN * 3);
    for (let i = 0; i < trailN; i++) {
      const w = eclToThree([xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2]]);
      a[i * 3] = w[0]; a[i * 3 + 1] = w[1]; a[i * 3 + 2] = w[2];
    }
    return a;
  })();

  /* —— f32 量化噪声平滑（LOESS 式局部加权回归，装载期一次）——
   * 主轨迹顶点为 f32 日心 km：土星距离（~1.4e9 km）处 float32 ULP≈128 km，
   * 顶点携带 σ≈30 km 的白噪声——60 s 节拍段二阶差分中位 64 km（真实曲率
   * 信号 <1 km），近掠段弦长仅数百 km 时锯齿角可达 20°+。放大播放时新顶点
   * 持续进入绘制区间，轨迹末端随之抖动（即"放大运行时轨迹抖动"）。
   * 窗口 = ±M 顶点（首末边界收缩），权重 = 时间三角核 (1−τ²)²：对节拍突变
   * 与自适应疏密稳健（均匀网格 SG 权重跨节拍窗口会产生 Runge 振荡，实测
   * 单点位移可达数十万 km）。基 [1,τ,τ²,τ³]，法方程对称正定 → Cholesky
   * 免主元；退化窗口（对角 ≤1e-11）按嵌套模型降阶 3→2→1，仍退化保持原值。
   * 实测（tools/prototype_smooth.py，v1 数据）：60 s 段二阶差分 64 → 1.5 km
   * 中位，3600 s 段真实曲率（二阶差分 ~130 km）保留，位移中位 ~28 km、
   * p99 ~90 km。trailT 不动，绘制区间 / SOI 窗口 rel / huygens relCass 耦合
   * 等全部下游推导自动一致（同源平滑顶点）。 */
  function smoothTrailNoise() {
    const M = 10;
    const src = trailThree.slice();
    const p = new Float64Array(7);            // p[k] = Σ w·τ^k, k=0..6
    const q = new Float64Array(16);           // q[k*4+c] = Σ w·τ^k·coord_c, k=0..3（嵌套降阶共用）
    const L = new Float64Array(16);           // Cholesky 下三角（≤4×4）
    const y = new Float64Array(12);           // 前代/回代解（3 右端）
    for (let i = 0; i < trailN; i++) {
      const m = Math.min(M, i, trailN - 1 - i);
      if (m < 2) continue;
      const o = i * 3, ti = trailT[i];
      const H = Math.max(ti - trailT[i - m], trailT[i + m] - ti);
      if (!(H > 0)) continue;
      p.fill(0); q.fill(0);
      for (let j = i - m; j <= i + m; j++) {
        const tau = (trailT[j] - ti) / H;
        const u = 1 - tau * tau;
        if (u <= 0) continue;
        const w = u * u;
        const t2 = tau * tau, t3 = t2 * tau;
        const w0 = w, w1 = w * tau, w2 = w * t2, w3 = w * t3;
        p[0] += w0; p[1] += w1; p[2] += w2; p[3] += w3;
        p[4] += w * t2 * t2; p[5] += w * t3 * t2; p[6] += w * t3 * t3;
        const g = j * 3;
        q[0] += w0 * src[g];     q[1] += w0 * src[g + 1]; q[2] += w0 * src[g + 2];
        q[4] += w1 * src[g];     q[5] += w1 * src[g + 1]; q[6] += w1 * src[g + 2];
        q[8] += w2 * src[g];     q[9] += w2 * src[g + 1]; q[10] += w2 * src[g + 2];
        q[12] += w3 * src[g];    q[13] += w3 * src[g + 1]; q[14] += w3 * src[g + 2];
      }
      // 基 [1,τ,τ²,τ³]：阶 D 的法方程 = (D+1)² SPD Gram，Cholesky 逐阶尝试
      let done = false;
      for (let D = 4; D >= 1 && !done; D--) {
        // L = cholesky(S)，S[r][c] = p[r+c]
        let ok = true;
        for (let r = 0; r < D && ok; r++) {
          for (let c = 0; c <= r; c++) {
            let s = p[r + c];
            for (let k = 0; k < c; k++) s -= L[r * 4 + k] * L[c * 4 + k];
            if (r === c) {
              if (s <= 1e-11) { ok = false; break; }
              L[r * 4 + c] = Math.sqrt(s);
            } else {
              L[r * 4 + c] = s / L[c * 4 + c];
            }
          }
        }
        if (!ok) continue;
        // 前代 L·y = rhs，回代 Lᵀ·c = y；c[0] = 常数额 = 平滑位置
        for (let c = 0; c < 3; c++) {
          for (let r = 0; r < D; r++) {
            let s = q[r * 4 + c];
            for (let k = 0; k < r; k++) s -= L[r * 4 + k] * y[k * 3 + c];
            y[r * 3 + c] = s / L[r * 4 + r];
          }
          for (let r = D - 1; r >= 0; r--) {
            let s = y[r * 3 + c];
            for (let k = r + 1; k < D; k++) s -= L[k * 4 + r] * y[k * 3 + c];
            y[r * 3 + c] = s / L[r * 4 + r];
          }
        }
        trailThree[o] = y[0];
        trailThree[o + 1] = y[1];
        trailThree[o + 2] = y[2];
        done = true;
      }
    }
  }
  smoothTrailNoise();

  /* —— 微步顶点塌缩（装载期一次，索引保持）——
   * 烘焙端把多套细网格（SOI 60/600 s、近拱 240 s、Huygens 60 s）、粗网格
   * （3600 s）与迭代细分中点 union 后，会出现「与相邻顶点时间几乎重合
   * （Δt 0.002–5 s）但空间上偏离邻段数 km~134 km」的顶点（实测 3603 处）。
   * 这类顶点连线后形成一段近零长度、近零时间的横移短线，光栅化后就是肉眼
   * 可见的「折线 / 台阶」——即用户反馈的发射段与土星段肘形缺口
   * （如 i=433：Δt=0.21 s、侧偏 1.17 km → 16.5° 折角；经 smoothTrailNoise
   * 的局部三次拟合还会放大到 92.7°）。
   *
   * 塌缩几何（不改 trailT / trailN，下游 idxNow / rel / huygens 索引全不变）：
   * 对每个微步顶点 i，取其前后第一个「时间分离 ≥ MIN_DT」的锚顶点 L、R，把 i
   * 按时间线性插值投到 L→R 弦上 → 短线退化为共线。
   *
   * 安全性论证（为何搬动不引入可见误差）：
   *   搬移量上限判据 = max(1·ULP(world), TRAIL_TOL)，其中 ULP = |world|·2⁻²⁴·2
   *   为 f32 顶点的量化步长、TRAIL_TOL = 30 km 为烘焙端弦差容限。
   *   - 近场（|world| < 1.26e8 km → ULP < 30 km）：判据 = 30 km = 轨迹自身
   *     保真预算，搬动后误差不超过邻弦既有误差，必然不可见（发射段实测搬移
   *     中位 3.1 km / 最大 8.3 km）。
   *   - 远场（土星段 |world| ≈ 1.5e9 km → ULP ≈ 358 km）：判据 = ULP，即误差
   *     < f32 表示精度——无论如何都不可表示、屏上不可见。
   *   实测：3603 处全部满足（最大搬移 133.9 km，位于土星段，< 该处 ULP）；
   *   发射段折角 16.5°/17.0° → 4.2°；全局 p99 20.9° → 14.3°；真实物理
   *   特征（如 i≈48856 的 103.3° 深空转向）完全保留。 */
  (function collapseMicroSteps() {
    const MIN_DT = 5.0;         // 判定微步的时间阈值（s）
    const TRAIL_TOL = 30.0;     // km，与烘焙端一致
    const ULP_F = Math.pow(2, -23) * 2;   // f32 相对量化步长（ULP/|x|）
    // 预计算每个顶点的前后锚（时间间隔 ≥ MIN_DT 的邻居）
    const prevAnchor = new Int32Array(trailN);
    const nextAnchor = new Int32Array(trailN);
    {
      let last = 0;
      for (let i = 0; i < trailN; i++) {
        if (i > 0 && trailT[i] - trailT[i - 1] >= MIN_DT) last = i - 1;
        prevAnchor[i] = last;
      }
      last = trailN - 1;
      for (let i = trailN - 1; i >= 0; i--) {
        if (i < trailN - 1 && trailT[i + 1] - trailT[i] >= MIN_DT) last = i + 1;
        nextAnchor[i] = last;
      }
    }
    let nFix = 0, maxMove = 0;
    for (let i = 1; i < trailN - 1; i++) {
      const dPrev = trailT[i] - trailT[i - 1];
      const dNext = trailT[i + 1] - trailT[i];
      if (dPrev >= MIN_DT && dNext >= MIN_DT) continue;   // 两侧都分离 → 正常顶点
      const L = prevAnchor[i], R = nextAnchor[i];
      if (L >= i || R <= i || R <= L) continue;
      const span = trailT[R] - trailT[L];
      if (!(span > 0)) continue;
      const a = (trailT[i] - trailT[L]) / span;
      const lo = L * 3, hi = R * 3, o = i * 3;
      const nx = trailThree[lo] + (trailThree[hi] - trailThree[lo]) * a;
      const ny = trailThree[lo + 1] + (trailThree[hi + 1] - trailThree[lo + 1]) * a;
      const nz = trailThree[lo + 2] + (trailThree[hi + 2] - trailThree[lo + 2]) * a;
      const dx = trailThree[o] - nx, dy = trailThree[o + 1] - ny, dz = trailThree[o + 2] - nz;
      const mv = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (mv <= 1e-4) continue;                            // 已在弦上，无需搬动
      const rad = Math.sqrt(trailThree[o] * trailThree[o]
        + trailThree[o + 1] * trailThree[o + 1]
        + trailThree[o + 2] * trailThree[o + 2]);
      const lim = Math.max(rad * ULP_F, TRAIL_TOL);
      if (mv <= lim) {
        trailThree[o] = nx; trailThree[o + 1] = ny; trailThree[o + 2] = nz;
        nFix++; if (mv > maxMove) maxMove = mv;
      }
    }
    if (nFix) console.info(`[trail] collapseMicroSteps: 塌缩 ${nFix} 顶点（最大搬移 ${maxMove.toFixed(2)} km）`);
  })();

  // ---------- 锚定轨道（schema v2 tracks/anchors：模型定位 ≤1 km） ----------
  // track = {t f64[n窗], w f64[n窗], c f64[n窗×3×(deg+1)], deg, anchor}；
  // 每窗口 [t_i, t_i+w_i] 位置 = 切比雪夫（相对锚定体，黄道 km），窗口互不重叠。
  // anchors = [[a, b, key], ...]：t∈[a,b] 时模型定位走锚定轨道（与天体历表同
  // 内核派生、f64 全程求值），窗口外回退主轨迹插值（线渲染精度）。
  const anchorWins = (sc.anchors || [])
    .map((w) => ({ a: w[0], b: w[1], key: w[2] }))
    .sort((p, q) => p.a - q.a);
  const anchorTracks = new Map();
  for (const tkKey of Object.keys(sc.tracks || {})) {
    const tk = sc.tracks[tkKey];
    anchorTracks.set(tkKey, {
      t: b64ToFloat64(tk.t), w: b64ToFloat64(tk.w), c: b64ToFloat64(tk.c),
      n: tk.n, deg: tk.deg, anchor: tk.anchor,
    });
  }
  const _anchRel = [0, 0, 0];
  const _anchBody = [0, 0, 0];
  const _anchParent = [0, 0, 0];   // frameAnchorAt 父体专用暂存——不可复用 _anchBody：
                                   // 调用方（writeTailLine/cassiniPosAt）常以 _anchBody
                                   // 作 out 传入，若父体也写入 _anchBody 会先覆盖掉
                                   // entry.track 的结果再自加 → 卫星锚返回 2×父体，
                                   // 卫星相对尾迹整体错位（Ta 接缝 14,960 km 的根因）

  function anchorEvalAt(tk, t, out) {
    // Clénshaw 递推（与烘焙端 np.chebval 同约定）；窗口二分（时间有序不重叠）
    const ts = tk.t, ws = tk.w, c = tk.c, d = tk.deg;
    let lo = 0, hi = tk.n - 1;
    if (t <= ts[0]) { lo = 0; }
    else if (t >= ts[tk.n - 1]) { lo = tk.n - 1; }
    else {
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ts[mid] <= t) lo = mid; else hi = mid; }
    }
    let x = 2 * (t - ts[lo]) / ws[lo] - 1;
    if (x < -1) x = -1; else if (x > 1) x = 1;
    const base = lo * 3 * (d + 1), twoX = 2 * x;
    for (let k = 0; k < 3; k++) {
      const o = base + k * (d + 1);
      let b1 = 0, b2 = 0;
      for (let j = d; j >= 1; j--) {
        const b0 = c[o + j] + twoX * b1 - b2;
        b2 = b1; b1 = b0;
      }
      out[k] = c[o] + x * b1 - b2;
    }
    return out;
  }

  /* 锚定体（含父体链）在时刻 t 的黄道位置（km）——相对轨迹帧变换用。
   * 必须逐点按采样时刻求值，不能复用 registry 的当前帧 world。 */
  function frameAnchorAt(entry, t, out) {
    entry.track.at(t, out);
    if (entry.parent) {
      const p = registry.get(entry.parent);
      if (p && p.track) {
        p.track.at(t, _anchParent);
        out[0] += _anchParent[0]; out[1] += _anchParent[1]; out[2] += _anchParent[2];
      }
    }
    return out;
  }

  /* 主轨迹折线插值（与渲染顶点同一 f64 来源，逐位一致） */
  function mainTrailAt(t, out) {
    let lo = 0, hi = trailN - 1;
    if (t <= trailT[0]) { lo = 0; hi = 1; }
    else if (t >= trailT[trailN - 1]) { lo = trailN - 2; hi = trailN - 1; }
    else {
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (trailT[mid] <= t) lo = mid; else hi = mid; }
    }
    const a = (t - trailT[lo]) / (trailT[hi] - trailT[lo] || 1);
    const o = lo * 3, o2 = hi * 3;
    out[0] = trailThree[o] + (trailThree[o2] - trailThree[o]) * a;
    out[1] = trailThree[o + 1] + (trailThree[o2 + 1] - trailThree[o + 1]) * a;
    out[2] = trailThree[o + 2] + (trailThree[o2 + 2] - trailThree[o + 2]) * a;
    return out;
  }

  /* 锚定轨道窗口边缘融合宽度（s）：锚定路径（真历表 + rel cheb）与渲染折线
   * （f32 顶点）存在 ±10~20 km 的量化层差，在窗口进入/离开时刻表现为尾迹
   * 末端 ~30 km 的横向阶跃折角（发射段 t=起+60s 处即用户反馈的残折）。
   * 边缘 BLEND 秒内按 smoothstep 混回主轨迹折线（边缘处逐位贴合），中段
   * 保持锚定轨道的亚顶点平滑。 */
  const ANCHOR_BLEND = 1800.0;
  const _polyP = [0, 0, 0];

  function cassiniPosAt(t, out) {
    // 锚定轨道优先（模型定位精度）；未命中窗口 → 主轨迹线性插值
    for (let i = 0; i < anchorWins.length; i++) {
      const w = anchorWins[i];
      if (t >= w.a && t <= w.b) {
        const tk = anchorTracks.get(w.key);
        const body = tk && registry.get(tk.anchor);
        if (tk && body && body.track) {
          anchorEvalAt(tk, t, _anchRel);
          const v = eclToThree(_anchRel);
          // 锚定体位置按【采样时刻 t】求值（frameAnchorAt），而非 registry 的
          // 当前帧 world：动态尾迹以 t 之前的时刻重采样，用当前帧位置会引入
          // body.world(t_now) − body.world(t_i) 的时变平移（发射段地球 960 s
          // 位移约 2.9 万 km），使尾迹相对 flown/full 折出近直角。
          frameAnchorAt(body, t, _anchBody);
          const b = eclToThree(_anchBody);
          out[0] = b[0] + v[0];
          out[1] = b[1] + v[1];
          out[2] = b[2] + v[2];
          const edge = Math.min(t - w.a, w.b - t);
          if (edge < ANCHOR_BLEND) {
            const u = edge / ANCHOR_BLEND;
            const uu = u * u * (3 - 2 * u);
            mainTrailAt(t, _polyP);
            out[0] = _polyP[0] + (out[0] - _polyP[0]) * uu;
            out[1] = _polyP[1] + (out[1] - _polyP[1]) * uu;
            out[2] = _polyP[2] + (out[2] - _polyP[2]) * uu;
          }
          return out;
        }
      }
    }
    return mainTrailAt(t, out);
  }
  function trailIndexAt(t) {
    let lo = 0, hi = trailN - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (trailT[mid] <= t) lo = mid; else hi = mid; }
    return lo;
  }

  // ---------- SOI planet-relative trails (baked, item 3) ----------
  // soi[name] = [win...]；win = {a, b}（时间域端点，烘焙端给出）或旧版
  // {t, d, n} 行数据（兼容：只取其时间端点）。窗口几何 = 主轨迹顶点的子区间
  // [i0, i0+n)：烘焙端保证窗口内 merged 点即相对轨迹（rel = merged − planet32），
  // 直接用世界系 f64 主轨迹顶点渲染可免除旧 f32 相对坐标在土星距离下的
  // ~60 m 量化偏差（放大到最大时相对轨迹与模型脱开的原因），且"相对轨迹 ∩
  // 日心轨迹 = Cassini 实际位置"恒精确成立。
  const soiRaw = sc.soi || {};
  const soiPlanets = new Map();  // name -> { entry, wins: [{a, b, times, i0, n, full, flown, colAttr}] }
  // 真实引力影响球半径 km —— 与烘焙端 SOI_RADII / MOON_SOI / 窗口边界逐值一致：
  // 进入显示 → 相对轨迹淡入；脱离 → 淡出自动隐藏（窗口全程覆盖 k>0 区间）。
  // 卫星为 Laplace SOI：a·(μ_m/μ_sat)^(2/5)，供二级相对轨迹（item 3）。
  const SOI_SHOW = {
    venus: 6.169e5, earth: 9.247e5, jupiter: 4.82e7, saturn: 5.45e7,
    titan: 4.33e4, enceladus: 4.9e2, rhea: 3.68e3, dione: 1.95e3,
    tethys: 1.21e3, iapetus: 2.25e4, mimas: 2.49e2, moon: 6.61e4,
  };

  function soiWindowAt(sp, t) {
    let best = null, bestDt = Infinity;
    for (const w of sp.wins) {
      if (t >= w.a && t <= w.b) {
        const dt = (w.b - w.a) / Math.max(1, w.n - 1);
        if (dt < bestDt) { bestDt = dt; best = w; }
      }
    }
    return best;
  }

  // ---------- bodies ----------
  const BODIES = [
    { name: 'sun', radius: 696000, tex: 'proc:sun', emissive: true, label: 'Sun' },
    { name: 'mercury', radius: 2439.7, tex: 'mercury', label: 'Mercury', flatten: 0.0009 },
    { name: 'venus', radius: 6051.8, tex: 'venus', label: 'Venus', glow: '#e8d8a8',
      // 大气晨昏 wrap（atmoWrap）：亮弧越过晨昏线的余弦宽度，按真实大气
      // 厚度/密度标定——金星 92 atm CO₂ 为太阳系最浓类地大气，前向散射把光
      // 绕过晨昏线 ~20°（真实影像中金星晨昏线几乎无明暗对比）
      // atmoHaze：limb 掠射雾化标定（见 applyAtmoRim 注释）——92 atm 下
      // 过渡带收在最外 ~10% 半径，盘面主体细节保留
      atmoWrap: 0.34, atmoHaze: 1.0,
      atmo: { color: 0xe8d8a0, intensity: 0.55, power: 2.6 } },
    { name: 'earth', radius: 6371, tex: 'earth', label: 'Earth', clouds: true, glow: '#6fa8ff',
      // NASA Eyes AtmosphereComponent 参数：色 (0.841,1.047,1.5) HDR 蓝、日落 (1,.5,0)×1.2；
      // halo = 盘外大气辉光壳；夜面城市灯光 earthNight（NASA Eyes 夜贴图）；海洋镜面见 Phong 材质。
      // power 3.4 让蓝晕铺进盘面内侧 + wash 昼面常数薄雾（整体淡蓝、NASA Eyes
      // 观感）——只靠 rim 会留下饱和深蓝的海洋中部
      // atmoWrap 0.15 = 1 atm 基准（亮弧越晨昏线 ~8.6° 归零）；
      // atmoHaze 0.35 = 1 atm 雾化基准（过渡带集中最外 ~8% 半径）
      atmoWrap: 0.15, atmoHaze: 0.35,
      atmo: { color: [0.841, 1.047, 1.5], intensity: 0.62, power: 3.4, wash: 0.12,
              sunset: { color: [1.0, 0.5, 0.0], intensity: 1.2 },
              // 城市灯光压到真实观感：夜贴图城市核心接近纯白，1.25 会把夜面
              // 照成成片亮斑——从太空看城市只是暗弱的琥珀色光点簇
              night: { tex: 'earthNight', intensity: 0.5 },
              halo: { color: [0.42, 0.66, 1.0], intensity: 0.9 } },
      flatten: 0.0034 },
    { name: 'mars', radius: 3389.5, tex: 'mars', label: 'Mars',
      // 0.006 atm：大气极薄，散射 wrap 几乎没有——真实火星晨昏线锐利；
      // 掠射雾化同样极弱，贴图细节一直保持到贴边
      atmoWrap: 0.05, atmoHaze: 0.1,
      atmo: { color: 0xc08060, intensity: 0.3, power: 3.2 }, flatten: 0.0059 },
    { name: 'jupiter', radius: 69911, tex: 'jupiter', label: 'Jupiter', glow: '#d8c0a0', rings: true,
      // 无固体表面的气态巨行星：大气有效无限厚，wrap 取类地基准之上（~15°）
      atmoWrap: 0.26,
      // 真实扁率：(赤道 71492 − 极 66854) / 71492 ≈ 0.0649——快速自转的
      // 气态巨行星为扁椭球，压极轴、赤道半径不变
      flatten: 0.0649 },
    { name: 'saturn', radius: 58232, tex: 'saturn', label: 'Saturn', rings: true, glow: '#e8d8a8',
      // 大气散射（Grand Finale 坠入段放大到模型大小时可见）：暖金边缘光 + 盘外
      // 辉光壳——卡西尼实拍土星 limb 为奶油金霾，强度/宽度取 Venus 与 Titan 之间
      // atmoWrap 0.26：同为气态巨行星（与木星一致，~15°）；
      // atmoHaze 0.6：云顶之上大气柱厚，limb 带渐融为奶油金霾
      atmoWrap: 0.26, atmoHaze: 0.75, hazeTone: 1.5,
      atmo: { color: 0xd8b878, intensity: 0.5, power: 2.6, wash: 0.04,
              halo: { color: 0xf0e2b6, intensity: 0.7 } },
      // 扁率 0.098 = (60268−54364)/60268——行星之最；环仍在赤道面，不受 Y 压缩影响
      flatten: 0.0980 },
    { name: 'uranus', radius: 25362, tex: 'uranus', label: 'Uranus', rings: true, flatten: 0.0229 },
    { name: 'neptune', radius: 24622, tex: 'neptune', label: 'Neptune', rings: true, flatten: 0.0171 },
    // 卫星扁率 = (a−c)/a，三轴 limb 拟合取 Thomas (2010, Icarus 208)；金星/太阳 f≈0 不设
    { name: 'moon', radius: 1737.4, tex: 'moon', label: 'Moon', flatten: 0.0012 },
    { name: 'titan', radius: 2574.7, tex: 'titan', label: 'Titan',
      // 泰坦 = 太阳系最浓的卫星大气（地表气压 1.45 atm）：盘缘橙金 rim +
      // 盘外辉光壳。真实泰坦 limb 为不透明橙霾、可见厚度数倍于类地行星
      // （Huygens 探空：雾霾层顶 ~500 km ≈ 1.2R）——halo 衰减尺度放慢
      // （spread），光晕更厚更饱和；壳缘窗口仍精确归零无硬边
      // atmoWrap 0.46：浓霾 + 厚大气，亮弧越晨昏线 ~27°（全太阳系最大 wrap）；
      // atmoHaze 1.6：真实泰坦 limb 即不透明橙霾，最外带贴图让位于霾
      atmoWrap: 0.46, atmoHaze: 1.6,
      atmo: { color: 0xd89550, intensity: 0.65, power: 2.4,
              halo: { color: 0xf0a860, intensity: 1.0, spread: 2.2 } },
      flatten: 0.0011 },
    { name: 'enceladus', radius: 252.1, tex: 'enceladus', label: 'Enceladus', flatten: 0.228 },
    // Iapetus：NASA Cassini ISS 真实镶嵌（替换有误的程序化贴图）；texOffset 把暗区
    // （Cassini Regio）质心对齐到轨道前导半球——潮汐锁定下本地 +X（u=0.5）指向
    // Saturn，顺行卫星前导方向 = 本地 +Z = u 0.25；原镶嵌暗区质心 u≈0.2523
    // Iapetus：早期快速自转减速遗留的永久变形，(746−712)/746 ≈ 0.046
    { name: 'iapetus', radius: 734.5, tex: 'iapetus', texOffset: 0.0023, label: 'Iapetus', flatten: 0.046 },
    // 土星内卫星：NASA Eyes color 立方面重投影（tools/build_textures.py 烘焙）
    { name: 'rhea', radius: 763.8, tex: 'rhea', label: 'Rhea', flatten: 0.0013 },
    { name: 'dione', radius: 561.4, tex: 'dione', label: 'Dione', flatten: 0.003 },
    { name: 'tethys', radius: 531.1, tex: 'tethys', label: 'Tethys', flatten: 0.048 },
    { name: 'mimas', radius: 198.2, tex: 'mimas', label: 'Mimas', flatten: 0.083 },
  ];

  // 轴倾角 [tilt°, node°]（tiltGroup 定向，欧拉序 YXZ：先绕 X 倾斜、再绕 Y 转到
  // 节点方向）。取值 = IAU 北极（RA/Dec）转到黄道 J2000 系后的极轴：
  //   tilt = 极轴与黄道北夹角，node = atan2(极轴 three.x, 极轴 three.z)。
  // 此前用默认 XYZ 欧拉序且把倾斜放在 rotation.z 上——绕 Y 的 node 旋转不改变
  // +Y 轴自身、倾倒方向恒为 three +Z（黄经 -90°），土星环面因此与卫星实际
  // 轨道面（IAU 极轴，黄经 79.6°）差约 170° 方位角，视觉上环与卫星轨道
  // 完全不共面。现值使环面与卫星历表轨道面共面（逐星拟合偏差 ≤0.06°）。
  // SPIN：真实自转（IAU）——period 为恒星自转周期（秒，负 = 逆行），
  // w0 = J2000 时刻本初子午线西经（°）。供渲染与"朝向/自转状态"面板。
  const TILT = {
    sun: [7.25, 75.77], mercury: [7.03, 48.26], venus: [1.24, 120.19], earth: [23.44, 0],
    mars: [26.71, 82.91], jupiter: [2.22, -22.18], saturn: [28.05, 169.53],
    uranus: [82.28, -12.35], neptune: [28.49, 48.79], moon: [0, 0],
    titan: [0, 0], enceladus: [0, 0], iapetus: [0, 0], rhea: [0, 0],
    dione: [0, 0], tethys: [0, 0], mimas: [0, 0],
  };
  // 地球云层相对地表的漂移角速度（单位 = 地表自转角速度的倍数）。
  // 正值 = 云层比地表转得快（相对东漂）；负值 = 相对西漂。
  // 当前 -0.25：差速量级与之前相同（每恒星日相对地表 90°），方向已反转为向西；
  // 云层绝对角速度仍与地表同向，为地表的 0.75 倍。想调快慢/方向改这一个数即可。
  const EARTH_CLOUD_DRIFT = -0.25;
  const SPIN = {
    sun: { period: 2192832, w0: 84.176, tilt: 7.25, retro: false, note: '差旋 25.4 日（赤道）' },
    mercury: { period: 5067031, w0: 329.75, tilt: 0.03, retro: false },
    venus: { period: -20997360, w0: 160.2, tilt: 177.36, retro: true },
    earth: { period: 86164.1, w0: 190.147, tilt: 23.44, retro: false },
    mars: { period: 88642.66, w0: 176.63, tilt: 25.19, retro: false },
    jupiter: { period: 35730, w0: 284.95, tilt: 3.13, retro: false },
    saturn: { period: 38052, w0: 38.9, tilt: 26.73, retro: false, note: 'System III' },
    // IAU 极轴即右手极（W 随时间增加），period 取正；"逆行"仅为显示标注
    // （自转轴倾过 90° 的经典说法）
    uranus: { period: 62063, w0: 203.81, tilt: 97.77, retro: true, note: 'IAU 右手极' },
    neptune: { period: 57996, w0: 253.18, tilt: 28.32, retro: false },
    moon: { period: 2360591.5, w0: 38.32, tilt: 6.68, retro: false, lock: 'earth' },
    titan: { period: 1377648, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    enceladus: { period: 118386, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    iapetus: { period: 6853498, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    rhea: { period: 390373, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    dione: { period: 236470, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    tethys: { period: 163105, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
    mimas: { period: 81425, w0: 0, tilt: 0, retro: false, lock: 'saturn' },
  };

  const registry = new Map();

  let renderer, scene, camera, labelsEl;
  let blitCv = null, blitCtx = null;  // ?blit=1 的 2D 呈现画布（20261129g 合成层 A/B）
  let msaaOn = true;   // 画布是否带 MSAA（?noaa=1 可关，20261129b 诊断开关）
  let noOverlay = false;  // 画布是否被排除在硬件 overlay 提升之外（20261129f，?ovl=1 可放行）
  /* 20261129d：GPU 探针（**必须在建渲染器之前**读，因为它决定 antialias）。
   * 用一次性的 1×1 上下文取 UNMASKED_RENDERER_WEBGL 后立刻 loseContext——内嵌
   * 预览里开不了 chrome://gpu，而这个串是唯一能区分「D3D11 / OpenGL / Vulkan /
   * 软件」的现场证据（用户实测：骁龙 8 Gen 5、麒麟 710A 正常，i5-13500H 核显
   * 出黑块 ⇒ 只有立即模式桌面 GPU 受影响，瓦片式移动 GPU 的 MSAA 在 tile 内
   * resolve、没有独立 resolve pass/纹理）。 */
  let gpuStr = '', gpuLabel = '';
  function probeGPUString() {
    if (gpuStr) return gpuStr;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      const gl = c.getContext('webgl2') || c.getContext('webgl');
      if (!gl) return (gpuStr = '');
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      gpuStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) lose.loseContext();
    } catch (e) { gpuStr = ''; }
    return gpuStr;
  }
  /* "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)"
   * → "Intel Iris Xe Graphics/D3D11"（HUD 徽标用，截图即可自证后端） */
  function shortenGPU(s) {
    if (!s) return '';
    const m = /ANGLE\s*\(([^,]+),\s*([^,]+),\s*([^)]+)\)/i.exec(s);
    if (!m) return s.split(/[,(]/)[0].trim().slice(0, 32);
    const be = /d3d11|direct3d11/i.test(m[3]) ? 'D3D11'
      : /d3d9/i.test(m[3]) ? 'D3D9'
      : /vulkan/i.test(m[3]) ? 'VK'
      : /metal/i.test(m[3]) ? 'Metal'
      : /opengl/i.test(m[3]) ? 'GL' : m[3].trim().split(/\s+/)[0].slice(0, 8);
    const model = m[2]
      .replace(/\((?:TM|R|C)\)/gi, '')
      .replace(/\(0x[0-9a-f]+\)/gi, '')
      .replace(/\s+Graphics\b/gi, '')
      .replace(/\s+(?:Direct3D|D3D|OpenGL|Vulkan|Metal|ANGLE)\w*.*$/i, '')
      .replace(/\s+/g, ' ').trim();
    return ((model || m[1].trim()) + '/' + be).slice(0, 34);
  }
  let sunLight, ambient;
  let shipSunLight = null;   // 飞船专属平行光（真实光照模式承担直射光 + 自阴影）
  let realisticOn = false;   // 真实光照模式（主循环内掩食计算仅在此模式生效）
  // 直射光强度：两种模式恒定 —— 取原真实 3.0 / 普通 1.15 的平均（见 setRealisticLighting）
  const SUN_INTENSITY = 2.075;
  let skyMesh = null;
  let trailFullLine, trailFlownLine;   // heliocentric frame
  // 动态尾迹（3 张同布局，帧不同）：烘焙顶点节拍最长滞后一拍（巡航 6 h 节拍 ×
  // 30 km/s = 64.8 万 km 弦），旧单段 leader 直线桥接在回放中弦长锯齿 0→一整弦，
  // 且锚定轨道激活后弦相对真实路径的矢高差（土星段中位 37 km、极值 1,800 km）
  // 使轨迹末端绕飞船来回摆动。改为逐帧以 cassiniPosAt 重采样真实路径（与标记/
  // 模型/相机目标同一函数 → 末端与飞船零相对偏差）：起点 = 修剪后的烘焙末顶点
  // （同一时刻求值，逐位重合），末端延伸至下一烘焙顶点与 future 线无缝相接。
  // abs = 日心系；planet/moon = 一级/二级 SOI 相对系（随对应窗口线同步显隐）。
  let tailAbs, tailPlanet, tailMoon;
  const TAIL_VERTS = 16;               // 起点顶点 + 11 中间采样 + 当前位置 + 下一顶点 + 余量
  const TAIL_BASE = [1.0, 0.827, 0.498];
  const tailTimes = new Float64Array(TAIL_VERTS);   // 日心系采样时刻（f64）
  const tailPts = new Float64Array(TAIL_VERTS * 3); // 日心系采样位置（f64，three 轴）
  let tailCount = 0;                   // 本帧有效顶点数
  let tailIdxTail = 0;                 // 本帧尾迹衔接点（flown 修剪共用，updateRender 前段求值）
  const trailPosBuffer = new Float32Array(trailN * 3);
  let cassiniMarker, cassiniModel, cassiniStack, cassiniOrbiter, huygensMesh;

  const HUYGENS_SEP_ET = (Date.parse('2004-12-25T02:00:00Z') - J2000Ms) / 1000;

  const camWorld = { x: 0, y: 0, z: 0 };
  const tmpV = [0, 0, 0];

  // 轨迹显示选项（item 2）：future=未来轨迹开关；mode='recent'|'all' 近期/全部历史；
  // planetOrbits=行星/卫星轨道线；cassini=Cassini 日心轨迹（含 SOI 相对轨迹）；
  // huygens=Huygens 轨迹（绝对 + 一级/二级相对）
  const trailOptions = { future: true, mode: 'all', planetOrbits: true, cassini: true, huygens: true };
  const RECENT_SPAN = 365.25 * 86400;
  const RECENT_RAMP = RECENT_SPAN * 0.5;   // 近期轨迹在最后 RAMP 段平滑淡出至消失，而非截断

  // ---------- osculating orbit elements -> ellipse rebuild ----------
  function solveE(M, e) {
    if (e < 1) {
      M = ((M + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
      if (e > 0.8) {
        let lo = -Math.PI, hi = Math.PI;
        const flo = lo - e * Math.sin(lo) - M;
        for (let i = 0; i < 64; i++) {
          const mid = 0.5 * (lo + hi);
          const f = mid - e * Math.sin(mid) - M;
          if ((f > 0) === (flo > 0)) lo = mid; else hi = mid;
        }
        return 0.5 * (lo + hi);
      }
      let E = M;
      for (let i = 0; i < 40; i++) {
        const f = E - e * Math.sin(E) - M;
        E -= f / (1 - e * Math.cos(E));
        if (Math.abs(f) < 1e-12) break;
      }
      return E;
    }
    // hyperbolic (pioneer convention: f = E - e*sinhE - M, monotonically decreasing)
    if (M < 0) {
      let lo = 0, hi = 1;
      while (hi - e * Math.sinh(hi) - M > 0) hi *= 2;
      for (let i = 0; i < 80; i++) {
        const mid = 0.5 * (lo + hi);
        if (mid - e * Math.sinh(mid) - M > 0) lo = mid; else hi = mid;
      }
      return 0.5 * (lo + hi);
    }
    let lo = -1, hi = 0;
    while (lo - e * Math.sinh(lo) - M < 0) lo *= 2;
    for (let i = 0; i < 80; i++) {
      const mid = 0.5 * (lo + hi);
      if (mid - e * Math.sinh(mid) - M > 0) lo = mid; else hi = mid;
    }
    return 0.5 * (lo + hi);
  }
  function elemPosEcl(a, e, n, M0, qw, qx, qy, qz, M) {
    const E = solveE(M, e);
    let px, py;
    if (e < 1) {
      const b = a * Math.sqrt(1 - e * e);
      px = a * (Math.cos(E) - e); py = b * Math.sin(E);
    } else {
      px = a * (e - Math.cosh(E)); py = a * Math.sqrt(e * e - 1) * Math.sinh(E);
    }
    const tx = 2 * (qy * 0 - qz * py), ty = 2 * (qz * px - qx * 0), tz = 2 * (qx * py - qy * px);
    const vx = px + qw * tx + (qy * tz - qz * ty);
    const vy = py + qw * ty + (qz * tx - qx * tz);
    const vz = qw * tz + (qx * ty - qy * tx);
    const ce = Math.cos(OBL_E), se = Math.sin(OBL_E);
    return [vx, vy * ce + vz * se, -vy * se + vz * ce];
  }
  /* 根数关键帧选取：取 t 之前的最后一帧（而非最近帧）。各关键帧 M0 相互独立
   * 拟合、不连续（实测 Mimas 相邻帧位置可差 6.2 万 km、Rhea 47 万 km）——
   * 最近帧选取在时间推进中每半个帧距翻转一次，轨道环随之整条跳位（卫星
   * 轨迹抖动的根源）。末帧钳制必须返回 hi（末帧本身）：返回 hi−1 会让越界
   * 外推悬在「倒数第二帧」上，且环几何回退（rebuildOrbitLine 单帧整环）与
   * Δ 修正（ellipsePosEcl）都会用错帧。 */
  function elemsKeyLo(entry, t) {
    const eT = entry.elems.eT;
    let lo = 0, hi = eT.length - 1;
    if (t <= eT[0]) return 0;
    if (t >= eT[hi]) return hi;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (eT[mid] <= t) lo = mid; else hi = mid; }
    return lo;
  }
  /* 轨道环重建：顶点按【时刻】均布（t_i = t + (i/N−0.5)·P，N/2 号顶点恰为
   * 当前时刻）。环时间域被历表轨迹覆盖域完整包含时（卫星、内行星），环几何
   * 取 track.at(t_i) 真实路径——与渲染端定位（updatePositions 的 entry.track.at）
   * 同源同精度：环心严格位于母体（Δ≡0）、交点亚 km 贴合，且精度与重建节奏
   * 无关。覆盖不住时（长周期行星环跨出轨迹/根数域）整环退化为【单一关键帧】
   * （elemsKeyLo(t) 帧）的密切椭圆：此前逐顶点回退（域内 track、域外根数混合）
   * 时，环左端用首帧外推、右端用末帧外推——两条拟合椭圆在 ±半个公转周期外
   * 可差 ~0.7 AU（海王星 a：首帧 30.26 vs 末帧 30.03 AU），闭合缝在行星对侧
   * 形成 70–90° 折角（天王星/海王星「轨道不闭合」的根源）。单帧整环几何恒
   * 闭合光滑，天体当前位置贴合误差 = 该帧拟合残差（亚像素），与 NASA Eyes
   * 「当前密切轨道」语义一致。平近点角锚点 _orbitMt/_orbitK 与环几何同帧：
   * applyOrbitFade 的年龄推进与 N/2 顶点严格对位。 */
  function rebuildOrbitLine(entry, t) {
    const els = entry.elems;
    if (!els || els.n < 2) return;
    const k = elemsKeyLo(entry, t);
    const o = k * 8;
    const n = els.eV[o + 2], M0 = els.eV[o + 3];
    const Mt = M0 + n * (t - els.eT[k]);
    entry._orbitMt = Mt;   // 顶点网格的相位锚点（applyOrbitFade 的年龄零点）
    entry._orbitK = k;     // 锚点所用关键帧（淡出端用同帧外推，避免跨关键帧 M 跳变）
    const attr = entry.orbitLineObj.geometry.attributes.position;
    const N = attr.count;
    const dtV = TAU / (n * N);      // 相邻顶点的时间间隔（s）：一周 N 等分 → 时刻均匀
    const t0 = t - 0.5 * dtV * N;   // 顶点 0 的时刻
    const _v = [0, 0, 0];
    let trackOk = false;
    if (entry.track && entry.track.segs && entry.track.segs.length) {
      if (entry._trackLo === undefined) {
        let tLo = Infinity, tHi = -Infinity;
        for (const sg of entry.track.segs) {
          if (sg.t0 < tLo) tLo = sg.t0;
          const sgEnd = sg.t0 + sg.dt * (sg.n - 1);
          if (sgEnd > tHi) tHi = sgEnd;
        }
        entry._trackLo = tLo;
        entry._trackHi = tHi;
      }
      trackOk = t0 >= entry._trackLo && t0 + dtV * N <= entry._trackHi;
    }
    if (trackOk) {
      entry._orbitTrack = true;
      for (let i = 0; i < N; i++) {
        entry.track.at(t0 + i * dtV, _v);
        const w = eclToThree(_v);
        attr.setXYZ(i, w[0], w[1], w[2]);
      }
    } else {
      // 整环单帧密切椭圆（帧固定为 k，杜绝跨帧拼接缝；e≥1 双曲线同式成立）
      entry._orbitTrack = false;
      const a = els.eV[o], e = els.eV[o + 1];
      const qw = els.eV[o + 4], qx = els.eV[o + 5], qy = els.eV[o + 6], qz = els.eV[o + 7];
      for (let i = 0; i < N; i++) {
        const ti = t0 + i * dtV;
        const p = elemPosEcl(a, e, n, M0, qw, qx, qy, qz, M0 + n * (ti - els.eT[k]));
        const w = eclToThree(p);
        attr.setXYZ(i, w[0], w[1], w[2]);
      }
    }
    attr.needsUpdate = true;
    entry._orbitEpoch = t;
  }
  /* 根数回退路径用：当前时刻的单帧根数预测位置（与环几何回退路径同帧同源，
   * 平移修正 Δ = 实际历表位置 − 本函数值，把环的 N/2 顶点精确搬到天体上）。
   * 帧必须取几何重建时锁定的 _orbitK：若用实时 elemsKeyLo(t)，t 跨过帧边界
   * 瞬间 Δ 跳变量 = 相邻帧同刻分歧（Mimas 实测可达 6.2 万 km），环会整体
   * 弹跳直到下次重建；锁帧后 Δ 随时间连续变化，与几何严格同源。 */
  function ellipsePosEcl(entry, t, out) {
    const els = entry.elems;
    if (!els || els.n < 2) return false;
    const k = entry._orbitK !== undefined ? entry._orbitK : elemsKeyLo(entry, t);
    const o = k * 8;
    const p = elemPosEcl(els.eV[o], els.eV[o + 1], els.eV[o + 2], els.eV[o + 3],
      els.eV[o + 4], els.eV[o + 5], els.eV[o + 6], els.eV[o + 7],
      els.eV[o + 3] + els.eV[o + 2] * (t - els.eT[k]));
    out[0] = p[0]; out[1] = p[1]; out[2] = p[2];
    return true;
  }

  /* —— 行星/卫星轨迹随时间淡出（彗尾式尾迹）——
   * 顶点按平近点角均布（rebuildOrbitLine 相位中心化，N/2 号顶点落在天体当前
   * M 上），而平近点角随时间均匀推进 → 各顶点「天体离开时长」与序号严格
   * 线性（单位：圈，0 = 天体当前位置）。逐顶点按年龄指数衰减：身后最亮，
   * 越早经过的越暗，越过半圈（对侧）后完全隐没。衰减时距取
   * 公转周期的固定比例，水星（88 天）与海王星（165 年）视觉节奏一致。
   * 两次重建之间天体沿顶点网格继续前行，用相位推进量 dph 平移年龄分布，
   * 亮头无需重建顶点位置即可始终贴住天体。dph 一律用「重建时关键帧」外推
   * 天体当前 M——各关键帧 M0 独立拟合、相互不连续（相邻帧可差数 rad），
   * 跨关键帧求差会让亮头跳位；同帧外推与网格严格同系、精确连续。 */
  const ORBIT_TAU_FRAC = 0.65;   // 衰减时距 = 0.65 × 公转周期：整环可见，近天体处高亮渐变
  /* 全环连续显示：ORBIT_CUT 设为 1.0 使整圈轨道闭合连续，不人为截断半椭圆 */
  const ORBIT_CUT = 1.0;
  function applyOrbitFade(entry, t) {
    const colAttr = entry.orbitColAttr;
    if (!colAttr || entry._orbitMt === undefined) return;
    const els = entry.elems;
    const ke = entry._orbitK;
    const o = ke * 8;
    const MtBody = els.eV[o + 3] + els.eV[o + 2] * (t - els.eT[ke]);
    let dph = (MtBody - entry._orbitMt) % TAU;   // 自上次网格重建起的相位推进
    if (dph < 0) dph += TAU;
    const N = colAttr.count, invN = 1 / N;
    const arr = colAttr.array;
    for (let i = 0; i < N; i++) {
      let age = dph / TAU + 0.5 - i * invN;
      age -= Math.floor(age);
      const f = age >= ORBIT_CUT ? 0 : Math.exp(-age / ORBIT_TAU_FRAC);
      const j = i * 3;
      arr[j] = f; arr[j + 1] = f; arr[j + 2] = f;
    }
    colAttr.needsUpdate = true;
  }

  /* —— 近距淡出 ——
   * 1) 航天器轨迹（Cassini/Huygens 各自独立触发）：模型屏占像素 1.5→6 px
   *    （亮点标记 → 模型交接区）smoothstep 淡出 —— 模型级特写时轨迹线穿过
   *    画面中心成为杂线，随模型出现而退场，拉远即恢复；
   * 2) 行星/卫星轨道线：该天体盘面屏占（直径/屏高）0.10→0.30 smoothstep
   *    淡出 —— 点击天体飞至 6R（盘面约 1/3 屏高）时恰好完全隐去，逐天体
   *    独立生效（贴近土星只隐土星轨道，卫星轨道不受影响）。 */
  const TRAIL_FADE_PX0 = 1.5, TRAIL_FADE_PX1 = 6.0;
  const ORBIT_FADE_F0 = 0.10, ORBIT_FADE_F1 = 0.30;
  let modelFade = 0;   // Cassini 模型级淡出因子（0=正常显示，1=完全隐藏），逐帧刷新
  function smooth01(x) {
    x = THREE.MathUtils.clamp(x, 0, 1);
    return x * x * (3 - 2 * x);
  }
  function modelFadeK(modelPx) {
    return smooth01((modelPx - TRAIL_FADE_PX0) / (TRAIL_FADE_PX1 - TRAIL_FADE_PX0));
  }

  function init(canvas, labelsContainer, onLabelClick) {
    labelsEl = labelsContainer;
    /* 20261129d 兼容呈现门控：桌面 Intel 默认关画布 MSAA，抗锯齿交给 FXAA。
     * 依据（用户设备矩阵）：黑块只在 i5-13500H 核显出现，骁龙 8 Gen 5（Adreno）与
     * 麒麟 710A（Mali）正常。瓦片式移动 GPU 的 MSAA 在 tile 内 resolve——没有独立
     * resolve pass、也没有 4× 存储；立即模式桌面 GPU 每帧都要把 4×MSAA 画布
     * resolve 成单采样纹理再交给合成器。本项目旧链的 rtScene 4×MSAA 曾在同一类
     * 机器上 117/300 帧整块丢像素（拆掉 RT MSAA 才修好），而画布 MSAA 一直留着。
     * 顺带省下 2544×1408×4B×4 ≈ 57 MB 常驻显存 + 每帧一次全屏 resolve。
     * 覆盖：`?compat=1` 强制开、`?compat=0` 强制关；`?noaa=1` 等价于强制关 MSAA。 */
    const urlNoAA = /[?&]noaa=1\b/.test(location.search);
    const _cp = /[?&]compat=([01])\b/.exec(location.search);
    probeGPUString();
    gpuLabel = shortenGPU(gpuStr);
    const _tileGPU = /adreno|mali|powervr|immortalis|tegra|apple/i.test(gpuStr);
    const intelDesktop = /intel/i.test(gpuStr) && !_tileGPU;
    const compatAA = _cp ? _cp[1] === '1' : intelDesktop;
    msaaOn = !compatAA && !urlNoAA;
    /* preserveDrawingBuffer 只在兼容模式开：
     * ① 本质作用——Chrome 在 preserveDrawingBuffer:false 时 swap 后会对默认帧缓冲
     *    做 invalidateFramebuffer（省掉不必要的 resolve/清屏）。若驱动对「失效瓦片」
     *    的后续 resolve 处理有误，表现就是屏幕对齐的整块黑/未定义像素；打开后
     *    Chrome 跳过这一步，等于把它从渲染链里摘掉。
     * ② 附带收益——默认帧缓冲的 gl.readPixels 从「undefined 行为」变成有定义，
     *    F9 取证（runDiag 读画布）从此可信（此前读回是否等于屏上内容没有保证）。
     * 代价：swap 时一次全画布拷贝（2544×1408≈14 MB），仅 Intel 兼容路径承担。 */
    renderer = new THREE.WebGLRenderer({
      canvas, antialias: msaaOn, logarithmicDepthBuffer: true,
      preserveDrawingBuffer: compatAA,
    });
    // MSAA 抗锯齿：行星 limb / 环缘的 1px 轮廓锯齿在盘面暗带（环影、夜面）
    // 衬托下呈明显「拼接」感。msaaOn=false 时由 presentFXAA() 全屏 FXAA 顶替
    //（HDR 链本就走 FXAA，画质口径一致）。像素比上限 2 不变
    // 桌面级 GPU 填充率开销可接受
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputEncoding = THREE.sRGBEncoding;
    renderer.setSize(window.innerWidth, window.innerHeight);

    /* 20261129f 呈现层加固（黑块第三层）：把画布从硬件 overlay 提升中踢出去。
     * 判据链（用户第四次实测）：
     *   ① F9 报「画布与 rtLDR 均干净」——此时 preserveDrawingBuffer 已开，画布
     *      读回是**有定义**的，所以这不是读取时机问题，绘制缓冲里确实没有零块；
     *   ② 用户那张截图放大 3× 全幅看、并用直边检测（步长阈值 1.0 灰度级、
     *      最小边 120px）扫全图：**没有任何矩形暗区**，星点与轨迹弧全部连续。
     *   两点合起来 ⇒ 块既不在画布、也不在合成结果里，而是产生于「合成结果 →
     *   显示器扫描」这一段：Chrome 把这个不透明、铺满窗口的画布 quad 提升成了
     *   DirectComposition 子 visual（进而被 DWM 当作 MPO 平面扫描输出），该平面
     *   在 Intel 核显上被错误呈现。这也解释了为什么本项目所有自测手段（画布
     *   readPixels、CDP 截图、Playwright 截图）**永远看不到它**——它们读的都是
     *   合成结果，不经过扫描输出。
     * 处置：opacity < 1 使该 quad 必须与背景混合，不再满足 overlay 的「不透明」
     *   前置条件，Chrome 只能把它画进自己的表面。0.999 在 8 bit 量化下逐值无损
     *   （255×0.999→255、128×0.999→128），肉眼与逐像素比对都测不出差异。
     * 开关：`?ovl=1` 放行 overlay（复现用）、`?ovl=0` 强制关闭。
     * 注意与 `?compat` 解耦：compat 管的是 MSAA，ovl 管的是 overlay，两者可独立
     * 翻转，才能把「MSAA resolve 丢块」和「overlay 拷贝丢块」分开验证。 */
    const _ovl = /[?&]ovl=([01])\b/.exec(location.search);
    noOverlay = _ovl ? _ovl[1] === '0' : intelDesktop;
    if (noOverlay) canvas.style.opacity = '0.999';

    /* 20261129g 呈现旁路（黑块第四层 A/B，`?blit=1`）：
     * 每帧把 WebGL 画布 drawImage 进一张 2D 画布来呈现，WebGL 画布自身 opacity:0
     * 退出合成。用来切分「块在 WebGL 画布的合成路径」还是「更下游（DWM/扫描输出）」：
     *   旁路后块消失 → 前者（Chrome 把 canvas 纹理搬进合成层的拷贝坏了）；
     *   旁路后块仍在 → 后者（驱动/面板，代码层无解，只能换呈现尺寸或驱动设置）。
     * 依赖 preserveDrawingBuffer（compatAA）才能取到已绘内容。 */
    if (/[?&]blit=1\b/.test(location.search)) {
      blitCv = document.createElement('canvas');
      blitCv.id = 'gl-blit';
      blitCv.width = canvas.width;
      blitCv.height = canvas.height;
      canvas.parentNode.insertBefore(blitCv, canvas.nextSibling);
      canvas.style.opacity = '0';
      blitCtx = blitCv.getContext('2d', { alpha: false });
      console.log('[blit] 呈现旁路已启用（WebGL 画布退出合成）');
    }

    /* —— WebGL 上下文丢失 / 恢复 ——
     * 内嵌浏览器在显存吃紧时会回收 GPU 上下文（HDR(RT) 管线常驻资源显著更高，
     * 因此只在开 HDR 时高频出现）。丢上下文后画布**冻结在最后一帧**——用户看到的
     * 「黑块停在屏幕上」正是这一类：最后一帧本身可能是被撕裂/未完成的呈现。
     * three r147 自带恢复流程（重建 properties → 纹理/FBO/程序下次使用自动重建），
     * 但**必须在 lost 事件里 preventDefault** 才允许恢复；本项目此前没有任何监听，
     * 一旦丢失就永久画不动，只能刷新页面。
     * 同时给 body 挂 .gl-lost（HUD 徽标旁显示 ⚠）——这样「黑块 + ⚠」同现即可确诊
     * 是上下文/合成层问题，而不是渲染链。 */
    renderer.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      glLostCount++;
      if (document.body) document.body.classList.add('gl-lost');
      console.warn('[Cassini] WebGL 上下文丢失（第 ' + glLostCount + ' 次）：已请求恢复。' +
        '若画面黑块与此提示同时出现，问题在上下文/合成层（非渲染链）——' +
        '关 HDR 可显著降低触发频率。');
    }, false);
    renderer.domElement.addEventListener('webglcontextrestored', () => {
      if (document.body) document.body.classList.remove('gl-lost');
      // 旧上下文里的 RT/纹理全部失效：测光回到「无读数」态，首帧不读未初始化内容
      if (post) post.meterReady = false;
      hdrLum = -1; hdrLumS = -1; hdrLastNow = 0;
      console.warn('[Cassini] WebGL 上下文已恢复（第 ' + glLostCount + ' 次丢失后）');
    }, false);

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 1e-5, 1e13);
    scene.add(camera);

    // item 2：普通模式整体压暗——亮面 2.0→1.15（此前反照率×2 必然削顶过曝）、
    // 阴影环境光 0.8→0.10；亮面强度两种模式恒定（SUN_INTENSITY）
    sunLight = new THREE.PointLight(0xffffff, SUN_INTENSITY, 0, 0);
    scene.add(sunLight);
    ambient = new THREE.AmbientLight(0x28324a, 0.05);
    scene.add(ambient);
    // 星光环境底（真 HDR 管线，仅真实光照+HDR 生效）：本影纯黑 ×曝光仍是 0，
    // 给测光链/夜面一点真实微光内容（强度 hdrCfg.star，updateHdrExposure 逐帧门控）
    starAmb = new THREE.AmbientLight(0x44546e, 0);
    scene.add(starAmb);
    registry.set('__sunLight', { light: sunLight, ambient });

    // —— 飞船自阴影（真实光照模式，item：实时遮挡关系）——
    // 太阳在飞船尺度（18 m）下即平行光：独立 DirectionalLight 承担飞船直射光，
    // 方向逐帧对准太阳，紧凑正交阴影相机（±14 m / 深度 2–8 cm）实时解算机体
    // 自遮挡（天线盘后、机身背阳面不反光）。行星侧材质注入「忽略平行光」补丁
    //（其平行光方向在行星处并不指向太阳）；普通模式 intensity=0 + 阴影贴图
    // 按需重绘 → 关闭真实光照零开销，模式切换仅改 uniform 不触发重编译。
    shipSunLight = new THREE.DirectionalLight(0xffffff, 0);
    shipSunLight.castShadow = true;
    shipSunLight.shadow.mapSize.set(1024, 1024);
    const scCam = shipSunLight.shadow.camera;
    scCam.near = 0.02; scCam.far = 0.08;           // 光源置于飞船向日侧 0.05 km 处
    scCam.left = -0.014; scCam.right = 0.014;      // ±14 m：覆盖 18 m 翼展 + 余量
    scCam.top = 0.014; scCam.bottom = -0.014;
    scCam.updateProjectionMatrix();
    shipSunLight.shadow.bias = -0.0002;
    shipSunLight.shadow.normalBias = 0.00006;      // ~2 texel（texel ≈ 2.7 cm）
    scene.add(shipSunLight);
    scene.add(shipSunLight.target);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = false;   // 手动节流：仅真实光照且模型可见时重绘

    buildSky();
    buildBodies(onLabelClick);
    buildCassini();
    buildTrail();
    buildSoi();

    window.addEventListener('resize', () => {
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(window.innerWidth, window.innerHeight);
      resizePost();
    });

    /* ?streak=N：进页 1.5 s 后自动开连续帧监测（默认 360 帧）——用户只需移动视角
     * 找黑块，命中帧会自动下载，不必再手按 F9 抽帧。 */
    const _stk = /[?&]streak=(\d*)/.exec(location.search);
    if (_stk) setTimeout(() => { diagStreak(parseInt(_stk[1], 10) || 360); }, 1500);
  }

  /* realistic lighting mode (shadowed areas fully dark)
   * item 2：普通模式亮面 2.0→1.15（过曝修复）、阴影环境光 0.8→0.05。
   * item 3：环影/环的本影段不再需要按模式改 uniform——环影 shader 在
   * aomap_fragment 只移除直射光：普通模式剩环境光（与背阳面亮度天然一致）、
   * 真实光照模式环境光为 0（阴影全黑）。
   * 亮面两种模式恒定：直射光取原真实 3.0 / 普通 1.15 的平均 2.075，开关只
   * 改变暗面。真实模式额外熄灭飞船模型级补光（HemisphereLight 全局生效，
   * 泄漏到行星暗面）→ 暗面亮度严格为 0；普通模式暗面留环境光 + 补光。
   * 飞船直射光切换：普通模式由太阳点光承担（平行光 intensity=0 不参与），
   * 真实模式改由带自阴影的飞船平行光承担（船体材质点光贡献经 uPointOff
   * 归零）——强度与点光等值同向，外观无缝衔接，仅 uniform 切换无重编译。 */
  function setRealisticLighting(on) {
    if (!ambient) return;
    realisticOn = on;
    sunLight.intensity = SUN_INTENSITY;
    if (on) {
      ambient.intensity = 0.0;
      ambient.color.setHex(0x000000);
    } else {
      ambient.intensity = 0.05;
      ambient.color.setHex(0x28324a);
      if (window.CassiniModel) window.CassiniModel.setEclipse(1, 1);
    }
    if (window.CassiniModel) window.CassiniModel.setFillLight(!on);
    if (window.CassiniModel) window.CassiniModel.setBounce(null);   // 互反射仅真实光照（开启后逐帧重解算）
    if (shipSunLight) {
      shipSunLight.intensity = on ? SUN_INTENSITY : 0;
      forceShadowRefresh = true;
    }
    // 行星反照光仅真实模式逐帧解算（材质注入项，关闭即置零，探测器套同归零）
    if (!on && window.CassiniModel) {
      window.CassiniModel.setShine(null, null, 0);
      window.CassiniModel.setProbeShine(null, null, 0);
      window.CassiniModel.setReflections(null);
      window.CassiniModel.setProbeReflections(null);
    }
    // 实时环境反射仅真实模式：开启即建 cube 相机并挂 envMap（下一帧 updateRender
    // 前的 bakeLiveEnv 完成首烘），关闭回退静态星空 env
    liveEnvOn = on;
    if (on) {
      ensureLiveEnv();
      liveEnvFrame = -1e9;
    }
    if (window.CassiniModel) {
      window.CassiniModel.setLiveEnv(on ? liveCubeRT.texture : null);
    }
    if (window.CassiniModel) window.CassiniModel.setSunMode(on);
  }

  /* —— 实时环境反射（方案 B：CubeCamera 场景烘焙）——
   * 真实光照模式下把「可反射集」（层 3：行星/卫星/环/天空球/星点云）从飞船
   * 位置烘进 128px cube RT 挂为飞船材质 envMap——金属映出带细节的真实画面
   * （地球云形/大陆、土星环条纹、银河带），随视角逐像素滑动（envmap 反射
   * 向量随相机），随飞船位置逐帧更新。要点：
   *  - 层隔离：飞船本体/轨迹线/标记留在层 0，cube 相机只见层 3 → 不映出自身，
   *    轨迹线不穿帮；太阳日面不入 cube——日面镜像仍由解析 glint 承担（128px
   *    下日盘 aliasing），两者不双计。
   *  - 编码：item 1 补丁令全部 lit 材质渲 RT 时输出 LinearTosRGB，cube 内容
   *    与 rtScene 同为 sRGB 编码值；r147 PMREM 卷积不做解码，与静态星空 env
   *    （sRGB 画布直挂 PMREM）同语义，观感一致。HalfFloat 承载 >1 亮度免削顶。
   *  - PMREM：CubeCamera.update 结束自动置 needsPMREMUpdate，three 用 WeakMap
   *    缓存的 RT 就地重卷积并复用（vendored r147 已验证）——材质 envMap 纹理
   *    对象恒定，逐次烘焙不触发重编译。
   *  - 频率：每 LIVE_ENV_EVERY 帧一烘（环境像只依赖飞船位置与行星自转，与
   *    相机无关，相机转动由着色端反射向量天然承接）；飞船不可见跳过；浮点
   *    RT 不可用（WebGL1）退 8-bit。
   *  - 与解析项分工：liveEnv 启用期间解析行星盘反射（updateCraftReflections）
   *    关闭避免双计（云形/环细节由 cube 承担）；解析 glint 保留。
   *  - 近似：环的前向散射等以主相机视角解算的 uniform 在 cube 各面沿用
   *    （cube 原点=飞船位置，与飞船所见一致）；大气 halo 壳不入层 3（其视图
   *    空间太阳方向 uniform 在 cube 视角下方向错误，宁可缺省）。 */
  const LIVE_ENV_SIZE = 128, LIVE_ENV_EVERY = 3;
  let liveCubeRT = null, liveCubeCam = null, liveEnvFrame = -1e9;
  let liveEnvOn = false;       // 实时环境反射开关（setRealisticLighting 切换）
  let liveEnvBakes = 0;        // 累计实际烘焙次数（调试探针：验证屏幕尺寸门控）

  function ensureLiveEnv() {
    if (liveCubeRT) return;
    const gl2 = renderer.capabilities && renderer.capabilities.isWebGL2;
    liveCubeRT = new THREE.WebGLCubeRenderTarget(LIVE_ENV_SIZE, {
      type: gl2 ? THREE.HalfFloatType : THREE.UnsignedByteType,
    });
    liveCubeRT.texture.encoding = THREE.sRGBEncoding;
    liveCubeCam = new THREE.CubeCamera(0.002, SKY_R * 1.3, liveCubeRT);
    for (const c of liveCubeCam.children) {
      if (c.isPerspectiveCamera) c.layers.set(3);   // 仅渲染「可反射集」（层 3）
    }
    scene.add(liveCubeCam);
    // 光源收集同样按相机 layer 过滤（projectObject: light.layers.test(camera.layers)）
    // ——cube 相机层 3 收不到层 0 光源，行星会全黑；给太阳点光/环境光开层 3
    //（主相机层 0 与其共享位，收集不受影响；层 1/2 掩膜趟原本就不收层 0 光）
    sunLight.layers.enable(3);
    ambient.layers.enable(3);
  }

  function bakeLiveEnv() {
    if (!liveEnvOn || !liveCubeRT || !cassiniModel.visible) return;
    if (frameCount - liveEnvFrame < LIVE_ENV_EVERY) return;
    /* 20261129（黑块 P3）：飞船远到只占几个像素时，128px cube 反射落不到画布上
     * 1 个像素，却仍要每 3 帧付「六面场景渲染 + PMREM 全链重卷积」（r147 的
     * CubeCamera.update 末尾置 needsPMREMUpdate，WebGLCubeUVMaps 随即重跑
     * 六个面的卷积 + mip 模糊）。按模型屏幕高度门控，远景段整段省掉。
     * 恢复尺寸后最迟下一帧重新烘焙，最多一帧陈旧。 */
    const dCam = cassiniModel.position.length();
    const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const mpx = MODEL_SPAN / (2 * halfTan * Math.max(dCam, 1e-9)) * window.innerHeight;
    if (mpx < 8) return;
    liveEnvFrame = frameCount;
    liveEnvBakes++;
    // 浮动原点：场景逐帧以相机为原点重建，飞船的场景系位置即 cassiniModel.position
    liveCubeCam.position.copy(cassiniModel.position);
    liveCubeCam.update(renderer, scene);
  }

  // ---------- sky sphere（低亮度真实天空球 + 恒星点云） ----------
  // 背景球只烘银河带微光；恒星改为真实三维点云（圆滑软点），避免烘焙纹理
  // 放大后的方块感与 equirect 极区挤压，任意视场下都是清晰的圆点。
  function bvToColor(bv) {
    if (bv < -0.1) return [0.72, 0.80, 1.00];
    if (bv < 0.25) return [0.90, 0.93, 1.00];
    if (bv < 0.55) return [1.00, 0.97, 0.90];
    if (bv < 0.95) return [1.00, 0.87, 0.72];
    if (bv < 1.45) return [1.00, 0.78, 0.58];
    return [1.00, 0.70, 0.52];
  }
  const SKY_R = 4e8;
  function buildSky() {
    const cat = window.STAR_CATALOG;
    const W = 3072, H = 1536;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#010208';
    ctx.fillRect(0, 0, W, H);
    // equirect 投影：three 球面 uv → (u = atan2(z,-x)/2π, v = acos(y)/π)
    const project = (x, y, z) => {
      const theta = Math.acos(Math.max(-1, Math.min(1, y)));
      let u = Math.atan2(z, -x) / TAU; if (u < 0) u += 1;
      return [u * W, (theta / Math.PI) * H];
    };
    // 银河带弥散微光（真实银道几何，低亮度软斑——仅极淡痕迹，不凸显银河）。
    // alpha 标定：带内 15k 精灵沿银道面密集重叠（平均 ~30 个/像素），累积亮度
    // ∝ alpha×重叠数——0.012 时画布峰值实测 (71,73,81)，渲染端再有 ~2× 增幅，
    // 银河变成显眼亮带/斑块（2026-10-06 用户报「星空渲染错误」）。0.002 使
    // 画布峰值 ~12（极淡），渲染后隐约可辨、不抢主体。
    if (cat && cat.bandN) {
      const bxyz = b64ToFloat32(cat.bandXyz);
      const bb = b64ToFloat32(cat.bandB);
      const sp = glowSpriteRGB(157, 180, 216);
      const S = 30;
      for (let i = 0; i < cat.bandN; i++) {
        const [px, py] = project(bxyz[i * 3], bxyz[i * 3 + 1], bxyz[i * 3 + 2]);
        const a = bb[i] * 0.002;
        if (a < 0.001) continue;
        ctx.globalAlpha = a;
        ctx.drawImage(sp, px - S / 2, py - S / 2, S, S);
        if (px < S) ctx.drawImage(sp, px + W - S / 2, py - S / 2, S, S);
        if (px > W - S) ctx.drawImage(sp, px - W - S / 2, py - S / 2, S, S);
      }
      ctx.globalAlpha = 1;
    }
    const tex = new THREE.CanvasTexture(cv);
    tex.encoding = THREE.sRGBEncoding;
    // 真实星空烘焙 → 飞船材质环境反射（cassini_model.js 贴图还原：金箔/铝件
    // 反射真实银河带，替代程序化假星空；envMap 在材质增强时经 PMREM 过滤）
    if (window.CassiniModel && window.CassiniModel.setEnvironment) {
      window.CassiniModel.setEnvironment(cv);
      // HDR 自适应曝光：飞船材质绑定同一组 uniform（hdrU 注释；引用共享，
      // 晚于此调用的材质首次编译时读取）
      if (window.CassiniModel.setHdrUniforms) window.CassiniModel.setHdrUniforms(hdrU);
    }
    /* 天空球材质必须是 ShaderMaterial（2026-10-06）：MeshBasicMaterial 走内置
     * encodings_fragment 补丁（LinearTosRGB），而画布纹理的 sRGB 解码在实测中
     * 未生效（canvas 81 → 渲染 153）——银河带被双重编码放大 ~2×，叠加烘焙端
     * 精灵重叠累积超标，用户端报「星空渲染错误」。ShaderMaterial 不含该 chunk
     * （文件头补丁注释同款契约），画布 sRGB 值恒等直出：回退路径 = 画布原值；
     * RT 管线路径输出即 rtScene 契约的 sRGB 编码值，合成期恒等通过（20261010c
     * 起合成与回退 HDR_LUMA 同构，不再做 sRGB 解码/编码）。 */
    const mat = new THREE.ShaderMaterial({
      uniforms: { map: { value: tex } },
      vertexShader: `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: `
        uniform sampler2D map;
        varying vec2 vUv;
        void main() {
          gl_FragColor = texture2D(map, vUv);
        }`,
      side: THREE.BackSide, depthWrite: false, fog: false,
    });
    skyMesh = new THREE.Mesh(new THREE.SphereGeometry(SKY_R, 64, 32), mat);
    skyMesh.renderOrder = -10;
    skyMesh.frustumCulled = false;
    skyMesh.layers.enable(3);   // 层 3 = 实时环境反射集（bakeLiveEnv）
    scene.add(skyMesh);
    buildSkyStars(cat);
  }
  /* 恒星点云：真实星表逐星一点（点大小/亮度随真实星等，色温随 B-V）。
   * 亮度映射参考 NASA/planetarium 惯例：流量比 F=10^(-0.4·mag)（Vega 归一，
   * 含负星等——天狼星等最亮星显著更亮），感知压缩后适配屏幕动态范围。 */
  function buildSkyStars(cat) {
    if (!cat || !cat.n) return;
    const n = cat.n;
    const xyz = b64ToFloat32(cat.xyz);
    const mags = b64ToFloat32(cat.mag);
    const bvs = b64ToFloat32(cat.bv);
    const pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3);
    const size = new Float32Array(n);
    let w = 0;
    const put = (x, y, z, r, g, b, s) => {
      pos[w * 3] = x * SKY_R; pos[w * 3 + 1] = y * SKY_R; pos[w * 3 + 2] = z * SKY_R;
      col[w * 3] = r; col[w * 3 + 1] = g; col[w * 3 + 2] = b;
      size[w] = s; w++;
    };
    for (let i = 0; i < cat.n; i++) {
      const mag = mags[i];
      const flux = Math.pow(10, -0.4 * mag);              // 真实流量比（Vega 归一）
      let I = 0.12 + 0.95 * Math.pow(flux, 0.34);         // 感知压缩：mag≈6.5 隐约可辨，亮星显著
      if (I > 1.55) I = 1.55;
      const s = Math.min(5.5, 1.7 + Math.pow(flux, 0.30) * 1.8);
      const c = bvToColor(bvs[i]);
      put(xyz[i * 3], xyz[i * 3 + 1], xyz[i * 3 + 2], c[0] * I, c[1] * I, c[2] * I, s);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(col, 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
    const mat = new THREE.ShaderMaterial({
      uniforms: { uPixelRatio: { value: renderer.getPixelRatio() }, uStarDim: { value: 1 } },
      vertexShader: `
        attribute vec3 aColor;
        attribute float aSize;
        uniform float uPixelRatio;
        uniform float uStarDim;
        varying vec3 vColor;
        void main() {
          vColor = aColor;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aSize * uPixelRatio;
        }`,
      fragmentShader: `
        uniform float uStarDim;   // 声明须在片元——HDR v1 曾漏声明致 program 编译失败，
        varying vec3 vColor;      // 无效 useProgram 回退旧程序画星点 → WebKit 蓝带垃圾渲染
        void main() {
          vec2 pc = gl_PointCoord - 0.5;
          float d2 = dot(pc, pc) * 4.0;    // 0 圆心 → 1 圆缘
          if (d2 > 1.0) discard;
          // 实心圆核（小尺寸点仍清晰可见）+ 高斯软晕，边缘精确归零
          float disc = 1.0 - smoothstep(0.30, 0.95, d2);
          float halo = exp(-d2 * 5.5) - exp(-5.5);
          float fall = 0.75 * disc + 0.45 * halo;
          gl_FragColor = vec4(max(vColor, 0.0) * max(fall, 0.0) * uStarDim, 1.0);
        }`,
      blending: THREE.AdditiveBlending,
      // transparent:false 使其归入不透明队列按 renderOrder 先于行星绘制，
      // 行星随后覆盖星点（星不会被画到行星上方）；深度读写均关闭避免干扰对数深度。
      transparent: false,
      depthWrite: false,
      depthTest: false,
    });
    const points = new THREE.Points(geo, mat);
    starMat = mat;   // HDR 管线星点亮度杠杆（updateHdrExposure 逐帧门控）
    points.renderOrder = -9;   // 背景球(-10)之后、行星(0)之前
    points.frustumCulled = false;
    // 星点云不入层 3（实时环境反射集，20261010e）：点大小是屏幕空间量
    // （aSize×pixelRatio），128px cube 里 1.5 万颗加色星点逐 texel 堆积，
    // 把整个天空在 cube 中点亮——金箔（metalness=1）反射出全向金色余辉，
    // 即「深空段真实光照背光面依旧亮」（2026-10-06 用户报）的根源。
    // 静态天空球（极暗）仍在层 3 承担底反射；行星盘镜像不受影响
    scene.add(points);
  }
  function rgbCss(c) {
    return 'rgb(' + Math.round(c[0] * 255) + ',' + Math.round(c[1] * 255) + ',' + Math.round(c[2] * 255) + ')';
  }
  /* 高斯软斑 sprite（天空球烘焙用，rgba 渐变避免硬边方块） */
  function glowSpriteRGB(r, g, b) {
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const ctx = c.getContext('2d');
    const g1 = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    g1.addColorStop(0, `rgba(${r},${g},${b},1)`);
    g1.addColorStop(0.25, `rgba(${r},${g},${b},0.42)`);
    g1.addColorStop(0.6, `rgba(${r},${g},${b},0.10)`);
    g1.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, 64, 64);
    return c;
  }

  /* 太阳光晕壳层：按“视线到日心的瞄准距离 b”（日面半径归一）计算径向衰减。
   * 球面几何在任意视距下稳定（无广告牌近裁剪切边），日面圆盘自然遮挡中心亮核。
   *
   * 剖面为严格各向同性——只随 b 变化，与方位角/世界坐标无关，因此各视距下
   * 都是一圈均匀晕环，不存在旧版角向冕流造成的明暗扇区。
   *
   * 剖面为「日缘锚定的指数和」（s = b−1，日缘外距离），衰减全程指数：
   *   inner（2.6R 壳）——色球亮环 1.15·exp(−9s) + 内冕 0.55·exp(−2.6s)：
   *     白核（叠加值 >1 的饱和区）在 s≈0.13R 内就降到 1 以下 → 亮球与光球层
   *     基本同大，不出现旧版白核外扩到 2.1R 的「内部亮球」；
   *   outer（9R 壳）——外冕 0.30·exp(−s·0.38)：单一长指数，柔和弥散到 ~8R。
   *
   * 幅度标定在**原始帧缓冲空间**：ShaderMaterial 无 encodings_fragment（输出
   * 不做线性→sRGB 换算），叠加结果即屏幕值，饱和阈值为 1.0。日缘总量
   * 1.70+0.30=2.00 → 贴缘一圈明显的白环；s≈0.13 处已 <1 → 白核≈日面。
   * 指数在两壳壳缘处已衰减到 ~1e-2 以下，win 窗口（1−x⁶）只负责最后归零，
   * 无同心接缝；旧版幂律 x^-1.5 在 7R 壳内衰减慢、观感近似线性渐变，已弃用。
   * 含 logdepthbuf chunk：与对数深度缓冲的圆盘/行星正确做深度判定。 */
  function sunGlowShellMaterial(opt) {
    const profile = opt.mode === 'outer'
      ? `float x = clamp(b / uEdge, 0.0, 1.0);
         float s = max(b - 1.0, 0.0);
         // 外冕：单一长指数（τ≈2.6R），柔和弥散
         float g = 0.30 * exp(-s * 0.38);`
      : `float x = clamp(b / uEdge, 0.0, 1.0);
         float s = max(b - 1.0, 0.0);
         // 色球亮环（τ≈0.11R，白核止于日缘附近）+ 内冕（τ≈0.38R）
         float g = 1.15 * exp(-s * 9.0) + 0.55 * exp(-s * 2.6);`;
    return new THREE.ShaderMaterial({
      uniforms: {
        uR: { value: opt.rSun },
        uI: { value: opt.intensity },
        uColor: { value: new THREE.Color(opt.color) },
        uFade: { value: 1.0 },
        uEdge: { value: opt.shell },
      },
      vertexShader: `
        varying vec3 vW; varying vec3 vSunC;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main() {
          vW = (modelMatrix * vec4(position, 1.0)).xyz;
          vSunC = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.0);
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        uniform float uR; uniform float uI; uniform vec3 uColor; uniform float uFade;
        uniform float uEdge;
        varying vec3 vW; varying vec3 vSunC;
        #include <common>
        #include <logdepthbuf_pars_fragment>
        void main() {
          #include <logdepthbuf_fragment>
          vec3 D = normalize(vW - cameraPosition);
          vec3 oc = vSunC - cameraPosition;
          float tP = dot(oc, D);
          float b = length(oc - D * tP) / uR;   // 瞄准距离（日面半径归一）
          ${profile}
          // 壳缘窗口：只做最后归零，高次幂在 x<0.9 处几乎不改变指数剖面
          float win = 1.0 - pow(x, 6.0);
          gl_FragColor = vec4(uColor * max(g * win * uFade, 0.0), 1.0);
        }`,
      side: opt.side,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
  }

  /* 行星大气辉光壳（NASA Eyes 同款盘外光晕 + 大气内视地平雾带）：加色壳层。
   * 外视（相机远于大气）：光强按「瞄准距离 b」（视线到星心最近距 / 该方向
   * 星体椭球半径）剖面化——盘缘 b=1 最亮、向外指数衰减，壳缘窗口归零无硬边。
   * 内视（Grand Finale 坠入段，相机贴近/进入大气）：指数剖面会退化成满天天纱，
   * 改按「视线穿过大气层（星表→壳顶）的前向弦长」发光——地平线方向弦长最长
   * 成亮带、天顶方向趋于零星空通透，即真实大气散射观感；星表以下（坠入段
   * 末端）俯视仍是深厚雾霾、仰视留出天空，两种剖面按相机高度平滑交接。
   * 扁椭球（土星 f=0.098 等）：b/弦长按视线方向椭球半径归一（r(nrm) =
   * a / √(nh² + nv²/(1−f)²)，nv = nrm·极轴），壳网格同扁率压 Y——光晕与星表
   * 间距全向恒定，极区不悬浮。昼侧亮、夜侧暗（太阳在世界原点，无需逐帧
   * uniform）。含 logdepthbuf chunk：对数深度缓冲下与行星盘面正确做深度判定。 */
  function atmoHaloShellMaterial(opt) {
    return new THREE.ShaderMaterial({
      uniforms: {
        uR: { value: opt.rBody },
        uI: { value: opt.intensity },
        uColor: { value: Array.isArray(opt.color)
          ? new THREE.Color(opt.color[0], opt.color[1], opt.color[2])
          : new THREE.Color(opt.color) },
        uEdge: { value: opt.shell },
        uFlat: { value: opt.flat || 0 },
        uPolar: { value: opt.polar || new THREE.Vector3(0, 1, 0) },
        uSunPos: { value: new THREE.Vector3() },
        // 昼夜 wrap（cos 单位，opt.wrap ← def.atmoWrap）：亮弧越过晨昏线
        // acos(−wrap)−90° 后归零——厚/浓大气散射把光绕得更远，逐星设定
        uWrap: { value: opt.wrap || 0.15 },
        // 外视 limb 霾的双指数衰减尺度（1/R）：spread > 1 放慢衰减——浓霾
        // 天体（泰坦）光晕更厚更饱和，壳缘窗口仍归零
        uK1: { value: 200.0 / (opt.spread || 1) },
        uK2: { value: 70.0 / (opt.spread || 1) },
        // 近侧环遮挡衰减（有环行星接线，见 buildBodies；无环 uRingOut=-1 恒不命中）
        uRingMap: { value: BLACK_TEX },
        uRingIn: { value: 1.0 },
        uRingOut: { value: -1.0 },
      },
      vertexShader: `
        varying vec3 vW; varying vec3 vBodyC;
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main() {
          vW = (modelMatrix * vec4(position, 1.0)).xyz;
          vBodyC = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          gl_Position = projectionMatrix * viewMatrix * vec4(vW, 1.0);
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        uniform float uR; uniform float uI; uniform vec3 uColor;
        uniform float uEdge; uniform float uFlat; uniform vec3 uPolar;
        uniform vec3 uSunPos; uniform float uK1; uniform float uK2;
        uniform float uWrap;
        uniform sampler2D uRingMap; uniform float uRingIn; uniform float uRingOut;
        varying vec3 vW; varying vec3 vBodyC;
        #include <common>
        #include <logdepthbuf_pars_fragment>
        float sphR(vec3 n, float ic) {          // 椭球沿方向 n 的半径
          float nv = clamp(dot(n, uPolar), -1.0, 1.0);
          return uR / sqrt((1.0 - nv * nv) + nv * nv * ic * ic);
        }
        void main() {
          #include <logdepthbuf_fragment>
          vec3 D = normalize(vW - cameraPosition);
          vec3 oc = vBodyC - cameraPosition;
          float dCam = max(length(oc), 1e-8);
          float tP = dot(oc, D);
          vec3 Pv = oc - D * tP;                       // 最近点向量
          float rc = max(length(Pv), 1e-8);
          vec3 nrm = Pv / rc;                           // 最近点方向
          float ic = 1.0 / (1.0 - uFlat);
          float rDir = sphR(nrm, ic);
          float dN = dCam / sphR(oc / dCam, ic);        // 相机高度（星表=1）
          float b = rc / rDir;                          // 瞄准距离（星表=1）
          float s = max(b - 1.0, 0.0);
          // 外视剖面：真实 limb 霾是薄层（可见厚度 ~1–2% 行星半径），取 0.5% /
          // 1.4%R 两个指数衰减尺度（uK1/uK2，浓霾天体经 spread 放慢）；旧
          // 8.0/2.0 的尺度在 4.5% 壳内几乎不衰减，整段被 win 窗口硬切，观感
          // 过厚过亮。窗口起点必须是 1.0——取 uEdge*0.55 会在峰值处先行衰减 40 倍
          float outG = smoothstep(1.03, 1.20, dN);
          float gOut = (0.85 * exp(-s * uK1) + 0.30 * exp(-s * uK2)) * outG;
          float win = 1.0 - smoothstep(1.0, uEdge, b);
          // 内视地平雾带：视线前方穿过大气层（星表→壳顶）的前向弦长 × 指数密度
          // （标高 uH≈0.012R）——地平线切向弦长最长且贴近星表（亮带），视线
          // 抬高后弦段中点高度上升、密度骤降，天空快速转黑，贴近真实观感
          float rEdge = uEdge * rDir;
          float xOut = sqrt(max(rEdge * rEdge - rc * rc, 0.0));
          float xIn  = sqrt(max(rDir  * rDir  - rc * rc, 0.0));
          float sCam = sqrt(max(dCam * dCam - rc * rc, 0.0));
          float tCam = dot(D, normalize(oc)) > 0.0 ? sCam : -sCam; // 最近点在前为正
          // 前向弦段 = 视线与大气环带 [rDir, rEdge] 交集且 t ≥ 0：
          //   星表外（含大气内）：[max(tCam − xIn, 0), tCam + xOut]；
          //   星表内（坠入穿模）：[tCam + xIn, tCam + xOut]——视线先穿出星表
          //   才进入大气。旧式对星表内相机仍取 tCam − xIn（负值 → 段起点 0），
          //   整条穿行星路径被计入弦长且弦段中点 rMid 深入星体 → 密度项
          //   exp(+80) 量级爆炸 → 加色壳失去盘面遮挡后整屏泛白
          float tA = dCam < rDir ? tCam + xIn : max(tCam - xIn, 0.0);
          float tB = tCam + xOut;
          float chordSeg = max(tB - tA, 0.0);
          float rMid = sqrt(rc * rc + (tCam - 0.5 * (tA + tB)) * (tCam - 0.5 * (tA + tB)));
          // 密度项钳底于星表密度：rMid 落入星体内部时（理论上该方向已被不透明
          // 盘面遮挡）不再指数放大，任何深度/剔除竞态下都不会爆白
          float chord = chordSeg / rEdge * exp(-(max(rMid / rDir, 1.0) - 1.0) / 0.006);
          // 星表以下（坠入穿模）内视剖面整体淡出：地表之下没有天空，不应残留
          // 大气雾带
          float inG = (1.0 - smoothstep(1.06, 1.26, dN)) * smoothstep(0.995, 1.0, dN);
          // 内视增益（8）配标高 0.006R（~350 km，介于真实 ~80 km 与观感之间）：
          // 贴轮廓掠射线的 rMid 贴近星表、密度项≈1，弦长 0.3R——增益过大时
          // 整条地平带饱和成白墙；标高减半把亮带收紧到轮廓附近，天空只剩
          // 「稍微染色」（ShaderMaterial 无 encodings_fragment，输出为原始线性值）
          float g = uI * (gOut * win + inG * 8.0 * chord);
          // 昼夜调制（20261008b 重构）：晨昏线处满幅的暮光弧 + 夜侧线性衰减。
          // 旧式「+uWrap 平推底值」在晨昏线处仅 29% 且拖到 wrap 角——夜侧挂
          // 一条宽奶油雾晕（用户截图）。物理：limb 处视线切向穿过大气，掠射
          // 照亮的暮光弧在晨昏线处最亮（真实土星/泰坦新月照均为亮边弧），
          // 越过晨昏线后按 uWrap 逐星收口（土星 ~15° / 泰坦 ~27° / 火星 ~3°）
          float tsun = -dot(nrm, normalize(uSunPos - vBodyC));
          float day = tsun >= 0.0 ? 1.0 : clamp(1.0 + tsun / uWrap, 0.0, 1.0);
          // 近侧环按真实 alpha 衰减辉光：环物质（内缘 ≥1.11R）恒在壳（1.045R）
          // 之外，逐视线顺序必为【近侧环 → 大气弦 → 远侧环】——环平面穿越点
          // 参数 tR 落在壳远壁 tX 之前即近侧环，采样环径向 alpha 乘 (1−α)；
          // 远侧环不衰减（亮弧本就霾罩其上）。环平面法线复用 uPolar（行星
          // 赤道面法线，与环面同）。旧的「环写深度 + 壳按深度剔除」机制下
          // 深度是二值的——透明环片段（卡西尼缝、木星环稀疏尘埃）也会把亮弧
          // 整段剔黑，故改为解析衰减：α=0 无影响、半透明按比例透光
          float ringTrans = 1.0;
          float denomR = dot(D, uPolar);
          if (abs(denomR) > 1e-6) {
            float tR = dot(vBodyC - cameraPosition, uPolar) / denomR;
            vec3 occ = cameraPosition - vBodyC;
            float bD = dot(occ, D);
            float shellR = uR * uEdge;
            float disc = bD * bD - (dot(occ, occ) - shellR * shellR);
            // 壳远壁（取 +sqrt：内视坠入时近壁在身后，穿越点仍正确遮挡）
            float tX = disc > 0.0 ? -bD + sqrt(disc) : -1.0;
            if (tR > 0.0 && tR < tX) {
              float rr = length(cameraPosition + D * tR - vBodyC);
              if (rr > uRingIn && rr < uRingOut) {
                float uu = (rr - uRingIn) / (uRingOut - uRingIn);
                ringTrans = 1.0 - texture2D(uRingMap, vec2(uu, 0.5)).a;
              }
            }
          }
          gl_FragColor = vec4(uColor * max(g * day, 0.0) * ringTrans, 1.0);
        }`,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
  }

  /* 标记纹理用 16px 小图：几像素的 sprite 采样稀疏，64px 大图的白色亮核
   * 会被完全跳过（峰值只有 ~0.93），小图才能让最小档位的标记保持全亮核心。 */
  function markerTexture() {
    const N = 16;
    const c = document.createElement('canvas');
    c.width = c.height = N;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N * 0.47);
    g.addColorStop(0, 'rgba(255,225,160,1)');
    g.addColorStop(0.25, 'rgba(255,211,127,0.9)');
    g.addColorStop(0.5, 'rgba(255,211,127,0.25)');
    g.addColorStop(1, 'rgba(255,211,127,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(N / 2, N / 2, N * 0.47, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.beginPath(); ctx.arc(N / 2, N / 2, N * 0.09, 0, Math.PI * 2); ctx.fill();
    const tex = new THREE.CanvasTexture(c);
    tex.minFilter = THREE.LinearFilter;      // 禁用 mipmap，避免亮核被 mip 平均压暗
    tex.generateMipmaps = false;
    return tex;
  }

  /* 紧凑亮点纹理：实心亮核 + 窄光晕（远距标记：Cassini / Sun，弱发光小亮点） */
  function dotTexture() {
    const N = 16;
    const c = document.createElement('canvas');
    c.width = c.height = N;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(N / 2, N / 2, 0, N / 2, N / 2, N * 0.47);
    g.addColorStop(0, 'rgba(255,255,255,1)');
    g.addColorStop(0.18, 'rgba(255,240,200,1)');
    g.addColorStop(0.42, 'rgba(255,214,130,0.5)');
    g.addColorStop(1, 'rgba(255,214,130,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(N / 2, N / 2, N * 0.47, 0, Math.PI * 2); ctx.fill();
    const tex = new THREE.CanvasTexture(c);
    tex.minFilter = THREE.LinearFilter;      // 同上：小 sprite 保持亮核清晰
    tex.generateMipmaps = false;
    return tex;
  }

  function loadTex(name, aniso) {
    const url = TEXDATA[name];
    if (!url) return null;
    // 加载页进度（js/loader.js）：纹理解码细条按张计程
    if (window.CassiniLoader) window.CassiniLoader.texStart(name);
    const tex = texLoader().load(url, () => {
      if (window.CassiniLoader) window.CassiniLoader.texDone(name);
    }, undefined, () => {
      // 失败也计程：旧版只接 onLoad，任一张贴图 404/超时会让加载页永久停在 99%
      if (window.CassiniLoader) window.CassiniLoader.texFail(name);
    });
    tex.encoding = THREE.sRGBEncoding;
    if (aniso) tex.anisotropy = aniso;
    return tex;
  }

  /* 大气边缘光（item 5）：菲涅尔边缘光直接注入行星表面材质。
   * 不再使用独立外壳网格——旧外壳是独立 ShaderMaterial 且未含 logdepthbuf
   * chunk，在 logarithmicDepthBuffer 下深度判定与行星表面不一致，会在圆面上
   * 错误叠加出硬边大气罩；并入表面后与表面光照同一管线，昼夜相位天然一致。
   * 可选扩展（NASA Eyes 同款显示效果，参数取自其 app.js AtmosphereComponent）：
   *   sunset { color, intensity } — 晨昏线日落色（地球 (1,.5,0)×1.2）
   *   night  { tex, intensity }   — 夜面城市灯光贴图，按太阳高度角淡入 */
  const BLACK_TEX = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  BLACK_TEX.needsUpdate = true;

  /* _ringShadowF 契约：本函数在 fragment 全局域声明（默认 1.0），土星环影
   * 注入（buildBodies 内，链式于本函数之后）在其 aomap 块中按环 alpha 改写，
   * 供下方 dithering 加色同步遮暗——环影挡住的是整根大气柱，雾带（rim/wash）
   * 在光照管线之后加色，不受 reflectedLight 乘法影响，须显式乘环影因子。
   * 无环影天体（地球/金星/火星/土卫六）恒为 1.0，行为不变。 */
  function applyAtmoRim(mat, def, wrap, haze, tone) {
    const col = (c) => Array.isArray(c) ? new THREE.Color(c[0], c[1], c[2]) : new THREE.Color(c);
    mat.userData.atmoU = {
      uAtmoColor: { value: col(def.color) },
      uAtmoIntensity: { value: def.intensity },
      uAtmoPower: { value: def.power },
      // 昼夜 wrap（cos 单位）：亮弧越过晨昏线 acos(−wrap)−90° 后归零，
      // 按各天体大气厚度/密度逐星设定（def.atmoWrap，缺省 0.15 = 1 atm 基准）
      uAtmoWrap: { value: wrap || 0.15 },
      // limb 掠射雾化标定（def.atmoHaze）：τ = haze×(1/ndv−1)，τ=1 时雾化 63%
      // （ndv=0.5，即盘面 ~87%R 处）。按大气密度/厚度逐星：金星 1.0 / 地球
      // 0.35 / 火星 0.1 / 土星 0.6 / 泰坦 1.6
      uAtmoHaze: { value: haze || 0.6 },
      // 雾化目标色亮度（uAtmoColor × tone 再进 mix）：0.6 全局基准（地球实测
      // 0.92R/盘心 1.17）；气态巨行星云顶反照率高、真实 limb 与盘面同亮，
      // 土星单独提到 0.85（0.6 时实测 limb 只有盘心 64%，用户反馈边缘过暗）
      uHazeTone: { value: tone || 0.6 },
      uSunDirView: { value: new THREE.Vector3(0, 0, 1) },
      uNightMap: { value: def.night ? loadTex(def.night.tex) : BLACK_TEX },
      uNightIntensity: { value: def.night ? def.night.intensity : 0 },
      uSunsetColor: { value: col(def.sunset ? def.sunset.color : 0) },
      uSunsetIntensity: { value: def.sunset ? def.sunset.intensity : 0 },
      uAtmoWash: { value: def.wash || 0 },
    };
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, mat.userData.atmoU);
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>',
          '#include <common>\nvarying vec3 vAtmoN;\nvarying vec3 vAtmoV;')
        .replace('#include <begin_vertex>', `
          #include <begin_vertex>
          vAtmoN = normalize(normalMatrix * normal);
          vec4 atmoMv = modelViewMatrix * vec4(position, 1.0);
          vAtmoV = normalize(-atmoMv.xyz);`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>',
          '#include <common>\nfloat _ringShadowF = 1.0;\nvarying vec3 vAtmoN;\nvarying vec3 vAtmoV;\nuniform vec3 uAtmoColor;\nuniform vec3 uSunDirView;\nuniform float uAtmoIntensity;\nuniform float uAtmoPower;\nuniform float uAtmoWash;\nuniform float uAtmoWrap;\nuniform float uAtmoHaze;\nuniform float uHazeTone;\nuniform sampler2D uNightMap;\nuniform float uNightIntensity;\nuniform vec3 uSunsetColor;\nuniform float uSunsetIntensity;')
        .replace('#include <dithering_fragment>', `
          #include <dithering_fragment>
          {
            vec3 N = normalize(vAtmoN), V = normalize(vAtmoV);
            vec3 S = normalize(uSunDirView);
            float nds = dot(N, S);
            float ndv = clamp(dot(N, V), 0.0, 1.0);
            float rim = pow(1.0 - ndv, uAtmoPower);
            // 晨昏调制（20261008c 修正）：大气亮度峰在晨昏线——掠射时穿过大气
            // 的路径最长、散射最强（真实土星/泰坦新月照的亮边弧），不能在晨昏线
            // 归零（20261008b 的 smoothstep(0,…) 把暮光弧压灭，用户反馈边缘过暗）。
            // 夜侧越过 ~wrap/2 后归零（土星 ~7°、泰坦 ~13°），不留夜侧雾晕；
            // 昼侧在 +0.4w 处即满幅。地表本体（贴图 Lambert）仍由光照自然变暗，
            // 这里只调大气分层（rim/wash/雾纱）——夜侧干净与暮光弧兼得
            float day = smoothstep(-uAtmoWrap * 0.5, uAtmoWrap * 0.4 + 0.02, nds);
            // 夜侧尾巴物理衰减（20261010k）：smoothstep 线性尾在 wrap=0.26 时把
            // haze 混色（目标 cream×tone1.5）拖到 −0.13 nds 深处、越靠 limb 越厚
            // （τ∝1/ndv），相位 ~83–105° 视角下夜侧出现 40px+ 亮楔（实测楔区
            // base 64.7 vs 关大气 22.8，haze 占 33/42）。真实暮光弧是贴晨昏线的
            // 细弧——太阳落后高层散射亮度指数衰减。exp 项在 nds≥0 恒为 1（昼侧
            // 与晨昏线峰值逐位不动，20261008c 亮边弧保留），nds=−w/2 处 ×0.05。
            day *= exp(min(nds, 0.0) * 6.0 / max(uAtmoWrap, 1e-3));
            // 夜面城市灯光：越过晨昏线（法线背向太阳）淡入
            float nightF = 1.0 - smoothstep(-0.14, 0.06, nds);
            gl_FragColor.rgb += texture2D(uNightMap, vUv).rgb * (uNightIntensity * nightF);
            // 边缘光昼侧着大气色，晨昏线附近混入日落色
            float sunset = uSunsetIntensity * pow(clamp(1.0 - abs(nds), 0.0, 1.0), 3.5);
            vec3 atmo = mix(uAtmoColor, uSunsetColor, clamp(sunset, 0.0, 1.0));
            // limb 掠射雾化：视线越贴行星边缘，穿过大气层的柱长越厚——平面平行
            // 近似柱长 ∝ 1/ndv（真实球面为 Chapman 函数，limb 处更厚，此处取
            // 下限观感）。指数雾化把盘面贴图向大气色过渡：ndv=1（盘心）τ=0 贴图
            // 原样；ndv→0（limb）τ→∞ 贴图完全让位于大气——贴图与大气在边缘
            // 无缝交接，不再出现「贴图一直顶到轮廓 + 外挂光晕」的断层感。
            // uAtmoHaze 按大气密度/厚度逐星标定（金星 1.0 / 地球 0.35 / 火星
            // 0.1 / 土星 0.6 / 泰坦 1.6）；下限 0.02 防掠射除除零爆 exp
            float tau = uAtmoHaze * (1.0 / max(ndv, 0.02) - 1.0);
            // 昼侧才雾化（夜侧无散射源）；雾柱同受环影遮挡（rsF，见下）
            float haze = (1.0 - exp(-tau)) * day;
            // 环影×晨昏线衔接（20261010a）：大气柱不完全被环影遮挡——霾柱向上
            // 延伸到影高之上（环厚 km 级 vs 大气标高百 km，柱上部仍被照亮）；
            // 且近晨昏线处掠射光路不穿环面，抑制应随直射光强度淡出。无此软化时
            // 影带对比度保持满幅直到 day→0 突然消失，与夜侧形成硬切（用户截图
            // 的衔接痕）。柱内保留 45%，晨昏线 ±0.35 nds 内淡出到不抑制
            float rsF = mix(1.0, mix(1.0, _ringShadowF, 0.55), smoothstep(0.0, 0.35, nds));
            // 雾化目标色压暗（uHazeTone，逐星）：大气柱散射进视线的亮度与地表
            // 同量级——uAtmoColor 含 HDR 分量（地球蓝通道 1.5），不压暗会把
            // 过渡带抬成比地表还亮的白墙（实测 0.92R/盘心 = 1.47×）；0.4 把
            // 土星 limb 压到盘心 47%（过暗）。逐星 tone：地球 0.6 / 土星 1.5
            // 入射光调制（20261010k）：散射亮度必须随入射光衰减——真实新月照的
            // 角尖（limb∧terminator，a→0）是渐暗收细的，而 haze 混色目标恒为
            // cream×tone1.5，a≈0.2–0.4 的近晨昏线 limb 被抬到比日面盘心还亮
            // （实测 ~230），相位 ~83–105° 视角读作「亮楔」（楔区 64.7 vs 无大气
            // 22.8，haze 占 33/42）。litW=a^0.65：subsolar limb（a≈1）逐位不动
            // （tone 标定基准），晨昏线 limb 弧降至 ~45% 仍有可见亮弧（20261008c
            // 保留），角尖自然收细。指数 0.65 与直射包络 f=a^1.2 同族（散射∝光照）。
            float litW = pow(clamp(nds, 0.0, 1.0), 0.65);
            gl_FragColor.rgb = mix(gl_FragColor.rgb, atmo * uHazeTone * rsF * litW, haze);
            // rim/wash 独立加色（曾乘 (1−haze) 求能量守恒——实测把土星 limb
            // 压暗到 0.47×盘心，用户反馈边缘过暗；菲涅尔 rim 本就是 limb 专属
            // 项，与雾化分层表达不同散射路径，不重复抑制，仅靠 uHazeTone 控总亮）
            gl_FragColor.rgb += atmo * ((rim * uAtmoIntensity + uAtmoWash) * day)
              * rsF * litW;
          }`);
    };
    mat.customProgramCacheKey = () => 'atmo-rim';
  }

  /* 行星侧材质「忽略平行光」：飞船自阴影的平行光只应作用于飞船本体——
   * 该光方向按飞船-太阳连线设定，在行星处并不指向太阳，须在行星/云层/环
   * 材质内将平行光直射贡献归零（点光不受影响）。注意 onBeforeCompile 拿到
   * 的是未展开 #include 的原始模板——光循环体在 lights_fragment_begin
   * chunk 内部，直接替换 light-info 语句是静默 no-op；故加载期从
   * ShaderChunk 取 chunk 全文注入归零语句，编译时整体替换 include 指令
   * （lib vendored r147，锚点串唯一）。普通模式平行光 intensity=0 双保险。
   * tag 用于区分补丁链变体（onBeforeCompile 闭包的 toString 无法区分捕获
   * 的 prev，缺失会导致 program 缓存错配）。 */
  const LF_BEGIN_NODIR = (() => {
    const chunk = THREE.ShaderChunk.lights_fragment_begin;
    const out = chunk.replace(
      'getDirectionalLightInfo( directionalLight, geometry, directLight );',
      'getDirectionalLightInfo( directionalLight, geometry, directLight );\n\t\t\tdirectLight.color = vec3( 0.0 );');
    if (out === chunk) console.warn('excludeDirLight: lights_fragment_begin 锚点未命中');
    return out;
  })();

  function excludeDirLight(mat, tag) {
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, r) => {
      if (prevCompile) prevCompile(shader, r);
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_begin>', LF_BEGIN_NODIR);
    };
    const prevKey = mat.customProgramCacheKey;
    mat.customProgramCacheKey = () =>
      (prevKey ? prevKey.call(mat) : '') + '+nodir' + (tag || '');
  }

  /* 高光软肩（item 1「Tone mapping」的定向实现）：行星表面/云层/环的直射亮面
   * 在 SUN_INTENSITY=2.075 下 HDR 到 ~1.45–1.9，8-bit 输出硬削顶成白板
   * （实测 WebKit：木星向阳面 11–16% 像素 min(rgb)≥250、土星亮区 43–58% 压平
   * 在 240–252；bloom 开/关逐位一致，与 bloom 无关——`tools/debug_overexp.js`）。
   * 在 sRGB 编码之后（显示空间）注入高光软肩：膝点 0.78 以上指数压缩、渐近
   * 1.0——削顶区恢复层次、亮面从「炽白」回落到「明亮」；暗部/中间调（显示值
   * ≤0.78）逐位不变。**两模式全局生效**（2026-10-05 用户确认：普通模式同样
   * 过曝，「保持和打开真实光照时一样」——削顶是数据丢失，归 bug 修复类，不随
   * 模式门控）。注入点选 dithering_fragment 锚点：
   * 对带大气 rim 的材质，prev 已消费该锚点但其模板内仍含 include 指令，replace
   * 仍命中且位于 rim 块之前——rim 的加色不参与压肩（大气辉光本属加色语义）。
   * tag 防 program 缓存错配（同 excludeDirLight 契约）。 */
  const shoulderMats = [];
  /* —— HDR 自适应曝光（设置开关，与软肩共用注入点/材质集）——
   * 开启（uHdrOn>0.5）时接管显示变换：显示空间先乘 uExposure（updateRender
   * 逐帧按「视野内容亮度估计」自动调节，模拟人眼/相机自适应），再过 ACES
   * 拟合曲线（Narkowicz 每通道近似）压回 [0,1]——亮部获得滚降层次、暗部随
   * 曝光抬升。关闭时走原软肩分支（膝点 0.78 削顶修复），逐位回退。uniform
   * 切换无重编译（同 uEclipse 契约）。
   * 作用面 = 软肩材质集：行星/卫星表面 + 云层 + 环（applySoftShoulder 调用点）；
   * 大气 rim/wash 与 bloom 光晕的加色在本块之后叠画，不参与曝光（加色语义，
   * 与 rim 不参与压肩同一契约）；太阳盘面材质不参与——日面恒为显示上限，
   * 曝光下调时周围景物压暗、日面不动（HDR 语义：看向太阳时其余景物正确
   * 变暗，而非全屏泛白）。飞船模型材质经 CassiniModel.setHdrUniforms 绑定
   * 同一组 uniform（掩食特写时船体随曝光抬升，item 7 残差环照由此可辨）。
   * 亮度估计与目标均衡点见 updateHdrExposure 注释。 */
  const hdrU = {
    uHdrOn: { value: 0 },
    uExposure: { value: 1 },
  };
  /* 真 HDR 管线标定（可经 CassiniScene.hdrCfg 运行时调整/探针标定）。
   * 2026-10-06 重标（测光链单像素 bug 修复 + 银河带调暗 8× 后的均衡重建）：
   * 10 场景 64² 测光统计实测（.workbuddy/tools/probe_lumstats.js）表明
   * 「掩食夜面 ≈ 天空背景 ≈ 逐像素地板（0.0022）」——纯光度学无法区分
   * 「该抬升的夜面」与「不该抬升的空天」，故测光采用**中心加权**（摄影标准）：
   * meter = 0.5×全幅均值 + 0.5×中心 50% 均值；曝光 = key / max(meter, anchor)。
   * key = 0.074 —— 均衡点：土星/地球/土卫六昼面特写 → E 0.9~1.3；掩食
   *   （meter 0.027）→ 2.7（夜面 + 环背散射抬升，用户核心诉求「夜面有感」）；
   * anchor = 0.046 —— 暗景锚点：meter 低于此视为「深空为主视角」，增益封顶
   *   E≈1.6——远距小天体/空天/飞船特写不被黑色背景推到 max（4.0）而吹爆
   *   辉光壳与大气 wash（「太阳/大气/飞船环境光异常」的根因之一）；
   * keyA/anchorA —— 解析回退路径（无浮点 RT，WebKit 内嵌预览）同构标定：
   *   解析模型无环/无中心权重（粗模型），常数独立标定使两路径同视角 E 同量级；
   * lumFloor = 0.0022 —— 深空地板（测光 shader 逐像素下限，链内保留）；
   * clamp [0.6, 4.0] / τ=0.5s；ev —— 手动补偿（±2 EV，合成 shader 乘 2^ev）；
   * star = 0.006 —— 星光环境底强度（仅真实光照+HDR 生效）。 */
  const hdrCfg = {     key: 0.074, anchor: 0.046,       // 帧测光兜底（聚焦目标不存在时，实践几乎不可达）
    keyS: 0.35, anchorS: 0.22,       // 聚焦盒实测（RT）：probe_subject 标定。
                                        // anchorS 0.13→0.22（20261009b）：与解析路径
                                        // anchorAS 对齐——旧值使残月/背光视角盒均值
                                        // 被黑空稀释后（lumS≈0.17）E 顶格 2.69，残月
                                        // 与环亮弧整体吹爆成无衰减白块（用户复报的
                                        // 「光晕一块」「色彩失真」主因，rt_norm_a 复现）
    keyA: 0.017, anchorA: 0.011,
    keyAS: 0.35, anchorAS: 0.22,        // 解析相位模型：lit 盘面 0.35→E 1.0；
                                        // anchor 0.22 → 暗面/掩食封顶 E≈1.6（与 RT 一致）
    lumFloor: 0.0022, min: 0.6, max: 4.0, tau: 0.5, ev: 0, star: 0.006,
    /* meterStride —— 测光 readback 间隔帧数（默认 2 = 隔帧）。
     * glReadPixels 是同步点，会强制 GPU 进程 flush 等待；HDR(RT) 是唯一每帧做
     * readback 的路径。**诊断杠杆**：出现黑块时在控制台执行
     *     CassiniScene.hdrCfg.meterStride = 8
     * 若黑块频率随之明显下降/消失 → 触发源就是这次 readback（把它改大或改异步
     * 即成正式修法）；若毫无变化 → readback 无关，问题在呈现/合成层。
     * 调大不影响观感（曝光本就走 τ=0.5s 指数平滑），只是适应变慢。 */
    meterStride: 2,
    /* forceD24 —— 强制给 RT 挂 D24 DepthTexture（20261129 起默认按 GPU 家族门控：
     * 只有 Adreno/Mali 等严格执行 D16 的移动 GPU 才挂，桌面用普通 renderbuffer）。
     * 改这项后需触发一次后处理链重建才生效：
     *     CassiniScene.setHdrSafeMode(CassiniScene.hdrSafeMode)
     * 桌面出现特写 z-fight 时用它做 A/B。 */
    forceD24: false,
    nightFill: 1.0,                     // 夜面星光底补偿——用户裁决「暗面云层不要提亮」，恒 1 关闭
    bloomT: 0.8, bloomT2: 0.92, bloomG: 0.55 };  // 过亮提取阈值（RT 线性域/回退 canvas sRGB 域）与增益。
                                        // bloomT2 0.85→0.92：旧值作用在 canvas 域（≈线性 0.69），
                                        // 土星昼面盘面 240+ 整面被提取进 bloom——「白蛋」+「光晕一块」根因
  /* 20261129c：诊断开关一律走 URL（内嵌预览里开控制台不方便）。全部默认关闭、
   * 互不干扰，可叠加：
   *   ?safe=1   HDR 安全模式（不建全分辨率 16F rtScene，走材质注入回退链）
   *   ?d24=1    强制给 RT 挂 D24 DepthTexture（P1 设备门控的反面）
   *   ?hds=0.5  rtScene 分辨率缩放 0.25~1（体积/显存/tile 压力诊断）
   *   ?noaa=1   关画布 MSAA（在 init 读）
   * 三个与「黑块在哪一层」正交：safe 跳 rtScene、hds 缩 rtScene、d24 换深度格式。 */
  const _URLQ = (() => { try { return new URLSearchParams(location.search); } catch (e) { return null; } })();
  const _URLFlag = (k) => !!(_URLQ && _URLQ.get(k) === '1');
  const HDS = (() => {   // rtScene 分辨率缩放（默认 1）
    const v = _URLQ ? parseFloat(_URLQ.get('hds')) : NaN;
    return (v >= 0.25 && v <= 1) ? v : 1;
  })();
  const _sceneW = (w) => Math.max(1, Math.round(w * HDS));
  const LUM_FLOOR = hdrCfg.lumFloor;   // 测光 shader 模板引用（声明序须在此之前）
  /* 帧间状态：hdrEnabled=用户开关；hdrPathOn=上一帧 HDR RT 管线是否激活
   * （renderPost 写，本帧 updateRender 读——1 帧延迟，测光标准做法）；
   * hdrLum=上一帧实测平均亮度（线性，测光链 1×1 readback，-1=尚无读数）。 */
  let hdrEnabled = false, hdrPathOn = false, hdrLum = -1, hdrLumS = -1, hdrLastNow = 0;
  /* HDR 安全模式（setHdrSafeMode）：不建全分辨率 16F rtScene，HDR 改走
   * 「材质注入直绘 + 画布副本提取泛光」回退链（与 WebKit 同一条已验证路径）。
   * 用于规避个别驱动上 16F + D24 深度纹理 RT 整块归零 → 屏幕矩形黑洞。 */
  let hdrSafeMode = _URLFlag('safe');   // ?safe=1 直接进安全模式（诊断用）
  const _lumBuf = new Float32Array(4);          // （保留：兼容旧探针）
  const _lumBuf64 = new Float32Array(64 * 64 * 4);   // 测光 64² readback（16KB，隔帧）
  let glLostCount = 0;   // WebGL 上下文丢失次数（HUD ⚠ / 调试探针；见 init 的 lost 监听）
  /* 聚焦天体测光盒（updateHdrSubject 每帧投影写入，renderPost 采样读）：
   * u0/u1/v0/v1 = 64² 测光图上的盒（GL uv，v=1 画面顶）；big = 角半径 ≥6px
   *（亚像素目标——远距太阳等——64² 图采样不到，走解析相位模型）；
   * lit = 聚焦天体受照比（Lambert 相位），驱动夜面星光底补偿。 */
  const _hdrSubject = { on: false, u0: 0, u1: 0, v0: 0, v1: 0, big: false, lit: 1 };
  const _copyPos = new THREE.Vector2(0, 0);     // copyFramebufferToTexture 源点
  let starAmb = null, sunMat = null, sunMatBase = null;
  let starMat = null;   // 星点材质（HDR 管线亮度杠杆，见 updateHdrExposure）
  /* 两个注入块（2026-10-06 拆分）：
   * SHOULDER_NORM —— 普通模式软肩（削顶修复），恒锚 dithering 前；
   *   大气 rim/wash 加色不参与压肩（原契约不变）。
   * HDR_EXPO —— HDR 曝光+ACES。无大气材质锚 dithering 前（原位）；带大气
   *   材质（地球/金星/火星/土卫六 surfMat）改锚在 applyAtmoRim 的 wash 加色
   *   块之后——旧插法使 wash/rim/夜灯 逃逸曝光与色调映射，回退路径远观行星
   *   亮面被 wash 叠加推过 255（RT 管线全画面统一色调映射无此问题，2026-10-06
   *   用户报「视角小的时候过曝」）。运行时探测大气块尾串选锚，注册顺序
   *   （applyAtmoRim 先于本函数）保证探测时文本已在。 */
  const SHOULDER_NORM = `
          {
            float _m = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
            if (uShoulder > 0.5 && _m > 0.78) {
              float _f = 0.78 + 0.22 * (1.0 - exp(-(_m - 0.78) / 0.22));
              gl_FragColor.rgb *= _f / _m;
            }
          }`;
  /* 亮度保持 ACES + 抖动（回退路径注入共用体，20261008e）：旧逐通道实现在暗部
   * 把通道比例撕碎——土星暗面 (168,166,29) 霓虹绿 / (101,26,30) 暗红（用户截图
   * 取证），RT 合成侧 20261007l 已改 luma 缩放、回退侧漏改。抖动 /255 治暗部
   * 8-bit 色带。两块作用域均为 sRGB 编码域（dithering 锚在 encodings 之后）——
   * 域虽「错」但自 20261006f 起常数按此域标定，保持契约不改域。 */
  const HDR_LUMA = `
            vec3 _c = gl_FragColor.rgb * uExposure;
            float _l = dot(_c, vec3( 0.2126, 0.7152, 0.0722 ));
            float _t = clamp((_l * (2.51 * _l + 0.03)) / (_l * (2.43 * _l + 0.59) + 0.14), 0.0, 1.0);
            vec3 _tm = _c * (_t / max(_l, 1e-4));
            float _n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
            gl_FragColor.rgb = clamp(_tm, 0.0, 1.0) + (_n - 0.5) / 255.0;`;
  const HDR_EXPO = `
          {
            if (uHdrOn > 0.5) {${HDR_LUMA}
            }
          }`;
  const SHOULDER_GLSL = `
          {
            if (uHdrOn > 0.5) {${HDR_LUMA}
            } else {
              float _m = max(gl_FragColor.r, max(gl_FragColor.g, gl_FragColor.b));
              if (uShoulder > 0.5 && _m > 0.78) {
                float _f = 0.78 + 0.22 * (1.0 - exp(-(_m - 0.78) / 0.22));
                gl_FragColor.rgb *= _f / _m;
              }
            }
          }`;
  function applySoftShoulder(mat, tag) {
    if (!mat.userData.shoulderU) mat.userData.shoulderU = { value: 1 };
    shoulderMats.push(mat.userData.shoulderU);
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, r) => {
      if (prevCompile) prevCompile(shader, r);
      shader.uniforms.uShoulder = mat.userData.shoulderU;
      shader.uniforms.uHdrOn = hdrU.uHdrOn;
      shader.uniforms.uExposure = hdrU.uExposure;
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uShoulder;\nuniform float uHdrOn;\nuniform float uExposure;');
      /* 大气 wash 块尾串（applyAtmoRim 模板内唯一）：SHOULDER_NORM 仍在
       * dithering 前（rim 不参与压肩契约不变），HDR_EXPO 插到 wash 块后 */
      const A_TAIL = 'uAtmoWash) * day) * _ringShadowF;';
      const fs0 = shader.fragmentShader
        .replace('#include <dithering_fragment>', SHOULDER_NORM + '\n#include <dithering_fragment>');
      const i0 = fs0.indexOf(A_TAIL);
      if (i0 >= 0) {
        const j0 = fs0.indexOf('}', i0 + A_TAIL.length);
        if (j0 >= 0) {
          shader.fragmentShader = fs0.slice(0, j0 + 1) + '\n' + HDR_EXPO + fs0.slice(j0 + 1);
          return;
        }
      }
      shader.fragmentShader = fs0.replace(SHOULDER_NORM + '\n#include <dithering_fragment>', SHOULDER_GLSL + '\n#include <dithering_fragment>');
    };
    const prevKey = mat.customProgramCacheKey;
    mat.customProgramCacheKey = () =>
      (prevKey ? prevKey.call(mat) : '') + '+shoulder' + (tag || '');
  }

  /* —— 晨昏线半影（item 6，仅真实光照）——
   * 物理图像：行星表面照度 = cos(入射角) × 日面可见比例。有限日面（角半径
   * θs，行星处 ~1e-3 rad）只让明暗界线在 |dotNL| ≲ θs 内再模糊一点，而
   * Lambert 余弦坡本身横跨 90° 入射弧——dotNL 0→0.35 的暗尾（感知上的暮色
   * 漫泛区）才是「晨昏线发糊」的主因。本项给太阳点光直射乘日面可见因子
   * P = smoothstep(-uPenW, uPenW, dotNL)：dotNL > uPenW 区域逐位不变，
   * < -uPenW 严格归零，中间暗尾平滑截断 → 明暗界线贴紧几何晨昏线。
   * uPenW 取 0.35（实测标定，见 .workbuddy/tools/probe_terminator.js）：
   * 物理 θs（行星处 7e-4 ~ 4.7e-3 rad）远小于 8-bit 可辨阈——按真值实现带宽
   * < 0.1 px，A/B 截图逐位零差（且亚像素硬边反而引发着色闪烁，MSAA 只平滑
   * 几何边、不平滑着色渐变）；0.35 时暮色带（dotNL 0.05~0.35）压深 10~16%、
   * 亮缘（>0.5）逐位不变，晨昏线明暗界线明显贴紧几何晨昏线。风格化宽度，
   * 近似真实影像中「暗部 S 曲线 + 地表散射吃掉暮色」的观感；不做逐日距
   * 解算（各行星 θs 全部远低于下限）。
   * 门禁（20261010h 双路径）：大气天体 uPenMode=1 → 直射乘真实包络压暗
   * f=pow(a,1.2)（20261010j 显示域线性律，见下），双模式一致；
   * airless uPenMode=0 → 原 smoothstep(-PEN_W,PEN_W) 半影仅真实光照启用
   * （uPenOn，updateRender 逐帧刷新；普通模式 mix 回 1.0 逐位回退）。
   * 注入：链在 excludeDirLight 之后（行星直射只剩太阳点光），此时 fragment
   * 内 '#include <lights_fragment_begin>' 已被 prev 展开为 LF_BEGIN_NODIR
   * 全文——直接以该文本串为锚替换为附加半影行的 LF_BEGIN_PEN；仅点光块
   * 乘因子（平行光块在行星材质内已归零）。tag 同 excludeDirLight 契约
   * （program 缓存防错配）。作用对象 = 全部非 emissive 天体（行星+卫星）
   * 表面与云层；环材质着色含自身晨昏语义、大气 rim/wash 自带 smoothstep
   * 昼夜权重，均不参与。 */
  const PEN_W = 0.35;
  /* 20261010j：大气天体包络改「显示域线性律」f = pow(a, 1.2)（a=dotNL，直射
   * total = a·f = a^2.2 经 sRGB γ2.2 编码后显示亮度 ≈ a——精确线性）。依据：
   * 下载 PIA05425 原图（相位 95°，红光，图注 image scale 299 km/px → R_saturn
   * = 201.6 px，与环跨距反推 R≈201 双重印证）逐点测量真实晨昏剖面：a=0.8/0.6/
   * 0.4/0.2/0.1 处显示亮度 0.66/0.49/0.38/0.17/0.03 ≈ 线性律（D≈a），且噪声底
   * 落在几何晨昏线上——20261010h 注释的「几何晨昏线前 ~0.3R 即落入噪声底」
   * 系盘心测错（环污染拟合得 R≈164，错 R 会把噪声点误推到晨昏线前 0.37R，
   * 本轮首次拟合以同法翻车复现该错误）。「自 limb 起近线性递减」的原拟合描述
   * 本身正确，但旧实现 f=mix(1,a²,smoothstep(0.55,0.15,a)) 保留 a>0.55 的
   * Lambert 平台、再入 a³ 陡崖——「亮平台+陡崖」在贴环面视角（phi≈1.54，用户
   * 截图）读作「上下亮（轮廓 rim 亮弧）中间暗（盘中部裸露陡崖）」的暗楔；
   * 真实影像无平台，亮弦中段最宽（D 形）、向晨昏线平滑变暗。线性律同时修复：
   * ① 楔块消失（显示亮区边缘 a≈0.15，中段 pinching 与真实一致）；
   * ② 20261010h 的原始诉求（Lambert 中段 sRGB 膨胀「亮盘+硬边」）仍被抑制
   *   （a=0.7 显示 0.7 而非 Lambert 的 0.9）；
   * ③ subsolar（a≈1）f≈1 逐位不动，rim/wash/环影/凌日各链不变。
   * 遗留校准点：PIA05425 为相位 95° 红光 + 轻度对比增强 JPEG，a<0.15 段实测
   * 比线性律更陡（D(0.1)=0.03）；渲染含 wash/ambient 底亮，末端形态由二者
   * 共同决定，未单独追加陡降项。无大气天体保持原 smoothstep 半影（真实光照）/
   * 逐位回退（普通模式），uPenMode 门控。 */
  const LF_BEGIN_PEN = (() => {
    const out = LF_BEGIN_NODIR.replace(
      'getPointLightInfo( pointLight, geometry, directLight );',
      'getPointLightInfo( pointLight, geometry, directLight );\n\t\t\t{ float _pd = dot( geometry.normal, directLight.direction ); float _pa = max( _pd, 0.0 ); float _fA = pow( _pa, 1.2 ); float _fL = smoothstep( - uPenW, uPenW, _pd ); directLight.color *= uPenMode > 0.5 ? _fA : mix( 1.0, _fL, uPenOn ); }');
    if (out === LF_BEGIN_NODIR) console.warn('applyPenumbra: point light 锚点未命中');
    return out;
  })();
  function applyPenumbra(mat, tag, penU) {
    if (!penU) penU = {
      uPenOn: { value: realisticOn ? 1 : 0 },
      uPenW: { value: PEN_W },
      uPenMode: { value: 0 },
    };
    mat.userData.penU = penU;
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, r) => {
      if (prevCompile) prevCompile(shader, r);
      const fs = shader.fragmentShader.replace(LF_BEGIN_NODIR, LF_BEGIN_PEN);
      if (fs === shader.fragmentShader) console.warn('applyPenumbra: LF_BEGIN_NODIR 锚点未命中', tag);
      shader.uniforms.uPenOn = penU.uPenOn;
      shader.uniforms.uPenW = penU.uPenW;
      shader.uniforms.uPenMode = penU.uPenMode;
      shader.fragmentShader = 'uniform float uPenOn;\nuniform float uPenW;\nuniform float uPenMode;\n' + fs;
    };
    const prevKey = mat.customProgramCacheKey;
    mat.customProgramCacheKey = () =>
      (prevKey ? prevKey.call(mat) : '') + '+pen' + (tag || '');
  }

  /* —— 卫星凌日投影（item 3）——
   * 卫星经过太阳与行星之间时，在母行星表面/云层投下影斑：逐片元对「片元→太阳」
   * 射线做与每颗卫星（正球近似，半径 = 赤道半径）的最近距判定，命中则本影遮挡
   * 直射光。球-球解析：toS = satPos − vWPos，t = dot(toS, ld)（须 0 < t < distS，
   * 卫星位于片元与太阳之间），最近距 d = |toS − ld·t|。本影/半影半径逐帧按物理
   * 几何计算（updateRender 填 uSatUm/uSatPm）：太阳角半径 θs = R☉/日卫距，影平面
   * 距卫星 L（卫星→行星心沿影轴投影）→ 本影 r_u = R_m − L·θs、半影外缘
   * r_p = R_m + L·θs。titan 凌日土星实测几何：r_u ≈ 1980 km ≈ 0.77R_m（比卫星
   * 本体小）、半影环宽 2Lθs ≈ 1190 km——旧版固定 0.96–1.06R 既高估本影又把半影
   * 压窄 ~5 倍（旧注释把带宽错推成 ∝R_m，实际 ∝L）。本影不乘零：uShFloor =
   * SAT_SH_FLOOR 残余直射，近似真实「环反照光 + 大气侧向散射」底亮（Cassini 影像
   * 影斑中心约为周围云顶的 10–25%，云纹可辨）。r_u ≤ 0 为伪本影（环食，中心
   * 实际仍亮），钳 0.12R 保底——环食亮度偏暗，已知近似。作用对象 =
   * reflectedLight.directDiffuse：
   * excludeDirLight 后行星直射只剩太阳点光（ambient 走 indirectDiffuse 不受影响；
   * 注入点 aomap_fragment 之后，与土星环影补丁串联时两者均为 directDiffuse 乘法，
   * 交换律下顺序无关）。坐标系：全场景浮动原点——vWPos（modelMatrix 变换）与
   * 卫星 group.position 同为场景系，太阳 = −camWorld，相对量一致（updateRender
   * 「卫星凌日投影 uniform」段逐帧更新）。门禁：属「效果」，uSatShade 仅真实光照
   * 置 1/0（uForwS 同款，realisticOn 初始化兜底）。已知近似：dithering 阶的大气
   * rim/wash 加色不乘影因子（环影的 _ringShadowF 契约未扩展）——影斑位于盘面
   * 内部、rim 趋零，wash 为均匀薄雾，误差远低于感知阈。varying vWPos：土星环影
   * 补丁已注入同名 varying（同款 modelMatrix·position 赋值）时直接复用，防重复
   * 声明编译错误。tag 同 excludeDirLight 契约（program 缓存防错配）。 */
  const SAT_MAX = 8;
  // 本影残余亮度（真实光照下）：环反照光 + 大气侧向散射的底亮近似，Cassini
  // 影像实测影斑中心 ≈ 周围云顶的 10–25%
  const SAT_SH_FLOOR = 0.15;
  const _satAx = new THREE.Vector3();
  const _satRel = new THREE.Vector3();
  function applySatTransit(mat, tag) {
    const satU = {
      uSunPos: { value: new THREE.Vector3() },
      uSatPos: { value: Array.from({ length: SAT_MAX }, () => new THREE.Vector3()) },
      uSatR: { value: new Float32Array(SAT_MAX) },
      uSatUm: { value: new Float32Array(SAT_MAX) },
      uSatPm: { value: new Float32Array(SAT_MAX) },
      uSatN: { value: 0 },
      uSatShade: { value: realisticOn ? 1 : 0 },
      uShFloor: { value: SAT_SH_FLOOR },
    };
    mat.userData.satU = satU;
    const prevCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, r) => {
      if (prevCompile) prevCompile(shader, r);
      Object.assign(shader.uniforms, satU);
      const reuseVWPos = shader.fragmentShader.includes('varying vec3 vWPos');
      // uSunPos / vWPos 可能已被链上前序补丁声明（土星环影前缀注入同名 uniform /
      // varying，语义一致——太阳场景系位置、modelMatrix·position 片元世界位），
      // 条件防重定义编译错误
      const reuseSunU = shader.fragmentShader.includes('uniform vec3 uSunPos');
      if (!reuseVWPos) {
        shader.vertexShader = 'varying vec3 vWPos;\n' + shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n vWPos = (modelMatrix * vec4(position, 1.0)).xyz;');
      }
      shader.fragmentShader =
        (reuseSunU ? '' : 'uniform vec3 uSunPos;\n') +
        'uniform vec3 uSatPos[' + SAT_MAX + '];\nuniform float uSatR[' + SAT_MAX + '];\nuniform float uSatUm[' + SAT_MAX + '];\nuniform float uSatPm[' + SAT_MAX + '];\nuniform int uSatN;\nuniform float uSatShade;\nuniform float uShFloor;\n' +
        (reuseVWPos ? '' : 'varying vec3 vWPos;\n') +
        shader.fragmentShader.replace('#include <aomap_fragment>', `#include <aomap_fragment>
        {
          if (uSatShade > 0.5 && uSatN > 0) {
            vec3 _sd = uSunPos - vWPos;
            float _ds = length(_sd);
            vec3 _ld = _sd / _ds;
            float _sh = 1.0;
            for (int i = 0; i < ${SAT_MAX}; i++) {
              if (i >= uSatN) break;
              vec3 _to = uSatPos[i] - vWPos;
              float _t = dot(_to, _ld);
              if (_t > 0.0 && _t < _ds) {
                float _d = length(_to - _ld * _t);
                _sh = min(_sh, mix(uShFloor, 1.0, smoothstep(uSatUm[i], uSatPm[i], _d)));
              }
            }
            reflectedLight.directDiffuse *= _sh;
          }
        }`);
    };
    const prevKey = mat.customProgramCacheKey;
    mat.customProgramCacheKey = () =>
      (prevKey ? prevKey.call(mat) : '') + '+sattransit' + (tag || '');
  }

  /* —— 轨迹线解析环遮挡（轨迹 vs 土星环显示层级）——
   * 环材质 depthWrite 必须关（开深度会在透明环片段上剔黑大气辉光壳，
   * 见 buildRingSystem 注释），因此轨迹线的深度测试对环无效——加色轨迹线
   * 画在环后面仍全亮透出，视觉上线「压在环上面」（Grand Finale 密集金线
   * 叠满环面，2026-10-05 用户报告）。
   * 修复走辉光壳 ringTrans 同款解析法：线 fragment 对「相机→片元」射线与
   * 各环平面求交，穿越点比片元更近且落在环带内时按环径向 alpha 衰减——
   * α=0 不影响、半透明按比例透光，二值深度缺陷不存在。全部轨迹线材质
   * （行星/卫星轨道线、主尾迹、已飞尾迹、Huygens 三尾、SOI 窗口线）统一
   * 注入；配套把线对象 renderOrder 提到环（0）之后：保证环先画、线后画，
   * 衰减只来自本注入（否则环若后绘会按 alpha 再压一次， behind 线双重变暗、
   * in-front 线被误压）。
   * 共享 uniforms（ringOccU）由 buildRingSystem 静态填充内外半径/贴图，
   * updateRender 逐帧填行星心（相机相对系）与极轴；无环行星不占槽。 */
  const RINGOCC_MAX = 4;
  const ringOccU = {
    uROccC: { value: Array.from({ length: RINGOCC_MAX }, () => new THREE.Vector3()) },
    uROccN: { value: Array.from({ length: RINGOCC_MAX }, () => new THREE.Vector3()) },
    uROccIn: { value: new Float32Array(RINGOCC_MAX) },
    uROccOut: { value: new Float32Array(RINGOCC_MAX) },
    uROccM0: { value: BLACK_TEX }, uROccM1: { value: BLACK_TEX },
    uROccM2: { value: BLACK_TEX }, uROccM3: { value: BLACK_TEX },
    uROccCnt: { value: 0 },
  };
  const ringOccList = [];   // { entry, slot }——updateRender 逐帧刷新 C/N
  function applyLineRingOcc(mat) {
    const prev = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, renderer) => {
      if (prev) prev(shader, renderer);
      Object.assign(shader.uniforms, ringOccU);
      const reuseVWPos = shader.vertexShader.includes('varying vec3 vWPos');
      if (!reuseVWPos) {
        shader.vertexShader = 'varying vec3 vWPos;\n' + shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n vWPos = (modelMatrix * vec4(position, 1.0)).xyz;');
      }
      shader.fragmentShader =
        'uniform vec3 uROccC[' + RINGOCC_MAX + '];\nuniform vec3 uROccN[' + RINGOCC_MAX + '];\n' +
        'uniform float uROccIn[' + RINGOCC_MAX + '];\nuniform float uROccOut[' + RINGOCC_MAX + '];\n' +
        'uniform sampler2D uROccM0;\nuniform sampler2D uROccM1;\nuniform sampler2D uROccM2;\nuniform sampler2D uROccM3;\nuniform int uROccCnt;\n' +
        (reuseVWPos ? '' : 'varying vec3 vWPos;\n') +
        shader.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
        {
          vec3 _rd = vWPos - cameraPosition;
          float _len = length(_rd);
          if (_len > 1e-9) {
            _rd /= _len;
            float _tr = 1.0;
            for (int k = 0; k < ${RINGOCC_MAX}; k++) {
              if (k >= uROccCnt) break;
              float _den = dot(_rd, uROccN[k]);
              if (abs(_den) > 1e-6) {
                float _t = dot(uROccC[k] - cameraPosition, uROccN[k]) / _den;
                if (_t > 0.0 && _t < _len) {          // 环平面穿越点比片元更近 → 环在前
                  float _r = length(cameraPosition + _rd * _t - uROccC[k]);
                  if (_r > uROccIn[k] && _r < uROccOut[k]) {
                    float _uu = (_r - uROccIn[k]) / (uROccOut[k] - uROccIn[k]);
                    float _a = k == 0 ? texture2D(uROccM0, vec2(_uu, 0.5)).a
                             : k == 1 ? texture2D(uROccM1, vec2(_uu, 0.5)).a
                             : k == 2 ? texture2D(uROccM2, vec2(_uu, 0.5)).a
                             : texture2D(uROccM3, vec2(_uu, 0.5)).a;
                    /* 环纹理 alpha 是「美观半透明」（B 环 0.87-0.95、A 环 0.35-0.57、
                     * C 环 0.05-0.16），直接作透过率会让环后线只剩 40-60% 亮度，
                     * 亮带上残影明显 = 「线压在环上」（2026-10-06 用户复报）。
                     * 改光学深度模型：τ = −ln(1−α)（纹理原设计即自上而下混合，
                     * 垂直穿透 T=1−α 与现状一致），斜穿光程 ∝ 1/|sin⟨射线,环面⟩|
                     * ——低仰角视角下 B/A 环趋于不透明（真实冰环行为），C 环保持
                     * 半透明。下限 0.05 防掠射除零。 */
                    float _tau = -log(max(1.0 - _a, 1e-4));
                    float _sl = max(abs(dot(_rd, uROccN[k])), 0.05);
                    _tr *= clamp(exp(-_tau / _sl), 0.0, 1.0);
                  }
                }
              }
            }
            gl_FragColor.rgb *= _tr;                  // 显示空间衰减（软肩/环 alpha 同域）
          }
        }`);
    };
    const pk = mat.customProgramCacheKey;
    // cacheKey 必须逐材质唯一：r147 的 program 缓存按 key 全局共享，相同 key 的
    // 后续材质不会执行 onBeforeCompile，materialProperties.uniforms 里就没有
    // uROccC 系列注入 uniform——逐帧更新的环心/极轴永远传不到 GPU（遮挡失效，
    // 2026-10-06 GPU 直读实证）。唯一 key → 每材质各自编译 → 各自持 live 引用。
    mat.customProgramCacheKey = () => (pk ? pk.call(mat) : '') + '+ringocc_' + mat.uuid;
  }

  /* —— 气态行星环参数 ——
   * 内外半径（km）与纹理：土星/天王星用 NASA Eyes 官方环径向条带
   * （sprites/saturn_rings_top.png、uranus_rings.png，u=0 内缘），半径取其
   * RingsComponent 设定值；木星环尘埃极淡、海王星 Adams 弧段方位需与真实
   * 经度对齐——两者保留程序化径向纹理（js/textures.js，alpha 按真实光深）。 */
  const RINGS = {
    jupiter: { inner: 92000, outer: 226000, tex: 'proc:ringJupiter' },
    saturn:  { inner: 74270.58, outer: 140478.92, tex: 'saturnRing' },
    uranus:  { inner: 26840, outer: 103000, tex: 'uranusRing' },
    neptune: { inner: 40000, outer: 64000, tex: 'proc:ringNeptune' },
  };

  function buildRingSystem(entry, tiltGroup, def, rdef, aniso) {
    const inner = rdef.inner, outer = rdef.outer;
    const rg = new THREE.RingGeometry(inner, outer, 256, 1);
    const uv = rg.attributes.uv;
    const pos = rg.attributes.position;
    for (let i = 0; i < uv.count; i++) {
      const r = Math.hypot(pos.getX(i), pos.getY(i));
      const az = Math.atan2(pos.getY(i), pos.getX(i)) / TAU + 0.5;  // 方位角 → v（海王星 Adams 弧段）
      uv.setXY(i, (r - inner) / (outer - inner), az);
    }
    let rt;
    if (rdef.tex.startsWith('proc:')) {
      rt = window.ProcTextures.get(THREE, rdef.tex.replace('proc:', ''), { anisotropy: aniso });
    } else {
      rt = loadTex(rdef.tex, aniso);
    }
    const rm = new THREE.MeshLambertMaterial({
      map: rt, side: THREE.DoubleSide, transparent: true,
      // depthWrite 必须关：深度是二值的，透明环片段（卡西尼缝等 alpha≈0 处）
      // 也写深度，后绘的大气辉光壳被整体剔除，在亮弧上切出黑缝（木星/土星
      // 近拱截图可见）。环-大气层级改由辉光壳着色器按近侧环真实 alpha 解析
      // 衰减（见 atmoHaloShellMaterial）——半透明按比例透光、全透明不影响
      depthWrite: false, alphaTest: 0.01,
    });
    rm.userData.uniforms = {
      uSunPos: { value: new THREE.Vector3() },
      uPlanetPos: { value: new THREE.Vector3() },
      uPlanetR: { value: def.radius },
      uSunAngR: { value: 0 },   // 太阳角半径（行星处，逐帧）：本影收缩/半影宽度
      // 前向散射强度（逆光透射亮度上限，视觉标定）：属「效果」仅真实光照
      // 模式启用，逐帧按 realisticOn 置 0.85/0；本影遮断是几何修正不随模式
      uForwS: { value: 0 },
    };
    // 行星本影内的环段（item 3）：aomap_fragment 只乘直射光——
    // 普通模式剩环境光（与行星背阳面亮度一致），真实光照模式全黑。
    // 前向散射（卡西尼「土星背光」观感）：真实环的厘米级冰粒会透射阳光，
    // 逆光（视线与太阳方向同向）时环通体透亮。物理上透射亮度 ∝ 相位函数
    //（视线-太阳对齐度，前向强峰）× 光学厚度权重——纯透过率 (1−α) 在环缝
    // 处无物质发光为伪，取 α·(1−α)·4（缝处零、中等厚度峰值、最厚 B 环难
    // 穿透回落），色偏暖（透射穿过尘埃的橙棕色调）。受行星本影同款遮断：
    // 环段入影则无光可透，复用下方 sh 因子。前向散射属「效果」仅在真实光照
    // 模式启用（uForwS 逐帧置 0/0.85），本影遮断为几何修正、两模式均生效。
    // 相机制不变量：map/vUv 采样与
    // 漫反射同源，cameraPosition 为内置 uniform；DoubleSide 两侧同享。
    rm.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, rm.userData.uniforms);
      shader.vertexShader = 'varying vec3 vWorldPos;\n' + shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;');
      shader.fragmentShader = 'uniform vec3 uSunPos;\nuniform vec3 uPlanetPos;\nuniform float uPlanetR;\nuniform float uSunAngR;\nuniform float uForwS;\nvarying vec3 vWorldPos;\n' +
        shader.fragmentShader.replace('#include <aomap_fragment>',
          `#include <aomap_fragment>
          {
            vec3 Ldir = normalize(vWorldPos - uSunPos);
            vec3 toP = uPlanetPos - uSunPos;
            float tP = dot(toP, Ldir);
            float dFrag = length(vWorldPos - uSunPos);
            float sh = 1.0;
            if (tP > 0.0 && tP < dFrag) {
              float closest = length(toP - Ldir * tP);
              // 本影半径 R−dP·rs 随距离收缩、半影外缘 R+dP·rs——dP 是片段沿
              // 光线越过行星中心的距离（dFrag−tP），不是日→片距 tP：半影宽度
              // 从行星起算（环处 ~110 km）；误用 tP（~日地距离量级）会把半影
              // 撑到数十万 km，整片背阳环糊成半黑。下限 0.002R 防亚像素闪烁
              float dP = max(dFrag - tP, 0.0);
              float penW = max(dP * uSunAngR, uPlanetR * 0.002);
              sh = smoothstep(uPlanetR - penW, uPlanetR + penW, closest);
              reflectedLight.directDiffuse *= sh;
            }
            vec3 Vdir = normalize(vWorldPos - cameraPosition);
            float cosP = dot(Vdir, -Ldir);   // 逆光度：视线与「面元→太阳」同向 ≈ 1
            if (cosP > 0.0) {
              vec4 texel = texture2D(map, vUv);
              float ta = texel.a * (1.0 - texel.a) * 4.0;
              reflectedLight.directDiffuse += vec3(1.0, 0.78, 0.55) *
                (ta * pow(cosP, 8.0) * uForwS * sh);
            }
          }`);
    };
    excludeDirLight(rm, 'ring');   // 环面同样忽略飞船平行光（本影判定只针对太阳点光）
    applySoftShoulder(rm, 'ring'); // 环亮弧同受直射光削顶，一并压肩
    const ring = new THREE.Mesh(rg, rm);
    ring.rotation.x = Math.PI / 2;
    ring.layers.enable(3);   // 层 3 = 实时环境反射集（bakeLiveEnv）：金箔映环条纹
    tiltGroup.add(ring);
    entry.ringMesh = ring;
    entry.ringTexture = rt;
    // 轨迹线解析环遮挡（见 applyLineRingOcc）：静态参数按槽位注册
    {
      const slot = ringOccList.length;
      if (slot < RINGOCC_MAX) {
        ringOccU.uROccIn.value[slot] = inner;
        ringOccU.uROccOut.value[slot] = outer;
        ringOccU['uROccM' + slot].value = rt;
        ringOccU.uROccCnt.value = slot + 1;
        ringOccList.push({ entry, slot });
      }
    }
  }

  function buildBodies(onLabelClick) {
    const aniso = renderer.capabilities.getMaxAnisotropy();
    for (const def of BODIES) {
      const entry = {
        name: def.name,
        radius: def.radius,
        label: def.label,
        // 行星历表默认 Catmull-Rom：6h/24h 线性插值的弧高差达 355 km（地球），
        // 使锚定轨道（earthLin + rel cheb）相对主轨迹持续漂移、且在窗口进入时刻
        // （t=轨道起点+60s）产生 ~30 km 的横向跳变——放大回放时表现为轨迹末端
        // 折曲/标记抖动。CR 弧高差 <1e-4 km，卫星链路已同款（interp='cr'）。
        track: DATA.bodies[def.name] ? makeTrack(DATA.bodies[def.name].segs, DATA.bodies[def.name].interp || 'crp') : null,
        orbitLine: DATA.bodies[def.name] ? DATA.bodies[def.name].o : null,
        parent: DATA.bodies[def.name] ? DATA.bodies[def.name].parent || null : null,
        world: [0, 0, 0],
      };
      const rawElems = DATA.bodies[def.name] && DATA.bodies[def.name].elems;
      if (rawElems && rawElems.n) {
        entry.elems = {
          eT: b64ToFloat64(rawElems.eT),
          eV: b64ToFloat32(rawElems.eV),
          n: rawElems.n,
        };
      }
      const group = new THREE.Group();
      group.userData.n = def.name;
      const tiltGroup = new THREE.Group();
      const tilt = TILT[def.name] || [0, 0];
      tiltGroup.rotation.order = 'YXZ';   // 与 TILT 表约定一致（见其注释）
      tiltGroup.rotation.x = THREE.MathUtils.degToRad(tilt[0]);
      tiltGroup.rotation.y = THREE.MathUtils.degToRad(tilt[1] || 0);
      tiltGroup.updateMatrixWorld(true);
      group.add(tiltGroup);

      const segs = def.name === 'sun' ? 48 : (def.radius > 2000 ? 48 : 24);
      const geo = new THREE.SphereGeometry(1, segs * 2, segs);
      let tex = null;
      if (!def.tex.startsWith('proc:')) {
        tex = loadTex(def.tex, aniso);
        if (tex && def.texOffset) {
          // equirect 经度偏移（Iapetus：暗区质心 → 轨道前导半球）
          tex.wrapS = THREE.RepeatWrapping;
          tex.offset.x = def.texOffset;
          tex.needsUpdate = true;
        }
      } else {
        tex = window.ProcTextures.get(THREE, def.tex.replace('proc:', ''), { anisotropy: aniso });
        if (def.name === 'sun') tex.encoding = THREE.sRGBEncoding;  // 与烘焙贴图同管线的正确色彩
      }
      let mat;
      if (def.emissive) {
        mat = new THREE.MeshBasicMaterial({ map: tex });
        // 贴图亮度基础上整体提亮（>1 乘子压向饱和，亮黄盘面→炽白黄）
        mat.color.setRGB(1.45, 1.32, 1.05);
        if (def.name === 'sun') {
          sunMat = mat; sunMatBase = mat.color.clone();   // HDR 日面增益基色（×4 仅 16F RT 路径）
          // 盘缘增亮（参考图日缘偏白）：菲涅尔项注入，几何平滑无环状边界
          mat.onBeforeCompile = (shader) => {
            shader.vertexShader = shader.vertexShader
              .replace('#include <common>',
                '#include <common>\nvarying vec3 vSunN;\nvarying vec3 vSunV;')
              .replace('#include <begin_vertex>', `
                #include <begin_vertex>
                vSunN = normalize(normalMatrix * normal);
                vec4 sunMv = modelViewMatrix * vec4(position, 1.0);
                vSunV = normalize(-sunMv.xyz);`);
            shader.fragmentShader = shader.fragmentShader
              .replace('#include <common>',
                '#include <common>\nvarying vec3 vSunN;\nvarying vec3 vSunV;')
              .replace('#include <dithering_fragment>', `
                #include <dithering_fragment>
                {
                  float sunFres = pow(1.0 - clamp(dot(normalize(vSunN), normalize(vSunV)), 0.0, 1.0), 3.0);
                  gl_FragColor.rgb += vec3(0.75, 0.64, 0.34) * sunFres;
                }`);
          };
        }
      } else if (def.name === 'earth') {
        // NASA Eyes 同款：Phong + 海洋镜面贴图（specular 白=海面反光，黑=陆地）
        const spec = loadTex('earthSpecular', aniso);
        mat = new THREE.MeshPhongMaterial({
          map: tex, specularMap: spec,
          // 海洋镜面压到 ~1.5% 反光 + 窄高光（shininess 180）：只留日下点一点
          // 极淡耀斑，背光视角不再出现成片白斑
          specular: new THREE.Color(0x030508), shininess: 180,
        });
        applyAtmoRim(mat, def.atmo, def.atmoWrap, def.atmoHaze, def.hazeTone);
        entry.atmoMat = mat;
      } else {
        mat = new THREE.MeshLambertMaterial({ map: tex });
        // 大气边缘光并入表面材质（地球/金星/火星/土卫六；不再使用独立大气壳）
        if (def.atmo) {
          applyAtmoRim(mat, def.atmo, def.atmoWrap, def.atmoHaze, def.hazeTone);
          entry.atmoMat = mat;
        }
      }
      const mesh = new THREE.Mesh(geo, mat);
      // flatten：扁椭球（木星等气态巨行星）——Y 压极轴，赤道半径 = def.radius
      const fl = def.flatten || 0;
      mesh.scale.set(def.radius, def.radius * (1 - fl), def.radius);
      mesh.layers.enable(2);   // bloom 掩膜遮挡通道（renderPost：不透明天体写深度挡泛光）
      tiltGroup.add(mesh);

      if (def.clouds) {
        // 独立云层球：真实 NASA 云量贴图（白云 + alpha 通道），与地表贴图分离；
        // 复用表面分段球保证轮廓一致。真实比例：地球云层厚 1–10 km，取云顶
        // 10 km（R⊕=6371 km，仅 +0.16%）；同分段球面平行、法向间距恒定，
        // 对数深度缓冲下不会与地表深度冲突
        const ct = loadTex('earthClouds', aniso);
        // opacity 1.0：透光度完全由云量贴图 alpha 决定——厚云处地表的海洋镜面
        // 耀斑/城市灯光不再从云下透出，薄云仍按 alpha 部分透光（物理正确）
        const cm = new THREE.MeshLambertMaterial({ map: ct, transparent: true, opacity: 1.0, depthWrite: false });
        const clouds = new THREE.Mesh(geo, cm);
        // 云层壳随扁率同压 Y 轴，极区与地表仍保持 ~10 km 间距
        clouds.scale.set(def.radius + 10, (def.radius + 10) * (1 - fl), def.radius + 10);
        tiltGroup.add(clouds);
        entry.clouds = clouds;
      }

      if (def.name === 'sun') {
        // 双层光晕壳：内壳 = 色球/内冕均匀亮晕（2.6R，盘缘增亮在日面材质内做）；
        // 外壳 = 外冕弥散长晕（9R）。剖面严格各向同性（只随瞄准距离 b 变化），
        // 壳缘窗口只做最后归零 → 各视距下均匀晕环，无角向明暗扇区与同心接缝；
        // 相机临近时 uFade 淡出（阈值见逐帧更新，随各自壳半径）
        const glowInner = new THREE.Mesh(
          new THREE.SphereGeometry(1, 48, 24),
          sunGlowShellMaterial({
            rSun: def.radius, mode: 'inner', shell: 2.6,
            intensity: 1.0, color: 0xfff2c6, side: THREE.BackSide,
          }));
        glowInner.scale.setScalar(def.radius * 2.6);
        glowInner.renderOrder = 1;
        glowInner.layers.enable(1);   // 太阳 bloom 掩膜通道（见 renderPost）
        group.add(glowInner);
        const glowOuter = new THREE.Mesh(
          new THREE.SphereGeometry(1, 64, 32),
          sunGlowShellMaterial({
            rSun: def.radius, mode: 'outer', shell: 9.0,
            intensity: 1.0, color: 0xfff6d8, side: THREE.BackSide,
          }));
        glowOuter.scale.setScalar(def.radius * 9.0);
        glowOuter.renderOrder = 1;
        glowOuter.layers.enable(1);
        group.add(glowOuter);
        entry.glowShell = glowInner;
        entry.glowShellOuter = glowOuter;
        // 日面圆盘同样进入掩膜通道（bloom 源 = 屏幕上所见太阳本体 + 光晕壳）
        mesh.layers.enable(1);
      }

      // 大气辉光壳（NASA Eyes 盘外光晕，壳高 = 大气层高度 1.045R）：旧行星光晕
      // 是 4.2R 广告牌高斯贴片，晕圈高出大气数倍且近距有切边——统一改为与行星
      // 同扁率的薄壳（光晕高度即大气高度，极区不悬浮），def.glow 转为壳色来源
      const haloDef = def.atmo && def.atmo.halo;
      if (haloDef || def.glow) {
        const shell = 1.045;
        const halo = new THREE.Mesh(
          new THREE.SphereGeometry(1, 64, 32),
          atmoHaloShellMaterial({
            rBody: def.radius, shell,
            color: haloDef ? haloDef.color : def.glow,
            intensity: haloDef ? haloDef.intensity : 0.95,
            flat: fl,
            // 昼夜 wrap：def.atmoWrap（金星/地/火/木/土/泰坦逐星设定；
            // 木星 glow-only 走顶层字段，其余缺省 0.15 = 1 atm 基准）
            wrap: def.atmoWrap,
            polar: new THREE.Vector3(0, 1, 0).applyQuaternion(tiltGroup.quaternion).normalize(),
          }));
        halo.scale.set(def.radius * shell, def.radius * shell * (1 - fl), def.radius * shell);
        // 渲染顺序置于环（renderOrder 0）之后、标记（3+）之前：亮弧加色叠印
        // 在远侧环上（霾罩），近侧环的遮挡不靠深度——由着色器按视线近侧环
        // 穿越点的真实 alpha 衰减（见 fragmentShader 内 ringTrans 注释），
        // 透明环片段不再剔黑大气。盘内弧段仍由行星不透明深度剔除，坠入段内
        // 视（BackSide 远半球内表面）不受影响
        halo.renderOrder = 1;
        tiltGroup.add(halo);
        entry.haloShell = halo;
      }

      // —— 行星环系统（item 4：木/土/天/海四颗气态行星，真实半径与真实透明度）——
      const rdef = RINGS[def.name];
      if (rdef) buildRingSystem(entry, tiltGroup, def, rdef, aniso);

      // 辉光壳接环纹理：近侧环遮挡衰减需要环径向 alpha（u=0 内缘，与环材质
      // 和盘面环影同映射）；无环行星保持 uRingOut=-1 恒不命中
      if (entry.haloShell && entry.ringTexture) {
        const hu = entry.haloShell.material.uniforms;
        hu.uRingMap.value = entry.ringTexture;
        hu.uRingIn.value = rdef.inner;
        hu.uRingOut.value = rdef.outer;
      }

      if (def.name === 'saturn' && entry.ringTexture) {
        // 盘面环影（采样真实环 alpha）；环面法线 = tiltGroup +Y。
        // 注入 aomap_fragment：只乘 reflectedLight.directDiffuse——阴影=移除直射光，
        // 普通模式剩环境光 → 环影亮度与背阳面一致（item 3）；真实光照模式环境光
        // 为 0 → 本影全黑。depth 恒为 1.0（阴影移除全部直射光）。
        tiltGroup.updateMatrixWorld(true);
        tiltGroup.quaternion.setFromEuler(tiltGroup.rotation);
        const ringN = new THREE.Vector3(0, 1, 0).applyQuaternion(tiltGroup.quaternion).normalize();
        const sR = RINGS.saturn;
        const shU = {
          uSunPos: { value: new THREE.Vector3() },
          uPlanetPos: { value: new THREE.Vector3() },
          uRingN: { value: ringN },
          uRingMap: { value: entry.ringTexture },
          uInner: { value: sR.inner },
          uOuter: { value: sR.outer },
          uPlanetR: { value: def.radius },
          // 影深 0.93：环非全黑遮板——B/A 环透光 1–7%，叠加 0.056° 太阳角径的
          // 半影近似；全黑（1.0）会让影带与晨昏线衔接出硬切（20261010a）
          uRingShadowDepth: { value: 0.93 },
        };
        // 链式补丁： Saturn 现带大气边缘光（applyAtmoRim 已占 onBeforeCompile /
        // customProgramCacheKey），须先执行前序注入再叠加环影，缓存键同步串联
        const prevCompile = mat.onBeforeCompile;
        const prevCacheKey = mat.customProgramCacheKey;
        mat.onBeforeCompile = (shader, r) => {
          if (prevCompile) prevCompile(shader, r);
          Object.assign(shader.uniforms, shU);
          shader.vertexShader = 'varying vec3 vWPos;\n' + shader.vertexShader.replace(
            '#include <begin_vertex>',
            '#include <begin_vertex>\n vWPos = (modelMatrix * vec4(position, 1.0)).xyz;');
          shader.fragmentShader =
            'uniform vec3 uSunPos;\nuniform vec3 uPlanetPos;\nuniform vec3 uRingN;\nuniform sampler2D uRingMap;\nuniform float uInner;\nuniform float uOuter;\nuniform float uPlanetR;\nuniform float uRingShadowDepth;\nvarying vec3 vWPos;\n' +
            shader.fragmentShader.replace('#include <aomap_fragment>',
              `#include <aomap_fragment>
              {
                vec3 Ldir = normalize(uSunPos - vWPos);
                float denom = dot(Ldir, uRingN);
                if (abs(denom) > 1e-5) {
                  float tt = dot(uPlanetPos - vWPos, uRingN) / denom;
                  if (tt > 0.0) {
                    vec3 oc = uPlanetPos - vWPos;
                    float tProj = dot(oc, Ldir);
                    float d2 = dot(oc, oc) - tProj * tProj;
                    bool planetBlocks = (tProj > 0.0) && (d2 < uPlanetR * uPlanetR);
                    if (!planetBlocks && tt < length(uSunPos - vWPos)) {
                      vec3 hit = vWPos + Ldir * tt;
                      float rr = length(hit - uPlanetPos);
                      if (rr > uInner && rr < uOuter) {
                        float uu = (rr - uInner) / (uOuter - uInner);
                        float aa = texture2D(uRingMap, vec2(uu, 0.5)).a;
                        // 因子提为全局 _ringShadowF（applyAtmoRim 声明）：dithering
                        // 阶段的大气 rim/wash 加色按同因子遮暗
                        _ringShadowF = 1.0 - aa * uRingShadowDepth;
                        reflectedLight.directDiffuse *= _ringShadowF;
                      }
                    }
                  }
                }
              }`);
        };
        mat.userData.shadowU = shU;
        // 补丁链变体标记（防 program 缓存错配）
        mat.customProgramCacheKey = () =>
          (prevCacheKey ? prevCacheKey.call(mat) : '') + '+saturn-ringshadow';
      }

      entry.mesh = mesh;
      if (def.name !== 'sun') mesh.layers.enable(3);   // 层 3 = 实时环境反射集（太阳日面不入 cube）
      entry.tiltGroup = tiltGroup;
      // 扁椭球遮挡参数：极轴（世界系，= tiltGroup +Y）与扁率——viewOccluded 的
      // 射线-椭球判定用（正球判定会让土星 f=0.098 的极区方向提前 ~10% 遮挡）
      tiltGroup.quaternion.setFromEuler(tiltGroup.rotation);
      entry.flat = fl;
      entry.polarN = new THREE.Vector3(0, 1, 0).applyQuaternion(tiltGroup.quaternion).normalize();
      entry.group = group;
      if (!def.emissive) entry.surfMat = mat;   // 近距曝光补偿（见 updateRender 循环）
      if (!def.emissive) {
        excludeDirLight(mat);                             // 行星表面：忽略飞船平行光
        applySoftShoulder(mat, 'surf');                   // 高光软肩（削顶修复，仅真实光照）
        // item 6 晨昏线半影：同一 penU 共享给表面/云层（updateRender 只刷一份）。
        // 20261010h：大气天体（def.atmoWrap>0）uPenMode=1 → 直射乘真实包络压暗
        // f=pow(a,1.2)（20261010j 显示域线性律，普通/真实光照一致，依据 PIA05425
        // 实测，见 LF_BEGIN_PEN 注释）；airless uPenMode=0 → 原路径：真实光照
        // smoothstep(-PEN_W,PEN_W) 半影、普通模式 uPenOn=0 逐位回退
        const penU = {
          uPenOn: { value: realisticOn ? 1 : 0 },
          uPenW: { value: PEN_W },
          uPenMode: { value: (def.atmoWrap || 0) > 0 ? 1 : 0 },
        };
        entry.penU = penU;
        applyPenumbra(mat, 'surf', penU);
        if (entry.clouds) {
          excludeDirLight(entry.clouds.material);
          applySoftShoulder(entry.clouds.material, 'cloud');
          applyPenumbra(entry.clouds.material, 'cloud', penU);
        }
      }
      scene.add(group);

      if (entry.orbitLine) {
        const arr = b64ToFloat32(entry.orbitLine);
        const pts = new Float32Array(arr.length);
        for (let i = 0; i < arr.length; i += 3) {
          const w = eclToThree([arr[i], arr[i + 1], arr[i + 2]]);
          pts[i] = w[0]; pts[i + 1] = w[1]; pts[i + 2] = w[2];
        }
        const og = new THREE.BufferGeometry();
        og.setAttribute('position', new THREE.BufferAttribute(pts, 3).setUsage(THREE.DynamicDrawUsage));
        // 顶点色承载随时间淡出（材质色 × 顶点灰度）
        const orbitColAttr = new THREE.BufferAttribute(new Float32Array(arr.length), 3)
          .setUsage(THREE.DynamicDrawUsage);
        og.setAttribute('color', orbitColAttr);
        const isMoon = !!entry.parent;
        // 加色混合：轨道线是 UI 叠加层，允许叠在太阳光晕上但不允许压暗它
        //（Normal 混合的深蓝线叠画在太阳点上会把核心「啃」成斑驳蓝灰——
        // 用户报告的「太阳靠近土星大气突然变暗」实为漂入轨道线带，2026-10-05）；
        // 淡出经顶点色趋向黑，加色下即自然隐没，且不会在亮环上留下暗痕。
        const om = new THREE.LineBasicMaterial({
          color: isMoon ? 0x5a7096 : 0x46587a, vertexColors: true,
          transparent: true, opacity: isMoon ? 0.58 : 0.72,
          blending: THREE.AdditiveBlending, depthWrite: false,
        });
        applyLineRingOcc(om);          // 线在环后按环 alpha 衰减（层级修复）
        const line = new THREE.LineLoop(og, om);
        line.frustumCulled = false;
        line.renderOrder = 0.5;        // 环(0)之后绘制，衰减唯一（见 applyLineRingOcc）
        entry.orbitLineObj = line;
        entry.orbitColAttr = orbitColAttr;
        entry.orbitBaseOp = om.opacity;   // 近距淡出以基础透明度为基准（见 updateRender）
        scene.add(line);
      }

      const el = document.createElement('div');
      el.className = 'label';
      el.textContent = def.label;
      el.addEventListener('click', (e) => { e.stopPropagation(); onLabelClick(def.name); });
      labelsEl.appendChild(el);
      entry.labelEl = el;

      // 缩小视角时的亮点标记（天体盘面 <3.5px 时出现）：太阳比行星更大更亮。
      // 行星标记关深度测试（须盖过自身天体的近侧盘面，深度缓冲无法区分
      // 「被自身盘面挡住」与「被前方物体挡住」）；太阳标记开——标记逐帧沿
      // 视轴前移 1.05R 避开日面自遮挡（见 updateRender miniMarker 段），
      // 遮挡关系全部交给深度缓冲逐像素判定，被飞船/行星半掩时平滑裁剪
      const isSun = def.name === 'sun';
      const mm = new THREE.SpriteMaterial({
        map: isSun ? dotTexture() : markerTexture(), transparent: true,
        depthWrite: false, depthTest: isSun,
        sizeAttenuation: true, opacity: isSun ? 1 : 0.85,
        blending: isSun ? THREE.AdditiveBlending : THREE.NormalBlending,
        color: isSun ? 0xffffff : 0xdce9ff,
      });
      if (isSun) mm.color.setRGB(1.45, 1.32, 1.0);   // 过亮暖白：太阳标记显著亮于行星
      const mini = new THREE.Sprite(mm);
      mini.renderOrder = isSun ? 4 : 3;
      scene.add(mini);
      entry.miniMarker = mini;
      entry.miniParams = isSun
        ? { size: 8, op0: 1.0, op1: 1.0 }
        : { size: 2.6, op0: 0.75, op1: 1.0 };

      registry.set(def.name, entry);
    }

    // —— 卫星凌日投影（item 3）：卫星按母行星分组，母行星表面/云层材质注入影判定 ——
    // 仅 earth（moon）与 saturn（titan/enceladus/iapetus/rhea/dione/tethys/mimas）
    // 有卫星；其余行星 uSatN=0 不注入（省 program 变体）。
    for (const [name, entry] of registry) {
      if (name === '__sunLight' || !entry.parent) continue;
      const p = registry.get(entry.parent);
      if (!p) continue;
      (p.satMoons || (p.satMoons = [])).push(entry);
    }
    for (const [, p] of registry) {
      if (p.satMoons && p.surfMat) {
        applySatTransit(p.surfMat, 'surf');
        if (p.clouds) applySatTransit(p.clouds.material, 'cloud');
        // updateRender 逐帧更新入口:表面/云层共用同一组 satU(applySatTransit
        // 以 mat.userData.satU 存储;同一行星两材质各持一份,取表面的作为代表——
        // 每帧同时刷新两者)
        p.satU = p.surfMat.userData.satU;
        p.satUCloud = p.clouds ? p.clouds.material.userData.satU : null;
      }
    }
  }

  // ---------- Cassini marker + detailed model（NASA 官方 GLB 模型：装载见 js/cassini_model.js） ----------
  /* 单位 = km（GLB 米制、1/1000 缩放）。机体坐标：+Z = HGA 指向轴（对地球），
   * +X = RTG 桁架方向。全尺寸（磁强计双杆跨距）≈ 17.98 m。 */
  const MODEL_SPAN = 0.0180;  // km
  function buildCassini() {
    const sm = new THREE.SpriteMaterial({
      map: dotTexture(), transparent: true, depthTest: false,
      sizeAttenuation: true,
    });
    cassiniMarker = new THREE.Sprite(sm);
    cassiniMarker.center.set(0.5, 0.5);
    cassiniMarker.renderOrder = 10;
    scene.add(cassiniMarker);

    const model = new THREE.Group();
    model.name = 'cassiniModel';
    cassiniModel = model;
    scene.add(model);

    // NASA 官方 GLB（异步装载）：分离前显示完整组合体 stack，2004-12-25 分离后切换为
    // 轨道器 orbiter（without-Huygens）；Huygens（probe）转入独立轨迹（js/huygens.js）
    window.CassiniModel.load((parts) => {
      cassiniStack = parts.stack;
      cassiniOrbiter = parts.orbiter;
      huygensMesh = parts.probe;
      // 飞船/探测器实体加入 bloom 掩膜遮挡通道（层 2）：太阳盘面/光晕壳被
      // 船体挡住的部分不进 bloom 源，泛光不再透过船体显形（2026-10-06 用户
      // 反馈「地球附近太阳透过卡西尼显示」——主渲染光晕壳有深度测试被船体
      // 正确裁剪，掩膜却缺船体遮挡，bloom 合成又把泛光叠了回去）。模型隐藏
      // （屏占 <1.1px）时 renderer 自动跳过，掩膜与主渲染遮挡语义保持一致
      for (const g of [cassiniStack, cassiniOrbiter, huygensMesh]) {
        if (g) g.traverse((o) => { if (o.isMesh) o.layers.enable(2); });
      }
      if (cassiniStack) model.add(cassiniStack);
      if (cassiniOrbiter) model.add(cassiniOrbiter);
      if (huygensMesh) {
        scene.add(huygensMesh);
        huygensMesh.visible = false;
        window.HuygensVis.init({
          scene, registry, eclToThree, cassiniPosAt, dotTexture, viewOccluded, modelFadeK,
          applyLineRingOcc,
          trailOpts: () => trailOptions,
          // 分离前组合体姿态（Cassini 体轴 → 惯性系）：探测器按真实结构挂点
          // 定位到组合体上需要与母船同姿态，随真实姿态回放逐帧更新
          cassiniQuatAt: () => _attQ,
        }, huygensMesh);
      }
    });
  }

  // ---------- trails ----------
  function buildTrail() {
    const sharedAttr = new THREE.BufferAttribute(trailPosBuffer, 3).setUsage(THREE.DynamicDrawUsage);
    const gFull = new THREE.BufferGeometry();
    gFull.setAttribute('position', sharedAttr);
    trailFullLine = new THREE.Line(gFull, new THREE.LineBasicMaterial({
      color: 0x6f96c8, transparent: true, opacity: 0.34, depthWrite: false,
      blending: THREE.AdditiveBlending,   // 同轨道线：不压暗太阳光晕（见 buildOrbit 注释）
    }));
    applyLineRingOcc(trailFullLine.material);
    trailFullLine.frustumCulled = false;
    trailFullLine.renderOrder = 0.5;      // 环(0)之后，线在环后按 alpha 衰减
    scene.add(trailFullLine);
    const gFlown = new THREE.BufferGeometry();
    gFlown.setAttribute('position', sharedAttr);
    const colArr = new Float32Array(trailN * 3);
    gFlown.setAttribute('color', new THREE.BufferAttribute(colArr, 3).setUsage(THREE.DynamicDrawUsage));
    trailFlownLine = new THREE.Line(gFlown, new THREE.LineBasicMaterial({
      color: 0xffffff, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false,
    }));
    applyLineRingOcc(trailFlownLine.material);
    trailFlownLine.frustumCulled = false;
    trailFlownLine.renderOrder = 0.5;
    scene.add(trailFlownLine);

    const gLead = new THREE.BufferGeometry();
    gLead.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TAIL_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
    gLead.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TAIL_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
    tailAbs = new THREE.Line(gLead, new THREE.LineBasicMaterial({
      color: 0xffffff, vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false,
    }));
    applyLineRingOcc(tailAbs.material);
    tailAbs.frustumCulled = false;
    tailAbs.renderOrder = 0.5;
    scene.add(tailAbs);
    // 一级/二级 SOI 相对系尾迹：帧变换在 updateTrailTail 内逐帧求值（行星当前位置
    // − 历表轨迹），顶点色与 abs 尾迹同批次写入；透明度随对应窗口线同步（updateSoiTrails）
    const mkTail = () => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(TAIL_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(TAIL_VERTS * 3), 3).setUsage(THREE.DynamicDrawUsage));
      const line = new THREE.Line(g, new THREE.LineBasicMaterial({
        color: 0xffffff, vertexColors: true, transparent: true, opacity: 0, depthWrite: false,
      }));
      applyLineRingOcc(line.material);
      line.frustumCulled = false;
      line.renderOrder = 0.5;
      line.visible = false;
      scene.add(line);
      return line;
    };
    tailPlanet = mkTail();
    tailMoon = mkTail();
  }

  /* SOI 相对轨迹几何构建：窗口 = 主轨迹时间域子区间，顶点 = 行星锚定世界坐标
   * planet_ref + rel(t_i)（rel = merged − 行星/卫星历表位置，f64 预计算于 w.rel）。
   * 相对轨迹随行星当前位置整体平移（NASA Eyes 语义），与日心轨迹仅在飞船处
   * 相交；缓冲在浮动原点下按需重建（updateSoiTrails），精度与主轨迹一致。 */
  function buildSoi() {
    for (const name of Object.keys(soiRaw)) {
      const entry = registry.get(name);
      const winsRaw = soiRaw[name];
      if (!entry || !winsRaw || !winsRaw.length) continue;
      const parentEntry = entry.parent ? registry.get(entry.parent) : null;
      if (entry.parent && !parentEntry) continue;
      const wins = [];
      for (const wr of winsRaw) {
        let a, b;
        if (wr && wr.a !== undefined) { a = wr.a; b = wr.b; }
        else if (wr && wr.t !== undefined) {          // 旧版行数据：仅取时间端点
          const t = b64ToFloat64(wr.t);
          a = t[0]; b = t[t.length - 1];
        } else continue;
        // 窗口内轨迹顶点区间 [i0, i0+n)
        let i0 = Math.min(idxGte(trailT, a - 1.0), trailN - 2);
        let i1 = idxGte(trailT, b + 1.0) - 1;         // 最后一个 t <= b 的顶点
        i1 = Math.max(i1, i0 + 1);
        let n = i1 - i0 + 1;
        // rel(t_i)：优先用烘焙端 f64 直算的相对几何（去锚小量，f32 无损）。
        // 回退路径（旧数据）：rel = trailThree(f32 日心) − 锚定体日心，
        // 会继承 f32 日心坐标量化误差（土星段 ULP 128 km → 相对轨迹 ±111 km 错位）。
        let rel, rel0 = null;
        if (wr && wr.rel && wr.i0 !== undefined && wr.n && wr.rel0) {
          i0 = wr.i0; n = wr.n;
          rel = b64ToFloat32(wr.rel);
          rel0 = b64ToFloat64(wr.rel0);          // 窗口锚点（f64，3 个数）
        } else {
          rel = new Float64Array(n * 3);
          for (let i = 0; i < n; i++) {
            const ti = trailT[i0 + i];
            entry.track.at(ti, tmpV);
            let ax = tmpV[0], ay = tmpV[1], az = tmpV[2];
            if (parentEntry) {
              parentEntry.track.at(ti, tmpV);
              ax += tmpV[0]; ay += tmpV[1]; az += tmpV[2];
            }
            const g = (i0 + i) * 3;
            rel[i * 3] = trailThree[g] - ax;
            rel[i * 3 + 1] = trailThree[g + 1] - az;    // ecl→three: y=z, z=-y
            rel[i * 3 + 2] = trailThree[g + 2] + ay;
          }
        }
        const pos = new Float32Array(n * 3);
        const gFull = new THREE.BufferGeometry();
        gFull.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
        const full = new THREE.Line(gFull, new THREE.LineBasicMaterial({
          color: 0x8fb0d8, transparent: true, opacity: 0, depthWrite: false,
          blending: THREE.AdditiveBlending,   // 同轨道线：不压暗太阳光晕
        }));
        applyLineRingOcc(full.material);
        full.frustumCulled = false; full.visible = false;
        full.renderOrder = 0.5;
        scene.add(full);
        const gFlown = new THREE.BufferGeometry();
        gFlown.setAttribute('position', new THREE.BufferAttribute(pos, 3).setUsage(THREE.DynamicDrawUsage));
        const colAttr = new THREE.BufferAttribute(new Float32Array(n * 3), 3).setUsage(THREE.DynamicDrawUsage);
        gFlown.setAttribute('color', colAttr);
        const flown = new THREE.Line(gFlown, new THREE.LineBasicMaterial({
          color: 0xffffff, vertexColors: true, transparent: true, opacity: 0, depthWrite: false,
        }));
        applyLineRingOcc(flown.material);
        flown.frustumCulled = false; flown.visible = false;
        flown.renderOrder = 0.5;
        scene.add(flown);
        wins.push({
          a, b, i0, n, times: trailT.subarray(i0, i1 + 1), rel, rel0, full, flown, colAttr,
          built: false, pRef: { x: 0, y: 0, z: 0 },
        });
      }
      if (wins.length) soiPlanets.set(name, { entry, wins });
    }
  }

  /* 窗口缓冲构建（**一次性**，与相机、行星位置均无关）：
   *   buf_i = rel_i − rel0        （f32；−rel0 后 |buf| ≤ 窗口内飞船偏移跨度，
   *                                土星窗 ULP ≤ ~0.4 km，卫星窗 ~1e-3 km）
   * 渲染世界坐标由对象位置逐帧在 f64 中给出：
   *   line.position = 锚定体当前 + rel0 − camWorld
   *   ⇒ 渲染位置 ≡ 锚定体当前 + rel_i（相对系语义）− cam，与缩放级别无关。
   *
   * 旧实现把 camWorld 当缓冲原点（buf = planet_ref + rel − camWorld）：
   * 远视角 |buf| 达 1e9..1e10 km → f32 ULP 64..700 km，且阈值触发下远视角
   * 每帧都满足重建条件、每帧以新相机原点重写 38 万顶点 → 量化台阶逐帧跳变，
   * 整条相对轨迹相对行星/主轨迹可见错位（用户反馈「远视角滑动视角时轨迹错位」）。
   * 新设计缓冲不含相机量 → 永不重建，该缺陷在结构上不可能发生。 */
  function buildSoiWindow(w) {
    const arr = w.full.geometry.attributes.position.array;
    for (let i = 0; i < w.n * 3; i++) arr[i] = w.rel[i];
    // full/flown 两个 BufferAttribute 包裹同一数组但各自持有独立 GPU 缓冲，
    // 必须双双标记上传——否则 flown 永远渲染全零缓冲（轨迹不可见）
    w.full.geometry.attributes.position.needsUpdate = true;
    w.flown.geometry.attributes.position.needsUpdate = true;
    w.built = true;
  }

  /* re-base heliocentric trail vertices to a floating origin.
   * 顶点缓冲 = world − origin（f32，world 为 f64）；线对象位置 = origin − cam
   * 逐帧在 f64 中精确补偿——渲染位置恒等于 world − cam，与重定基准频率无关
   * （此前不补偿：相机每移动 thr 之内轨迹整体随镜头"滑动"，最大缩放时
   * thr ≪ 帧间位移使补偿线每帧重写 30 万顶点 + 3.7MB 上传，正是最大缩放
   * 抖动源；过节制后轨迹又滞后于视差，近处顶点以最大 thr 抖动）。
   * 重定基准仅服务于 f32 精度：origin 漂移 bound 内，近处顶点值的 f32 量化
   * 误差折算角 ≤ ~1px（bound = min(2000·dEff, 5e5 km)），远处顶点误差角
   * 恒 ~1e-7 rad 不可见。暂停/拖拽/最大缩放时相机相对 origin 不再变化，
   * 完全免重写。 */
  const trailOrigin = { x: 0, y: 0, z: 0 };
  let lastFullIdx = -1;
  function rebaseTrail() {
    const ox = trailOrigin.x - camWorld.x;
    const oy = trailOrigin.y - camWorld.y;
    const oz = trailOrigin.z - camWorld.z;
    trailFullLine.position.set(ox, oy, oz);
    trailFlownLine.position.set(ox, oy, oz);
    // 动态尾迹与主轨迹共用同一浮动原点（顶点缓冲 = [世界 − trailOrigin]，
    // 见 writeTailLine）。位置必须逐帧同步——否则远视角下尾迹以 f32 绝对
    // 坐标抖动（量化步长可达数十 km），而主轨迹稳定，两者相对抖动明显。
    tailAbs.position.set(ox, oy, oz);
    tailPlanet.position.set(ox, oy, oz);
    tailMoon.position.set(ox, oy, oz);
    // SOI 窗口线的位置由 updateSoiTrails 逐帧设置（行星锚定 + 浮动原点补偿）
    const dx = camWorld.x - trailOrigin.x;
    const dy = camWorld.y - trailOrigin.y;
    const dz = camWorld.z - trailOrigin.z;
    const dEff = (window.CassiniCamera && window.CassiniCamera.state)
      ? window.CassiniCamera.state.sDist : 4.2e6;
    const bound = Math.min(Math.max(dEff * 2000, 1e3), 5e5);
    if (dx * dx + dy * dy + dz * dz < bound * bound) return;
    trailOrigin.x = camWorld.x;
    trailOrigin.y = camWorld.y;
    trailOrigin.z = camWorld.z;
    lastFullIdx = -1;
    // 原点已跳变：主轨迹缓冲重写，尾迹缓冲由 updateTrailTail 逐帧重写（同基准）
    const arr = trailPosBuffer;
    for (let i = 0; i < trailN * 3; i += 3) {
      arr[i] = trailThree[i] - camWorld.x;
      arr[i + 1] = trailThree[i + 1] - camWorld.y;
      arr[i + 2] = trailThree[i + 2] - camWorld.z;
    }
    trailFullLine.geometry.attributes.position.needsUpdate = true;
    trailFlownLine.geometry.attributes.position.needsUpdate = true;
    // SOI 窗口缓冲为锚定体相对量（rel − rel0），与相机/行星位置无关 → 永不重建
  }

  /* 动态尾迹逐帧更新（在 updateSoiTrails 之后调用，可读 soiState 与活动窗口）：
   * 以 cassiniPosAt（与标记/模型/相机目标同一位置函数）重采样 [衔接点, t]，
   * 末端延伸至下一烘焙顶点与 future 线衔接——尾迹与飞船零相对偏差。三张尾迹
   * 各自独立时间网格：abs 从 trailT[idxTail] 起；一级/二级相对系从
   * max(trailT[idxTail], win.a) 起（窗口前不画，且起点与窗口线首顶点逐位一致）。
   * 相对系帧变换 = 锚定体当前位置 − 历表轨迹(t_i)（与窗口线同一锚定语义）；
   * 颜色与 flown 线同式年龄淡出；延伸段远端按所属 future 线颜色补偿，色界融入渐变。 */
  /* 动态尾迹逐帧更新（在 updateSoiTrails 之后调用，可读 soiState 与活动窗口）：
   * 以 cassiniPosAt（与标记/模型/相机目标同一位置函数）重采样 [衔接点, t]，
   * 末端终止于【当前时刻 t 本身】（即标记处）——past/tail 全段金色，future 线
   * 自 t 起为蓝色，颜色在飞船处硬切换，中间无过渡段。三张尾迹各自独立时间
   * 网格：abs 从 trailT[idxTail] 起；一级/二级相对系从 max(trailT[idxTail], win.a)
   * 起。相对系帧变换 = 锚定体在【各自采样时刻】的位置（见 frameAnchorAt）——
   * 用当前帧位置会引入时变平移使尾迹折曲。 */
  const _tailP = [0, 0, 0];
  function updateTrailTail(t, cassTrail, trailK) {
    const show = cassTrail && trailK > 0.01;
    const recent = trailOptions.mode === 'recent';
    // —— abs（日心系）：网格起点 = 修剪后的烘焙末顶点，终点 = 当前时刻 ——
    // 亮度分层全部在 updateSoiTrails 完成（SOI 内压暗不隐藏）；此处始终重采样，
    // 可见性交给透明度门限。
    let n = 0;
    if (show) {
      const tTail = trailT[tailIdxTail];
      for (let j = 0; j <= 11; j++) {
        tailTimes[n] = tTail + (t - tTail) * (j / 11);
        cassiniPosAt(tailTimes[n], _tailP);
        tailPts[n * 3] = _tailP[0]; tailPts[n * 3 + 1] = _tailP[1]; tailPts[n * 3 + 2] = _tailP[2];
        n++;
      }
      tailAbs.visible = tailAbs.material.opacity > 0.01;
      if (tailAbs.visible) writeTailLine(tailAbs, 0, n, t, recent, null);
    } else {
      tailAbs.visible = false;
    }
    tailCount = n;
    // —— 一级（行星 SOI）/ 二级（卫星 SOI）相对系 ——
    updateRelTail(tailPlanet, soiState.name, t, show);
    updateRelTail(tailMoon, soiState.moon, t, show);
  }

/* 尾迹线写出：times/位置已在共享数组 [i0, i1)，帧变换 frameBody 非空时按
 * 锚定体【该采样时刻】的位置 − 历表轨迹(t_i) 平移（frameBody.world 仅
 * 对当前帧 t 有效，故此处逐点按 tailTimes[i] 求值）；颜色 = flown 同式
 * 年龄淡出。tail 全段一律金色，与 future 线在飞船处硬切换——不做单顶点
 * 蓝色补偿（那会在末端形成一段金→蓝渐变，即"颜色过渡"）。
 *
 * 浮动原点：与主轨迹同为 [世界 − trailOrigin]，线对象 position = trailOrigin − cam
 * （由 rebaseTrail 逐帧设置）。**不可**直接写 [世界 − camWorld]：远视角下
 * |世界 − cam| 达 5e8 km，f32 量化步长 32 km，相机绕转时顶点逐帧在量化桶间
 * 跳变 → 尾迹相对主轨迹（量化基准被 bound 钳在 5e5 km，步长 0.03 km）持续
 * 抖动。统一基准后两者量化误差同阶，相对抖动消除。 */
function writeTailLine(line, i0, i1, t, recent, frameBody) {
  const arr = line.geometry.attributes.position.array;
  const col = line.geometry.attributes.color.array;
  const o = trailOrigin;
  for (let i = i0; i < i1; i++) {
    const g = i * 3;
    let x = tailPts[g], y = tailPts[g + 1], z = tailPts[g + 2];
    if (frameBody) {
      // 相对轨迹帧变换：rel(t_i) = tailPts(t_i) − 锚定体世界位置(t_i)，
      // 再锚到锚定体【当前】世界位置。两项都须按各自时刻求值——
      // 用当前帧的 frameBody.world 代替 (t_i) 会引入时变平移（发射段
      // 地球 960 s 位移 ~2.9 万 km），使尾迹相对 flown/full 折出近直角。
      frameAnchorAt(frameBody, tailTimes[i], _anchBody);   // 体心 @ t_i
      const wPast = eclToThree(_anchBody);
      frameAnchorAt(frameBody, t, _anchBody);              // 体心 @ t_now
      const wNow = eclToThree(_anchBody);
      x += wNow[0] - wPast[0];
      y += wNow[1] - wPast[1];
      z += wNow[2] - wPast[2];
    }
    arr[g] = x - o.x;
    arr[g + 1] = y - o.y;
    arr[g + 2] = z - o.z;
    const age = t - tailTimes[i];
    const f = fadeFactor(age) * (recent ? recentFactor(age) : 1);
    col[g] = f * TAIL_BASE[0];
    col[g + 1] = f * TAIL_BASE[1];
    col[g + 2] = f * TAIL_BASE[2];
  }
  line.geometry.attributes.position.needsUpdate = true;
  line.geometry.attributes.color.needsUpdate = true;
  line.geometry.setDrawRange(i0, i1 - i0);
  line.visible = true;
}

  /* 一级/二级相对系尾迹：锚定体无活动窗口（k≈0 或 t 在窗口时间域外）时隐藏，
   * 与窗口线同步；网格起点 = max(trailT[idxTail], win.a)，与窗口 flown 修剪端衔接 */
  function updateRelTail(line, bodyName, t, show) {
    line.visible = false;
    if (!show || !bodyName || line.material.opacity <= 0.01) return;
    const sp = soiPlanets.get(bodyName);
    if (!sp) return;
    const win = soiWindowAt(sp, t);
    if (!win) return;
    const recent = trailOptions.mode === 'recent';
    const t0 = Math.max(trailT[tailIdxTail], win.a);
    let n = 0;
    for (let j = 0; j <= 11; j++) {
      const ti = t0 + (t - t0) * (j / 11);
      if (ti > win.b) break;
      tailTimes[n] = ti;
      cassiniPosAt(ti, _tailP);
      tailPts[n * 3] = _tailP[0]; tailPts[n * 3 + 1] = _tailP[1]; tailPts[n * 3 + 2] = _tailP[2];
      n++;
    }
    if (n < 2) return;
    // 尾迹终点 = 当前时刻 t（标记处）；future 线自窗口内下一烘焙顶点起画，
    // 颜色在飞船附近硬切换，无渐变过渡段。
    writeTailLine(line, 0, n, t, recent, sp.entry);
  }

  /* trail fades with age (vertex colors) */
  const FADE_TAU = 180 * 86400;
  const FADE_FLOOR = 0.05;
  const FADE_CUT = FADE_TAU * Math.log((1 - FADE_FLOOR) / 1e-3);  // 指数项 <0.1% 的年龄界
  function fadeFactor(age) {
    return FADE_FLOOR + (1 - FADE_FLOOR) * Math.exp(-Math.max(0, age) / FADE_TAU);
  }
  /* recent 模式：超出 RECENT_SPAN - RECENT_RAMP 的部分在剩余 RAMP 内 smoothstep 淡出至 0 */
  function recentFactor(age) {
    if (age <= RECENT_SPAN - RECENT_RAMP) return 1;
    const x = Math.min(1, (age - (RECENT_SPAN - RECENT_RAMP)) / RECENT_RAMP);
    return 1 - x * x * (3 - 2 * x);
  }
  function applyTrailFade(line, times, t, baseColor, count, start, always) {
    if (!line.geometry.attributes.color) return;
    start = start || 0;
    const cache = line.userData;
    const mode = trailOptions.mode;
    const nowW = performance.now();
    if (always) {
      // 相对轨迹窗口：墙钟 10 Hz 节流刷新（回放中颜色跟随更快，开销封顶）
      if (cache._lastFadeWall !== undefined && nowW - cache._lastFadeWall < 100 &&
          cache._lastFadeStart === start && cache._lastFadeMode === mode) return;
      cache._lastFadeWall = nowW;
    } else if (
        cache._lastFadeT !== undefined && Math.abs(t - cache._lastFadeT) < 600 &&
        cache._lastFadeStart === start && cache._lastFadeMode === mode) return;
    cache._lastFadeT = t;
    cache._lastFadeStart = start;
    cache._lastFadeMode = mode;
    const colAttr = line.geometry.attributes.color;
    const arr = colAttr.array;
    const n = Math.min(count, times.length);
    const recent = mode === 'recent';
    for (let i = start; i < n; i++) {
      const age = t - times[i];
      let f;
      if (age > FADE_CUT) {
        // 远古段指数项已归零：免 30 万次/帧的 exp，直接写常数（recent 模式为 0）
        f = recent ? 0 : FADE_FLOOR;
      } else {
        f = fadeFactor(age) * (recent ? recentFactor(age) : 1);
      }
      arr[i * 3] = f * baseColor[0];
      arr[i * 3 + 1] = f * baseColor[1];
      arr[i * 3 + 2] = f * baseColor[2];
    }
    colAttr.needsUpdate = true;
  }

  // ---------- per-frame ----------
  let _cassWorld = [0, 0, 0];
  let frameCount = 0;
  let forceOrbitRebuild = true;
  let lastShadowT = -1;          // 阴影贴图重绘节流：时刻变化 / 相机移动 / 强制时重绘
  let forceShadowRefresh = true; // 切换真实光照 / 首帧强制刷新
  const lastShadowLightPos = new THREE.Vector3(1e12, 0, 0); // 上次重绘时的光源位置（相机相对系）
  const soiState = { name: null, k: 0, moon: null, k2: 0, win: null };
  // 复用的模块级临时对象（避免每帧分配触发 GC 抖动）
  const _camQInv = new THREE.Quaternion();
  const _sd = new THREE.Vector3();
  const _kOf = new Map();

  function updatePositions(t) {
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      if (!entry.track) continue;
      entry.track.at(t, tmpV);
      const w = eclToThree(tmpV);
      if (entry.parent) {
        const p = registry.get(entry.parent);
        entry.world[0] = p.world[0] + w[0];
        entry.world[1] = p.world[1] + w[1];
        entry.world[2] = p.world[2] + w[2];
      } else {
        entry.world[0] = w[0]; entry.world[1] = w[1]; entry.world[2] = w[2];
      }
    }
    cassiniPosAt(t, tmpV);
    _cassWorld[0] = tmpV[0]; _cassWorld[1] = tmpV[1]; _cassWorld[2] = tmpV[2];
    return { cassWorld: _cassWorld };
  }

  function updateRender(t) {
    const hPx = window.innerHeight;
    const projScale = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    // Cassini 模型屏占（像素）：驱动航天器轨迹模型级淡出 + 标记/模型交接
    const dCam = Math.hypot(
      _cassWorld[0] - camWorld.x,
      _cassWorld[1] - camWorld.y,
      _cassWorld[2] - camWorld.z);
    const modelPx = MODEL_SPAN / (projScale * Math.max(dCam, 1e-6)) * hPx;
    // 两台航天器任一进入模型特写 → 全部航天器轨迹一并淡出（惠更斯特写时
    // 卡西尼轨迹同样退场，反之亦然；惠更斯因子滞后一帧，过渡平滑不可感知）
    modelFade = Math.max(
      modelFadeK(modelPx),
      (window.HuygensVis && window.HuygensVis.modelFade) || 0);
    const trailK = 1 - modelFade;   // 航天器轨迹亮度乘子（模型特写时 → 0）
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      entry.group.position.set(
        entry.world[0] - camWorld.x,
        entry.world[1] - camWorld.y,
        entry.world[2] - camWorld.z,
      );
    }
    registry.get('__sunLight').light.position.set(-camWorld.x, -camWorld.y, -camWorld.z);

    // ---- 环系统 uniform（四颗气态行星环的本影判定 + 土星盘面环影）----
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      if (entry.ringMesh && entry.ringMesh.material.userData.uniforms) {
        const u = entry.ringMesh.material.userData.uniforms;
        u.uSunPos.value.set(-camWorld.x, -camWorld.y, -camWorld.z);
        u.uPlanetPos.value.copy(entry.group.position);
        // 太阳角半径（行星处）：半影宽度随日-行距离逐帧更新（环物质写深度，
        // 大气辉光壳后绘按深度剔除，见 buildRingSystem / halo 注释）
        const dPS = Math.hypot(
          entry.group.position.x + camWorld.x,
          entry.group.position.y + camWorld.y,
          entry.group.position.z + camWorld.z) || 1;
        u.uSunAngR.value = Math.asin(Math.min(1, SUN_RADIUS / dPS));
        u.uForwS.value = realisticOn ? 0.85 : 0;
      }
      if (entry.mesh && entry.mesh.material.userData && entry.mesh.material.userData.shadowU) {
        const u = entry.mesh.material.userData.shadowU;
        u.uSunPos.value.set(-camWorld.x, -camWorld.y, -camWorld.z);
        u.uPlanetPos.value.copy(entry.group.position);
      }
      // 晨昏线半影（item 6）：uPenOn 仅 airless 路径消费（真实光照 1/普通 0，
      // 普通模式逐位回退）；大气天体 uPenMode=1 双模式走真实包络压暗，
      // uPenMode 构建期固定无需逐帧（20261010h）
      if (entry.penU) entry.penU.uPenOn.value = realisticOn ? 1 : 0;
      // 卫星凌日投影（item 3，见 applySatTransit 注释）：uSatShade 按门禁规则
      // 仅真实光照置 1/0；卫星场景系位置 = group.position（updatePositions 已更新）
      if (entry.satU) {
        const n = Math.min(entry.satMoons.length, SAT_MAX);
        for (const u of [entry.satU, entry.satUCloud]) {
          if (!u) continue;
          u.uSunPos.value.set(-camWorld.x, -camWorld.y, -camWorld.z);
          u.uSatShade.value = realisticOn ? 1 : 0;
          u.uSatN.value = n;
          for (let i = 0; i < n; i++) {
            const sm = entry.satMoons[i];
            u.uSatPos.value[i].copy(sm.group.position);
            u.uSatR.value[i] = sm.radius;
            // 物理影半径（km，见 applySatTransit 注释）：θs = R☉/日卫距，
            // L = 卫星→行星心沿影轴投影 → r_u = R − Lθs、r_p = R + Lθs
            _satAx.copy(sm.group.position).sub(u.uSunPos.value);
            const dSun = _satAx.length() || 1;
            _satAx.divideScalar(dSun);
            _satRel.copy(entry.group.position).sub(sm.group.position);
            const L = Math.max(0, _satRel.dot(_satAx));
            const th = SUN_RADIUS / dSun;
            const ru = Math.max(sm.radius * 0.12, sm.radius - L * th);
            const rp = Math.max(ru + sm.radius * 0.05, sm.radius + L * th);
            u.uSatUm.value[i] = ru;
            u.uSatPm.value[i] = rp;
          }
        }
      }
    }

    // ---- 大气边缘昼向 uniform（已并入表面材质）+ 辉光壳太阳位置 ----
    // 轨迹线解析环遮挡（applyLineRingOcc）：环平面圆心（相机相对系）与极轴逐帧刷新
    for (const ro of ringOccList) {
      ringOccU.uROccC.value[ro.slot].copy(ro.entry.group.position);
      ringOccU.uROccN.value[ro.slot].copy(ro.entry.polarN);
    }
    _camQInv.copy(camera.quaternion).invert();
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      if (entry.atmoMat) {
        // 太阳（原点）→ 天体 方向，转到视图空间
        _sd.set(-entry.world[0], -entry.world[1], -entry.world[2]).applyQuaternion(_camQInv);
        entry.atmoMat.userData.atmoU.uSunDirView.value.copy(_sd);
      }
      if (entry.haloShell) {
        // 场景为相机相对系：太阳世界位姿 = -camWorld（辉光壳昼夜调制用）
        entry.haloShell.material.uniforms.uSunPos.value.set(-camWorld.x, -camWorld.y, -camWorld.z);
      }
    }

    // ---- 轨道线与行星严格重合（item 8）----
    // 环时间域被历表轨迹完整覆盖时取真路径（与天体渲染定位同源）——环心严格
    // 位于母体（Δ≡0）、交点亚 km，精度与重建节奏无关；覆盖不住（长周期行星
    // 环跨出域）或无轨迹段的天体整环退化为单帧密切椭圆（跨帧拼接会在闭合点
    // 留 70–90° 折角）+ 平移修正 Δ。聚焦天体每帧重建，其余按陈旧度阈值重建
    // （卫星即时、行星错峰）。
    const focusName = (window.CassiniCamera && window.CassiniCamera.currentFocus()) || null;
    const _act = [0, 0, 0], _ell = [0, 0, 0];
    let orbIdx = 0;
    for (const [name, entry] of registry) {
      if (name === '__sunLight' || !entry.orbitLineObj || !entry.elems) continue;
      entry.orbitLineObj.visible = trailOptions.planetOrbits;
      if (!trailOptions.planetOrbits) { orbIdx++; continue; }
      // —— 近距淡出：该天体盘面屏占增大时其轨道线退场（飞至 6R 即完全隐去）——
      const dO = Math.hypot(
        entry.world[0] - camWorld.x,
        entry.world[1] - camWorld.y,
        entry.world[2] - camWorld.z);
      const fO = (2 * entry.radius / Math.max(dO, 1e-6)) / projScale;
      const okFade = smooth01((fO - ORBIT_FADE_F0) / (ORBIT_FADE_F1 - ORBIT_FADE_F0));
      entry.orbitLineObj.visible = okFade < 0.99;
      entry.orbitLineObj.material.opacity = entry.orbitBaseOp * (1 - okFade);
      /* 重建先于定位：重建只改几何、定位只改 position，两者解耦；但顺序保证
       * 重建后本帧立即以新几何的姿态渲染。卫星陈旧度一超阈值立即重建、
       * 不错峰——快进/倒退时每帧推进可达数日，环的「未来半圈」以陈旧时刻
       * 为中心会逐渐偏离卫星当前相位（根数时代错峰窗口内 Δ 漂移曾把卫星环
       * 整体推离土星 ~2×轨道半径，轨迹环下仅剩 ~0.1% 逐圈进动，仍即时重建
       * 保新鲜）。行星轨道半径大、同等陈旧度偏差占比极小，保留 30 天强制 +
       * 24 帧错峰（17 条线重建 <2ms）。 */
      const orbitAge = entry._orbitEpoch === undefined
        ? Infinity
        : Math.abs(t - entry._orbitEpoch);
      if (name === focusName || forceOrbitRebuild) {
        rebuildOrbitLine(entry, t);
      } else if (orbitAge > (entry.parent ? 86400 : 15 * 86400) &&
          (entry.parent || orbitAge > 30 * 86400 ||
           (frameCount + orbIdx) % 24 === 0)) {
        rebuildOrbitLine(entry, t);
      }
      if (entry._orbitTrack) {
        // 历表轨迹环：几何即真位置（与 updatePositions 的 entry.track.at 同源
        // 逐位一致），定位 = 母体位置，无平移修正
        if (entry.parent) {
          const p = registry.get(entry.parent);
          entry.orbitLineObj.position.set(
            p.world[0] - camWorld.x, p.world[1] - camWorld.y, p.world[2] - camWorld.z);
        } else {
          entry.orbitLineObj.position.set(-camWorld.x, -camWorld.y, -camWorld.z);
        }
      } else if (entry.track) {
        // 根数回退路径：Δ = 实际历表位置 − 单帧根数预测位置（与环几何同帧），
        // 逐帧平移把交点精确搬到天体上
        entry.track.at(t, _act);
        if (!ellipsePosEcl(entry, t, _ell)) continue;
        const dx = _act[0] - _ell[0], dy = _act[1] - _ell[1], dz = _act[2] - _ell[2];
        const w = eclToThree([dx, dy, dz]);
        if (entry.parent) {
          const p = registry.get(entry.parent);
          entry.orbitLineObj.position.set(
            p.world[0] + w[0] - camWorld.x,
            p.world[1] + w[1] - camWorld.y,
            p.world[2] + w[2] - camWorld.z);
        } else {
          entry.orbitLineObj.position.set(
            w[0] - camWorld.x, w[1] - camWorld.y, w[2] - camWorld.z);
        }
      }
      if (trailOptions.planetOrbits) applyOrbitFade(entry, t);
      orbIdx++;
    }
    forceOrbitRebuild = false;

    // ---- 潮汐锁定 + 真实自转（item 9）----
    applySpin(t);

    // ---- 日心轨迹：重定基准 + 未来/近期显示（item 2）；cassini 总开关 ----
    rebaseTrail();
    const idxNow = trailIndexAt(t);
    const cassTrail = trailOptions.cassini;
    // 动态尾迹衔接点：span = 3 个局部节拍（clamp [900s, 64800s]）。三张 flown 线
    // 修剪到 idxTail，其后的末端段由动态尾迹接管（updateTrailTail，与标记/模型/
    // 相机目标同一位置函数逐帧重采样 → 尾迹与飞船零相对偏差，烘焙节拍的末端
    // 弦摆动与锚定轨道激活后的矢高差摆动从此消除）
    const cadence = idxNow > 0 ? Math.max(1, trailT[idxNow] - trailT[idxNow - 1]) : 900;
    const span = Math.min(Math.max(3 * cadence, 900), 64800);
    let idxTail = trailIndexAt(t - span);
    if (idxTail >= idxNow) idxTail = Math.max(0, idxNow - 1);
    tailIdxTail = idxTail;
    trailFullLine.visible = cassTrail && trailOptions.future && trailK > 0.01;
    if (trailFullLine.visible && idxNow < trailN) {
      // 未来轨迹首顶点实时对齐飞船当前位置（消除离散烘焙网格与飞船之间的空隙）：
      // 顶点 idxNow 写为飞船当前坐标，下连 idxNow+1，全段未来线 100% 蓝色无断裂
      const arr = trailPosBuffer;
      if (lastFullIdx !== -1 && lastFullIdx !== idxNow && lastFullIdx < trailN) {
        arr[lastFullIdx * 3] = trailThree[lastFullIdx * 3] - trailOrigin.x;
        arr[lastFullIdx * 3 + 1] = trailThree[lastFullIdx * 3 + 1] - trailOrigin.y;
        arr[lastFullIdx * 3 + 2] = trailThree[lastFullIdx * 3 + 2] - trailOrigin.z;
      }
      lastFullIdx = idxNow;
      arr[idxNow * 3] = _cassWorld[0] - trailOrigin.x;
      arr[idxNow * 3 + 1] = _cassWorld[1] - trailOrigin.y;
      arr[idxNow * 3 + 2] = _cassWorld[2] - trailOrigin.z;
      trailFullLine.geometry.attributes.position.needsUpdate = true;
      trailFullLine.geometry.setDrawRange(idxNow, Math.max(0, trailN - idxNow));
    } else {
      if (lastFullIdx !== -1 && lastFullIdx < trailN) {
        const arr = trailPosBuffer;
        arr[lastFullIdx * 3] = trailThree[lastFullIdx * 3] - trailOrigin.x;
        arr[lastFullIdx * 3 + 1] = trailThree[lastFullIdx * 3 + 1] - trailOrigin.y;
        arr[lastFullIdx * 3 + 2] = trailThree[lastFullIdx * 3 + 2] - trailOrigin.z;
        trailFullLine.geometry.attributes.position.needsUpdate = true;
        lastFullIdx = -1;
      }
    }
    const startIdx = trailOptions.mode === 'recent' ? lowerBound(trailT, t - RECENT_SPAN) : 0;
    const flownCount = idxTail + 1 - startIdx;
    trailFlownLine.visible = cassTrail && trailK > 0.01 && flownCount >= 2;
    if (trailFlownLine.visible) {
      trailFlownLine.geometry.setDrawRange(startIdx, flownCount);
      applyTrailFade(trailFlownLine, trailT, t, TAIL_BASE, idxTail + 1, startIdx);
    }

    // ---- SOI 相对行星轨迹（item 3）----
    updateSoiTrails(t);

    // ---- 行星本影掩食（item 6，仅真实光照模式）----
    // 点光不投射阴影 → 卡西尼/惠更斯进入行星本影后仍被照亮；按太阳/行星
    // 视角半径实时解算掩食因子并调制模型材质（0=全食，1=无食）
    let fC = 1;   // 掩食因子提升到外层：互反射解算在姿态更新后复用（updateCraftBounce）
    if (realisticOn && window.CassiniModel) {
      fC = eclipseFactor(_cassWorld);
      let fH = fC;
      let hw = null;
      if (window.HuygensVis) {
        hw = window.HuygensVis.tryWorldAt(t);
        if (hw) fH = eclipseFactor(hw);
      }
      window.CassiniModel.setEclipse(fC, fH);
      // 行星反照光：不受掩食因子直接调制——采样面元自带局地光照权重，
      // 飞船进入本影时看到的正是行星夜面，反照光随采样变暗自然熄灭。
      // item 7：掩食因子一并传入，本影内解算环照/大气边缘残差补项
      // （(1−f) 加权，f=1 无食时严格归零）。分离后的惠更斯位置一并传入：
      // 探测器按自身位置独立解算（未分离为 null，挂于组合体走轨道器那套
      // uniforms）
      updatePlanetShine(t >= HUYGENS_SEP_ET ? hw : null, fC, fH);
    }

    // ---- Cassini marker + model（真实尺寸缩放 + 真实姿态）----
    // hPx/projScale/dCam/modelPx 已在函数顶部计算（与轨迹淡出共用）
    const cassWorld = _cassWorld;
    cassiniMarker.position.set(cassWorld[0] - camWorld.x, cassWorld[1] - camWorld.y, cassWorld[2] - camWorld.z);
    cassiniModel.position.copy(cassiniMarker.position);
    cassiniModel.scale.setScalar(1);   // 始终真实大小：缩小视角时模型随之缩至真实尺寸
    cassiniModel.visible = modelPx > 1.1;
    // 光晕收敛由模型屏占驱动：模型即将出现（modelPx 2→6px）时保持大标记过渡，
    // 其余所有缩放级别一律收敛为 2.6px 行星档小亮点，任何中远距都无光晕
    let shrink = THREE.MathUtils.clamp((6 - modelPx) / 5.5, 0, 1);
    shrink = shrink * shrink * (3 - 2 * shrink);
    const markerPx = 10 - 7.4 * shrink;
    cassiniMarker.material.opacity = Math.max(0, Math.min(1, (6 - modelPx) / 4)) * (1 - 0.1 * shrink);
    const desired = projScale * dCam * (markerPx / hPx);   // 精确屏占 = markerPx（无 ×2 放大系数）
    cassiniMarker.scale.set(Math.max(desired, 0.02), Math.max(desired, 0.02), 1);
    // 遮挡剔除（同太阳标记）：Cassini 藏到行星盘面之后时隐藏亮点
    cassiniMarker.visible = cassiniMarker.material.opacity > 0.01 &&
      !viewOccluded(cassWorld[0], cassWorld[1], cassWorld[2], null);
    updateCassiniAttitude(cassWorld, t);
    // 分离（2004-12-25）：组合体 → 轨道器（without-Huygens）；Huygens 独立飞行（js/huygens.js）
    if (cassiniStack && cassiniOrbiter) {
      const sep = t >= HUYGENS_SEP_ET;
      cassiniStack.visible = !sep;
      cassiniOrbiter.visible = sep;
    }
    // —— 飞船互反射（bounce light，真实光照模式）：受照天线盘 → 虚拟反弹光源 ——
    // 在 updateCassiniAttitude 之后调用（用本帧最新姿态 _attQ）；普通模式不进入。
    // fC = 本帧掩食因子（本影内盘面无光可反弹）
    if (realisticOn && window.CassiniModel) updateCraftBounce(fC);
    if (window.HuygensVis) window.HuygensVis.update(t, camWorld, projScale, hPx, modelFade, trailOrigin);

    // —— 飞船自阴影（真实光照模式）：平行光对准太阳 + 阴影贴图按需重绘 ——
    // 光源/目标均置于相机相对系（浮动原点），方向 = 飞船→太阳。阴影贴图内容
    // 只取决于姿态与太阳方向（相对量，随相机平移不变），但阴影采样矩阵
    // shadow.matrix 仅在重绘时按当时的相机相对坐标计算——暂停时相机一旦
    // 移动/缩放，浮点原点整体平移而矩阵仍映射旧坐标，阴影采样错位：小幅
    // 位移时全船深度比对失败误判入影（整船变黑），大幅位移时采样越出
    // 阴影锥（自阴影消失）。故除时刻变化外，光源相对位置变化（= 相机
    // 移动，阈值 1 cm，滤除数值抖动）也须重绘；视角静止时维持零重绘。
    // 模型不可见（屏占 <1.1px）或真实光照关闭时整条阴影管线休眠，零额外开销。
    // 锚点跟随可见者：阴影正交锥仅 ±14 m，只覆盖锚定体周边。探测器材质同样
    // 经 uPointOff 归零点光、完全依赖本平行光，而惠更斯分离（HUYGENS_SEP_ET）
    // 后独立飞行至数万 km 外——恒锚定卡西尼时探测器落在阴影锥外（r147 锥外
    // 片段返回全亮），自阴影静默失效。按当前可见模型重锚：分离前 probe 可见
    // 性恒 false，huygensMesh.visible 为真即已分离；两者同屏时优先卡西尼
    // （探测器远距优雅降级为无自阴影，与现状一致）。平行光方向全场统一，
    // 重锚仅平移阴影锥，太阳极远方向差可忽略；锚点跳变经 lastShadowLightPos
    // 阈值（1 cm²）自然触发阴影重绘，无需额外标记。
    if (realisticOn &&
        (cassiniModel.visible || (huygensMesh && huygensMesh.visible))) {
      let anchor = _cassWorld;
      if (!cassiniModel.visible && huygensMesh && huygensMesh.visible) {
        const hw = window.HuygensVis && window.HuygensVis.getWorld();
        if (hw) anchor = hw;   // 惯性系日心坐标（与 _cassWorld 同系，太阳位于原点）
      }
      const dS = Math.hypot(anchor[0], anchor[1], anchor[2]) || 1;
      const rx = anchor[0] - camWorld.x,
            ry = anchor[1] - camWorld.y,
            rz = anchor[2] - camWorld.z;
      const ux = -anchor[0] / dS, uy = -anchor[1] / dS, uz = -anchor[2] / dS;
      shipSunLight.position.set(rx + ux * 0.05, ry + uy * 0.05, rz + uz * 0.05);
      shipSunLight.target.position.set(rx, ry, rz);
      if (forceShadowRefresh || t !== lastShadowT ||
          shipSunLight.position.distanceToSquared(lastShadowLightPos) > 1e-10) {
        renderer.shadowMap.needsUpdate = true;   // 本帧渲染前重绘（渲染器内自动复位）
        lastShadowT = t;
        forceShadowRefresh = false;
        lastShadowLightPos.copy(shipSunLight.position);
      }
    }

    // 动态尾迹：轨迹末端实时跟随当前位置（在 updateSoiTrails 之后，需 soiState 与活动窗口）
    updateTrailTail(t, cassTrail, trailK);

    // glows fade when close; mini markers for sub-pixel bodies
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      const d = Math.hypot(
        entry.world[0] - camWorld.x,
        entry.world[1] - camWorld.y,
        entry.world[2] - camWorld.z);
      // —— 近距曝光补偿 —— 行星盘面逼近满屏时按比例压暗表面/云层材质，
      // 抑制 Lambert 亮面削顶（直射光 2.075 × 浅色贴图 → 贴近亮行星满屏白板，
      // 条带细节尽失；旧 1.25R 下限即已出现）。屏占 <0.55 屏高完全不动作，
      // 远观亮度零变化；此后按 (0.55/full)^0.6 平滑压暗，下限 0.42。
      // 只调材质 color 乘子，不影响飞船/光晕/环，模拟眼与相机的曝光适应。
      if (entry.surfMat) {
        const full = (2 * entry.radius / Math.max(d, 1e-6)) / projScale;
        const dim = full > 0.55 ? Math.max(0.42, Math.pow(0.55 / full, 0.6)) : 1;
        entry.surfMat.color.setScalar(dim);
        if (entry.clouds) entry.clouds.material.color.setScalar(dim);
      }
      if (entry.glowShell) {
        // 相机进入光晕壳内时淡出，避免暖纱遮蔽星空（内外壳阈值随各自壳半径：
        // 内壳 2.6R 在 1.5R 起淡（原值即为此，壳半径未变故不动）；外壳 9R 的
        // 阈值 (d/r-1.9)/3.0 → 1.9R 起淡、4.9R 满亮，外冕长晕在中等视距即全亮）
        const r = entry.radius;
        entry.glowShell.material.uniforms.uFade.value =
          Math.min(1, Math.max(0, (d / r - 1.5) / 1.1));
        if (entry.glowShellOuter) {
          entry.glowShellOuter.material.uniforms.uFade.value =
            Math.min(1, Math.max(0, (d / r - 1.9) / 3.0));
        }
      }
      // 大气辉光壳无逐帧 uniform：外视/内视剖面按相机高度在 shader 内交接
      // （atmoHaloShellMaterial），近距地平雾带即坠入段的大气散射
      if (entry.miniMarker) {
        const mp = entry.miniParams;
        const angPx = (2 * entry.radius / Math.max(d, 1e-6)) / projScale * hPx;
        const f = mp.size * Math.max(0, Math.min(1, 1 - angPx / 3.5));
        if (f > 0.3) {
          const ws = projScale * d * (f / hPx);
          let mx = entry.world[0] - camWorld.x,
              my = entry.world[1] - camWorld.y,
              mz = entry.world[2] - camWorld.z;
          if (name === 'sun') {
            // 太阳标记沿视轴向相机前移 1.05R：径向移动不改变屏幕位置、仅改
            // 深度——避开日面前表面的自遮挡后 depthTest 即可启用，遮挡
            // （行星盘面 / 飞船实体）逐像素判定，半掩时平滑裁剪。此前标记
            // 无深度测试 + craftOccluded 中心线补判，视线进入飞船 9m 包围球
            // 的瞬间整点熄灭（土星近旁太阳掠过船体时「突然变暗」的根因，
            // 2026-10-06 用户反馈）
            const k = Math.max(0, 1 - (entry.radius * 1.05) / Math.max(d, 1e-9));
            mx *= k; my *= k; mz *= k;
            entry.miniMarker.visible = true;
          } else {
            // 行星标记无深度测试：被更近行星挡住（射线-球判定，含扁椭球
            // 仿射）或被飞船实体挡住（射线-包围球判定）时一并隐藏
            entry.miniMarker.visible = !viewOccluded(
              entry.world[0], entry.world[1], entry.world[2], name) &&
              !craftOccluded(entry.world[0], entry.world[1], entry.world[2]);
          }
          entry.miniMarker.position.set(mx, my, mz);
          entry.miniMarker.scale.set(ws, ws, 1);
          entry.miniMarker.material.opacity = mp.op0 + (mp.op1 - mp.op0) * (f / mp.size);
        } else {
          entry.miniMarker.visible = false;
        }
      }
    }

    frameCount++;
    updateHdrExposure(performance.now());
    return { cassWorld };
  }

  /* —— HDR 自适应曝光（方案 A 重构：实测优先，解析回退）——
   * 实测路径（HDR RT 管线激活）：测光链从 rtScene 降采样到 1×1（shader 内已
   * 解码线性 + 深空地板），readRenderTargetPixels 每帧 4 字节 → key = hdrLum。
   * 环带/轨迹/掩食全黑等一切真实画面内容自动进 key——旧解析估计只数太阳盘 +
   * 天体盘，环占满画面不响应的问题根治。
   * 解析路径（无浮点扩展 / 普通模式材质注入 / 管线未激活首帧）：旧几何估计
   * 原样保留（key = Σ 景物亮度×屏占 / 全屏），见原注释。
   * 均衡/节奏（用户反馈重标）：key 均衡点 0.045、深空地板 0.0022、τ=0.5s、
   * clamp [0.6, 4.0]、EV ±2 手动补偿（合成期乘 2^ev，与自动量解耦）——夜面
   * key 收敛地板 → E 顶满 4.0，星光底内容 ×4 后可辨。
   * 帧态（每帧）：星光环境底仅真实光照+HDR 生效（本影纯黑×曝光=0，不创造光
   * ——给场景一点真实微光才让夜面「有感」）；日面增益 ×4 仅 RT 管线（8-bit
   * 画布路径硬削顶无意义）；材质级注入 uHdrOn 在 RT 管线期休眠（合成统一
   * 做曝光+ACES，避免双重色调映射），回退路径照旧。 */
  const _hdrSunW = [0, 0, 0];
  function analyticHdrKey() {
    const W = window.innerWidth, H = window.innerHeight;
    const A = W * H;
    const fPx = H / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    let sumLA = 0, covered = 0;
    // 太阳（世界原点）
    {
      const dS = Math.hypot(camWorld.x, camWorld.y, camWorld.z) || 1;
      const rPx = SUN_RADIUS / dS * fPx;
      const sp = screenPosOf(_hdrSunW);
      if (!sp.behind && !viewOccluded(0, 0, 0, 'sun') &&
          sp.x > -rPx && sp.x < W + rPx && sp.y > -rPx && sp.y < H + rPx) {
        const area = Math.min(Math.PI * rPx * rPx, A);
        sumLA += 1.3 * area; covered += area;
      }
    }
    for (const [name, e] of registry) {
      if (name === '__sunLight' || name === 'sun' || !e.radius) continue;
      const sp = screenPosOf(e.world);
      if (sp.behind) continue;
      const rPx = e.radius / Math.max(sp.dist, 1e-9) * fPx;
      if (sp.x < -rPx || sp.x > W + rPx || sp.y < -rPx || sp.y > H + rPx) continue;
      const area = Math.min(Math.PI * rPx * rPx, A);
      // Lambert 相位近似：body→sun（世界原点）与 body→cam 夹角
      const sx = -e.world[0], sy = -e.world[1], sz = -e.world[2];
      const cx = camWorld.x - e.world[0], cy = camWorld.y - e.world[1], cz = camWorld.z - e.world[2];
      const cosPh = (sx * cx + sy * cy + sz * cz) /
        ((Math.hypot(sx, sy, sz) || 1) * (Math.hypot(cx, cy, cz) || 1));
      const lit = 0.5 * (1 + Math.max(-1, Math.min(1, cosPh)));
      sumLA += (0.35 * lit + 0.03 * (1 - lit)) * area;
      covered += area;
    }
    sumLA += 0.006 * Math.max(0, A - covered);
    return sumLA / A;
  }
  /* 聚焦天体测光盒（聚焦全权，20261008d）：CassiniCamera.state.focusName
   *（'cassini' = 飞船本体，其余 = registry 天体）投影到屏幕，盒半边 = 角半径
   * × 环系数（土星 2.41 = A 环外缘/本体半径——环亮部必须进 meter，否则特写
   * 盒只含本体 → 环被吹爆；木/天/海环极暗不参与）。特写时盒封顶全屏 = 数学
   * 等价旧全画面测光；无 14px 下限（飞船等无半径目标保留点测斑）。
   * 离屏/背向 → on=false（测光走解析相位模型——表面亮度与是否在画面内无关）。*/
  const RING_METER = { saturn: 2.41 };
  function updateHdrSubject() {
    const CC = window.CassiniCamera;
    const fname = CC ? CC.state.focusName : 'cassini';
    let w = null, r = 0;
    if (fname === 'cassini') w = _cassWorld;
    else if (fname === 'sun') { w = _hdrSunW; r = SUN_RADIUS; }
    else {
      const e = registry.get(fname);
      if (e && e.world && e.radius) { w = e.world; r = e.radius; }
    }
    if (!w) { _hdrSubject.on = false; return; }
    const sp = screenPosOf(w);
    const W = window.innerWidth, H = window.innerHeight;
    const fPx = H / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)));
    const rPx = r > 0 ? r / Math.max(sp.dist, 1e-9) * fPx : 0;
    // 受照比（夜面星光底补偿用）：Lambert 相位，与画面构图无关
    const sx = -w[0], sy = -w[1], sz = -w[2];
    const cx = camWorld.x - w[0], cy = camWorld.y - w[1], cz = camWorld.z - w[2];
    const cosPh = (sx * cx + sy * cy + sz * cz) /
      ((Math.hypot(sx, sy, sz) || 1) * (Math.hypot(cx, cy, cz) || 1));
    _hdrSubject.lit = fname === 'sun' ? 1 : 0.5 * (1 + Math.max(-1, Math.min(1, cosPh)));
    if (sp.behind) { _hdrSubject.on = false; return; }
    // 点目标（飞船，r=0）不走盒实测（20261009b）：14px 点测斑在 64² 测光图上
    // 只落 1-2 纹素，49 tap 全部命中同一像素——lumS = 单像素亮度（镜面反光
    // 可达 0.5-1.5），E 随姿态/反光在 0.23↔1.59 间逐帧乱跳，且远景下飞船
    // 纹素明暗随机。改走解析相位模型（alb 0.22 → E=1.59 稳定），与回退路径
    // 固有语义一致；lit 已在上面更新，夜面补偿不受影响。
    if (r <= 0) { _hdrSubject.on = false; return; }
    // 盒半边 = 角半径 × 环系数，封顶全屏（点目标已在上面提前返回）
    const half = Math.min(rPx * (RING_METER[fname] || 1), 0.5 * Math.min(W, H));
    if (half <= 0 || sp.x < -half || sp.x > W + half || sp.y < -half || sp.y > H + half) {
      _hdrSubject.on = false; return;
    }
    const u = sp.x / W, v = 1 - sp.y / H;   // GL uv（v=1 画面顶）
    const hu = Math.min(0.5, half / W), hv = Math.min(0.5, half / H);
    _hdrSubject.on = true;
    _hdrSubject.u0 = u - hu; _hdrSubject.u1 = u + hu;
    _hdrSubject.v0 = v - hv; _hdrSubject.v1 = v + hv;
    _hdrSubject.big = r > 0 ? rPx >= 6 : true;   // 亚像素目标 64² 图采样不到 → 解析模型
  }
  /* 回退路径与聚焦盒无效时的聚焦天体亮度估计：Lambert 相位模型，**不乘屏占
   * 且与画面构图无关**（聚焦全权）——离屏/亚像素目标照常给出表面亮度，只有
   * 目标不存在（-1）才落到帧测光兜底。
   * 跨路径一致性标定（probe_subject 实测对齐 RT 盒 lumS）：
   *   alb 覆盖——地球云层实测盒 0.364 vs 素盘 0.192（E 0.93 vs 1.59），视觉
   *   反照率 earth 0.68 / venus 0.65 / jupiter 0.50；
   *   土星环背光项——环亮部进 RT 盒（RING_METER 2.41）但不进素盘模型，掩食
   *   RT E≈1.14 vs 回退 1.59：ringLum = 0.45×(1−lit)（薄环前向散射，背光侧
   *   亮），与行星项取 max（昼侧环项≈0 不干扰）。 */
  const SUBJECT_ALB = { earth: 0.68, venus: 0.65, jupiter: 0.50 };
  function analyticSubjectLum() {
    const CC = window.CassiniCamera;
    const fname = CC ? CC.state.focusName : 'cassini';
    let w = null, alb = 0.35, night = 0.03;
    if (fname === 'cassini') { w = _cassWorld; alb = 0.22; }
    else if (fname === 'sun') return 1.3;   // 日面本体亮度（相位无意义）
    else {
      const e = registry.get(fname);
      if (e && e.world) { w = e.world; alb = SUBJECT_ALB[fname] || alb; }
    }
    if (!w) return -1;
    const sx = -w[0], sy = -w[1], sz = -w[2];
    const cx = camWorld.x - w[0], cy = camWorld.y - w[1], cz = camWorld.z - w[2];
    const cosPh = (sx * cx + sy * cy + sz * cz) /
      ((Math.hypot(sx, sy, sz) || 1) * (Math.hypot(cx, cy, cz) || 1));
    const lit = 0.5 * (1 + Math.max(-1, Math.min(1, cosPh)));
    const planet = alb * lit + night * (1 - lit);
    if (fname === 'saturn') return Math.max(planet, 0.45 * (1 - lit));
    return planet;
  }
  function updateHdrExposure(now) {
    // 帧态：管线激活 = 开关 && 真实光照 && 浮点 RT 就绪（renderPost 置 hdrPathOn）
    const pipeline = hdrEnabled && realisticOn && hdrPathOn;
    if (starAmb) starAmb.intensity = (realisticOn && hdrEnabled) ? hdrCfg.star : 0;
    if (starMat) starMat.uniforms.uStarDim.value = pipeline ? 0.45 : 1;
    if (sunMat && sunMatBase) sunMat.color.copy(sunMatBase).multiplyScalar(pipeline ? 4.0 : 1.0);
    hdrU.uHdrOn.value = (hdrEnabled && !pipeline) ? 1 : 0;
    if (!hdrEnabled) { hdrU.uExposure.value = 1; hdrLastNow = 0; return; }
    // 聚焦全权（20261008d 重构，用户拍板）：唯一基准 = 聚焦天体在视野中的
    // 亮度，E = keyS / max(meter_focus, anchorS)，与构图/背景/距离完全解耦。
    // meter_focus 三级来源：
    //   ① 聚焦盒实测（RT 管线，hdrLumS ≥0）——特写盒封顶全屏 ≈ 旧全画面测光，
    //      已批准特写基准自然保留；远景盒缩小只含天体，黑空不稀释；
    //   ② 解析相位模型（盒无效：亚像素/纯暗面/离屏/回退路径）——常数控
    //      制在 keyAS/anchorAS（与 RT 常数各自独立标定，同视角 E 同量级）；
    //   ③ 帧测光兜底（连聚焦目标都不存在——实践中几乎不可达）。
    // 夜面星光底补偿：聚焦天体受照比 <25% 时按比例抬升 starAmb（最多
    // nightFill 倍）——E 向亮部看齐后夜面内容不至漆黑（掩食观感折衷）。
    updateHdrSubject();
    const litF = _hdrSubject.lit;
    const nf = 1 + (hdrCfg.nightFill - 1) * (1 - Math.min(1, litF / 0.25));
    starAmb.intensity = (realisticOn && hdrEnabled) ? hdrCfg.star * nf : 0;
    let targetBase;
    if (pipeline && hdrLumS >= 0) {
      // 环背光下限（20261009b，与解析路径 analyticSubjectLum 同项同域——keyS=keyAS）：
      // 薄残月视角盒均值被黑空稀释（实测 0.12），环亮弧吹爆；0.45×(1−lit) 是
      // 环前向散射的解析模型值，只在盒低于它（稀释）时生效。掩食场景盒 0.335 ≈
      // 环项 0.30 → max 不变（E 1.04 保持原验收值），残月场景 0.123→0.41 修复
      let mS = hdrLumS;
      const CCv = window.CassiniCamera;
      if (litF < 0.5 && CCv && CCv.state.focusName === 'saturn') {
        mS = Math.max(mS, 0.45 * (1 - litF));
      }
      targetBase = hdrCfg.keyS / Math.max(mS, hdrCfg.anchorS);
    } else {
      const sA = analyticSubjectLum();
      if (sA >= 0) targetBase = hdrCfg.keyAS / Math.max(sA, hdrCfg.anchorAS);
      else if (pipeline && hdrLum >= 0) targetBase = hdrCfg.key / Math.max(hdrLum, hdrCfg.anchor);
      else targetBase = hdrCfg.keyA / Math.max(analyticHdrKey(), hdrCfg.anchorA);
    }
    // EV 补偿：RT 管线在合成 shader 乘 2^ev（uEv）；回退路径（材质注入）无合成
    // pass，折进曝光目标——两条路径 EV 语义一致
    const evMul = pipeline ? 1 : Math.pow(2, hdrCfg.ev);
    const target = THREE.MathUtils.clamp(
      targetBase * evMul, hdrCfg.min, hdrCfg.max);
    if (hdrLastNow === 0) hdrU.uExposure.value = target;
    else {
      const dt = Math.min(0.1, (now - hdrLastNow) / 1000);
      hdrU.uExposure.value += (target - hdrU.uExposure.value) * (1 - Math.exp(-dt / hdrCfg.tau));
    }
    hdrLastNow = now;
  }
  function setHdr(on) {
    hdrEnabled = !!on;
    hdrLastNow = 0;                 // 开启首帧直接跳到目标曝光
    if (!on) hdrU.uExposure.value = 1;
  }

  /* 真实自转 + 潮汐锁定（IAU 数据，SPIN 表） */
  const _q1 = new THREE.Quaternion();
  const _v1 = new THREE.Vector3();
  function applySpin(t) {
    for (const [name, entry] of registry) {
      if (name === '__sunLight') continue;
      const s = SPIN[name];
      if (!s || !entry.mesh) continue;
      if (s.lock && entry.parent) {
        const p = registry.get(entry.parent);
        if (p) {
          _v1.set(p.world[0] - entry.world[0], p.world[1] - entry.world[1], p.world[2] - entry.world[2]);
          entry.tiltGroup.getWorldQuaternion(_q1).invert();
          _v1.applyQuaternion(_q1);
          // SphereGeometry 的 equirect 中心（u=0.5 = 本初子午线/月球正面）在网格
          // 局部 +X 轴：rotation.y 须让 +X 指向母星。旧式 atan2(x,z) 指 +Z，
          // 正面恒偏 90°（月球朝向地球的是西侧月海而非正面中心）
          entry.mesh.rotation.y = Math.atan2(-_v1.z, _v1.x);
          continue;
        }
      }
      let ang = s.w0 * D2R + TAU * t / s.period;
      ang = ang % TAU;
      entry.mesh.rotation.y = ang;
    }
    // 地球云层：起始相位与地表一致（w0），角速度 = 地表 × (1 + 漂移倍率)，
    // 漂移倍率为负 → 云系相对地表向西移动（信风方向），量级不变、方向与东漂相反
    const earth = registry.get('earth');
    if (earth && earth.clouds) {
      const se = SPIN.earth;
      earth.clouds.rotation.y = (se.w0 * D2R + TAU * t / se.period * (1 + EARTH_CLOUD_DRIFT)) % TAU;
    }
  }

  /* 行星本影掩食因子（item 6）：0 = 全食（本影），1 = 无食。
   * 由卡西尼处太阳与行星的视角半径、角距解算：θ ≤ rp−rs 全食、
   * θ ≥ rp+rs 无食，其间线性软过渡（半影）。对全部天体取最暗值。 */
  const SUN_RADIUS = 696000;
  function eclipseFactor(w) {
    const dC = Math.hypot(w[0], w[1], w[2]);
    if (dC <= SUN_RADIUS) return 0;
    const rs = Math.asin(SUN_RADIUS / dC);
    let f = 1;
    for (const [name, e] of registry) {
      if (name === '__sunLight' || name === 'sun' || !e.radius) continue;
      const px = e.world[0], py = e.world[1], pz = e.world[2];
      const t = (px * w[0] + py * w[1] + pz * w[2]) / dC;   // 行星中心在日→天体射线上的投影距
      if (t <= 0 || t >= dC) continue;                      // 行星须位于太阳与天体之间
      const dx = px - w[0], dy = py - w[1], dz = pz - w[2];
      const dPl = Math.hypot(dx, dy, dz);
      if (dPl < e.radius) return 0;                          // 已撞入行星本体
      const rp = Math.asin(Math.min(1, e.radius / dPl));
      const cosT = (-w[0] * dx - w[1] * dy - w[2] * dz) / (dC * dPl);
      const th = Math.acos(Math.max(-1, Math.min(1, cosT)));
      const ff = (th - (rp - rs)) / (2 * rs);
      if (ff < f) f = ff <= 0 ? 0 : Math.min(1, ff);
      if (f === 0) return 0;
    }
    return f;
  }

  /* —— 行星反照光（真实光照模式）：近距行星反射的太阳光照明飞船 ——
   * 物理量级 E_shine/E_sun ≈ α_g × (R/d)² × k：几何反照率 × 行星盘立体角占比
   * (R/d)² × 相位亮度 k = (1+cosα)/2。α 为行星侧相位角（日-行星-飞船）：d≪AU
   * 时它与飞船处日-行星张角互补，取错会使明暗反相；飞船在向日面上空 α→0
   * 见全相 k→1，行星位于飞船与太阳之间（飞船在夜面上空）α→180° k→0 只见
   * 夜面，与 eclipseFactor 本影判定自洽。逐帧取贡献最大
   * 的天体：Grand Finale 近土点 d≈1.06R 时 (R/d)²≈0.9，土照可达直射阳光四成；
   * 卫星飞掠（Enceladus 25 km 掠过等）同一模型自动生效。
   * 照明经 CassiniModel.setShine 注入飞船材质（包裹漫射 + 金属镜面）而非场景
   * 光源——场景光会泄漏到行星材质，材质注入与模型级补光（injectFill）同一
   * 惯例只进飞船。包裹宽度 w = sin(行星角半径) = R/d：行星是扩展光源，张角
   * 越大光越软（w→1 占满天空退化为半球环境光，w→0 远距退化为平行光），物理
   * 照明截止角 90°+γ 处精确归零。方向按相机四元数转入视图空间（同大气
   * uSunDirView 惯例）。色调与亮度随位置实时解算：按飞船天底点（偏向日面，
   * 相位越亏越贴向日下点——亮面才是反照光的实际来源）采样行星表面贴图本色，
   * 地球海洋→深蓝偏暗、大陆→土黄/绿，气态巨行星随纬度取云带色；行星阴影区
   * （夜面）面元按局地光照加权趋零，反照光随之减弱；贴图未就绪/缺失回退
   * SHINE_TINT 静态色。 */
  const SHINE_ALBEDO = {
    saturn: 0.47, jupiter: 0.52, earth: 0.37, venus: 0.67, mars: 0.25,
    mercury: 0.14, moon: 0.14, neptune: 0.41, uranus: 0.48, titan: 0.22,
    enceladus: 1.2, rhea: 0.65, dione: 0.55, tethys: 0.8, mimas: 0.6, iapetus: 0.30,
  };
  const SHINE_TINT = {
    saturn: [1.0, 0.92, 0.74], jupiter: [1.0, 0.93, 0.80],
    earth: [0.72, 0.82, 1.0], venus: [1.0, 0.95, 0.82], mars: [1.0, 0.83, 0.65],
    titan: [1.0, 0.82, 0.55],
  };
  /* —— item 7 暗面土照：本影内暗面残差反照光 ——
   * 原模型在飞船进入行星本影时反照光按相位 k→0 熄灭（看到的是行星夜面），
   * 飞船暗面严格全黑。物理上本影内仍有两路真实光源：①环照——土星环大部分
   * 位于本影之外（本影在环面处的影带很窄），环冰反光环绕飞船；②大气边缘
   * 散射——太阳光擦着行星limb折射/散射进影锥（真探 frames 里呈橙红光环）。
   * 二者是围绕行星中心的扩展源，量级远小于直射与全相反照光，故建模为对既有
   * 反照光链路的残差补项：iRes = α_g·(R/d)²·K_ecl·(1−f)。f 为掩食因子
   * （eclipseFactor，1=无食 → 补项归零，严格不污染非掩食段），K_ecl 校准
   * 全食时残差 ≈ 直射阳光的 4–5%（Grand Finale 近土点 (R/d)²≈0.89 时
   * iRes ≈ 0.47×0.89×0.10 ≈ 0.042）。色调取静态值（环冰偏暖金；地球大气
   * 边缘为橙红暮光——贴图采样在本影内会给出全零夜面色，不可用）。 */
  const SHINE_ECL = { saturn: 0.10, jupiter: 0.05, earth: 0.06 };
  const SHINE_ECL_TINT = {
    saturn: [1.0, 0.94, 0.82], jupiter: [1.0, 0.90, 0.75], earth: [1.0, 0.62, 0.40],
  };
  /* —— 位置相关色调与亮度：表面贴图 CPU 采样 ——
   * 每天体懒抽取一张 128×64 equirect 缩略图（image/canvas 统一走 drawImage，
   * 贴图就绪前逐帧重试），并记录其全球平均亮度 lum（线性域）。逐帧在局部切
   * 平面取天底 ±10° 共 5 点双线性采样，每点先按贴图编码线性化、再按局地朗伯
   * 光照 max(0, N·L) 加权累加——行星阴影区（夜面）面元权重趋零，反照光随之
   * 减弱：飞掠晨昏线时变暗、深入夜面时近乎熄灭（月球/卫星进入地影等掩食
   * 几何下同理自洽）。加权和除以 5·lum（线性域）锚定：全球均亮面元 → 亮度
   * ≈1，云层冰面高于 1（钳 3），海洋暗色地质低于 1（伊阿珀托斯明暗两面对比
   * 可达数倍）；总体量级仍由 SHINE_ALBEDO
   * 标量控制。经纬度约定与 applySpin 一致：网格局部 +X 轴 = 贴图中心（本初
   * 子午线），行 0 = 北极（flipY 贴图顶行）。sRGB 贴图（loadTex）按 sRGB
   * 曲线线性化，proc 画布贴图本就按线性解释。贴图未就绪/缺失回退 SHINE_TINT
   * 静态色。 */
  const _shineAcc = [0, 0, 0];
  const _shineTex = [0, 0, 0];
  const _shineQ = new THREE.Quaternion();
  const _shineNadir = new THREE.Vector3();
  const _shineSunDir = new THREE.Vector3();
  const _shineSmp = new THREE.Vector3();
  const _shineS = new THREE.Vector3();
  const _shineT1 = new THREE.Vector3();
  const _shineT2 = new THREE.Vector3();
  function ensureShineMap(e) {
    if (e._shineMap !== undefined) return e._shineMap;
    const map = e.mesh && e.mesh.material && e.mesh.material.map;
    if (!map) { e._shineMap = null; return null; }   // 无贴图天体：永久回退静态色
    const img = map.image;
    if (!img || !img.width) return undefined;        // 贴图未就绪，下帧重试
    const W = 128, H = 64;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, W, H);
    const data = ctx.getImageData(0, 0, W, H).data;
    const srgb = map.encoding === THREE.sRGBEncoding;
    const dec = (v) => srgb
      ? (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
      : v;                                       // proc 画布贴图本就按线性解释
    let lsum = 0;
    for (let i = 0; i < data.length; i += 4) {
      // 全球平均亮度取线性域（与采样一致）：先解码再算亮度
      lsum += 0.2126 * dec(data[i] / 255) +
              0.7152 * dec(data[i + 1] / 255) +
              0.0722 * dec(data[i + 2] / 255);
    }
    e._shineMap = {
      d: data, w: W, h: H,
      lum: lsum / (W * H),                           // 全球平均亮度（线性域，采样锚点）
      srgb,
      off: (map.offset && map.offset.x) || 0,        // equirect 经度偏移（Iapetus）
    };
    return e._shineMap;
  }
  function shineTexel(m, u, rowF, out) {
    const W = m.w, H = m.h, d = m.d;
    const x = ((u % 1) + 1) % 1 * W;
    const y = Math.min(Math.max(rowF, 0), H - 1);
    const x0 = Math.floor(x) % W, y0 = Math.floor(y);
    const fx = x - Math.floor(x), fy = y - y0;
    const x1 = (x0 + 1) % W, y1 = Math.min(y0 + 1, H - 1);
    const i00 = (y0 * W + x0) * 4, i10 = (y0 * W + x1) * 4;
    const i01 = (y1 * W + x0) * 4, i11 = (y1 * W + x1) * 4;
    for (let c = 0; c < 3; c++) {
      const a = d[i00 + c] + (d[i10 + c] - d[i00 + c]) * fx;
      const b = d[i01 + c] + (d[i11 + c] - d[i01 + c]) * fx;
      out[c] = a + (b - a) * fy;
    }
  }
  function sampleShineTint(e, k, cdx, cdy, cdz, out) {
    const m = ensureShineMap(e);
    if (!m) return false;
    // 天底（行星中心→飞船）与日面方向转入网格局部系（含倾角 + 当前自转角）
    e.mesh.getWorldQuaternion(_shineQ).invert();
    _shineNadir.set(-cdx, -cdy, -cdz).applyQuaternion(_shineQ);
    const se = registry.get('sun');
    if (se) {
      _shineSunDir.set(
        se.world[0] - e.world[0], se.world[1] - e.world[1], se.world[2] - e.world[2]
      ).applyQuaternion(_shineQ).normalize();
    } else {
      _shineSunDir.set(0, 0, 0);
    }
    // 采样点自天底向日面偏置：可见亮面随相位亏缺向日侧边缘退缩为新月，
    // 偏置 ~tan(α/2)·R 无上限以始终落在被照亮面（亮度衰减由相位因子 k 负责），
    // α = 日-行星-飞船张角（k = (1+cosα)/2）
    const alpha = Math.min(Math.PI - 1e-4,
      Math.acos(Math.max(-1, Math.min(1, 2 * k - 1))));
    const bias = 0.5 * Math.tan(alpha / 2);
    _shineSmp.copy(_shineNadir).addScaledVector(_shineSunDir, bias).normalize();
    // 局部切平面标架：天底点 + 沿表面 ±10°（东/北）共 5 点抑海岸线跳变
    _shineT1.set(0, 1, 0);
    if (Math.abs(_shineSmp.y) > 0.99) _shineT1.set(1, 0, 0);
    _shineT2.crossVectors(_shineSmp, _shineT1).normalize();   // 东
    _shineT1.crossVectors(_shineT2, _shineSmp).normalize();   // 北
    const acc = _shineAcc;
    acc[0] = acc[1] = acc[2] = 0;
    const dt = Math.tan(10 / 180 * Math.PI);
    let lamSum = 0;
    for (let i = 0; i < 5; i++) {
      _shineS.copy(_shineSmp);
      if (i & 3) {
        _shineS.addScaledVector((i & 1) ? _shineT2 : _shineT1, (i & 2) ? -dt : dt)
          .normalize();
      }
      const lam = Math.max(0, _shineS.dot(_shineSunDir));   // 局地朗伯光照
      if (lam <= 0) continue;                               // 阴影面元不反光
      lamSum += lam;
      const u = 0.5 + Math.atan2(_shineS.z, _shineS.x) / TAU + m.off;
      const row = Math.acos(Math.max(-1, Math.min(1, _shineS.y))) / Math.PI * (m.h - 1);
      shineTexel(m, u, row, _shineTex);
      for (let c = 0; c < 3; c++) {
        // 先线性化再加权：反射亮度 ∝ 反照率 × 局地光照，均在线性域
        const v = _shineTex[c] / 255;
        acc[c] += (m.srgb
          ? (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4))
          : v) * lam;
      }
    }
    // 锚定：采样均值/全球均值（acc 与 lum 均为线性域 0..1）
    const inv = 1 / (5 * Math.max(m.lum, 0.002));
    let lr = acc[0] * inv, lg = acc[1] * inv, lb = acc[2] * inv;
    // 亮度钳制：云面/冰面可高于全球均值，钳 3 防局部爆亮（等比缩保色相）
    const lum2 = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
    const cs = lum2 > 3 ? 3 / lum2 : 1;
    out[0] = lr * cs; out[1] = lg * cs; out[2] = lb * cs;
    _shineDbgSmp[0] = _shineSmp.x; _shineDbgSmp[1] = _shineSmp.y; _shineDbgSmp[2] = _shineSmp.z;
    _shineDbgSun[0] = _shineSunDir.x; _shineDbgSun[1] = _shineSunDir.y; _shineDbgSun[2] = _shineSunDir.z;
    shineDebug.lam = lamSum / 5;
    return true;
  }
  const _shineDir = new THREE.Vector3();
  const _sunDirV = new THREE.Vector3();   // 飞船→太阳 视图空间方向（env IBL 暗面门禁）
  const _shineCol = new THREE.Vector3();
  const _shineTint = [1, 1, 1];
  const _shineDbgCraft = [0, 0, 0], _shineDbgSmp = [0, 0, 0], _shineDbgSun = [0, 0, 0];
  const shineDebug = {
    body: null, tint: null, i: 0, dKm: 0, alphaDeg: 0,
    resI: 0, resF: 1,   // item 7 暗面残差：强度与掩食因子（无残差时 resI=0/resF=1）
    craft: _shineDbgCraft, smp: _shineDbgSmp, sunL: _shineDbgSun, lam: 0,
  };   // 调试探针（CassiniScene.shineDebug）；craft/smp/sunL 为复用缓冲，仅即时读取
  /* 逐天体取贡献最大的反照光天体（对给定飞船位置解算；分离后轨道器与
   * 探测器位置可差数万 km——Titan 进入日 ~6×10⁴ km，同一解算只对解算位置
   * 正确——轨道器/探测器各自调用一次）。返回 null 表示无有效贡献。 */
  function solveShine(world) {
    let best = 0, bestName = null, bestEntry = null, bk = 0, bdx = 0, bdy = 0, bdz = 0, bw = 0,
        bdKm = 0, bAlpha = 0;
    for (const [name, e] of registry) {
      if (name === '__sunLight' || name === 'sun' || !e.radius) continue;
      const dx = e.world[0] - world[0],
            dy = e.world[1] - world[1],
            dz = e.world[2] - world[2];
      const d = Math.hypot(dx, dy, dz);
      if (d <= e.radius) continue;            // 已撞入行星本体（掩食因子已归零）
      const ratio = e.radius / d;
      // 行星侧相位角 α（日-行星-飞船）：dx·e.world = (行星→飞船)·(行星→太阳)，
      // 日心系太阳在原点。α→0 飞船在向日面上空见全相 k→1；α→180° 行星位于
      // 飞船与太阳之间只见夜面 k→0，与 eclipseFactor 本影判定自洽
      const cosA = Math.max(-1, Math.min(1,
        (dx * e.world[0] + dy * e.world[1] + dz * e.world[2]) /
        (d * (Math.hypot(e.world[0], e.world[1], e.world[2]) || 1))));
      const k = 0.5 * (1 + cosA);
      const c = (SHINE_ALBEDO[name] || 0.4) * ratio * ratio * k;
      if (c > best) {
        best = c; bestName = name; bestEntry = e; bk = k; bw = ratio; bdKm = d; bAlpha = cosA;
        bdx = dx / d; bdy = dy / d; bdz = dz / d;   // 飞船→行星单位向量
      }
    }
    if (best <= 1e-4) return null;
    return { name: bestName, entry: bestEntry, i: best, k: bk, w: bw,
             dKm: bdKm, cosA: bAlpha, dx: bdx, dy: bdy, dz: bdz };
  }

  /* 解算结果 → 视图空间方向/颜色；最终色调写入 outTint（调试探针读取） */
  function applyShine(s, outDir, outCol, outTint) {
    let tint = SHINE_TINT[s.name] || [1, 1, 1];
    if (sampleShineTint(s.entry, s.k, s.dx, s.dy, s.dz, outTint)) tint = outTint;
    outTint[0] = tint[0]; outTint[1] = tint[1]; outTint[2] = tint[2];
    const I = SUN_INTENSITY * s.i;
    outDir.set(s.dx, s.dy, s.dz).applyQuaternion(_camQInv);
    outCol.set(tint[0] * I, tint[1] * I, tint[2] * I);
  }

  /* —— item 7 暗面土照：本影内残差反照光解算 ——
   * 取 SHINE_ECL 系数天体中 α_g·(R/d)² 最大者（不乘相位 k——残差的光源是
   * 环面/大气边缘而非行星盘亮面，本影内 k≈0 正是它要补的场景），量级再乘
   * (1−f)：f=1（无食）严格归零，全食 f=0 取满。方向与行星反照光同向（朝
   * 行星中心——环/大气边缘光源围绕行星中心分布，一阶近似取质心方向）。 */
  function solveEclResidual(world, f) {
    if (f === undefined || f >= 1) return null;
    let best = 0, bestName = null, bestE = null, bdKm = 0, bcosA = 0;
    for (const [name, e] of registry) {
      if (!SHINE_ECL[name] || !e.radius) continue;
      const dx = e.world[0] - world[0],
            dy = e.world[1] - world[1],
            dz = e.world[2] - world[2];
      const d = Math.hypot(dx, dy, dz);
      if (d <= e.radius) continue;            // 已撞入行星本体
      const ratio = e.radius / d;
      const c = (SHINE_ALBEDO[name] || 0.4) * ratio * ratio * SHINE_ECL[name];
      if (c > best) {
        best = c; bestName = name; bestE = e; bdKm = d;
        bcosA = Math.max(-1, Math.min(1,
          (dx * e.world[0] + dy * e.world[1] + dz * e.world[2]) /
          (d * (Math.hypot(e.world[0], e.world[1], e.world[2]) || 1))));
      }
    }
    if (!bestE || best <= 1e-5) return null;
    return { name: bestName, entry: bestE, dKm: bdKm, w: bestE.radius / bdKm,
             cosA: bcosA, iRes: best * (1 - f),
             dx: (bestE.world[0] - world[0]) / bdKm,
             dy: (bestE.world[1] - world[1]) / bdKm,
             dz: (bestE.world[2] - world[2]) / bdKm };
  }
  /* 残差 → 颜色累加（方向仅在既有反照光缺失时才写入 outDir——两者指向同一天体）。
   * 返回 1 表示有残差（着色端 uShineRes 置 1 启用暗面补项）。 */
  function applyEclResidual(s, outDir, outCol, haveDir) {
    if (!haveDir) outDir.set(s.dx, s.dy, s.dz).applyQuaternion(_camQInv);
    const tint = SHINE_ECL_TINT[s.name] || [1, 1, 1];
    const I = SUN_INTENSITY * s.iRes;
    outCol.x += tint[0] * I; outCol.y += tint[1] * I; outCol.z += tint[2] * I;
    return 1;
  }

  const _shineDirH = new THREE.Vector3();
  const _shineColH = new THREE.Vector3();
  const _shineTintH = [1, 1, 1];
  /* —— 行星盘镜面反射（真实光照，cassini_model.js setReflections 注入渲染）——
   * 按飞船位置遍历天体、挑角半径最大的至多 REFL_MAX 个（<REFL_MIN_RAD 不入
   * 槽），相位照度比 k 与 solveShine 同式。色调复用 sampleShineTint（与反照
   * 光同源的表面贴图采样，晨昏线局地光照权重自洽），缺失回退 SHINE_TINT。
   * 亮度 = 色调 × REFL_SCALE × k：镜面反射保持盘面辐亮度不随距离衰减（月球
   * 在镜中的像与抬头看一样亮），REFL_SCALE ≈ SUN_INTENSITY/π × 可见盘面平均
   * 朗伯因子 2/3。方向按相机四元数转入视图空间（_camQInv，同 applyShine），
   * 着色端逐像素 reflect(−视线,法线) 命中角盘 → 相机移动时反射像实时滑动。
   * 在 updatePlanetShine 开头调用：调试探针缓冲（smp/sunL/lam）随后被反照光
   * 解算覆写，面板语义保持反照光视角。槽位对象预分配复用，仅标量/引用重建。 */
  const REFL_MAX = 3;
  const REFL_SCALE = 0.44;
  const REFL_MIN_RAD = 0.005;
  const reflCand = [];
  const reflSlotsSC = Array.from({ length: REFL_MAX },
    () => ({ dir: new THREE.Vector3(), col: new THREE.Vector3(), rad: 0 }));
  const reflSlotsH = Array.from({ length: REFL_MAX },
    () => ({ dir: new THREE.Vector3(), col: new THREE.Vector3(), rad: 0 }));

  function solveReflections(world, slots) {
    reflCand.length = 0;
    for (const [name, e] of registry) {
      if (name === '__sunLight' || name === 'sun' || !e.radius) continue;
      const dx = e.world[0] - world[0],
            dy = e.world[1] - world[1],
            dz = e.world[2] - world[2];
      const d = Math.hypot(dx, dy, dz);
      if (d <= e.radius) continue;            // 已撞入行星本体
      const rad = Math.asin(Math.min(1, e.radius / d));
      if (rad < REFL_MIN_RAD) continue;
      const cosA = Math.max(-1, Math.min(1,
        (dx * e.world[0] + dy * e.world[1] + dz * e.world[2]) /
        (d * (Math.hypot(e.world[0], e.world[1], e.world[2]) || 1))));
      reflCand.push({ e, rad, k: 0.5 * (1 + cosA), dx: dx / d, dy: dy / d, dz: dz / d });
    }
    reflCand.sort((a, b) => b.rad - a.rad);   // 镜像显著度 = 角盘大小，按角半径取前 N
    let n = 0;
    for (; n < REFL_MAX && n < reflCand.length; n++) {
      const c = reflCand[n], slot = slots[n];
      slot.rad = c.rad;
      slot.dir.set(c.dx, c.dy, c.dz).applyQuaternion(_camQInv);
      if (!sampleShineTint(c.e, c.k, c.dx, c.dy, c.dz, _shineTint)) {
        const t = SHINE_TINT[c.e.name] || [1, 1, 1];
        _shineTint[0] = t[0]; _shineTint[1] = t[1]; _shineTint[2] = t[2];
      }
      const I = REFL_SCALE * c.k;
      slot.col.set(_shineTint[0] * I, _shineTint[1] * I, _shineTint[2] * I);
    }
    for (; n < REFL_MAX; n++) slots[n].rad = 0;   // 空槽旁路（着色端按 rad>0 判定）
  }

  function updateCraftReflections(hw) {
    if (liveEnvOn) {
      // 实时 cube 环境已含行星盘像（带云形/环细节），解析角盘项关闭避免双计；
      // 槽位清零走着色端旁路
      window.CassiniModel.setReflections(null);
      window.CassiniModel.setProbeReflections(null);
      return;
    }
    solveReflections(_cassWorld, reflSlotsSC);
    window.CassiniModel.setReflections(reflSlotsSC);
    if (hw) {
      solveReflections(hw, reflSlotsH);
      window.CassiniModel.setProbeReflections(reflSlotsH);
    } else {
      window.CassiniModel.setProbeReflections(null);
    }
  }

  /* —— 飞船互反射（bounce light，真实光照模式）——
   * 受照天线盘近似为单点虚拟光源，补上阴影贴图覆盖不到的互反射光路：
   * 盘面受照 → 反弹进机身背光面/盘自身暗区（真实照片背光面互反照读数约为
   * 受照面的 3–10%；直射遮挡已由 shipSunLight 阴影贴图承担，本项只补间接光，
   * 普通模式补光/环境光已覆盖，无需注入）。复用行星反照光注入惯例
   * （CassiniModel.setBounce → aomap 注入块）：场景点光在真实光照下被
   * uPointOff 归零、场景级灯会泄漏到行星暗面，均不可用。解算要点：
   *   锚点 = dish_AO 网格包围盒中心（加载期实测，体轴系 km）→ 世界系
   *     （_attQ 姿态，在 updateCassiniAttitude 之后调用保证本帧值）→
   *     视图空间（_camQInv，同 _sunDirV 惯例；浮动原点 = 纯平移，场景系
   *     位置 + camWorld 即世界系，方向/位置同用 camQInv 变换）；
   *   受照因子 = |dot(盘轴, 至日向)|（盘开口轴 = 体轴 +Z；凹面/凸背受照均
   *     反弹，盘缘侧对太阳 |nl|→0 自然熄灭，阈值 0.02 滤数值噪声）；
   *   强度 = SUN_INTENSITY × 盘反照率 0.55 × 受照因子 × 掩食因子 fC
   *     （本影内盘面无光可反弹）——距离衰减在着色端按点对点计算；
   *   模型不可见（屏占 <1.1px）整项置零。 */
  const _bAxisW = new THREE.Vector3();
  const _bAnchorW = new THREE.Vector3();
  const _bPosV = new THREE.Vector3();
  const _bCol = new THREE.Vector3();
  function updateCraftBounce(fC) {
    if (window.__bounceOff) { window.CassiniModel.setBounce(null); return; }   // A/B 取证钩子
    if (!cassiniModel.visible) { window.CassiniModel.setBounce(null); return; }
    const seSun = registry.get('sun');
    const anchor = window.CassiniModel.getDishAnchor();
    if (!seSun || !anchor) { window.CassiniModel.setBounce(null); return; }
    const sx = seSun.world[0] - _cassWorld[0];
    const sy = seSun.world[1] - _cassWorld[1];
    const sz = seSun.world[2] - _cassWorld[2];
    const sl = Math.hypot(sx, sy, sz) || 1;
    _bAxisW.set(0, 0, 1).applyQuaternion(_attQ);
    const nl = (_bAxisW.x * sx + _bAxisW.y * sy + _bAxisW.z * sz) / sl;
    const lit = Math.abs(nl);
    if (lit < 0.02) { window.CassiniModel.setBounce(null); return; }
    // 受照区质心偏移：真实互反射源是「受照带」而非盘心——太阳斜照时受照区
    // 滑向盘缘，虚拟光源沿日向的盘面内分量偏移 r×|perp|（r=盘半径，日向近轴
    // 时整面受照回盘心）。近距衰减才有真实感：暗区贴近受照带（0.3–1 m）时
    // 衰减 ~0.5–0.2，远离时快速收敛
    let px = sx / sl - _bAxisW.x * nl;
    let py = sy / sl - _bAxisW.y * nl;
    let pz = sz / sl - _bAxisW.z * nl;
    const pl = Math.hypot(px, py, pz);
    const off = anchor.r * Math.min(1, pl);
    _bAnchorW.copy(anchor.pos).applyQuaternion(_attQ);
    if (pl > 1e-6) {
      const k = off / pl;
      _bAnchorW.x += px * k;
      _bAnchorW.y += py * k;
      _bAnchorW.z += pz * k;
    }
    _bPosV.set(_bAnchorW.x + _cassWorld[0] - camWorld.x,
               _bAnchorW.y + _cassWorld[1] - camWorld.y,
               _bAnchorW.z + _cassWorld[2] - camWorld.z).applyQuaternion(_camQInv);
    const I = SUN_INTENSITY * 0.55 * lit * fC;
    _bCol.set(I, I, I);
    window.CassiniModel.setBounce(_bPosV, _bCol);
  }

  function updatePlanetShine(hw, fC, fH) {
    // 探测器（hw = 分离后惠更斯位置，未分离为 null）先解算：shineDebug 探针
    // 缓冲（smp/sunL/lam 在 sampleShineTint 内复用）随后被 Cassini 解算覆写，
    // 调试语义保持卡西尼视角。item 7：各实体独立解算本影残差补项（fC/fH），
    // 有残差时 uShineRes 置 1 启用着色端暗面补项
    // 飞船→太阳 视图空间方向：env IBL 暗面门禁（cassini_model envGate 用，
    // 太阳遥远处轨道器/探测器方向差可忽略，探测器套共用一份）
    const seSun = registry.get('sun');
    if (seSun) {
      _sunDirV.set(seSun.world[0] - _cassWorld[0], seSun.world[1] - _cassWorld[1],
        seSun.world[2] - _cassWorld[2]).normalize().applyQuaternion(_camQInv);
      window.CassiniModel.setSunDirView(_sunDirV);
    }
    updateCraftReflections(hw);   // 行星盘镜面反射（最先解算，让出调试探针缓冲）
    const h = hw ? solveShine(hw) : null;
    const hr = hw ? solveEclResidual(hw, fH) : null;
    if (h || hr) {
      if (h) {
        applyShine(h, _shineDirH, _shineColH, _shineTintH);
      } else {
        _shineColH.set(0, 0, 0);
      }
      const rh = hr ? applyEclResidual(hr, _shineDirH, _shineColH, !!h) : 0;
      window.CassiniModel.setProbeShine(_shineDirH, _shineColH, h ? h.w : hr.w, rh);
    } else {
      window.CassiniModel.setProbeShine(null, null, 0);
    }
    const s = solveShine(_cassWorld);
    const sr = solveEclResidual(_cassWorld, fC);
    if (s || sr) {
      if (s) {
        applyShine(s, _shineDir, _shineCol, _shineTint);
        shineDebug.body = s.name;
        shineDebug.tint = [_shineTint[0], _shineTint[1], _shineTint[2]];
        shineDebug.i = s.i;
        shineDebug.dKm = Math.round(s.dKm);
        shineDebug.alphaDeg = +(Math.acos(Math.max(-1, Math.min(1, s.cosA))) * 180 / Math.PI).toFixed(1);
      } else {
        // 全食反照光熄灭、仅剩残差：调试面板显示残差解算结果
        _shineCol.set(0, 0, 0);
        shineDebug.body = sr.name;
        const tint = SHINE_ECL_TINT[sr.name] || [1, 1, 1];
        shineDebug.tint = [tint[0], tint[1], tint[2]];
        shineDebug.i = sr.iRes;
        shineDebug.dKm = Math.round(sr.dKm);
        shineDebug.alphaDeg = +(Math.acos(Math.max(-1, Math.min(1, sr.cosA))) * 180 / Math.PI).toFixed(1);
      }
      const r = sr ? applyEclResidual(sr, _shineDir, _shineCol, !!s) : 0;
      window.CassiniModel.setShine(_shineDir, _shineCol, s ? s.w : sr.w, r);
      shineDebug.resI = sr ? sr.iRes : 0;
      shineDebug.resF = sr ? fC : 1;
      _shineDbgCraft[0] = _cassWorld[0]; _shineDbgCraft[1] = _cassWorld[1]; _shineDbgCraft[2] = _cassWorld[2];
      shineDebug.craft = _shineDbgCraft;
    } else {
      window.CassiniModel.setShine(null, null, 0);
      shineDebug.body = null; shineDebug.tint = null; shineDebug.i = 0;
      shineDebug.dKm = 0; shineDebug.alphaDeg = 0; shineDebug.craft = null;
      shineDebug.resI = 0; shineDebug.resF = 1;
    }
  }

  /* —— 亮点标记视线遮挡 —— 行星/Cassini/Huygens 标记 depthTest:false（标记须
   * 盖过自身天体的近侧盘面，深度缓冲无法区分「被自身盘面挡住」与「被前方
   * 行星挡住」），改用 CPU 射线-球体判定：相机→目标连线被任一更近天体
   * （skip = 目标自身，排除自身盘面）的球面截断 → 目标在行星盘面之后，
   * 标记随天体一并隐藏（土星遮挡太阳/飞船时不再显示穿透亮点）。
   * 太阳标记已改深度测试（2026-10-06，标记沿视轴前移 1.05R 避开日面自遮挡），
   * 不再走本判定——遮挡逐像素平滑裁剪，无二元突变。 */
  function viewOccluded(wx, wy, wz, skip) {
    const dx = wx - camWorld.x, dy = wy - camWorld.y, dz = wz - camWorld.z;
    const len2 = dx * dx + dy * dy + dz * dz;
    if (len2 < 1e-12) return false;
    for (const [name, e] of registry) {
      if (name === '__sunLight' || name === skip || !e.radius) continue;
      const a = e.radius;
      // —— 射线-扁椭球判定 ——
      // 沿极轴 n 把整段射线拉伸 k=1/(1−f)（相对体心），椭球即仿射映射为
      // 半径 a 的正球（体心不动、段参数不变）→ 在压缩空间做与旧版完全同构
      // 的「最近点 + 段内」测试。旧版按正球（赤道半径）判定，扁率大的天体
      // （土星 f=0.098、木星 0.065）极区方向的遮挡边界比可见椭球 limb 凸出
      // ~10%，太阳标记贴近上下临边时提前消失——用户报告「上下提前变暗、
      // 左右正常」（2026-10-05）。
      let ox = camWorld.x, oy = camWorld.y, oz = camWorld.z;
      let tx = wx, ty = wy, tz = wz;
      const f = e.flat || 0;
      if (f > 1e-4 && e.polarN) {
        const k1 = f / (1 - f);            // = k − 1
        const n = e.polarN;
        const w0 = e.world;
        let rx = ox - w0[0], ry = oy - w0[1], rz = oz - w0[2];
        const s0 = (rx * n.x + ry * n.y + rz * n.z) * k1;
        rx += s0 * n.x; ry += s0 * n.y; rz += s0 * n.z;
        let px = tx - w0[0], py = ty - w0[1], pz = tz - w0[2];
        const s1 = (px * n.x + py * n.y + pz * n.z) * k1;
        px += s1 * n.x; py += s1 * n.y; pz += s1 * n.z;
        ox = w0[0] + rx; oy = w0[1] + ry; oz = w0[2] + rz;
        tx = w0[0] + px; ty = w0[1] + py; tz = w0[2] + pz;
      }
      const ddx = tx - ox, ddy = ty - oy, ddz = tz - oz;
      const L2 = ddx * ddx + ddy * ddy + ddz * ddz;
      if (L2 < 1e-12) continue;
      const s = ((e.world[0] - ox) * ddx + (e.world[1] - oy) * ddy + (e.world[2] - oz) * ddz) / L2;
      if (s <= 0 || s >= 1) continue;                   // 遮挡体须位于相机与目标之间
      const cx = ox + ddx * s - e.world[0],
            cy = oy + ddy * s - e.world[1],
            cz = oz + ddz * s - e.world[2];
      if (cx * cx + cy * cy + cz * cz < a * a) return true;
    }
    return false;
  }

  /* —— 飞船实体对无深度测试标记的遮挡 ——
   * 行星迷你标记 depthTest:false（须盖过自身盘面，否则标记被行星前半
   * 球吞掉），代价是深度缓冲里的一切都挡不住它——Cassini 轨道器 / Huygens
   * 探测器模型恰在相机与行星标记之间时会透过船体显形。
   * 按「相机→天体射线穿过飞船包围球」解析补测，与 viewOccluded 同一套射
   * 线-球体几何；仅在 3D 模型实际渲染时生效——远观只剩亮点标记时，亮点互
   * 叠由 renderOrder 定层级（Cassini 标记更上），标记不熄灭避免闪烁。
   * 太阳标记已改深度测试（2026-10-06），不再走本判定。 */
  const CASSINI_OCCL_R = MODEL_SPAN / 2;   // 9 m：全尺寸跨距（磁强计双杆）之半
  const HUYGENS_OCCL_R = 0.0016;           // 1.6 m：φ2.62 m 探测器 + 余量
  function craftOccluded(wx, wy, wz) {
    const dx = wx - camWorld.x, dy = wy - camWorld.y, dz = wz - camWorld.z;
    const len2 = dx * dx + dy * dy + dz * dz;
    if (len2 < 1e-20) return false;
    const hw = window.HuygensVis && window.HuygensVis.getWorld();
    for (let i = 0; i < 2; i++) {
      const p = i === 0 ? _cassWorld : hw;
      if (!p) continue;
      const shown = i === 0
        ? cassiniModel.visible
        : !!(huygensMesh && huygensMesh.visible);
      if (!shown) continue;
      const r = i === 0 ? CASSINI_OCCL_R : HUYGENS_OCCL_R;
      const bx = p[0] - camWorld.x, by = p[1] - camWorld.y, bz = p[2] - camWorld.z;
      const t = (bx * dx + by * dy + bz * dz) / len2;   // 射线参数：0=相机 1=目标
      if (t <= 0 || t >= 1) continue;                   // 遮挡体须位于相机与目标之间
      const cx = bx - dx * t, cy = by - dy * t, cz = bz - dz * t;
      if (cx * cx + cy * cy + cz * cz < r * r) return true;
    }
    return false;
  }

  /* —— Cassini 真实姿态回放（NASA 官方数据驱动）——
   * 数据: NASA Eyes on the Solar System dynamo sc_cassini/quat（NAIF SPICE CK
   *   定轨姿态的烘焙产物），覆盖 1997-10-15 发射 → 2017-09-15 任务终段；由
   *   tools/fetch_attitude.py 下载、tools/bake_attitude.py 转换为场景系四元数
   *   (window.CASSINI_ATT)：Q_scene(t) = A ⊗ q(t) ⊗ M ⊗ Q_GLB⁻¹（坐标链见该
   *   脚本头注释，滚动自由度与 Eyes 渲染一致）。
   * 覆盖内逐样本 slerp 回放；HUD 姿态标签按真实 HGA(+Z) 指向实时分类。
   * 覆盖外（数据止于 2017-09-15 10:33Z，其后的坠入大气段等）退回任务记录
   * 启发式：HGA(+Z) 默认对地通信（Earth 方向，实时由历表求解），三个有据可
   * 查的例外：
   *  1. SOI 防护/点火（2004-07-01）：穿越环面前 ~1 h 起 HGA 转向前方（行进方向）
   *     作防尘盾，保持到 96 分钟点火结束（02:48 UTC），期间与地球失联（JPL
   *     mission status report；穿越时刻由轨迹数据在土星赤道面内的法向坐标
   *     过零解算）；
   *  2. Huygens 中继（2005-01-14）：下降全程 HGA 指向 Titan 接收探测器遥测，
   *     结束后转回 Earth 回放数据（ESA Huygens descent timeline；起止取进入
   *     前 ~4 h / 着陆后 ~3 h 近似）；
   *  3. Grand Finale 环缝俯冲（2017-04-26 起共 22 次）：穿越前后 HGA 指向行进
   *     方向（"HGA to RAM" 防护姿态；首次俯冲按 NASA 记录为边缘对准、不用盾）。
   * 终段再入保持对地直至烧毁（无例外）。当前状态名经
   * window.CassiniScene.attitudeState 供 HUD 显示；姿态逐帧直接跟随数据，
   * 不做过渡动画（跳转/变速时朝向即时切换）。 */
  const Z_AXIS = new THREE.Vector3(0, 0, 1);
  const _attV = new THREE.Vector3();
  const _attQ = new THREE.Quaternion();
  const _satN = (() => {   // 土星赤道面法线（three 系，与 TILT.saturn 同一定向）
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
      THREE.MathUtils.degToRad(TILT.saturn[0]),
      THREE.MathUtils.degToRad(TILT.saturn[1] || 0), 0, 'YXZ'));
    return new THREE.Vector3(0, 1, 0).applyQuaternion(q).normalize();
  })();
  const ET_UTC = (utc) => (Date.parse(utc) - J2000Ms) / 1000;
  const ATT_SOI_END = ET_UTC('2004-07-01T02:48:00Z') + 600;
  const ATT_SOI_BURN0 = ET_UTC('2004-07-01T01:12:00Z');
  const ATT_RELAY0 = ET_UTC('2005-01-14T05:06:00Z');
  const ATT_RELAY1 = ET_UTC('2005-01-14T14:38:00Z');
  const ATT_RAM_HALF = 2100;   // finale 穿越防护窗口半宽（±35 min）
  const ATT_LBL = {
    earth: '对地通信 · HGA→Earth',
    ram: '防护姿态 · HGA→前向（防尘盾）',
    burn: 'SOI 点火 · HGA→前向（防尘盾）',
    titan: '中继惠更斯 · HGA→Titan',
    free: '真实姿态 · 科学观测定向',
  };

  /* —— 真实姿态数据（window.CASSINI_ATT，tools/bake_attitude.py 烘焙）—— */
  let attT = null, attQ4 = null;    // ET 秒序列 + 场景系四元数 (x,y,z,w) 序列
  let attIdx = 0;                   // 顺序回放缓存
  if (window.CASSINI_ATT) {
    attT = b64ToFloat64(window.CASSINI_ATT.t);
    attQ4 = b64ToFloat32(window.CASSINI_ATT.q);
  }
  const _attQa = new THREE.Quaternion();
  const _attQb = new THREE.Quaternion();
  const _hgaV = new THREE.Vector3();
  const _clsV = new THREE.Vector3();
  const ATT_CLASS_TOL = 4 * Math.PI / 180;   // HUD 分类阈值

  /* 覆盖内将 out 置为 t 时刻真实姿态（相邻样本 slerp）并返回 out，否则 null */
  function attQuatAt(t, out) {
    if (!attT || t < attT[0] || t > attT[attT.length - 1]) return null;
    let i = attIdx;
    if (i >= attT.length - 1 || attT[i] > t || attT[i + 1] < t) {
      let lo = 0, hi = attT.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (attT[mid] <= t) lo = mid; else hi = mid;
      }
      i = lo;
    }
    attIdx = i;
    const span = attT[i + 1] - attT[i];
    const u = span > 0 ? (t - attT[i]) / span : 0;
    const g = i * 4;
    _attQa.set(attQ4[g], attQ4[g + 1], attQ4[g + 2], attQ4[g + 3]);
    _attQb.set(attQ4[g + 4], attQ4[g + 5], attQ4[g + 6], attQ4[g + 7]);
    return out.copy(_attQa).slerp(_attQb, THREE.MathUtils.clamp(u, 0, 1));
  }

  /* HUD 姿态标签：由真实 HGA(+Z) 指向分类（点火窗口优先标注更具体） */
  function classifyAttitude(t, cassWorld) {
    if (t >= ATT_SOI_BURN0 && t <= ATT_SOI_END) return 'burn';
    _hgaV.set(0, 0, 1).applyQuaternion(_attQ);
    const ti = registry.get('titan');
    if (ti) {
      _clsV.set(ti.world[0] - cassWorld[0], ti.world[1] - cassWorld[1], ti.world[2] - cassWorld[2]);
      if (_hgaV.angleTo(_clsV) < ATT_CLASS_TOL) return 'titan';
    }
    const a = [0, 0, 0], b = [0, 0, 0];
    cassiniPosAt(Math.max(trailT[0], t - 90), a);
    cassiniPosAt(Math.min(trailT[trailN - 1], t + 90), b);
    _clsV.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (_hgaV.angleTo(_clsV) < ATT_CLASS_TOL) return 'ram';
    const e = registry.get('earth');
    if (e) {
      _clsV.set(e.world[0] - cassWorld[0], e.world[1] - cassWorld[1], e.world[2] - cassWorld[2]);
      if (_hgaV.angleTo(_clsV) < ATT_CLASS_TOL) return 'earth';
    }
    return 'free';
  }

  let attScanDone = false;
  let attSoiCross = null;       // SOI 点火中的环面穿越时刻
  let attFinaleCrossings = [];  // finale 环缝穿越 [{t, r}]（[0] = 首次俯冲，边缘对准）
  let attMode = 'earth';

  const _attScanC = [0, 0, 0];
  const _attScanS = [0, 0, 0];

  /* 环面过零扫描（一次性）：轨迹点相对土星位置在赤道面法向上的坐标过零 →
   * 穿越时刻 + 穿越半径。finale 俯冲的穿越半径在主环内缘（74,500 km）以内。
   * 终段再入（2017-09-15）的坠入轨迹也会在大气内（r ≈ 60,160 km < 行星半径）
   * 穿越赤道面一次，但它不是环缝俯冲：穿越后轨迹（任务）随即终结，防护窗口
   * 结束前已无轨迹数据——过滤掉，再入段 HGA 保持对地直至烧毁（无例外）。 */
  function scanRingCrossings() {
    attScanDone = true;
    const sat = registry.get('saturn');
    if (!sat || !sat.track) return;
    const n = _satN;
    const tFin0 = ET_UTC('2017-04-22T00:00:00Z');
    const tSoiLo = ET_UTC('2004-06-30T00:00:00Z');
    const tSoiHi = ET_UTC('2004-07-02T00:00:00Z');
    const tSoiRef = ET_UTC('2004-07-01T02:00:00Z');
    const found = [];
    let zPrev = 0;
    for (let i = 0; i < trailN; i++) {
      sat.track.at(trailT[i], tmpV);          // 黄道系
      const sx = tmpV[0], sy = tmpV[2], sz = -tmpV[1];   // ecl → three
      const g = i * 3;
      const z = (trailThree[g] - sx) * n.x +
                (trailThree[g + 1] - sy) * n.y +
                (trailThree[g + 2] - sz) * n.z;
      if (i > 0 && (z < 0) !== (zPrev < 0)) {
        const tt = trailT[i - 1] + (trailT[i] - trailT[i - 1]) * (zPrev / (zPrev - z));
        cassiniPosAt(tt, _attScanC);          // three 系
        sat.track.at(tt, _attScanS);          // 黄道系 → three
        const rx = _attScanC[0] - _attScanS[0];
        const ry = _attScanC[1] - _attScanS[2];
        const rz = _attScanC[2] + _attScanS[1];
        const r = Math.sqrt(rx * rx + ry * ry + rz * rz);
        found.push({ t: tt, r });
      }
      zPrev = z;
    }
    let best = null, bd = Infinity;
    for (const c of found) {
      if (c.t < tSoiLo || c.t > tSoiHi) continue;
      const d = Math.abs(c.t - tSoiRef);
      if (d < bd) { bd = d; best = c.t; }
    }
    attSoiCross = best;
    // 防护窗口（±35 min）要求航天器穿越后继续飞行：终段再入的赤道面穿越
    // 在窗口结束前轨迹已终结（大气内坠毁），排除之，避免覆盖对地姿态
    attFinaleCrossings = found.filter(c =>
      c.t >= tFin0 && c.r < 74500 && c.t + ATT_RAM_HALF < trailT[trailN - 1]);
  }

  /* t 时刻的姿态目标：attMode/ATT_LBL 标签；_attV 填入 HGA(+Z) 目标方向（未归一） */
  function attitudeTarget(t, cassWorld) {
    if (!attScanDone) scanRingCrossings();
    // 1) SOI 防护/点火（穿越前 ~1 h → 点火结束）
    const soi0 = (attSoiCross !== null ? attSoiCross : ET_UTC('2004-07-01T01:08:00Z')) - 3600;
    if (t >= soi0 && t <= ATT_SOI_END) {
      const a = [0, 0, 0], b = [0, 0, 0];
      cassiniPosAt(Math.max(trailT[0], t - 60), a);
      cassiniPosAt(Math.min(trailT[trailN - 1], t + 60), b);
      _attV.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      attMode = t >= ATT_SOI_BURN0 ? 'burn' : 'ram';
      return;
    }
    // 2) Huygens 中继
    if (t >= ATT_RELAY0 && t <= ATT_RELAY1) {
      const ti = registry.get('titan');
      if (ti) {
        _attV.set(ti.world[0] - cassWorld[0], ti.world[1] - cassWorld[1], ti.world[2] - cassWorld[2]);
        attMode = 'titan';
        return;
      }
    }
    // 3) Grand Finale 环缝穿越防护（[0] = 首次俯冲，边缘对准不用盾）
    for (let i = 1; i < attFinaleCrossings.length; i++) {
      const c = attFinaleCrossings[i].t;
      if (Math.abs(t - c) <= ATT_RAM_HALF) {
        const a = [0, 0, 0], b = [0, 0, 0];
        cassiniPosAt(Math.max(trailT[0], t - 60), a);
        cassiniPosAt(Math.min(trailT[trailN - 1], t + 60), b);
        _attV.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
        attMode = 'ram';
        return;
      }
      if (c > t + ATT_RAM_HALF) break;
    }
    // 默认：对地通信
    const e = registry.get('earth');
    let dx = 0, dy = 0, dz = 1;
    if (e) {
      dx = e.world[0] - cassWorld[0];
      dy = e.world[1] - cassWorld[1];
      dz = e.world[2] - cassWorld[2];
    }
    if (Math.hypot(dx, dy, dz) < 1) { dx = -cassWorld[0]; dy = -cassWorld[1]; dz = -cassWorld[2]; }
    _attV.set(dx, dy, dz);
    attMode = 'earth';
  }

  function updateCassiniAttitude(cassWorld, t) {
    if (!attQuatAt(t, _attQ)) {
      // 数据覆盖外：任务记录启发式兜底（HGA 对地 + 三处例外窗口）
      attitudeTarget(t, cassWorld);
      if (_attV.lengthSq() < 1e-18) _attV.set(0, 0, 1); else _attV.normalize();
      _attQ.setFromUnitVectors(Z_AXIS, _attV);
    } else {
      attMode = classifyAttitude(t, cassWorld);
    }
    cassiniModel.quaternion.copy(_attQ);
  }

  /* SOI 相对轨迹逐帧更新（item 2/3 两级参考系）：
     - 一级（行星 SOI：Venus/Earth/Jupiter/Saturn）：Cassini 进入 → 相对轨迹淡入，
       绝对（日心）轨迹同步降低亮度；离开 → 相对轨迹淡出、绝对轨迹恢复亮度。
     - 二级（卫星 SOI：Titan/Enceladus/…，仅 Saturn SOI 内存在）：进入卫星 SOI →
       绝对轨迹再降亮度、一级相对轨迹降亮度、二级相对轨迹淡入。
     亮度联动（对 opacity 乘子，逐帧平滑跟随 k 值，无突变）：
       absDim = (1−0.30·k1)·(1−0.25·k2)，一级 ×(1−0.45·k2)，二级 = k2；
       窗口激活时绝对轨迹再乘 (1−0.45·k1)。所有层压暗但不隐藏——绝对轨迹
       与相对轨迹分属两个参考系，仅在飞船实际位置处相交，两者共存呈现。
     cassini 总开关关闭时隐藏全部相对轨迹（soiState 仍用于 HUD 相对速度显示）。 */
  const ABS_DIM1 = 0.30, ABS_DIM2 = 0.25, REL_DIM2 = 0.45, ABS_DIM_WIN = 0.45;
  function updateSoiTrails(t) {
    const tfade = 1 - modelFade;   // 模型级特写时航天器轨迹整体淡出（含相对轨迹）
    let bestName = null, bestK = 0;
    let bestMoon = null, bestMK = 0;
    const showRel = trailOptions.cassini;
    const kOf = _kOf;
    kOf.clear();
    for (const [name, sp] of soiPlanets) {
      const entry = sp.entry;
      const dCass = Math.hypot(
        _cassWorld[0] - entry.world[0],
        _cassWorld[1] - entry.world[1],
        _cassWorld[2] - entry.world[2]);
      const showR = SOI_SHOW[name] || 5e6;
      // 进入半径即开始淡入，0.6R 处全亮（真实 SOI 较小，保证飞掠全程清晰可见）
      let k = THREE.MathUtils.clamp((showR - dCass) / (showR * 0.4), 0, 1);
      k = k * k * (3 - 2 * k);
      kOf.set(name, k);
      if (entry.parent) {
        if (k > bestMK) { bestMK = k; bestMoon = name; }
      } else if (k > bestK) {
        bestK = k; bestName = name;
      }
    }
    const absDim = (1 - ABS_DIM1 * bestK) * (1 - ABS_DIM2 * bestMK);
    const idxNow = trailIndexAt(t);
    for (const [name, sp] of soiPlanets) {
      const entry = sp.entry;
      const k = kOf.get(name) || 0;
      const isMoon = !!entry.parent;
      // 二级轨迹只在其窗口存在（真实 SOI 穿越），一级窗口覆盖整个 SOI 区间
      const lvlDim = isMoon ? 1 : (1 - REL_DIM2 * bestMK);
      const win = showRel && k > 0.001 ? soiWindowAt(sp, t) : null;
      for (const w of sp.wins) {
        if (!win || w !== win || tfade <= 0.01) {
          w.full.visible = false; w.flown.visible = false;
          if (w.lastRel !== undefined && w.lastRel !== -1 && w.lastRel < w.n) {
            const pArr = w.full.geometry.attributes.position.array;
            pArr[w.lastRel * 3] = w.rel[w.lastRel * 3];
            pArr[w.lastRel * 3 + 1] = w.rel[w.lastRel * 3 + 1];
            pArr[w.lastRel * 3 + 2] = w.rel[w.lastRel * 3 + 2];
            w.full.geometry.attributes.position.needsUpdate = true;
            w.lastRel = -1;
          }
          continue;
        }
        // —— 缓冲一次性构建（不含相机量 → 永不重建）；每帧对象位置在 f64 中精确给出
        //    渲染位置 ≡ 锚定体当前 + rel0 + buf − camWorld = 锚定体当前 + rel_i − cam ——
        if (!w.built) buildSoiWindow(w);
        w.full.visible = trailOptions.future;
        w.flown.visible = true;
        const wx = entry.world[0], wy = entry.world[1], wz = entry.world[2];
        const rel0 = w.rel0;   // 旧数据回退路径 rel 未去锚：rel0 为 null → 用 0
        const bx = rel0 ? rel0[0] : 0, by = rel0 ? rel0[1] : 0, bz = rel0 ? rel0[2] : 0;
        w.full.position.set(
          wx + bx - camWorld.x,
          wy + by - camWorld.y,
          wz + bz - camWorld.z);
        w.flown.position.copy(w.full.position);
        w.full.material.opacity = 0.30 * k * lvlDim * tfade;
        w.flown.material.opacity = 0.9 * k * lvlDim * tfade;
        // 动态尾迹与所属窗口线同步（该体为当前层级的最佳匹配体时）
        if (name === bestName) tailPlanet.material.opacity = w.flown.material.opacity;
        if (name === bestMoon) tailMoon.material.opacity = w.flown.material.opacity;
        // 当前时刻在窗口顶点区间内的相对索引
        const rel = Math.min(Math.max(idxNow - w.i0, 0), w.n - 1);
        let wStart = 0;
        if (trailOptions.mode === 'recent') {
          const ts = w.times;
          let lo = 0, hi = w.n - 1;
          if (t - RECENT_SPAN <= ts[0]) lo = 0;
          else if (t - RECENT_SPAN >= ts[hi]) lo = hi;
          else { while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t - RECENT_SPAN) lo = m; else hi = m; } }
          wStart = lo;
        }
        // flown 修剪到动态尾迹衔接点（idxTail 对应的窗口内索引）：其后的末端弦
        // 由相对系尾迹按真实路径绘制，衔接点与窗口线逐位重合
        const relTail = Math.min(Math.max(tailIdxTail - w.i0, -1), rel);
        const flownWinCount = relTail + 1 - wStart;
        w.flown.geometry.setDrawRange(wStart, Math.max(0, flownWinCount));
        w.flown.visible = flownWinCount >= 2;
        if (trailOptions.future && rel < w.n) {
          const pArr = w.full.geometry.attributes.position.array;
          if (w.lastRel !== undefined && w.lastRel !== -1 && w.lastRel !== rel && w.lastRel < w.n) {
            pArr[w.lastRel * 3] = w.rel[w.lastRel * 3];
            pArr[w.lastRel * 3 + 1] = w.rel[w.lastRel * 3 + 1];
            pArr[w.lastRel * 3 + 2] = w.rel[w.lastRel * 3 + 2];
          }
          w.lastRel = rel;
          pArr[rel * 3] = (_cassWorld[0] - wx) - bx;
          pArr[rel * 3 + 1] = (_cassWorld[1] - wy) - by;
          pArr[rel * 3 + 2] = (_cassWorld[2] - wz) - bz;
          w.full.geometry.attributes.position.needsUpdate = true;
          w.full.geometry.setDrawRange(rel, Math.max(0, w.n - rel));
        } else {
          if (w.lastRel !== undefined && w.lastRel !== -1 && w.lastRel < w.n) {
            const pArr = w.full.geometry.attributes.position.array;
            pArr[w.lastRel * 3] = w.rel[w.lastRel * 3];
            pArr[w.lastRel * 3 + 1] = w.rel[w.lastRel * 3 + 1];
            pArr[w.lastRel * 3 + 2] = w.rel[w.lastRel * 3 + 2];
            w.full.geometry.attributes.position.needsUpdate = true;
            w.lastRel = -1;
          }
        }
        // 相对轨迹顶点少，逐帧刷新颜色（近期淡出跟随回放，无 600s 缓存迟滞）
        applyTrailFade(w.flown, w.times, t, [1.0, 0.827, 0.498], relTail + 1, wStart, true);
      }
    }
    // 绝对（日心）轨迹亮度：进入行星 SOI 降 45%，再进入卫星 SOI 再降 35%
    trailFullLine.material.opacity = 0.34 * absDim * tfade;
    trailFlownLine.material.opacity = 0.95 * absDim * tfade;
    tailAbs.material.opacity = 0.95 * absDim * tfade;
    soiState.name = bestK > 0.02 ? bestName : null;
    soiState.k = bestK;
    soiState.moon = bestMK > 0.02 ? bestMoon : null;
    soiState.k2 = bestMK;

    /* —— 活动行星窗口：绝对轨迹再压暗（不隐藏）——
     * 相对轨迹（行星锚定、剪切到行星当前帧）与绝对（日心）轨迹是两个参考系，
     * 仅在实际位置处相交；长窗口（地球发射逃逸 58.5 h）内两者随行星运动剪切
     * 分离达数千 km，属物理事实而非渲染缺陷。语义为 NASA Eyes 式分层呈现：
     * 进入 SOI → 相对轨迹淡入为主呈现，绝对轨迹持续可见但逐层压暗——
     * absDim（基础 30%+25% 层级）之外，窗口激活时再乘 (1−0.45·k)（k→1 时
     * 合成亮度约 0.37，主次分明且轨迹始终清晰可见）；k→0 平滑回补，无突跳。
     * 此前一版曾将窗口时间域内的日心轨迹按 drawRange 完全让位给相对轨迹，
     * 用户反馈绝对轨迹「被删除」——已回退为纯亮度分层。 */
    let actWin = null;
    if (showRel && bestName && bestK > 0.001) {
      const spBest = soiPlanets.get(bestName);
      actWin = spBest ? soiWindowAt(spBest, t) : null;
    }
    soiState.win = actWin || null;
    if (actWin) {
      const dimWin = 1 - ABS_DIM_WIN * bestK;
      trailFullLine.material.opacity *= dimWin;
      trailFlownLine.material.opacity *= dimWin;
      tailAbs.material.opacity *= dimWin;
    }
  }

  /* —— 真实光照后处理链（item 1 → 真 HDR 管线，2026-10-07 重构）——
   * 仅真实光照模式启用（效果类改动按约定不入普通模式，普通模式照旧直绘画布）。
   * 链路（HDR 开：完整 RT 管线）：
   *   scene → rtScene（全分辨率 RGBA16F，无 MSAA，sRGB 编码 HDR 值）→
   *   太阳掩膜 rtSun（遮挡预通道 + 太阳三件套，与画布可见性一致）→
   *   半/四分之一/八分之一 三级模糊 → 测光链（64²→1，Float readback）→
   *   合成 pass：场景 + bloom（线性域加色）→ ×E×2^EV → ACES → sRGB → dither
   *   → rtLDR → FXAA → 画布。
   * 链路（HDR 关 / 无浮点扩展 / __forceDirect：旧回退路径）：
   *   scene → 画布（硬件 MSAA 直绘）→ 太阳掩膜/三级模糊 → 加色合成回画布。
   * 为什么 rtScene 不开 MSAA：实测（WebKit，1080p）RT 4×MSAA 使帧率腰斩，且
   * 本环境 WebKit 的 RT MSAA resolve 存在间歇性产出整块零矩形的缺陷（关 MSAA
   * 后 0/80 帧）——即「移动视角黑块闪烁」的根因；几何锯齿由合成后 FXAA 补偿。
   * 掩膜方案沿用 item 1：bloom 源限定为太阳，行星亮度不进模糊链（向阳面不被
   * 泛光洗白）；HDR 模式下 bloom 在色调映射前以线性域加色，光晕与景物统一
   * 参与曝光（旧路径 bloom 叠画布恒亮的割裂感根除）。
   * rtSun/rtScene 均为 RGBA16F（无浮点渲染扩展时整条 HDR 管线不可用，走回退）；
   * 值语义 = sRGB 编码的线性场景值（材质经 encodings chunk 补丁输出
   * LinearTosRGB，16F 下 >1 值编码后仍 >1，合成期精确解码——见 POST_LUM_FS 注释）。 */
  const POST_BLOOM_STR = 0.55; // bloom 叠加强度
  const POST_VS = `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }`;
  // 可分离高斯（线性采样 5 tap ≈ 9 tap），uDir = 模糊方向 × 半纹素步长
  const POST_BLUR_FS = `
    uniform sampler2D tex; uniform vec2 uDir;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tex, vUv ).rgb * 0.227027;
      vec2 o1 = uDir * 1.3846153846, o2 = uDir * 3.2307692308;
      c += ( texture2D( tex, vUv + o1 ).rgb + texture2D( tex, vUv - o1 ).rgb ) * 0.3162162162;
      c += ( texture2D( tex, vUv + o2 ).rgb + texture2D( tex, vUv - o2 ).rgb ) * 0.0702702703;
      gl_FragColor = vec4( c, 1.0 );
    }`;
  // 下采样：双线性 2×2 盒滤（源纹理本就是模糊后的低频内容，够用）
  const POST_COPY_FS = `
    uniform sampler2D tex; uniform vec2 uTexel;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tex, vUv + uTexel * vec2( -0.5, -0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2(  0.5, -0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2( -0.5,  0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2(  0.5,  0.5 ) ).rgb;
      gl_FragColor = vec4( c * 0.25, 1.0 );
    }`;
  // 合成：三级 bloom 加权后**加色**叠回画布（画布上已绘好场景本体，禁用清屏）。
  // 无软肩/无场景采样——>1 值保持原有硬削顶语义，太阳白核外观与 item 1 之前一致
  const POST_COMP_FS = `
    uniform sampler2D b1; uniform sampler2D b2; uniform sampler2D b3;
    uniform float uStr;
    varying vec2 vUv;
    void main() {
      vec3 bloom = texture2D( b1, vUv ).rgb * 0.5
                 + texture2D( b2, vUv ).rgb * 0.3
                 + texture2D( b3, vUv ).rgb * 0.2;
      gl_FragColor = vec4( bloom * uStr, 1.0 );
    }`;

  /* —— 真 HDR 管线（方案 A，2026-10-06 重构）——
   * rtScene（全分辨率 RGBA16F，无 MSAA）存 **sRGB 编码的 HDR 值**：材质照旧
   * 经 encodings_fragment 补丁输出 LinearTosRGB——16F 下 >1 线性值编码后仍 >1
   * （sRGB 传递函数在浮点上双射，合成期精确解码回线性），材质**零重编译**，
   * 旧「翻转 encodings chunk + 全场 needsUpdate」方案因 program 缓存不感知
   * chunk 内容（往返切换会命中陈旧缓存）而弃用。无 MSAA 是硬约束：WebKit 的
   * RT MSAA resolve 有零块缺陷（见 renderPost 旧注释，关 MSAA 后 0/80 帧），
   * 几何锯齿由合成后的 FXAA 补偿。测光 = 亮度降采样链（首级 sRGB 解码 +
   * dot(·,Rec709) 折亮度 + 深空地板），1×1 Float RT 每帧 readPixels 4 字节，
   * JS 侧指数适应——曝光来自**真实画面**，环带/轨迹/掩食全黑自动响应。 */
  // 测光首级（全分辨率 → 64²）：解码 + 折亮度 + 深空地板（空场景 key ≠ 0，
  // 曝光抬升有稳定收敛点）；4-tap 盒滤的均值无偏（终值是 1.6 万个稳定采样点
  // 的平均，测光用途足够）
  // 测光首级（全分辨率 → 64²）：解码 + 折亮度 + 深空地板（空场景 key ≠ 0，
  // 曝光抬升有稳定收敛点）；4-tap 盒滤的均值无偏（终值是 1.6 万个稳定采样点
  // 的平均，测光用途足够）。64² Float 隔帧 readback（16KB）后 **CPU 统计**
  // 全幅均值/中心 50% 均值/**聚焦天体盒均值**三种测光（2026-10-07：曝光基准
  // 改为聚焦天体本身——全画面均值随构图稀释，缩小视角时黑空把 meter 拉低、
  // E 被抬到锚点把小盘面吹爆；天体盒测光与盘面屏占无关，缩小视角 E 恒定）
  const POST_LUM_FS = `
    uniform sampler2D tex; uniform vec2 uTexel;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tex, vUv + uTexel * vec2( -0.5, -0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2(  0.5, -0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2( -0.5,  0.5 ) ).rgb
             + texture2D( tex, vUv + uTexel * vec2(  0.5,  0.5 ) ).rgb;
      vec3 lin = mix( c * 0.25 * 0.0773993808, ( c * 0.25 + 0.055 ) / 1.055, step( vec3( 0.04045 ), c * 0.25 ) );
      float lum = max( dot( lin, vec3( 0.2126, 0.7152, 0.0722 ) ), ${LUM_FLOOR.toFixed(5)} );
      gl_FragColor = vec4( lum, 0.0, 0.0, 1.0 );
    }`;
  // 过亮提取（「过亮应有光晕」）：太阳掩膜（几何）之外，任何被曝光推亮的
  // 区域按超出量进 bloom。RT 路径采样 rtScene（sRGB 编码 HDR 值 → 解码 →
  // ×uE 折「曝光后亮度」选权重，输出**未乘 uE 的原亮度**——合成 pass 在
  // 色调映射前对 场景+bloom 统一乘 uE，语义一致）；回退路径采样画布副本
  // （值已含曝光，uE=1 直读）。软阈值 smoothstep(uT, 2uT)——膝部平滑无硬边。
  const POST_EXTRACT_FS = `
    uniform sampler2D tex; uniform float uE; uniform float uT; uniform float uG;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tex, vUv ).rgb;
      vec3 lin = mix( c * 0.0773993808, ( c + 0.055 ) / 1.055, step( vec3( 0.04045 ), c ) );
      float l = dot( lin, vec3( 0.2126, 0.7152, 0.0722 ) ) * uE;
      float w = smoothstep( uT, uT * 3.0, l );
      gl_FragColor = vec4( lin * w * uG, 1.0 );
    }`;
  // HDR 合成（rtScene + bloom → ×E×EV → 亮度保持 ACES → dither → rtLDR）。
  // **域契约（20261010c 修复）**：rtScene 存的是 sRGB 编码显示域值（材质经
  // encodings chunk 输出，与回退路径画布同域）——合成变换必须与回退路径的
  // HDR_LUMA 注入逐像素同构：×E → luma-ACES → clamp → dither，**不做 sRGB
  // 解码/编码**。旧实现 s2l() 漏写 ^2.4 幂（伪解码 (c+0.055)/1.055 ≈ 恒等+
  // 20% 提升）、末尾又 l2s() 再展开——中间调净增亮 ~2.3×（环弧实测画布 154，
  // 正确值 67），RT 路径整体比回退路径吹亮：环亮弧白爆+橙红撕裂、残月白蛋、
  // ACES 肩部把光晕压平成「一块无递减」（用户自 HDR v2 起全部症状在 RT 路
  // 径、回退路径正常的根因）。
  // 亮度保持 ACES：对 luma 施曲线、RGB 按缩放比还原（保持色相，2026-10-06）。
  // bloom 在色调映射之前加色——光晕与景物统一参与曝光（设计意图保持）。
  const POST_COMP_HDR_FS = `
    uniform sampler2D tex; uniform sampler2D b1; uniform sampler2D b2; uniform sampler2D b3;
    uniform float uStr; uniform float uE; uniform float uEv;
    varying vec2 vUv;
    void main() {
      vec3 c = texture2D( tex, vUv ).rgb;
      vec3 bloom = ( texture2D( b1, vUv ).rgb * 0.5
                   + texture2D( b2, vUv ).rgb * 0.3
                   + texture2D( b3, vUv ).rgb * 0.2 ) * uStr;
      c += bloom;
      c = max( c, vec3( 0.0 ) ) * uE * pow( 2.0, uEv );
      float _l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
      float _lt = clamp( ( _l * ( 2.51 * _l + 0.03 ) ) / ( _l * ( 2.43 * _l + 0.59 ) + 0.14 ), 0.0, 1.0 );
      vec3 t = clamp( c * ( _lt / max( _l, 1e-4 ) ), 0.0, 1.0 );
      float n = fract( sin( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
      t += ( n - 0.5 ) / 255.0;
      gl_FragColor = vec4( t, 1.0 );
    }`;
  // FXAA 3.11 console 版（短式）：rtLDR → 画布，补偿 rtScene 无 MSAA 的几何锯齿
  const POST_FXAA_FS = `
    uniform sampler2D tex; uniform vec2 uTexel;
    varying vec2 vUv;
    void main() {
      vec3 rgbNW = texture2D( tex, vUv + uTexel * vec2( -1.0, -1.0 ) ).xyz;
      vec3 rgbNE = texture2D( tex, vUv + uTexel * vec2(  1.0, -1.0 ) ).xyz;
      vec3 rgbSW = texture2D( tex, vUv + uTexel * vec2( -1.0,  1.0 ) ).xyz;
      vec3 rgbSE = texture2D( tex, vUv + uTexel * vec2(  1.0,  1.0 ) ).xyz;
      vec3 rgbM  = texture2D( tex, vUv ).xyz;
      vec3 luma = vec3( 0.299, 0.587, 0.114 );
      float lNW = dot( rgbNW, luma ), lNE = dot( rgbNE, luma );
      float lSW = dot( rgbSW, luma ), lSE = dot( rgbSE, luma ), lM = dot( rgbM, luma );
      float lMin = min( lM, min( min( lNW, lNE ), min( lSW, lSE ) ) );
      float lMax = max( lM, max( max( lNW, lNE ), max( lSW, lSE ) ) );
      vec2 dir = vec2( -(( lNW + lNE ) - ( lSW + lSE )), (( lNW + lSW ) - ( lNE + lSE )) );
      float dirReduce = max( ( lNW + lNE + lSW + lSE ) * 0.03125, 0.0078125 );
      float rcpDirMin = 1.0 / ( min( abs( dir.x ), abs( dir.y ) ) + dirReduce );
      dir = clamp( dir * rcpDirMin, -8.0, 8.0 ) * uTexel;
      vec3 rgbA = 0.5 * ( texture2D( tex, vUv + dir * ( 1.0 / 3.0 - 0.5 ) ).xyz
                        + texture2D( tex, vUv + dir * ( 2.0 / 3.0 - 0.5 ) ).xyz );
      vec3 rgbB = rgbA * 0.5 + 0.25 * ( texture2D( tex, vUv + dir * -0.5 ).xyz
                                      + texture2D( tex, vUv + dir * 0.5 ).xyz );
      float lB = dot( rgbB, luma );
      gl_FragColor = vec4( ( lB < lMin || lB > lMax ) ? rgbA : rgbB, 1.0 );
    }`;

  let post = null;   // 惰性创建（首次真实光照渲染时），null = 未初始化
  const _postSize = new THREE.Vector2();

  function ensurePost() {
    if (post) return;
    const size = renderer.getDrawingBufferSize(_postSize);
    // rtSun 需浮点渲染扩展（RGBA16F 可写）；否则 8-bit 回退。
    // WebKit：连续渲入 16F RT 有引擎缺陷（见 IS_WEBKIT_UA 注释）→ 不建 rtScene，
    // HDR 走材质注入回退；rtSun 掩膜链保持原样（已验证）
    let hdr = false;
    if (renderer.capabilities.isWebGL2 && !IS_WEBKIT_UA) {
      try { hdr = !!renderer.extensions.get('EXT_color_buffer_float'); } catch (e) { hdr = false; }
    }
    // 一律不开 MSAA：模糊源无需抗锯齿，且 RT MSAA resolve 在 WebKit 下有零块缺陷
    const isGL2 = renderer.capabilities.isWebGL2;
    /* 20261129（黑块 P1）：D24 DepthTexture 按 GPU 家族门控。
     * 20261010m 的原始动机只有「严格执行 D16 的移动 GPU」（骁龙 Adreno 实测放射状
     * 黑楔；Mali 按 D16 量化同样需要）。桌面 ANGLE→D3D11 会把 DEPTH_COMPONENT16
     * 请求悄悄升到 ≥D24、SwiftShader/Apple 各走自己的路径不量化——对它们挂
     * DepthTexture 换不到画质，只把 rtScene 变成「全分辨率 16F + 绑定深度纹理」
     * 这一最脆弱的分配形态（个别驱动整块返回零值 → 屏幕黑洞）。
     * 门控后：移动 GPU 保留 D24 修复；桌面回到普通 renderbuffer 深度（仍是
     * r147 默认的 D16 请求 + 驱动自动升级，比显式 depthTexture 稳）。
     * 逃生阀：hdrCfg.forceD24 = true 或 window.__forceD24 = true 后
     * CassiniScene.setHdrSafeMode(当前值) 触发一次链重建即可强制挂。 */
    let needD24 = false;
    try {
      const glc = renderer.getContext();
      const dbg = glc.getExtension('WEBGL_debug_renderer_info');
      const gpu = dbg ? String(glc.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '') : '';
      needD24 = /adreno|mali|powervr|immortalis|tegra/i.test(gpu);
    } catch (e) { needD24 = false; }
    if (window.__forceD24 || hdrCfg.forceD24 || _URLFlag('d24')) needD24 = true;
    const mkRT = (w, h, depth) => {
      const rt = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: hdr ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthBuffer: depth, stencilBuffer: false,
      });
      /* 20261010m：r147 对 RT 深度缓冲写死 DEPTH_COMPONENT16（解码 setupDepthRenderbuffer
       * 证实：仅当挂 depthTexture 才升 D24）。logdepth 下 D16 台阶在 6cm 特写距离
       * ≈0.5 m 视深、18 m 整船仅 ~37 级——严格执行的 GPU（Adreno，骁龙 8 Gen 5 手机
       * 实测）自遮挡随机翻转成放射状黑楔；桌面 ANGLE→D3D11 悄悄升 ≥D24、Mali tile
       * 深度不量化，问题被掩盖（设备矩阵见 2026-10-07 日志）。挂 UnsignedIntType
       * DepthTexture（r147 映射 GL_DEPTH_COMPONENT24）只为存储格式、不参与采样；
       * resize 由 r147 setupDepthTexture 比对 dims 自动重建。仅 WebGL2 挂
       * （WebGL1 需额外扩展，且本应用 WebKit/回退分支不走 RT 场景链）。 */
      if (depth && isGL2 && needD24) rt.depthTexture = new THREE.DepthTexture(Math.max(1, w), Math.max(1, h));
      return rt;
    };
    const w = size.x, h = size.y;
    const P = {
      hdr,
      rtSun: mkRT(w >> 1, h >> 1, true),   // 深度：掩膜期壳已关深度测试（见 renderPost），保留日面自身深度路径
      rtHalfB: mkRT(w >> 1, h >> 1, false),
      rtQuaA: mkRT(w >> 2, h >> 2, false), rtQuaB: mkRT(w >> 2, h >> 2, false),
      rtEigA: mkRT(w >> 3, h >> 3, false), rtEigB: mkRT(w >> 3, h >> 3, false),
      quadScene: new THREE.Scene(),
      quadCam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
    };
    // 真 HDR 管线（需浮点扩展）：rtScene 全分辨率 16F（无 MSAA——WebKit
    // RT MSAA 零块缺陷，锯齿由 FXAA 补偿）；rtLDR 为合成输出/FXAA 输入；
    // 测光 64² 单级（Float 供 16KB readback，CPU 统计全幅/中心/聚焦天体三种
    // 均值——2026-10-07 起，取代旧双链）。旧链史：64→16→4→1 的 uTexel 取
    // 0.5/源宽——4 tap 全落同一源纹素，终值=单像素采样（2026-10-06 发现，
    // 此前所有标定均为中心像素假读数）；2:1 步进修复后链路正确，但聚焦天体
    // 测光需要逐纹素统计，链式 1×1 无法提供 → 收敛为单级 64² + CPU。
    // HDR 安全模式（hdrSafeMode）跳过这三张 RT，HDR 改走材质注入回退链
    if (hdr && !hdrSafeMode) {
      const mkLum = (n) => new THREE.WebGLRenderTarget(n, n, {
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
        format: THREE.RGBAFormat, type: THREE.FloatType, depthBuffer: false, stencilBuffer: false,
      });
      P.rtScene = mkRT(_sceneW(w), _sceneW(h), true);
      P.rtLDR = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false, stencilBuffer: false,
      });
      P.rtLum64 = mkLum(64);
    }
    // 回退路径画布副本（过亮提取的采样源）：copyFramebufferToTexture 抓
    // 默认帧缓冲，尺寸必须恒等于 drawingBuffer。**惰性创建**（见 ensureCopyTex）：
    // 真 HDR 管线不采样它，此前无条件分配等于在 HDR 上白占一整张 8-bit 全分辨率
    // 纹理（1920×1056 ≈ 8 MB）——内嵌浏览器显存吃紧时这类常驻占用会放大合成层
    // 异常，故 HDR 接管时释放、回退需要时再建。
    P.fbTex = null;
    /* 20261129（黑块 P0）：全屏四边形改为 8×8 细分（128 个小三角形）。
     * 单张覆盖 200 万像素的「两个超大三角形」是所有后处理 pass 唯一的几何，
     * 部分驱动/合成器在 tile 边界上对超大三角形做光栅化裁剪时会整块丢弃 →
     * 屏幕对齐的纯黑矩形（320×320 设备 px = 256×256 CSS，Chromium raster
     * tile 尺寸）。细分后每个三角形只横跨 1/8 屏，走常规 tile 路径；
     * 顶点着色器仍是 clip 坐标直传（见 POST_VS），像素输出逐位不变。 */
    P.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 8, 8));
    P.quad.frustumCulled = false;
    P.quadScene.add(P.quad);
    const mkMat = (fs, uniforms) => new THREE.ShaderMaterial({
      vertexShader: POST_VS, fragmentShader: fs, uniforms,
      depthTest: false, depthWrite: false,
    });
    P.matBlur = mkMat(POST_BLUR_FS, { tex: { value: null }, uDir: { value: new THREE.Vector2() } });
    P.matCopy = mkMat(POST_COPY_FS, { tex: { value: null }, uTexel: { value: new THREE.Vector2() } });
    P.matComp = mkMat(POST_COMP_FS, {
      b1: { value: null }, b2: { value: null }, b3: { value: null },
      uStr: { value: POST_BLOOM_STR },
    });
    P.matComp.blending = THREE.AdditiveBlending;
    P.matComp.transparent = true;
    if (hdr) {
      P.matLum = mkMat(POST_LUM_FS, {
        tex: { value: null }, uTexel: { value: new THREE.Vector2() },
      });
      P.matCompHdr = mkMat(POST_COMP_HDR_FS, {
        tex: { value: null }, b1: { value: null }, b2: { value: null }, b3: { value: null },
        uStr: { value: POST_BLOOM_STR }, uE: { value: 1 }, uEv: { value: 0 },
      });
      P.matFXAA = mkMat(POST_FXAA_FS, { tex: { value: null }, uTexel: { value: new THREE.Vector2() } });
    }
    // 遮挡预通道材质（层 2 天体 → 纯黑 + 写深度；见 renderPost 步骤 2a）
    P.blackMat = new THREE.MeshBasicMaterial({ color: 0x000000 });
    // 过亮提取材质（两条路径共用：RT 采样 rtScene / 回退采样画布副本，
    // 加色并入 rtSun 后走同一三级模糊 + 合成——见 renderPost 步骤 2c）
    P.matExtract = mkMat(POST_EXTRACT_FS, {
      tex: { value: null }, uE: { value: 1 }, uT: { value: 0.8 }, uG: { value: 1 },
    });
    P.matExtract.blending = THREE.AdditiveBlending;
    P.matExtract.transparent = true;
    post = P;
  }

  /* 回退路径的画布副本纹理：惰性创建 + 尺寸跟随 drawingBuffer。
   * r147 的 FramebufferTexture 第三参 format 无默认值——不传 = undefined →
   * texStorage2D INVALID_ENUM → 存储未分配 → copyTexSubImage2D 溢出（WebKit
   * 实测两连报），必须显式 RGBAFormat；过滤用 Linear（半分辨率提取采样）。 */
  function ensureCopyTex(P, w, h) {
    if (P.fbTex && P.fbTex.image.width === w && P.fbTex.image.height === h) return P.fbTex;
    if (P.fbTex) P.fbTex.dispose();
    P.fbTex = new THREE.FramebufferTexture(w, h, THREE.RGBAFormat);
    P.fbTex.minFilter = THREE.LinearFilter;
    P.fbTex.magFilter = THREE.LinearFilter;
    return P.fbTex;
  }

  /* 20261129d 兼容呈现：画布不带 MSAA 时（compat / ?noaa=1）用一趟 FXAA 顶替。
   * 做法与回退链同源——先把**已绘好的默认帧缓冲**抓成纹理，再全屏重绘：
   *  · 不复用 RT：r147 对任何非 XR 渲染目标强制线性输出（outputEncoding 取
   *    LinearEncoding），把场景直接渲进 RGBA8 RT 会丢掉 sRGB 的暗部精度
   *    （深空渐变出现色阶）；抓纹理拿到的是**最终 sRGB 值**，逐像素等价。
   *  · 纹理尺寸必须恒等于 drawingBuffer（copyTexSubImage2D 按纹理尺寸拷贝），
   *    否则溢出；尺寸变化时重建。
   *  · FramebufferTexture 的第三参 format 无默认值，必须显式 RGBAFormat
   *    （同 ensureCopyTex 的 WebKit 教训）。 */
  let _fxaaP = null;
  function ensureFxaaPresent(w, h) {
    if (!_fxaaP) {
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2, 8, 8));
      quad.frustumCulled = false;
      const scn = new THREE.Scene();
      scn.add(quad);
      _fxaaP = {
        tex: null, quad, scene: scn,
        cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
        mat: new THREE.ShaderMaterial({
          vertexShader: POST_VS, fragmentShader: POST_FXAA_FS,
          uniforms: { tex: { value: null }, uTexel: { value: new THREE.Vector2() } },
          depthTest: false, depthWrite: false,
        }),
      };
    }
    const t = _fxaaP.tex;
    if (!t || t.image.width !== w || t.image.height !== h) {
      if (t) t.dispose();
      const nt = new THREE.FramebufferTexture(w, h, THREE.RGBAFormat);
      nt.minFilter = THREE.LinearFilter;
      nt.magFilter = THREE.LinearFilter;
      _fxaaP.tex = nt;
      _fxaaP.mat.uniforms.tex.value = nt;
    }
    _fxaaP.mat.uniforms.uTexel.value.set(1 / w, 1 / h);
    return _fxaaP;
  }
  function presentFXAA() {
    if (msaaOn) return;                       // 有硬件 MSAA 时不重复处理
    const size = renderer.getDrawingBufferSize(_postSize);
    const F = ensureFxaaPresent(size.x, size.y);
    renderer.setRenderTarget(null);
    renderer.copyFramebufferToTexture(_copyPos, F.tex);
    F.quad.material = F.mat;
    renderer.render(F.scene, F.cam);          // 全屏覆盖，autoClear 清屏无副作用
  }

  /* ?blit=1：把画布内容拷进 2D 画布呈现（20261129g）。
   * 只做一次 GPU 侧 blit，不改渲染链；drawImage 在 preserveDrawingBuffer 下有定义。
   * 尺寸跟画布 backing 同步（窗口 resize 时自动跟上）。 */
  function presentBlit() {
    if (!blitCtx) return;
    const c = renderer.domElement;
    if (blitCv.width !== c.width || blitCv.height !== c.height) {
      blitCv.width = c.width; blitCv.height = c.height;
    }
    try { blitCtx.drawImage(c, 0, 0); } catch (e) { /* 取不到时保留上一帧 */ }
  }

  function resizePost() {
    if (!post) return;
    const size = renderer.getDrawingBufferSize(_postSize);
    const w = size.x, h = size.y;
    post.rtSun.setSize(w >> 1, h >> 1);
    post.rtHalfB.setSize(w >> 1, h >> 1);
    post.rtQuaA.setSize(w >> 2, h >> 2); post.rtQuaB.setSize(w >> 2, h >> 2);
    post.rtEigA.setSize(w >> 3, h >> 3); post.rtEigB.setSize(w >> 3, h >> 3);
    if (post.rtScene) { post.rtScene.setSize(_sceneW(w), _sceneW(h)); post.rtLDR.setSize(w, h); }
    // 画布副本纹理尺寸必须与 drawingBuffer 严格一致（glCopyTexSubImage2D 源窗口），
    // 不支持 setSize → 丢弃，按需在下一趟回退路径按新尺寸重建（ensureCopyTex）
    if (post.fbTex) { post.fbTex.dispose(); post.fbTex = null; }
  }

  /* 释放后处理链全部 GPU 资源（切换 HDR 安全模式时用；下次 ensurePost 重建）。
   * 首帧渲染即建链，重建成本一次性、发生在用户点按之后，可接受。 */
  function disposePost() {
    const P = post;
    if (!P) return;
    for (const k of ['rtSun', 'rtHalfB', 'rtQuaA', 'rtQuaB', 'rtEigA', 'rtEigB', 'rtScene', 'rtLDR', 'rtLum64']) {
      if (P[k]) { P[k].dispose(); P[k] = null; }
    }
    if (P.fbTex) { P.fbTex.dispose(); P.fbTex = null; }
    if (P.quad && P.quad.geometry) P.quad.geometry.dispose();
    for (const k of Object.keys(P)) {
      const v = P[k];
      if (v && v.isMaterial) v.dispose();
    }
    post = null;
    hdrPathOn = false;
  }

  /* HDR 安全模式：跳过全分辨率 16F rtScene/rtLDR（HDR 改走「材质注入直绘 +
   * 画布副本提取泛光」回退链，即 WebKit 一直在跑的已验证路径）。
   * 动机：黑块只在 HDR 下出现，且是 330×330 的屏幕对齐纯黑矩形（抹掉轨迹线
   * 与星点）——rtScene 是整条链里唯一的全分辨率 16F + D24 深度纹理 RT，
   * 部分驱动会整块返回零值。开关落进 HUD 徽标（RT / 回退）以便截图自证。 */
  function setHdrSafeMode(on) {
    on = !!on;
    if (on === hdrSafeMode) return hdrSafeMode;
    hdrSafeMode = on;
    disposePost();
    return hdrSafeMode;
  }

  /* 一趟全屏四边形 pass：换材质/uniform → 换目标 → 绘制 */
  function postPass(mat, target) {
    post.quad.material = mat;
    renderer.setRenderTarget(target);
    renderer.render(post.quadScene, post.quadCam);
  }

  /* 测光双链参数：全幅首级 64² 网格跨全帧（cell=1/64 uv，tap±cell/4）；
   * 中心链 uv 重映射 [0.25,0.75]（中央 50%×50% 区域），cell=1/128 uv'。 */
  const _uv1 = new THREE.Vector2(1, 1), _uv0 = new THREE.Vector2(0, 0);
  const _uvHalf = new THREE.Vector2(0.5, 0.5), _uvQuarter = new THREE.Vector2(0.25, 0.25);
  const _texelFull = new THREE.Vector2(1 / 128, 1 / 128);
  const _texelCenter = new THREE.Vector2(1 / 256, 1 / 256);

  /* —— 测光：64² 单级 Float readback（16KB，隔帧）→ CPU 统计三种均值 ——
   * 全幅 / 中心 50%（帧测光兜底）/ **聚焦天体盒**（聚焦全权唯一基准：_hdrSubject
   * 由 updateHdrSubject 每帧投影写入；盒半边 = 角半径 × 环系数（土星 2.41），
   * 特写封顶全屏 ≈ 全画面测光，远景只含天体——黑空永不稀释 meter，E 与距离无关）
   *
   * **20261114b：整段从「本帧合成之前、场景已渲染之后」移到帧首**，采样上一帧
   * 的 rtScene。理由：glReadPixels 是同步点，会强制 GPU 进程 flush 并等待；
   * 原先它插在 bloom 链与合成之间，等于在**帧中**打断一帧的绘制。真实 GPU 上
   * 实测驱动会打出 `GPU stall due to ReadPixels` 告警，而 HDR(RT) 正是唯一
   * 每帧做 readback 的路径——与用户「只有开 HDR 才出现黑块」的判别结果完全吻合。
   * 移到帧首后，同步点落在「上一帧命令已提交、本帧尚未发第一条绘制」的边界上，
   * 不再打断任何一趟 pass。代价是测光值多一帧延迟——曝光本来走 tau 指数平滑，
   * 视觉上不可辨（首帧用 meterReady 门控，不读未初始化的 rtScene）。 */
  function meterScene(P) {
    // 间隔帧数可调（hdrCfg.meterStride，默认 2 = 隔帧）：glReadPixels 是同步点，
    // 调大 = 减少强制 flush 次数（诊断「黑块是否由 readback 触发」的杠杆）
    const stride = Math.max(1, (hdrCfg.meterStride | 0) || 2);
    P.meterTick = ((P.meterTick || 0) + 1) % stride;
    if (P.meterTick !== 0) return;
    P.matLum.uniforms.tex.value = P.rtScene.texture;
    P.matLum.uniforms.uTexel.value.set(1 / P.rtScene.width, 1 / P.rtScene.height);
    postPass(P.matLum, P.rtLum64);
    renderer.readRenderTargetPixels(P.rtLum64, 0, 0, 64, 64, _lumBuf64);
    let sF = 0, sC = 0, bad = false;
    for (let i = 0; i < 4096; i++) {
      const v = _lumBuf64[i * 4];
      if (!isFinite(v)) { bad = true; break; }
      sF += v;
      if ((i & 63) >= 16 && (i & 63) < 48 && i >= 1024 && i < 3072) sC += v;
    }
    if (!bad) {
      hdrLum = 0.5 * (sF / 4096 + sC / 1024);
      let lS = -1;
      const S = _hdrSubject;
      if (S.on && S.big) {
        // 聚焦天体盒统计：49 tap（7×7 双线性落格）；亮度 > 2×地板 = 亮部
        // tap（排除夜面/环隙/天空——夜面占比随相位剧变，会污染均值）。
        // 有效性：亮部 ≥8 tap（亚像素/纯暗面目标采样不可靠 → 回退帧测光）。
        // meter = 0.5×亮部均值 + 0.5×全盒均值（亮部稳相位、全盒稳环隙）
        const K = 7, LIT = LUM_FLOOR * 2;
        let sA2 = 0, nA = 0, sL = 0, nL = 0;
        for (let iy = 0; iy < K; iy++) for (let ix = 0; ix < K; ix++) {
          const u = S.u0 + (S.u1 - S.u0) * ix / (K - 1);
          const v = S.v0 + (S.v1 - S.v0) * iy / (K - 1);
          if (u < 0 || u > 1 || v < 0 || v > 1) continue;
          const tx = Math.min(63, Math.round(u * 63));
          const ty = Math.min(63, Math.round(v * 63));
          const val = _lumBuf64[(ty * 64 + tx) * 4];
          sA2 += val; nA++;
          if (val > LIT) { sL += val; nL++; }
        }
        if (nA >= 5 && nL >= 8) lS = 0.5 * (sL / nL + sA2 / nA);
      }
      hdrLumS = lS;
    }
  }

  /* —— 黑块取证（控制台 CassiniScene.diagBlack()，或按 F9）——
   * 症状：移动视角时出现屏幕对齐的纯黑矩形（330×330 量级，抹掉轨迹线与星点），
   * 停止移动后小概率残留，只在 HDR 下出现。
   * 取证：同一帧内分别读回「画布」「rtLDR（合成输出，FXAA 前）」并统计 rtScene
   * 的测光零 tap 数，各自跑 8px cell 零块检测：
   *   画布/rtLDR 干净、屏幕上却有块 → 块加在 WebGL 之后（宿主合成层）
   *   rtLDR 或 rtScene 有块          → 在我们自己的帧缓冲里，按命中层定位
   * 结果写 console 并挂 window.__lastDiag（含命中矩形与画布 PNG 数据 URL）。 */
  let _diagReq = null;
  let _pointReq = null;   // 单点取证请求（Shift + 点击画面，见 runPointDiag）

  /* IEEE754 半精度 → float（readRenderTargetPixels 读 16F 得到原生半精度字） */
  function _h2f(h) {
    const s = (h & 0x8000) >> 15, e = (h & 0x7C00) >> 10, f = h & 0x03FF;
    if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
    if (e === 0x1F) return f ? NaN : (s ? -Infinity : Infinity);
    return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
  }

  /* step：cell 内采样步长（默认 1 = 逐像素）。连续帧监测（diagStreak）用 2，
   * 扫描量降到 1/4；零块判定本身只需要「整块接近 0」，采样不影响灵敏度。 */
  function _zeroRects(buf, w, h, cs, step) {
    cs = cs || 8;
    step = step || 1;
    const cw = (w / cs) | 0, ch = (h / cs) | 0;
    if (!cw || !ch) return [];
    const cl = new Float32Array(cw * ch);
    const nSub = Math.ceil(cs / step) * Math.ceil(cs / step);
    for (let cy = 0; cy < ch; cy++) {
      const y0 = cy * cs;
      for (let cx = 0; cx < cw; cx++) {
        const x0 = cx * cs;
        let s = 0;
        for (let y = 0; y < cs; y += step) {
          let i = ((y0 + y) * w + x0) * 4;
          for (let k = 0; k < cs; k += step, i += 4 * step) s += buf[i] * 0.299 + buf[i + 1] * 0.587 + buf[i + 2] * 0.114;
        }
        cl[cy * cw + cx] = s / nSub;
      }
    }
    const zero = new Uint8Array(cw * ch), seen = new Uint8Array(cw * ch);
    /* 20261129b 修复（阈值假阳性）：原判据是 `cl[i] < 1`（8-bit luma），但深空
     * 视角下整幅平均亮度只有 0.2~0.4（HDR 合成后天空接近纯零），于是 97% 的
     * cell 都被判零、整幅连成一个「2544×1408 全屏零块」——用户按 F9 每次在深空
     * 都得到「块在帧缓冲内」，反而把真正的定层信息淹掉（实测：独立 readPixels
     * 统计 mean 0.283 / 非零像素 12.3%，画布完全正常）。
     * 零块的定义是**整块被写 0**：8×8 均值应当严格接近 0；正常深空有星点与
     * 天空微光把均值抬到 0.2 以上。故阈值取 0.05。 */
    for (let i = 0; i < cl.length; i++) if (cl[i] < 0.05) zero[i] = 1;
    const out = [], stack = new Int32Array(cw * ch);
    for (let i0 = 0; i0 < zero.length; i0++) {
      if (!zero[i0] || seen[i0]) continue;
      let sp = 0, n = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
      stack[sp++] = i0; seen[i0] = 1;
      while (sp > 0) {
        const q = stack[--sp], qy = (q / cw) | 0, qx = q - qy * cw;
        n++;
        if (qx < x0) x0 = qx; if (qx > x1) x1 = qx; if (qy < y0) y0 = qy; if (qy > y1) y1 = qy;
        const nb = [qx > 0 ? q - 1 : -1, qx < cw - 1 ? q + 1 : -1, qy > 0 ? q - cw : -1, qy < ch - 1 ? q + cw : -1];
        for (let t = 0; t < 4; t++) {
          const j = nb[t];
          if (j >= 0 && zero[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
      const bw = (x1 - x0 + 1) * cs, bh = (y1 - y0 + 1) * cs;
      const fill = n / ((x1 - x0 + 1) * (y1 - y0 + 1));
      if (bw >= 48 && bh >= 48 && fill >= 0.85) {
        /* 20261129c：边界框内的**逐像素**统计。8×8 均值 < 0.05 只说明「这块很暗」，
         * 真伪的分水岭是「是否被整块写 0」——真零块 nz≈0，深空无星区 nz 仍可能是
         * 几千（星点被 JPEG/量化压到 1~2 也会被 8×8 均值吞掉）。有了 nz/nan/max，
         * 浮层一句话就能分辨「真块」与「无星区」。 */
        let pnz = 0, pmx = 0;
        const px0 = x0 * cs, px1 = (x1 + 1) * cs, py0 = y0 * cs, py1 = (y1 + 1) * cs;
        for (let yy = py0; yy < py1 && yy < h; yy += step) {
          let i = (yy * w + px0) * 4;
          for (let xx = px0; xx < px1 && xx < w; xx += step, i += 4 * step) {
            const v = buf[i] + buf[i + 1] + buf[i + 2];
            if (v > 0) { pnz++; if (v > pmx) pmx = v; }
          }
        }
        out.push({
          x: px0, y: py0, w: bw, h: bh, fill: +fill.toFixed(2),
          nz: pnz, max: pmx, nzPct: +(100 * pnz / Math.max(1, bw * bh)).toFixed(3),
        });
      }
    }
    out.sort((a, b) => b.w * b.h - a.w * a.h);
    return out.slice(0, 4);
  }

  /* 画布读回（GL 原点在左下）→ 半尺寸 PNG data URL，供下载/比对 */
  function _bufToPng(buf, w, h) {
    const dw = Math.max(1, w >> 1), dh = Math.max(1, h >> 1);
    const cv = document.createElement('canvas');
    cv.width = dw; cv.height = dh;
    const cx = cv.getContext('2d');
    const img = cx.createImageData(dw, dh);
    for (let y = 0; y < dh; y++) {
      const sy = (h - 1) - (y << 1);
      for (let x = 0; x < dw; x++) {
        const si = (sy * w + (x << 1)) * 4, di = (y * dw + x) * 4;
        img.data[di] = buf[si]; img.data[di + 1] = buf[si + 1]; img.data[di + 2] = buf[si + 2];
        img.data[di + 3] = 255;
      }
    }
    cx.putImageData(img, 0, 0);
    return cv.toDataURL('image/png');
  }

  function runDiag() {
    const req = _diagReq;
    _diagReq = null;
    const R = renderer, gl = R.getContext();
    const w = R.domElement.width, h = R.domElement.height;
    const res = {
      w, h, hdrPath: hdrPathOn, safeMode: hdrSafeMode,
      canvas: [], rtLDR: [], meterZeros: -1, lum: hdrLum,
    };
    try {
      const b1 = new Uint8Array(w * h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b1);
      res.canvas = _zeroRects(b1, w, h, 8);
      res.png = _bufToPng(b1, w, h);
    } catch (e) { res.errCanvas = String(e).slice(0, 80); }
    try {
      if (post && post.rtLDR) {
        const b2 = new Uint8Array(w * h * 4);
        R.readRenderTargetPixels(post.rtLDR, 0, 0, w, h, b2);
        res.rtLDR = _zeroRects(b2, w, h, 8);
      }
    } catch (e) { res.errLDR = String(e).slice(0, 80); }
    /* 20261129c：块命中时，把 **rtScene 同区域** 读回来。这是唯一能一次定层的判据：
     *   rtScene 该区域 nz≈0 / max≈0  → 块产生于 rtScene 内部（光栅化丢 tile 或
     *                                  深度缓冲垃圾值把整块片元剔除），合成 pass 只是
     *                                  忠实地把 0 搬上来；
     *   rtScene 该区域有内容(max>0)   → rtScene 好、块产生于合成 pass 写 rtLDR 时。
     * rtScene 是 HalfFloatType，readRenderTargetPixels 必须给 Uint16Array（给
     * Float32Array 会被 three 转成 FLOAT 读取 → 类型不匹配、静默全零/报错）。 */
    try {
      const hit = res.canvas[0] || res.rtLDR[0];
      if (post && post.rtScene && hit) {
        const pad = 12;
        // ?hds<1 时 rtScene 比画布小，画布坐标须按比例换算到 rtScene 坐标系
        const sw = post.rtScene.width / w, sh = post.rtScene.height / h;
        const bx0 = Math.max(0, Math.floor((hit.x - pad) * sw));
        const by0 = Math.max(0, Math.floor((hit.y - pad) * sh));
        const bx1 = Math.min(post.rtScene.width, Math.ceil((hit.x + hit.w + pad) * sw));
        const by1 = Math.min(post.rtScene.height, Math.ceil((hit.y + hit.h + pad) * sh));
        const rw = bx1 - bx0, rh = by1 - by0;
        if (rw > 0 && rh > 0) {
          const hb = new Uint16Array(rw * rh * 4);
          R.readRenderTargetPixels(post.rtScene, bx0, by0, rw, rh, hb);
          let nz = 0, nan = 0, mx = 0, sum = 0;
          for (let i = 0; i < hb.length; i += 4) {
            const a = _h2f(hb[i]), b = _h2f(hb[i + 1]), c = _h2f(hb[i + 2]);
            if (a !== a || b !== b || c !== c) { nan++; continue; }
            const v = a + b + c;
            if (v > 0) { nz++; if (v > mx) mx = v; }
            sum += v;
          }
          res.rtSceneBox = {
            x: bx0, y: by0, w: rw, h: rh, nz, nan,
            max: +mx.toFixed(4), mean: +(sum / (rw * rh) / 3).toExponential(2),
          };
        }
      }
    } catch (e) { res.errScene = String(e).slice(0, 80); }
    try {
      if (post && post.rtLum64) {
        let z = 0;
        for (let i = 0; i < 4096; i++) if (_lumBuf64[i * 4] === 0) z++;
        res.meterZeros = z;
      }
    } catch (e) { /* 忽略 */ }
    window.__lastDiag = res;
    const brief = {
      canvas: res.canvas, rtLDR: res.rtLDR, rtSceneBox: res.rtSceneBox || null,
      meterZeros: res.meterZeros,
      lum: res.lum, hdrPath: res.hdrPath, safeMode: res.safeMode, w, h,
    };
    console.log('[diag] 黑块取证', JSON.stringify(brief));
    // 结论同时送到屏幕（main.js 的 cassini-diag 监听器）——内嵌预览里不方便开
    // 控制台，用户按 F9 要能直接看到「块在画布内 / 在合成层」的判读
    // 20261129b：整幅被判零 ≠ 矩形零块（深空/整屏黑）。单列一档，避免假阳性
    // 把「块在合成层」这条真结论盖掉。
    const coversAll = (r) => !!r && r.w >= w * 0.95 && r.h >= h * 0.95;
    const blk = res.canvas[0] || res.rtLDR[0] || null;
    let text, bad = false, mode = 'afterWebGL';
    res.allBlack = coversAll(blk);
    if (blk && res.allBlack) {
      res.allBlack = true; mode = 'allBlack';
      // 整幅接近纯黑：可能是深空视角（正常）、也可能是整屏黑屏（真故障）
      const lumTxt = res.lum >= 0 ? res.lum.toFixed(4) : 'n/a';
      text = '画布整体接近纯黑（不是矩形零块，测得亮度 ' + lumTxt + '）→ 请在有星点/轨迹的' +
             '画面下重测；若整屏黑却是故障，请开「HDR 安全模式」对比';
      console.log('[diag] ' + text);
    } else if (blk) {
      /* 20261129c：三层判读，优先级从「能定层」到「只能猜」。
       *   rtSceneBox 存在且 nz===0 → 块铁定产生于 rtScene 内部（A 层落实）；
       *   rtSceneBox 存在且 nz>0   → rtScene 干净，块产生在合成 pass 写 rtLDR 时；
       *   无 rtSceneBox（回退/安全模式）→ 退回「画布 vs rtLDR」两处比对；
       *   且先过滤「偏暗但不是零块」：边界框内非零像素 > 0.5% 说明这块根本没被
       *   整块写 0（深空稀疏星区），不应报警，否则真结论又会被淹掉。 */
      const f = (r) => r ? Math.round(r.w) + '×' + Math.round(r.h) + '@' + Math.round(r.x) + ',' + Math.round(r.y) +
        '（非零' + r.nz + 'px' + (r.max ? ' max' + r.max : '') + '）' : '无';
      const both = res.canvas.length && res.rtLDR.length;
      const sb = res.rtSceneBox;
      const dens = blk.nzPct;
      if (!sb && dens > 0.5) {
        mode = 'dust';   // 偏暗但不是「被写 0」，不是故障
        text = '检测到偏暗矩形 ' + f(blk) + '，非零占比 ' + dens +
               '%（不是整块写 0）→ 深空稀疏星区，非零块';
        console.log('[diag] ' + text);
      } else if (sb && sb.nz === 0) {
        bad = true; mode = 'rtScene';
        text = '真零块 画布:' + f(res.canvas[0]) + ' 合成:' + f(res.rtLDR[0]) +
               ' | rtScene 同区域整块全零（' + sb.w + '×' + sb.h + ' max=0' +
               (sb.nan ? ' NaN' + sb.nan : '') + '）→ 块产生**在 rtScene 内部**' +
               '（光栅化丢 tile，或深度缓冲把整块片元剔除），合成 pass 只是忠实搬运';
        console.log('[diag] ' + text);
      } else if (sb) {
        bad = true; mode = 'compPass';
        text = '真零块 画布:' + f(res.canvas[0]) + ' 合成:' + f(res.rtLDR[0]) +
               ' | rtScene 同区域**有内容**（非零' + sb.nz + 'px max' + sb.max + '）' +
               '→ rtScene 正常，块产生**在合成 pass 写 rtLDR 时**（quad 光栅化/写回丢 tile）';
        console.log('[diag] ' + text);
      } else {
        bad = true; mode = 'inBuffer';
        text = '检出零块 画布:' + f(res.canvas[0]) + ' 合成:' + f(res.rtLDR[0]) + ' → ' +
               (both ? '两处都有＝块在 rtScene 或合成 pass 内'
                     : (res.canvas.length ? '只在画布＝present / MSAA resolve 层'
                                          : '只在合成输出＝rtLDR 链内')) +
               (res.hdrPath ? '（无 rtScene 可比对，请开启「HDR 安全模式」后重试）' : '');
        console.log('[diag] ' + text);
      }
      try {
        const a = document.createElement('a');
        a.href = res.png; a.download = 'cassini_diag_' + Date.now() + '.png';
        a.click();
        text += '（已下载快照）';
      } catch (e) { /* 下载被拦时仅日志 */ }
    } else {
      /* 20261129b：删掉原「meterZeros > 50 → 块在 rtScene 内」分支——测光 shader
       * 输出 max(lum, LUM_FLOOR=0.0022)，_lumBuf64 永远没有严格 0，该判据恒假
       * （死代码，自测光链改成单级 64² 起就从未触发过）。真要抓 rtScene 内部零块，
       * 必须给测光 shader 单开一个未加地板的通道并重新标定，不在本轮范围。 */
      text = res.hdrPath
        ? '画布与 rtLDR 均干净 → 块不在我们的渲染链内；若肉眼仍见黑块，即为浏览器合成/扫描输出层（硬件 overlay）'
        : '画布与 rtLDR 均干净 → 块不在我们的渲染链内；若肉眼仍见黑块，即为浏览器合成/扫描输出层（硬件 overlay）';
      console.log('[diag] ' + text);
    }
    res.verdict = mode;
    /* 20261129d：结论后缀带上「哪块 GPU / 哪个后端 / MSAA 还是 FXAA」——
     * 黑块是设备相关的，一张浮层截图就应自带全部现场信息，不必再反问用户。 */
    text += ' 〔' + (gpuLabel || 'GPU?') + ' · ' + (msaaOn ? 'MSAA' : 'FXAA') +
            (noOverlay ? ' · noOVL' : '') + '〕';
    try {
      window.dispatchEvent(new CustomEvent('cassini-diag', { detail: { text, bad, mode } }));
    } catch (e) { /* 事件不可用时仅日志 */ }
    if (req) req.resolve(res);
  }

  /* 下一帧渲染结束后取证一次（Promise 2s 超时兜底） */
  function diagBlack() {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (_diagReq) { _diagReq = null; resolve({ error: 'timeout' }); }
      }, 2000);
      _diagReq = { resolve: (r) => { clearTimeout(timer); resolve(r); } };
    });
  }

  /* —— 连续帧零块监测（`?streak=1`，或控制台 CassiniScene.diagStreak(N)）——
   * 动机（20261129g）：用户实测症状是「移动视角时黑块闪烁，停下有几率停留」——
   * 这是**间歇帧**故障，而 F9 只采样「按键那一帧」，静态取证注定抽不到它（六次
   * 截图 + 多轮 F9 全部干净就是这么来的）。所以改成**逐帧**扫描 N 帧，一旦命中
   * 立刻把该帧存 PNG 并记下相机位形——把「第一次真正抓到块」变成可复现的证据。
   * 判据与 F9 同源（_zeroRects），另加两道过滤，避免深空稀疏星区误报：
   *   ① 边界框内逐像素非零占比 < 0.05%（真块是被整块写 0，nzPct 恒 0）；
   *   ② 面积 ≥ minArea（默认 64×64）。
   * 代价：每帧一次全画布 readPixels（~8 MB）+ JS 扫描，实测帧率会掉到 15~25，
   * 这是取证模式，不是常规运行路径。`every` 可跳帧（默认 1 = 逐帧）。 */
  let _streak = null;
  function _streakEmit(text, bad, done) {
    try {
      window.dispatchEvent(new CustomEvent('cassini-streak', { detail: { text, bad: !!bad, done: !!done } }));
    } catch (e) { /* 事件不可用时仅日志 */ }
  }
  function _camSnap() {
    try {
      const p = camera.position;
      return [Math.round(p.x), Math.round(p.y), Math.round(p.z), +camera.fov.toFixed(1)];
    } catch (e) { return null; }
  }
  function diagStreak(frames, opt) {
    opt = opt || {};
    const total = Math.max(1, (frames | 0) || 360);
    return new Promise((resolve) => {
      _streak = {
        total, i: 0, checked: 0, hits: 0, first: null, firstBox: null,
        framesHits: [], every: Math.max(1, opt.every | 0 || 1),
        minArea: opt.minArea || 64 * 64, step: opt.step || 2,
        t0: performance.now(), resolve,
      };
      _streakEmit('连续帧监测启动：' + total + ' 帧 · 请移动视角找出黑块', false, false);
      console.log('[streak] start', total, 'frames');
    });
  }
  function _streakTick() {
    const S = _streak;
    if (!S) return;
    S.i++;
    if (S.i % S.every) return;
    const R = renderer, gl = R.getContext();
    const w = R.domElement.width, h = R.domElement.height;
    let hit = null;
    try {
      const b = new Uint8Array(w * h * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, b);
      S.checked++;
      const rs = _zeroRects(b, w, h, 8, S.step);
      for (let i = 0; i < rs.length; i++) {
        const r = rs[i];
        if (r.nzPct < 0.05 && r.w * r.h >= S.minArea) { hit = r; break; }
      }
      if (hit) {
        S.hits++;
        S.framesHits.push({ frame: S.i, box: hit, cam: _camSnap() });
        if (!S.first) {
          S.firstBox = hit;
          S.first = _bufToPng(b, w, h);
          try {
            const a = document.createElement('a');
            a.href = S.first;
            a.download = 'cassini_streak_hit_' + S.i + '_' + Math.round(hit.x) + 'x' + Math.round(hit.y) + '.png';
            a.click();
          } catch (e) { /* 下载被拦时仅日志 */ }
        }
      }
    } catch (e) { S.err = String(e).slice(0, 80); }
    if (S.i % 10 === 0 && S.i < S.total) {
      _streakEmit('连续帧监测 ' + S.i + '/' + S.total + ' · 命中 ' + S.hits + ' 帧' +
        (hit ? '（本帧 ' + Math.round(hit.w) + '×' + Math.round(hit.h) + '@' +
          Math.round(hit.x) + ',' + Math.round(hit.y) + '）' : ''), S.hits > 0, false);
    }
    if (S.i >= S.total) {
      const secs = ((performance.now() - S.t0) / 1000).toFixed(1);
      const fb = S.firstBox;
      const text = S.hits > 0
        ? '连续 ' + S.checked + ' 帧命中 ' + S.hits + ' 帧（' + secs + 's）· 首帧 ' +
          Math.round(fb.w) + '×' + Math.round(fb.h) + '@' + Math.round(fb.x) + ',' + Math.round(fb.y) +
          ' · 块在画布内，已下载该帧（相机 ' + (S.framesHits[0].cam || '?') + '）'
        : '连续 ' + S.checked + ' 帧全部干净（' + secs + 's，画布读回）→ 块不在画布' +
          '；若眼睛仍见黑块，把窗口拖动一下：块跟着窗口走=合成层，钉在屏幕原位=扫描输出/驱动';
      console.log('[streak] ' + text, S.framesHits);
      _streakEmit(text, S.hits > 0, true);
      const out = { checked: S.checked, hits: S.hits, frames: S.framesHits, png: S.first, err: S.err };
      window.__lastStreak = out;
      const done = S.resolve;
      _streak = null;
      if (done) done(out);
    }
  }

  /* 单点取证（Shift + 点击画面）：判读屏幕某点在**画布**里究竟是什么值，
   * 以及该点最上层是哪个 DOM 元素。
   * 动机：整幅扫描靠 readPixels（画布内），若黑块其实来自 WebGL 之上的
   * DOM 覆盖层，画布读回会一切正常。点名取证一句话就能分开两种情况：
   *   - 画布 32×32 邻域全零        → 块在帧缓冲内（渲染链）
   *   - 画布正常、命中非 canvas 元素 → 覆盖层/合成层（DOM）
   *   - 画布正常、命中就是 canvas   → 加在浏览器合成层（WebGL 之后） */
  function diagAt(clientX, clientY) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (_pointReq) { _pointReq = null; resolve({ error: 'timeout' }); }
      }, 2000);
      _pointReq = { x: clientX, y: clientY, resolve: (r) => { clearTimeout(timer); resolve(r); } };
    });
  }

  function runPointDiag() {
    const req = _pointReq;
    _pointReq = null;
    const R = renderer, gl = R.getContext();
    const cv = R.domElement, rect = cv.getBoundingClientRect();
    const dpr = cv.width / rect.width;
    const px = Math.round((req.x - rect.left) * dpr);
    const py = Math.round((rect.bottom - req.y) * dpr);   // GL 原点在左下
    const N = 32;
    const x0 = Math.max(0, Math.min(cv.width - N, px - (N >> 1)));
    const y0 = Math.max(0, Math.min(cv.height - N, py - (N >> 1)));
    const res = { px, py, dpr: +dpr.toFixed(3), allZero: false, mean: -1, el: null };
    try {
      const buf = new Uint8Array(N * N * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(x0, y0, N, N, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      let sum = 0, zeros = 0;
      for (let i = 0; i < N * N; i++) {
        const l = buf[i * 4] * 0.299 + buf[i * 4 + 1] * 0.587 + buf[i * 4 + 2] * 0.114;
        sum += l;
        if (buf[i * 4] === 0 && buf[i * 4 + 1] === 0 && buf[i * 4 + 2] === 0) zeros++;
      }
      res.mean = +(sum / (N * N)).toFixed(2);
      res.zeroFrac = +(zeros / (N * N)).toFixed(3);
      res.allZero = zeros === N * N;
    } catch (e) { res.err = String(e).slice(0, 60); }
    try {
      const el = document.elementFromPoint(req.x, req.y);
      res.el = !el ? null
        : el === cv ? 'canvas'
        : el.id ? '#' + el.id
        : el.className ? '.' + String(el.className).split(' ')[0]
        : el.tagName;
    } catch (e) { /* 忽略 */ }

    let text, bad = false, mode = 'compositor';
    if (res.allZero) {
      bad = true; mode = 'inBuffer';
      text = '该点画布 32×32 全为 0 → 黑块在 WebGL 帧缓冲内' +
             (hdrPathOn ? '（请开「HDR 安全模式」后重试）' : '');
    } else if (res.el && res.el !== 'canvas') {
      bad = true; mode = 'dom';
      text = '画布该点有内容，但最上层是 DOM 元素 ' + res.el + ' → 是覆盖层把画面盖住了';
    } else if (res.mean >= 0 && res.mean < 1) {
      mode = 'nearZero';
      text = '画布该点几乎全黑（均值 ' + res.mean + '）→ 可能点在无星天空，请对准黑块中心再试';
    } else {
      text = '画布该点正常（均值 ' + res.mean + '，最上层 = canvas）→ 黑块加在浏览器合成层';
    }
    res.verdict = mode;
    console.log('[diag] 单点取证', JSON.stringify({ px: res.px, py: res.py, mean: res.mean, zeroFrac: res.zeroFrac, el: res.el, verdict: mode }));
    try {
      window.dispatchEvent(new CustomEvent('cassini-diag', { detail: { text, bad, mode } }));
    } catch (e) { /* 忽略 */ }
    if (req) req.resolve(res);
  }

  /* 太阳掩膜是否需要绘制（20261129，黑块 P3 配套）：太阳中心投影已在画面外、
   * 且 9R 外冕的屏幕半径也够不到屏幕时返回 false。保守取向——任何不确定分支
   * （无 entry、距离异常、相机矩阵未就绪）都返回 true，宁可多画一趟。 */
  const _sunMaskP = new THREE.Vector3();
  let _sunMaskSkips = 0;   // 累计跳过次数（调试探针：验证掩膜跳过是否按预期生效）
  function sunMaskNeeded() {
    const se = registry.get('sun');
    if (!se || !se.group) return true;
    const g = se.group.position;
    const d = Math.hypot(g.x, g.y, g.z);
    if (!(d > SUN_RADIUS * 2)) return true;      // 贴近太阳/异常 → 保守绘制
    _sunMaskP.set(g.x, g.y, g.z).project(camera);
    if (_sunMaskP.z > 1) return false;           // 在相机身后
    // 9R 外冕在 NDC 里的半径（tan 近似，竖向基准）；横向按 aspect 换算后取保守上界
    const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const ry = (SUN_RADIUS * 9) / d / halfTan;
    const rx = ry / Math.max(0.2, Math.min(1, camera.aspect || 1));
    return Math.abs(_sunMaskP.x) < 1 + rx && Math.abs(_sunMaskP.y) < 1 + ry;
  }

  function renderPost() {
    ensurePost();
    const P = post;
    // drawing buffer 尺寸漂移兜底（如嵌入式内核改背衬缩放而不派发 resize 事件）
    // 20261129：补高度比较——旧条件只看宽度，窗口「只改高」时 rtScene/rtLDR 保持
    // 旧高度，合成与 FXAA 的 uv 会整体错位（且 depthTexture 与颜色附件尺寸不一致）。
    const size = renderer.getDrawingBufferSize(_postSize);
    if ((P.rtScene && (P.rtScene.width !== _sceneW(size.x) || P.rtScene.height !== _sceneW(size.y))) ||
        P.rtSun.width !== (size.x >> 1) || P.rtSun.height !== (size.y >> 1)) resizePost();
    // 真 HDR 管线门禁：开关 && 真实光照 && 浮点 RT 就绪（__forceDirect 逃生）
    const hdrRT = !!(P.rtScene && hdrEnabled && realisticOn && !window.__forceDirect);
    hdrPathOn = hdrRT;
    // HDR 接管时释放回退路径的画布副本纹理（约 8 MB@1920×1056，HDR 下纯浪费）
    if (hdrRT && P.fbTex) { P.fbTex.dispose(); P.fbTex = null; }
    // 1a) 测光（帧首，采样上一帧 rtScene）：见 meterScene 注释
    if (hdrRT && P.meterReady) meterScene(P);
    // 1) 场景：HDR 管线渲入 rtScene（16F 无 MSAA，sRGB 编码 HDR 值，注释见
    //    POST_LUM_FS 上方）；回退路径直绘画布（硬件 MSAA，原零 RT 开销路径）
    renderer.setRenderTarget(hdrRT ? P.rtScene : null);
    renderer.render(scene, camera);
    if (hdrRT) P.meterReady = true;   // rtScene 已有真实内容，下一帧起测光有效
    // 1b) 回退路径：抓画布副本（步骤 2c 过亮提取的采样源——画布值已含
    //     曝光与色调映射，提取阈值直接作用在「用户看到的亮度」上）
    if (!hdrRT) renderer.copyFramebufferToTexture(_copyPos, ensureCopyTex(P, size.x, size.y));
    // 2) 太阳掩膜 → 半分辨率 RT，与画布可见性保持一致：
    //    2a) 遮挡预通道：层 2（全部不透明天体）以纯黑材质渲入 rtSun——本趟
    //        renderer.render 的 autoClear 完成清屏（颜色+深度，不依赖手动 clear，
    //        规避 WebKit 的 RT 深度路径缺陷），天体深度留档作遮挡判据；
    //    2b) 太阳三件套（层 1）在 autoClear=false 下叠绘：盘面与光晕壳均开
    //        深度测试 → 被行星凌掩的部分不进 bloom 源（太阳沉入土星 limb 时
    //        泛光随几何同步消退、地球可正常挡住泛光——2026-10-05 用户反馈）。
    //        壳心亮核被日面深度挡掉与画布语义一致；显式清屏后 WebKit 实测
    //        （Playwright WebKit）壳完整渲染，早前的掩膜暗缺陷不再复现。
    //    20261129（黑块 P3）：太阳整颗落在画面外时掩膜两趟整段跳过——太阳不进
    //        bloom 源，唯一要做的只是把 rtSun 清空（否则 2c 加色会叠上一帧的
    //        太阳残影）。远景土星视角常驻此状态，每帧省两次全场景 render。
    const sunOn = sunMaskNeeded();
    if (!sunOn) _sunMaskSkips++;
    camera.layers.set(2);
    scene.overrideMaterial = P.blackMat;
    renderer.setRenderTarget(P.rtSun);
    if (sunOn) {
      renderer.render(scene, camera);
      scene.overrideMaterial = null;
      camera.layers.set(1);
      renderer.autoClear = false;
      renderer.render(scene, camera);
      renderer.autoClear = true;
    } else {
      renderer.clear(true, true, false);   // 颜色 + 深度（rtSun 带深度缓冲）
    }
    scene.overrideMaterial = null;
    camera.layers.set(0);
    // 2c) 过亮提取 → 加色进 rtSun（bloom 源 = 太阳掩膜 ∪ 亮度超阈值区域）：
    //     RT 源 rtScene（×uE 折曝光后亮度选权重）；回退源画布副本（已含曝光）。
    //     禁清屏——rtSun 已含太阳掩膜，本 pass 纯加色。效果类改动按约定仅
    //     HDR 开启时生效（HDR 关的普通真实光照模式保持 item 1 原貌）
    if (hdrEnabled) {
      renderer.autoClear = false;
      P.matExtract.uniforms.tex.value = hdrRT ? P.rtScene.texture : P.fbTex;
      P.matExtract.uniforms.uE.value = hdrRT ? hdrU.uExposure.value : 1;
      P.matExtract.uniforms.uT.value = hdrRT ? hdrCfg.bloomT : hdrCfg.bloomT2;
      P.matExtract.uniforms.uG.value = hdrCfg.bloomG;
      postPass(P.matExtract, P.rtSun);
      renderer.autoClear = true;
    }
    // 3) 三级「下采样 + H/V 高斯」：半 → 四分之一 → 八分之一，晕径逐级翻倍；
    //    每级双程（1.5 与 3.0 texel 步进）——单程晕核小，「光晕一块」的硬斑感
    //    来源之一（20261008e 用户反馈）
    const blurHV = (a, b, w, h) => {
      for (const s of [1.5, 3.0]) {
        P.matBlur.uniforms.tex.value = a.texture;
        P.matBlur.uniforms.uDir.value.set(s / w, 0);
        postPass(P.matBlur, b);
        P.matBlur.uniforms.tex.value = b.texture;
        P.matBlur.uniforms.uDir.value.set(0, s / h);
        postPass(P.matBlur, a);
      }
    };
    blurHV(P.rtSun, P.rtHalfB, P.rtSun.width, P.rtSun.height);
    P.matCopy.uniforms.tex.value = P.rtSun.texture;
    P.matCopy.uniforms.uTexel.value.set(0.5 / P.rtSun.width, 0.5 / P.rtSun.height);
    postPass(P.matCopy, P.rtQuaA);
    blurHV(P.rtQuaA, P.rtQuaB, P.rtQuaA.width, P.rtQuaA.height);
    P.matCopy.uniforms.tex.value = P.rtQuaA.texture;
    P.matCopy.uniforms.uTexel.value.set(0.5 / P.rtQuaA.width, 0.5 / P.rtQuaA.height);
    postPass(P.matCopy, P.rtEigA);
    blurHV(P.rtEigA, P.rtEigB, P.rtEigA.width, P.rtEigA.height);
    // 4) 合成（双路径）：
    if (hdrRT) {
      // 4b) 统一合成：场景 + bloom（线性域加色，光晕参与曝光）→ ×E×2^EV →
      //     ACES → sRGB → dither → rtLDR（材质级注入在管线期休眠，无双重映射）
      P.matCompHdr.uniforms.tex.value = P.rtScene.texture;
      P.matCompHdr.uniforms.b1.value = P.rtSun.texture;
      P.matCompHdr.uniforms.b2.value = P.rtQuaA.texture;
      P.matCompHdr.uniforms.b3.value = P.rtEigA.texture;
      P.matCompHdr.uniforms.uE.value = hdrU.uExposure.value;
      P.matCompHdr.uniforms.uEv.value = hdrCfg.ev;
      postPass(P.matCompHdr, P.rtLDR);
      // 4c) FXAA：rtLDR → 画布（rtScene 无 MSAA 的锯齿补偿）
      P.matFXAA.uniforms.tex.value = P.rtLDR.texture;
      P.matFXAA.uniforms.uTexel.value.set(1 / P.rtLDR.width, 1 / P.rtLDR.height);
      postPass(P.matFXAA, null);
    } else {
      // 4') 回退：bloom 加色合成回画布（场景已在步骤 1 绘好，禁清屏避免抹掉场景）
      P.matComp.uniforms.b1.value = P.rtSun.texture;
      P.matComp.uniforms.b2.value = P.rtQuaA.texture;
      P.matComp.uniforms.b3.value = P.rtEigA.texture;
      renderer.autoClear = false;
      postPass(P.matComp, null);
      renderer.autoClear = true;
      presentFXAA();   // 兼容呈现：无 MSAA 时对「场景+泛光」的合成结果补 FXAA
    }
    if (blitCtx) presentBlit();      // ?blit=1：换呈现路径（合成层 A/B）
    if (_pointReq) runPointDiag();
    if (_diagReq) runDiag();   // 帧末取证（此时画布内容仍是本帧的）
    if (_streak) _streakTick(); // 连续帧监测（?streak=1）
  }

  function render() {
    bakeLiveEnv();   // 实时环境烘焙（自门禁：真实光照 + 飞船可见 + 帧节流）
    // __forceDirect：调试/逃生开关——真实光照下绕过后处理链直接绘原画布
    //（对比 RT 链路与直绘的逐位一致性；亦供低端机出问题时手动关闭后处理）
    if (realisticOn && !window.__forceDirect) { renderPost(); return; }
    hdrPathOn = false;   // 直绘路径显式下线管线态——updateHdrExposure 的测光
                         // 选择随之走解析回退（否则读到冻结的 RT 测光值）
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
    presentFXAA();       // 兼容呈现：msaaOn=false 时补一趟 FXAA（msaaOn=true 直接返回）
    if (blitCtx) presentBlit();
    if (_pointReq) runPointDiag();
    if (_diagReq) runDiag();
    if (_streak) _streakTick();
  }

  // ---------- labels（item 11：大天体标签上移不遮挡模型 + 遮挡剔除；
  //            Cassini 标签置于下侧，与上侧的天体标签天然分离，重叠时避让） ----------
  const projV = new THREE.Vector3();
  const screenPts = new Map();
  let cassiniLabelEl = null;
  let labelsVisible = true;
  function updateLabels(cassWorld) {
    if (!labelsVisible) {
      for (const entry of registry.values()) {
        if (entry.labelEl) entry.labelEl.classList.add('hide');
      }
      if (cassiniLabelEl) cassiniLabelEl.classList.add('hide');
      screenPts.clear();
      return;
    }
    const w = window.innerWidth, h = window.innerHeight;
    camera.updateMatrixWorld();
    const halfTan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const items = [];
    for (const [name, entry] of registry) {
      if (name === '__sunLight' || !entry.labelEl) continue;
      projV.set(
        entry.world[0] - camWorld.x,
        entry.world[1] - camWorld.y,
        entry.world[2] - camWorld.z,
      );
      const dist = projV.length();
      projV.project(camera);
      if (projV.z > 1 || projV.x < -1.1 || projV.x > 1.1 || projV.y < -1.1 || projV.y > 1.1) {
        entry.labelEl.classList.add('hide');
        screenPts.delete(name);
        continue;
      }
      const x = (projV.x * 0.5 + 0.5) * w;
      const y = (-projV.y * 0.5 + 0.5) * h;
      const rpx = (Math.asin(Math.min(1, entry.radius / Math.max(dist, 1e-9))) / halfTan) * (h / 2);
      // 放大到行星成为屏幕主体（盘面像素半径超过小半屏的 35%）时淡出该天体标签，缩小后恢复；
      // 淡出由 .hide 的透明度过渡完成，仍保留在 items 中继续参与遮挡判定；
      // 隐藏判定带迟滞区间，避免临界缩放处来回闪烁
      const bigR = Math.min(w, h) * 0.35;
      if (entry.zoomHidden ? rpx > bigR * 0.85 : rpx > bigR) {
        entry.zoomHidden = true;
        entry.labelEl.classList.add('hide');
        screenPts.delete(name);
      } else {
        entry.zoomHidden = false;
        screenPts.set(name, [x, y]);
        entry.labelEl.classList.remove('hide');
        entry.labelEl.classList.toggle('dim', dist > 4e9);
      }
      items.push({ name, x, y, dist, rpx, entry });
    }
    // 定位：标签抬高量随盘面像素半径连续增长（smoothstep 过渡），无阈值突变；
    // 并缓存标签像素尺寸（仅首次可见时量取，避免每帧强制重排）
    for (const L of items) {
      let k = THREE.MathUtils.clamp((L.rpx - 6) / 10, 0, 1);
      k = k * k * (3 - 2 * k);
      L.fy = L.y - k * (L.rpx + 10);
      L.entry.labelEl.style.transform = `translate(-50%,-130%) translate(${L.x.toFixed(1)}px,${L.fy.toFixed(1)}px)`;
      const el = L.entry.labelEl;
      if (!el._lw) { el._lw = el.offsetWidth || 0; el._lh = el.offsetHeight || 0; }
      L.w = el._lw; L.h = el._lh;
    }
    // 遮挡：标签锚点落在更近天体的盘面内 → 隐藏（被行星挡住的标签）
    for (const L of items) {
      for (const B of items) {
        if (B === L || B.dist >= L.dist * 0.999) continue;
        if (B.rpx > 6 && Math.hypot(L.x - B.x, L.y - B.y) < B.rpx * 0.92) {
          L.entry.labelEl.classList.add('hide');
          break;
        }
      }
    }
    // 卫星标签紧贴母星标签时避让
    for (const [name, entry] of registry) {
      if (name === '__sunLight' || !entry.labelEl || !entry.parent) continue;
      const mp = screenPts.get(name), pp = screenPts.get(entry.parent);
      if (mp && pp && Math.hypot(mp[0] - pp[0], mp[1] - pp[1]) < 26) {
        entry.labelEl.classList.add('hide');
      }
    }
    // Cassini 标签：置于标记点下侧（天体标签在上侧，二者天然分离）。
    // 锚点被更近行星盘面遮挡、或与可见天体标签矩形重叠时隐藏（天体标签优先保留）。
    if (cassiniLabelEl) {
      projV.set(cassWorld[0] - camWorld.x, cassWorld[1] - camWorld.y, cassWorld[2] - camWorld.z);
      const d = projV.length();
      projV.project(camera);
      if (projV.z > 1 || projV.x < -1.1 || projV.x > 1.1 || projV.y < -1.1 || projV.y > 1.1 || d < 30) {
        cassiniLabelEl.classList.add('hide');
      } else {
        const x = (projV.x * 0.5 + 0.5) * w;
        const y0 = (-projV.y * 0.5 + 0.5) * h;
        const projScale2 = 2 * halfTan;
        const modelPx = MODEL_SPAN / (projScale2 * Math.max(d, 1e-9)) * h;
        let lk = THREE.MathUtils.clamp((modelPx - 14) / 10, 0, 1);
        lk = lk * lk * (3 - 2 * lk);
        const y = y0 + lk * (modelPx * 0.5 + 8);
        let hidden = false;
        for (const B of items) {
          if (B.dist >= d * 0.999) continue;
          if (B.rpx > 6 && Math.hypot(x - B.x, y0 - B.y) < B.rpx * 0.92) { hidden = true; break; }
        }
        if (!hidden) {
          if (!cassiniLabelEl._lw) {
            cassiniLabelEl._lw = cassiniLabelEl.offsetWidth || 0;
            cassiniLabelEl._lh = cassiniLabelEl.offsetHeight || 0;
          }
          if (cassiniLabelEl._lw > 0) {
            const cl = x - cassiniLabelEl._lw / 2;
            const ct = y + cassiniLabelEl._lh * 0.3;
            const cr = cl + cassiniLabelEl._lw, cb = ct + cassiniLabelEl._lh;
            for (const B of items) {
              if (!B.w || B.entry.labelEl.classList.contains('hide')) continue;
              const bl = B.x - B.w / 2, bt = B.fy - B.h * 1.3;
              if (cl < bl + B.w && cr > bl && ct < bt + B.h && cb > bt) { hidden = true; break; }
            }
          }
        }
        if (hidden) {
          cassiniLabelEl.classList.add('hide');
        } else {
          cassiniLabelEl.classList.remove('hide');
          cassiniLabelEl.style.transform = `translate(-50%,30%) translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
        }
      }
    }
  }

  function setCassiniLabel(el) { cassiniLabelEl = el; }

  function setLabelsVisible(on) { labelsVisible = !!on; }

  function screenPosOf(world) {
    camera.updateMatrixWorld();
    projV.set(world[0] - camWorld.x, world[1] - camWorld.y, world[2] - camWorld.z);
    const d = projV.length();
    projV.project(camera);
    return {
      x: (projV.x * 0.5 + 0.5) * window.innerWidth,
      y: (-projV.y * 0.5 + 0.5) * window.innerHeight,
      behind: projV.z > 1,
      dist: d,
    };
  }

  function setTrailOptions(o) {
    Object.assign(trailOptions, o || {});
  }

  window.CassiniScene = {
    init, updatePositions, updateRender, render, updateLabels, screenPosOf, setCassiniLabel,
    setRealisticLighting, setHdr, setTrailOptions, setLabelsVisible, viewOccluded,
    isLabelsVisible: () => labelsVisible,   // 供 huygens.js 标签块读取开关状态（其标签逐帧自管，无法被 updateLabels 代管）
    hdr: hdrU,   // 调试/测试：uHdrOn/uExposure 可读写（probe_hdr.js 读数取证）
    get hdrLum() { return hdrLum; },           // 测光链实测亮度（RT 管线，线性）
    get hdrLumS() { return hdrLumS; },         // 聚焦天体盒实测亮度（-1=无有效盒）
    get hdrPathActive() { return hdrPathOn; }, // 上一帧 HDR 实际走 RT 管线？(false=回退直绘；HUD 徽标自证，20261010m)
    get hdrSafeMode() { return hdrSafeMode; },  // HDR 安全模式（不建全分辨率 16F rtScene）
    get sunMaskSkips() { return _sunMaskSkips; },   // 太阳掩膜累计跳过帧数（20261129 P3 验证）
    get msaaOn() { return msaaOn; },            // 画布 MSAA 是否开启（?noaa=1 关闭；黑块定层 A/B）
    get gpuLabel() { return gpuLabel || (probeGPUString(), gpuLabel = shortenGPU(gpuStr)); },
    get gpuString() { return probeGPUString(); },   // 完整 UNMASKED_RENDERER_WEBGL（后端/型号取证）
    get aaMode() { return msaaOn ? 'MSAA' : 'FXAA'; },
    get noOverlay() { return noOverlay; },      // 画布是否已排除硬件 overlay（20261129f）
    setHdrSafeMode,                             // 切换安全模式（重建后处理链；HUD 徽标 RT/回退 自证）
    diagBlack,                                  // 黑块取证：画布 + rtLDR 零块检测 + 画布快照下载
    diagAt,                                     // 单点取证：屏幕坐标 → 画布像素 + 该点最上层 DOM（Shift+点击）
    diagStreak,                                 // 连续帧监测：逐帧扫 N 帧，命中即存 PNG（?streak=N）
    get blitOn() { return !!blitCtx; },          // ?blit=1 呈现旁路是否启用
    get glLost() { return glLostCount; },      // WebGL 上下文丢失次数（0 = 从未丢失）
    analyticKey: analyticHdrKey,               // 解析测光估计（回退路径同款，调试标定）
    analyticSubject: analyticSubjectLum,       // 解析聚焦天体亮度估计（回退路径）
    hdrCfg,      // HDR 标定（key/tau/min/max/ev/star 可运行时调整；EV 滑杆写 ev）
    get registry() { return registry; },
    get camera() { return camera; },
    get scene() { return scene; },
    get trailOptions() { return trailOptions; },
    get SPIN() { return SPIN; },
    get TILT() { return TILT; },
    get soiState() { return soiState; },
    get attitudeState() { return ATT_LBL[attMode] || ATT_LBL.earth; },
    get shineDebug() { return shineDebug; },   // 行星反照光逐帧状态（调试）
    get shineEcl() { return SHINE_ECL; },      // item 7 暗面残差系数（可写，A/B：置 0 关闭）
    get postDebug() { return post; },          // 后处理链状态（调试：hdr/rtSun/uniforms）
    get rendererRef() { return renderer; },    // 调试探针：WebGLRenderer 句柄（program dump）
    get liveEnvRT() { return liveCubeRT; },    // 调试探针：实时环境 cube RT（readback/标定）
    get liveEnvBakes() { return liveEnvBakes; },   // 累计烘焙次数（20261129 P3 屏幕尺寸门控验证）
    get ringOccU() { return ringOccU; },       // 轨迹线解析环遮挡 uniforms（调试/AB 对照）
    get ringOccList() { return ringOccList; },
    setCameraWorld(v) { camWorld.x = v[0]; camWorld.y = v[1]; camWorld.z = v[2]; },
    camWorld,
    cassiniPosAt,
    trailIndexAt,
    trailLength: trailN,
    trailT,                       // 调试探针：轨迹时间表（f64）
    tailIdxTail: () => tailIdxTail,
    J2000Ms,
    bodyNames: BODIES.map(b => b.name),
    // —— 调试探针（只读，不影响渲染）——
    get cassiniMarker() { return cassiniMarker; },
    get cassiniModel() { return cassiniModel; },
    get cassWorld() { return _cassWorld; },
    get trailFullLine() { return trailFullLine; },
    get trailFlownLine() { return trailFlownLine; },
    get trailOrigin() { return trailOrigin; },
    // 调试探针：轨迹顶点世界坐标（three 场景系）；已发生坍塌/平滑，与渲染一致
    trailWorldAt(i) {
      if (!(i >= 0 && i < trailN)) return null;
      return [trailThree[i * 3], trailThree[i * 3 + 1], trailThree[i * 3 + 2]];
    },
    get tailAbs() { return tailAbs; },
    get tailPlanet() { return tailPlanet; },
    get tailMoon() { return tailMoon; },
    get soiPlanets() { return soiPlanets; },
    get registryMap() { return registry; },
  };
})();
