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
    // trace lane a → b with a 45° jog starting at x = j0 (distance, in face units)
    float c3LineD(float y, float a, float b, float x, float j0) {
      float j = abs(b - a), yl = x < j0 ? a : (x < j0 + j ? a + sign(b - a) * (x - j0) : b);
      return abs(y - yl) * (x >= j0 && x < j0 + j ? 0.7071 : 1.0);
    }
    // front face: white with a faint brushed finish and a soft diagonal sheen (text stays fully readable)
    vec3 c3Front(vec4 R, vec2 p) {
      vec3 c = mix(vec3(0.992, 0.995, 0.998), vec3(0.948, 0.957, 0.966), clamp((p.y - R.y) / R.w, 0.0, 1.0));
      c += (noise(vec2(p.x * 0.06, p.y * 2.5)) - 0.5) * 0.008;
      return min(c + vec3(0.02) * exp(-pow(((p.x - R.x) / R.z - (p.y - R.y) / R.w * 0.6 - 0.25) * 3.0, 2.0)), vec3(1.0));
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
      for (int i = 0; i < 16; i++) {
        d = sdRR(p - o * t, R, rad);
        if (d < 0.01 || t >= 1.0) break;
        t = min(1.0, t + d / ol);
      }
      dEnd = d < 0.01 ? -(1.0 - t) * ol * 0.7071 : d;
      float cov = clamp(0.5 - dEnd / uPx, 0.0, 1.0);
      if (cov <= 0.0) return vec4(0.0);
      vec2 q = p - o * t, n = sdRRGrad(q, R, rad);
      float dep = t * ol, dn = t;                     // depth from the front edge (units / 0..1)
      float top = clamp(-n.y, 0.0, 1.0), right = clamp(n.x, 0.0, 1.0);
      // directional key light from the upper left: lit silver top, right face in graded shade
      vec3 L3 = normalize(vec3(-0.45, -0.85, 0.38));
      float lam = 0.42 + 0.58 * max(dot(normalize(vec3(n, 0.18)), L3), 0.0);
      vec3 topBase = mix(vec3(0.955, 0.968, 0.978), vec3(0.83, 0.855, 0.875), smoothstep(0.0, 1.0, dn));   // brighter toward the front edge
      vec3 rightBase = mix(vec3(0.64, 0.68, 0.715), vec3(0.47, 0.51, 0.55), smoothstep(0.0, 1.0, dn));     // darker toward the back
      vec3 base = mix(rightBase, topBase, top) * (0.92 + 0.08 * lam);
      vec3 col = base;
      if (top > 0.01) {   // top: micro-pattern + engraved circuit layer (static)
        float u = q.x - R.x;
        float dia = abs(fract((u + dep) / 4.0) - 0.5) + abs(fract((u - dep) / 4.0) - 0.5);
        vec3 tc = base * (1.0 - 0.045 * (1.0 - smoothstep(0.04, 0.12, abs(dia - 0.5))));
        float tr = 1e3, via = 1e3, pad = 1e3;
        float cellW = max(12.0, ol * 0.75);
        for (int L = 0; L < 3; L++) {   // three continuous traces hopping between depth lanes
          float sh = float(L) * 7.3, cw = cellW * (1.0 + 0.35 * float(L));
          float cell = floor((u + sh * 3.0) / cw), x = u + sh * 3.0 - cell * cw;
          float a = ol * (0.16 + 0.22 * floor(hash12(vec2(cell, sh)) * 4.0)), b = ol * (0.16 + 0.22 * floor(hash12(vec2(cell + 1.0, sh)) * 4.0));
          tr = min(tr, c3LineD(dep, a, b, x, cw * 0.35));
          float h = hash12(vec2(cell, sh + 3.1));
          if (h > 0.45) via = min(via, length(vec2(x - 1.4, dep - a)));
          if (h > 0.82) { vec2 pq = abs(vec2(x - cw * 0.75, dep - b)) - vec2(2.2, 1.4); pad = min(pad, max(pq.x, pq.y)); }   // small square pads
        }
        float groove = 1.0 - smoothstep(0.3, 0.65, tr);
        float lip = (1.0 - smoothstep(0.65, 1.05, tr)) * (1.0 - groove);
        float ring = 1.0 - smoothstep(0.25, 0.5, abs(via - 1.15));
        float padE = 1.0 - smoothstep(-0.2, 0.3, pad), padL = (1.0 - smoothstep(0.3, 0.8, abs(pad))) * (1.0 - padE);
        tc = mix(tc, base * 0.66, groove * 0.9);
        tc = mix(tc, vec3(1.0), lip * 0.5);
        tc = mix(tc, base * 0.6, ring * 0.85);
        tc = mix(tc, base * 0.74, padE * 0.8);
        tc = mix(tc, vec3(1.0), padL * 0.45);
        tc += vec3(0.05) * exp(-pow((dep / ol - 0.3) * 3.0, 2.0)) * (0.6 + 0.4 * sin(u * 0.02 + 1.3));   // soft reflection
        tc = mix(tc, vec3(1.0), exp(-dep / 0.8) * 0.7);                                                     // crisp front bevel
        tc = mix(tc, base * 0.72, smoothstep(ol - 1.4, ol, dep) * 0.6);                                      // back edge
        col = mix(col, tc, top);
      }
      if (right > 0.01) {   // right: sharp parallel grooves + recessed cyan energy channel
        float v = q.y - R.y;
        vec3 rc = base;
        float P = 4.0, g = fract(v / P), deep = step(fract(v / (P * 4.0)), 0.25);     // every 4th groove deeper
        float gw = mix(0.16, 0.24, deep);
        float gDark = 1.0 - smoothstep(gw - 0.04, gw + 0.02, abs(g - 0.5));           // groove floor
        float gLight = (1.0 - smoothstep(0.02, 0.07, abs(g - 0.5 - gw - 0.06))) * (1.0 - gDark);   // lit lower lip
        float gShade = (1.0 - smoothstep(0.02, 0.07, abs(g - 0.5 + gw + 0.06))) * (1.0 - gDark);   // shaded upper lip
        rc = mix(rc, base * mix(0.62, 0.5, deep), gDark * 0.9);
        rc = mix(rc, vec3(0.92, 0.95, 0.97), gLight * 0.55);
        rc = mix(rc, base * 0.8, gShade * 0.6);
        // recessed channel down the middle of the face: walls, floor and a subtle cyan core that brightens with the card's energy
        float cw = abs(dep - ol * 0.5), mrg = min(8.0, R.w * 0.16);
        float ch = smoothstep(mrg - 1.0, mrg, v) * (1.0 - smoothstep(R.w - mrg, R.w - mrg + 1.0, v));
        float hw = clamp(ol * 0.16, 1.6, 3.4);
        float slot = (1.0 - smoothstep(hw - 0.35, hw + 0.2, cw)) * ch;
        float wall = smoothstep(hw * 0.45, hw * 0.9, cw) * slot;
        rc = mix(rc, vec3(0.24, 0.28, 0.32), slot * 0.92);
        rc = mix(rc, vec3(0.55, 0.6, 0.64), wall * 0.65);
        rc = mix(rc, vec3(0.9, 0.95, 0.98), (1.0 - smoothstep(0.1, 0.5, abs(cw - hw - 0.35))) * ch * 0.5);   // lit channel rim
        float scanBand = scanY >= 0.0 && scanY < 1.0 ? exp(-pow((v / R.w - scanY) * 6.0, 2.0)) : 0.0;
        float packets = pow(fract(v * 0.045 - uTime * 1.4), 6.0) + pow(fract(v * 0.07 + 0.37 - uTime * 2.1), 10.0) * 0.6;
        float core = (1.0 - smoothstep(0.0, hw * 0.55, cw)) * slot;
        float Ec = max(E, 0.16);                                                       // subtle idle glow, stronger when active
        vec3 en = mix(uCyan, vec3(0.88, 0.98, 1.0), 0.4 + 0.4 * packets);
        rc = mix(rc, en, clamp(core * (Ec * (0.5 + 0.5 * packets) + scanBand * 0.9), 0.0, 0.92));
        rc += uTint * slot * Ec * 0.1;
        // ambient occlusion where the right face meets the front, and toward the sheet at its base
        rc *= 1.0 - 0.14 * exp(-dep / 1.6);
        rc *= 1.0 - 0.10 * smoothstep(R.w * 0.75, R.w, v);
        col = mix(col, rc, right);
      }
      float port = 1.0 - smoothstep(2.4, 3.2, de);   // connectors meeting a side face plug into a port
      if (port > 0.0) {
        col = mix(col, vec3(0.28, 0.32, 0.36), port * 0.75);
        col = mix(col, mix(uCyan, vec3(0.9, 0.98, 1.0), 0.5), port * clamp(eI * 0.8, 0.0, 0.8));
      }
      col = mix(col, vec3(0.42, 0.46, 0.5), (1.0 - smoothstep(0.0, max(1.1, uPx * 1.2), -dEnd)) * 0.6);   // crisp outer silhouette
      return vec4(col, cov);
    }`;

  // ---------------------------------------------------------------------------------------
  // Extrusion depth: ~19 % of the card's smaller side (about 1.9× the original pilot ratio), with a
  // floor tied to the diagram width so small cards stay legible, capped at 25 % of the card —
  // then reduced until the faces clear every obstacle.
  function depthFor(w, h, diagramW) {
    const m = Math.min(w, h);
    return Math.min(m * 0.25, Math.max(m * 0.185, diagramW * 0.0124));   // ~1.9× the original pilot depth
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
