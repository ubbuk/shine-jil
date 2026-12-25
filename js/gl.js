/*
 * WebGL depth & lighting layer — isolated and reversible.
 *
 * Three rendering modes over the same schema (switch with PV.gl.attach(hub, mode)):
 *   a — Керамик рельеф : milled porcelain slab. Cards sit in machined pockets,
 *       lanes are raised plateaus, connectors are carved channels filled with
 *       flowing liquid light. Activation: the pocket ignites and a geometric
 *       ripple runs through the surface.
 *   b — Шилэн давхарга : stacked glass strata. The sheet and lanes are thick
 *       glass that refracts (with dispersion) the deep layer beneath; connectors
 *       are glass tubes with a plasma core. Activation: caustics focus under the
 *       card and a spectral ring spreads through the glass.
 *   c — Эзэлхүүн гэрэл : floating layers in haze. Tall card volumes cast long
 *       shadows, light shafts cut through drifting fog, energy travels as a
 *       double helix that shadows the surface. Activation: volumetric light
 *       bursts from the card and a refractive shockwave crosses the sheet.
 *
 * Geometry is a procedural heightfield (SVG user units, z up) baked on the GPU
 * together with ray-marched key-light shadows and ambient occlusion; each frame
 * shades it with normals, lights, reflections and refraction. The orthographic
 * camera looks straight at the sheet (no tilt / rotation / perspective) and is
 * locked to the SVG viewBox, so X/Y match exactly. The canvas sits *below* the
 * SVG: cards, connectors and text stay crisp on top, and under every card the
 * shader outputs exactly the original colour. Disable with ?gl=off or detach().
 */
