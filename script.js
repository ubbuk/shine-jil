/*
 * App controller — the unified company map (PDF p.37) is the navigation canvas.
 * Clicking a block zooms into it and expands it into the detailed diagrams
 * that belong to it (data/registry.js → PROCESS_GROUPS); the way back reverses
 * the same motion. Embeddable: ProcessViz.mount(element).
 */
(function () {
  'use strict';
  const PV = window.ProcessViz;
  const U = PV.util;
  gsap.registerPlugin(MotionPathPlugin);

  const UNIFIED = Object.assign({}, window.PROCESS_DIAGRAMS.p37);
  UNIFIED.review = (UNIFIED.review || []).concat(window.PROCESS_REVIEW || []);
  const PAGES = window.PROCESS_PAGES;
  const GROUPS = window.PROCESS_GROUPS;
  const SOURCES = window.PROCESS_SOURCES;

  const groupOf = pageId => Object.keys(GROUPS).find(k => GROUPS[k].pages.includes(pageId));
  const docNo = P => parseInt(P.no, 10);
  // Хавсралт №2 in its official order (01/35 … 35/35 — the PDF stores these pages in reverse, 35 → 1)
  const ORDER = Object.values(PAGES).sort((a, b) => docNo(a) - docNo(b)).map(P => P.id);

  function mount(root) {
    root.classList.add('app');
    root.innerHTML = '';
    const hubEl = U.htmlEl('div', 'app-hub', null, root);
    const detailEl = U.htmlEl('div', 'app-detail', null, root);
    detailEl.hidden = true;
    const sourcesEl = U.htmlEl('div', 'app-sources', null, root);
    let srcRefs = null;   // source panel parts (built on first open)
    sourcesEl.hidden = true;

    const hub = PV.createHub(hubEl, UNIFIED, {
      groups: GROUPS,
      pages: PAGES,
      onOpen: id => open(id),
      onSources: () => showSources(),
      fullscreenTarget: root
    });

    // Optional cinematic effects layer on the unified map (disable with ?fx=off).
    const fx = PV.fx && new URLSearchParams(location.search).get('fx') !== 'off' ? PV.fx.attach(hub) : null;
    // WebGL rendering modes beneath the SVG, main map only (?gl=a|b|c, ?gl=off for the original).
    let gl = null;
    const glModes = PV.gl && PV.gl.supported() ? ['off', 'a', 'b', 'c', 'd'] : null;
    const glBtns = {};
    function setGlMode(m) {
      if (!glModes) return;
      if (gl && gl.mode === m) return;
      if (gl) { gl.detach(); gl = null; }
      if (m !== 'off') gl = PV.gl.attach(hub, m);
      const cur = gl ? gl.mode : 'off';
      root.classList.toggle('theme-silver', cur === 'd');   // Mode D (default): Silver Blue Industrial surround
      Object.keys(glBtns).forEach(k => glBtns[k].classList.toggle('is-on', k === cur));
      const q = new URLSearchParams(location.search);
      q.set('gl', cur);
      history.replaceState(null, '', location.pathname + '?' + q + location.hash);
    }
    if (glModes) {
      const hubUi = hubEl.querySelector('.pv-ui');
      const group = U.htmlEl('div', 'gl-modes', null, null);
      glModes.forEach((m, i) => {
        const b = U.htmlEl('button', 'pv-btn gl-mode', m === 'off' ? 'Анхны' : m.toUpperCase(), group);
        b.type = 'button';
        b.title = (m === 'off' ? 'Анхны хувилбар' : m.toUpperCase() + ' · ' + PV.gl.modes[m]) + ' (' + (i + 1) + ')';
        b.addEventListener('click', e => { e.stopPropagation(); setGlMode(m); });
        glBtns[m] = b;
      });
      hubUi.insertBefore(U.htmlEl('div', 'pv-sep', null, null), hubUi.firstChild);
      hubUi.insertBefore(group, hubUi.firstChild);
      const want = new URLSearchParams(location.search).get('gl');
      setGlMode(glModes.includes(want) ? want : 'd');
    }

    // Playback speed shared by the unified map and every detail diagram (entrance + walkthrough +
    // effects); one control in each toolbar; ?speed=1|1.25|1.5|2.
    const SPEEDS = [1, 1.25, 1.5, 2];
    const speedControls = [];
    let speed = 1.5;
    const fmtSpeed = s => String(s).replace('.', ',') + '×';
    function setSpeed(s) {
      speed = s;
      if (hub.setSpeed) hub.setSpeed(s);
      if (cur && cur.viz && cur.viz.setSpeed) cur.viz.setSpeed(s);
      speedControls.forEach(c => {
        c.btn.textContent = fmtSpeed(s);
        c.menu.querySelectorAll('button').forEach(b => b.classList.toggle('is-on', +b.dataset.speed === s));
      });
      const q = new URLSearchParams(location.search);
      q.set('speed', s);
      history.replaceState(null, '', location.pathname + '?' + q + location.hash);
    }
    function speedControl(uiEl, afterBtn) {
      const wrap = U.htmlEl('div', 'pv-speed', null, null);
      const btn = U.htmlEl('button', 'pv-btn pv-speed__btn', fmtSpeed(speed), wrap);
      btn.type = 'button';
      btn.title = 'Тоглуулах хурд';
      btn.setAttribute('aria-haspopup', 'true');
      const menu = U.htmlEl('div', 'pv-speed__menu', null, wrap);
      menu.hidden = true;
      SPEEDS.forEach(s => {
        const b = U.htmlEl('button', 'pv-btn', fmtSpeed(s), menu);
        b.type = 'button'; b.dataset.speed = s;
        b.addEventListener('click', e => { e.stopPropagation(); setSpeed(s); menu.hidden = true; });
      });
      btn.addEventListener('click', e => { e.stopPropagation(); menu.hidden = !menu.hidden; });
      document.addEventListener('pointerdown', e => { if (!wrap.contains(e.target)) menu.hidden = true; });
      uiEl.insertBefore(wrap, afterBtn ? afterBtn.nextSibling : uiEl.firstChild);
      speedControls.push({ btn, menu });
    }
    const hubUi = hubEl.querySelector('.pv-ui');
    speedControl(hubUi, hubUi.querySelector('.pv-btn[title^="Түр зогсоох"]'));

    // Official documents on the main page: the order and its two annexes. The bar sits in the diagram's
    // header, in the free space between the title and the approval text, so it never covers text.
    const hubSvg = hubEl.querySelector('.pv-svg');
    const titleBox = hubSvg.querySelector('.pv-title').getBBox();
    const apprX = Math.min(...Array.from(hubSvg.querySelectorAll('.pv-approval')).map(t => t.getBBox().x));
    const navX = titleBox.x + titleBox.width + 24, navW = Math.max(200, apprX - 24 - navX);
    const navFo = U.svgEl('foreignObject', { x: navX, y: titleBox.y - 2, width: navW, height: titleBox.height + 8, class: 'pv-nav-fo' }, hubSvg.querySelector('.pv-layer--header'));
    const navBar = U.htmlEl('div', 'pv-nav', null, null);
    navFo.appendChild(navBar);
    navBar.addEventListener('pointerdown', e => e.stopPropagation());   // a click here is not a map drag
    navBar.setAttribute('role', 'navigation');
    navBar.setAttribute('aria-label', 'Тушаал ба хавсралтууд');
    [['Тушаал', 'Гүйцэтгэх захирлын 2026.12.24-ний А-59/26 тушаал (эх PDF х.38)', () => showSources('order')],
     ['Хавсралт №1', 'Компанийн үйл ажиллагааны нэгдсэн зураглал (эх PDF х.37)', () => { if (!sourcesEl.hidden) hideSources(); hub.fit(); }],
     ['Хавсралт №2', 'Үйл ажиллагааны процессын зураглал: нүүр хуудас ба 35 процесс (эх PDF х.36, 35–1)', () => showSources('annex2')]]
      .forEach(([label, title, fn]) => {
        const b = U.htmlEl('button', 'pv-btn pv-nav__btn', label, navBar);
        b.type = 'button'; b.title = title;
        b.addEventListener('click', e => { e.stopPropagation(); fn(); });
      });

    // ---------- detail chrome ----------
    const top = U.htmlEl('div', 'dv-top', null, detailEl);
    const backBtn = U.iconButton(top, 'back', 'Нэгдсэн зураглал руу буцах (Esc)', () => close(), 'dv-back');
    const crumb = U.htmlEl('div', 'dv-crumb', null, top);
    const chips = U.htmlEl('div', 'dv-chips', null, top);
    // Хавсралт №2 navigation: back to the list, previous / next process in official order, PDF page
    const dvNav = U.htmlEl('div', 'dv-nav', null, top);
    const navList = U.htmlEl('button', 'dv-nav__list', 'Жагсаалт', dvNav);
    const navPrev = U.htmlEl('button', null, '‹ Өмнөх', dvNav);
    const navPdf = U.htmlEl('span', 'dv-nav__pdf', null, dvNav);
    const navNext = U.htmlEl('button', null, 'Дараах ›', dvNav);
    [navList, navPrev, navNext].forEach(b => { b.type = 'button'; });
    navList.title = 'Хавсралт №2 · процессын жагсаалт руу буцах';
    navList.addEventListener('click', () => close().then(() => showSources('annex2')));
    navPrev.addEventListener('click', () => { const i = ORDER.indexOf(cur.pageId); if (i > 0) switchPage(ORDER[i - 1]); });
    navNext.addEventListener('click', () => { const i = ORDER.indexOf(cur.pageId); if (i < ORDER.length - 1) switchPage(ORDER[i + 1]); });
    const stage = U.htmlEl('div', 'dv-stage', null, detailEl);
    const caption = U.htmlEl('div', 'pv-caption dv-caption', null, detailEl);
    caption.setAttribute('aria-live', 'polite');
    const capLane = U.htmlEl('div', 'pv-caption__scenario', null, caption);
    const capText = U.htmlEl('div', 'pv-caption__step', null, caption);
    const ui = U.htmlEl('div', 'pv-ui dv-ui', null, detailEl);
    const btnPlay = U.iconButton(ui, 'pause', 'Түр зогсоох / тоглуулах (Space)', () => setPlaying(!cur.viz.isPlaying()));
    const btnScan = U.iconButton(ui, 'scan', 'Эх скантай давхцуулж харах (S)', () => { cur.viz.setCompare(!cur.viz.isCompare()); btnScan.classList.toggle('is-on', cur.viz.isCompare()); });
    U.htmlEl('div', 'pv-sep', null, ui);
    U.iconButton(ui, 'zoomOut', 'Багасгах (−)', () => cur.viz.zoomBy(1.35));
    U.iconButton(ui, 'fit', 'Бүтнээр харах (0)', () => cur.viz.fit());
    U.iconButton(ui, 'zoomIn', 'Томруулах (+)', () => cur.viz.zoomBy(1 / 1.35));
    U.htmlEl('div', 'pv-sep', null, ui);
    const btnMotion = U.iconButton(ui, 'motion', 'Хөдөлгөөн багасгах', () => U.motion.set(!U.motion.reduced));
    U.iconButton(ui, 'full', 'Бүтэн дэлгэц (F)', () => U.toggleFullscreen(root));
    const syncMotionBtn = v => btnMotion.classList.toggle('is-on', v);
    U.motion.listeners.add(syncMotionBtn);
    syncMotionBtn(U.motion.reduced);

    let cur = null;   // { groupId, pageId, viz }
    speedControl(ui, btnPlay);
    const wantSpeed = parseFloat(new URLSearchParams(location.search).get('speed'));
    setSpeed(SPEEDS.includes(wantSpeed) ? wantSpeed : 1.5);
    let busy = false;
    const dur = s => (U.motion.reduced ? 0.01 : s);

    function setCaption(text, lane) {
      capLane.textContent = lane || '';
      capText.textContent = text;
      caption.classList.add('is-visible');
    }
    function setPlaying(on) {
      if (!cur) return;
      on ? cur.viz.play() : cur.viz.pause();
      U.setIcon(btnPlay, on ? 'pause' : 'play');
    }

    function buildTop(groupId, pageId) {
      const block = hub.nodeData(groupId);
      crumb.innerHTML = '';
      const rootLink = U.htmlEl('button', 'dv-crumb__root', 'Нэгдсэн зураглал', crumb);
      rootLink.type = 'button';
      rootLink.addEventListener('click', () => close());
      U.htmlEl('span', 'dv-crumb__sep', '›', crumb);
      const blk = U.htmlEl('span', 'dv-crumb__block', null, crumb);
      if (block.num) U.htmlEl('b', null, block.num, blk);
      blk.appendChild(document.createTextNode(block.title || block.label));
      chips.innerHTML = '';
      GROUPS[groupId].pages.forEach(pid => {
        const P = PAGES[pid];
        const c = U.htmlEl('button', 'dv-chip' + (pid === pageId ? ' is-current' : ''), null, chips);
        c.type = 'button';
        c.dataset.page = pid;
        U.htmlEl('span', 'dv-chip__no', P.no.replace(/\s/g, ''), c);
        U.htmlEl('span', 'dv-chip__title', P.title, c);
        c.title = P.title + ' — PDF х.' + P.page;
        c.addEventListener('click', () => switchPage(pid));
      });
      const curChip = chips.querySelector('.is-current');
      if (curChip) curChip.scrollIntoView({ block: 'nearest', inline: 'center' });
      const P = PAGES[pageId], i = ORDER.indexOf(pageId);
      navPdf.textContent = P.no.replace(/\s/g, '') + ' · PDF х.' + P.page;
      navPrev.disabled = i <= 0;
      navNext.disabled = i >= ORDER.length - 1;
      navPrev.title = i > 0 ? 'Өмнөх процесс: ' + PAGES[ORDER[i - 1]].title : '';
      navNext.title = i < ORDER.length - 1 ? 'Дараагийн процесс: ' + PAGES[ORDER[i + 1]].title : '';
    }

    // A detail diagram's cinematic engine lives exactly as long as the diagram itself.
    function destroyViz(viz) {
      if (viz.gl) { viz.gl.detach(); viz.gl = null; }
      viz.destroy();
    }
    function mountPage(pageId) {
      if (cur && cur.viz) destroyViz(cur.viz);
      caption.classList.remove('is-visible');
      const cine = !!(gl && gl.mode === 'd');   // Mode D: the shared engine drives every detail diagram
      const viz = PV.createDetail(stage, PAGES[pageId], {
        onLink: pid => switchPage(pid),
        cine
      });
      viz.setSpeed(speed);
      viz.gl = cine ? PV.gl.attach(viz, 'd') : null;
      btnScan.classList.remove('is-on');
      U.setIcon(btnPlay, 'pause');
      return viz;
    }

    function insetFor(r) {
      const R = root.getBoundingClientRect();
      const t = Math.max(0, r.top - R.top), l = Math.max(0, r.left - R.left);
      const b = Math.max(0, R.bottom - r.bottom), rt = Math.max(0, R.right - r.right);
      return `inset(${t}px ${rt}px ${b}px ${l}px round 14px)`;
    }

    async function open(groupId, pageId, opts) {
      if (busy || !GROUPS[groupId]) return;
      busy = true;
      opts = opts || {};
      pageId = pageId || GROUPS[groupId].pages[0];
      hub.setActive(false);
      hub.pause();
      if (!opts.instant) await hub.focusNode(groupId, dur(0.95));
      const startClip = insetFor(hub.nodeRect(groupId));
      detailEl.hidden = false;
      buildTop(groupId, pageId);
      cur = { groupId, pageId, viz: mountPage(pageId) };
      history.replaceState(null, '', '#' + pageId);
      gsap.set(detailEl, { clipPath: startClip, opacity: 0 });
      gsap.set(stage, { scale: 1.06, transformOrigin: '50% 50%' });
      const tl = gsap.timeline();
      tl.to(detailEl, { clipPath: 'inset(0px 0px 0px 0px round 0px)', opacity: 1, duration: dur(0.95), ease: 'power3.inOut' }, 0)
        .to(stage, { scale: 1, duration: dur(1.2), ease: 'power3.out' }, 0)
        .to(hubEl, { opacity: 0, filter: 'blur(10px)', scale: 1.05, duration: dur(0.9), ease: 'power2.inOut' }, 0)
        .from(top, { y: -30, opacity: 0, duration: dur(0.6), ease: 'power2.out' }, 0.5)
        .from(ui, { y: 30, opacity: 0, duration: dur(0.6), ease: 'power2.out' }, 0.55)
        .call(() => cur.viz.intro(), null, 0.3);   // the diagram builds itself while the block expands
      await tl;
      hubEl.style.visibility = 'hidden';
      gsap.set(detailEl, { clearProps: 'clipPath' });
      busy = false;
      root.focus({ preventScroll: true });
    }

    async function close() {
      if (busy || !cur) return;
      busy = true;
      cur.viz.pause();
      caption.classList.remove('is-visible');
      hubEl.style.visibility = 'visible';
      gsap.set(hubEl, { scale: 1 });
      const endClip = insetFor(hub.nodeRect(cur.groupId));
      gsap.set(hubEl, { scale: 1.05 });
      const tl = gsap.timeline();
      tl.fromTo(detailEl, { clipPath: 'inset(0px 0px 0px 0px round 0px)' }, { clipPath: endClip, opacity: 0, duration: dur(0.85), ease: 'power3.inOut' }, 0)
        .to(stage, { scale: 0.96, duration: dur(0.85), ease: 'power3.inOut' }, 0)
        .to(hubEl, { opacity: 1, filter: 'blur(0px)', scale: 1, duration: dur(0.85), ease: 'power2.inOut' }, 0);
      await tl;
      destroyViz(cur.viz);
      cur = null;
      detailEl.hidden = true;
      gsap.set([detailEl, stage, hubEl], { clearProps: 'all' });
      history.replaceState(null, '', location.pathname + location.search);
      hub.setActive(true);
      await hub.fit(dur(1.2));
      hub.play();
      busy = false;
      root.focus({ preventScroll: true });
    }

    async function switchPage(pageId) {
      if (busy || !cur || pageId === cur.pageId) return;
      busy = true;
      const inGroup = GROUPS[cur.groupId].pages.includes(pageId);
      const dir = inGroup && GROUPS[cur.groupId].pages.indexOf(pageId) < GROUPS[cur.groupId].pages.indexOf(cur.pageId) ? -1 : 1;
      await gsap.to(stage, { opacity: 0, duration: dur(0.35), ease: 'power1.in' });
      if (!inGroup) cur.groupId = groupOf(pageId);
      cur.pageId = pageId;
      buildTop(cur.groupId, pageId);
      cur.viz = mountPage(pageId);
      history.replaceState(null, '', '#' + pageId);
      cur.viz.intro();
      await gsap.fromTo(stage, { opacity: 0 }, { opacity: 1, duration: dur(0.5), ease: 'power1.out' });
      busy = false;
    }

    // ---------- official source documents + full index ----------
    function buildSources() {
      sourcesEl.innerHTML = '';
      const panel = U.htmlEl('div', 'src-panel', null, sourcesEl);
      const head = U.htmlEl('div', 'src-head', null, panel);
      U.htmlEl('h2', null, 'Эх баримт', head);
      U.htmlEl('p', null, '“Улаанбаатар БҮК” ХК · А Тушаал.pdf (38 хуудас)', head);
      U.iconButton(head, 'close', 'Хаах (Esc)', hideSources, 'src-close');
      const body = U.htmlEl('div', 'src-body', null, panel);
      const left = U.htmlEl('div', 'src-left', null, body);
      const viewer = U.htmlEl('div', 'src-viewer', null, body);

      U.htmlEl('h3', null, 'Албан ёсны хуудсууд', left);
      const cards = U.htmlEl('div', 'src-cards', null, left);
      const entries = [['order', 'Тушаал', SOURCES.order], ['cover', 'Хавсралт №2 · нүүр', SOURCES.cover], ['unified', 'Хавсралт №1', SOURCES.unified]];
      entries.forEach(([key, kicker, s]) => {
        const c = U.htmlEl('button', 'src-card', null, cards);
        c.type = 'button';
        const img = U.htmlEl('img', null, null, c);
        img.src = s.scan; img.alt = s.title; img.loading = 'lazy';
        const t = U.htmlEl('span', 'src-card__text', null, c);
        U.htmlEl('small', null, kicker + ' · PDF х.' + s.page, t);
        U.htmlEl('span', null, s.title, t);
        c.addEventListener('click', () => { cards.querySelectorAll('.src-card').forEach(x => x.classList.toggle('is-current', x === c)); showSource(viewer, key); });
      });

      const listHead = U.htmlEl('h3', null, 'Хавсралт №2 · 35 процессын зураглал', left);
      // search over number, verbatim title, PDF page and the block it belongs to
      const search = U.htmlEl('input', 'src-search', null, left);
      search.type = 'search';
      search.placeholder = 'Процесс хайх: нэр, дугаар, PDF хуудас…';
      search.setAttribute('aria-label', 'Процесс хайх');
      const list = U.htmlEl('ol', 'src-list', null, left);
      const empty = U.htmlEl('p', 'src-empty', 'Илэрц олдсонгүй.', left);
      empty.hidden = true;
      const items = ORDER.map(pid => {
        const P = PAGES[pid];
        const li = U.htmlEl('li', null, null, list);
        const b = U.htmlEl('button', null, null, li);
        b.type = 'button';
        U.htmlEl('span', 'src-list__no', P.no.replace(/\s/g, ''), b);
        U.htmlEl('span', 'src-list__title', P.title, b);
        const block = hub.nodeData(groupOf(P.id));
        const meta = U.htmlEl('span', 'src-list__block', null, b);
        U.htmlEl('span', 'src-list__pdf', 'PDF х.' + P.page, meta);
        meta.appendChild(document.createTextNode((block.num ? block.num + ' ' : '') + (block.title || block.label)));
        if (P.kind === 'table') U.htmlEl('span', 'src-list__tag', 'хүснэгт', meta);
        b.addEventListener('click', () => { hideSources(); open(groupOf(P.id), P.id); });
        return { li, text: [P.no, P.no.replace(/\s/g, ''), P.title, 'PDF х.' + P.page, 'х.' + P.page, block.num || '', block.title || block.label || ''].join(' ').toLowerCase() };
      });
      search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        let shown = 0;
        items.forEach(it => { const on = !q || it.text.includes(q); it.li.hidden = !on; if (on) shown++; });
        empty.hidden = shown > 0;
      });
      srcRefs = { cards, search, listHead };
      cards.firstChild.click();
    }

    function showSource(viewer, key) {
      const s = SOURCES[key];
      viewer.innerHTML = '';
      const doc = U.htmlEl('article', 'src-doc', null, viewer);
      if (key === 'order') {
        U.htmlEl('p', 'src-doc__company', s.company, doc);
        const meta = U.htmlEl('p', 'src-doc__meta', null, doc);
        s.meta.forEach(m => U.htmlEl('span', null, m, meta));
        U.htmlEl('h4', null, s.subject, doc);
        U.htmlEl('p', null, s.preamble, doc);
        const ol = U.htmlEl('ol', null, null, doc);
        s.items.forEach(t => U.htmlEl('li', null, t, ol));
        U.htmlEl('p', 'src-doc__signer', s.signer, doc);
        U.htmlEl('p', 'src-doc__note', s.review, doc);
      } else if (key === 'cover') {
        const cover = U.htmlEl('div', 'src-cover', null, doc);
        U.htmlEl('p', 'src-cover__company', s.company, cover);
        U.htmlEl('h4', null, s.title, cover);
        U.htmlEl('p', 'src-cover__sub', s.subtitle, cover);
        const flow = U.htmlEl('div', 'src-cover__flow', null, cover);
        s.legend.forEach((t, i) => { if (i) U.htmlEl('span', 'src-cover__arrow', '→', flow); U.htmlEl('span', 'src-cover__box src-cover__box--' + i, t, flow); });
        U.htmlEl('p', 'src-cover__approval', s.approval + ' · ' + s.year, cover);
      } else {
        U.htmlEl('h4', null, s.title, doc);
        U.htmlEl('p', null, 'Хавсралт №1 — энэ зураглал нь интерактив нэгдсэн зураглалын эх хуудас.', doc);
        const go = U.htmlEl('button', 'src-go', 'Нэгдсэн зураглал руу', doc);
        go.type = 'button';
        go.addEventListener('click', hideSources);
      }
      const fig = U.htmlEl('figure', 'src-scan', null, viewer);
      const img = U.htmlEl('img', null, null, fig);
      img.src = s.scan;
      img.alt = 'Эх скан, PDF х.' + s.page;
      U.htmlEl('figcaption', null, 'Эх скан · PDF х.' + s.page + ' (эргүүлж зассан)', fig);
      gsap.from([doc, fig], { opacity: 0, y: 14, duration: dur(0.5), stagger: 0.08, ease: 'power2.out' });
    }

    // view: 'order' (Тушаал) · 'annex2' (Хавсралт №2: cover + full process list) · none (as before)
    function showSources(view) {
      if (busy) return;
      if (!sourcesEl.firstChild) buildSources();
      const card = { order: 0, annex2: 1 }[view];
      if (card != null) srcRefs.cards.children[card].click();
      if (view === 'annex2') {
        srcRefs.listHead.scrollIntoView({ block: 'start' });
        setTimeout(() => srcRefs.search.focus({ preventScroll: true }), 60);
      }
      sourcesEl.hidden = false;
      hub.setActive(false);
      gsap.fromTo(sourcesEl, { opacity: 0 }, { opacity: 1, duration: dur(0.35) });
      gsap.fromTo(sourcesEl.firstChild, { y: 24, scale: 0.985 }, { y: 0, scale: 1, duration: dur(0.5), ease: 'power3.out' });
    }
    function hideSources() {
      gsap.to(sourcesEl, { opacity: 0, duration: dur(0.25), onComplete: () => { sourcesEl.hidden = true; if (!cur) hub.setActive(true); } });
    }

    // ---------- keyboard & deep links ----------
    function onKey(e) {
      if (!sourcesEl.hidden) { if (e.key === 'Escape') hideSources(); return; }
      if (!cur && glModes && e.key >= '1' && e.key <= '5') { setGlMode(glModes[+e.key - 1]); return; }
      if (!cur) return;
      const k = e.key;
      if (k === 'Escape') close();
      else if (k === ' ') { e.preventDefault(); setPlaying(!cur.viz.isPlaying()); }
      else if (k === '+' || k === '=') cur.viz.zoomBy(1 / 1.35);
      else if (k === '-' || k === '_') cur.viz.zoomBy(1.35);
      else if (k === '0') cur.viz.fit();
      else if (k === 's' || k === 'S') btnScan.click();
      else if (k === 'f' || k === 'F') U.toggleFullscreen(root);
      else if (k === 'ArrowRight' || k === 'ArrowLeft') {
        const pages = GROUPS[cur.groupId].pages, i = pages.indexOf(cur.pageId);
        const next = pages[(i + (k === 'ArrowRight' ? 1 : pages.length - 1)) % pages.length];
        switchPage(next);
      }
    }
    document.addEventListener('keydown', onKey);
    root.tabIndex = -1;

    function routeFromHash() {
      const id = location.hash.slice(1);
      if (id === 'sources') { showSources(); return; }
      if (!PAGES[id]) return;
      if (cur) { switchPage(id); return; }
      open(groupOf(id), id, { instant: true });
    }
    window.addEventListener('hashchange', routeFromHash);
    if (location.hash.length > 1) setTimeout(routeFromHash, 60);

    return { open: (pageId) => open(groupOf(pageId), pageId), close, showSources, hub, fx, get gl() { return gl; }, get detail() { return cur && cur.viz; }, setGlMode, setSpeed };
  }

  PV.mount = mount;
})();
