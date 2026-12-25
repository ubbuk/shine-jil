/*
 * Cinematic effects layer — isolated and reversible.
 *
 * Attaches to a hub instance through its playback events and draws on a
 * transparent canvas overlay (energy waves, filaments, diffusion, transfer
 * flares) plus two transient SVG pieces (projection plane behind the active
 * node, one refraction pass across its surface). It never touches the camera,
 * node geometry or text. Disable with ?fx=off, or call detach().
 *
 * One coherent sequence per step:
 *   transfer (filaments + travelling light) → arrival flare →
 *   activation (two waves, projection fade-in, refraction pass) →
 *   settled diffusion → hand-over fade when the next step activates.
 */
(function (PV) {
  'use strict';
  const { svgEl, motion } = PV.util;
  const CY = [0, 184, 212];
  const ICE = [217, 248, 255];
  const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a.toFixed(3)})`;
  const easeOut = t => 1 - Math.pow(1 - t, 3);
  const clamp01 = t => Math.max(0, Math.min(1, t));

  function attach(hub) {
    const ctx0 = hub.fxContext();
    const { svg, container, behind, defs, nodes, edges } = ctx0;

    // ---------- SVG defs (namespaced) ----------
    defs.insertAdjacentHTML('beforeend', `
      <radialGradient id="fx-proj" cx=".5" cy=".55" r=".6">
        <stop offset="0" stop-color="#00B8D4" stop-opacity=".22"/><stop offset=".6" stop-color="#00B8D4" stop-opacity=".08"/>
        <stop offset="1" stop-color="#00B8D4" stop-opacity="0"/></radialGradient>
      <pattern id="fx-lines" width="6" height="3" patternUnits="userSpaceOnUse">
        <path d="M0 .5 H6" stroke="#00B8D4" stroke-opacity=".28" stroke-width=".6"/></pattern>
      <radialGradient id="fx-fade" cx=".5" cy=".5" r=".55">
        <stop offset=".45" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient>
      <mask id="fx-mask" maskContentUnits="objectBoundingBox"><rect width="1" height="1" fill="url(#fx-fade)"/></mask>
      <linearGradient id="fx-band" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#D9F8FF" stop-opacity="0"/><stop offset=".38" stop-color="#00B8D4" stop-opacity=".10"/>
        <stop offset=".47" stop-color="#D9F8FF" stop-opacity=".55"/><stop offset=".5" stop-color="#FFFFFF" stop-opacity=".75"/>
        <stop offset=".54" stop-color="#7FE4F3" stop-opacity=".35"/><stop offset=".66" stop-color="#00B8D4" stop-opacity=".08"/>
        <stop offset="1" stop-color="#D9F8FF" stop-opacity="0"/></linearGradient>`);

    // ---------- canvas overlay ----------
    const cv = document.createElement('canvas');
    cv.className = 'fx-canvas';
    container.appendChild(cv);
    const g = cv.getContext('2d');
    let dpr = 1, cw = 0, ch = 0;
    function resize() {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      cw = container.clientWidth; ch = container.clientHeight;
      cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
    }
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    resize();

    // ---------- state ----------
    let clock = 0, playing = true, raf = 0, last = performance.now();
    const glow = {};                       // nodeId -> { v, target }
    const waves = [];                      // { id, t0 }
    const flares = [];                     // { x, y, t0 }
    let travel = null;                     // { id, p, fadeFrom }
    const tweens = new Set();
    const track = t => { tweens.add(t); t.eventCallback('onComplete', () => tweens.delete(t)); return t; };
    const svgFx = {};                      // nodeId -> { proj, band, clip }
    let activeId = null;

    function rrectPath(x, y, w, h, r) {
      g.beginPath();
      g.moveTo(x + r, y); g.lineTo(x + w - r, y); g.quadraticCurveTo(x + w, y, x + w, y + r);
      g.lineTo(x + w, y + h - r); g.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      g.lineTo(x + r, y + h); g.quadraticCurveTo(x, y + h, x, y + h - r);
      g.lineTo(x, y + r); g.quadraticCurveTo(x, y, x + r, y); g.closePath();
    }

    // ---------- transient SVG: projection plane + one refraction pass ----------
    function projectionOn(id) {
      const n = nodes[id];
      if (!n || svgFx[id]) return;
      const pad = 18;
      const proj = svgEl('g', { class: 'fx-proj', opacity: 0 }, behind);
      svgEl('rect', { x: n.x - pad, y: n.y - pad + 6, width: n.w + pad * 2, height: n.h + pad * 2, rx: n.r + 12, fill: 'url(#fx-proj)' }, proj);
      svgEl('rect', { x: n.x - pad, y: n.y - pad + 6, width: n.w + pad * 2, height: n.h + pad * 2, rx: n.r + 12, fill: 'url(#fx-lines)', mask: 'url(#fx-mask)' }, proj);
      svgEl('rect', { class: 'fx-proj__edge', x: n.x - 9, y: n.y - 6, width: n.w + 18, height: n.h + 18, rx: n.r + 7 }, proj);
      track(gsap.to(proj, { attr: { opacity: 1 }, duration: 1.3, ease: 'sine.out' }));

      // refraction: a single chromatic light band crossing the surface, under the text
      const clipId = 'fx-clip-' + id;
      const clip = svgEl('clipPath', { id: clipId }, defs);
      svgEl('rect', { x: n.x, y: n.y, width: n.w, height: n.h, rx: n.r }, clip);
      const bandG = svgEl('g', { 'clip-path': `url(#${clipId})`, class: 'fx-refract' });
      n.inner.insertBefore(bandG, n.fo);
      const bw = Math.max(70, n.w * 0.32);
      const band = svgEl('rect', { x: 0, y: n.y - n.h, width: bw, height: n.h * 3, fill: 'url(#fx-band)', transform: `translate(${n.x - bw * 1.6} 0) skewX(-22)` }, bandG);
      const o = { x: n.x - bw * 1.6 };
      track(gsap.to(o, {
        x: n.x + n.w + bw * 0.8, duration: 1.7, delay: 0.25, ease: 'sine.inOut',
        onUpdate: () => band.setAttribute('transform', `translate(${o.x.toFixed(1)} 0) skewX(-22)`),
        onComplete: () => { bandG.remove(); clip.remove(); }
      }));
      svgFx[id] = { proj };
    }
    function projectionOff(id) {
      const f = svgFx[id];
      if (!f) return;
      delete svgFx[id];
      track(gsap.to(f.proj, { attr: { opacity: 0 }, duration: 1.4, ease: 'sine.inOut', onComplete: () => f.proj.remove() }));
    }

    // ---------- playback events ----------
    function onActivate(id) {
      if (ctx0.reduced()) return;
      if (activeId && activeId !== id) { (glow[activeId] = glow[activeId] || { v: 0 }).target = 0; projectionOff(activeId); }
      activeId = id;
      (glow[id] = glow[id] || { v: 0 }).target = 1;
      waves.push({ id, t0: clock }, { id, t0: clock + 0.3 });
      projectionOn(id);
    }
    function onTravel(id, p, phase) {
      if (ctx0.reduced()) return;
      if (phase === 'start') travel = { id, p: 0, fadeFrom: null };
      else if (phase === 'progress' && travel && travel.id === id) travel.p = p;
      else if (phase === 'end' && travel && travel.id === id) {
        travel.p = 1; travel.fadeFrom = clock;
        const e = edges[id];
        const [x, y] = e.at(1);
        flares.push({ x, y, t0: clock });
      }
    }
    function onClear() {
      Object.values(glow).forEach(s => { s.target = 0; });
      Object.keys(svgFx).forEach(projectionOff);
      activeId = null;
    }
    function onPlaying(on) {
      playing = on;
      tweens.forEach(t => (on ? t.resume() : t.pause()));
    }
    hub.on('activate', onActivate);
    hub.on('travel', onTravel);
    hub.on('clear', onClear);
    hub.on('playing', onPlaying);

    // ---------- drawing (in SVG user units via the live screen CTM) ----------
    function drawDiffusion() {
      for (const id in glow) {
        const s = glow[id];
        if (s.v < 0.01) continue;
        const n = nodes[id];
        const cx = n.x + n.w / 2, cy = n.y + n.h / 2, R = n.w * 0.74;
        g.save();
        g.translate(cx, cy); g.scale(1, (n.h * 1.6) / (n.w * 1.48));
        const gr = g.createRadialGradient(0, 0, R * 0.66, 0, 0, R);   // starts just outside the card edge
        gr.addColorStop(0, rgba(CY, 0));
        gr.addColorStop(0.12, rgba(CY, 0.15 * s.v));
        gr.addColorStop(0.5, rgba(CY, 0.05 * s.v));
        gr.addColorStop(1, rgba(CY, 0));
        g.fillStyle = gr;
        g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.fill();
        g.restore();
      }
    }
    function drawWaves() {
      for (let i = waves.length - 1; i >= 0; i--) {
        const w = waves[i], t = (clock - w.t0) / 1.8;
        if (t < 0) continue;
        if (t >= 1) { waves.splice(i, 1); continue; }
        const n = nodes[w.id], e = 3 + 46 * easeOut(t), a = 0.55 * Math.pow(1 - t, 1.7);
        rrectPath(n.x - e, n.y - e, n.w + e * 2, n.h + e * 2, n.r + e * 0.8);
        g.lineWidth = 1.6; g.strokeStyle = rgba(CY, a); g.stroke();
        rrectPath(n.x - e + 2, n.y - e + 2, n.w + e * 2 - 4, n.h + e * 2 - 4, n.r + e * 0.8);
        g.lineWidth = 0.8; g.strokeStyle = rgba(ICE, a * 0.9); g.stroke();
      }
    }
    const FIL = [
      { A: 2.6, lam: 34, sp: 5.2, ph: 0.0, c: CY, w: 1.1, a: 0.75 },
      { A: 1.6, lam: 22, sp: -6.8, ph: 1.7, c: CY, w: 0.8, a: 0.6 },
      { A: 3.4, lam: 48, sp: 3.6, ph: 3.1, c: [0, 150, 175], w: 0.7, a: 0.45 },
      { A: 1.0, lam: 18, sp: 8.0, ph: 4.4, c: [255, 255, 255], w: 1.0, a: 0.9 }
    ];
    function drawTravel() {
      if (!travel) return;
      const e = edges[travel.id];
      let fade = 1;
      if (travel.fadeFrom != null) { fade = 1 - (clock - travel.fadeFrom) / 0.9; if (fade <= 0) { travel = null; return; } }
      const L = e.len, head = travel.p * L, T = Math.min(170, L * 0.85 + 24), tail = Math.max(0, head - T);
      // travelling local light
      const [hx, hy] = e.at(travel.p);
      const lg = g.createRadialGradient(hx, hy, 0, hx, hy, 52);
      lg.addColorStop(0, rgba(CY, 0.2 * fade)); lg.addColorStop(1, rgba(CY, 0));
      g.fillStyle = lg; g.beginPath(); g.arc(hx, hy, 52, 0, Math.PI * 2); g.fill();
      // filaments
      const step = 3, span = head - tail;
      if (span < 4) return;
      for (const f of FIL) {
        let px = null, py = null;
        for (let d = tail; d <= head; d += step) {
          const t = d / L, u = (d - tail) / span;
          const [x, y] = e.at(t);
          const [x2, y2] = e.at(Math.min(1, t + 2 / L)), [x0, y0] = e.at(Math.max(0, t - 2 / L));
          let tx = x2 - x0, ty = y2 - y0; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
          const off = f.A * Math.sin(Math.PI * u) * Math.sin((d / f.lam) * Math.PI * 2 + clock * f.sp + f.ph);
          const qx = x - ty * off, qy = y + tx * off;
          if (px != null) {
            g.strokeStyle = rgba(f.c, f.a * Math.pow(u, 1.6) * fade);
            g.lineWidth = f.w;
            g.beginPath(); g.moveTo(px, py); g.lineTo(qx, qy); g.stroke();
          }
          px = qx; py = qy;
        }
      }
    }
    function drawFlares() {
      for (let i = flares.length - 1; i >= 0; i--) {
        const f = flares[i], t = (clock - f.t0) / 0.6;
        if (t >= 1) { flares.splice(i, 1); continue; }
        const r = 8 + 26 * easeOut(t), a = 0.6 * (1 - t);
        const fg = g.createRadialGradient(f.x, f.y, 0, f.x, f.y, r);
        fg.addColorStop(0, rgba([255, 255, 255], a)); fg.addColorStop(0.35, rgba(CY, a * 0.6)); fg.addColorStop(1, rgba(CY, 0));
        g.fillStyle = fg; g.beginPath(); g.arc(f.x, f.y, r, 0, Math.PI * 2); g.fill();
        const k = 6 + 16 * easeOut(t);
        g.strokeStyle = rgba(ICE, a); g.lineWidth = 0.9;
        g.beginPath(); g.moveTo(f.x - k, f.y); g.lineTo(f.x + k, f.y); g.moveTo(f.x, f.y - k * 0.6); g.lineTo(f.x, f.y + k * 0.6); g.stroke();
      }
    }

    function frame(now) {
      const dt = Math.min(0.05, (now - last) / 1000); last = now;
      const reduced = ctx0.reduced() || motion.reduced;
      if (playing && !reduced) {
        clock += dt;
        for (const id in glow) { const s = glow[id]; s.v += (s.target - s.v) * clamp01(dt * (s.target > s.v ? 1.6 : 1.1)); }
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, cv.width, cv.height);
      if (!reduced) {
        const m = svg.getScreenCTM(), cr = container.getBoundingClientRect();
        if (m) {
          g.setTransform(dpr * m.a, dpr * m.b, dpr * m.c, dpr * m.d, dpr * (m.e - cr.left), dpr * (m.f - cr.top));
          drawDiffusion();
          drawTravel();
          drawFlares();
          drawWaves();
        }
      }
      raf = requestAnimationFrame(frame);
    }
    raf = requestAnimationFrame(frame);

    return {
      detach() {
        cancelAnimationFrame(raf);
        ro.disconnect();
        hub.off('activate', onActivate); hub.off('travel', onTravel); hub.off('clear', onClear); hub.off('playing', onPlaying);
        tweens.forEach(t => t.kill());
        Object.values(svgFx).forEach(f => f.proj.remove());
        cv.remove();
      }
    };
  }

  PV.fx = { attach };
})(window.ProcessViz);