(function (PV) {
  'use strict';
  const THREE = window.THREE;
  const MAXN = 128, MAXL = 16, MAXS = 1024, MAXE = 128, MAXB = 8;   // nodes / lanes / segments / edges live in textures
  const DPU_MAX = 1.5;        // heightfield texels per SVG unit (reduced for larger diagrams)
  const HW = 12;              // energy ribbon half width (units)
  const clamp01 = t => Math.max(0, Math.min(1, t));

  const MODES = {
    a: { id: 1, name: 'Керамик рельеф', key: [-0.5, -0.65, 0.75], lightZ: 10, actDur: 2.4 },
    b: { id: 2, name: 'Шилэн давхарга', key: [-0.45, -0.6, 0.9], lightZ: 12, actDur: 2.2 },
    c: { id: 3, name: 'Эзэлхүүн гэрэл', key: [-0.6, -0.75, 0.55], lightZ: 26, actDur: 1.6 },
    d: { id: 4, name: 'Кино урсгал', key: [-0.45, -0.62, 0.8], lightZ: 12, actDur: 1.6, pace: 0.405, travelPace: 0.675, flowK: 2 }   // dwell −70 %, transfer 2× faster
  };
  // Mode D cinematic timeline (seconds, relative to the event that starts each stage)
  const CINE = { build: 1.2, sweepDur: 0.9, shockDelay: 0.05, shockDur: 1.6, scanDelay: 0.3, scanDur: 1.1, flareDur: 1.4, drain: 0.6, ext: 40,
    compDelay: 0.6, compHold: 1.5, compSweep: 1.5, compStay: 0.6, compFade: 1.3 };   // completion sequence at the last step

  /*
   * D: which management / support blocks relate to each process step — derived only from the document:
   *   1. the step and the block open the same detailed department diagram (PROCESS_GROUPS), or
   *   2. a unit printed in the step's footer is the first word of a component of the block's title
   *      (title split at 'ба'), e.g. footer 'Санхүү' → 'Санхүү ба хууль';
   *   3. a footer unit names a whole lane in its printed label (e.g. 'Удирдлага') → that lane's blocks, softer;
   *   4. a lane printed as taking part in every stage ('Бүх шатанд оролцох …') → its blocks, faint.
   */
  function deriveRelations(nodes, lanes, groups) {
    const lc = t => String(t || '').toLowerCase().trim();
    const parts = t => lc(t).split(/\s*(?:•|,|\sба\s)\s*/).map(x => x.trim()).filter(Boolean);
    const first = t => t.split(/\s+/)[0];
    const matches = (unit, comp) => !/\s/.test(unit) && unit.length >= 5 && first(comp).startsWith(unit);
    const ids = Object.keys(nodes), out = {};
    ids.filter(id => nodes[id].kind === 'step').forEach(sid => {
      const S = nodes[sid].data, units = parts(S.footer), rel = {};
      const add = (id, w, basis) => { if (!rel[id] || rel[id].w < w) rel[id] = { w, basis }; };
      ids.filter(id => nodes[id].kind === 'info').forEach(nid => {
        const N = nodes[nid].data;
        const shared = ((groups[sid] || {}).pages || []).filter(p => ((groups[nid] || {}).pages || []).includes(p));
        if (shared.length) add(nid, 1, 'shared diagram ' + shared.join(','));
        const u = units.find(un => parts(N.title).some(c => matches(un, c)));
        if (u) add(nid, 1, 'footer “' + u + '”');
      });
      lanes.forEach(L => {
        const inLane = ids.filter(id => nodes[id].lane === L.id && nodes[id].kind === 'info');
        const u = units.find(un => parts(L.label).some(c => matches(un, c)));
        if (u) inLane.forEach(id => add(id, 0.55, 'lane “' + u + '”'));
        if (/бүх шат/.test(lc(L.label))) inLane.forEach(id => add(id, 0.4, 'lane: every stage'));
      });
      out[sid] = rel;
    });
    return out;
  }

  function supported() {
    if (!THREE) return false;
    try { return !!document.createElement('canvas').getContext('webgl2'); } catch (e) { return false; }
  }

  // =====================================================================
  // GLSL
  // =====================================================================
  const COMMON = `
    #define MAXN ${MAXN}
    #define MAXL ${MAXL}
    #define MAXS ${MAXS}
    #define MAXE ${MAXE}
    #define PI 3.14159265
    uniform highp sampler2D tNode;   // per node: row 0 x y w h · row 1 radius, 3D depth, reveal, kind (1 card, 0 info, 2 SVG-drawn shape) · row 2 effects
    uniform int uNodeCount;
    #define NR(i) texelFetch(tNode, ivec2(i, 0), 0)
    #define NB(i) texelFetch(tNode, ivec2(i, 1), 0)
    #define NF(i) texelFetch(tNode, ivec2(i, 2), 0)
    uniform vec4 uLane[MAXL];
    uniform int uLaneCount;
    uniform highp sampler2D tSeg;    // connector segments: row 0 a.xy b.xy · row 1 edge index, arc start, length
    uniform int uSegCount;
    uniform vec4 uSheet;
    uniform float uSheetA, uSheetR;

    float sdRR(vec2 p, vec4 r, float rad) {
      vec2 h = r.zw * 0.5;
      vec2 q = abs(p - r.xy - h) - h + rad;
      return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad;
    }
    vec2 sdRRGrad(vec2 p, vec4 r, float rad) {
      return normalize(vec2(sdRR(p + vec2(0.5, 0.0), r, rad) - sdRR(p - vec2(0.5, 0.0), r, rad),
                            sdRR(p + vec2(0.0, 0.5), r, rad) - sdRR(p - vec2(0.0, 0.5), r, rad)) + 1e-6);
    }
    // nearest connector: distance, nearest point, edge index, arc length
    float edgeField(vec2 p, out vec2 q, out float ei, out float u) {
      float best = 1e5; q = p; ei = -1.0; u = 0.0;
      for (int i = 0; i < MAXS; i++) {
        if (i >= uSegCount) break;
        vec4 S0 = texelFetch(tSeg, ivec2(i, 0), 0), S1 = texelFetch(tSeg, ivec2(i, 1), 0);
        vec2 a = S0.xy, b = S0.zw, pa = p - a, ba = b - a;
        float t = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-4), 0.0, 1.0);
        float d = length(pa - ba * t);
        if (d < best) { best = d; q = a + ba * t; ei = S1.x; u = S1.y + t * S1.z; }
      }
      return best;
    }
    float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 4; i++) { v += a * noise(p); p = p * 2.03 + 17.1; a *= 0.5; } return v; }
  `;

  const QUAD_VS = `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`;

  const WORLD_VS = `
    varying vec2 vP;
    void main() {
      vec4 w = modelMatrix * vec4(position, 1.0);
      vP = vec2(w.x, -w.y);
      gl_Position = projectionMatrix * viewMatrix * w;
    }`;

  // ---------- bake 1: procedural heightfield ----------
  const HEIGHT_FS = `
    ${COMMON}
    uniform vec4 uDom;
    varying vec2 vUv;
    float heightAt(vec2 p) {
      float sd = sdRR(p, uSheet, uSheetR);
      float base = 0.0, laneUp = 0.0, carve = 0.0;
      vec2 q; float ei, u;
      float de = edgeField(p, q, ei, u);
    #if MODE == 1
      float inS = 1.0 - smoothstep(-4.0, 0.5, sd);
      base = 6.0 * inS;
      for (int i = 0; i < MAXL; i++) { if (i >= uLaneCount) break; laneUp = max(laneUp, 1.6 * (1.0 - smoothstep(-2.5, 0.0, sdRR(p, uLane[i], 10.0)))); }
      base += laneUp * inS;
      carve = 2.6 * sqrt(max(0.0, 1.0 - pow(de / 4.6, 2.0))) * inS;
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        if (NB(i).w > 1.5) continue;
        carve = max(carve, 0.7 * (1.0 - smoothstep(2.0, 12.0, sdRR(p, NR(i), NB(i).x))) * NB(i).z * inS); }
      float h = base - carve;
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        if (NB(i).w > 1.5) continue;
        float s = sdRR(p, NR(i), NB(i).x);
        h = mix(h, base + (NB(i).y > 0.5 ? max(5.0, NB(i).y * 0.6) : (NB(i).w > 0.5 ? 5.0 : 4.0)) * NB(i).z, 1.0 - smoothstep(-1.0, 0.0, s)); }   // 3D cards stand as tall as they are deep
      return h;
    #elif MODE == 2
      float e = clamp(-sd / 8.0, 0.0, 1.0);
      base = 8.0 * sqrt(1.0 - (1.0 - e) * (1.0 - e));
      for (int i = 0; i < MAXL; i++) { if (i >= uLaneCount) break;
        float el = clamp(-sdRR(p, uLane[i], 10.0) / 5.0, 0.0, 1.0); laneUp = max(laneUp, 2.5 * sqrt(1.0 - (1.0 - el) * (1.0 - el))); }
      base += laneUp;
      float h = base;
      const float tr = 4.2;
      if (de < tr) h = max(h, base + tr + sqrt(tr * tr - de * de));
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        float s = sdRR(p, NR(i), NB(i).x);
        h = mix(h, base + 9.0 * NB(i).z, 1.0 - smoothstep(-1.0, 0.0, s)); }
      return h;
    #elif MODE == 4
      // clean satin slab with shallow energy grooves: the motion carries this mode
      float inS = 1.0 - smoothstep(-3.0, 0.5, sd);
      base = 4.0 * inS;
      for (int i = 0; i < MAXL; i++) { if (i >= uLaneCount) break; laneUp = max(laneUp, 0.8 * (1.0 - smoothstep(-2.0, 0.0, sdRR(p, uLane[i], 10.0)))); }
      base += laneUp * inS;
      float h = base - 0.9 * sqrt(max(0.0, 1.0 - pow(de / 3.5, 2.0))) * inS;
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        if (NB(i).w > 1.5) continue;
        float s = sdRR(p, NR(i), NB(i).x);
        h = mix(h, base + (NB(i).y > 0.5 ? max(5.0, NB(i).y * 0.6) : (NB(i).w > 0.5 ? 5.0 : 4.0)) * NB(i).z, 1.0 - smoothstep(-1.0, 0.0, s)); }   // 3D cards stand as tall as they are deep
      return h;
    #else
      float inS = 1.0 - smoothstep(-2.0, 0.5, sd);
      base = 14.0 * inS;
      for (int i = 0; i < MAXL; i++) { if (i >= uLaneCount) break; laneUp = max(laneUp, 1.2 * (1.0 - smoothstep(-1.5, 0.0, sdRR(p, uLane[i], 10.0)))); }
      base += laneUp * inS;
      float h = base - 1.0 * sqrt(max(0.0, 1.0 - pow(de / 3.0, 2.0))) * inS;
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        float s = sdRR(p, NR(i), NB(i).x);
        h = mix(h, base + (NB(i).w > 0.5 ? 18.0 : 14.0) * NB(i).z, 1.0 - smoothstep(-1.0, 0.0, s)); }
      return h;
    #endif
    }
    void main() { gl_FragColor = vec4(heightAt(uDom.xy + vUv * uDom.zw), 0.0, 0.0, 1.0); }`;

  // ---------- bake 0: nearest connector field (distance, edge index, arc length) ----------
  const FIELD_FS = `
    ${COMMON}
    uniform vec4 uDomF;
    varying vec2 vUv;
    void main() {
      vec2 q; float ei, u;
      float d = edgeField(uDomF.xy + vUv * uDomF.zw, q, ei, u);
      gl_FragColor = vec4(min(d, 4000.0), ei, u, 1.0);
    }`;

  // ---------- bake 2: ray-marched soft shadows + ambient occlusion ----------
  const AO_FS = `
    uniform sampler2D tH;
    uniform vec4 uDom;
    uniform vec3 uKeyL;
    varying vec2 vUv;
    float hT(vec2 p) { vec2 uv = (p - uDom.xy) / uDom.zw; if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0; return texture2D(tH, uv).r; }
    void main() {
      vec2 p = uDom.xy + vUv * uDom.zw;
      float h0 = hT(p);
      float res = 1.0, t = 0.6;
      for (int i = 0; i < 44; i++) {
        vec3 q = vec3(p, h0 + 0.05) + uKeyL * t;
        float dd = q.z - hT(q.xy);
        res = min(res, 7.0 * dd / t);
        if (res < 0.001 || q.z > 48.0) break;
        t += max(0.45, t * 0.11);
      }
      res = clamp(res, 0.0, 1.0); res = res * res * (3.0 - 2.0 * res);
      float occ = 0.0;
      for (int i = 0; i < 20; i++) {
        float a = float(i) * 2.39996, r = 1.2 + float(i) * 0.95;
        occ += clamp((hT(p + vec2(cos(a), sin(a)) * r) - h0) / r, 0.0, 1.0) * (1.0 - float(i) / 24.0);
      }
      gl_FragColor = vec4(clamp(1.0 - occ * 0.10, 0.0, 1.0), res, 0.0, 1.0);
    }`;

  // ---------- per-frame surface shading ----------
  const SURFACE_FS = `
    ${COMMON}
    uniform sampler2D tH, tAO;
    uniform vec4 uDom;
    uniform float uPx, uDpr, uTime, uTexel;
    uniform vec2 uCss;
    uniform vec3 uKeyL;
    uniform vec4 uArea[2];      // lit card rects
    uniform vec4 uAreaB[2];     // radius, light z, intensity, card top
    uniform vec4 uPoint;        // travelling light
    uniform highp sampler2D tEdge;   // per connector: activity, head, flare, length
    uniform sampler2D tField;        // baked nearest connector: distance, edge index, arc length
    uniform vec4 uDomF;
    uniform vec4 uActRect;      // most recent activation
    uniform vec2 uActB;         // radius, seconds since (-1 = none)
    uniform float uActDur;
    uniform vec3 uCyan, uTint;
    uniform vec4 uBuild;        // D: exit point xy, build level, source card index
    uniform float uShockT;      // D: seconds since the shockwave started (-1 none)
    uniform float uLaneOn[MAXL];// D: active-lane tint (drawn here instead of the SVG band, so it stays off the cards)
    uniform float uLaneTint;
    // scene look (unified map / detail diagrams): page gradient, grid, sheet, extra background fills
    uniform vec4 uBgG;                   // gradient radii (css px), centre (fraction of the view)
    uniform vec3 uBgC0, uBgC1, uBgC2;
    uniform float uBgStop;
    uniform vec4 uGrid;                  // pitch, visible line width, alpha
    uniform vec3 uGridC;
    uniform vec3 uSheetL;                // fill alpha, stroke alpha, stroke half width
    #define MAXB ${MAXB}
    uniform vec4 uBgRect[MAXB], uBgCol[MAXB];
    uniform float uBgRad[MAXB];
    uniform int uBgCount;
    uniform float uDecor;                // Mode D theme: silver-blue industrial surround outside the sheet
    #define MAXR 10
    uniform vec4 uRipRect[MAXR];// D: ripple sources (card rects) ...
    uniform vec4 uRipB[MAXR];   //    radius, age (s), amplitude, spatial scale
    uniform int uRipCount;
    uniform vec2 uFlow;         // D: direction of the energy currently travelling
    varying vec2 vP;
    #define vVP vP

    float hT(vec2 p) { vec2 uv = (p - uDom.xy) / uDom.zw; if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 0.0; return texture2D(tH, uv).r; }
    vec2 aoT(vec2 p) { vec2 uv = (p - uDom.xy) / uDom.zw; if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec2(1.0); return texture2D(tAO, uv).rg; }
    vec3 bgAt(vec2 css) {   // the page's CSS radial gradient behind the diagram
      float t = length((css - uBgG.zw * uCss) / uBgG.xy);
      return t < uBgStop ? mix(uBgC0, uBgC1, t / uBgStop) : mix(uBgC1, uBgC2, clamp((t - uBgStop) / (1.0 - uBgStop), 0.0, 1.0));
    }
    float lineCov(float x, float px) {   // box-filtered grid line covering [0, w] of every tile
      float P = uGrid.x, w = uGrid.y;
      float f = mod(x, P), a = f - px * 0.5, b = f + px * 0.5;
      return clamp((max(0.0, min(b, w) - max(a, 0.0)) + max(0.0, min(b, P + w) - max(a, P))) / px, 0.0, 1.0);
    }
    // ---- Silver Blue Industrial surround (window-anchored, drawn only outside the diagram sheet) ----
    // box with 45° chamfered corners (signed distance; q relative to the centre)
    float chamferBox(vec2 q, vec2 hs, float ch) {
      vec2 d = abs(q) - hs;
      float box = length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
      return max(box, (abs(q.x) + abs(q.y) - (hs.x + hs.y - ch)) * 0.70711);
    }
    float hexEdge(vec2 p) {   // 0 at a hexagon centre → 0.5 on its edge (pointy hex grid, unit cells)
      vec2 r = vec2(1.0, 1.7320508), h = r * 0.5;
      vec2 a = mod(p, r) - h, b = mod(p - h, r) - h;
      vec2 g = abs(dot(a, a) < dot(b, b) ? a : b);
      return max(dot(g, vec2(0.5, 0.8660254)), g.x);
    }
    vec3 decorAt(vec2 c) {
      vec2 S = uCss, q = c - S * 0.5;
      // brushed silver-blue metal (#8FAAB7 → #B5CAD4) with a broad reflection band and soft ambient light
      float t = clamp(0.55 * c.x / S.x + 0.45 * (1.0 - c.y / S.y), 0.0, 1.0);
      vec3 col = mix(vec3(143.0, 170.0, 183.0) / 255.0, vec3(181.0, 202.0, 212.0) / 255.0, smoothstep(0.05, 0.95, t));
      col += (noise(vec2((c.x + c.y) * 0.004, (c.x - c.y) * 0.55)) - 0.5) * 0.022;
      col += vec3(0.055) * exp(-pow(((c.x - c.y * 0.6) / S.x - 0.58) * 3.5, 2.0));
      col *= 0.93 + 0.07 * (1.0 - smoothstep(0.2, 1.1, length((c - S * vec2(0.55, 0.4)) / S)));
      // chamfered plates along the window edges: engraved lines with a light lip
      float f1 = chamferBox(q, S * 0.5 - 12.0, 150.0), f2 = chamferBox(q, S * 0.5 - 30.0, 215.0);
      col = mix(col, col * 1.035 + 0.015, smoothstep(-1.0, 1.0, f2));
      float l1 = 1.0 - smoothstep(0.5, 1.3, abs(f1)), l2 = 1.0 - smoothstep(0.5, 1.3, abs(f2));
      col = mix(col, col * 0.76, l1 * 0.65);
      col = mix(col, vec3(1.0), (1.0 - smoothstep(0.5, 1.4, abs(f1 + 1.7))) * 0.4);
      col = mix(col, col * 0.8, l2 * 0.5);
      col = mix(col, vec3(1.0), (1.0 - smoothstep(0.5, 1.4, abs(f2 + 1.7))) * 0.25);
      // diagonal plate edges cutting each corner, and short 45° tech traces
      vec2 a = abs(q);
      float dg = abs(a.x + a.y - (S.x + S.y) * 0.5 + 300.0) * 0.70711;
      float tr = abs(a.x - a.y - (S.x - S.y) * 0.5) * 0.70711 + max(0.0, max(S.x * 0.5 - a.x - 330.0, 0.0));
      col = mix(col, col * 0.8, (1.0 - smoothstep(0.5, 1.3, dg)) * 0.45 * step(f2, 0.0));
      col = mix(col, vec3(1.0), (1.0 - smoothstep(0.5, 1.4, abs(dg - 1.6))) * 0.22 * step(f2, 0.0));
      // fine hexagon fields in the corners
      for (int k = 0; k < 4; k++) {
        vec2 cc = vec2(k == 1 || k == 3 ? S.x : 0.0, k >= 2 ? S.y : 0.0);
        float m = 1.0 - smoothstep(110.0, 300.0, length(c - cc));
        if (m <= 0.0) continue;
        float e = smoothstep(0.44, 0.49, hexEdge(c / 17.0));
        col = mix(col, col * 0.8, e * m * 0.75);
        col = mix(col, vec3(1.0), smoothstep(0.40, 0.44, hexEdge(c / 17.0)) * (1.0 - e) * m * 0.3);
      }
      // thin cyan illumination in the frame's chamfers and corner traces
      float chamf = step(a.x + a.y - (S.x + S.y) * 0.5 + 150.0, 2.0) * step(-60.0, a.x + a.y - (S.x + S.y) * 0.5 + 150.0);
      float cy = exp(-abs(f1) / 0.9) * chamf + exp(-tr / 0.9) * step(f2, -4.0) * (1.0 - smoothstep(60.0, 220.0, S.x * 0.5 - a.x));
      float along = (a.x - a.y - (S.x - S.y) * 0.5) * 0.70711;   // position along the corner diagonals
      cy += exp(-dg / 0.9) * step(f2, 0.0) * smoothstep(-150.0, -90.0, along) * (1.0 - smoothstep(-20.0, 40.0, along));
      vec3 ice = vec3(0.86, 0.98, 1.0), cyan = vec3(0.0, 0.72, 0.83);
      col = mix(col, mix(cyan, ice, 0.55), clamp(cy, 0.0, 1.0) * 0.9);
      col += cyan * (exp(-abs(f1) / 7.0) * chamf * 0.22);
      return clamp(col, 0.0, 1.0);
    }

    vec3 gridOver(vec3 c, vec2 p) {
      float ga = uGrid.z * (1.0 - (1.0 - lineCov(p.x, uPx)) * (1.0 - lineCov(p.y, uPx)));
      return mix(c, uGridC, ga);
    }
    vec3 sheetOver(vec3 c, float sd) {
      c = mix(c, vec3(1.0), clamp(0.5 - sd / uPx, 0.0, 1.0) * uSheetL.x * uSheetA);
      c = mix(c, vec3(1.0), clamp(0.5 + (uSheetL.z - abs(sd)) / uPx, 0.0, 1.0) * min(1.0, uSheetL.z * 2.0 / uPx) * uSheetL.y * uSheetA);
      for (int i = 0; i < MAXB; i++) {   // further background fills (header band, lane frames …), in document order
        if (i >= uBgCount) break;
        c = mix(c, uBgCol[i].rgb, uBgCol[i].a * clamp(0.5 - sdRR(vVP, uBgRect[i], uBgRad[i]) / uPx, 0.0, 1.0));
      }
      return c;
    }
    // baked nearest connector (distance, edge index, arc length)
    float fieldAt(vec2 p, out float ei, out float u) {
      vec2 uv = (p - uDomF.xy) / uDomF.zw;
      if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) { ei = -1.0; u = 0.0; return 1e5; }
      vec4 F = texture2D(tField, uv);
      ei = floor(F.y + 0.5); u = F.z;
      return F.x;
    }
    float energyAt(float ei, float u) {
      float e = 0.0;
      if (ei >= 0.0) {
        vec4 A = texelFetch(tEdge, ivec2(int(ei), 0), 0);
        float behind = A.y - u;
        e = A.x * (smoothstep(-2.0, 1.0, behind) * (0.3 + 0.7 * exp(-max(behind, 0.0) / 80.0)) + 1.5 * exp(-pow((u - A.y) / 8.0, 2.0)))
          + A.z * 1.5 * exp(-pow((u - A.w) / 10.0, 2.0));
      }
      return e;
    }
    // light visibility along a straight path through the heightfield
    float marchVis(vec3 a, vec3 b, int n) {
      float v = 1.0;
      for (int k = 1; k < 12; k++) {
        if (k >= n) break;
        vec3 s = mix(a, b, float(k) / float(n));
        v *= 1.0 - 0.6 * smoothstep(-0.2, 0.8, hT(s.xy) - s.z);
      }
      return v;
    }
    float caustic(vec2 uv, float t) {   // tileable iterative water-caustic pattern
      vec2 p = mod(uv * 6.28318, 6.28318) - 250.0;
      vec2 i = p; float c = 1.0;
      for (int n = 0; n < 4; n++) {
        float tt = t * (1.0 - 3.5 / float(n + 1));
        i = p + vec2(cos(tt - i.x) + sin(tt + i.y), sin(tt - i.y) + cos(tt + i.x));
        c += 1.0 / length(vec2(p.x / (sin(i.x + tt) / 0.005), p.y / (cos(i.y + tt) / 0.005)));
      }
      c = 1.17 - pow(c / 4.0, 1.4);
      return clamp(pow(abs(c), 8.0), 0.0, 1.0);
    }

    // D: spatial ripple field. Every source emits three wavefronts with different velocities
    // (the first matches the shockwave front); each decays with time and distance.
    // Returns the surface-normal perturbation; glow receives the light carried by the fronts.
    float rCrest;   // narrow bright crest of every wavefront (filled by rippleField)
    vec2 rippleField(vec2 p, out float glow) {
      vec2 dn = vec2(0.0); glow = 0.0; rCrest = 0.0;
      for (int k = 0; k < MAXR; k++) {
        if (k >= uRipCount) break;
        vec4 R = uRipRect[k], B = uRipB[k];
        float s = sdRR(p, R, B.x);
        if (s < 0.0 || B.y <= 0.0) continue;
        vec2 g = vec2(0.0); bool hasG = false;
        for (int f = 0; f < 3; f++) {
          float age = B.y - float(f) * 0.14;
          if (age <= 0.0) continue;
          float R0 = f == 0 ? 4.0 + 320.0 * (1.0 - pow(1.0 - clamp(age / 1.6, 0.0, 1.0), 3.0))
                            : (f == 1 ? 205.0 : 125.0) * age;
          R0 *= B.w;
          float w = (f == 0 ? 7.5 : f == 1 ? 13.5 : 25.0) * B.w;   // 1.5× thicker wavefronts
          float x = (s - R0) / w;
          if (abs(x) > 3.5) continue;
          float decay = B.z * exp(-age * (f == 2 ? 1.0 : 1.5)) * exp(-s / (280.0 * B.w)) * (f == 2 ? 0.65 : 1.0);
          if (!hasG) { g = sdRRGrad(p, R, B.x); hasG = true; }
          float env = exp(-x * x);
          dn -= g * decay * env * (-2.0 * x * sin(x * 2.4) + 2.4 * cos(x * 2.4)) / w * 3.3;   // 1.5× surface distortion
          glow += decay * env * (f == 0 ? 1.0 : f == 1 ? 0.75 : 0.6);
          rCrest += decay * exp(-pow((s - R0) / (1.4 * B.w), 2.0)) * (f == 0 ? 1.0 : f == 1 ? 0.8 : 0.65);   // keeps the three fronts distinguishable
        }
      }
      return dn;
    }

    ${PV.cards3d ? PV.cards3d.GLSL : ""}

    // D: Energy Sweep beam across a card (and on into its extruded faces). t: 0..1 progress.
    // Returns x = luminous core, y = cyan body, z = trailing glow; the beam runs left → right at 60°.
    vec3 sweepBeam(vec2 p, vec4 R, float t) {
      if (t < 0.0 || t >= 1.0) return vec3(0.0);
      vec2 n = vec2(0.86603, 0.5);                                 // normal of a 60° beam
      float a = dot(p - R.xy, n), aMax = R.z * n.x + R.w * n.y;
      float Wb = R.z * 0.22 * n.x;                                 // beam width ≈ 22 % of the card width
      float e = t * t * (3.0 - 2.0 * t);                           // smooth sweep across the whole card
      float x = a - mix(-Wb * 1.2, aMax + Wb * 1.2, e);
      float env = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.82, 1.0, t));
      float core = exp(-pow(x / (Wb * 0.16), 2.0));
      float body = exp(-pow(x / (Wb * 0.55), 2.0));
      float trail = x < 0.0 ? exp(x / (Wb * 1.6)) * (1.0 - body) : 0.0;
      return vec3(core, body, trail) * env;
    }

    // D: card bodies are drawn here, beneath the SVG text, with the exact original fills
    // (3D cards: a light silver-gray front with a faint brushed finish)
    vec3 cardFill(vec4 R, vec4 B, vec3 under, vec2 p) {
      if (B.y > 0.5) return c3Front(R, p);   // 3D card (shared renderer, js/cards3d.js)
      if (B.w > 0.5) return mix(vec3(1.0), vec3(240.0, 243.0, 246.0) / 255.0, clamp((p.y - R.y) / R.w, 0.0, 1.0));
      return mix(under, vec3(1.0), 0.78);
    }
    vec3 cardFx(vec3 c, vec2 p, vec4 R, vec4 Fx, float sIn, float ci) {
      // sustained illumination: soft inner rim light and a faint cool wash
      c = mix(c, uTint, Fx.x * (0.045 + 0.17 * exp(-max(sIn, 0.0) / 14.0)));
      // single holographic scan: diagonal band with fine scanlines and an ice-white leading edge
      if (Fx.y >= 0.0 && Fx.y < 1.0) {
        float t = Fx.y, e = t < 0.5 ? 4.0 * t * t * t : 1.0 - pow(-2.0 * t + 2.0, 3.0) / 2.0;
        float a = (p.x - R.x) + (p.y - R.y) * 0.4, span = R.z + R.w * 0.4;
        float x = a - mix(-50.0, span + 50.0, e);
        float band = exp(-pow(x / 30.0, 2.0)) * (1.0 - smoothstep(0.0, 6.0, x)) + exp(-pow(x / 80.0, 2.0)) * 0.25 * step(x, 0.0);
        float lines = 0.55 + 0.45 * sin(p.y * 2.2 - uTime * 5.0);
        float edge = exp(-pow((x - 1.5) / 1.4, 2.0));
        float fade = smoothstep(0.0, 0.08, t) * (1.0 - smoothstep(0.9, 1.0, t));
        c = mix(c, uTint, clamp((band * 0.32 * lines + edge * 0.6) * fade, 0.0, 0.7));
        c = mix(c, uCyan, edge * 0.22 * fade);
      }
      // energy build-up: rings contracting toward the exit point
      if (uBuild.z > 0.001 && abs(ci - uBuild.w) < 0.5) {
        float d = length(p - uBuild.xy);
        float ring = pow(0.5 + 0.5 * sin(d * 0.24 + uTime * 11.0), 6.0);
        float k = uBuild.z * exp(-d / 120.0);
        c = mix(c, uTint, clamp(k * (0.10 + 0.40 * ring), 0.0, 0.5));
      }
      // the passing energy reflects on the glossy card face, with a caustic shimmer
      if (uPoint.w > 0.002) {
        float k = uPoint.w * exp(-length(p - uPoint.xy) / 46.0);
        float cs = caustic((p - uFlow * uTime * 26.0) / 80.0, uTime * 1.1);
        c = mix(c, uTint, clamp(k * (0.30 + 0.45 * cs), 0.0, 0.6));
      }
      // Energy Sweep: bright diagonal beam on arrival, the card energized from within as it passes
      if (Fx.w >= 0.0 && Fx.w < 1.0) {
        vec3 b = sweepBeam(p, R, Fx.w);
        float inner = sin(3.14159 * Fx.w) * 0.12;
        c = mix(c, uTint, inner);
        c = mix(c, vec3(0.0, 0.74, 0.86), clamp(b.y * 0.78 + b.z * 0.32, 0.0, 0.85));   // saturated cyan body + trailing glow
        c = mix(c, vec3(1.0), clamp(b.x * 0.95, 0.0, 0.95));                           // intense white core
      }
      // synchronized pulse (related management / support units, completion sweep)
      if (Fx.z > 0.001) {
        c = mix(c, uTint, clamp(Fx.z * (0.10 + 0.42 * exp(-max(sIn, 0.0) / 9.0)), 0.0, 0.55));
        c = mix(c, uCyan, Fx.z * exp(-pow((sIn - 1.4) / 1.3, 2.0)) * 0.5);   // light running along the inner edge
      }
      return c;
    }

    void main() {
      vec2 p = vP;
      vec2 css = vec2(gl_FragCoord.x / uDpr, uCss.y - gl_FragCoord.y / uDpr);
      vec3 bg = bgAt(css);
      float sd = sdRR(p, uSheet, uSheetR);
      if (uDecor > 0.5) bg = mix(bg, decorAt(css), clamp(0.5 + sd / uPx, 0.0, 1.0));   // surround only outside the diagram sheet
      vec3 orig = sheetOver(uDecor > 0.5 ? mix(bg, gridOver(bg, p), clamp(0.5 - sd / uPx, 0.0, 1.0)) : gridOver(bg, p), sd);
    #if MODE == 4
      for (int i = 0; i < MAXL; i++) { if (i >= uLaneCount) break;
        orig = mix(orig, uCyan, uLaneTint * uLaneOn[i] * clamp(0.5 - sdRR(p, uLane[i], 10.0) / uPx, 0.0, 1.0)); }
    #endif

      float cm = 0.0, cs = 1e5, ci = -1.0, nearS = 1e5;
      vec4 cR = vec4(0.0), cB = vec4(0.0), cFx = vec4(0.0, -1.0, 0.0, 0.0);
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        if (NB(i).w > 1.5) continue;   // documents, decisions … stay SVG-drawn
        float s = sdRR(p, NR(i), NB(i).x);
        float c = (1.0 - smoothstep(-0.5 * uPx, 0.5 * uPx, s)) * NB(i).z;
        if (NB(i).z > 0.5) nearS = min(nearS, max(s, 0.0));
        if (c > cm) { cm = c; cs = s; ci = float(i); cR = NR(i); cB = NB(i); cFx = NF(i); }
      }
    #if MODE == 4
      vec3 cardC = cm > 0.0 ? cardFx(cardFill(cR, cB, orig, p), p, cR, cFx, -cs, ci) : orig;
      if (cm > 0.999) { gl_FragColor = vec4(cardC, 1.0); return; }
    #else
      if (cm > 0.999) { gl_FragColor = vec4(orig, 1.0); return; }   // card interiors: untouched
    #endif

      float e = uTexel;
      float h = hT(p);
      vec3 nr = vec3((hT(p - vec2(e, 0.0)) - hT(p + vec2(e, 0.0))) / (2.0 * e), (hT(p - vec2(0.0, e)) - hT(p + vec2(0.0, e))) / (2.0 * e), 1.0);
      vec2 aosh = aoT(p);
      float ao = aosh.x, sh = aosh.y;
      float inS = clamp(0.5 - sd / uPx, 0.0, 1.0) * uSheetA;
      vec3 V = vec3(0.0, 0.0, 1.0), L = uKeyL, Hk = normalize(L + V);
      vec2 q; float ei, u;
      float de = fieldAt(p, ei, u);
      float eI = energyAt(ei, u);
      // nearest connector point (mode A lights the channel walls toward it)
      { float e0, u0; vec2 gq = vec2(fieldAt(p + vec2(1.0, 0.0), e0, u0) - fieldAt(p - vec2(1.0, 0.0), e0, u0), fieldAt(p + vec2(0.0, 1.0), e0, u0) - fieldAt(p - vec2(0.0, 1.0), e0, u0));
        q = MODE == 1 ? p - normalize(gq + 1e-5) * de : p; }
      float at = uActB.y >= 0.0 ? uActB.y / uActDur : 2.0;
      float sAct = sdRR(p, uActRect, uActB.x);

    #if MODE == 1 || MODE == 2
      // activation: a real geometric ripple travelling through the surface
      if (at < 1.0) {
        float R = 8.0 + 300.0 * (1.0 - pow(1.0 - at, 2.0)), w = 9.0, x = (sAct - R) / w;
        float amp = 1.7 * pow(1.0 - at, 2.0) * inS;
        float dhds = amp * exp(-x * x) * (-2.0 * x / w * sin(x * 2.6) + cos(x * 2.6) * 2.6 / w);
        nr.xy -= sdRRGrad(p, uActRect, uActB.x) * dhds;
      }
    #endif
      vec3 n = normalize(nr);
      float diff = max(dot(n, L), 0.0) * sh, hemi = 0.5 + 0.5 * n.z;
      vec3 col;

    #if MODE == 1
      // ---- milled porcelain ----
      vec3 alb = mix(orig, vec3(0.80, 0.85, 0.89), (1.0 - smoothstep(3.4, 4.8, de)) * inS * 0.4);
      float lit = (0.58 * hemi * ao + 0.42 * diff) / (0.58 + 0.42 * L.z);
      col = alb * lit;
      col += vec3(max(pow(max(dot(n, Hk), 0.0), 40.0) * sh - pow(Hk.z, 40.0), 0.0)) * 0.5;
      col += (noise(p * 1.7) - 0.5) * (1.0 - smoothstep(0.4, 1.2, uPx)) * 0.03 * inS;   // satin grain
      for (int j = 0; j < 2; j++) {
        vec4 A = uArea[j], AB = uAreaB[j];
        float dA = sdRR(p, A, AB.x);
        if (AB.z < 0.002 || dA > 240.0) continue;
        vec3 Lp = vec3(clamp(p, A.xy - 3.0, A.xy + A.zw + 3.0), AB.y);
        vec3 Lv = Lp - vec3(p, h); float d = length(Lv);
        float vis = marchVis(vec3(p, h + 0.2), Lp, 9);
        float fade = AB.z * (1.0 - smoothstep(120.0, 240.0, dA));
        col += uTint * max(dot(n, Lv / d), 0.0) / (1.0 + pow(d / 34.0, 2.0)) * vis * fade * 0.42;
        float pocket = smoothstep(0.0, 1.5, dA) * (1.0 - smoothstep(4.0, 7.0, dA));
        float depth = clamp((AB.w - 9.0 - h) / 3.0 + 0.4, 0.0, 1.0);
        col = mix(col, mix(uCyan, vec3(1.0), 0.45), pocket * depth * fade * 0.6);   // the pocket glows from below
      }
      col += uTint * eI * max(dot(n, normalize(vec3(q - p, 1.5))), 0.0) * exp(-de / 5.0) * 0.5;

    #elif MODE == 2
      // ---- glass strata ----
      float thick = h * inS;
      vec2 rf = n.xy * thick * 1.15;
      vec2 pg = p - rf;
      // deep layer seen through the glass: grid + far card shadows + caustics
      float dsh = 0.0;
      vec2 offDeep = -L.xy / L.z * 17.0;
      for (int i = 0; i < MAXN; i++) { if (i >= uNodeCount) break;
        dsh = max(dsh, (1.0 - smoothstep(-16.0, 16.0, sdRR(pg - offDeep, NR(i), NB(i).x))) * NB(i).z); }
      float caus = caustic(pg / 260.0, uTime * 0.25) * 0.06;
      for (int j = 0; j < 2; j++) {
        vec4 A = uArea[j], AB = uAreaB[j];
        if (AB.z < 0.002) continue;
        caus += caustic(pg / 150.0 + 0.37, uTime * 0.7) * AB.z * exp(-max(sdRR(pg, A, AB.x), 0.0) / 60.0) * 0.8;
      }
      vec3 deepBase = bg * (1.0 - 0.16 * dsh * inS);
      vec3 g = vec3(gridOver(deepBase, p - rf * 0.9).r, gridOver(deepBase, pg).g, gridOver(deepBase, p - rf * 1.12).b);
      g += uTint * caus * inS;
      col = sheetOver(g, sd);
      float lit = (0.7 * hemi * ao + 0.3 * diff) / (0.7 + 0.3 * L.z);
      col *= mix(1.0, lit, 0.8);
      vec3 Rr = reflect(-V, n);
      vec3 env = mix(vec3(0.56, 0.63, 0.69), vec3(1.0), smoothstep(-0.7, 0.5, -Rr.y))
               + vec3(0.35) * smoothstep(0.18, 0.24, Rr.x) * (1.0 - smoothstep(0.4, 0.46, Rr.x))
               + uTint * 0.25 * smoothstep(0.3, 0.7, Rr.y);
      float F = pow(1.0 - max(n.z, 0.0), 2.5) * inS;
      col = mix(col, env, clamp(F * 1.1, 0.0, 0.85));
      col += vec3(max(pow(max(dot(n, Hk), 0.0), 260.0) * sh - pow(Hk.z, 260.0), 0.0)) * 1.3;
      float tube = 1.0 - smoothstep(3.4, 4.4, de);
      col = mix(col, uTint, tube * 0.12) + uTint * eI * tube * 0.25;
      if (at < 1.0) {   // spectral ring dispersing through the glass
        float R = 8.0 + 300.0 * (1.0 - pow(1.0 - at, 2.0)), a = pow(1.0 - at, 1.5) * inS * 0.5;
        col += vec3(exp(-pow((sAct - R - 3.0) / 3.5, 2.0)), exp(-pow((sAct - R) / 3.5, 2.0)), exp(-pow((sAct - R + 3.0) / 3.5, 2.0))) * a;
      }

    #elif MODE == 4
      // ---- cinematic flow: satin surface that reacts to every moving light ----
      float fine = 1.0 - smoothstep(0.5, 1.4, uPx);
      n = normalize(n + vec3((vec2(noise(p * 0.9), noise(p * 0.9 + 31.0)) - 0.5) * 0.2 * fine * inS, 0.0));
      float rg;
      vec2 rdn = rippleField(p, rg);
      n = normalize(n + vec3(rdn * inS, 0.0));
      diff = max(dot(n, L), 0.0) * sh; hemi = 0.5 + 0.5 * n.z;
      float lit = (0.66 * hemi * ao + 0.34 * diff) / (0.66 + 0.34 * L.z);
      col = orig * lit;
      col += vec3(max(pow(max(dot(n, Hk), 0.0), 50.0) * sh - pow(Hk.z, 50.0), 0.0)) * 0.3;
      for (int j = 0; j < 2; j++) {   // the illuminated card lights its surroundings
        vec4 A = uArea[j], AB = uAreaB[j];
        float dA = sdRR(p, A, AB.x);
        if (AB.z < 0.002 || dA > 200.0) continue;
        vec3 Lp = vec3(clamp(p, A.xy, A.xy + A.zw), AB.y);
        vec3 Lv = Lp - vec3(p, h); float d = length(Lv);
        float vis = marchVis(vec3(p, h + 0.2), Lp, 8);
        col += uTint * max(dot(n, Lv / d), 0.0) / (1.0 + pow(d / 40.0, 2.0)) * vis * AB.z * (1.0 - smoothstep(100.0, 200.0, dA)) * 0.32;
      }
      // ripple fronts: light carried by the wave + reflections of a soft studio light on its slopes
      vec3 Hs = normalize(normalize(vec3(0.25, -0.45, 1.0)) + V);
      col += vec3(0.86, 0.94, 1.0) * max(pow(max(dot(n, Hs), 0.0), 90.0) - pow(Hs.z, 90.0), 0.0) * 0.9 * inS;
      col = mix(col, uTint, clamp(rg * 0.5 * inS, 0.0, 0.52)) + vec3(0.9, 0.97, 1.0) * rg * 0.08 * inS;
      col = mix(col, vec3(0.9, 0.985, 1.0), clamp(rCrest * 0.7 * inS, 0.0, 0.75));   // cyan-white crest lines
      // dynamic caustics: advected with the energy, occluded by the real geometry,
      // and banded along nearby card edges where the light rebounds
      float cw = rg * 0.5 + eI * exp(-de / 34.0) * 0.6;
      if (uPoint.w > 0.002) cw += uPoint.w * exp(-length(p - uPoint.xy) / 120.0) * marchVis(vec3(p, h + 0.3), uPoint.xyz, 7);
      for (int j = 0; j < 2; j++) if (uAreaB[j].z > 0.002) cw += uAreaB[j].z * exp(-max(sdRR(p, uArea[j], uAreaB[j].x), 0.0) / 70.0) * 0.3;
      if (cw > 0.004) {
        vec2 adv = uFlow * uTime * 26.0;
        float c1 = caustic((p - adv) / 110.0, uTime * 0.9), c2 = caustic((p - adv * 0.6) / 64.0 + 0.31, uTime * 1.3);
        float bands = pow(0.5 + 0.5 * sin(nearS * 0.5 - uTime * 6.0), 8.0) * exp(-nearS / 16.0);
        float cl = (c1 * 0.6 + c2 * 0.4) * max(dot(n, normalize(vec3(-uFlow * 0.3, 1.0))), 0.0) + bands * 0.7;
        col = mix(col, uTint, clamp(cl * cw * 0.55 * inS, 0.0, 0.45)) + vec3(0.9, 0.97, 1.0) * cl * cw * 0.10 * inS;
      }
      col += uTint * eI * exp(-de / 8.0) * 0.32;
      if (uPoint.w > 0.002) {   // silver reflections of the travelling energy in the satin
        vec3 Lv = uPoint.xyz - vec3(p, h); float d = length(Lv);
        col += vec3(0.86, 0.95, 1.0) * pow(max(dot(n, normalize(Lv / d + V)), 0.0), 70.0) * uPoint.w / (1.0 + pow(d / 70.0, 2.0)) * 0.9;
      }
    #else
      // ---- floating layers in haze ----
      vec3 alb = mix(orig, vec3(0.78, 0.83, 0.87), (1.0 - inS) * 0.45);
      float lit = (0.62 * hemi * ao + 0.38 * diff) / (0.62 + 0.38 * L.z);
      col = alb * lit;
      col += vec3(max(pow(max(dot(n, Hk), 0.0), 30.0) * sh - pow(Hk.z, 30.0), 0.0)) * 0.3;
      float fog = fbm(p * 0.0055 + vec2(uTime * 0.018, -uTime * 0.012));
      // key-light shafts through the haze
      vec2 ld = normalize(L.xy); float sl = L.z / length(L.xy);
      float occ = 0.0;
      for (int k = 1; k <= 14; k++) { float t = float(k) * 7.0; occ += smoothstep(-0.5, 0.5, hT(p + ld * t) - (h + 3.0 + t * sl)); }
      occ /= 14.0;
      col = mix(col, vec3(1.0), (1.0 - occ) * fog * 0.16 * inS);
      col *= 1.0 - occ * fog * 0.16;
      // volumetric light from the active cards, blocked by their neighbours
      for (int j = 0; j < 2; j++) {
        vec4 A = uArea[j], AB = uAreaB[j];
        float dA = sdRR(p, A, AB.x);
        if (AB.z < 0.002 || dA > 460.0) continue;
        vec3 Lp = vec3(clamp(p, A.xy - 2.0, A.xy + A.zw + 2.0), AB.y);
        float vis = 1.0;
        for (int k = 1; k < 16; k++) { vec3 s = mix(vec3(p, h + 2.0), Lp, float(k) / 16.0); vis *= 1.0 - 0.35 * smoothstep(-0.5, 0.5, hT(s.xy) - s.z); }
        float sc = AB.z * vis * exp(-max(dA, 0.0) / 95.0) * fog * fog * 1.6 * inS;
        col = mix(col, uTint, clamp(sc * 0.5, 0.0, 0.45)) + uCyan * sc * 0.05;
        vec3 Lv = Lp - vec3(p, h); float d = length(Lv);
        col += uTint * max(dot(n, Lv / d), 0.0) / (1.0 + pow(d / 60.0, 2.0)) * vis * AB.z * 0.25;
      }
      col += uTint * eI * exp(-de / 9.0) * 0.22;
    #endif

      if (uPoint.w > 0.002) {   // light carried by the travelling energy
        vec3 Lv = uPoint.xyz - vec3(p, h); float d = length(Lv);
        col += uCyan * max(dot(n, Lv / d), 0.0) / (1.0 + pow(d / 26.0, 2.0)) * uPoint.w * 0.45;
      }
    #if MODE == 4
      // 3D cards: side faces (top / right) and their contact shadow on the sheet
      for (int i = 0; i < MAXN; i++) {
        if (i >= uNodeCount) break;
        if (NB(i).y < 0.5 || NB(i).z < 0.01) continue;
        vec4 Fx = NF(i);
        float E = max(Fx.x * 0.75, Fx.z);
        if (uBuild.z > 0.001 && abs(float(i) - uBuild.w) < 0.5) E = max(E, uBuild.z);
        float dEnd;
        vec4 fc = c3Faces(p, NR(i), NB(i).x, NB(i).y, E, Fx.y, eI, de, dEnd);
        col *= 1.0 - (0.2 * exp(-max(dEnd, 0.0) / 3.0) + 0.07 * exp(-max(dEnd, 0.0) / 14.0)) * step(0.0, dEnd) * NB(i).z;   // contact shadow of the side faces
        if (fc.a > 0.0) {   // dynamic reflections: ripple crests, the travelling energy and the lit card sweep across the faces
          float refl = rCrest * 0.9 + rg * 0.35;
          vec4 FxI = NF(i);
          if (FxI.w >= 0.0 && FxI.w < 1.0) { vec3 b = sweepBeam(p, NR(i), FxI.w); refl += b.x * 1.2 + b.y * 0.75 + b.z * 0.3; }
          if (uPoint.w > 0.002) refl += uPoint.w * exp(-length(p - uPoint.xy) / 70.0) * 0.8;
          for (int j = 0; j < 2; j++) if (uAreaB[j].z > 0.002) refl += uAreaB[j].z * exp(-max(sdRR(p, uArea[j], uAreaB[j].x), 0.0) / 40.0) * 0.35;
          fc.rgb = mix(fc.rgb, vec3(0.9, 0.98, 1.0), clamp(refl, 0.0, 0.6));
        }
        col = mix(col, fc.rgb, fc.a * NB(i).z);
      }
      col = mix(col, cardC, cm);
    #else
      col = mix(col, orig, cm);
    #endif
      gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
    }`;

  // ---------- connector ribbons ----------
  const RIBBON_VS = `
    attribute vec2 aUV;          // arc length (units), across (-1..1)
    uniform vec2 uOff;
    varying vec2 vUV;
    void main() {
      vUV = aUV;
      vec3 pos = position; pos.xy += vec2(uOff.x, -uOff.y);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
    }`;

  // Dimensional energy: liquid in a channel (a), plasma in a glass tube (b), double helix (c).
  const RIBBON_FS = `
    uniform float uLen, uHW, uTime, uPass, uAmb, uHead, uAct, uFlare, uFlareR;
    uniform vec2 uComp;          // D: completion pulse (head position along this connector, intensity)
    uniform vec3 uCyan;
    varying vec2 vUV;
    float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
    float noise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), f.x), mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), f.x), f.y);
    }
    void main() {
      float u = vUV.x, r = vUV.y * uHW;
      float uc = clamp(u, 0.0, uLen);
      float d = length(vec2(u - uc, r));
      float behind = uHead - uc;
      float body = smoothstep(-2.0, 1.0, behind) * (0.3 + 0.7 * exp(-max(behind, 0.0) / 80.0));
      float head = exp(-pow((uc - uHead) / 7.0, 2.0));
      float flare = uFlare * exp(-pow(length(vec2(u - uLen, r)) / uFlareR, 2.0));
      float act = uAct * (body + head * 1.4);
      vec3 hot = vec3(0.86, 0.98, 1.0);
      float I = 0.0; vec3 c = uCyan;
    #if MODE == 1
      // liquid light in the carved channel: meniscus at the walls, advected turbulence, surge front
      float inCh = 1.0 - smoothstep(3.4, 4.5, d);
      float men = pow(clamp(d / 4.2, 0.0, 1.0), 5.0);
      float f1 = noise(vec2(uc * 0.12 - uTime * 3.2, r * 0.8)), f2 = noise(vec2(uc * 0.31 - uTime * 5.4, r * 1.7 + 3.0));
      float turb = f1 * f2;
      if (uPass < 0.5) {
        float a = uAmb * inCh * (0.13 + 0.22 * turb + men * 0.22);
        gl_FragColor = vec4(mix(uCyan, hot, men) * a, a);
        return;
      }
      I = inCh * act * (0.5 + 1.3 * turb + men * 0.8) + exp(-d * 0.5) * act * 0.25 + flare * 1.3;
      c = mix(uCyan, hot, clamp(men + head * inCh + turb * 0.4, 0.0, 1.0));
    #elif MODE == 2
      // plasma filament inside the glass tube
      float inT = 1.0 - smoothstep(3.0, 4.2, d);
      float r0 = 1.3 * sin(uc * 0.16 - uTime * 6.0) * sin(uc * 0.05 + uTime * 1.3);
      float fil = exp(-pow((r - r0) / 0.7, 2.0)) * step(u, uLen) * step(0.0, u);
      float glow = inT * (0.35 + 0.65 * noise(vec2(uc * 0.2 - uTime * 4.0, r)));
      if (uPass < 0.5) {
        float a = uAmb * (fil * 0.45 + glow * 0.08);
        gl_FragColor = vec4(mix(uCyan, hot, fil) * a, a);
        return;
      }
      I = act * (fil * 2.0 + glow * 0.6) + exp(-d * 0.45) * act * 0.2 + flare * 1.3;
      c = mix(uCyan, hot, clamp(fil + head, 0.0, 1.0));
    #elif MODE == 4
      // soft light in the groove beneath the particle stream
      float core = exp(-d * d / 3.0);
      if (uPass < 0.5) {
        float a = uAmb * core * 0.09 * (0.6 + 0.4 * noise(vec2(uc * 0.05 - uTime * 0.8, 0.0)));
        gl_FragColor = vec4(mix(uCyan, hot, 0.5) * a, a);
        return;
      }
      I = uAct * core * 0.45 * smoothstep(-2.0, 1.0, behind) + flare * 0.6;
      if (uComp.y > 0.001) {   // completion: a bright packet sweeps the finished path, leaving it lit
        float pk = exp(-pow((uc - uComp.x) / 16.0, 2.0)) * step(0.0, u) * step(u, uLen);
        I += uComp.y * (pk * (core * 3.2 + exp(-d * 0.3) * 1.3) + smoothstep(0.0, 6.0, uComp.x - uc) * (core * 0.8 + exp(-d * 0.5) * 0.25));
      }
      c = mix(uCyan, hot, 0.4);
    #else
      // double helix strands with depth: the front strand is bright and thick, the back one dim
      float s0 = 0.0, s1 = 0.0;
      for (int k = 0; k < 2; k++) {
        float ph = uc * 0.12 - uTime * 3.0 + float(k) * 3.14159;
        float off = 5.0 * sin(ph), dep = 0.5 + 0.5 * cos(ph);
        float w = 0.7 + 0.7 * dep;
        float v = exp(-pow((r - off) / w, 2.0)) * (0.35 + 0.65 * dep) * step(0.0, u) * step(u, uLen);
        if (k == 0) s0 = v; else s1 = v;
      }
      float strands = max(s0, s1);
      float rung = exp(-pow(abs(fract(uc / 9.0) - 0.5) * 9.0 / 0.6, 2.0)) * (1.0 - smoothstep(3.0, 5.0, abs(r))) * 0.35 * step(0.0, u) * step(u, uLen);
      if (uPass < 0.5) {
        float a = uAmb * (strands * 0.5 + rung * 0.3);
        gl_FragColor = vec4(mix(uCyan, hot, strands * 0.5) * a, a);
        return;
      }
      I = act * (strands * 2.0 + rung) + flare * 1.3;
      c = mix(uCyan, hot, clamp(strands * 0.6 + head, 0.0, 1.0));
    #endif
      gl_FragColor = vec4(c * I, I);
    }`;

  // helix shadows on the surface (mode c)
  const RIBBON_SHADOW_FS = `
    uniform float uLen, uHW, uTime, uA;
    varying vec2 vUV;
    void main() {
      float u = vUV.x, r = vUV.y * uHW;
      if (u < 0.0 || u > uLen) discard;
      float a = 0.0;
      for (int k = 0; k < 2; k++) {
        float ph = u * 0.12 - uTime * 3.0 + float(k) * 3.14159;
        a = max(a, exp(-pow((r - 5.0 * sin(ph)) / 2.2, 2.0)));
      }
      a *= uA;
      gl_FragColor = vec4(0.0, 0.0, 0.0, a);
    }`;

  // activation burst around the card (energy pass, blooms)
  const ACT_FS = `
    uniform vec4 uRect;
    uniform float uFx;           // effect scale (diagram units per unified-map unit)
    uniform float uRad, uT, uDur, uI, uTime, uSweep;
    uniform vec3 uCyan;
    varying vec2 vP;
    float sdRR(vec2 p, vec4 r, float rad) { vec2 h = r.zw * 0.5; vec2 q = abs(p - r.xy - h) - h + rad; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad; }
    void main() {
      float s = sdRR(vP, uRect, uRad) / uFx;
      float t = clamp(uT / uDur, 0.0, 1.0);
      vec2 c = uRect.xy + uRect.zw * 0.5;
      float an = (atan(vP.y - c.y, vP.x - c.x) + 3.14159) / 6.28318;
      vec3 hot = vec3(0.86, 0.98, 1.0);
      vec3 col = vec3(0.0);
    #if MODE == 1
      // ignition runs around the pocket, then a steady glow
      float band = smoothstep(0.5, 1.5, s) * (1.0 - smoothstep(3.5, 6.5, s));
      float ign = smoothstep(an - 0.04, an, clamp(uT * 1.2, 0.0, 1.05));
      float spark = exp(-pow((an - fract(uT * 1.2)) * 40.0, 2.0)) * step(uT * 1.2, 1.0);
      col = mix(uCyan, hot, spark) * band * (uI * ign * 0.55 + spark * 2.0);
    #elif MODE == 2
      // perimeter glints travelling around the card in opposite directions
      float rim = exp(-pow(s / 1.6, 2.0));
      float g1 = exp(-pow((fract(an + uTime * 0.18) - 0.5) * 18.0, 2.0)), g2 = exp(-pow((fract(-an + uTime * 0.13) - 0.5) * 18.0, 2.0));
      col = mix(uCyan, hot, 0.6) * rim * uI * (0.25 + 1.6 * (g1 + g2));
    #elif MODE == 3
      // refractive shockwave front + rim corona
      float R = 6.0 + 340.0 * (1.0 - pow(1.0 - t, 3.0));
      float ring = exp(-pow((s - R) / 2.5, 2.0)) * pow(1.0 - t, 2.0) * step(uT, uDur);
      col = hot * ring * 1.4 + uCyan * uI * exp(-max(s, 0.0) / 6.0) * 0.45;
    #else
      // spatial shockwave: ice-white front, cyan wake, and a slower second front
      float alive = step(0.0, uT) * step(uT, uDur) * step(0.0, s);
      float R = 4.0 + 320.0 * (1.0 - pow(1.0 - t, 3.0));
      float front = exp(-pow((s - R) / 2.25, 2.0));                                      // 1.5× thicker
      float edge = exp(-pow((s - R - 1.0) / 0.9, 2.0));                                   // bright cyan-white leading edge
      float wake = exp(-pow((s - R + 12.0) / 10.5, 2.0)) * step(s, R);
      float trail = exp(-max(R - s, 0.0) / 34.0) * step(s, R) * smoothstep(0.0, 24.0, R - s + 24.0);   // smooth transparent energy trail
      float t2 = clamp((uT - 0.22) / uDur, 0.0, 1.0), t3 = clamp((uT - 0.45) / uDur, 0.0, 1.0);
      float R2 = 4.0 + 210.0 * (1.0 - pow(1.0 - t2, 3.0)), R3 = 4.0 + 135.0 * (1.0 - pow(1.0 - t3, 3.0));
      float front2 = exp(-pow((s - R2) / 2.1, 2.0)) * step(0.22, uT) * (1.0 - t2);
      float front3 = exp(-pow((s - R3) / 2.4, 2.0)) * step(0.45, uT) * (1.0 - t3);
      col = (hot * front * 3.4 + vec3(0.95, 0.995, 1.0) * edge * 2.6 + uCyan * (wake * 0.55 + trail * 0.18)
           + vec3(0.9, 0.97, 1.0) * front2 * 1.1 + mix(uCyan, hot, 0.5) * front3 * 0.8) * pow(1.0 - t, 1.6) * alive;
      if (uSweep >= 0.0 && uSweep < 1.0) {   // Energy Sweep beam: emissive inside the card → directional bloom
        vec2 nb = vec2(0.86603, 0.5);
        float a = dot(vP - uRect.xy, nb), aMax = uRect.z * nb.x + uRect.w * nb.y, Wb = uRect.z * 0.22 * nb.x;
        float e = uSweep * uSweep * (3.0 - 2.0 * uSweep), xb = a - mix(-Wb * 1.2, aMax + Wb * 1.2, e);
        float env = smoothstep(0.0, 0.08, uSweep) * (1.0 - smoothstep(0.82, 1.0, uSweep));
        float inside = 1.0 - smoothstep(-1.0, 0.5, sdRR(vP, uRect, uRad));
        float bc = exp(-pow(xb / (Wb * 0.16), 2.0)), bb = exp(-pow(xb / (Wb * 0.55), 2.0)), bt = xb < 0.0 ? exp(xb / (Wb * 1.6)) : 0.0;
        col += (vec3(0.95, 1.0, 1.0) * bc * 1.6 + uCyan * bb * 0.95 + uCyan * bt * 0.3) * env * inside;
      }
    #endif
      gl_FragColor = vec4(col, max(col.r, max(col.g, col.b)));
    }`;

  const BLUR_FS = `
    uniform sampler2D tIn;
    uniform vec2 uDir;
    varying vec2 vUv;
    void main() {
      vec4 c = texture2D(tIn, vUv) * 0.2270270270;
      c += (texture2D(tIn, vUv + uDir * 1.3846153846) + texture2D(tIn, vUv - uDir * 1.3846153846)) * 0.3162162162;
      c += (texture2D(tIn, vUv + uDir * 3.2307692308) + texture2D(tIn, vUv - uDir * 3.2307692308)) * 0.0702702703;
      gl_FragColor = c;
    }`;

  const COMPOSITE_FS = `
    #define MAXN ${MAXN}
    uniform sampler2D tS, tE, tB1, tB2, tB3;
    uniform float uBloom, uPx, uEnergy;
    uniform vec4 uView;          // svg left, top, width, height
    uniform highp sampler2D tNode;
    uniform int uNodeCount;
    #define NR(i) texelFetch(tNode, ivec2(i, 0), 0)
    #define NB(i) texelFetch(tNode, ivec2(i, 1), 0)
    uniform vec4 uShockRect, uShockRect2;
    uniform float uFx;
    uniform vec3 uShock, uShock2; // radius, t (0..1), on — latest and previous activation
    uniform float uMaskE;        // 1: keep energy off the cards (cards are SVG); 0: cards are drawn in WebGL (D)
    varying vec2 vUv;
    float sdRR(vec2 p, vec4 r, float rad) { vec2 h = r.zw * 0.5; vec2 q = abs(p - r.xy - h) - h + rad; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad; }
    vec2 shockOff(vec2 p, vec4 rect, vec3 sh, float m) {   // previous activation's wave (D)
      if (sh.z < 0.5 || sh.y >= 1.0) return vec2(0.0);
      float s = sdRR(p, rect, sh.x) / uFx, R = 4.0 + 320.0 * (1.0 - pow(1.0 - sh.y, 3.0)), x = (s - R) / 16.0;
      vec2 g = normalize(vec2(sdRR(p + vec2(0.5, 0.0), rect, sh.x) - sdRR(p - vec2(0.5, 0.0), rect, sh.x), sdRR(p + vec2(0.0, 0.5), rect, sh.x) - sdRR(p - vec2(0.0, 0.5), rect, sh.x)) + 1e-6);
      vec2 off = g * (-2.0 * x * exp(-x * x)) * 10.5 * uFx * pow(1.0 - sh.y, 1.5) * m;
      return vec2(off.x, -off.y) / uView.zw;
    }
    void main() {
      vec2 p = uView.xy + vec2(vUv.x, 1.0 - vUv.y) * uView.zw;
      float m = 1.0;
      for (int i = 0; i < MAXN; i++) {
        if (i >= uNodeCount) break;
        if (NB(i).w > 1.5) continue;
        m *= mix(1.0, smoothstep(-0.5 * uPx, 0.5 * uPx, sdRR(p, NR(i), NB(i).x)), NB(i).z);
      }
      vec2 uv = vUv;
      uv -= shockOff(p, uShockRect2, uShock2, m);
      if (uShock.z > 0.5 && uShock.y < 1.0) {   // screen-space refraction of the shockwave
        float s = sdRR(p, uShockRect, uShock.x) / uFx;
        float R = uShockRect.w > 0.0 && uMaskE < 0.5 ? 4.0 + 320.0 * (1.0 - pow(1.0 - uShock.y, 3.0)) : 6.0 + 340.0 * (1.0 - pow(1.0 - uShock.y, 3.0));
        float x = (s - R) / 16.0;
        vec2 g = normalize(vec2(sdRR(p + vec2(0.5, 0.0), uShockRect, uShock.x) - sdRR(p - vec2(0.5, 0.0), uShockRect, uShock.x),
                                sdRR(p + vec2(0.0, 0.5), uShockRect, uShock.x) - sdRR(p - vec2(0.0, 0.5), uShockRect, uShock.x)) + 1e-6);
        vec2 off = g * (-2.0 * x * exp(-x * x)) * 10.5 * uFx * pow(1.0 - uShock.y, 1.5) * m;
        uv -= vec2(off.x, -off.y) / uView.zw;
      }
      vec4 S = texture2D(tS, uv);
      if (uEnergy < 0.5) { gl_FragColor = S; return; }
      vec3 e = texture2D(tE, vUv).rgb
        + (texture2D(tB1, vUv).rgb * 0.55 + texture2D(tB2, vUv).rgb * 0.75 + texture2D(tB3, vUv).rgb * 0.9) * uBloom;
      e = (1.0 - exp(-e * 1.15)) * mix(1.0, m, uMaskE);
      e *= mix(0.4, 1.0, m);   // over white card faces the energy stays a tint, so surfaces and text never wash out
      float a = clamp(max(e.r, max(e.g, e.b)), 0.0, 1.0);
      gl_FragColor = vec4(e, a) + S * (1.0 - a);
    }`;

  // ---------- Mode D: GPU particle systems ----------
  // Each particle is an instanced strip whose vertices are re-sampled along its own
  // trajectory, so trails bend exactly with the connector path (or the build-up spiral).
  const STREAM_VS = `
    attribute float aS, aSide;   // position along the trail (0 head .. 1 tail), side
    attribute vec4 iData;        // seed, speed factor, lane, family
    uniform sampler2D tPath;     // connector samples: row = edge, 256 columns of xy
    uniform float uRow, uLen, uTime, uHead, uTail, uI, uPx, uExt, uFlowK, uFx;
    varying float vA, vSide, vFam;
    float h11(float x) { return fract(sin(x * 127.1 + 311.7) * 43758.5453); }
    float vnoise(vec2 p) {
      vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
      float a = h11(i.x + i.y * 57.0), b = h11(i.x + 1.0 + i.y * 57.0), c = h11(i.x + (i.y + 1.0) * 57.0), d = h11(i.x + 1.0 + (i.y + 1.0) * 57.0);
      return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    }
    vec2 tap(int i) { return texelFetch(tPath, ivec2(i, int(uRow)), 0).xy; }
    vec2 pathAt(float u) {
      float f = clamp(u / uLen, 0.0, 1.0) * 255.0, i = floor(f);
      vec2 p = mix(tap(int(i)), tap(int(min(i + 1.0, 255.0))), f - i);
      if (u < 0.0) p += normalize(tap(3) - tap(0)) * u;               // continues into the source card
      else if (u > uLen) p += normalize(tap(255) - tap(252)) * (u - uLen);   // ... and into the destination
      return p;
    }
    void main() {
      float seed = iData.x, spd = iData.y, lane = iData.z, fam = iData.w;
      float hv = h11(seed * 91.7), hs = h11(seed * 53.3), hl = h11(seed * 17.9);
      float speed = (fam < 0.5 ? 250.0 : fam < 1.5 ? 165.0 : 115.0) * spd * (0.75 + 0.5 * hv) * uFlowK * uFx;   // variable velocity
      float trail = (fam < 0.5 ? 24.0 : fam < 1.5 ? 40.0 : 64.0) * uFx;
      float span = uLen + uExt * 2.0 + trail + 20.0;
      float uh = mod(seed * span + uTime * speed, span) - uExt - 10.0;
      float u = uh - aS * trail;
      float vis = smoothstep(uTail - 2.0, uTail + 8.0, u) * (1.0 - smoothstep(uHead - 5.0, uHead + 2.0, u))
                * smoothstep(-uExt, -uExt + 10.0, u) * (1.0 - smoothstep(uLen + uExt - 10.0, uLen + uExt, u));
      vec2 p = pathAt(u);
      vec2 t = normalize(pathAt(u + 1.5) - pathAt(u - 1.5) + 1e-5), nrm = vec2(-t.y, t.x);
      float off = fam < 0.5 ? lane * 1.1
                : fam < 1.5 ? 3.4 * sin(u * 0.15 + seed * 6.283 + uTime * 4.0) * lane
                : lane * 5.5 * sin(u * 0.05 + seed * 20.0);
      off += (vnoise(vec2(u * 0.07 / uFx + seed * 31.0, uTime * 1.6)) - 0.5) * (fam < 0.5 ? 1.6 : 2.8);       // turbulence
      off *= uFx;
      float size = 0.65 + 0.8 * hs;                                                                   // variable size
      float life = 0.35 + 0.65 * hl, age = fract(h11(seed * 7.7) + uTime / life);                     // variable lifetime
      float lifeEnv = smoothstep(0.0, 0.12, age) * (1.0 - smoothstep(0.72, 1.0, age));
      float w = max((fam < 0.5 ? 1.25 : fam < 1.5 ? 1.0 : 0.8) * 1.25 * size * (1.0 - aS * 0.65) * uFx, uPx * 1.0);
      vec2 pos = p + nrm * (off + aSide * w);
      vA = vis * pow(1.0 - aS, 1.5) * uI * (fam < 0.5 ? 1.1 : fam < 1.5 ? 1.35 : 1.6) * mix(0.35, 1.0, lifeEnv) * (0.7 + 0.45 * size) * 1.6;
      vSide = aSide; vFam = fam;
      gl_Position = projectionMatrix * viewMatrix * vec4(pos.x, -pos.y, 10.0, 1.0);
    }`;

  const SPIRAL_VS = `
    attribute float aS, aSide;
    attribute vec4 iData;
    uniform vec2 uC, uDir;       // exit point, outgoing direction
    uniform float uFx;
    uniform float uTime, uLvl, uPx;
    varying float vA, vSide, vFam;
    vec2 spiral(float tau, float seed, float side) {
      float R0 = (50.0 + 62.0 * fract(seed * 3.7)) * uFx;
      float base = atan(-uDir.y, -uDir.x) + (fract(seed * 5.31) - 0.5) * 2.6;   // gathers from behind the exit
      float ang = base + side * (1.0 - tau) * 2.4;
      return uC + vec2(cos(ang), sin(ang)) * R0 * pow(1.0 - tau, 1.4);
    }
    void main() {
      float seed = iData.x, spd = iData.y, side = iData.z;
      float tau0 = fract(seed * 7.13 + uTime * (0.5 + 0.35 * spd));
      float tau = tau0 - aS * 0.11;
      float vis = step(0.0, tau);
      tau = clamp(tau, 0.0, 0.999);
      vec2 p = spiral(tau, seed, side);
      vec2 t = normalize(spiral(min(tau + 0.01, 0.999), seed, side) - p + 1e-5), nrm = vec2(-t.y, t.x);
      float w = max(1.0 * (1.0 - aS * 0.65) * uFx, uPx * 0.9);
      vec2 pos = p + nrm * aSide * w;
      vA = vis * pow(1.0 - aS, 1.4) * uLvl * smoothstep(0.0, 0.2, tau0) * (0.7 + 1.1 * tau0) * 1.4;
      vSide = aSide; vFam = 1.0;
      gl_Position = projectionMatrix * viewMatrix * vec4(pos.x, -pos.y, 10.0, 1.0);
    }`;

  const TRAIL_FS = `
    uniform vec3 uCyan;
    varying float vA, vSide, vFam;
    void main() {
      float a = vA * (1.0 - vSide * vSide);
      vec3 c = mix(uCyan, vec3(0.88, 0.98, 1.0), vFam < 0.5 ? 0.75 : vFam < 1.5 ? 0.45 : 0.9);
      gl_FragColor = vec4(c * a, a);
    }`;

  // arrival flare (kind 0) and build-up core (kind 1)
  const POINTFX_FS = `
    uniform vec2 uC;
    uniform float uFx;
    uniform float uT, uLvl, uKind, uTime;
    uniform vec3 uCyan;
    varying vec2 vP;
    void main() {
      vec2 d = (vP - uC) / uFx; float r = length(d);
      vec3 ice = vec3(0.88, 0.98, 1.0), col;
      if (uKind < 0.5) {
        float env = smoothstep(0.0, 0.12, uT) * exp(-max(uT - 0.12, 0.0) * 3.0);
        float core = exp(-pow(r / 7.0, 2.0)) * 4.6 + exp(-r / 22.0) * 0.9;
        float streak = exp(-pow(d.y / 1.1, 2.0)) * exp(-abs(d.x) / 70.0);   // anamorphic silver streak
        float R = 8.0 + 95.0 * (1.0 - exp(-uT * 2.6));
        float ring = exp(-pow((r - R) / 3.0, 2.0)) * exp(-uT * 2.0) * smoothstep(0.0, 0.1, uT) * 2.3;
        col = (mix(uCyan, ice, 0.7) * core + vec3(0.92, 0.96, 1.0) * streak * 1.15) * env + mix(uCyan, ice, 0.4) * ring * 0.9;
      } else {
        float l = uLvl, pulse = 0.85 + 0.15 * sin(uTime * 14.0);
        float core = exp(-pow(r / (3.0 + 5.0 * l), 2.0)) * 2.4 * l * pulse + exp(-r / (10.0 + 14.0 * l)) * 0.4 * l;
        float rings = 0.0;
        for (int k = 0; k < 3; k++) {
          float rr = mod(40.0 - uTime * 36.0 + float(k) * 13.33, 40.0);
          rings += exp(-pow((r - rr) / 1.3, 2.0)) * (1.0 - rr / 40.0);
        }
        col = mix(uCyan, ice, 0.6) * core + mix(uCyan, ice, 0.3) * rings * l * 0.55;
      }
      gl_FragColor = vec4(col, max(col.r, max(col.g, col.b)));
    }`;

  function trailGeometry(K, instances) {
    const g = new THREE.InstancedBufferGeometry();
    const s = [], side = [], idx = [];
    for (let i = 0; i <= K; i++) {
      s.push(i / K, i / K); side.push(-1, 1);
      if (i) { const k = (i - 1) * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
    }
    g.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(s.length * 3), 3));
    g.setAttribute('aS', new THREE.Float32BufferAttribute(s, 1));
    g.setAttribute('aSide', new THREE.Float32BufferAttribute(side, 1));
    g.setIndex(idx);
    g.setAttribute('iData', new THREE.InstancedBufferAttribute(new Float32Array(instances.flat()), 4));
    g.instanceCount = instances.length;
    return g;
  }

  // =====================================================================
  function attach(hub, modeKey) {
    if (!supported()) return null;
    const MODE = MODES[modeKey] || MODES.a;
    const C = hub.fxContext();
    const { svg, container, nodes, edges } = C;
    if (!C.width || !C.sheet) return null;
    const W = C.width, H = C.height;
    const nodeIds = Object.keys(nodes).slice(0, MAXN);
    const nodeIndex = Object.fromEntries(nodeIds.map((id, i) => [id, i]));
    const defines = { MODE: MODE.id };

    let renderer;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'high-performance' });
    } catch (e) { return null; }
    renderer.outputColorSpace = THREE.LinearSRGBColorSpace;   // shaders work directly in CSS (sRGB) colour values
    renderer.setClearColor(0x000000, 0);
    renderer.autoClear = false;
    const cv = renderer.domElement;
    cv.className = 'gl-canvas';
    cv.setAttribute('aria-hidden', 'true');
    container.insertBefore(cv, container.firstChild);
    container.classList.add('pv--gl');
    container.dataset.gl = modeKey;

    const camera = new THREE.OrthographicCamera(0, W, 0, -H, 0.1, 2000);
    camera.position.set(0, 0, 1000);   // looking straight down -Z: zero tilt, zero rotation

    const PM = { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneMinusSrcAlphaFactor };
    const ADD = { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.OneFactor };
    const OPAQUE = { depthTest: false, depthWrite: false, blending: THREE.NoBlending };
    const CYAN = new THREE.Vector3(0, 184 / 255, 212 / 255);
    const TINT = new THREE.Vector3(0.62, 0.93, 0.98);
    const v4s = n => Array.from({ length: n }, () => new THREE.Vector4());
    const KEY = new THREE.Vector3(...MODE.key).normalize();
    const time = { value: 0 };

    // ---------- scene look: page gradient, grid, sheet, extra fills (defaults = unified map) ----------
    const LOOK = Object.assign({
      bg: { rx: 1100, ry: 760, cx: 0.5, cy: 0.42, c0: [245, 247, 249], c1: [229, 233, 237], c2: [214, 219, 225], stop: 0.58 },
      grid: { pitch: 40, width: 0.3, alpha: 0.55, color: [205, 212, 218] },
      sheet: { x: 16, y: 10, w: W - 32, h: H - 20, r: 14, fill: 0.58, stroke: 0.95, strokeW: 1.2 },
      rects: [], laneTint: 0.055
    }, C.look || {});
    // Mode D theme: Silver Blue Industrial — light diagram sheet on a silver blue-gray metallic surround
    // (#8FAAB7 → #B5CAD4) with engraved frame lines, corner hexagons and thin cyan illumination outside the sheet.
    if (MODE.id === 4) {
      LOOK.bg = Object.assign({}, LOOK.bg, { c0: [181, 202, 212], c1: [163, 187, 198], c2: [143, 170, 183] });
      LOOK.sheet = Object.assign({}, LOOK.sheet, { fill: 0.8 });
    }
    const c3v = a => new THREE.Vector3(a[0] / 255, a[1] / 255, a[2] / 255);
    const DPU = Math.min(DPU_MAX, 2600 / (W + 80));
    const FX = W / 1600;   // effect scale: identical on-screen size of every effect on every diagram

    // ---------- shared schema geometry (packed into data textures each frame) ----------
    const lanes = (C.lanes || []).slice(0, MAXL);
    const NODE = v4s(MAXN), NODEB = v4s(MAXN), NODEFX = v4s(MAXN).map(v => v.set(0, -1, 0, 0));
    const SEG = v4s(MAXS), SEGB = v4s(MAXS), EDGEACT = v4s(MAXE);
    const dataTex = (w, h) => { const t = new THREE.DataTexture(new Float32Array(w * h * 4), w, h, THREE.RGBAFormat, THREE.FloatType); t.needsUpdate = true; return t; };
    const tNode = dataTex(MAXN, 3), tSeg = dataTex(MAXS, 2), tEdge = dataTex(MAXE, 1);
    function packNodes() {
      const d = tNode.image.data;
      for (let i = 0; i < nodeIds.length; i++) { NODE[i].toArray(d, i * 4); NODEB[i].toArray(d, (MAXN + i) * 4); NODEFX[i].toArray(d, (2 * MAXN + i) * 4); }
      tNode.needsUpdate = true;
    }
    function packEdges() {
      const d = tEdge.image.data;
      for (let k = 0; k < Math.min(MAXE, EDGEACT.length); k++) EDGEACT[k].toArray(d, k * 4);
      tEdge.needsUpdate = true;
    }
    const geo = {
      tNode: { value: tNode }, uNodeCount: { value: nodeIds.length },
      uLane: { value: v4s(MAXL).map((v, i) => lanes[i] ? v.set(lanes[i].x, lanes[i].y, lanes[i].w, lanes[i].h) : v) },
      uLaneCount: { value: lanes.length },
      tSeg: { value: tSeg }, uSegCount: { value: 0 },
      uSheet: { value: new THREE.Vector4(LOOK.sheet.x, LOOK.sheet.y, LOOK.sheet.w, LOOK.sheet.h) }, uSheetA: { value: 0 }, uSheetR: { value: LOOK.sheet.r }
    };
    // 3D cards (Mode D): one depth per card from the shared layout, clear of other cards, edge labels,
    // the title/header block and every connector that does not attach to the card
    const isExt = id => nodes[id].kind === 'ext';
    const cubeK = MODE.id === 4 && PV.cards3d ? PV.cards3d.layout(
      nodeIds.filter(id => !isExt(id)).map(id => ({ id, x: nodes[id].x, y: nodes[id].y, w: nodes[id].w, h: nodes[id].h })),
      { diagramW: W, obstacles: (C.labels || []).concat(C.obstacles || [{ x: 0, y: 0, w: W, h: 178 }], nodeIds.filter(isExt).map(id => ({ x: nodes[id].x, y: nodes[id].y, w: nodes[id].w, h: nodes[id].h }))),
        segments: Object.values(edges).flatMap(e => {
          const n = Math.max(2, Math.ceil(e.len / 6)), pts = Array.from({ length: n + 1 }, (_, i) => e.at(i / n));
          return pts.slice(1).map((b, i) => ({ a: pts[i], b, from: e.from, to: e.to }));
        }) }) : {};
    nodeIds.forEach((id, i) => {
      const n = nodes[id];
      NODE[i].set(n.x, n.y, n.w, n.h);
      NODEB[i].set(n.r, MODE.id === 4 ? cubeK[id] || 0 : 0, 0, n.kind === 'ext' ? 2 : n.kind === 'step' ? 1 : 0);   // y: 3D card depth (0 = flat)
    });
    const edgeList = Object.entries(edges).slice(0, MAXE);
    // connector paths → simplified polyline segments with arc length
    let segN = 0;
    edgeList.forEach(([, e], k) => {
      const pts = [];
      const n = Math.max(2, Math.ceil(e.len / 2));
      for (let i = 0; i <= n; i++) pts.push(e.at(i / n));
      let a = 0, arc = 0;
      while (a < pts.length - 1 && segN < MAXS) {
        let b = a + 1;
        while (b + 1 < pts.length) {
          const [ax, ay] = pts[a], [cx, cy] = pts[b + 1];
          const lx = cx - ax, ly = cy - ay, ll = Math.hypot(lx, ly) || 1;
          let ok = true;
          for (let m = a + 1; m <= b; m++) if (Math.abs((pts[m][0] - ax) * ly - (pts[m][1] - ay) * lx) / ll > 0.25) { ok = false; break; }
          if (!ok) break;
          b++;
        }
        const len = Math.hypot(pts[b][0] - pts[a][0], pts[b][1] - pts[a][1]);
        SEG[segN].set(pts[a][0], pts[a][1], pts[b][0], pts[b][1]);
        SEGB[segN].set(k, arc, len, 0);
        arc += len; segN++; a = b;
      }
    });
    geo.uSegCount.value = segN;
    { const d = tSeg.image.data; for (let i = 0; i < segN; i++) { SEG[i].toArray(d, i * 4); SEGB[i].toArray(d, (MAXS + i) * 4); } tSeg.needsUpdate = true; }
    packNodes();

    // ---------- heightfield bake (procedural geometry + shadows + AO) ----------
    const dom = new THREE.Vector4(-40, -40, W + 80, H + 80);
    const TW = Math.round(dom.z * DPU), TH = Math.round(dom.w * DPU);
    const rtH = new THREE.WebGLRenderTarget(TW, TH, { format: THREE.RedFormat, type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const rtAO = new THREE.WebGLRenderTarget(TW, TH, { format: THREE.RGFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    // nearest-connector field: baked once (connectors never move), read per pixel instead of searching every segment
    const rtF = new THREE.WebGLRenderTarget(Math.round(dom.z * DPU * 0.5), Math.round(dom.w * DPU * 0.5), { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const quadScene = new THREE.Scene();
    const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    quad.frustumCulled = false;
    quadScene.add(quad);
    const heightMat = new THREE.ShaderMaterial(Object.assign({ defines, uniforms: Object.assign({ uDom: { value: dom } }, geo), vertexShader: QUAD_VS, fragmentShader: HEIGHT_FS }, OPAQUE));
    const aoMat = new THREE.ShaderMaterial(Object.assign({ uniforms: { tH: { value: rtH.texture }, uDom: { value: dom }, uKeyL: { value: KEY } }, vertexShader: QUAD_VS, fragmentShader: AO_FS }, OPAQUE));
    // While cards are still appearing the geometry is re-baked often, so it uses a light
    // third-resolution set; one full-resolution bake follows once everything is visible.
    const LO = 3;
    const rtHl = new THREE.WebGLRenderTarget(Math.round(TW / LO), Math.round(TH / LO), { format: THREE.RedFormat, type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const rtAOl = new THREE.WebGLRenderTarget(Math.round(TW / LO), Math.round(TH / LO), { format: THREE.RGFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const fieldMat = new THREE.ShaderMaterial(Object.assign({ uniforms: Object.assign({ uDomF: { value: dom } }, geo), vertexShader: QUAD_VS, fragmentShader: FIELD_FS }, OPAQUE));
    quad.material = fieldMat; renderer.setRenderTarget(rtF); renderer.render(quadScene, quadCam);
    function bake(lo) {
      const h = lo ? rtHl : rtH, a = lo ? rtAOl : rtAO;
      quad.material = heightMat; renderer.setRenderTarget(h); renderer.render(quadScene, quadCam);
      aoMat.uniforms.tH.value = h.texture;
      quad.material = aoMat; renderer.setRenderTarget(a); renderer.render(quadScene, quadCam);
      if (surfU) { surfU.tH.value = h.texture; surfU.tAO.value = a.texture; surfU.uTexel.value = (lo ? LO : 1) / DPU; }
    }

    // ---------- surface ----------
    const sceneS = new THREE.Scene();
    const surfU = Object.assign({
      tH: { value: rtH.texture }, tAO: { value: rtAO.texture }, uDom: { value: dom },
      uPx: { value: 1 }, uDpr: { value: 1 }, uTime: time, uTexel: { value: 1 / DPU }, uCss: { value: new THREE.Vector2(1, 1) },
      uKeyL: { value: KEY }, uArea: { value: v4s(2) }, uAreaB: { value: v4s(2) }, uPoint: { value: new THREE.Vector4() },
      tEdge: { value: tEdge }, tField: { value: rtF.texture }, uDomF: { value: dom },
      uActRect: { value: new THREE.Vector4() }, uActB: { value: new THREE.Vector2(10, -1) },
      uActDur: { value: MODE.actDur }, uCyan: { value: CYAN }, uTint: { value: TINT },
      uBuild: { value: new THREE.Vector4() }, uShockT: { value: -1 },
      uLaneOn: { value: new Array(MAXL).fill(0) }, uLaneTint: { value: LOOK.laneTint },
      uBgG: { value: new THREE.Vector4(LOOK.bg.rx, LOOK.bg.ry, LOOK.bg.cx, LOOK.bg.cy) },
      uBgC0: { value: c3v(LOOK.bg.c0) }, uBgC1: { value: c3v(LOOK.bg.c1) }, uBgC2: { value: c3v(LOOK.bg.c2) }, uBgStop: { value: LOOK.bg.stop },
      uGrid: { value: new THREE.Vector4(LOOK.grid.pitch, LOOK.grid.width, LOOK.grid.alpha, 0) }, uGridC: { value: c3v(LOOK.grid.color) },
      uSheetL: { value: new THREE.Vector3(LOOK.sheet.fill, LOOK.sheet.stroke, LOOK.sheet.strokeW / 2) },
      uBgRect: { value: v4s(MAXB).map((v, i) => { const r = LOOK.rects[i]; return r ? v.set(r.x, r.y, r.w, r.h) : v; }) },
      uBgCol: { value: v4s(MAXB).map((v, i) => { const r = LOOK.rects[i]; return r ? v.set(r.rgba[0], r.rgba[1], r.rgba[2], r.rgba[3]) : v; }) },
      uBgRad: { value: Array.from({ length: MAXB }, (_, i) => (LOOK.rects[i] || {}).r || 0) }, uBgCount: { value: Math.min(MAXB, LOOK.rects.length) }, uDecor: { value: MODE.id === 4 ? 1 : 0 },
      uRipRect: { value: v4s(10) }, uRipB: { value: v4s(10) }, uRipCount: { value: 0 }, uFlow: { value: new THREE.Vector2(1, 0) }
    }, geo);
    const pad = 2000;
    const surface = new THREE.Mesh(new THREE.PlaneGeometry(W + pad * 2, H + pad * 2),
      new THREE.ShaderMaterial(Object.assign({ defines, uniforms: surfU, vertexShader: WORLD_VS, fragmentShader: SURFACE_FS }, OPAQUE)));
    surface.position.set(W / 2, -H / 2, 0);
    surface.renderOrder = 0;
    sceneS.add(surface);

    // ---------- energy ribbons ----------
    const sceneE = new THREE.Scene();
    function ribbon(e) {
      const n = Math.max(2, Math.ceil(e.len / 2));
      const pos = [], uv = [], idx = [];
      const pt = s => e.at(clamp01(s / e.len));
      const tan = s => {
        const a = pt(Math.max(0, s - 1.5)), b = pt(Math.min(e.len, s + 1.5));
        const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
        return [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
      };
      const ss = [-HW];
      for (let i = 0; i <= n; i++) ss.push((e.len * i) / n);
      ss.push(e.len + HW);
      ss.forEach((s, i) => {
        const sc = Math.max(0, Math.min(e.len, s));
        const [tx, ty] = tan(sc);
        let [x, y] = pt(sc);
        x += tx * (s - sc); y += ty * (s - sc);
        const nx = -ty * HW, ny = tx * HW;
        pos.push(x + nx, -(y + ny), 10, x - nx, -(y - ny), 10);
        uv.push(s, 1, s, -1);
        if (i) { const k = (i - 1) * 2; idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2); }
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('aUV', new THREE.Float32BufferAttribute(uv, 2));
      g.setIndex(idx);
      return g;
    }
    const helixOff = new THREE.Vector2(-KEY.x / KEY.z * 10, -KEY.y / KEY.z * 10);
    const E = edgeList.map(([id, e]) => {
      const g = ribbon(e);
      const base = () => ({ uLen: { value: e.len }, uHW: { value: HW }, uTime: time, uCyan: { value: CYAN }, uOff: { value: new THREE.Vector2() },
        uAmb: { value: 0 }, uHead: { value: 0 }, uAct: { value: 0 }, uFlare: { value: 0 }, uFlareR: { value: 4 } });
      const ambU = Object.assign(base(), { uPass: { value: 0 }, uComp: { value: new THREE.Vector2() } });
      const actU = Object.assign(base(), { uPass: { value: 1 }, uComp: { value: new THREE.Vector2() } });
      const amb = new THREE.Mesh(g, new THREE.ShaderMaterial(Object.assign({ defines, uniforms: ambU, vertexShader: RIBBON_VS, fragmentShader: RIBBON_FS }, PM)));
      amb.renderOrder = 2;
      const act = new THREE.Mesh(g, new THREE.ShaderMaterial(Object.assign({ defines, uniforms: actU, vertexShader: RIBBON_VS, fragmentShader: RIBBON_FS }, ADD)));
      sceneS.add(amb);
      sceneE.add(act);
      let shU = null;
      if (MODE.id === 3) {
        shU = { uLen: { value: e.len }, uHW: { value: HW }, uTime: time, uA: { value: 0 }, uOff: { value: helixOff } };
        const sh = new THREE.Mesh(g, new THREE.ShaderMaterial(Object.assign({ uniforms: shU, vertexShader: RIBBON_VS, fragmentShader: RIBBON_SHADOW_FS }, PM)));
        sh.renderOrder = 1;
        sceneS.add(sh);
      }
      return { id, e, g, ambU, actU, shU, act, act_v: 0, head: 0, flareT: -1 };
    });
    const edgeById = Object.fromEntries(E.map(x => [x.id, x]));

    // ---------- activation burst ----------
    const actU = { uRect: { value: new THREE.Vector4() }, uRad: { value: 10 }, uT: { value: 99 }, uSweep: { value: -1 }, uDur: { value: MODE.actDur }, uFx: { value: FX },
      uI: { value: 0 }, uTime: time, uCyan: { value: CYAN } };
    const actMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
      new THREE.ShaderMaterial(Object.assign({ defines, uniforms: actU, vertexShader: WORLD_VS, fragmentShader: ACT_FS }, ADD)));
    actMesh.visible = false;
    sceneE.add(actMesh);
    const actU2 = Object.fromEntries(Object.entries(actU).map(([k, v]) => [k, k === 'uTime' || k === 'uCyan' ? v : { value: v.value && v.value.clone ? v.value.clone() : v.value }]));
    const actMesh2 = new THREE.Mesh(new THREE.PlaneGeometry(1, 1),
      new THREE.ShaderMaterial(Object.assign({ defines, uniforms: actU2, vertexShader: WORLD_VS, fragmentShader: ACT_FS }, ADD)));
    actMesh2.visible = false;
    sceneE.add(actMesh2);

    // ---------- Mode D: particle stream, build-up spiral, flare, build core ----------
    const CIN = MODE.id === 4;
    let cine = null;
    if (CIN) {
      const S = 256;
      const pathData = new Float32Array(S * 4 * edgeList.length);
      edgeList.forEach(([, e], row) => {
        for (let i = 0; i < S; i++) { const [x, y] = e.at(i / (S - 1)); pathData.set([x, y, 0, 1], (row * S + i) * 4); }
      });
      const tPath = new THREE.DataTexture(pathData, S, edgeList.length, THREE.RGBAFormat, THREE.FloatType);
      tPath.needsUpdate = true;
      const rnd = (() => { let s = 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
      const inst = [];
      for (let i = 0; i < 460; i++) inst.push([rnd(), 0.8 + rnd() * 0.45, rnd() * 2 - 1, 0]);          // dense core stream
      for (let i = 0; i < 300; i++) inst.push([rnd(), 0.8 + rnd() * 0.4, i % 2 ? 1 : -1, 1]);           // helical filaments
      for (let i = 0; i < 140; i++) inst.push([rnd(), 0.7 + rnd() * 0.5, rnd() > 0.5 ? 1 : -1, 2]);      // outer sparks
      const streamU = { tPath: { value: tPath }, uRow: { value: 0 }, uLen: { value: 1 }, uTime: time, uHead: { value: -99 }, uTail: { value: -99 },
        uI: { value: 0 }, uPx: { value: 1 }, uExt: { value: CINE.ext * FX }, uFlowK: { value: MODE.flowK || 1 }, uFx: { value: FX }, uCyan: { value: CYAN } };
      const stream = new THREE.Mesh(trailGeometry(14, inst), new THREE.ShaderMaterial(Object.assign({ uniforms: streamU, vertexShader: STREAM_VS, fragmentShader: TRAIL_FS, side: THREE.DoubleSide }, ADD)));
      stream.frustumCulled = false; stream.visible = false;
      const spInst = [];
      for (let i = 0; i < 380; i++) spInst.push([rnd(), rnd(), rnd() > 0.5 ? 1 : -1, 1]);
      const spiralU = { uC: { value: new THREE.Vector2() }, uDir: { value: new THREE.Vector2(1, 0) }, uTime: time, uLvl: { value: 0 }, uPx: { value: 1 }, uFx: { value: FX }, uCyan: { value: CYAN } };
      const spiral = new THREE.Mesh(trailGeometry(8, spInst), new THREE.ShaderMaterial(Object.assign({ uniforms: spiralU, vertexShader: SPIRAL_VS, fragmentShader: TRAIL_FS, side: THREE.DoubleSide }, ADD)));
      spiral.frustumCulled = false; spiral.visible = false;
      const pfx = kind => {
        const u = { uC: { value: new THREE.Vector2() }, uT: { value: 0 }, uLvl: { value: 0 }, uKind: { value: kind }, uTime: time, uFx: { value: FX }, uCyan: { value: CYAN } };
        const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial(Object.assign({ uniforms: u, vertexShader: WORLD_VS, fragmentShader: POINTFX_FS }, ADD)));
        m.scale.set((kind ? 180 : 360) * FX, (kind ? 180 : 240) * FX, 1); m.visible = false;
        return { m, u };
      };
      const flare = pfx(0), core = pfx(1), dstCore = pfx(1);
      // energy accumulating at the destination's entry while the stream arrives
      const dstU = { uC: { value: new THREE.Vector2() }, uDir: { value: new THREE.Vector2(1, 0) }, uTime: time, uLvl: { value: 0 }, uPx: { value: 1 }, uFx: { value: FX }, uCyan: { value: CYAN } };
      const dstSpiral = new THREE.Mesh(spiral.geometry, new THREE.ShaderMaterial(Object.assign({ uniforms: dstU, vertexShader: SPIRAL_VS, fragmentShader: TRAIL_FS, side: THREE.DoubleSide }, ADD)));
      dstSpiral.frustumCulled = false; dstSpiral.visible = false;
      sceneE.add(stream, spiral, flare.m, core.m, dstCore.m, dstSpiral);
      const stepIds = nodeIds.filter(id => nodes[id].kind === 'step');
      cine = { tPath, stream, streamU, spiral, spiralU, flare, core, dstCore, dstSpiral, dstU,
        build: null,     // { node, edge, t0, lvl, released }
        flow: null,      // { x, p, ended, drain }
        arrival: null,   // { x, y, t }
        dst: null,       // { x, y, dx, dy, lvl }
        rel: deriveRelations(nodes, lanes, C.groups || {}),
        ripples: [],     // { idx, age, amp, scale }
        pending: [],     // relation pulses waiting for the wavefront: { idx, at, w }
        pulse: {},       // nodeIdx -> { t, w }
        path: [],        // walkthrough path since the last reset: { kind: 'node'|'edge', ref }
        comp: null,      // completion sequence
        lastStep: stepIds.filter(id => nodes[id].data && nodes[id].data.order).sort((a, b) => nodes[a].data.order - nodes[b].data.order).pop() };
    }

    // ---------- post: bloom on the energy buffer only ----------
    const RT = () => new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const rtS = new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
    const rtE = RT();
    const bloomRT = [RT(), RT(), RT(), RT(), RT(), RT()];   // pairs at 1/2, 1/4, 1/8
    const blurU = { tIn: { value: null }, uDir: { value: new THREE.Vector2() } };
    const blurMat = new THREE.ShaderMaterial(Object.assign({ uniforms: blurU, vertexShader: QUAD_VS, fragmentShader: BLUR_FS }, OPAQUE));
    const compU = {
      tS: { value: rtS.texture }, tE: { value: rtE.texture },
      tB1: { value: bloomRT[1].texture }, tB2: { value: bloomRT[3].texture }, tB3: { value: bloomRT[5].texture },
      uBloom: { value: MODE.id === 4 ? 2.16 : 1.2 }, uPx: { value: 1 }, uEnergy: { value: 0 }, uView: { value: new THREE.Vector4() },   // D: 1.8× selective bloom
      tNode: geo.tNode, uNodeCount: geo.uNodeCount,
      uShockRect: { value: new THREE.Vector4() }, uShock: { value: new THREE.Vector3(10, 1, MODE.id >= 3 ? 1 : 0) },
      uShockRect2: { value: new THREE.Vector4() }, uShock2: { value: new THREE.Vector3(10, 1, MODE.id === 4 ? 1 : 0) },
      uMaskE: { value: MODE.id === 4 ? 0 : 1 }, uFx: { value: FX }
    };
    const compMat = new THREE.ShaderMaterial(Object.assign({ uniforms: compU, vertexShader: QUAD_VS, fragmentShader: COMPOSITE_FS }, OPAQUE));

    let bw = 0, bh = 0;
    function resize() {
      const cw = container.clientWidth, ch = container.clientHeight;
      if (!cw || !ch) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      renderer.setPixelRatio(dpr);
      renderer.setSize(cw, ch, false);
      const v = renderer.getDrawingBufferSize(new THREE.Vector2());
      bw = v.x; bh = v.y;
      surfU.uDpr.value = bw / cw;
      surfU.uCss.value.set(cw, ch);
      rtS.setSize(bw, bh); rtE.setSize(bw, bh);
      [2, 2, 4, 4, 8, 8].forEach((d, i) => bloomRT[i].setSize(Math.max(1, Math.round(bw / d)), Math.max(1, Math.round(bh / d))));
    }
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    resize();

    // ---------- playback state (driven by hub events) ----------
    let playing = true, clock = 0, last = performance.now(), raf = 0;
    let started = false, startedAt = 0, ambient = 0;
    const glow = {};          // nodeId -> { v, target }
    let travel = null;        // { id, p, ended }
    let act = null;           // { idx, t }
    let prevAct = null;       // D: the previous activation keeps fading while the next one runs

    function onActivate(id) {
      if (!started) { started = true; startedAt = clock; }
      for (const k in glow) if (k !== id) glow[k].target = 0;
      (glow[id] = glow[id] || { v: 0 }).target = 1;
      if (nodeIndex[id] != null) { if (act && act.idx !== nodeIndex[id]) prevAct = act; act = { idx: nodeIndex[id], t: 0 }; }
      if (cine && nodeIndex[id] != null) {
        const i = nodeIndex[id];
        cine.path.push({ kind: 'node', ref: i });
        // main ripple (in step with the shockwave), then each related block lights up the moment the front reaches it
        cine.ripples.push({ idx: i, age: -CINE.shockDelay, amp: 1, scale: FX });
        const A = nodes[id], rel = cine.rel[id] || {};
        Object.keys(rel).forEach(rid => {
          if (nodeIndex[rid] == null) return;
          const B = nodes[rid];
          const dx = Math.max(0, A.x - (B.x + B.w), B.x - (A.x + A.w)), dy = Math.max(0, A.y - (B.y + B.h), B.y - (A.y + A.h));
          const d = Math.hypot(dx, dy);
          const reach = d < 320 ? 1.6 * (1 - Math.cbrt(1 - Math.max(0, d - 4) / 320)) : 1.6 + (d - 320) / 120;
          cine.pending.push({ idx: nodeIndex[rid], at: clock + CINE.shockDelay + reach, w: rel[rid].w });
        });
      }
    }
    function onTravel(id, p, phase) {
      if (!started) { started = true; startedAt = clock; }
      const x = edgeById[id];
      if (!x) return;
      if (phase === 'start') {
        travel = { id, p: 0, ended: false }; x.act_v = 1; x.head = 0;
        if (cine) {
          if (cine.build) cine.build.released = true;
          cine.flow = { x, p: 0, ended: false, drain: 0 };
          cine.path.push({ kind: 'edge', ref: x });
          const [ex, ey] = x.e.at(1), [px, py] = x.e.at(Math.max(0, 1 - 4 / x.e.len));
          const dl = Math.hypot(ex - px, ey - py) || 1;
          cine.dst = { x: ex, y: ey, dx: (ex - px) / dl, dy: (ey - py) / dl, lvl: 0 };
        }
      } else if (travel && travel.id === id) {
        travel.p = p; x.head = p * x.e.len;
        if (phase === 'end') {
          travel.ended = true; x.flareT = 0;
          if (cine) {
            if (cine.flow && cine.flow.x === x) cine.flow.ended = true;
            const [ax, ay] = x.e.at(1);
            cine.arrival = { x: ax, y: ay, t: 0 };
          }
        }
      }
    }
    // D: the tour announces how long a node stays active and what follows → schedule the build-up
    function onDwell(id, dur, next, hold) {
      if (!cine || nodeIndex[id] == null) return;
      // reaching the last process step closes the workflow: hold a little longer for the completion sweep
      const completes = ((hold && hold.complete) || id === cine.lastStep) && cine.path.some(s => s.kind === 'edge');
      let extra = 0;
      if (completes) {
        extra = Math.max(0, CINE.compDelay + CINE.compSweep + CINE.compStay - dur);   // the sweep finishes before the walkthrough moves on
        if (hold) hold.extra = extra;
        let pos = 0;
        const seq = cine.path.map(s => { const len = s.kind === 'edge' ? s.ref.e.len : 40; const it = Object.assign({ start: pos, len }, s); pos += len; return it; });
        cine.comp = { t: -CINE.compDelay, seq, total: pos, rippled: false };
      }
      const total = dur + extra, bd = Math.min(CINE.build, total * 0.75);   // build-up fits the dwell
      cine.build = next && edgeById[next]
        ? { node: nodeIndex[id], edge: edgeById[next], dur: bd, t0: clock + Math.max(0.05, total - bd), lvl: 0, released: false }
        : null;
    }
    function onClear() {
      for (const k in glow) glow[k].target = 0;
      if (cine) cine.path = [];   // the completion sweep (if running) keeps its own copy and fades out on its own
    }
    function onPlaying(on) { playing = on; }
    let speed = hub.getSpeed ? hub.getSpeed() : 1;   // effects run on the walkthrough clock
    function onSpeed(s) { speed = s; }
    hub.on('activate', onActivate);
    hub.on('travel', onTravel);
    hub.on('clear', onClear);
    hub.on('playing', onPlaying);
    hub.on('dwell', onDwell);
    hub.on('speed', onSpeed);
    if (CIN && hub.setPace) hub.setPace(MODE.pace, MODE.travelPace);
    // attached mid-tour (mode switch): pick up the card that is active right now
    const curActive = C.activeNode ? C.activeNode() : null;
    if (curActive && nodeIndex[curActive] != null) { glow[curActive] = { v: 1, target: 1 }; }

    // Follow the SVG intro reveal: the geometry rises with its cards.
    let revealDone = false, bakeKey = '', bakeSkip = 0;
    function syncReveal() {
      const op = el => (!el ? 1 : parseFloat(getComputedStyle(el).opacity) || 0);
      geo.uSheetA.value = op(C.sheet);
      let all = geo.uSheetA.value > 0.999;
      nodeIds.forEach((id, i) => { const v = op(nodes[id].inner); NODEB[i].z = v; all = all && v > 0.999; });
      if (all && !started) { started = true; startedAt = clock; }
      return all;
    }
    function rebakeIfNeeded() {
      const k = NODEB.slice(0, nodeIds.length).map(v => v.z.toFixed(2)).join(',');
      if (k !== bakeKey && bakeSkip-- <= 0) { bakeKey = k; bakeSkip = 2; bake(true); }
    }

    // ---------- frame ----------
    function frame(now) {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - last) / 1000); last = now;
      if (container.style.visibility === 'hidden' || !bw) return;
      const reduced = C.reduced();
      const adt = playing ? dt * speed : 0;
      if (!reduced) clock += adt;
      time.value = clock;
      if (!revealDone) { revealDone = syncReveal(); if (revealDone) bake(false); else rebakeIfNeeded(); }

      // camera = SVG viewBox (xMidYMid meet) → identical X/Y mapping
      const vb = svg.viewBox.baseVal;
      const cw = container.clientWidth, ch = container.clientHeight;
      const s = Math.min(cw / vb.width, ch / vb.height);
      const vw = cw / s, vh = ch / s;
      const left = vb.x + vb.width / 2 - vw / 2, top = vb.y + vb.height / 2 - vh / 2;
      if (camera.left !== left || camera.right !== left + vw || camera.top !== -top || camera.bottom !== -(top + vh)) {
        camera.left = left; camera.right = left + vw; camera.top = -top; camera.bottom = -(top + vh);
        camera.updateProjectionMatrix();
      }
      const upx = vw / bw;
      surfU.uPx.value = upx; compU.uPx.value = upx;
      compU.uView.value.set(left, top, vw, vh);

      // card lights: smooth hand-over between the active card and the previous one
      for (const id in glow) { const g = glow[id]; g.v += (g.target - g.v) * clamp01((reduced ? 8 : 1) * dt * (g.target > g.v ? 1.5 : 1.0)); }
      const lit = Object.entries(glow).filter(([, g]) => g.v > 0.002).sort((a, b) => b[1].v - a[1].v).slice(0, 2);
      for (let j = 0; j < 2; j++) {
        const A = surfU.uArea.value[j], AB = surfU.uAreaB.value[j];
        if (!lit[j] || nodeIndex[lit[j][0]] == null) { AB.z = 0; continue; }
        const n = nodes[lit[j][0]];
        A.set(n.x, n.y, n.w, n.h);
        AB.set(n.r, MODE.lightZ, lit[j][1].v, MODE.id === 1 ? 7.6 + 9 : 0);
      }

      // activation timeline
      if (act && !reduced) {
        act.t += adt;
        const n = NODE[act.idx], r = NODEB[act.idx].x;
        surfU.uActRect.value.copy(n); surfU.uActB.value.set(r, act.t);
        const st = CIN ? act.t - CINE.shockDelay : act.t;   // D: the shockwave follows the arrival flare
        actU.uRect.value.copy(n); actU.uRad.value = r; actU.uT.value = st;
        actU.uSweep.value = CIN && act.t < CINE.sweepDur ? act.t / CINE.sweepDur : -1;
        const g = glow[nodeIds[act.idx]];
        actU.uI.value = g ? g.v : 0;
        const m = 360 * FX;
        actMesh.position.set(n.x + n.z / 2, -(n.y + n.w / 2), 10);
        actMesh.scale.set(n.z + m * 2, n.w + m * 2, 1);
        actMesh.visible = CIN ? st < MODE.actDur : actU.uI.value > 0.01 || act.t < MODE.actDur;
        compU.uShockRect.value.copy(n); compU.uShock.value.x = r; compU.uShock.value.y = st < 0 ? 1 : Math.min(1, st / MODE.actDur);
        surfU.uShockT.value = CIN && st >= 0 && st < CINE.shockDur ? st : -1;
      } else { surfU.uActB.value.y = -1; actMesh.visible = false; compU.uShock.value.y = 1; surfU.uShockT.value = -1; }
      if (CIN && prevAct && !reduced && prevAct.t < MODE.actDur + 1) {
        prevAct.t += adt;
        const n = NODE[prevAct.idx], r = NODEB[prevAct.idx].x, st = prevAct.t - CINE.shockDelay;
        actU2.uRect.value.copy(n); actU2.uRad.value = r; actU2.uT.value = st; actU2.uI.value = 0;
        actU2.uSweep.value = prevAct.t < CINE.sweepDur ? prevAct.t / CINE.sweepDur : -1;
        actMesh2.position.set(n.x + n.z / 2, -(n.y + n.w / 2), 10);
        actMesh2.scale.set(n.z + 720 * FX, n.w + 720 * FX, 1);
        actMesh2.visible = st < MODE.actDur;
        compU.uShockRect2.value.copy(n); compU.uShock2.value.x = r; compU.uShock2.value.y = st < 0 ? 1 : Math.min(1, st / MODE.actDur);
      } else { actMesh2.visible = false; compU.uShock2.value.y = 1; }

      // D: build-up → stream → arrival flare (shockwave + scan are keyed to the activation above)
      if (cine) {
        const C2 = cine;
        const activeLane = C.activeLane ? C.activeLane() : null;
        lanes.forEach((l, i) => {   // mirrors the SVG band's 0.9 s fill transition
          const on = surfU.uLaneOn.value;
          on[i] += ((activeLane === l.id ? 1 : 0) - on[i]) * clamp01(dt * 3.2);
        });
        LOOK.rects.slice(0, MAXB).forEach((r, i) => {   // background fills follow their SVG state (e.g. compare mode)
          if (!r.el) return;
          const fo = parseFloat(getComputedStyle(r.el).fillOpacity);
          surfU.uBgCol.value[i].w = r.rgba[3] * (isNaN(fo) ? 1 : fo);
        });
        nodeIds.forEach((id, i) => {
          const fx = NODEFX[i];
          fx.x = glow[id] ? glow[id].v : 0;
          const sa = act && act.idx === i ? act : prevAct && prevAct.idx === i ? prevAct : null;   // the previous scan finishes while the next card starts
          fx.y = sa && !reduced ? (sa.t - CINE.scanDelay) / CINE.scanDur : -1;
          fx.w = sa && !reduced && sa.t < CINE.sweepDur ? sa.t / CINE.sweepDur : -1;   // Energy Sweep progress
          if (fx.y >= 1) fx.y = -1;
        });
        const b = C2.build;
        let lvl = 0;
        if (b && !reduced) {
          if (b.released) b.lvl = Math.max(0, b.lvl - dt * 4);
          else if (clock >= b.t0) b.lvl = Math.min(1, b.lvl + adt / (b.dur * 0.9));
          lvl = b.lvl * b.lvl * (3 - 2 * b.lvl);
          if (b.released && b.lvl <= 0) C2.build = null;
          const [ex, ey] = b.edge.e.at(0), [fx2, fy2] = b.edge.e.at(Math.min(1, 4 / b.edge.e.len));
          const dl = Math.hypot(fx2 - ex, fy2 - ey) || 1;
          C2.spiralU.uC.value.set(ex, ey); C2.spiralU.uDir.value.set((fx2 - ex) / dl, (fy2 - ey) / dl);
          C2.core.m.position.set(ex, -ey, 10); C2.core.u.uC.value.set(ex, ey);
          surfU.uBuild.value.set(ex, ey, lvl, b.node);
        } else surfU.uBuild.value.z = 0;
        C2.spiralU.uLvl.value = lvl; C2.core.u.uLvl.value = lvl;
        C2.spiral.visible = C2.core.m.visible = lvl > 0.001;
        C2.spiralU.uPx.value = upx;

        const f = C2.flow;
        if (f && !reduced) {
          const L = f.x.e.len, ext = CINE.ext;
          if (f.ended) f.drain = Math.min(1, f.drain + adt / CINE.drain);
          C2.streamU.uRow.value = E.indexOf(f.x); C2.streamU.uLen.value = L;
          C2.streamU.uHead.value = f.ended ? L + ext + 4 : -ext + f.x.head / L * (L + ext * 2);
          C2.streamU.uTail.value = -ext + f.drain * (L + ext * 2 + 4);
          C2.streamU.uI.value = 1 - f.drain * f.drain;
          C2.streamU.uPx.value = upx;
          C2.stream.visible = true;
          if (f.drain >= 1) { C2.flow = null; C2.stream.visible = false; }
        } else C2.stream.visible = false;

        const a = C2.arrival;
        if (a && !reduced) {
          a.t += adt;
          C2.flare.m.position.set(a.x, -a.y, 10); C2.flare.u.uC.value.set(a.x, a.y); C2.flare.u.uT.value = a.t;
          C2.flare.m.visible = a.t < CINE.flareDur;
          if (a.t >= CINE.flareDur) C2.arrival = null;
        } else C2.flare.m.visible = false;

        // energy accumulating at the destination during the last part of the transfer
        const ds = C2.dst;
        if (ds && !reduced) {
          const fl = C2.flow;
          const target = fl && !fl.ended ? clamp01((fl.x.head / fl.x.e.len - 0.45) / 0.55) : 0;
          ds.lvl = target > ds.lvl ? target : Math.max(0, ds.lvl - adt / 0.55);
          const l = ds.lvl * ds.lvl * (3 - 2 * ds.lvl);
          C2.dstCore.m.position.set(ds.x, -ds.y, 10); C2.dstCore.u.uC.value.set(ds.x, ds.y); C2.dstCore.u.uLvl.value = l * 0.85;
          C2.dstU.uC.value.set(ds.x, ds.y); C2.dstU.uDir.value.set(-ds.dx, -ds.dy); C2.dstU.uLvl.value = l; C2.dstU.uPx.value = upx;
          C2.dstCore.m.visible = C2.dstSpiral.visible = l > 0.001;
          if (!fl && ds.lvl <= 0) C2.dst = null;
        } else C2.dstCore.m.visible = C2.dstSpiral.visible = false;

        // flow direction (carries the caustics with the moving energy)
        if (C2.flow) {
          const fe = C2.flow.x, u0 = clamp01(fe.head / fe.e.len);
          const [x1, y1] = fe.e.at(Math.max(0, u0 - 0.05)), [x2, y2] = fe.e.at(Math.min(1, u0 + 0.05));
          const l = Math.hypot(x2 - x1, y2 - y1) || 1;
          surfU.uFlow.value.set((x2 - x1) / l, (y2 - y1) / l);
        }

        // ripple field sources; related blocks pulse when the wavefront reaches them and answer with a smaller ripple
        for (let i = C2.pending.length - 1; i >= 0; i--) {
          const q = C2.pending[i];
          if (clock < q.at) continue;
          C2.pulse[q.idx] = { t: 0, w: q.w };
          if (q.w >= 1) C2.ripples.push({ idx: q.idx, age: 0, amp: 0.32, scale: 0.5 * FX });   // direct relations answer with their own small wave
          C2.pending.splice(i, 1);
        }
        C2.ripples.forEach(r => { r.age += adt; });
        C2.ripples = C2.ripples.filter(r => r.age < 3.0).slice(-10);
        const rr = reduced ? [] : C2.ripples;
        surfU.uRipCount.value = rr.length;
        rr.forEach((r, k) => { surfU.uRipRect.value[k].copy(NODE[r.idx]); surfU.uRipB.value[k].set(NODEB[r.idx].x, r.age, r.amp, r.scale); });
        const pz = {};
        for (const k in C2.pulse) {
          const q = C2.pulse[k];
          q.t += adt;
          pz[k] = (1 - Math.exp(-q.t * 12)) * Math.exp(-q.t * 1.3) * q.w;
          if (q.t > 4) delete C2.pulse[k];
        }

        // completion: one pulse sweeps the finished path (connectors and cards in order), holds, then fades
        const compE = new Map(), compN = {};
        const cp = C2.comp;
        if (cp && !reduced) {
          cp.t += adt;
          if (cp.t >= 0) {
            const sw = CINE.compSweep, x = Math.min(1, cp.t / sw);
            const pos = cp.total * (0.5 - 0.5 * Math.cos(Math.PI * x));
            const lv = cp.t < sw + CINE.compStay ? 1 : Math.max(0, 1 - (cp.t - sw - CINE.compStay) / CINE.compFade);
            const level = lv * lv * (3 - 2 * lv);
            cp.seq.forEach(it => {
              const passed = pos - it.start;
              if (passed < 0) return;
              if (it.kind === 'edge') compE.set(it.ref, { head: Math.min(it.len + 20, passed), I: level });
              else compN[it.ref] = Math.max(compN[it.ref] || 0, level * (0.5 + 0.5 * Math.exp(-(passed / cp.total) * sw * 3)));
            });
            if (x >= 1 && !cp.rippled) {   // a broad, gentle closing wave from the final card
              cp.rippled = true;
              const lastN = cp.seq.slice().reverse().find(it => it.kind === 'node');
              if (lastN) C2.ripples.push({ idx: lastN.ref, age: 0, amp: 0.5, scale: 1.25 * FX });
            }
            if (level <= 0) C2.comp = null;
          }
        }
        C2.compE = compE;
        nodeIds.forEach((id, i) => { NODEFX[i].z = reduced ? 0 : Math.max(pz[i] || 0, compN[i] || 0); });
      }

      // energy
      if (started) ambient = Math.min(1, ambient + dt * 0.8);
      let energy = actMesh.visible || actMesh2.visible || (cine && (cine.stream.visible || cine.spiral.visible || cine.flare.m.visible || cine.dstCore.m.visible));
      E.forEach((x, k) => {
        x.ambU.uAmb.value = ambient;
        if (x.shU) x.shU.uA.value = 0.13 * ambient;
        if (travel && travel.id === x.id && !travel.ended) x.act_v = 1;
        else x.act_v = Math.max(0, x.act_v - adt / 1.6);
        if (x.flareT >= 0) { x.flareT += adt; if (x.flareT > 0.7) x.flareT = -1; }
        const ft = x.flareT >= 0 ? x.flareT / 0.7 : 1;
        const ce = cine && cine.compE ? cine.compE.get(x) : null, cI = ce ? ce.I : 0;
        const on = !reduced && (x.act_v > 0.001 || x.flareT >= 0 || cI > 0.001);
        x.act.visible = on;
        x.actU.uAct.value = x.act_v;
        x.actU.uHead.value = x.head;
        x.actU.uFlare.value = x.flareT >= 0 ? 1 - ft : 0;
        x.actU.uFlareR.value = 3 + 9 * (1 - Math.pow(1 - ft, 3));
        x.actU.uComp.value.set(ce ? ce.head : 0, cI);
        if (cI * 1.3 > x.act_v) EDGEACT[k].set(reduced ? 0 : cI * 1.3, ce.head, x.actU.uFlare.value, x.e.len);
        else EDGEACT[k].set(reduced ? 0 : x.act_v, x.head, x.actU.uFlare.value, x.e.len);
        energy = energy || on;
      });
      const P = surfU.uPoint.value;
      if (travel && !reduced) {
        const x = edgeById[travel.id];
        const [hx, hy] = x.e.at(travel.p);
        P.set(hx, hy, MODE.id === 3 ? 26 : 14, x.act_v * 0.9);
        if (travel.ended && x.act_v <= 0) travel = null;
      } else P.w = 0;

      // passes
      packNodes(); packEdges();
      renderer.setRenderTarget(rtS); renderer.clear(); renderer.render(sceneS, camera);
      compU.uEnergy.value = energy ? 1 : 0;
      if (energy) {
        renderer.setRenderTarget(rtE); renderer.clear(); renderer.render(sceneE, camera);
        quad.material = blurMat;
        let src = rtE;
        for (let k = 0; k < 3; k++) {
          const a = bloomRT[k * 2], b = bloomRT[k * 2 + 1];
          blurU.tIn.value = src.texture; blurU.uDir.value.set(1.4 / a.width, 0);
          renderer.setRenderTarget(a); renderer.render(quadScene, quadCam);
          blurU.tIn.value = a.texture; blurU.uDir.value.set(0, 1.4 / b.height);
          renderer.setRenderTarget(b); renderer.render(quadScene, quadCam);
          src = b;
        }
      }
      quad.material = compMat;
      renderer.setRenderTarget(null); renderer.clear(); renderer.render(quadScene, quadCam);
    }
    revealDone = syncReveal(); bake(!revealDone);
    raf = requestAnimationFrame(frame);

    let detached = false;
    function detach() {
      if (detached) return;
      detached = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      hub.off('activate', onActivate); hub.off('travel', onTravel); hub.off('clear', onClear); hub.off('playing', onPlaying); hub.off('dwell', onDwell); hub.off('speed', onSpeed);
      if (CIN && hub.setPace) hub.setPace(1);
      if (cine) { cine.tPath.dispose(); [cine.stream, cine.spiral, cine.flare.m, cine.core.m, cine.dstCore.m].forEach(m => m.geometry.dispose()); }
      E.forEach(x => x.g.dispose());
      [sceneS, sceneE].forEach(sc => sc.traverse(o => { if (o.material) o.material.dispose(); }));
      [rtS, rtE, rtH, rtAO, rtHl, rtAOl, rtF].concat(bloomRT).forEach(r => r.dispose());
      [heightMat, aoMat, blurMat, compMat, fieldMat].forEach(m => m.dispose());
      [tNode, tSeg, tEdge].forEach(t => t.dispose());
      quad.geometry.dispose(); surface.geometry.dispose(); actMesh.geometry.dispose(); actMesh2.geometry.dispose();
      cv.removeEventListener('webglcontextlost', onLost);
      renderer.dispose();
      renderer.forceContextLoss();   // release the context now (detail diagrams create one per visit)
      cv.remove();
      container.classList.remove('pv--gl');   // SVG sheet + grid come back exactly as before
      delete container.dataset.gl;
    }
    // If the GPU drops the context, fall back to the plain SVG rendering.
    function onLost(e) { e.preventDefault(); detach(); }
    cv.addEventListener('webglcontextlost', onLost);

    return {
      detach, mode: modeKey, name: MODE.name,
      /* read-only snapshot of the cinematic timeline (for verification) */
      state: () => cine && { build: cine.build && +cine.build.lvl.toFixed(2), flow: cine.flow && { edge: cine.flow.x.id, head: +cine.streamU.uHead.value.toFixed(1), tail: +cine.streamU.uTail.value.toFixed(1), I: +cine.streamU.uI.value.toFixed(2) },
        stream: cine.stream.visible, flare: cine.flare.m.visible, shock: surfU.uShockT.value, scan: act && +(NODEFX[act.idx].y).toFixed(2), sweep: act ? +(NODEFX[act.idx].w).toFixed(2) : -1,
        ripples: surfU.uRipCount.value, pulses: nodeIds.filter((id, i) => NODEFX[i].z > 0.05), dst: cine.dstCore.m.visible, comp: cine.comp && +cine.comp.t.toFixed(2) },
      relations: () => cine && cine.rel,
      cubeDepths: () => Object.fromEntries(nodeIds.map((id, i) => [id, NODEB[i].y]))
    };
  }

  PV.gl = { attach, supported, modes: Object.fromEntries(Object.entries(MODES).map(([k, m]) => [k, m.name])) };
})(window.ProcessViz);
