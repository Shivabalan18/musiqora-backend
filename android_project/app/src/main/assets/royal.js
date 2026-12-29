// God Emperor theme: clouds behind the pages and short light effects. Styles are in royal.css.
// app.js works without this file; every other theme leaves it idle.
(function () {
  const root = document.documentElement;
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
  const on = () => root.dataset.theme === 'emperor';
  const moving = () => on() && !calm.matches && !document.hidden && typeof Element.prototype.animate === 'function';
  const $ = id => document.getElementById(id);
  const make = (cls, html = '') => {
    const el = document.createElement('div');
    el.className = cls;
    el.setAttribute('aria-hidden', 'true');
    el.innerHTML = html;
    return el;
  };

  let ready = false;
  function build() {
    if (ready) return;
    ready = true;
    $('view-viewport')?.prepend(make('royal-sky', '<b><i></i></b>'));
    $('now-playing-sheet')?.prepend(make('royal-sky', '<b><i></i></b>'));
    $('btn-ctrl-prev')?.classList.add('royal-knob');
    $('btn-ctrl-next')?.classList.add('royal-knob');
  }

  // Golden light that clears when the app opens or the theme is chosen
  function dawn() {
    if (!moving() || document.querySelector('.royal-dawn')) return;
    const light = make('royal-dawn');
    document.body.append(light);
    light.animate([{ opacity: 1, transform: 'scale(1)' }, { opacity: 0, transform: 'scale(1.35)' }], { duration: 1100, easing: 'cubic-bezier(0.4, 0, 0.3, 1)', fill: 'forwards' }).onfinish = () => light.remove();
  }

  // A wave of green and gold light crosses the player when the song changes
  function wave() {
    if (!moving() || !$('now-playing-sheet')?.classList.contains('open')) return;
    const light = make('royal-light');
    document.body.append(light);
    light.animate([{ transform: 'translateX(-110%)' }, { transform: 'translateX(280%)' }], { duration: 900, easing: 'ease-in-out', fill: 'both' }).onfinish = () => light.remove();
  }

  // A shine runs over the gold button
  function shine(button) {
    if (!moving() || !button?.offsetWidth || button.querySelector('.royal-shine')) return;
    const light = make('royal-shine');
    if (getComputedStyle(button).position === 'static') button.style.position = 'relative';
    button.append(light);
    setTimeout(() => light.remove(), 750);
  }
  document.addEventListener('click', e => {
    if (on()) shine(e.target.closest?.('.np-play, .royal-knob, .trending-play-bubble-btn, #btn-mini-play-pause, .queue-play-btn'));
  }, { capture: true, passive: true });

  const motion = window.musiqoraMotion;
  if (motion) {
    const first = motion.trackChanged;
    let song = null;
    motion.trackChanged = track => {
      const key = track && (track.id || track.title);
      if (key && song && key !== song) wave();
      song = key || song;
      first?.(track);
    };
  }

  let started = false;
  window.musiqoraRoyal = {
    /** app.js calls this whenever a theme is applied, also once at start */
    themeChanged() {
      const opening = !started;
      started = true;
      if (!on()) return;
      build();
      if (opening) {
        try { // once per visit, not after every reload
          if (sessionStorage.getItem('musiqora_dawn')) return;
          sessionStorage.setItem('musiqora_dawn', '1');
        } catch (_) { }
      }
      dawn();
    }
  };
})();
