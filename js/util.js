/* Shared helpers: DOM builders, text markup, path sampling, GSAP-driven pan/zoom. */
(function (PV) {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XHTML_NS = 'http://www.w3.org/1999/xhtml';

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

  /* ~~struck~~ → printed text crossed out by hand; [[…]] → handwritten addition. */
  function richText(el, text) {
    String(text).split(/(~~[^~]+~~|\[\[[^\]]+\]\])/g).forEach(part => {
      if (!part) return;
      if (part.startsWith('~~')) htmlEl('s', 'pv-struck', part.slice(2, -2), el);
      else if (part.startsWith('[[')) htmlEl('span', 'pv-hand', part.slice(2, -2), el);
      else el.appendChild(document.createTextNode(part));
    });
  }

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

  /* Orthogonal polyline → path with softly rounded corners. */
  function roundedPath(pts, r) {
    if (pts.length < 2) return '';
    let d = `M${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      const l1 = Math.hypot(x1 - x0, y1 - y0), l2 = Math.hypot(x2 - x1, y2 - y1);
      const rr = Math.min(r, l1 / 2, l2 / 2);
      if (rr < 0.5) { d += ` L${x1} ${y1}`; continue; }
      const ax = x1 - ((x1 - x0) / l1) * rr, ay = y1 - ((y1 - y0) / l1) * rr;
      const bx = x1 + ((x2 - x1) / l2) * rr, by = y1 + ((y2 - y1) / l2) * rr;
      d += ` L${ax.toFixed(1)} ${ay.toFixed(1)} Q${x1} ${y1} ${bx.toFixed(1)} ${by.toFixed(1)}`;
    }
    const last = pts[pts.length - 1];
    return d + ` L${last[0]} ${last[1]}`;
  }

  const reducedMQ = window.matchMedia('(prefers-reduced-motion: reduce)');
  const motion = { reduced: reducedMQ.matches, listeners: new Set() };
  motion.set = function (v) { motion.reduced = v; motion.listeners.forEach(fn => fn(v)); };
  if (reducedMQ.addEventListener) reducedMQ.addEventListener('change', e => motion.set(e.matches));

  /*
   * Pan / zoom on an SVG viewBox. Animated moves use GSAP; wheel, drag and
   * pinch are immediate. Keeps the aspect ratio of `full`.
   */
  class PanZoom {
    constructor(svg, full, opts) {
      this.svg = svg;
      this.full = Object.assign({}, full);
      this.opts = Object.assign({ minFactor: 1 / 7, maxFactor: 1.6, onClick: null }, opts);
      this.v = Object.assign({}, full);
      this.tw = null;
      this.apply();
      this.pointers = new Map();
      this._bind();
    }
    apply() {
      const v = this.v;
      this.svg.setAttribute('viewBox', `${v.x.toFixed(2)} ${v.y.toFixed(2)} ${v.w.toFixed(2)} ${v.h.toFixed(2)}`);
    }
    clamp(v) {
      const f = this.full;
      const w = Math.max(f.w * this.opts.minFactor, Math.min(f.w * this.opts.maxFactor, v.w));
      const h = (w * f.h) / f.w;
      const cx = Math.max(f.x, Math.min(f.x + f.w, v.x + v.w / 2));
      const cy = Math.max(f.y, Math.min(f.y + f.h, v.y + v.h / 2));
      return { x: cx - w / 2, y: cy - h / 2, w, h };
    }
    set(v) { this.kill(); this.v = this.clamp(v); this.apply(); }
    kill() { if (this.tw) { this.tw.kill(); this.tw = null; } }
    animateTo(target, dur, ease) {
      this.kill();
      const a = Object.assign({}, this.v), b = this.clamp(target);
      const acx = a.x + a.w / 2, acy = a.y + a.h / 2, bcx = b.x + b.w / 2, bcy = b.y + b.h / 2;
      const lw0 = Math.log(a.w), lw1 = Math.log(b.w);
      const o = { p: 0 };
      return new Promise(resolve => {
        this.tw = gsap.to(o, {
          p: 1, duration: motion.reduced ? 0.01 : (dur == null ? 0.9 : dur), ease: ease || 'power3.inOut',
          onUpdate: () => {
            const w = Math.exp(lw0 + (lw1 - lw0) * o.p), h = (w * this.full.h) / this.full.w;
            const cx = acx + (bcx - acx) * o.p, cy = acy + (bcy - acy) * o.p;
            this.v = { x: cx - w / 2, y: cy - h / 2, w, h };
            this.apply();
          },
          onComplete: resolve, onInterrupt: resolve
        });
      });
    }
    fit(dur) { return this.animateTo(this.full, dur == null ? 0.9 : dur); }
    rectView(r, pad, minW) {
      const aspect = this.full.w / this.full.h;
      let w = r.w + pad * 2, h = r.h + pad * 2;
      if (w / h > aspect) h = w / aspect; else w = h * aspect;
      if (minW && w < minW) { w = minW; h = w / aspect; }
      return { x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h };
    }
    toSvg(cx, cy, ctm) {
      const pt = this.svg.createSVGPoint();
      pt.x = cx; pt.y = cy;
      return pt.matrixTransform((ctm || this.svg.getScreenCTM()).inverse());
    }
    zoomAround(px, py, f, v0) {
      const v = v0 || this.v;
      return { x: px - (px - v.x) * f, y: py - (py - v.y) * f, w: v.w * f, h: v.h * f };
    }
    zoomBy(f) {
      const v = this.v;
      return this.animateTo(this.zoomAround(v.x + v.w / 2, v.y + v.h / 2, f), 0.45, 'power2.out');
    }
    _bind() {
      const svg = this.svg;
      let drag = null, pinch = null;
      this._wheel = e => {
        e.preventDefault();
        const p = this.toSvg(e.clientX, e.clientY);
        this.set(this.zoomAround(p.x, p.y, Math.exp(e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0016))));
      };
      this._down = e => {
        if (e.button > 0) return;
        svg.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const ctm = svg.getScreenCTM();
        if (this.pointers.size === 1) {
          drag = { ctm, p0: this.toSvg(e.clientX, e.clientY, ctm), v0: Object.assign({}, this.v), sx: e.clientX, sy: e.clientY, moved: false, target: e.target };
          pinch = null;
        } else if (this.pointers.size === 2) {
          const [a, b] = [...this.pointers.values()];
          pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y), mid: this.toSvg((a.x + b.x) / 2, (a.y + b.y) / 2, ctm), v0: Object.assign({}, this.v) };
          drag = null;
        }
      };
      this._move = e => {
        if (!this.pointers.has(e.pointerId)) return;
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (drag) {
          if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) { drag.moved = true; svg.classList.add('is-dragging'); }
          if (drag.moved) {
            const p = this.toSvg(e.clientX, e.clientY, drag.ctm);
            this.set({ x: drag.v0.x - (p.x - drag.p0.x), y: drag.v0.y - (p.y - drag.p0.y), w: drag.v0.w, h: drag.v0.h });
          }
        } else if (pinch && this.pointers.size === 2) {
          const [a, b] = [...this.pointers.values()];
          this.set(this.zoomAround(pinch.mid.x, pinch.mid.y, pinch.d0 / (Math.hypot(a.x - b.x, a.y - b.y) || 1), pinch.v0));
        }
      };
      this._up = e => {
        if (!this.pointers.has(e.pointerId)) return;
        this.pointers.delete(e.pointerId);
        if (drag && !drag.moved && e.type === 'pointerup' && this.opts.onClick) this.opts.onClick(drag.target, e);
        svg.classList.remove('is-dragging');
        drag = null;
        if (this.pointers.size < 2) pinch = null;
      };
      this._dbl = () => this.fit();
      svg.addEventListener('wheel', this._wheel, { passive: false });
      svg.addEventListener('pointerdown', this._down);
      svg.addEventListener('pointermove', this._move);
      svg.addEventListener('pointerup', this._up);
      svg.addEventListener('pointercancel', this._up);
      svg.addEventListener('dblclick', this._dbl);
    }
    destroy() {
      this.kill();
      const svg = this.svg;
      svg.removeEventListener('wheel', this._wheel);
      svg.removeEventListener('pointerdown', this._down);
      svg.removeEventListener('pointermove', this._move);
      svg.removeEventListener('pointerup', this._up);
      svg.removeEventListener('pointercancel', this._up);
      svg.removeEventListener('dblclick', this._dbl);
    }
  }

  const ICONS = {
    play: '<path d="M7 5l12 7-12 7z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    follow: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>',
    zoomIn: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M8.5 11h5M11 8.5v5"/>',
    zoomOut: '<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5M8.5 11h5"/>',
    fit: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    full: '<path d="M4 4l6 6M20 4l-6 6M4 20l6-6M20 20l-6-6M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    motion: '<path d="M3 12c3-6 6-6 9 0s6 6 9 0"/>',
    review: '<path d="M12 3l9 16H3z"/><path d="M12 10v4M12 17v.5"/>',
    back: '<path d="M15 5l-7 7 7 7"/>',
    scan: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 12h16"/><path d="M8 8h3M8 16h6"/>',
    docs: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>'
  };
  function iconButton(parent, icon, title, onClick, cls) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'pv-btn' + (cls ? ' ' + cls : '');
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[icon]}</svg>`;
    b.addEventListener('click', e => { e.stopPropagation(); onClick(e); });
    parent.appendChild(b);
    return b;
  }
  function setIcon(btn, icon) { btn.innerHTML = `<svg viewBox="0 0 24 24">${ICONS[icon]}</svg>`; }

  function toggleFullscreen(el) {
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
    if (fsEl) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    else (el.requestFullscreen || el.webkitRequestFullscreen).call(el);
  }

  PV.util = { SVG_NS, XHTML_NS, svgEl, htmlEl, foreign, richText, samplePath, roundedPath, PanZoom, motion, ICONS, iconButton, setIcon, toggleFullscreen };
})(window.ProcessViz = window.ProcessViz || {});
