/*
 * 3D card renderer — one implementation of the approved oblique-cuboid card, shared by
 * the unified map's WebGL layer (Mode D) and the 35 detail diagrams.
 *
 *   PV.cards3d.GLSL    shader code (front material + swept side faces) included by any
 *                      fragment shader that also defines sdRR, sdRRGrad, hash12, noise and
 *                      the uniforms uPx, uTime, uCyan, uTint
 *   PV.cards3d.layout  extrusion depth per card: proportional to the card, then reduced until
 *                      the side faces stay clear of other cards, text labels and connectors
 *                      that do not attach to the card
 *   PV.cards3d.attachDetail
 *                      standalone WebGL layer beneath a detail diagram's SVG
 *
 * Geometry: each card outline (rounded rectangle) is swept along one oblique offset (k, -k),
 * up and to the right. The front face never moves or tilts; the camera stays put. The SVG
 * keeps every text, stroke, link and state on top. Without WebGL2 nothing is attached and
 * the SVG renders exactly as before.
 */
(function (PV) {
  'use strict';
  const THREE = window.THREE;

  // ---------------------------------------------------------------------------------------
  const GLSL = `
    // trace lane a → b with a 45° jog starting at x = 5 (distance, in face units)
    float c3LineD(float y, float a, float b, float x) {
      float j = abs(b - a), yl = x < 5.0 ? a : (x < 5.0 + j ? a + sign(b - a) * (x - 5.0) : b);
      return abs(y - yl) * (x >= 5.0 && x < 5.0 + j ? 0.7071 : 1.0);
    }
    // front face: light silver-gray with a faint brushed finish and a soft diagonal sheen
    vec3 c3Front(vec4 R, vec2 p) {
      vec3 c = mix(vec3(0.958, 0.966, 0.974), vec3(0.895, 0.91, 0.925), clamp((p.y - R.y) / R.w, 0.0, 1.0));
      c += (noise(vec2(p.x * 0.06, p.y * 2.5)) - 0.5) * 0.012;
      return c + vec3(0.025) * exp(-pow(((p.x - R.x) / R.z - (p.y - R.y) / R.w * 0.6 - 0.25) * 3.0, 2.0));
    }
    // side faces of the swept card. E: energy in the channel (0..1); scanY: scan band position
    // (-1 none); eI / de: energy and distance of the nearest connector (ports).
    // Returns colour + coverage; dEnd = signed distance to the swept solid (for contact shadow).
    vec4 c3Faces(vec2 p, vec4 R, float rad, float k, float E, float scanY, float eI, float de, out float dEnd) {
      dEnd = 1e5;
      if (k < 0.5) return vec4(0.0);
      vec2 o = vec2(k, -k); float ol = k * 1.41421;
      if (p.x < R.x - 2.0 || p.x > R.x + R.z + o.x + 8.0 || p.y < R.y + o.y - 8.0 || p.y > R.y + R.w + 2.0) return vec4(0.0);
      float d = sdRR(p, R, rad);
      if (d <= 0.0) return vec4(0.0);
      float t = 0.0;
      for (int i = 0; i < 12; i++) {
        d = sdRR(p - o * t, R, rad);
        if (d < 0.01 || t >= 1.0) break;
        t = min(1.0, t + d / ol);
      }
      dEnd = d < 0.01 ? -(1.0 - t) * ol * 0.7071 : d;
      float cov = clamp(0.5 - dEnd / uPx, 0.0, 1.0);
      if (cov <= 0.0) return vec4(0.0);
      vec2 q = p - o * t, n = sdRRGrad(q, R, rad);
      float dep = t * ol;
      float top = clamp(-n.y, 0.0, 1.0), right = clamp(n.x, 0.0, 1.0);
      vec3 L3 = normalize(vec3(-0.45, -0.85, 0.38));
      float lam = 0.42 + 0.58 * max(dot(normalize(vec3(n, 0.18)), L3), 0.0);
      vec3 base = mix(vec3(0.60, 0.64, 0.675) * (1.0 - 0.10 * t), vec3(0.905, 0.922, 0.938), top) * (0.9 + 0.1 * lam);
      vec3 col = base;
      if (top > 0.01) {   // top: micro-pattern + engraved circuit traces (static)
        float u = q.x - R.x;
        float dia = abs(fract((u + dep) / 4.0) - 0.5) + abs(fract((u - dep) / 4.0) - 0.5);
        vec3 tc = base * (1.0 - 0.035 * (1.0 - smoothstep(0.04, 0.12, abs(dia - 0.5))));
        float tr = 1e3, via = 1e3;
        for (int L = 0; L < 2; L++) {
          float cell = floor(u / 14.0), x = u - cell * 14.0, sh = float(L) * 7.3;
          float a = ol * (0.2 + 0.3 * floor(hash12(vec2(cell, sh)) * 3.0)), b = ol * (0.2 + 0.3 * floor(hash12(vec2(cell + 1.0, sh)) * 3.0));
          if (L == 1) { a = ol - a; b = ol - b; }
          tr = min(tr, c3LineD(dep, a, b, x));
          if (hash12(vec2(cell, sh + 3.1)) > 0.55) via = min(via, length(vec2(x - 1.2, dep - a)));
        }
        float groove = 1.0 - smoothstep(0.35, 0.75, tr);
        float lip = (1.0 - smoothstep(0.75, 1.15, tr)) * (1.0 - groove);
        float ring = 1.0 - smoothstep(0.25, 0.55, abs(via - 1.1));
        tc = mix(tc, base * 0.78, groove * 0.85);
        tc = mix(tc, vec3(1.0), lip * 0.35);
        tc = mix(tc, base * 0.7, ring * 0.8);
        tc += vec3(0.05) * exp(-pow((dep / ol - 0.35) * 3.0, 2.0)) * (0.6 + 0.4 * sin(u * 0.02 + 1.3));
        tc = mix(tc, vec3(0.99), exp(-dep / 0.9) * 0.55);
        tc = mix(tc, base * 0.8, smoothstep(ol - 1.2, ol, dep) * 0.5);
        col = mix(col, tc, top);
      }
      if (right > 0.01) {   // right: parallel grooves + recessed energy channel
        float v = q.y - R.y;
        vec3 rc = base;
        float g = abs(fract(v / 5.0) - 0.5) * 5.0;
        rc = mix(rc, base * 0.8, (1.0 - smoothstep(0.3, 0.7, g)) * 0.7);
        rc = mix(rc, base * 1.12, (1.0 - smoothstep(0.7, 1.1, g)) * smoothstep(0.3, 0.7, g) * 0.4);
        float cw = abs(dep - ol * 0.5), ch = step(min(9.0, R.w * 0.2), v) * step(v, R.w - min(9.0, R.w * 0.2));
        float slot = (1.0 - smoothstep(min(2.0, ol * 0.18), min(2.6, ol * 0.24), cw)) * ch;
        float wall = smoothstep(1.2, 2.2, cw) * slot;
        rc = mix(rc, vec3(0.30, 0.34, 0.37), slot * 0.9);
        rc = mix(rc, vec3(0.62, 0.66, 0.70), wall * 0.6);
        float scanBand = scanY >= 0.0 && scanY < 1.0 ? exp(-pow((v / R.w - scanY) * 6.0, 2.0)) : 0.0;
        float packets = pow(fract(v * 0.045 - uTime * 1.4), 6.0) + pow(fract(v * 0.07 + 0.37 - uTime * 2.1), 10.0) * 0.6;
        float core = (1.0 - smoothstep(0.0, 1.6, cw)) * slot;
        vec3 en = mix(uCyan, vec3(0.88, 0.98, 1.0), 0.45 + 0.4 * packets);
        rc = mix(rc, en, clamp(core * (E * (0.45 + 0.55 * packets) + scanBand * 0.9), 0.0, 0.9));
        rc += uTint * core * E * 0.12;
        col = mix(col, rc, right);
      }
      float port = 1.0 - smoothstep(2.4, 3.2, de);   // connectors meeting a side face plug into a port
      if (port > 0.0) {
        col = mix(col, vec3(0.32, 0.36, 0.40), port * 0.75);
        col = mix(col, mix(uCyan, vec3(0.9, 0.98, 1.0), 0.5), port * clamp(eI * 0.8, 0.0, 0.8));
      }
      col *= 1.0 - 0.10 * exp(-dep / 1.4) * right;
      col = mix(col, vec3(0.48, 0.52, 0.56), (1.0 - smoothstep(0.0, max(1.1, uPx * 1.2), -dEnd)) * 0.55);
      return vec4(col, cov);
    }`;

  // ---------------------------------------------------------------------------------------
  // Extrusion depth: ~10 % of the card's smaller side (the approved ratio of process 06), with a
  // floor tied to the diagram width so small cards stay legible, capped at 13 % of the card —
  // then reduced until the faces clear every obstacle.
  function depthFor(w, h, diagramW) {
    const m = Math.min(w, h);
    return Math.min(m * 0.13, Math.max(m * 0.0975, diagramW * 0.0065));
  }
  function segHitsRect(a, b, r) {
    const [x1, y1] = a, [x2, y2] = b;
    if (Math.max(x1, x2) < r.x || Math.min(x1, x2) > r.x + r.w || Math.max(y1, y2) < r.y || Math.min(y1, y2) > r.y + r.h) return false;
    const inside = (x, y) => x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
    if (inside(x1, y1) || inside(x2, y2)) return true;
    const cross = (ax, ay, bx, by, cx, cy, dx, dy) => {
      const d = (bx - ax) * (dy - cy) - (by - ay) * (dx - cx);
      if (!d) return false;
      const u = ((cx - ax) * (dy - cy) - (cy - ay) * (dx - cx)) / d, v = ((cx - ax) * (by - ay) - (cy - ay) * (bx - ax)) / d;
      return u >= 0 && u <= 1 && v >= 0 && v <= 1;
    };
    const X = r.x, Y = r.y, R = r.x + r.w, B = r.y + r.h;
    return cross(x1, y1, x2, y2, X, Y, R, Y) || cross(x1, y1, x2, y2, R, Y, R, B) || cross(x1, y1, x2, y2, X, B, R, B) || cross(x1, y1, x2, y2, X, Y, X, B);
  }
  const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  /**
   * cards:     [{ id, x, y, w, h }]
   * obstacles: [{ x, y, w, h }]         text labels and other shapes (not cards)
   * segments:  [{ a:[x,y], b:[x,y], from, to }]   connector polylines with their end cards
   * returns    { [id]: k }              (0 when not even the minimum depth fits)
   */
  function layout(cards, { diagramW, obstacles = [], segments = [], margin = 3, minK = 5 }) {
    const out = {};
    cards.forEach(c => {
      const faces = k => [{ x: c.x + 2, y: c.y - k - margin, w: c.w + k + margin - 2, h: k + margin },          // top face band
        { x: c.x + c.w, y: c.y - k, w: k + margin, h: c.h + k - 2 }];                                          // right face band
      const blockers = cards.filter(o => o !== c).map(o => ({ x: o.x - margin, y: o.y - margin, w: o.w + margin * 2, h: o.h + margin * 2 })).concat(obstacles);
      const segs = segments.filter(s => s.from !== c.id && s.to !== c.id);
      let k = Math.round(depthFor(c.w, c.h, diagramW) * 2) / 2;
      const clear = k2 => faces(k2).every(f => !blockers.some(b => overlap(f, b)) && !segs.some(s => segHitsRect(s.a, s.b, f)));
      while (k >= minK && !clear(k)) k -= 0.5;
      out[c.id] = k >= minK ? k : 0;
    });
    return out;
  }

  function supported() {
    if (!THREE) return false;
    try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; }
  }

  // ---------------------------------------------------------------------------------------
  // Standalone layer for detail diagrams: draws the background fills (in their DOM order),
  // card shadows, the swept side faces and the silver fronts beneath the SVG.
  const DETAIL_FS = `
    precision highp float;
    uniform sampler2D tCards, tBg, tSeg;
    uniform int uCards, uBg, uSegs;
    uniform vec4 uView;      // svg left, top, width, height
    uniform vec2 uRes;       // drawing buffer size
    uniform float uPx, uTime, uGridA, uFrontA;
    uniform vec3 uCyan, uTint;
    float sdRR(vec2 p, vec4 r, float rad) { vec2 h = r.zw * 0.5; vec2 q = abs(p - r.xy - h) - h + rad; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad; }
    vec2 sdRRGrad(vec2 p, vec4 r, float rad) {
      return normalize(vec2(sdRR(p + vec2(0.5, 0.0), r, rad) - sdRR(p - vec2(0.5, 0.0), r, rad), sdRR(p + vec2(0.0, 0.5), r, rad) - sdRR(p - vec2(0.0, 0.5), r, rad)) + 1e-6);
    }
    float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
    float noise(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y); }
    ${GLSL}
    vec4 over(vec4 dst, vec3 c, float a) { return vec4(c * a, a) + dst * (1.0 - a); }
    float lineCov(float x, float px) {   // grid pattern line: [0, 0.4] of every 46-unit tile
      float f = mod(x, 46.0), a = f - px * 0.5, b = f + px * 0.5;
      return clamp((max(0.0, min(b, 0.4) - max(a, 0.0)) + max(0.0, min(b, 46.4) - max(a, 46.0))) / px, 0.0, 1.0);
    }
    void main() {
      vec2 uv = gl_FragCoord.xy / uRes;
      vec2 p = uView.xy + vec2(uv.x, 1.0 - uv.y) * uView.zw;
      vec4 col = vec4(0.0);
      float ga = uGridA * (1.0 - (1.0 - lineCov(p.x, uPx)) * (1.0 - lineCov(p.y, uPx)));
      col = over(col, vec3(211.0, 217.0, 222.0) / 255.0, ga);
      for (int i = 0; i < 64; i++) {   // background fills, in document order
        if (i >= uBg) break;
        vec4 R = texelFetch(tBg, ivec2(i, 0), 0), C = texelFetch(tBg, ivec2(i, 1), 0), X = texelFetch(tBg, ivec2(i, 2), 0);
        float a = C.a * clamp(0.5 - sdRR(p, R, X.x) / uPx, 0.0, 1.0);
        if (a > 0.0) col = over(col, C.rgb, a);
      }
      // nearest connector (ports on the side faces), evaluated lazily
      float de = 1e5, eI = 0.0; bool deDone = false;
      for (int i = 0; i < 64; i++) {
        if (i >= uCards) break;
        vec4 R = texelFetch(tCards, ivec2(i, 0), 0), B = texelFetch(tCards, ivec2(i, 1), 0), S = texelFetch(tCards, ivec2(i, 2), 0);
        if (B.z < 0.01) continue;
        float s = sdRR(p, R, B.x);
        if (s > B.y + 14.0) continue;
        // soft drop shadow (as the SVG card had) and the side faces' contact shadow
        float sh = 0.10 * (1.0 - smoothstep(-7.0, 7.0, sdRR(p - vec2(0.0, 4.0), R, B.x))) * step(0.0, s);
        if (sh > 0.0) col = over(col, vec3(0.114, 0.153, 0.192), sh * B.z * uFrontA);
        if (s > 0.0 && B.y > 0.5) {
          if (!deDone && p.x <= R.x + R.z + B.y + 8.0 && p.y >= R.y - B.y - 8.0) {
            deDone = true;
            for (int j = 0; j < 256; j++) {
              if (j >= uSegs) break;
              vec4 sg = texelFetch(tSeg, ivec2(j, 0), 0); vec4 sx = texelFetch(tSeg, ivec2(j, 1), 0);
              vec2 a = sg.xy, ba = sg.zw - sg.xy, pa = p - a;
              float dd = length(pa - ba * clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0));
              if (dd < de) { de = dd; eI = sx.x; }
            }
          }
          float dEnd;
          vec4 fc = c3Faces(p, R, B.x, B.y, B.w, S.x, eI, de, dEnd);
          if (dEnd > 0.0) col = over(col, vec3(0.1, 0.13, 0.16), 0.12 * exp(-dEnd / 2.5) * B.z * uFrontA);
          if (fc.a > 0.0) col = over(col, fc.rgb, fc.a * B.z * uFrontA);
        }
        float fa = clamp(0.5 - s / uPx, 0.0, 1.0) * B.z * uFrontA;
        if (fa > 0.0 && B.y > 0.5) col = over(col, c3Front(R, p), fa);
      }
      gl_FragColor = col;
    }`;

  /**
   * host:  the element that holds the detail SVG
   * model: { cards: [{ id, x, y, w, h, r, inner, g }], bg: [{ el, x, y, w, h, r }], lanes: [{ g, band }],
   *          segments: [{ a, b, edgeG }], gridAlpha }
   */
  function attachDetail(host, svg, model) {
    if (!supported()) return null;
    const cards = model.cards.slice(0, 64), bg = model.bg.slice(0, 60), segs = model.segments.slice(0, 256);
    let renderer;
    try { renderer = new THREE.WebGLRenderer({ alpha: true, premultipliedAlpha: true, antialias: false }); } catch (e) { return null; }
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    renderer.setClearColor(0x000000, 0);
    const cv = renderer.domElement;
    cv.className = 'c3-canvas';
    cv.setAttribute('aria-hidden', 'true');

    // background fills: capture their colours before the SVG fills are switched off
    const parseRGBA = s => { const m = String(s).match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 0]; const v = m[1].split(',').map(Number); return [v[0] / 255, v[1] / 255, v[2] / 255, v.length > 3 ? v[3] : 1]; };
    bg.forEach(b => { const cs = getComputedStyle(b.el); b.rgba = parseRGBA(cs.fill); b.op = parseFloat(cs.opacity) || 1; });
    const laneTint = [0, 184 / 255, 212 / 255, 0.05];
    host.insertBefore(cv, host.firstChild);
    host.classList.add('dv--3d');
    cards.forEach(c => c.g.classList.add('dn--3d'));

    const tex = (w, h) => { const t = new THREE.DataTexture(new Float32Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.FloatType); t.needsUpdate = true; return t; };
    const tCards = tex(64, 3), tBg = tex(64, 3), tSeg = tex(256, 2);
    const putSeg = () => {
      const d = tSeg.image.data;
      segs.forEach((s, j) => { d.set([s.a[0], s.a[1], s.b[0], s.b[1]], j * 4); d.set([s.edgeG && s.edgeG.classList.contains('is-hot') ? 1 : 0, 0, 0, 0], (256 + j) * 4); });
      tSeg.needsUpdate = true;
    };
    putSeg();
    const uniforms = {
      tCards: { value: tCards }, tBg: { value: tBg }, tSeg: { value: tSeg },
      uCards: { value: cards.length }, uBg: { value: bg.length }, uSegs: { value: segs.length },
      uView: { value: new THREE.Vector4() }, uRes: { value: new THREE.Vector2(1, 1) },
      uPx: { value: 1 }, uTime: { value: 0 }, uGridA: { value: model.gridAlpha == null ? 0.5 : model.gridAlpha }, uFrontA: { value: 1 },
      uCyan: { value: new THREE.Vector3(0, 184 / 255, 212 / 255) }, uTint: { value: new THREE.Vector3(0.62, 0.93, 0.98) }
    };
    const mat = new THREE.ShaderMaterial({ uniforms, vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }', fragmentShader: DETAIL_FS, depthTest: false, depthWrite: false });
    const scene = new THREE.Scene(), cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    scene.add(quad);

    let bw = 0, bh = 0;
    const resize = () => {
      const w = host.clientWidth, h = host.clientHeight;
      if (!w || !h) return;
      renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
      renderer.setSize(w, h, false);
      const v = renderer.getDrawingBufferSize(new THREE.Vector2());
      bw = v.x; bh = v.y; uniforms.uRes.value.set(bw, bh);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();

    const energy = cards.map(() => 0);
    let raf = 0, last = performance.now(), clock = 0, frame = 0;
    function tick(now) {
      raf = requestAnimationFrame(tick);
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      if (!bw) return;
      const paused = host.classList.contains('is-paused'), compare = host.classList.contains('is-compare');
      if (!paused) clock += dt;
      uniforms.uTime.value = clock;
      uniforms.uFrontA.value = compare ? 0.35 : 1;
      const vb = svg.viewBox.baseVal, cw = host.clientWidth, ch = host.clientHeight;
      const s = Math.min(cw / vb.width, ch / vb.height), vw = cw / s, vh = ch / s;
      uniforms.uView.value.set(vb.x + vb.width / 2 - vw / 2, vb.y + vb.height / 2 - vh / 2, vw, vh);
      uniforms.uPx.value = vw / bw;
      // cards: geometry, depth, reveal (follows the SVG fade-in), energy (lit → channel)
      const d = tCards.image.data;
      cards.forEach((c, i) => {
        const rev = parseFloat(getComputedStyle(c.inner).opacity) || 0;
        const lit = c.g.classList.contains('is-lit') ? 1 : c.g.classList.contains('is-done') ? 0.25 : 0;
        if (!paused) energy[i] += (lit - energy[i]) * Math.min(1, dt * 2.2);
        d.set([c.x, c.y, c.w, c.h], i * 4);
        d.set([c.r, c.k || 0, rev, energy[i]], (64 + i) * 4);
        d.set([-1, 0, 0, 0], (128 + i) * 4);
      });
      tCards.needsUpdate = true;
      const b = tBg.image.data;
      bg.forEach((g, i) => {
        let rgba = g.rgba;
        if (g.lane) { const on = g.lane.classList.contains('is-active') ? 1 : 0; g.on = (g.on || 0) + (on - (g.on || 0)) * Math.min(1, dt * 3.2); rgba = [laneTint[0], laneTint[1], laneTint[2], laneTint[3] * g.on]; }
        const fo = parseFloat(getComputedStyle(g.el).fillOpacity);
        b.set([g.x, g.y, g.w, g.h], i * 4);
        b.set([rgba[0], rgba[1], rgba[2], rgba[3] * (isNaN(fo) ? 1 : fo) * g.op], (64 + i) * 4);
        b.set([g.r || 0, 0, 0, 0], (128 + i) * 4);
      });
      tBg.needsUpdate = true;
      if ((frame++ & 3) === 0) putSeg();
      renderer.render(scene, cam);
    }
    raf = requestAnimationFrame(tick);

    // Runs once. The host element is reused by the next diagram, so a late second call
    // (e.g. from the context-loss event that forceContextLoss itself fires) must not touch it.
    let detached = false;
    function onLost(e) { e.preventDefault(); detach(); }
    function detach() {
      if (detached) return;
      detached = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      cv.removeEventListener('webglcontextlost', onLost);
      [tCards, tBg, tSeg].forEach(t => t.dispose());
      mat.dispose(); quad.geometry.dispose(); renderer.dispose();
      renderer.forceContextLoss();   // free the GL context right away (one per open detail diagram)
      cv.remove();
      host.classList.remove('dv--3d');
      cards.forEach(c => c.g.classList.remove('dn--3d'));
    }
    cv.addEventListener('webglcontextlost', onLost);
    return { detach, cards: cards.length };
  }

  PV.cards3d = { GLSL, layout, depthFor, supported, attachDetail, active: false };
})(window.ProcessViz = window.ProcessViz || {});
