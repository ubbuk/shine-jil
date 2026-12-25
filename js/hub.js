/*
 * ProcessViz — renders a process diagram (see data/*.js) as animated SVG.
 * Dependency-free: rAF ticker + Web Animations API. Embed with
 *   ProcessViz.create(containerElement, window.PROCESS_DIAGRAMS.p37)
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';
  const EASE_OUT = 'cubic-bezier(.2,.8,.2,1)';

  const ease = {
    linear: t => t,
    inOutCubic: t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
    outCubic: t => 1 - Math.pow(1 - t, 3),
    inOutSine: t => -(Math.cos(Math.PI * t) - 1) / 2
  };

  // ---------- DOM helpers ----------
  function svgEl(tag, attrs, parent) {
    const n = document.createElementNS(SVG_NS, tag);
    if (attrs) for (const k in attrs) if (attrs[k] != null) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function htmlEl(tag, cls, text, parent) {
    const n = document.createElementNS(XHTML_NS, tag);
    if (cls) n.setAttribute('class', cls);
    if (text != null) n.textContent = text;
    if (parent) parent.appendChild(n);
    return n;
  }
  function foreign(parent, x, y, w, h, cls) {
    const fo = svgEl('foreignObject', { x, y, width: w, height: h }, parent);
    return htmlEl('div', 'pv-fo ' + (cls || ''), null, fo);
  }

  // ---------- Frame ticker (pausable animation clock + real clock) ----------
  class Ticker {
    constructor() {
      this.items = new Set();
      this.playing = true;
      this.speed = 1;      // playback speed of the animation clock (not of camera moves)
      this.raf = 0;
      this.last = 0;
      this.loop = this.loop.bind(this);
    }
    start() { this.last = performance.now(); this.raf = requestAnimationFrame(this.loop); }
    stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
    loop(now) {
      const dt = Math.min(0.1, (now - this.last) / 1000);   // catch up after a slow frame, but never jump
      this.last = now;
      const adt = this.playing ? dt * this.speed : 0;
      for (const fn of this.items) fn(dt, adt);
      this.raf = requestAnimationFrame(this.loop);
    }
    add(fn) { this.items.add(fn); return () => this.items.delete(fn); }
  }

  function tween(ticker, { duration, update, easing = ease.inOutCubic, realtime = false, token }) {
    return new Promise(resolve => {
      if (duration <= 0) { if (update) update(1, 1); resolve(true); return; }
      let t = 0;
      const remove = ticker.add((dt, adt) => {
        if (token && token.cancelled) { remove(); resolve(false); return; }
        t += realtime ? dt : adt;
        const p = Math.min(1, t / duration);
        if (update) update(easing(p), p);
        if (p >= 1) { remove(); resolve(true); }
      });
    });
  }

  // ---------- Path sampling (precomputed for cheap per-frame lookups) ----------
  function samplePath(path, step) {
    const len = path.getTotalLength();
    const n = Math.max(2, Math.ceil(len / (step || 2)));
    const pts = new Float32Array((n + 1) * 2);
    for (let i = 0; i <= n; i++) {
      const p = path.getPointAtLength((len * i) / n);
      pts[i * 2] = p.x; pts[i * 2 + 1] = p.y;
    }
    return {
      len,
      at(t) {
        const f = Math.max(0, Math.min(1, t)) * n;
        const i = Math.min(n - 1, Math.floor(f));
        const r = f - i;
        return [pts[i * 2] + (pts[i * 2 + 2] - pts[i * 2]) * r, pts[i * 2 + 1] + (pts[i * 2 + 3] - pts[i * 2 + 1]) * r];
      }
    };
  }

  const DEFS = `
    <linearGradient id="pvCard" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#f0f3f6"/>
    </linearGradient>
    <linearGradient id="pvMetal" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#c3ccd4"/><stop offset=".3" stop-color="#f2f5f7"/>
      <stop offset=".62" stop-color="#99a6b2"/><stop offset="1" stop-color="#dde3e8"/>
    </linearGradient>
    <radialGradient id="pvDot">
      <stop offset="0" stop-color="#ffffff"/><stop offset=".3" stop-color="#D9F8FF"/>
      <stop offset=".65" stop-color="#00B8D4" stop-opacity=".45"/><stop offset="1" stop-color="#00B8D4" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="pvSweep" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".9"/>
      <stop offset="1" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
    <pattern id="pvGrid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="#cdd4da" stroke-width=".6"/>
    </pattern>
    <filter id="pvShadow" x="-10%" y="-10%" width="120%" height="130%">
      <feDropShadow dx="0" dy="3" stdDeviation="5" flood-color="#1d2731" flood-opacity=".10"/>
    </filter>
    <filter id="pvGlow" x="-15%" y="-25%" width="130%" height="150%">
      <feGaussianBlur stdDeviation="6"/>
    </filter>`;

  const ICONS = {
    play: '<path d="M7 5l12 7-12 7z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    follow: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
    zoomIn: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M8.5 11h5M11 8.5v5"/>',
    zoomOut: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M8.5 11h5"/>',
    fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    full: '<path d="M4 4l6 6M20 4l-6 6M4 20l6-6M20 20l-6-6M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    motion: '<path d="M3 12c3-6 6-6 9 0s6 6 9 0"/>',
    review: '<path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17v.5"/>'
  };

  // =====================================================================
  function create(container, D, options) {
    const opts = Object.assign({ autoplay: true, groups: {}, pages: {}, onOpen: null, onSources: null, fullscreenTarget: null }, options);
    const motion = window.ProcessViz.util.motion;
    const state = { reduced: motion.reduced, follow: false, ambient: false, introDone: false, active: true, pace: 1, travelPace: 1 };
    const full = { x: 0, y: 0, w: D.width, h: D.height };
    const ticker = new Ticker();
    ticker.start();

    container.classList.add('pv');
    container.classList.toggle('is-reduced', state.reduced);
    container.innerHTML = '';
    container.tabIndex = 0;

    const svg = svgEl('svg', {
      class: 'pv-svg', viewBox: `0 0 ${D.width} ${D.height}`,
      preserveAspectRatio: 'xMidYMid meet', role: 'img', 'aria-label': D.title
    }, container);
    svgEl('defs', null, svg).innerHTML = DEFS;
    const defsEl = svg.querySelector('defs');

    const L = {};
    ['bg', 'lanes', 'header', 'edges', 'fxback', 'nodes', 'labels', 'particles', 'fx'].forEach(k => {
      L[k] = svgEl('g', { class: 'pv-layer pv-layer--' + k }, svg);
    });

    // ---------- Background sheet ----------
    svgEl('rect', { class: 'pv-grid', x: -2000, y: -2000, width: D.width + 4000, height: D.height + 4000, fill: 'url(#pvGrid)' }, L.bg);
    const sheet = svgEl('rect', { class: 'pv-sheet', x: 16, y: 10, width: D.width - 32, height: D.height - 20, rx: 14 }, L.bg);

    // ---------- Title block ----------
    const titleG = svgEl('g', null, L.header);
    svgEl('text', { class: 'pv-title', x: 40, y: 58 }, titleG).textContent = D.title;
    const titleAccent = svgEl('path', { class: 'pv-title-accent', d: 'M40 76 H120', pathLength: 100, 'stroke-dasharray': 100 }, titleG);

    const approvalG = svgEl('g', { class: 'pv-approval-hit' }, L.header);
    D.approval.forEach((line, i) => {
      svgEl('text', { class: 'pv-approval', x: D.width - 40, y: 32 + i * 17, 'text-anchor': 'end' }, approvalG).textContent = line;
    });

    let stampG = null;
    if (D.stamp) {
      const s = D.stamp;
      stampG = svgEl('g', { class: 'pv-stamp pv-approval-hit' }, L.header);
      svgEl('circle', { cx: s.cx, cy: s.cy, r: s.r, 'stroke-width': 2 }, stampG);
      svgEl('circle', { cx: s.cx, cy: s.cy, r: s.r - 13, 'stroke-width': 1 }, stampG);
      const ringId = 'pvStampRing-' + D.id;
      const rr = s.r - 7;
      svgEl('path', { id: ringId, fill: 'none', stroke: 'none',
        d: `M${s.cx - rr} ${s.cy} a${rr} ${rr} 0 1 1 ${rr * 2} 0 a${rr} ${rr} 0 1 1 ${-rr * 2} 0` }, stampG);
      const ring = svgEl('text', { 'font-size': 7.6, 'letter-spacing': 0.6 }, stampG);
      svgEl('textPath', { href: '#' + ringId }, ring).textContent = s.ring;
      s.center.forEach((t, i) => {
        svgEl('text', { x: s.cx, y: s.cy - 2 + i * 13, 'text-anchor': 'middle', 'font-size': 11 }, stampG).textContent = t;
      });
    }

    // ---------- ОРЦ / ХАРИУЦАХ / ГАРЦ header row ----------
    const headerG = svgEl('g', null, L.header);
    D.header.forEach(col => {
      svgEl('text', { class: 'pv-col-label', x: col.x, y: 118 }, headerG).textContent = col.label;
      htmlEl('div', 'pv-col-text', col.text, foreign(headerG, col.x, 126, col.w, 52));
    });
    const headerRule = svgEl('path', { class: 'pv-rule', d: `M30 182 H${D.width - 30}`, pathLength: 100, 'stroke-dasharray': 100 }, L.header);

    // ---------- Lanes ----------
    const lanes = D.lanes.map(l => {
      const g = svgEl('g', { class: 'pv-lane', 'data-id': l.id }, L.lanes);
      const band = svgEl('rect', { class: 'pv-lane__band', x: 30, y: l.y, width: D.width - 60, height: l.h, rx: 10 }, g);
      svgEl('rect', { class: 'pv-lane__bar', x: 30, y: l.y + 10, width: 3, height: l.h - 20, rx: 1.5 }, g);
      const label = foreign(g, 32, l.y, 176, l.h, 'pv-lane__label');
      label.textContent = l.label;
      const sep = svgEl('path', { class: 'pv-lane__sep', d: `M30 ${l.y + l.h + 5} H${D.width - 30}`, pathLength: 100 }, g);
      return { id: l.id, g, band, label, sep, data: l };
    });
    const laneTop = D.lanes[0].y, laneBottom = D.lanes[D.lanes.length - 1].y + D.lanes[D.lanes.length - 1].h;
    const divider = svgEl('path', { class: 'pv-lane-divider', d: `M208 ${laneTop + 6} V${laneBottom - 6}`, pathLength: 100, 'stroke-dasharray': 100 }, L.lanes);
    const laneById = Object.fromEntries(lanes.map(l => [l.id, l]));

    // ---------- Nodes ----------
    const nodes = D.nodes.map(n => {
      const cls = `pv-node pv-node--${n.kind}` + (n.support ? ' pv-node--support' : '');
      const g = svgEl('g', { class: cls, 'data-id': n.id, tabindex: -1 }, L.nodes);
      const inner = svgEl('g', { class: 'pv-node__inner' }, g);
      const r = n.kind === 'step' ? 10 : 8;
      svgEl('rect', { class: 'pv-node__glow', x: n.x - 1, y: n.y - 1, width: n.w + 2, height: n.h + 2, rx: r + 1, filter: 'url(#pvGlow)' }, inner);
      svgEl('rect', { class: 'pv-node__card', x: n.x, y: n.y, width: n.w, height: n.h, rx: r, filter: n.kind === 'step' ? 'url(#pvShadow)' : null }, inner);
      const border = svgEl('rect', { class: 'pv-node__border', x: n.x + 0.5, y: n.y + 0.5, width: n.w - 1, height: n.h - 1, rx: r, pathLength: 100 }, inner);
      svgEl('path', { class: 'pv-node__accent', d: `M${n.x + r + 2} ${n.y + 1.5} H${n.x + n.w - r - 2}`, pathLength: 100 }, inner);

      if (n.kind === 'step') {
        const div = foreign(inner, n.x, n.y, n.w, n.h, 'pv-step');
        const head = htmlEl('div', 'pv-step__head', null, div);
        htmlEl('span', 'pv-step__num', n.num, head);
        htmlEl('span', 'pv-step__title', n.title, head);
        htmlEl('p', 'pv-step__text', n.text, div);
        htmlEl('div', 'pv-step__foot', n.footer, div);
      } else if (n.kind === 'output') {
        const div = foreign(inner, n.x, n.y, n.w, n.h, 'pv-output');
        htmlEl('div', 'pv-output__label', n.label, div);
        htmlEl('p', 'pv-output__text', n.text, div);
      } else {
        const div = foreign(inner, n.x, n.y, n.w, n.h, 'pv-info');
        htmlEl('div', 'pv-info__title', n.title, div);
        htmlEl('p', 'pv-info__text', n.text, div);
      }
      const group = opts.groups[n.id];
      if (group) {
        // Drill-down affordance: a small pill naming how many detailed diagrams sit behind the block.
        g.classList.add('pv-node--link');
        g.setAttribute('role', 'button');
        g.setAttribute('aria-label', (n.title || n.label) + ' — ' + group.pages.length + ' процессын зураглал нээх');
        const bw = 96, bx = n.x + n.w - bw - 14, by = n.y - 9;
        const badge = svgEl('g', { class: 'pv-badge' }, inner);
        svgEl('rect', { x: bx, y: by, width: bw, height: 18, rx: 9 }, badge);
        svgEl('text', { x: bx + bw / 2 - 6, y: by + 12.6, 'text-anchor': 'middle' }, badge).textContent = group.pages.length + ' процесс';
        svgEl('path', { d: `M${bx + bw - 17} ${by + 6} l4 3 -4 3`, class: 'pv-badge__arrow' }, badge);
      }
      return { id: n.id, data: n, g, inner, border, group };
    });
    const nodeById = Object.fromEntries(nodes.map(n => [n.id, n]));

    // ---------- Edges ----------
    const edges = D.edges.map(e => {
      const g = svgEl('g', { class: `pv-edge pv-edge--${e.kind}`, 'data-id': e.id }, L.edges);
      const base = svgEl('path', { class: 'pv-edge__base', d: e.d }, g);
      const flow = svgEl('path', { class: 'pv-edge__flow', d: e.d }, g);
      const hot = svgEl('path', { class: 'pv-edge__hot', d: e.d, pathLength: 1 }, g);
      const s = samplePath(base, 2);
      const [ex, ey] = s.at(1);
      const [px, py] = s.at(Math.max(0, 1 - 6 / s.len));
      const ang = (Math.atan2(ey - py, ex - px) * 180) / Math.PI;
      const arrowG = svgEl('g', { transform: `translate(${ex} ${ey}) rotate(${ang})` }, g);
      const arrow = svgEl('path', { class: 'pv-edge__arrow-shape', d: 'M0 0 L-10 -5.2 L-7.4 0 L-10 5.2 Z' }, arrowG);

      let label = null;
      if (e.label) {
        const lb = e.label;
        label = foreign(L.labels, lb.x, lb.y, lb.w, lb.h, 'pv-edge-label pv-edge-label--' + (lb.align || 'left'));
        if (lb.title) htmlEl('b', null, lb.title, label);
        label.appendChild(document.createTextNode(lb.text));
      }
      return { id: e.id, data: e, g, base, flow, hot, arrow, label, s };
    });
    const edgeById = Object.fromEntries(edges.map(e => [e.id, e]));

    // ---------- Footer ----------
    const footerG = svgEl('g', null, L.header);
    htmlEl('div', 'pv-footer-legend', D.footer.legend, foreign(footerG, 40, 1014, 1420, 36));
    svgEl('text', { class: 'pv-footer-company', x: 40, y: 1062 }, footerG).textContent = D.footer.company;
    svgEl('text', { class: 'pv-footer-page', x: D.width - 40, y: 1062, 'text-anchor': 'end' }, footerG).textContent = D.footer.page;

    // ---------- Particles, token, light sweep ----------
    const ambient = [];
    edges.forEach(e => {
      const count = Math.max(1, Math.round(e.s.len / 85));
      for (let i = 0; i < count; i++) {
        const c = svgEl('circle', { class: 'pv-particle', r: 3.4, fill: 'url(#pvDot)', opacity: 0 }, L.particles);
        ambient.push({ e, c, t: i / count + Math.random() * 0.15, speed: 22 / e.s.len });
      }
    });
    let ambientAlpha = 0;
    ticker.add((dt, adt) => {
      if (state.reduced || (!state.ambient && ambientAlpha <= 0)) return;
      ambientAlpha = Math.max(0, Math.min(1, ambientAlpha + (state.ambient ? dt : -dt) * 0.8));
      for (const p of ambient) {
        p.t = (p.t + adt * p.speed) % 1;
        const [x, y] = p.e.s.at(p.t);
        p.c.setAttribute('cx', x.toFixed(1));
        p.c.setAttribute('cy', y.toFixed(1));
        p.c.setAttribute('opacity', (Math.sin(Math.PI * p.t) * 0.8 * ambientAlpha).toFixed(3));
      }
    });

    const tokenG = svgEl('g', { class: 'pv-token' }, L.particles);
    const trail = [];
    for (let k = 7; k >= 1; k--) {
      trail.push({ k, c: svgEl('circle', { r: 4.2 - k * 0.42, fill: '#00B8D4', opacity: (0.55 * (1 - k / 8)).toFixed(2) }, tokenG) });
    }
    const tokenHalo = svgEl('circle', { r: 17, fill: 'url(#pvDot)', opacity: 0.6 }, tokenG);
    const tokenHead = svgEl('circle', { r: 6, fill: 'url(#pvDot)' }, tokenG);
    const tokenCore = svgEl('circle', { r: 2.3, fill: '#fff' }, tokenG);
    function placeToken(e, p) {
      const [x, y] = e.s.at(p);
      for (const el of [tokenHalo, tokenHead, tokenCore]) { el.setAttribute('cx', x); el.setAttribute('cy', y); }
      for (const tr of trail) {
        const tp = p - (tr.k * 7) / e.s.len;
        const [tx, ty] = e.s.at(tp);
        tr.c.setAttribute('cx', tx); tr.c.setAttribute('cy', ty);
        tr.c.style.visibility = tp < 0 ? 'hidden' : 'visible';
      }
    }

    const sweep = svgEl('rect', { class: 'pv-sweep', x: 0, y: -200, width: 420, height: D.height + 400, fill: 'url(#pvSweep)', opacity: 0 }, L.fx);
    let sweepT = 0;
    ticker.add((dt, adt) => {
      return;   // light sweep disabled: nothing moves across the text
      sweepT = (sweepT + adt) % 13;
      const p = Math.min(1, sweepT / 5.5);
      const x = -600 + (D.width + 900) * ease.inOutSine(p);
      sweep.setAttribute('transform', `translate(${x.toFixed(1)} 0) skewX(-16)`);
      sweep.setAttribute('opacity', p < 1 ? (Math.sin(Math.PI * p) * 0.55).toFixed(3) : 0);
    });

    // ---------- Overlay UI ----------
    const caption = htmlEl('div', 'pv-caption', null, container);
    caption.setAttribute('aria-live', 'polite');
    const capScenario = htmlEl('div', 'pv-caption__scenario', null, caption);
    const capStep = htmlEl('div', 'pv-caption__step', null, caption);

    const ui = htmlEl('div', 'pv-ui', null, container);
    function button(icon, title, onClick) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pv-btn'; b.title = title; b.setAttribute('aria-label', title);
      b.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[icon] || window.ProcessViz.util.ICONS[icon]}</svg>`;
      b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
      ui.appendChild(b);
      return b;
    }
    const sep = () => htmlEl('div', 'pv-sep', null, ui);
    const btnPlay = button('pause', 'Түр зогсоох / тоглуулах (Space)', () => setPlaying(!ticker.playing));
    sep();
    button('zoomOut', 'Багасгах (−)', () => zoomBy(1.35));
    button('fit', 'Бүтнээр харах (0)', () => camera.animateTo(full, 0.9));
    button('zoomIn', 'Томруулах (+)', () => zoomBy(1 / 1.35));
    sep();
    const btnMotion = button('motion', 'Хөдөлгөөн багасгах', () => motion.set(!state.reduced));
    const btnReview = button('review', 'Гараар нягтлах хэсгүүд', () => { review.hidden = !review.hidden; btnReview.classList.toggle('is-on', !review.hidden); });
    if (opts.onSources) button('docs', 'Эх баримт: тушаал, нүүр хуудас, бүх процесс', () => opts.onSources());
    button('full', 'Бүтэн дэлгэц (F)', toggleFullscreen);

    const review = htmlEl('div', 'pv-review', null, container);
    review.hidden = true;
    htmlEl('h2', null, 'Гараар нягтлах шаардлагатай хэсгүүд (PDF х. ' + D.sourcePage + ')', review);
    const ol = htmlEl('ol', null, null, review);
    (D.review || []).forEach(t => htmlEl('li', null, t, ol));
    review.addEventListener('pointerdown', e => e.stopPropagation());
    review.addEventListener('wheel', e => e.stopPropagation());

    // ---------- Camera ----------
    const camera = {
      v: Object.assign({}, full),
      token: null,
      apply() { svg.setAttribute('viewBox', `${this.v.x.toFixed(2)} ${this.v.y.toFixed(2)} ${this.v.w.toFixed(2)} ${this.v.h.toFixed(2)}`); },
      clamp(v) {
        const w = Math.max(full.w / 7, Math.min(full.w * 1.6, v.w));
        const h = (w * full.h) / full.w;
        const cx = Math.max(full.x, Math.min(full.x + full.w, v.x + v.w / 2));
        const cy = Math.max(full.y, Math.min(full.y + full.h, v.y + v.h / 2));
        return { x: cx - w / 2, y: cy - h / 2, w, h };
      },
      set(v) { this.cancel(); this.v = this.clamp(v); this.apply(); },
      cancel() { if (this.token) this.token.cancelled = true; this.token = null; },
      animateTo(target, dur, easing) {
        this.cancel();
        const tok = (this.token = { cancelled: false });
        const a = Object.assign({}, this.v), b = this.clamp(target);
        if (state.reduced) dur = Math.min(dur, 0.2);
        const acx = a.x + a.w / 2, acy = a.y + a.h / 2, bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
        const lw0 = Math.log(a.w), lw1 = Math.log(b.w);
        return tween(ticker, {
          duration: dur, realtime: true, token: tok, easing: easing || ease.inOutCubic,
          update: p => {
            const w = Math.exp(lw0 + (lw1 - lw0) * p), h = (w * full.h) / full.w;
            const cx = acx + (bcx - acx) * p, cy = acy + (bcy - acy) * p;
            this.v = { x: cx - w / 2, y: cy - h / 2, w, h };
            this.apply();
          }
        });
      }
    };

    function rectView(r, pad, minW) {
      const aspect = full.w / full.h;
      let w = r.w + pad * 2, h = r.h + pad * 2;
      if (w / h > aspect) h = w / aspect; else w = h * aspect;
      if (w < minW) { w = minW; h = w / aspect; }
      return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
    }
    function toSvgPoint(clientX, clientY, ctm) {
      const pt = svg.createSVGPoint();
      pt.x = clientX; pt.y = clientY;
      return pt.matrixTransform((ctm || svg.getScreenCTM()).inverse());
    }
    function zoomAround(px, py, f, v0) {
      const v = v0 || camera.v;
      return { x: px - (px - v.x) * f, y: py - (py - v.y) * f, w: v.w * f, h: v.h * f };
    }
    function zoomBy(f) {
      const v = camera.v;
      camera.animateTo(zoomAround(v.x + v.w / 2, v.y + v.h / 2, f), 0.45, ease.outCubic);
    }

    // ---------- Pan / zoom input ----------
    const pointers = new Map();
    let drag = null, pinch = null;
    svg.addEventListener('wheel', e => {
      e.preventDefault();
      const p = toSvgPoint(e.clientX, e.clientY);
      const f = Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016));
      camera.set(zoomAround(p.x, p.y, f));
    }, { passive: false });

    svg.addEventListener('pointerdown', e => {
      svg.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const ctm = svg.getScreenCTM();
      if (pointers.size === 1) {
        drag = { ctm, p0: toSvgPoint(e.clientX, e.clientY, ctm), v0: Object.assign({}, camera.v), sx: e.clientX, sy: e.clientY, moved: false, target: e.target };
        pinch = null;
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch = { ctm, d0: Math.hypot(a.x - b.x, a.y - b.y), mid: toSvgPoint((a.x + b.x) / 2, (a.y + b.y) / 2, ctm), v0: Object.assign({}, camera.v) };
        drag = null;
      }
    });
    svg.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (drag) {
        if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) { drag.moved = true; svg.classList.add('is-dragging'); }
        if (drag.moved) {
          const p = toSvgPoint(e.clientX, e.clientY, drag.ctm);
          camera.set({ x: drag.v0.x - (p.x - drag.p0.x), y: drag.v0.y - (p.y - drag.p0.y), w: drag.v0.w, h: drag.v0.h });
        }
      } else if (pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        camera.set(zoomAround(pinch.mid.x, pinch.mid.y, pinch.d0 / d, pinch.v0));
      }
    });
    function endPointer(e) {
      if (!pointers.has(e.pointerId)) return;
      pointers.delete(e.pointerId);
      if (drag && !drag.moved && e.type === 'pointerup') handleClick(drag.target);
      svg.classList.remove('is-dragging');
      drag = null;
      if (pointers.size < 2) pinch = null;
    }
    svg.addEventListener('pointerup', endPointer);
    svg.addEventListener('pointercancel', endPointer);
    svg.addEventListener('dblclick', () => camera.animateTo(full, 0.9));

    function handleClick(target) {
      if (!target || !target.closest) return;
      if (opts.onSources && target.closest('.pv-approval-hit')) { opts.onSources(); return; }
      const g = target.closest('.pv-node');
      if (!g) return;
      const n = nodeById[g.getAttribute('data-id')];
      if (n.group && opts.onOpen) opts.onOpen(n.id);   // only process blocks zoom (into their detail)
    }

    svg.addEventListener('pointermove', e => {
      const g = e.target.closest && e.target.closest('.pv-node--link');
      nodes.forEach(n => n.g.classList.toggle('is-hover', n.g === g));
    });
    svg.addEventListener('keydown', e => {
      const g = e.target.closest && e.target.closest('.pv-node--link');
      if (g && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); opts.onOpen(g.getAttribute('data-id')); }
    });
    nodes.forEach(n => { if (n.group) n.g.setAttribute('tabindex', 0); });

    function onKey(e) {
      if (!state.active) return;
      if (e.target.closest && e.target.closest('button, input, textarea, select, [contenteditable]')) return;
      const k = e.key;
      if (k === ' ') { e.preventDefault(); setPlaying(!ticker.playing); }
      else if (k === '+' || k === '=') zoomBy(1 / 1.35);
      else if (k === '-' || k === '_') zoomBy(1.35);
      else if (k === '0') camera.animateTo(full, 0.9);
      else if (k === 'f' || k === 'F') toggleFullscreen();
    }
    document.addEventListener('keydown', onKey);

    function toggleFullscreen() {
      window.ProcessViz.util.toggleFullscreen(opts.fullscreenTarget || container);
    }

    // ---------- State toggles ----------
    // Playback events for optional visual layers (no effect when nobody listens).
    const listeners = {};
    const emit = (ev, ...args) => (listeners[ev] || []).forEach(fn => fn(...args));

    function setPlaying(on) {
      emit('playing', on);
      ticker.playing = on;
      container.classList.toggle('is-paused', !on);
      btnPlay.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[on ? 'pause' : 'play']}</svg>`;
    }
    function setFollow() { /* camera tracking removed: the view only moves on user input */ }
    function setReduced(on) {
      state.reduced = on;
      container.classList.toggle('is-reduced', on);
      btnMotion.classList.toggle('is-on', on);
      if (on) { ambient.forEach(p => p.c.setAttribute('opacity', 0)); sweep.setAttribute('opacity', 0); }
    }
    btnMotion.classList.toggle('is-on', state.reduced);
    const onMQ = v => setReduced(v);
    motion.listeners.add(onMQ);

    // ---------- Intro (cinematic reveal) ----------
    // Entrance animations are seeked by the walkthrough clock (not left to run freely), so
    // playback speed and pause apply to the entrance and the walkthrough identically.
    const introAnims = [];
    function track(a) {
      a.pause();
      a.currentTime = 0;
      introAnims.push(a);
      return a;
    }
    ticker.add((dt, adt) => {
      if (!introAnims.length || !adt) return;
      for (let i = introAnims.length - 1; i >= 0; i--) {
        const a = introAnims[i], t = a.currentTime + adt * 1000;
        if (t >= a.effect.getComputedTiming().endTime) { a.finish(); introAnims.splice(i, 1); }
        else a.currentTime = t;
      }
    });
    function reveal(el, delay, dur, frames) {
      if (!el) return null;
      return track(el.animate(frames || [
        { opacity: 0 },
        { opacity: 1 }
      ], { duration: dur, delay, easing: EASE_OUT, fill: 'backwards' }));
    }
    function draw(el, opts) { return track(el.animate(drawFrames, Object.assign({ easing: EASE_OUT, fill: 'backwards' }, opts))); }
    // A card counts as visible once its own fade-in has completed (instantly if it has none).
    const nodeReveal = {};
    function nodeReady(id) {
      const a = nodeReveal[id];
      return a ? a.finished.then(() => {}, () => {}) : Promise.resolve();
    }
    const drawFrames = [{ strokeDashoffset: 100 }, { strokeDashoffset: 0 }];
    const fadeFrames = [{ opacity: 0 }, { opacity: 1 }];

    function drawEdge(e, delay) {
      track(e.hot.animate([
        { strokeDasharray: '1 1', strokeDashoffset: 1, opacity: 1 },
        { strokeDasharray: '1 1', strokeDashoffset: 0, opacity: 1, offset: 0.7 },
        { strokeDasharray: '1 1', strokeDashoffset: 0, opacity: 0 }
      ], { duration: 1100, delay, easing: 'ease-out', fill: 'backwards' }));
      reveal(e.base, delay + 250, 600, fadeFrames);
      reveal(e.flow, delay + 700, 800, fadeFrames);
      reveal(e.arrow, delay + 480, 600, fadeFrames);
      if (e.label) reveal(e.label.parentNode, delay + 450, 700, fadeFrames);
    }

    async function intro() {
      if (state.reduced) { finishIntro(); return; }
      const T0 = 150;
      reveal(sheet, 0, 900, fadeFrames);
      reveal(titleG, T0, 900, fadeFrames);
      draw(titleAccent, { duration: 900, delay: T0 + 500 });
      reveal(approvalG, T0 + 400, 900, fadeFrames);
      reveal(headerG, T0 + 550, 900);
      draw(headerRule, { duration: 1200, delay: T0 + 600 });

      lanes.forEach((l, i) => {
        const d = 700 + i * 100;
        draw(l.sep, { duration: 1100, delay: d });
        reveal(l.label.parentNode, d + 100, 800, fadeFrames);
      });
      draw(divider, { duration: 1300, delay: 700 });

      const nodeDelay = {};
      let t = 1000;
      nodes.filter(n => n.data.lane === 'L1').forEach((n, i) => { nodeDelay[n.id] = t + i * 90; });
      t = 1250;
      nodes.filter(n => n.data.kind === 'step').sort((a, b) => a.data.order - b.data.order)
        .forEach((n, i) => { nodeDelay[n.id] = t + i * 160; });
      t = 1250 + 8 * 160 + 100;
      nodes.filter(n => n.data.lane === 'L3').forEach((n, i) => { nodeDelay[n.id] = t + i * 110; });
      nodes.filter(n => n.data.lane === 'L4').forEach((n, i) => { nodeDelay[n.id] = t + 200 + i * 80; });

      nodes.forEach(n => {
        const d = nodeDelay[n.id] || 2000;
        nodeReveal[n.id] = reveal(n.inner, d, 760);
        draw(n.border, { duration: 1000, delay: d + 80 });
      });
      edges.forEach(e => {
        const from = nodeDelay[e.data.from] || 2000;
        const d = e.data.kind === 'flow' ? from + 330 : t + 100 + (e.data.kind === 'loop' ? 250 : 0);
        drawEdge(e, d);
      });

      reveal(footerG, t + 900, 900, fadeFrames);
      if (stampG) reveal(stampG, t + 1100, 900, [{ opacity: 0 }, { opacity: 0.55 }]);
      if (stampG) { stampG.style.transformBox = 'fill-box'; stampG.style.transformOrigin = 'center'; }

      // The walkthrough starts as soon as its first card is visible; the rest of the
      // sheet keeps revealing underneath it (the camera stays still throughout).
      const first = D.scenarios[0].path.find(id => nodeById[id]);
      await nodeReady(first);
      finishIntro();
    }
    function finishIntro() {
      state.introDone = true;
      state.ambient = true;
      if (opts.autoplay) runTour();
    }

    // ---------- Walkthrough of the drawn flow ----------
    let activeNode = null;
    let tourToken = null;

    function focusView(n) { return rectView(n.data, 110, 820); }

    function activate(n) {
      emit('activate', n.id);
      if (activeNode && activeNode !== n) { activeNode.g.classList.remove('is-active'); activeNode.g.classList.add('is-visited'); }
      activeNode = n;
      n.g.classList.remove('is-visited');
      n.g.classList.add('is-active');
      lanes.forEach(l => l.g.classList.toggle('is-active', l.id === n.data.lane));
      const d = n.data;
      capStep.innerHTML = '';
      if (d.num) { const s = document.createElement('span'); s.textContent = d.num; capStep.appendChild(s); }
      capStep.appendChild(document.createTextNode(d.title || d.label));
      caption.classList.add('is-visible');
    }
    function clearVisited() {
      emit('clear');
      nodes.forEach(n => n.g.classList.remove('is-active', 'is-visited'));
      lanes.forEach(l => l.g.classList.remove('is-active'));
      activeNode = null;
    }

    async function travel(e, tok) {
      e.g.classList.add('is-hot');
      e.hot.style.transition = 'none';
      emit('travel', e.id, 0, 'start');
      if (!state.reduced) tokenG.style.opacity = 1;
      const dur = state.reduced ? 0.3 : Math.min(2.6, Math.max(1.1, e.s.len / 150)) * state.travelPace;
      const ok = await tween(ticker, {
        duration: dur, token: tok, easing: ease.inOutCubic,
        update: p => {
          e.hot.style.strokeDasharray = `${p} 1`;
          e.hot.style.opacity = 1;
          if (!state.reduced) placeToken(e, p);
          emit('travel', e.id, p, 'progress');
        }
      });
      tokenG.style.opacity = 0;
      emit('travel', e.id, 1, 'end');
      e.hot.style.transition = 'opacity 2.4s ease';
      e.hot.style.opacity = 0;
      setTimeout(() => e.g.classList.remove('is-hot'), 900);
      return ok;
    }

    async function runTour() {
      if (tourToken) tourToken.cancelled = true;
      const tok = (tourToken = { cancelled: false });
      let si = 0;
      while (!tok.cancelled) {
        const sc = D.scenarios[si++ % D.scenarios.length];
        clearVisited();
        capScenario.textContent = sc.label;
        for (let pi = 0; pi < sc.path.length; pi++) {
          const id = sc.path[pi];
          if (tok.cancelled) return;
          if (edgeById[id]) {
            await nodeReady(edgeById[id].data.to);   // the destination is on screen before energy leaves
            if (tok.cancelled) return;
            await travel(edgeById[id], tok);
          } else if (nodeById[id]) {
            await nodeReady(id);
            if (tok.cancelled) return;
            activate(nodeById[id]);
            // effect layers may lengthen a dwell (e.g. to fit a completion sequence) via hold.extra
            const hold = { extra: 0 };
            const dwell = (nodeById[id].data.kind === 'step' ? 2.2 : 1.6) * state.pace;
            emit('dwell', id, dwell, sc.path[pi + 1] || null, hold);
            await tween(ticker, { duration: dwell + Math.max(0, hold.extra), token: tok });
          }
        }
        await tween(ticker, { duration: 1.2, token: tok });
        caption.classList.remove('is-visible');
        await tween(ticker, { duration: 0.4, token: tok });
      }
    }

    intro();
    container.focus({ preventScroll: true });

    return {
      play: () => setPlaying(true),
      pause: () => setPlaying(false),
      isPlaying: () => ticker.playing,
      fit: (dur) => camera.animateTo(full, dur == null ? 0.9 : dur),
      /* Zoom the camera so the block fills the view (used before expanding it). */
      focusNode(id, dur) {
        const n = nodeById[id];
        return camera.animateTo(rectView(n.data, 14, 0), dur == null ? 0.9 : dur, ease.inOutCubic);
      },
      nodeRect(id) { return nodeById[id].g.querySelector('.pv-node__card').getBoundingClientRect(); },
      nodeData(id) { return nodeById[id] && nodeById[id].data; },
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
      /* Geometry + DOM anchors for optional visual layers (read-only use). */
      fxContext() {
        return {
          svg, container, behind: L.fxback, defs: defsEl, reduced: () => state.reduced,
          width: D.width, height: D.height, sheet,
          lanes: D.lanes.map(l => ({ id: l.id, label: l.label, x: 30, y: l.y, w: D.width - 60, h: l.h, r: 10 })),
          groups: opts.groups,
          labels: D.edges.filter(e => e.label).map(e => ({ x: e.label.x, y: e.label.y, w: e.label.w, h: e.label.h })),
          nodes: Object.fromEntries(nodes.map(n => [n.id, { x: n.data.x, y: n.data.y, w: n.data.w, h: n.data.h, r: n.data.kind === 'step' ? 10 : 8, kind: n.data.kind, lane: n.data.lane, data: n.data, inner: n.inner, fo: n.inner.querySelector('foreignObject') }])),
          edges: Object.fromEntries(edges.map(e => [e.id, { at: e.s.at, len: e.s.len, from: e.data.from, to: e.data.to, kind: e.data.kind, base: e.base }]))
        };
      },
      setActive(on) { state.active = on; },
      /* Walkthrough tempo multiplier (1 = original timing); used by the cinematic WebGL mode. */
      /* dwell tempo; the energy transfer can have its own (defaults to the same) */
      setPace(p, travel) { state.pace = p > 0 ? p : 1; state.travelPace = travel > 0 ? travel : state.pace; },
      /* Playback speed for the entrance, the walkthrough and any listening effect layer. */
      setSpeed(s) {
        ticker.speed = s > 0 ? s : 1;
        emit('speed', ticker.speed);
      },
      getSpeed: () => ticker.speed,
      setFollow,
      setReducedMotion: setReduced,
      destroy() {
        if (tourToken) tourToken.cancelled = true;
        ticker.stop();
        document.removeEventListener('keydown', onKey);
        motion.listeners.delete(onMQ);
        container.innerHTML = '';
        container.classList.remove('pv', 'is-paused', 'is-reduced');
      }
    };
  }

  window.ProcessViz = window.ProcessViz || {};
  window.ProcessViz.createHub = create;
})();
