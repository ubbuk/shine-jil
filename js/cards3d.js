/*
 * 3D card renderer — one implementation of the approved oblique-cuboid card, shared by
 * the unified map and the 35 detail diagrams (both rendered by the Mode D engine, js/gl.js).
 *
 *   PV.cards3d.GLSL    shader code (front material + swept side faces) included by any
 *                      fragment shader that also defines sdRR, sdRRGrad, hash12, noise and
 *                      the uniforms uPx, uTime, uCyan, uTint
 *   PV.cards3d.layout  extrusion depth per card: proportional to the card, then reduced until
 *                      the side faces stay clear of other cards, text labels and connectors
 *                      that do not attach to the card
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

  PV.cards3d = { GLSL, layout, depthFor, supported };
})(window.ProcessViz = window.ProcessViz || {});
