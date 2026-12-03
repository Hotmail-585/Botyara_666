// Фон сайта: мерцающие звёзды и редкая падающая звезда. Один эффект, всегда включён, настроек нет.
// Холст не мешает кликам, на скрытой вкладке не рисуется. Если в системе включено «уменьшить движение»,
// звёзды остаются на месте и не мерцают.
let canvas, ctx, W = 0, H = 0, dpr = 1, raf = 0, last = 0, parts = [], mx = 0.5, shooting = null;
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
const rnd = (a, b) => a + Math.random() * (b - a);
const light = () => document.documentElement.dataset.theme === 'light';

// Холст всегда растягивается ровно на окно: реальный масштаб CSS-пикселя измеряем (его меняют zoom и масштаб страницы).
function fit() {
  canvas.style.width = '100px'; canvas.style.height = '100px';
  const r = canvas.getBoundingClientRect();
  const kx = r.width / 100 || 1;
  const ky = r.height / 100 || kx;
  canvas.style.width = innerWidth / kx + 'px';
  canvas.style.height = innerHeight / ky + 'px';
}

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 1.5);
  W = innerWidth; H = innerHeight;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  fit();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  seed();
  if (still) draw(0);
}

const count = () => Math.max(24, Math.min(90, Math.round((W * H) / 16000)));

function make() {
  const z = Math.random(); // глубина: 0 далеко, 1 близко
  return { x: rnd(0, W), y: rnd(0, H), z, r: .5 + z * 1.4, ph: rnd(0, 6.28), sp: rnd(.6, 2.2), a: .25 + z * .6 };
}

function seed() { parts = []; for (let i = 0; i < count(); i++) parts.push(make()); shooting = null; }

function draw(dt) {
  ctx.clearRect(0, 0, W, H);
  const L = light();
  for (const p of parts) {
    p.ph += dt * p.sp;
    const a = still ? p.a * .7 : p.a * (.5 + .5 * Math.sin(p.ph));
    ctx.fillStyle = (L ? 'rgba(224,33,46,' : 'rgba(255,255,255,') + a.toFixed(2) + ')';
    ctx.beginPath(); ctx.arc(p.x + (still ? 0 : (mx - .5) * 10 * p.z), p.y, p.r, 0, 6.283); ctx.fill();
  }
  if (still) return;
  if (!shooting && Math.random() < dt * .22) shooting = { x: rnd(W * .2, W), y: rnd(0, H * .4), vx: -rnd(420, 620), vy: rnd(180, 300), life: 1 };
  if (shooting) {
    const s = shooting; s.x += s.vx * dt; s.y += s.vy * dt; s.life -= dt * 1.3;
    const g = ctx.createLinearGradient(s.x, s.y, s.x - s.vx * .18, s.y - s.vy * .18);
    g.addColorStop(0, `rgba(255,${L ? 60 : 120},90,${Math.max(0, s.life).toFixed(2)})`);
    g.addColorStop(1, 'rgba(255,45,58,0)');
    ctx.strokeStyle = g; ctx.lineWidth = 2; ctx.lineCap = 'round';
    ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(s.x - s.vx * .18, s.y - s.vy * .18); ctx.stroke();
    if (s.life <= 0 || s.x < -50 || s.y > H + 50) shooting = null;
  }
}

function frame(t) {
  raf = requestAnimationFrame(frame);
  const dt = Math.min(.05, (t - last) / 1000 || .016); last = t;
  draw(dt);
}

function run() {
  cancelAnimationFrame(raf);
  if (still) { draw(0); return; }
  if (document.hidden) { ctx.clearRect(0, 0, W, H); return; }
  last = performance.now();
  raf = requestAnimationFrame(frame);
}

export function initFx() {
  canvas = document.createElement('canvas');
  canvas.id = 'fxCanvas'; canvas.setAttribute('aria-hidden', 'true');
  document.body.append(canvas);
  ctx = canvas.getContext('2d');
  addEventListener('resize', resize);
  if (window.visualViewport) visualViewport.addEventListener('resize', resize);
  addEventListener('pointermove', (e) => { mx = e.clientX / Math.max(1, innerWidth); }, { passive: true });
  document.addEventListener('visibilitychange', run);
  new MutationObserver(() => { if (still) draw(0); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  resize(); run();
}
