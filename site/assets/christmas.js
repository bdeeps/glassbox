// Christmas on the hub: a Merry Christmas card, fairy lights along the nav, a Santa hat on the
// logo and gentle snowfall. Runs only from 18 December to 2 January in the visitor's own time
// (?xmas=1 forces it on, ?xmas=0 off). Snow respects reduced motion and pauses in hidden tabs.
(() => {
  const q = new URLSearchParams(location.search).get('xmas');
  const now = new Date(), m = now.getMonth(), d = now.getDate();
  const season = (m === 11 && d >= 18) || (m === 0 && d <= 2);
  if (q === '0' || (!season && q !== '1')) return;
  if (navigator.webdriver && q !== '1') return; // keep recordings and crawler snapshots plain

  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const KEY = 'glassbox.xmas.' + now.getFullYear() + (m === 0 ? '-ny' : '');
  const get = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const put = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  document.documentElement.classList.add('xmas');

  /* ------------------------------------------------------------ fairy lights */
  const COLORS = ['#ff4d5e', '#ffd166', '#3ddc84', '#5cc8ff', '#ff9ff3', '#fff4d6'];
  const nav = document.querySelector('.nav');
  let lights;
  function stringLights() {
    if (!nav) return;
    lights?.remove();
    const w = nav.clientWidth, gap = w < 600 ? 34 : 46, n = Math.max(6, Math.round(w / gap)), step = w / n, sag = 9;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'xmas-lights');
    svg.setAttribute('viewBox', `0 0 ${w} 30`);
    svg.setAttribute('width', w);
    svg.setAttribute('height', 30);
    svg.setAttribute('aria-hidden', 'true');
    let path = 'M0 2';
    for (let i = 0; i < n; i++) path += ` Q${(i + .5) * step} ${2 + sag * 2} ${(i + 1) * step} 2`;
    const wire = document.createElementNS(NS, 'path');
    wire.setAttribute('d', path);
    wire.setAttribute('class', 'xmas-wire');
    svg.appendChild(wire);
    for (let i = 0; i < n; i++) {
      const x = (i + .5) * step, y = 2 + sag; // the low point of each loop
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'xmas-bulb');
      g.setAttribute('transform', `translate(${x} ${y}) rotate(${(i % 2 ? 1 : -1) * 6})`);
      g.style.setProperty('--b', COLORS[i % COLORS.length]);
      g.style.animationDelay = `${((i * 0.37) % 2.4).toFixed(2)}s`;
      g.innerHTML = '<rect x="-2.6" y="-1" width="5.2" height="4" rx="1" class="cap"/><ellipse cx="0" cy="9" rx="4.2" ry="6.2" class="glass"/><ellipse cx="-1.3" cy="7" rx="1.1" ry="2.2" class="shine"/>';
      svg.appendChild(g);
    }
    nav.appendChild(svg);
    lights = svg;
  }

  /* ------------------------------------------------------------ Santa hat */
  function hat() {
    const brand = document.querySelector('.nav .brand');
    if (!brand || brand.querySelector('.xmas-hat')) return;
    brand.insertAdjacentHTML('beforeend', `<svg class="xmas-hat" viewBox="0 0 40 34" aria-hidden="true">
      <path d="M6 25 C8 13 15 4 26 3 C31 3 35 7 35 13 C33 10 30 9 28 10 C29 15 30 20 31 25 Z" fill="#d7263d"/>
      <path d="M26 3 C31 3 35 7 35 13 C33 10 30 9 28 10 C27 7 26 5 26 3 Z" fill="#a3172b"/>
      <rect x="3" y="23" width="31" height="8" rx="4" fill="#f7f4ef"/>
      <circle cx="35" cy="14" r="4.2" fill="#f7f4ef"/>
    </svg>`);
  }

  /* ------------------------------------------------------------ snow */
  let canvas, ctx, flakes = [], raf = 0, W = 0, H = 0, dpr = 1, snowing = get('glassbox.xmas.snow') !== 'off';
  function size() {
    dpr = Math.min(2, devicePixelRatio || 1);
    W = innerWidth; H = innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const want = Math.round(Math.min(160, Math.max(40, (W * H) / 9000)) * (calm ? .4 : 1));
    while (flakes.length < want) flakes.push(flake(true));
    flakes.length = want;
  }
  function flake(anywhere) {
    const r = Math.random() ** 2 * 2.4 + .6; // mostly small, a few big ones
    return { x: Math.random() * W, y: anywhere ? Math.random() * H : -6, r, vy: .25 + r * .32, sway: Math.random() * Math.PI * 2, sw: .4 + Math.random() * .9, a: .35 + Math.random() * .55 };
  }
  let last = 0, wind = 0;
  function frame(t) {
    const dt = Math.min(50, t - (last || t)) / 16.7; last = t;
    wind += (Math.sin(t / 5200) * .35 - wind) * .01;
    ctx.clearRect(0, 0, W, H);
    for (const f of flakes) {
      f.sway += .012 * dt * f.sw;
      f.y += f.vy * dt;
      f.x += (Math.sin(f.sway) * .35 + wind) * dt * (f.r / 2);
      if (f.y > H + 6) Object.assign(f, flake(false));
      if (f.x > W + 6) f.x = -6; else if (f.x < -6) f.x = W + 6;
      ctx.globalAlpha = f.a;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    raf = requestAnimationFrame(frame);
  }
  function startSnow() {
    if (!canvas) {
      canvas = el('canvas', 'xmas-snow');
      canvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(canvas);
      ctx = canvas.getContext('2d');
      size();
    }
    ctx.fillStyle = '#fff';
    canvas.hidden = false;
    if (calm) { frame(0); cancelAnimationFrame(raf); raf = 0; return; } // a still scatter of flakes
    if (!raf) { last = 0; raf = requestAnimationFrame(frame); }
  }
  function stopSnow() { cancelAnimationFrame(raf); raf = 0; if (canvas) canvas.hidden = true; }
  document.addEventListener('visibilitychange', () => { if (!snowing) return; document.hidden ? (cancelAnimationFrame(raf), raf = 0) : startSnow(); });

  /* ------------------------------------------------------------ the card */
  const newYear = m === 0 || d >= 27;
  function card() {
    const c = el('aside', 'xmas-card');
    c.setAttribute('role', 'status');
    c.setAttribute('aria-label', 'Season’s greetings from Glassbox');
    c.innerHTML = `
      <svg class="xmas-tree" viewBox="0 0 60 72" aria-hidden="true">
        <path d="M30 4l3 6.5 7 .8-5.2 4.8 1.4 7-6.2-3.5-6.2 3.5 1.4-7L20 11.3l7-.8z" class="star"/>
        <path d="M30 18 44 36H37L49 52H40L54 66H6L20 52H11L23 36H16Z" class="leaves"/>
        <rect x="26" y="66" width="8" height="6" rx="1" class="trunk"/>
        <circle cx="25" cy="34" r="2.2" class="o o1"/><circle cx="36" cy="44" r="2.2" class="o o2"/><circle cx="21" cy="52" r="2.2" class="o o3"/>
        <circle cx="40" cy="58" r="2.2" class="o o4"/><circle cx="29" cy="60" r="2.2" class="o o1"/><circle cx="32" cy="29" r="1.8" class="o o3"/>
      </svg>
      <div class="xmas-words">
        <p class="xmas-kicker">Season’s greetings from Glassbox</p>
        <h2>${newYear ? 'Merry Christmas <span>&amp; a happy New Year</span>' : 'Merry Christmas!'}</h2>
        <p>Thank you for being curious with us this year. Wishing you and everyone you love a season full of warmth, wonder and good questions.</p>
        <div class="xmas-actions">
          <button type="button" class="xmas-snowbtn" aria-pressed="${snowing}">${snowing ? 'Stop the snow' : 'Let it snow'}</button>
          <button type="button" class="xmas-ok">Thank you ✨</button>
        </div>
      </div>
      <button type="button" class="xmas-x" aria-label="Close the greeting">×</button>`;
    document.body.appendChild(c);
    requestAnimationFrame(() => requestAnimationFrame(() => c.classList.add('in')));
    const close = () => { put(KEY, 'seen'); c.classList.remove('in'); c.classList.add('out'); setTimeout(() => c.remove(), 500); pill(); };
    c.querySelector('.xmas-x').onclick = close;
    c.querySelector('.xmas-ok').onclick = close;
    const sb = c.querySelector('.xmas-snowbtn');
    sb.onclick = () => { toggleSnow(); sb.textContent = snowing ? 'Stop the snow' : 'Let it snow'; sb.setAttribute('aria-pressed', snowing); };
  }
  // After the card, a small ornament in the corner switches the snow on and off.
  function pill() {
    if (document.querySelector('.xmas-pill')) return;
    const p = el('button', 'xmas-pill');
    p.type = 'button';
    const label = () => { p.innerHTML = `<span aria-hidden="true">❄</span> ${snowing ? 'Snow on' : 'Snow off'}`; p.setAttribute('aria-pressed', snowing); p.setAttribute('aria-label', snowing ? 'Stop the snow' : 'Let it snow'); };
    label();
    p.onclick = () => { toggleSnow(); label(); };
    document.body.appendChild(p);
  }
  function toggleSnow() { snowing = !snowing; put('glassbox.xmas.snow', snowing ? 'on' : 'off'); snowing ? startSnow() : stopSnow(); }

  /* ------------------------------------------------------------ go */
  function go() {
    stringLights();
    hat();
    if (snowing) startSnow();
    let t;
    addEventListener('resize', () => { clearTimeout(t); t = setTimeout(() => { if (canvas) size(); stringLights(); if (calm && snowing) startSnow(); }, 150); });
    if (get(KEY) === 'seen' && q !== '1') return pill();
    // Let the first-visit welcome have the stage; greet once it closes.
    setTimeout(() => {
      const w = document.querySelector('dialog.welcome[open], .welcome[open]');
      if (w) w.addEventListener('close', () => setTimeout(card, 500), { once: true }); else card();
    }, 1400);
  }
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', go) : go();
})();
