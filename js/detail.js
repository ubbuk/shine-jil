/*
 * Detailed process renderer — draws one transcribed PDF page (data/pages-*.js)
 * as SVG in the scan's own coordinate space and animates it with GSAP:
 * progressive reveal along the real flow, luminous particles on every
 * connector (MotionPathPlugin), and energy pulses that walk the graph,
 * lighting nodes, decision branches and return paths in order.
 */
(function (PV) {
  'use strict';
  const { svgEl, htmlEl, foreign, richText, roundedPath, PanZoom, motion, iconButton, setIcon } = PV.util;
  const W = 2300, H = 1615;
  const SCAN_W = 2296, SCAN_H = 1613;
  let uid = 0;

  // ---------- geometry ----------
  function boxOf(x1, y1, x2, y2) { return { x1, y1, x2, y2, x: x1, y: y1, w: x2 - x1, h: y2 - y1, cx: (x1 + x2) / 2, cy: (y1 + y2) / 2 }; }
  function rrect(x, y, w, h, r) {
    return `M${x + r} ${y} H${x + w - r} Q${x + w} ${y} ${x + w} ${y + r} V${y + h - r} Q${x + w} ${y + h} ${x + w - r} ${y + h} H${x + r} Q${x} ${y + h} ${x} ${y + h - r} V${y + r} Q${x} ${y} ${x + r} ${y} Z`;
  }
  function docPath(x1, y1, x2, y2) {
    const w = x2 - x1, a = Math.min(14, (y2 - y1) * 0.13);
    return `M${x1} ${y1} H${x2} V${y2 - a} C${x2 - w * 0.28} ${y2 - a * 2.6} ${x1 + w * 0.42} ${y2 + a * 1.2} ${x1} ${y2 - a * 0.5} Z`;
  }
  function shapePath(t, b) {
    const { x1, y1, x2, y2, w, h, cx, cy } = b;
    switch (t) {
      case 'dec': return `M${cx} ${y1} L${x2} ${cy} L${cx} ${y2} L${x1} ${cy} Z`;
      case 'term': return rrect(x1, y1, w, h, Math.min(h / 2, 24));
      case 'doc': return docPath(x1, y1, x2, y2);
      case 'docs': return docPath(x1 + 24, y1 + 20, x2, y2);
      case 'db': {
        const ry = Math.min(14, h * 0.13), rx = w / 2;
        return `M${x1} ${y1 + ry} A${rx} ${ry} 0 0 1 ${x2} ${y1 + ry} V${y2 - ry} A${rx} ${ry} 0 0 1 ${x1} ${y2 - ry} Z`;
      }
      case 'io': { const s = Math.min(34, w * 0.12); return `M${x1 + s} ${y1} H${x2} L${x2 - s} ${y2} H${x1} Z`; }
      case 'note': return rrect(x1, y1, w, h, 8);
      default: return rrect(x1, y1, w, h, 3);
    }
  }
  function textBox(t, b) {
    const { x1, y1, w, h } = b;
    switch (t) {
      case 'dec': return { x: x1 + w * 0.19, y: y1 + h * 0.17, w: w * 0.62, h: h * 0.66 };
      case 'io': { const s = Math.min(34, w * 0.12); return { x: x1 + s, y: y1 + 4, w: w - 2 * s, h: h - 8 }; }
      case 'doc': { const a = Math.min(14, h * 0.13); return { x: x1 + 8, y: y1 + 4, w: w - 16, h: h - a * 1.7 - 6 }; }
      case 'docs': return { x: x1 + 32, y: y1 + 26, w: w - 40, h: h - 44 };
      case 'db': { const ry = Math.min(14, h * 0.13); return { x: x1 + 8, y: y1 + ry * 2, w: w - 16, h: h - ry * 3 }; }
      case 'pre': return { x: x1 + 17, y: y1 + 4, w: w - 34, h: h - 8 };
      case 'txt': return { x: x1, y: y1, w, h };
      default: return { x: x1 + 9, y: y1 + 5, w: w - 18, h: h - 10 };
    }
  }
  /* Where a vertical/horizontal line at x (or y) meets a diamond's slanted side. */
  function diamondEdgeY(b, x, top) {
    const k = Math.min(1, Math.abs(x - b.cx) / (b.w / 2));
    return top ? b.cy - (b.h / 2) * (1 - k) : b.cy + (b.h / 2) * (1 - k);
  }
  function diamondEdgeX(b, y, left) {
    const k = Math.min(1, Math.abs(y - b.cy) / (b.h / 2));
    return left ? b.cx - (b.w / 2) * (1 - k) : b.cx + (b.w / 2) * (1 - k);
  }
  function autoRoute(A, B) {
    const inside = (v, a, b) => v >= a + 4 && v <= b - 4;
    const ox1 = Math.max(A.x1, B.x1), ox2 = Math.min(A.x2, B.x2);
    if (ox2 - ox1 > 6) {
      const x = inside(A.cx, B.x1, B.x2) ? A.cx : inside(B.cx, A.x1, A.x2) ? B.cx : (ox1 + ox2) / 2;
      const down = B.cy > A.cy;
      let y0 = down ? A.y2 : A.y1, y1 = down ? B.y1 : B.y2;
      if (A.type === 'dec') y0 = diamondEdgeY(A, x, !down);
      if (B.type === 'dec') y1 = diamondEdgeY(B, x, down);
      return [[x, y0], [x, y1]];
    }
    const oy1 = Math.max(A.y1, B.y1), oy2 = Math.min(A.y2, B.y2);
    if (oy2 - oy1 > 6) {
      const y = inside(A.cy, B.y1, B.y2) ? A.cy : inside(B.cy, A.y1, A.y2) ? B.cy : (oy1 + oy2) / 2;
      const right = B.cx > A.cx;
      let x0 = right ? A.x2 : A.x1, x1 = right ? B.x1 : B.x2;
      if (A.type === 'dec') x0 = diamondEdgeX(A, y, !right);
      if (B.type === 'dec') x1 = diamondEdgeX(B, y, right);
      return [[x0, y], [x1, y]];
    }
    const sx = B.cx > A.cx ? A.x2 : A.x1;
    const ey = B.cy > A.cy ? B.y1 : B.y2;
    return [[sx, A.cy], [B.cx, A.cy], [B.cx, ey]];
  }

  function defs(p) {
    return `
    <linearGradient id="${p}card" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#f1f4f6"/></linearGradient>
    <linearGradient id="${p}metal" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#b9c3cc"/><stop offset=".35" stop-color="#e9eef2"/><stop offset=".65" stop-color="#93a0ac"/><stop offset="1" stop-color="#cfd7de"/></linearGradient>
    <radialGradient id="${p}dot"><stop offset="0" stop-color="#ffffff"/><stop offset=".3" stop-color="#D9F8FF"/><stop offset=".65" stop-color="#00B8D4" stop-opacity=".45"/><stop offset="1" stop-color="#00B8D4" stop-opacity="0"/></radialGradient>
    <radialGradient id="${p}ripple"><stop offset=".55" stop-color="#00B8D4" stop-opacity="0"/><stop offset=".9" stop-color="#00B8D4" stop-opacity=".35"/><stop offset="1" stop-color="#00B8D4" stop-opacity="0"/></radialGradient>
    <pattern id="${p}grid" width="46" height="46" patternUnits="userSpaceOnUse"><path d="M46 0H0V46" fill="none" stroke="#d3d9de" stroke-width=".8"/></pattern>
    <filter id="${p}shadow" x="-10%" y="-10%" width="120%" height="135%"><feDropShadow dx="0" dy="4" stdDeviation="6" flood-color="#1d2731" flood-opacity=".10"/></filter>
    <filter id="${p}glow" x="-20%" y="-30%" width="140%" height="160%"><feGaussianBlur stdDeviation="9"/></filter>`;
  }

  // =====================================================================
  function create(host, P, opts) {
    opts = Object.assign({ onCaption: null }, opts);
    const p = 'dv' + (++uid) + '-';
    const anims = new Set();
    const state = { alive: true, playing: true, compare: false, introDone: false };
    const track = t => { anims.add(t); t.eventCallback && t.eventCallback('onComplete', ((orig) => function () { anims.delete(t); if (orig) orig.apply(this, arguments); })(t.eventCallback('onComplete'))); return t; };
    const later = (sec, fn) => track(gsap.delayedCall(sec, () => { if (state.alive) fn(); }));

    host.classList.add('dv');
    const svg = svgEl('svg', { class: 'dv-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', role: 'img', 'aria-label': P.title }, host);
    svgEl('defs', null, svg).innerHTML = defs(p);
    const L = {};
    ['bg', 'scan', 'chrome', 'lanes', 'edges', 'nodes', 'labels', 'fx', 'particles'].forEach(k => { L[k] = svgEl('g', { class: 'dv-layer dv-layer--' + k }, svg); });

    // ---------- sheet & original scan (for side-by-side verification) ----------
    svgEl('rect', { class: 'dv-grid-bg', x: -3000, y: -3000, width: W + 6000, height: H + 6000, fill: `url(#${p}grid)`, opacity: 0.5 }, L.bg);
    const sheet = svgEl('rect', { class: 'dv-sheet', x: 22, y: 60, width: W - 150, height: H - 80, rx: 22 }, L.bg);
    const scan = svgEl('image', { href: `assets/source/page-${String(P.page).padStart(2, '0')}.jpg`, x: 0, y: 0, width: SCAN_W, height: SCAN_H, preserveAspectRatio: 'none', opacity: 0 }, L.scan);

    // ---------- title & ОРЦ / ХАРИУЦАХ / ГАРЦ ----------
    const titleG = svgEl('g', null, L.chrome);
    svgEl('text', { class: 'dv-title', x: 68, y: 156 }, titleG).textContent = P.title;
    const rule = svgEl('path', { class: 'dv-rule', d: 'M68 184 H2092', pathLength: 1 }, L.chrome);
    const accent = svgEl('path', { class: 'dv-accent', d: 'M68 184 H260', pathLength: 1 }, L.chrome);
    const headerG = svgEl('g', { class: 'dv-header' }, L.chrome);
    svgEl('rect', { class: 'dv-header__band', x: 68, y: 192, width: 2024, height: 126, rx: 6 }, headerG);
    const cols = [['ОРЦ', 86, P.orc], ['ХАРИУЦАХ БА ОРОЛЦОХ ТАЛ', 760, P.resp], ['ГАРЦ', 1434, P.out]];
    const headerCols = cols.map(([label, x, text]) => {
      const g = svgEl('g', null, headerG);
      svgEl('text', { class: 'dv-col-label', x, y: 224 }, g).textContent = label;
      htmlEl('div', 'dv-col-text', text, foreign(g, x, 234, 640, 82));
      return g;
    });
    for (const x of [742, 1416]) svgEl('path', { class: 'dv-col-sep', d: `M${x} 204 V306` }, headerG);

    // ---------- swimlanes ----------
    const lanes = [];
    if (P.lanes && P.lanes.length) {
      const top = P.lanes[0][1], bot = P.lanes[P.lanes.length - 1][2];
      svgEl('rect', { class: 'dv-lanes__frame', x: 68, y: top, width: 2024, height: bot - top, rx: 6 }, L.lanes);
      svgEl('rect', { class: 'dv-lanes__col', x: 68, y: top, width: 182, height: bot - top }, L.lanes);
      P.lanes.forEach(([label, y1, y2], i) => {
        const g = svgEl('g', { class: 'dv-lane' }, L.lanes);
        const band = svgEl('rect', { class: 'dv-lane__band', x: 250, y: y1, width: 1842, height: y2 - y1 }, g);
        svgEl('rect', { class: 'dv-lane__bar', x: 68, y: y1 + 8, width: 4, height: y2 - y1 - 16, rx: 2 }, g);
        const lab = foreign(g, 72, y1, 176, y2 - y1, 'dv-lane__label');
        lab.textContent = label;
        const sep = i < P.lanes.length - 1 ? svgEl('path', { class: 'dv-lane__sep', d: `M68 ${y2} H2092`, pathLength: 1 }, g) : null;
        lanes.push({ g, band, lab: lab.parentNode, sep, test: n => n.cy >= y1 && n.cy < y2, label });
      });
    } else if (P.vlanes) {
      const top = 330, bot = 1415;
      svgEl('rect', { class: 'dv-lanes__frame', x: 68, y: top, width: 2024, height: bot - top, rx: 6 }, L.lanes);
      svgEl('rect', { class: 'dv-lanes__col', x: 68, y: top, width: 2024, height: 58 }, L.lanes);
      P.vlanes.forEach(([label, x1, x2], i) => {
        const g = svgEl('g', { class: 'dv-lane' }, L.lanes);
        const band = svgEl('rect', { class: 'dv-lane__band', x: x1, y: top + 58, width: x2 - x1, height: bot - top - 58 }, g);
        const lab = foreign(g, x1, top, x2 - x1, 58, 'dv-lane__label dv-lane__label--v');
        lab.textContent = label;
        const sep = i < P.vlanes.length - 1 ? svgEl('path', { class: 'dv-lane__sep', d: `M${x2} ${top} V${bot}`, pathLength: 1 }, g) : null;
        lanes.push({ g, band, lab: lab.parentNode, sep, test: n => n.cx >= x1 && n.cx < x2, label });
      });
    }

    // ---------- nodes (or table cells) ----------
    let nodeSpecs = P.nodes || [];
    let edgeSpecs = P.edges || [];
    if (P.kind === 'table') {
      const T = P.table;
      svgEl('rect', { class: 'dv-lanes__frame', x: 68, y: T.top, width: 2024, height: T.head - T.top + T.rowH * T.rows.length, rx: 6 }, L.lanes);
      svgEl('rect', { class: 'dv-lanes__col', x: 68, y: T.top, width: 2024, height: T.head - T.top }, L.lanes);
      T.cols.forEach(([label, x1, x2], j) => {
        const g = svgEl('g', { class: 'dv-lane' }, L.lanes);
        const band = svgEl('rect', { class: 'dv-lane__band', x: x1, y: T.head, width: x2 - x1, height: T.rowH * T.rows.length }, g);
        const lab = foreign(g, x1, T.top, x2 - x1, T.head - T.top, 'dv-lane__label dv-lane__label--v');
        lab.textContent = label;
        const sep = j < T.cols.length - 1 ? svgEl('path', { class: 'dv-lane__sep', d: `M${x2} ${T.top} V${T.head + T.rowH * T.rows.length}`, pathLength: 1 }, g) : null;
        lanes.push({ g, band, lab: lab.parentNode, sep, test: n => n.cx >= x1 && n.cx < x2, label });
      });
      T.rows.forEach((row, i) => {
        const y1 = T.head + i * T.rowH;
        if (i) svgEl('path', { class: 'dv-grid', d: `M68 ${y1} H2092` }, L.lanes);
        row.forEach((text, j) => {
          const c = T.cols[j];
          nodeSpecs = nodeSpecs.concat([[`r${i}c${j}`, 'cell', c[1] + 6, y1 + 6, c[2] - 6, y1 + T.rowH - 6, text, j === 2 ? { b: 0 } : null]]);
          if (j) edgeSpecs = edgeSpecs.concat([[`r${i}c${j - 1}`, `r${i}c${j}`, { ghost: 1 }]]);
        });
      });
    }

    const nodes = nodeSpecs.map(([id, type, x1, y1, x2, y2, text, o]) => {
      o = o || {};
      const b = boxOf(x1, y1, x2, y2);
      b.type = type;
      const g = svgEl('g', { class: `dn dn--${type}` + (o.b ? ' dn--bold' : ''), 'data-id': id }, L.nodes);
      const inner = svgEl('g', { class: 'dn__inner' }, g);
      let glow = null, shape = null;
      if (type !== 'txt') {
        const d = shapePath(type, b);
        glow = svgEl('path', { class: 'dn__glow', d, filter: `url(#${p}glow)` }, inner);
        if (type === 'docs') {
          svgEl('path', { class: 'dn__shape dn__shape--back', d: docPath(x1, y1, x2 - 24, y2 - 20), fill: `url(#${p}card)` }, inner);
          svgEl('path', { class: 'dn__shape dn__shape--back', d: docPath(x1 + 12, y1 + 10, x2 - 12, y2 - 10), fill: `url(#${p}card)` }, inner);
        }
        shape = svgEl('path', { class: 'dn__shape', d, fill: type === 'cell' || type === 'note' ? null : `url(#${p}card)`, filter: type === 'cell' ? null : `url(#${p}shadow)`, pathLength: 1 }, inner);
        if (type === 'pre') {
          svgEl('path', { class: 'dn__deco', d: `M${x1 + 11} ${y1} V${y2} M${x2 - 11} ${y1} V${y2}` }, inner);
        } else if (type === 'db') {
          const ry = Math.min(14, b.h * 0.13);
          svgEl('path', { class: 'dn__deco', d: `M${x1} ${y1 + ry} A${b.w / 2} ${ry} 0 0 0 ${x2} ${y1 + ry}` }, inner);
        }
      }
      const tb = textBox(type, b);
      const div = foreign(inner, tb.x, tb.y, tb.w, tb.h, 'dn__text');
      richText(div, text);
      if (o.link) g.classList.add('dn--link');
      return { id, type, b, g, inner, glow, shape, div, text, link: o.link, lane: lanes.find(l => l.test(b)) || null, pending: 0 };
    });
    const nodeById = Object.fromEntries(nodes.map(n => [n.id, n]));

    // ---------- connectors ----------
    const edges = [];
    edgeSpecs.forEach(([from, to, o], idx) => {
      o = o || {};
      const A = nodeById[from], B = nodeById[to];
      if (!A || !B) { console.warn('[ProcessViz] missing node for edge', P.id, from, to); return; }
      const pts = o.p ? o.p.map(q => q.slice()) : autoRoute(A.b, B.b);
      const d = roundedPath(pts, 10);
      const g = svgEl('g', { class: 'de' + (o.ghost ? ' de--ghost' : '') }, L.edges);
      const base = svgEl('path', { class: 'de__base', d, pathLength: 1 }, g);
      const flow = o.ghost ? null : svgEl('path', { class: 'de__flow', d }, g);
      const hot = svgEl('path', { class: 'de__hot', d, pathLength: 1 }, g);
      const arrows = [];
      const addArrow = (tip, prev) => {
        const ang = Math.atan2(tip[1] - prev[1], tip[0] - prev[0]) * 180 / Math.PI;
        const ag = svgEl('g', { transform: `translate(${tip[0]} ${tip[1]}) rotate(${ang})` }, g);
        arrows.push(svgEl('path', { class: 'de__arrow', d: 'M0 0 L-17 -7.5 L-12 0 L-17 7.5 Z' }, ag));
      };
      if (!o.ghost && !o.na) addArrow(pts[pts.length - 1], pts[pts.length - 2]);
      if (!o.ghost && o.bi) addArrow(pts[0], pts[1]);
      let label = null;
      if (o.l) {
        const lp = o.lp || [(pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2 - 12];
        label = svgEl('text', { class: 'de__label' + (/^[+−-]$/.test(o.l) ? ' de__label--sign' : ''), x: lp[0], y: lp[1], 'text-anchor': 'middle', 'dominant-baseline': 'middle' }, L.labels);
        label.textContent = o.l;
      }
      const len = base.getTotalLength();
      edges.push({ idx, from, to, pts, g, base, flow, hot, arrows, label, len, ghost: !!o.ghost });
    });
    const outEdges = {};
    edges.forEach(e => { (outEdges[e.from] = outEdges[e.from] || []).push(e); });

    // ---------- footer ----------
    const footG = svgEl('g', { class: 'dv-foot' }, L.chrome);
    if (P.notes) richText(foreign(footG, 68, 1432, 2024, 60, 'dv-notes'), P.notes);
    svgEl('text', { class: 'dv-src', x: 68, y: 1512 }, footG).textContent = P.src || '';
    svgEl('text', { class: 'dv-no', x: 2092, y: 1512, 'text-anchor': 'end' }, footG).textContent = P.no || '';

    // ---------- text fitting (shrink until it fits its shape, like the original) ----------
    function fitText() {
      nodes.forEach(n => {
        const el = n.div, area = (n.b.w * n.b.h) * (n.type === 'dec' ? 0.4 : 0.8);
        const chars = el.textContent.length || 1;
        let fs = Math.max(11, Math.min(n.type === 'cell' ? 22 : 24, Math.sqrt(area / (chars * 0.62))));
        el.style.fontSize = fs + 'px';
        let guard = 30;
        while (guard-- > 0 && fs > 9 && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1)) {
          fs -= 0.75;
          el.style.fontSize = fs + 'px';
        }
      });
    }
    fitText();

    // ---------- flow analysis (drives reveal order and pulses) ----------
    const isStart = n => n.type === 'term' && /^Эхл/i.test(n.text);
    let starts = nodes.filter(isStart).map(n => n.id);
    if (!starts.length) {
      const hasIn = new Set(edges.map(e => e.to));
      starts = nodes.filter(n => !hasIn.has(n.id) && outEdges[n.id] && n.type !== 'note').map(n => n.id);
    }
    const level = {};
    const queue = starts.slice();
    starts.forEach(s => { level[s] = 0; });
    while (queue.length) {
      const id = queue.shift();
      (outEdges[id] || []).forEach(e => { if (level[e.to] == null) { level[e.to] = level[id] + 1; queue.push(e.to); } });
    }
    // Nodes not reachable from a start but with outgoing flow start their own wave.
    nodes.forEach(n => {
      if (level[n.id] == null && outEdges[n.id] && n.type !== 'note' && n.type !== 'txt') {
        starts.push(n.id); level[n.id] = 0;
        const q = [n.id];
        while (q.length) { const id = q.shift(); (outEdges[id] || []).forEach(e => { if (level[e.to] == null) { level[e.to] = level[id] + 1; q.push(e.to); } }); }
      }
    });
    const maxLevel = Math.max(1, ...Object.values(level));

    // ---------- camera ----------
    const fullView = { x: -10, y: 6, w: 2320, h: 1566 };  // leaves room for the top bar above the title
    const cam = new PanZoom(svg, fullView, { onClick: target => {
      const g = target.closest && target.closest('.dn');
      if (!g) return;
      const n = nodeById[g.getAttribute('data-id')];
      if (n.link && opts.onLink) opts.onLink(n.link);
    } });

    // ---------- reveal timeline ----------
    const tl = gsap.timeline({ paused: true });
    const gap = Math.max(0.2, Math.min(0.42, 4.2 / maxLevel));
    const T0 = 0.85;
    const nodeTime = {};
    const others = nodes.filter(n => level[n.id] == null).sort((a, b) => a.b.y1 - b.b.y1 || a.b.x1 - b.b.x1);
    others.forEach((n, i) => { nodeTime[n.id] = 0.45 + Math.min(i * 0.035, 1.4); });
    nodes.forEach(n => { if (level[n.id] != null) nodeTime[n.id] = T0 + level[n.id] * gap; });

    tl.from(titleG, { opacity: 0, duration: 0.9, ease: 'power1.out' }, 0);
    tl.fromTo([rule, accent], { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: 1.1, ease: 'power2.inOut', stagger: 0.15 }, 0.1);
    tl.from(headerCols, { opacity: 0, duration: 0.8, stagger: 0.08, ease: 'power1.out' }, 0.2);
    const seps = lanes.map(l => l.sep).filter(Boolean);
    if (seps.length) tl.fromTo(seps, { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: 1.0, stagger: 0.06, ease: 'power2.inOut' }, 0.3);
    if (lanes.length) tl.from(lanes.map(l => l.lab), { opacity: 0, duration: 0.8, stagger: 0.06, ease: 'power1.out' }, 0.35);
    nodes.forEach(n => {
      const t = nodeTime[n.id];
      tl.fromTo(n.inner, { opacity: 0 }, { opacity: 1, duration: 0.7, ease: 'power1.out' }, t);
      if (n.shape) tl.fromTo(n.shape, { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: 0.7, ease: 'power2.out' }, t + 0.05);
    });
    edges.forEach(e => {
      const t = (nodeTime[e.from] || 0.5) + 0.22;
      const dur = Math.max(0.28, Math.min(0.95, e.len / 1300));
      if (!e.ghost) {
        tl.fromTo(e.base, { strokeDashoffset: 1 }, { strokeDashoffset: 0, duration: dur, ease: 'power1.inOut' }, t);
        tl.fromTo(e.hot, { strokeDasharray: '0.1 1.2', strokeDashoffset: 0.1, opacity: 1 }, { strokeDashoffset: -1.05, duration: dur, ease: 'power1.inOut', immediateRender: false }, t);
        tl.set(e.hot, { opacity: 0, strokeDasharray: '0 1' }, t + dur);
        e.arrows.forEach(a => tl.fromTo(a, { opacity: 0 }, { opacity: 1, duration: 0.5, ease: 'power1.out' }, t + dur * 0.85));
        tl.fromTo(e.flow, { opacity: 0 }, { opacity: 1, duration: 0.6 }, t + dur);
      }
      if (e.label) tl.from(e.label, { opacity: 0, duration: 0.6 }, t + dur * 0.5);
    });
    tl.from(footG, { opacity: 0, duration: 0.8 }, Math.max(1.4, tl.duration() - 0.6));
    track(tl);

    // ---------- ambient particles on every connector ----------
    function startAmbient() {
      if (motion.reduced) return;
      edges.forEach(e => {
        if (e.ghost || e.len < 50) return;
        const count = e.len > 650 ? 2 : 1;
        for (let i = 0; i < count; i++) {
          const c = svgEl('circle', { class: 'dv-particle', r: 6, cx: 0, cy: 0, fill: `url(#${p}dot)` }, L.particles);
          const dur = Math.max(2.4, Math.min(14, e.len / 70));
          const tw = gsap.to(c, { duration: dur, ease: 'none', repeat: -1, motionPath: { path: e.base, align: e.base, alignOrigin: [0.5, 0.5] } });
          tw.progress((i / count + Math.random() * 0.5) % 1);
          track(tw);
        }
      });
    }

    // ---------- energy pulses that walk the real flow ----------
    let visited = new Set(), traveled = new Set(), inflight = 0;
    function lightLane(n) {
      lanes.forEach(l => l.g.classList.toggle('is-active', l === n.lane));
    }
    const reachable = Math.max(1, Object.keys(level).length);
    function activate(n, first) {
      if (!first) return;
      // Gentle illumination only: no scaling, no ripples, no popups.
      n.g.classList.remove('is-done');
      n.g.classList.add('is-lit');
      if (n.glow) track(gsap.to(n.glow, { opacity: 0.32, duration: 1.6, ease: 'sine.inOut' }));
      if (n.type !== 'txt') lightLane(n);
    }
    function markDone(n) {
      if (!n.g.classList.contains('is-lit')) return;
      n.g.classList.remove('is-lit');
      n.g.classList.add('is-done');
    }
    function arrive(id) {
      const n = nodeById[id];
      if (!n || !state.alive) return;
      const first = !visited.has(id);
      visited.add(id);
      activate(n, first);
      if (!first) return;
      inflight++;
      later(n.type === 'dec' ? 0.9 : 0.6, () => {
        const outs = (outEdges[id] || []).filter(e => !traveled.has(e.idx));
        n.pending = outs.length;
        outs.forEach(launch);
        if (!outs.length) later(2.4, () => markDone(n));
        inflight--;
        checkDone();
      });
    }
    function launch(e) {
      if (traveled.has(e.idx)) return;
      traveled.add(e.idx);
      inflight++;
      const dur = Math.max(1.0, Math.min(3.4, e.len / 300));
      e.g.classList.add('is-hot');
      if (e.label) e.label.classList.add('is-hot');
      const pulse = svgEl('g', { class: 'dv-pulse' }, L.particles);
      svgEl('circle', { r: 20, fill: `url(#${p}dot)`, opacity: 0.55 }, pulse);
      svgEl('circle', { r: 7, fill: `url(#${p}dot)` }, pulse);
      svgEl('circle', { r: 2.8, fill: '#fff' }, pulse);
      track(gsap.fromTo(e.hot, { strokeDasharray: '0 1', strokeDashoffset: 0, opacity: 1 }, { strokeDasharray: '1 0', duration: dur, ease: 'power1.inOut' }));
      track(gsap.to(pulse, {
        duration: dur, ease: 'power1.inOut',
        motionPath: { path: e.base, align: e.base, alignOrigin: [0.5, 0.5] },
        onComplete: () => {
          pulse.remove();
          track(gsap.to(e.hot, { opacity: 0, duration: 2.6, delay: 0.6, ease: 'sine.inOut', onComplete: () => { e.g.classList.remove('is-hot'); if (e.label) e.label.classList.remove('is-hot'); } }));
          const src = nodeById[e.from];
          if (src && --src.pending <= 0) markDone(src);
          inflight--;
          arrive(e.to);
          checkDone();
        }
      }));
    }
    function checkDone() {
      if (inflight === 0 && state.alive) later(3.5, cycle);
    }
    function cycle() {
      if (motion.reduced) return;
      nodes.forEach(n => { n.g.classList.remove('is-lit', 'is-done'); if (n.glow) track(gsap.to(n.glow, { opacity: 0, duration: 1.6, ease: 'sine.inOut' })); });
      visited = new Set(); traveled = new Set(); inflight = 0;
      starts.forEach((s, i) => { inflight++; later(i * 0.5, () => { inflight--; arrive(s); }); });
    }

    // ---------- Mode D: the shared cinematic engine (js/gl.js) drives this diagram ----------
    // The diagram offers the same interface as the unified map — a scene description (fxContext)
    // and walkthrough events (activate / travel / dwell / clear / playing / speed) — so the very
    // same WebGL engine renders its 3D cards, particles, shockwaves, ripples, scans, caustics and
    // completion. The walkthrough is derived from this page's own nodes and connectors.
    const cine = !!opts.cine;
    const isCard = n => !!n.shape && (n.type === 'proc' || n.type === 'pre' || n.type === 'term');
    const listeners = {};
    const emit = (ev, ...args) => (listeners[ev] || []).slice().forEach(fn => fn(...args));
    // walkthrough clock: playback speed and pause apply to it, the entrance and the effects alike
    const clock = { playing: true, speed: 1, pace: 1, travelPace: 1, items: new Set(), raf: 0, last: 0 };
    function clockTick(now) {
      const dt = clock.last ? Math.min(0.1, (now - clock.last) / 1000) : 0;
      clock.last = now;
      const adt = clock.playing ? dt * clock.speed : 0;
      clock.items.forEach(fn => fn(dt, adt));
      clock.raf = requestAnimationFrame(clockTick);
    }
    function wait(sec, tok, update) {
      return new Promise(resolve => {
        let t = 0;
        const fn = (dt, adt) => {
          if (!state.alive || (tok && tok.cancelled)) { clock.items.delete(fn); resolve(false); return; }
          t += adt;
          const p = sec > 0 ? Math.min(1, t / sec) : 1;
          if (update) update(p);
          if (p >= 1) { clock.items.delete(fn); resolve(true); }
        };
        clock.items.add(fn);
      });
    }
    const easeInOut = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
    const edgeKey = e => '~' + e.idx;   // node ids can look like 'e', so connectors get their own namespace
    const flowEdges = edges.filter(e => (P.kind === 'table' || !e.ghost) && nodeById[e.from] && nodeById[e.to]);
    const edgeByKey = Object.fromEntries(flowEdges.map(e => [edgeKey(e), e]));
    if (cine) nodes.forEach(n => { if (isCard(n)) n.g.classList.add('dn--gl'); });

    // Walkthrough scenarios from the real graph: from each start follow untravelled connectors
    // (first branch first); every remaining branch then becomes its own scenario starting where
    // it leaves the flow, until every connector has been travelled once.
    function buildScenarios() {
      const outs = {};
      flowEdges.forEach(e => (outs[e.from] = outs[e.from] || []).push(e));
      const used = new Set(), list = [];
      const walk = from => {
        const path = [from], seen = new Set([from]);
        let at = from;
        for (;;) {
          const e = (outs[at] || []).find(x => !used.has(x.idx));
          if (!e) break;
          used.add(e.idx);
          path.push(edgeKey(e), e.to);
          if (seen.has(e.to)) break;   // a return path closes the loop
          seen.add(e.to);
          at = e.to;
        }
        return path;
      };
      starts.forEach(s => { if (nodeById[s]) { const p = walk(s); if (p.length > 1) list.push(p); } });
      for (let guard = 0; guard < 400; guard++) {
        const e = flowEdges.find(x => !used.has(x.idx));
        if (!e) break;
        const p = walk(e.from);
        if (p.length > 1) list.push(p); else used.add(e.idx);
      }
      return list;
    }
    const scenarios = cine ? buildScenarios() : [];

    let tourTok = null, activeId = null;
    const visible = id => { const n = nodeById[id]; return !n || (parseFloat(getComputedStyle(n.inner).opacity) || 0) > 0.98; };
    async function untilVisible(id, tok) {   // a card is on screen before energy reaches it
      while (state.alive && !(tok && tok.cancelled) && !visible(id)) await wait(0.05, tok);
    }
    function clearVisited() {
      nodes.forEach(n => { n.g.classList.remove('is-lit', 'is-done'); if (n.glow) track(gsap.to(n.glow, { opacity: 0, duration: 1.0, ease: 'sine.inOut' })); });
      lanes.forEach(l => l.g.classList.remove('is-active'));
      activeId = null;
      emit('clear');
    }
    function setActive(id) {
      const prev = activeId && nodeById[activeId];
      if (prev && activeId !== id) {
        prev.g.classList.remove('is-lit'); prev.g.classList.add('is-done');
        if (prev.glow) track(gsap.to(prev.glow, { opacity: 0, duration: 1.0, ease: 'sine.inOut' }));
      }
      const n = nodeById[id];
      activeId = id;
      n.g.classList.remove('is-done'); n.g.classList.add('is-lit');
      if (n.glow) track(gsap.to(n.glow, { opacity: 0.32, duration: 0.8, ease: 'sine.inOut' }));
      if (n.type !== 'txt') lightLane(n);
      emit('activate', id);
    }
    async function travel(e, tok) {
      const id = edgeKey(e);
      e.g.classList.add('is-hot');
      if (e.label) e.label.classList.add('is-hot');
      emit('travel', id, 0, 'start');
      const dur = Math.min(2.6, Math.max(1.1, e.len / 150)) * clock.travelPace;
      const ok = await wait(dur, tok, p => emit('travel', id, easeInOut(p), 'progress'));
      emit('travel', id, 1, 'end');
      wait(0.9).then(() => { e.g.classList.remove('is-hot'); if (e.label) e.label.classList.remove('is-hot'); });
      return ok;
    }
    async function runTour() {
      if (!scenarios.length) return;
      if (tourTok) tourTok.cancelled = true;
      const tok = (tourTok = { cancelled: false });
      for (let si = 0; !tok.cancelled && state.alive; si++) {
        const path = scenarios[si % scenarios.length];
        clearVisited();
        for (let i = 0; i < path.length; i++) {
          if (tok.cancelled || !state.alive) return;
          const item = path[i], e = edgeByKey[item];
          if (e) {
            await untilVisible(e.to, tok);
            if (tok.cancelled) return;
            await travel(e, tok);
          } else {
            await untilVisible(item, tok);
            if (tok.cancelled) return;
            setActive(item);
            // the end of a scenario is its completion: the engine sweeps the travelled path
            const hold = { extra: 0, complete: i === path.length - 1 && path.length > 1 };
            const dwell = (isCard(nodeById[item]) ? 2.2 : 1.6) * clock.pace;
            emit('dwell', item, dwell, path[i + 1] || null, hold);
            await wait(dwell + Math.max(0, hold.extra), tok);
          }
        }
        await wait(1.2, tok);
        await wait(0.4, tok);
      }
    }

    // scene description for the engine (read once when it attaches, before it hides the SVG fills)
    const parseRGBA = str => { const m = String(str).match(/rgba?\(([^)]+)\)/); if (!m) return [0, 0, 0, 0]; const v = m[1].split(',').map(Number); return [v[0] / 255, v[1] / 255, v[2] / 255, v.length > 3 ? v[3] : 1]; };
    function fxContext() {
      const fxNodes = {}, fxEdges = {};
      nodes.forEach(n => {
        if (n.type === 'txt') return;
        fxNodes[n.id] = { x: n.b.x, y: n.b.y, w: n.b.w, h: n.b.h, r: n.type === 'term' ? Math.min(n.b.h / 2, 24) : n.type === 'note' ? 8 : 3,
          kind: isCard(n) ? 'step' : 'ext', lane: n.lane ? 'L' + lanes.indexOf(n.lane) : null, data: { title: n.text }, inner: n.inner };
      });
      flowEdges.forEach(e => { const smp = PV.util.samplePath(e.base, 3); fxEdges[edgeKey(e)] = { at: smp.at, len: smp.len, from: e.from, to: e.to, kind: 'flow', base: e.base }; });
      const rectOf = el => ({ x: +el.getAttribute('x'), y: +el.getAttribute('y'), w: +el.getAttribute('width'), h: +el.getAttribute('height'), r: +(el.getAttribute('rx') || 0) });
      const rects = Array.from(svg.querySelectorAll('.dv-header__band, .dv-lanes__frame, .dv-lanes__col'))
        .map(el => { const cs = getComputedStyle(el); const c = parseRGBA(cs.fill); c[3] *= parseFloat(cs.opacity) || 1; return Object.assign(rectOf(el), { rgba: c, el }); });
      return {
        svg, container: host, sheet, width: W, height: H, reduced: () => motion.reduced,
        nodes: fxNodes, edges: fxEdges,
        lanes: lanes.map((l, i) => Object.assign(rectOf(l.band), { id: 'L' + i, label: l.label, r: 0 })),
        labels: edges.filter(e => e.label).map(e => { const bb = e.label.getBBox(); return { x: bb.x - 2, y: bb.y - 2, w: bb.width + 4, h: bb.height + 4 }; }),
        obstacles: [{ x: 0, y: 0, w: W, h: 322 }].concat(P.vlanes || P.kind === 'table' ? [{ x: 68, y: 330, w: 2024, h: 58 }] : []),
        look: {
          bg: { rx: 1300, ry: 900, cx: 0.5, cy: 0.45, c0: [246, 248, 250], c1: [232, 235, 239], c2: [217, 222, 227], stop: 0.6 },
          grid: { pitch: 46, width: 0.4, alpha: 0.5, color: [211, 217, 222] },
          sheet: { x: 22, y: 60, w: W - 150, h: H - 80, r: 22, fill: 0.62, stroke: 0.95, strokeW: 1.5 },
          rects, laneTint: 0.05
        },
        activeNode: () => activeId,
        activeLane: () => { const l = lanes.find(x => x.g.classList.contains('is-active')); return l ? 'L' + lanes.indexOf(l) : null; }
      };
    }

    // ---------- lifecycle ----------
    function intro() {
      if (cine) { clock.last = 0; clock.raf = requestAnimationFrame(clockTick); tl.timeScale(clock.speed); runTour(); }
      if (motion.reduced) {
        tl.progress(1);
        state.introDone = true;
        return Promise.resolve();
      }
      cam.set(fullView);   // stationary camera: no automatic zoom or pan
      return new Promise(resolve => {
        tl.eventCallback('onComplete', () => {
          anims.delete(tl);
          state.introDone = true;
          if (!cine) { startAmbient(); later(0.4, cycle); }   // Mode D: the walkthrough already runs alongside the entrance
          resolve();
        });
        tl.play(0);
      });
    }
    function setPlaying(on) {
      state.playing = on;
      host.classList.toggle('is-paused', !on);
      anims.forEach(t => (on ? t.resume() : t.pause()));
      clock.playing = on;
      emit('playing', on);
    }
    function setSpeed(s) {
      clock.speed = s > 0 ? s : 1;
      tl.timeScale(clock.speed);
      emit('speed', clock.speed);
    }
    function setCompare(on) {
      state.compare = on;
      host.classList.toggle('is-compare', on);
      gsap.to(scan, { attr: { opacity: on ? 0.5 : 0 }, duration: 0.5 });
    }
    const onMotion = v => {
      host.classList.toggle('is-reduced', v);
      if (v) { anims.forEach(t => { if (t !== tl) t.kill(); }); anims.clear(); L.particles.innerHTML = ''; tl.progress(1); if (!cine) nodes.forEach(n => n.g.classList.remove('is-lit')); }
      else if (state.introDone && !cine) { startAmbient(); later(0.3, cycle); }
    };
    motion.listeners.add(onMotion);
    host.classList.toggle('is-reduced', motion.reduced);

    return {
      page: P,
      svg,
      camera: cam,
      intro,
      play: () => setPlaying(true),
      pause: () => setPlaying(false),
      isPlaying: () => state.playing,
      setCompare,
      isCompare: () => state.compare,
      fit: () => cam.fit(),
      zoomBy: f => cam.zoomBy(f),
      // engine interface (same as the unified map's hub)
      fxContext,
      on(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
      off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter(f => f !== fn); },
      setPace(p, travelP) { clock.pace = p > 0 ? p : 1; clock.travelPace = travelP > 0 ? travelP : clock.pace; },
      setSpeed,
      getSpeed: () => clock.speed,
      scenarios: () => scenarios.map(s => s.slice()),
      destroy() {
        state.alive = false;
        if (tourTok) tourTok.cancelled = true;
        cancelAnimationFrame(clock.raf);
        clock.items.clear();
        motion.listeners.delete(onMotion);
        anims.forEach(t => t.kill());
        anims.clear();
        tl.kill();
        cam.destroy();
        host.innerHTML = '';
        host.classList.remove('dv', 'is-paused', 'is-compare', 'is-reduced');
      }
    };
  }

  PV.createDetail = create;
})(window.ProcessViz);
