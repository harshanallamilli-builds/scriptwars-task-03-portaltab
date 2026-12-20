(() => {
  'use strict';

  // ---------- Config ----------
  const CHANNEL_NAME = 'portaltab-sync';
  const HEARTBEAT_MS = 400;     // how often we announce our bounds
  const PEER_TIMEOUT_MS = 1500; // no heartbeat for this long => peer is gone (< 2s)
  const RADIUS = 22;
  const RESTITUTION = 0.95;
  const DRAG_COEFF = 0.25;      // gentle air drag (per second, frame-rate independent)
  const MAX_SPEED = 2600;       // px/s
  const ADJ_MIN_GAP = -40;      // windows may overlap slightly
  const ADJ_MAX_GAP = 150;      // OS borders / small gaps still count as adjacent
  const MIN_OVERLAP = 24;       // shared edge must be at least this long (px)

  // ---------- State ----------
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const peers = new Map();         // peerId -> { b: bounds, seen: localTimeMs }
  const seenTransfers = new Set(); // dedupe handoffs
  const startedAt = Date.now();
  let ball = null;                 // { x, y, vx, vy, angle } in local viewport px
  let drag = null;
  let portals = emptyPortals();
  let portalSig = '';
  let lastHandoffAt = 0;
  let lastBallSeenAt = 0;
  let lastMoveSig = '';
  let lastAnnounceAt = 0;
  let closed = false;
  let rafId = 0;
  let hbTimer = 0;
  let lastFrame = performance.now();
  let crossings = 0;
  const trail = [];
  const particles = [];
  const myHue = parseInt(id.slice(0, 4), 16) % 360;

  // ---------- DOM ----------
  const canvas = document.getElementById('stage');
  const ctx = canvas.getContext('2d');
  const portalEls = {};
  document.querySelectorAll('.portal').forEach(el => { portalEls[el.dataset.side] = el; });
  const hudId = document.getElementById('hud-id');
  const hudPeers = document.getElementById('hud-peers');
  const hudStatus = document.getElementById('hud-status');
  const hudBall = document.getElementById('hud-ball');
  const hudCross = document.getElementById('hud-cross');
  const hudSpeed = document.getElementById('hud-speed');
  document.getElementById('hud-dot').style.background = 'hsl(' + myHue + ' 95% 58%)';
  hudId.textContent = id.slice(0, 8);

  // ---------- Geometry ----------
  function chromeOffsets() {
    return {
      x: Math.max(0, (window.outerWidth - window.innerWidth) / 2),
      y: Math.max(0, window.outerHeight - window.innerHeight)
    };
  }

  // Viewport origin in shared desktop (screen) coordinates
  function origin() {
    const c = chromeOffsets();
    return { x: window.screenX + c.x, y: window.screenY + c.y };
  }

  function getWindowBounds() {
    const o = origin();
    return {
      id,
      x: o.x,
      y: o.y,
      width: window.innerWidth,
      height: window.innerHeight,
      timestamp: Date.now(),
      hasBall: !!ball
    };
  }

  function emptyPortals() {
    return { left: null, right: null, top: null, bottom: null };
  }

  // Decide which edges currently have a live neighbour, and which part of the edge is shared
  function computePortals() {
    const me = getWindowBounds();
    const now = Date.now();
    const out = emptyPortals();

    for (const [pid, p] of peers) {
      if (now - p.seen > PEER_TIMEOUT_MS) continue;
      const b = p.b;
      const ovX = Math.min(me.x + me.width, b.x + b.width) - Math.max(me.x, b.x);
      const ovY = Math.min(me.y + me.height, b.y + b.height) - Math.max(me.y, b.y);
      const dx = (b.x + b.width / 2) - (me.x + me.width / 2);
      const dy = (b.y + b.height / 2) - (me.y + me.height / 2);

      let side = null, gap = 0, s0 = 0, s1 = 0;

      if (ovY >= MIN_OVERLAP) {
        gap = dx > 0 ? b.x - (me.x + me.width) : me.x - (b.x + b.width);
        if (gap >= ADJ_MIN_GAP && gap <= ADJ_MAX_GAP) {
          side = dx > 0 ? 'right' : 'left';
          s0 = Math.max(0, b.y - me.y);
          s1 = Math.min(me.height, b.y + b.height - me.y);
        }
      }
      if (!side && ovX >= MIN_OVERLAP) {
        gap = dy > 0 ? b.y - (me.y + me.height) : me.y - (b.y + b.height);
        if (gap >= ADJ_MIN_GAP && gap <= ADJ_MAX_GAP) {
          side = dy > 0 ? 'bottom' : 'top';
          s0 = Math.max(0, b.x - me.x);
          s1 = Math.min(me.width, b.x + b.width - me.x);
        }
      }
      if (side && (!out[side] || gap < out[side].gap)) {
        out[side] = { peerId: pid, s0, s1, gap };
      }
    }
    return out;
  }

  function applyPortalsToDom() {
    const sig = JSON.stringify(portals);
    if (sig === portalSig) return;
    portalSig = sig;
    for (const side of ['left', 'right', 'top', 'bottom']) {
      const el = portalEls[side];
      const p = portals[side];
      el.classList.toggle('active', !!p);
      if (!p) continue;
      if (side === 'left' || side === 'right') {
        el.style.top = p.s0 + 'px';
        el.style.height = (p.s1 - p.s0) + 'px';
      } else {
        el.style.left = p.s0 + 'px';
        el.style.width = (p.s1 - p.s0) + 'px';
      }
    }
  }

  // ---------- Messaging ----------
  function post(msg) {
    if (closed) return;
    try { channel.postMessage(msg); } catch (_) { /* channel closing */ }
  }

  function announce() {
    lastAnnounceAt = performance.now();
    post({ type: 'bounds', b: getWindowBounds() });
  }

  channel.onmessage = (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    const now = Date.now();

    switch (m.type) {
      case 'hello':
        announce(); // reply immediately so the newcomer discovers us
        break;

      case 'bounds':
        if (!m.b || m.b.id === id) return;
        peers.set(m.b.id, { b: m.b, seen: now });
        if (m.b.hasBall) lastBallSeenAt = now;
        break;

      case 'bye':
        peers.delete(m.id);
        break;

      case 'reset':
        crossings = 0;
        ball = null;
        drag = null;
        lastBallSeenAt = now;
        break;

      case 'handoff': {
        lastBallSeenAt = now;
        lastHandoffAt = now;
        crossings = (m.ball && m.ball.crossings || 0) + 1;
        if (m.to !== id || seenTransfers.has(m.transferId)) return;
        seenTransfers.add(m.transferId);
        const o = origin();
        ball = {
          x: m.ball.sx - o.x,   // screen -> local
          y: m.ball.sy - o.y,
          vx: m.ball.vx,
          vy: m.ball.vy,
          angle: m.ball.angle
        };
        drag = null;
        burst(Math.max(0, Math.min(window.innerWidth, ball.x)), ball.y, speedHue(Math.hypot(ball.vx, ball.vy)), 24);
        announce(); // tell everyone we now own the ball
        break;
      }
    }
  };

  function handoff(side) {
    const portal = portals[side];
    if (!ball || !portal) return;
    const o = origin();
    post({
      type: 'handoff',
      from: id,
      to: portal.peerId,
      transferId: crypto.randomUUID(),
      side,
      ball: { sx: o.x + ball.x, sy: o.y + ball.y, vx: ball.vx, vy: ball.vy, angle: ball.angle, crossings },
      ts: Date.now()
    });
    burst(ball.x, ball.y, speedHue(Math.hypot(ball.vx, ball.vy)), 24);
    ball = null;               // single owner: we drop the ball immediately
    lastHandoffAt = Date.now();
    announce();
  }

  // ---------- Ball ----------
  function spawnBall(broadcast) {
    const a = Math.random() * Math.PI * 2;
    const speed = 420;
    ball = {
      x: window.innerWidth / 2,
      y: window.innerHeight / 2,
      vx: Math.cos(a) * speed,
      vy: Math.sin(a) * speed,
      angle: 0
    };
    drag = null;
    crossings = 0;
    burst(ball.x, ball.y, 50, 28);
    if (broadcast) post({ type: 'reset', from: id });
    announce();
  }

  function inSegment(v, p) { return v >= p.s0 && v <= p.s1; }

  function step(dt) {
    portals = computePortals();
    applyPortalsToDom();
    if (!ball || drag) return;

    const decay = Math.exp(-DRAG_COEFF * dt);
    ball.vx *= decay;
    ball.vy *= decay;
    if (Math.hypot(ball.vx, ball.vy) < 6) { ball.vx = 0; ball.vy = 0; }

    ball.x += ball.vx * dt;
    ball.y += ball.vy * dt;
    ball.angle += (ball.vx / RADIUS) * dt;

    const w = window.innerWidth, h = window.innerHeight;

    const pvx = ball.vx, pvy = ball.vy;

    // Right edge
    if (ball.vx > 0 && ball.x + RADIUS >= w) {
      if (portals.right && inSegment(ball.y, portals.right)) {
        if (ball.x >= w) { handoff('right'); return; }
      } else { ball.x = w - RADIUS; ball.vx = -ball.vx * RESTITUTION; }
    }
    // Left edge
    if (ball.vx < 0 && ball.x - RADIUS <= 0) {
      if (portals.left && inSegment(ball.y, portals.left)) {
        if (ball.x <= 0) { handoff('left'); return; }
      } else { ball.x = RADIUS; ball.vx = -ball.vx * RESTITUTION; }
    }
    // Bottom edge
    if (ball.vy > 0 && ball.y + RADIUS >= h) {
      if (portals.bottom && inSegment(ball.x, portals.bottom)) {
        if (ball.y >= h) { handoff('bottom'); return; }
      } else { ball.y = h - RADIUS; ball.vy = -ball.vy * RESTITUTION; }
    }
    // Top edge
    if (ball.vy < 0 && ball.y - RADIUS <= 0) {
      if (portals.top && inSegment(ball.x, portals.top)) {
        if (ball.y <= 0) { handoff('top'); return; }
      } else { ball.y = RADIUS; ball.vy = -ball.vy * RESTITUTION; }
    }

    if (pvx * ball.vx < 0 || pvy * ball.vy < 0) {
      burst(ball.x, ball.y, speedHue(Math.hypot(ball.vx, ball.vy)), 10);
    }
  }

  // If nobody owns the ball (e.g. its window was closed), the lowest window id respawns it
  function maybeAutoSpawn() {
    const now = Date.now();
    if (ball || drag) return;
    if (now - startedAt < 1200) return;
    if (now - lastHandoffAt < 1000) return;
    if (now - lastBallSeenAt < 1500) return;
    let leader = id;
    for (const [pid, p] of peers) {
      if (now - p.seen <= PEER_TIMEOUT_MS && pid < leader) leader = pid;
    }
    if (leader === id) spawnBall(false);
  }

  function prunePeers() {
    const now = Date.now();
    for (const [pid, p] of peers) {
      if (now - p.seen > PEER_TIMEOUT_MS) peers.delete(pid);
    }
  }

  // ---------- Input (click-and-flick) ----------
  canvas.addEventListener('pointerdown', (e) => {
    if (!ball) return;
    if (Math.hypot(e.clientX - ball.x, e.clientY - ball.y) > RADIUS * 2.2) return;
    canvas.setPointerCapture(e.pointerId);
    canvas.classList.add('dragging');
    drag = {
      pid: e.pointerId,
      ox: ball.x - e.clientX,
      oy: ball.y - e.clientY,
      samples: [{ x: e.clientX, y: e.clientY, t: e.timeStamp }]
    };
    ball.vx = 0; ball.vy = 0;
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid || !ball) return;
    ball.x = Math.min(window.innerWidth - RADIUS, Math.max(RADIUS, e.clientX + drag.ox));
    ball.y = Math.min(window.innerHeight - RADIUS, Math.max(RADIUS, e.clientY + drag.oy));
    drag.samples.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    while (drag.samples.length > 2 && e.timeStamp - drag.samples[0].t > 100) drag.samples.shift();
  });

  function endDrag(e) {
    if (!drag || e.pointerId !== drag.pid) return;
    const s = drag.samples;
    const first = s[0], last = s[s.length - 1];
    const secs = (last.t - first.t) / 1000;
    if (ball && secs > 0.01) {
      let vx = (last.x - first.x) / secs;
      let vy = (last.y - first.y) / secs;
      const sp = Math.hypot(vx, vy);
      if (sp > MAX_SPEED) { vx *= MAX_SPEED / sp; vy *= MAX_SPEED / sp; }
      ball.vx = vx; ball.vy = vy;
    }
    drag = null;
    canvas.classList.remove('dragging');
  }
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);

  document.getElementById('spawn').addEventListener('click', () => spawnBall(true));

  // ---------- Rendering ----------
  function resize() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(window.innerWidth * dpr);
    canvas.height = Math.round(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (ball) {
      ball.x = Math.min(Math.max(ball.x, -RADIUS), window.innerWidth + RADIUS);
      ball.y = Math.min(Math.max(ball.y, RADIUS), window.innerHeight - RADIUS);
    }
    announce();
  }

  function speedHue(sp) { return 190 + Math.min(sp / 1200, 1) * 170; } // cyan -> red

  function burst(x, y, hue, n) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 80 + Math.random() * 280;
      particles.push({
        x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: 1, hue: hue + Math.random() * 60 - 30, size: 2 + Math.random() * 3.5
      });
    }
    if (particles.length > 300) particles.splice(0, particles.length - 300);
  }

  function render(dt) {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt * 1.8;
      if (p.life <= 0) { particles.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt;
      p.vx *= 0.96; p.vy *= 0.96;
      ctx.globalAlpha = p.life;
      ctx.fillStyle = 'hsl(' + p.hue + ' 100% 60%)';
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.size * p.life, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (!ball) { trail.length = 0; hudSpeed.style.width = '0%'; return; }

    const sp = Math.hypot(ball.vx, ball.vy);
    const hue = speedHue(sp);
    hudSpeed.style.width = Math.min(sp / 1200, 1) * 100 + '%';

    trail.push({ x: ball.x, y: ball.y });
    if (trail.length > 16) trail.shift();
    for (let i = 0; i < trail.length; i++) {
      const k = i / trail.length;
      ctx.globalAlpha = k * 0.35;
      ctx.fillStyle = 'hsl(' + hue + ' 100% 60%)';
      ctx.beginPath();
      ctx.arc(trail[i].x, trail[i].y, RADIUS * k * 0.9, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    ctx.save();
    ctx.translate(ball.x, ball.y);
    ctx.rotate(ball.angle);
    ctx.shadowColor = 'hsl(' + hue + ' 100% 60%)';
    ctx.shadowBlur = 28;
    const g = ctx.createRadialGradient(-7, -7, 3, 0, 0, RADIUS);
    g.addColorStop(0, 'hsl(' + hue + ' 100% 85%)');
    g.addColorStop(1, 'hsl(' + hue + ' 95% 52%)');
    ctx.beginPath();
    ctx.arc(0, 0, RADIUS, 0, Math.PI * 2);
    ctx.fillStyle = g;
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#fff7e6';
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(RADIUS - 4, 0);
    ctx.strokeStyle = 'rgba(10, 6, 24, 0.8)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(RADIUS * 0.45, 0, 3, 0, Math.PI * 2);
    ctx.fillStyle = '#fff7e6';
    ctx.fill();
    ctx.restore();
  }

  function updateHud() {
    const now = Date.now();
    let live = 0;
    for (const p of peers.values()) if (now - p.seen <= PEER_TIMEOUT_MS) live++;
    hudPeers.textContent = String(live);
    hudStatus.textContent = live > 0 ? 'Connected' : 'Searching for peer…';
    hudStatus.classList.toggle('ok', live > 0);
    hudBall.textContent = ball ? 'In this window' : 'In another window';
    hudCross.textContent = String(crossings);
  }

  // ---------- Loop ----------
  function detectMove() {
    const sig = [window.screenX, window.screenY, window.innerWidth, window.innerHeight,
      window.outerWidth, window.outerHeight].join(',');
    if (sig !== lastMoveSig) {
      lastMoveSig = sig;
      if (performance.now() - lastAnnounceAt > 30) announce();
    }
  }

  function frame(now) {
    if (closed) return;
    const dt = Math.min((now - lastFrame) / 1000, 0.05); // delta time, clamped
    lastFrame = now;
    detectMove();
    step(dt);
    render(dt);
    rafId = requestAnimationFrame(frame);
  }

  // ---------- Lifecycle ----------
  function teardown() {
    if (closed) return;
    post({ type: 'bye', id });
    closed = true;
    clearInterval(hbTimer);
    cancelAnimationFrame(rafId);
    window.removeEventListener('resize', resize);
    channel.onmessage = null;
    channel.close();
  }
  window.addEventListener('beforeunload', teardown);
  window.addEventListener('pagehide', teardown);
  window.addEventListener('resize', resize);

  resize();
  post({ type: 'hello', id });
  announce();
  hbTimer = setInterval(() => {
    announce();
    prunePeers();
    maybeAutoSpawn();
    updateHud();
  }, HEARTBEAT_MS);
  rafId = requestAnimationFrame(frame);
})();