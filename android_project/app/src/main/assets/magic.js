// Doom Magic theme: draws the magic circles and short effects. Styles are in magic.css.
// app.js works without this file; every other theme leaves it idle.
(function () {
  const root = document.documentElement;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const on = () => root.dataset.theme === 'doom';
  const moving = () => on() && !calm.matches && !document.hidden && typeof Element.prototype.animate === 'function';
  const OUT = 'cubic-bezier(0.16, 1, 0.3, 1)';
  const $ = id => document.getElementById(id);

  // Our own simple letters, each drawn in a box from -5 to 5
  const RUNES = [
    'M0-5V5M0-5L4-1M0 0L4 4', 'M-3 5V-5L3 0L-3 2', 'M0 5V-5M-4-2L0 2L4-2', 'M-3-5V5M3-5V5M-3-1L3 2',
    'M0-5L4 0L0 5L-4 0ZM0-5V5', 'M-3 5L0-5L3 5M-4 0H4', 'M3-5L-3 0L3 5M-3-5V5', 'M0-5V5M-4-4H4M-3 5H3'
  ];
  const round = n => Math.round(n * 10) / 10;
  const at = (radius, turn) => [round(100 + radius * Math.sin(turn * 2 * Math.PI)), round(100 - radius * Math.cos(turn * 2 * Math.PI))];
  const shape = (corners, radius, step = 1, start = 0) =>
    'M' + Array.from({ length: corners }, (_, i) => at(radius, start + i * step / corners).join(' ')).join('L') + 'Z';
  const svg = body => `<svg viewBox="0 0 200 200" aria-hidden="true">${body}</svg>`;

  function outerRing() {
    let marks = '', ticks = '';
    for (let i = 0; i < 24; i++) {
      const [x, y] = at(88, i / 24);
      marks += `<path class="magic-rune" transform="translate(${x} ${y}) rotate(${i * 15}) scale(.82)" d="${RUNES[(i * 5) % RUNES.length]}"/>`;
    }
    for (let i = 0; i < 72; i++) ticks += `M${at(78, i / 72).join(' ')}L${at(i % 6 ? 76 : 73, i / 72).join(' ')}`;
    return svg(`<circle cx="100" cy="100" r="98"/><circle class="magic-gold" cx="100" cy="100" r="95.5"/><circle cx="100" cy="100" r="79.5"/>${marks}<path d="${ticks}"/>`);
  }
  function innerStar() {
    const dots = Array.from({ length: 8 }, (_, i) => { const [x, y] = at(72, i / 8); return `<circle cx="${x}" cy="${y}" r="3.4"/>`; }).join('');
    return svg(`<path d="${shape(8, 72, 3)}"/><path class="magic-gold" d="${shape(4, 72)}${shape(4, 72, 1, 1 / 8)}"/>${dots}<circle cx="100" cy="100" r="50"/><circle class="magic-gold" cx="100" cy="100" r="47"/><path d="${shape(3, 47)}${shape(3, 47, 1, 1 / 6)}"/>`);
  }
  function make(cls, html) {
    const el = document.createElement('div');
    el.className = cls;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = html;
    return el;
  }

  // ---------- the drawings, made the first time the theme is used ----------
  let ready = false;
  function build() {
    if (ready) return;
    ready = true;
    $('view-viewport')?.prepend(make('magic-sky', `<div>${outerRing()}${innerStar()}</div>`));
    $('sheet-artwork-container')?.append(make('magic-ring', outerRing() + innerStar()));
    const sheet = $('now-playing-sheet');
    if (sheet) {
      const canvas = document.createElement('canvas');
      canvas.className = 'magic-embers';
      canvas.setAttribute('aria-hidden', 'true');
      sheet.prepend(canvas);
      initEmbers(sheet, canvas);
    }
  }

  // ---------- embers rising in the open player while music plays ----------
  function initEmbers(sheet, canvas) {
    const pen = canvas.getContext('2d');
    const count = (navigator.deviceMemory || 4) < 4 ? 12 : 26;
    let bits = [], frame = 0, last = 0, w = 0, h = 0;
    const fresh = anywhere => ({ x: Math.random() * w, y: anywhere ? Math.random() * h : h + 8, r: 0.8 + Math.random() * 2, v: 18 + Math.random() * 42, sway: Math.random() * 6.3, gold: Math.random() < 0.22 });
    const wanted = () => moving() && sheet.classList.contains('open') && sheet.classList.contains('is-playing');
    function draw(now) {
      if (!wanted()) { frame = 0; pen.clearRect(0, 0, w, h); return; }
      frame = requestAnimationFrame(draw);
      if (now - last < 32) return; // 30 pictures a second is plenty for drifting sparks
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      pen.clearRect(0, 0, w, h);
      bits.forEach((b, i) => {
        b.y -= b.v * dt;
        b.sway += dt * 1.4;
        if (b.y < -8) bits[i] = fresh(false);
        const x = b.x + Math.sin(b.sway) * 14;
        const glow = Math.max(0, Math.min(1, b.y / (h * 0.75))) * (0.55 + 0.45 * Math.sin(b.sway * 3));
        pen.fillStyle = b.gold ? '#f1d58a' : '#5dffab';
        pen.globalAlpha = glow * 0.22;
        pen.beginPath(); pen.arc(x, b.y, b.r * 2.4, 0, 6.3); pen.fill();
        pen.globalAlpha = glow * 0.9;
        pen.beginPath(); pen.arc(x, b.y, b.r, 0, 6.3); pen.fill();
      });
      pen.globalAlpha = 1;
    }
    const wake = () => {
      if (frame || !wanted()) return;
      const sharp = Math.min(window.devicePixelRatio || 1, 2);
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      canvas.width = w * sharp;
      canvas.height = h * sharp;
      pen.setTransform(sharp, 0, 0, sharp, 0, 0);
      bits = Array.from({ length: count }, () => fresh(true));
      last = performance.now();
      frame = requestAnimationFrame(draw);
    };
    new MutationObserver(wake).observe(sheet, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('resize', () => { cancelAnimationFrame(frame); frame = 0; wake(); });
    wake();
  }

  // ---------- the gate: opens when the app starts and when the theme is chosen ----------
  function openGate() {
    if (!moving() || document.querySelector('.magic-gate')) return;
    const gate = make('magic-gate', `<div>${outerRing()}${innerStar()}</div>`);
    document.body.append(gate);
    const [outer, inner] = gate.querySelectorAll('svg');
    const time = { duration: 1300, easing: 'cubic-bezier(0.5, 0, 0.2, 1)', fill: 'both' };
    outer.animate([{ transform: 'scale(.3) rotate(-160deg)', opacity: 0 }, { transform: 'scale(1) rotate(0)', opacity: 1, offset: 0.5 }, { transform: 'scale(1.03) rotate(20deg)', opacity: 1, offset: 0.66 }, { transform: 'scale(2.7) rotate(70deg)', opacity: 0 }], time);
    inner.animate([{ transform: 'scale(.1) rotate(200deg)', opacity: 0 }, { transform: 'scale(1) rotate(0)', opacity: 1, offset: 0.55 }, { transform: 'scale(1.03) rotate(-20deg)', opacity: 1, offset: 0.66 }, { transform: 'scale(3.4) rotate(-80deg)', opacity: 0 }], time);
    gate.animate([{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.66 }, { opacity: 0 }], time).onfinish = () => gate.remove();
  }

  // ---------- lightning around the cover when the song changes ----------
  function strike() {
    const cover = $('sheet-disc-wrap');
    if (!moving() || !cover || !$('now-playing-sheet')?.classList.contains('open')) return;
    const box = cover.getBoundingClientRect();
    const size = box.width * 1.5;
    const bolt = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    bolt.setAttribute('class', 'magic-bolt');
    bolt.setAttribute('viewBox', '0 0 200 200');
    Object.assign(bolt.style, { width: size + 'px', height: size + 'px', left: box.left + box.width / 2 - size / 2 + 'px', top: box.top + box.height / 2 - size / 2 + 'px' });
    let d = '';
    for (let k = 0; k < 4; k++) {
      let turn = k / 4 + Math.random() * 0.12;
      d += 'M' + at(70, turn).join(' ');
      for (let i = 0; i < 7; i++) d += 'L' + at(68 + Math.random() * 20, turn += 0.024).join(' ');
      d += 'L' + at(99, turn + 0.02).join(' ');
    }
    bolt.innerHTML = `<path class="halo" d="${d}"/><path class="core" d="${d}"/>`;
    document.body.append(bolt);
    // One soft flash that fades: no strobing
    bolt.animate([{ opacity: 0, transform: 'rotate(-14deg) scale(.94)' }, { opacity: 1, offset: 0.2 }, { opacity: 0, transform: 'rotate(16deg) scale(1.06)' }], { duration: 620, easing: 'ease-out' }).onfinish = () => bolt.remove();
    document.querySelector('.magic-ring')?.animate([{ scale: '1' }, { scale: '1.09', offset: 0.25 }, { scale: '1' }], { duration: 700, easing: OUT });
  }

  // ---------- small letters fly out of the heart ----------
  function runeBurst(x, y) {
    for (let i = 0; i < 9; i++) {
      const turn = (i / 9) * 2 * Math.PI, far = 40 + (i % 3) * 13;
      const bit = make('magic-spark', `<svg viewBox="-6 -6 12 12"><path d="${RUNES[i % RUNES.length]}"/></svg>`);
      Object.assign(bit.style, { left: x + 'px', top: y + 'px' });
      if (i % 3 === 0) bit.style.color = 'var(--gold)';
      document.body.append(bit);
      const go = share => `translate(${Math.cos(turn) * far * share}px, ${Math.sin(turn) * far * share}px)`;
      bit.animate([{ transform: 'scale(.2)', opacity: 1 }, { transform: `${go(1)} scale(1) rotate(60deg)`, opacity: 1, offset: 0.6 }, { transform: `${go(1.3)} scale(.4) rotate(120deg)`, opacity: 0 }], { duration: 820, easing: OUT }).onfinish = () => bit.remove();
    }
  }

  // ---------- a small seal where you tap ----------
  const seal = `<svg viewBox="0 0 200 200" stroke-width="6"><circle cx="100" cy="100" r="92"/><path d="${shape(4, 92)}${shape(4, 92, 1, 1 / 8)}"/></svg>`;
  document.addEventListener('click', e => {
    if (!moving() || !e.isTrusted || (!e.clientX && !e.clientY)) return;
    if (!e.target.closest?.('button, [role="button"], .chip, .song-row, .top-playlist-item, .recent-card, .shelf-card, .lib-playlist-row, .genre-tile, .sheet-option-item, .queue-item, .theme-option-card')) return;
    if (document.querySelectorAll('.magic-tap').length > 2) return;
    const tap = make('magic-tap', seal);
    Object.assign(tap.style, { left: e.clientX + 'px', top: e.clientY + 'px' });
    document.body.append(tap);
    tap.animate([{ transform: 'scale(.25) rotate(-60deg)', opacity: 0.95 }, { transform: 'scale(1.25) rotate(50deg)', opacity: 0 }], { duration: 520, easing: 'ease-out' }).onfinish = () => tap.remove();
  }, { capture: true, passive: true });

  // ---------- join in with the app's own moments ----------
  const motion = window.musiqoraMotion;
  if (motion) {
    const also = (name, extra) => {
      const first = motion[name];
      motion[name] = (...args) => { if (!extra(...args)) first?.(...args); };
    };
    let song = null;
    also('trackChanged', track => {
      const key = track && (track.id || track.title);
      if (key && song && key !== song) strike();
      song = key || song;
    });
    also('liked', () => {
      const heart = pressed?.closest?.('#btn-sheet-like, #btn-mini-like, .track-like-btn');
      if (!heart || !moving()) return false;
      const r = heart.getBoundingClientRect();
      runeBurst(r.left + r.width / 2, r.top + r.height / 2);
      return true; // instead of the plain dots
    });
    also('tabChanged', () => {
      if (moving()) document.querySelector('.magic-sky > div')?.animate([{ transform: 'rotate(-70deg) scale(1.15)', opacity: 0.6 }, { transform: 'none' }], { duration: 1100, easing: OUT });
    });
  }
  let pressed = null;
  document.addEventListener('pointerdown', e => { pressed = e.target; }, { capture: true, passive: true });

  let started = false;
  window.musiqoraMagic = {
    /** app.js calls this whenever a theme is applied, also once at start */
    themeChanged() {
      const first = !started;
      started = true;
      if (!on()) return;
      build();
      if (first) {
        try { // once per visit, not after every reload
          if (sessionStorage.getItem('musiqora_gate')) return;
          sessionStorage.setItem('musiqora_gate', '1');
        } catch (_) { }
      }
      openGate();
    }
  };
})();
