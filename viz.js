// The neural cloud: a slowly turning 3D web of glowing nodes that breathes,
// reacts to your voice, races when thinking, and pulses when JARVIS speaks.

const STATES = {
  idle:      { h: 152, s: 85, l: 58, speed: 0.10, energy: 0.12, spread: 1.00 },
  listening: { h: 38,  s: 95, l: 60, speed: 0.16, energy: 0.28, spread: 0.97 },
  thinking:  { h: 186, s: 90, l: 62, speed: 0.55, energy: 0.55, spread: 0.94 },
  speaking:  { h: 150, s: 95, l: 64, speed: 0.20, energy: 0.40, spread: 1.03 },
  confirm:   { h: 96,  s: 90, l: 60, speed: 0.14, energy: 0.25, spread: 1.00 },
  error:     { h: 2,   s: 85, l: 60, speed: 0.12, energy: 0.20, spread: 0.98 },
  offline:   { h: 160, s: 25, l: 45, speed: 0.05, energy: 0.05, spread: 0.97 },
};

export function createViz(canvas) {
  const ctx = canvas.getContext('2d');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const small = matchMedia('(max-width: 640px)').matches;
  const N = small ? 260 : 440;
  const rand = mulberry32(7);

  // Nodes: mostly on an organic shell, some inside for depth.
  const nodes = [];
  // Low-frequency "lobes" make the cloud organic instead of a perfect ball.
  const lobe = (x, y, z) => 1 + 0.18 * Math.sin(2.6 * x + 1.3) * Math.cos(1.9 * y - 0.4) + 0.14 * Math.sin(3.1 * z + 2.2 * y) + 0.08 * Math.cos(4.3 * x - 3.7 * z);
  for (let i = 0; i < N; i++) {
    const y = 1 - 2 * (i + 0.5) / N, r = Math.sqrt(1 - y * y), th = i * 2.399963 + (rand() - 0.5) * 0.35;
    const dx = Math.cos(th) * r, dz = Math.sin(th) * r;
    const inner = rand() < 0.3;
    const rad = (inner ? 0.25 + rand() * 0.55 : 0.82 + rand() * 0.26) * lobe(dx, y, dz);
    nodes.push({ x: dx * rad, y: y * rad, z: dz * rad, ph: rand() * 6.283, size: 0.5 + rand() * rand() * 1.6 });
  }
  // Edges: each node links to its nearest neighbours (fixed topology, cheap to draw).
  const edges = [];
  const seen = new Set();
  for (let i = 0; i < N; i++) {
    const a = nodes[i], near = [];
    for (let j = 0; j < N; j++) {
      if (i === j) continue;
      const b = nodes[j], d = (a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2;
      if (d < 0.26) near.push([d, j]);
    }
    near.sort((p, q) => p[0] - q[0]);
    // Mostly nearest neighbours, plus the occasional long strand across the cloud.
    const pick = near.slice(0, 3);
    if (rand() < 0.12 && near.length > 6) pick.push(near[near.length - 1 - ((rand() * 3) | 0)]);
    if (rand() < 0.05) { const j = (rand() * N) | 0; if (j !== i) pick.push([0, j]); }
    for (const [, j] of pick) {
      const k = i < j ? i * N + j : j * N + i;
      if (!seen.has(k)) { seen.add(k); edges.push([Math.min(i, j), Math.max(i, j)]); }
    }
  }

  const proj = new Float32Array(N * 4); // sx, sy, depth(0 back..1 front), scale
  const cur = { ...STATES.offline }, target = { ...STATES.offline };
  let W = 0, H = 0, dpr = 1, cx = 0, cy = 0, R = 100;
  let level = 0, kick = 0, rotY = 0, last = performance.now(), raf = 0;
  const pulses = [];
  const ripples = [];
  let lastPeak = 0, wasLoud = false;
  let sprite = document.createElement('canvas'), spriteKey = '';

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    cx = W / 2; cy = H * (W < 720 ? 0.34 : 0.39);
    R = Math.min(W * (W < 720 ? 0.34 : 0.24), H * (W < 720 ? 0.22 : 0.25));
    geometryListeners.forEach(fn => fn({ cx, cy, r: R * 1.08 }));
  }
  const geometryListeners = new Set();
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  function makeSprite(h, s, l) {
    const key = `${Math.round(h)}|${Math.round(s)}|${Math.round(l)}`;
    if (key === spriteKey) return;
    spriteKey = key;
    const n = 96; sprite.width = sprite.height = n;
    const g = sprite.getContext('2d'), grd = g.createRadialGradient(n / 2, n / 2, 0, n / 2, n / 2, n / 2);
    grd.addColorStop(0, `hsla(${h},${s}%,96%,1)`);
    grd.addColorStop(0.18, `hsla(${h},${s}%,${l + 10}%,0.9)`);
    grd.addColorStop(0.45, `hsla(${h},${s}%,${l}%,0.25)`);
    grd.addColorStop(1, `hsla(${h},${s}%,${l}%,0)`);
    g.clearRect(0, 0, n, n); g.fillStyle = grd; g.fillRect(0, 0, n, n);
  }

  function frame(now) {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    const t = now / 1000, k = 1 - Math.exp(-dt * 2.6);
    for (const key in target) cur[key] += (target[key] - cur[key]) * k;
    kick *= Math.exp(-dt * 4);
    const energy = cur.energy + level * 0.9 + kick * 0.6;
    const motion = reduce ? 0.25 : 1;
    rotY += dt * cur.speed * motion;
    const rotX = 0.32 + Math.sin(t * 0.13) * 0.08;
    const cY = Math.cos(rotY), sY = Math.sin(rotY), cX = Math.cos(rotX), sX = Math.sin(rotX);
    const focal = R * 3.2;

    for (let i = 0; i < N; i++) {
      const p = nodes[i];
      const wob = Math.sin(p.x * 2.3 + t * 0.8 * motion + p.ph) + Math.sin(p.y * 2.9 - t * 0.6 * motion) + Math.sin(p.z * 2.1 + t * 1.1 * motion);
      const d = (cur.spread + level * 0.06) * (1 + wob * 0.035 * (1 + energy * 3)) * R;
      let x = p.x * d, y = p.y * d, z = p.z * d;
      const x1 = x * cY + z * sY, z1 = -x * sY + z * cY;
      const y2 = y * cX - z1 * sX, z2 = y * sX + z1 * cX;
      const sc = focal / (focal + z2);
      const o = i * 4;
      proj[o] = cx + x1 * sc; proj[o + 1] = cy + y2 * sc; proj[o + 2] = 0.5 - z2 / (2 * R * 1.2); proj[o + 3] = sc;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, W, H);

    // Soft aura behind the cloud.
    const aura = ctx.createRadialGradient(cx, cy, R * 0.1, cx, cy, R * 2.1);
    aura.addColorStop(0, `hsla(${cur.h},${cur.s}%,${cur.l}%,${0.10 + energy * 0.08})`);
    aura.addColorStop(1, `hsla(${cur.h},${cur.s}%,${cur.l}%,0)`);
    ctx.fillStyle = aura; ctx.fillRect(0, 0, W, H);

    ctx.globalCompositeOperation = 'lighter';
    // Edges in three depth bands so far lines fade.
    const bands = [new Path2D(), new Path2D(), new Path2D()];
    for (const [a, b] of edges) {
      const oa = a * 4, ob = b * 4, depth = (proj[oa + 2] + proj[ob + 2]) / 2;
      const band = depth < 0.38 ? 0 : depth < 0.62 ? 1 : 2;
      bands[band].moveTo(proj[oa], proj[oa + 1]); bands[band].lineTo(proj[ob], proj[ob + 1]);
    }
    ctx.lineWidth = Math.max(0.6, R / 260);
    const alphas = [0.06, 0.13, 0.26].map(x => Math.min(0.6, x * (1 + energy)));
    bands.forEach((path, i) => { ctx.strokeStyle = `hsla(${cur.h},${cur.s}%,${cur.l}%,${alphas[i]})`; ctx.stroke(path); });

    // Nodes.
    makeSprite(cur.h, cur.s, cur.l);
    const base = Math.max(5, R / 22);
    for (let i = 0; i < N; i++) {
      const o = i * 4, depth = proj[o + 2];
      const size = base * nodes[i].size * proj[o + 3] * (0.55 + depth * 0.9) * (1 + energy * 0.35);
      ctx.globalAlpha = Math.min(1, 0.18 + depth * 0.75);
      ctx.drawImage(sprite, proj[o] - size / 2, proj[o + 1] - size / 2, size, size);
    }

    // Ripples rolling outward with each burst of voice (or a wake-word / speech kick).
    for (let i = ripples.length - 1; i >= 0; i--) {
      const rp = ripples[i]; rp.t += dt / rp.life;
      if (rp.t >= 1) { ripples.splice(i, 1); continue; }
      const e = 1 - Math.pow(1 - rp.t, 3);
      ctx.globalAlpha = (1 - rp.t) * rp.a;
      ctx.strokeStyle = `hsla(${cur.h},${cur.s}%,${Math.min(85, cur.l + 12)}%,1)`;
      ctx.lineWidth = Math.max(1, R / 180) * (1 - rp.t * 0.6);
      ctx.beginPath(); ctx.ellipse(cx, cy, R * (0.95 + e * 0.75), R * (0.95 + e * 0.75) * (0.92 + 0.08 * Math.cos(rotX)), 0, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Synapse pulses racing along edges.
    if (!reduce && edges.length) {
      const rate = 2 + energy * 30;
      if (Math.random() < rate * dt) pulses.push({ e: edges[(Math.random() * edges.length) | 0], t: 0, v: 0.8 + Math.random() * 1.6 });
      for (let i = pulses.length - 1; i >= 0; i--) {
        const p = pulses[i]; p.t += dt * p.v;
        if (p.t >= 1) { pulses.splice(i, 1); continue; }
        const oa = p.e[0] * 4, ob = p.e[1] * 4;
        const x = proj[oa] + (proj[ob] - proj[oa]) * p.t, y = proj[oa + 1] + (proj[ob + 1] - proj[oa + 1]) * p.t;
        const size = base * 2.4 * (0.6 + (proj[oa + 2] + proj[ob + 2]) / 2);
        ctx.globalAlpha = Math.sin(p.t * Math.PI);
        ctx.drawImage(sprite, x - size / 2, y - size / 2, size, size);
      }
    }
    ctx.globalAlpha = 1;
  }

  resize();
  raf = requestAnimationFrame(frame);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) cancelAnimationFrame(raf); else { last = performance.now(); raf = requestAnimationFrame(frame); }
  });

  return {
    setState(name) { Object.assign(target, STATES[name] || STATES.idle); },
    setLevel(v) {
      const x = Math.max(0, Math.min(1, v));
      level += (x - level) * 0.35;
      // A rising edge in loudness = a new phrase or emphasis: send out a ripple.
      const now = performance.now();
      if (!reduce && x > 0.45 && !wasLoud && now - lastPeak > 260) { ripples.push({ t: 0, life: 1.4, a: 0.55 }); lastPeak = now; }
      wasLoud = x > 0.3;
    },
    kick(amount = 0.5) { kick = Math.min(1.2, kick + amount); if (!reduce && amount >= 0.5) ripples.push({ t: 0, life: 1.8, a: 0.7 }); },
    onGeometry(fn) { geometryListeners.add(fn); fn({ cx, cy, r: R * 1.08 }); },
  };
}

function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
