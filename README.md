# PortalTab (2-Window Edition)

A two-window physics sandbox in plain HTML, CSS and JavaScript. A ball bounces inside one browser window and travels into the neighbouring window when the two are placed side by side. No libraries, no frameworks.

**Live site:** https://scriptwars-task-03-portaltab.vercel.app

## Setup

1. Open the live URL in a browser window.
2. Open the same URL in a second window (Ctrl+N, not just a new tab).
3. Place the two windows side by side, with the ball's window next to the other one.
4. Drag and flick the ball toward the glowing edge. It crosses into the other window.
5. Close one window: within 1.5 seconds the glowing edge turns back into a solid wall.

Run locally: open `index.html`, or run `npx serve .`. BroadcastChannel needs both windows on the same origin.

## Screenshots

- [Watch handoff demo (MP4)](screenshots/demo-handoff.mp4)

![Peer closed — portal edge reverted to solid wall](screenshots/wall-reverted.png)

## Files

- `index.html`: canvas, HUD (window ID, peer count, status, Reset / Spawn button) and the four portal edge elements.
- `style.css`: full-viewport zero-overflow layout, dim solid walls, glowing portal edges.
- `script.js`: peer discovery, heartbeat, physics loop, drag-to-flick input, handoff protocol and cleanup.

## How it works

- **Discovery:** each window creates an ID with `crypto.randomUUID()`, posts `hello` on `BroadcastChannel('portaltab-sync')`, and every window replies with its bounds.
- **Heartbeat:** each window posts its bounds every 400 ms, and immediately when it moves or resizes (`screenX`, `screenY`, `innerWidth`, `innerHeight` change). A peer with no message for 1.5 s is dropped, and its edge reverts to a solid wall. `beforeunload` / `pagehide` post a `bye` message and close the channel.
- **Shared coordinates:** a window's viewport origin in desktop space is `screenX + (outerWidth - innerWidth) / 2` and `screenY + (outerHeight - innerHeight)`. That subtracts the browser's title bar, tabs and borders.
- **Physics:** `requestAnimationFrame` with delta time (clamped to 50 ms), so speed does not depend on frame rate. Drag is `exp(-0.25 * dt)` and wall restitution is 0.95.
- **Active portal edge:** an edge is a portal only if a live peer is adjacent (gap between -40 and 150 px) and the windows share at least 24 px of that edge. The glow covers exactly the shared segment. Outside that segment the edge stays a solid wall.
- **Single owner:** only one window holds the ball at any time. If the owner closes, the window with the lowest ID respawns the ball. A manual Reset / Spawn broadcasts `reset` so other windows drop theirs.

## Questions

### Question 01
**What exact values are you sending over BroadcastChannel when the ball crosses the edge? If Window B is placed slightly lower than Window A on my screen, show me where the ball's y position is so it lines up.**

The sender posts one `handoff` message (see `handoff()` in `script.js`):

```js
{
  type: 'handoff',
  from: '<sender id>',
  to: '<receiver id>',
  transferId: '<uuid>',
  side: 'right',
  ball: { sx, sy, vx, vy, angle },
  ts: 1734700000000
}
```

`sx` and `sy` are the ball centre in shared desktop coordinates:

```
sx = A.originX + ball.x
sy = A.originY + ball.y
```

The receiver converts them to its own viewport with `ball.x = sx - B.originX` and `ball.y = sy - B.originY`. `vx`, `vy` and `angle` are copied unchanged, so velocity and angle are preserved.

Worked example. Window A's viewport origin is at y = 100 and Window B's is at y = 160 (B is 60 px lower). The ball leaves A at local y = 300:

```
sy        = 100 + 300 = 400
B local y = 400 - 160 = 240
```

The ball appears at y = 240 in B, at the same physical height on the screen. The portal only exists where the windows overlap vertically: A's glowing segment starts at local y = 60 (`max(0, B.y - A.y)`). A ball above that segment hits a solid wall.

### Question 02
**Walk me through the exact frame where the ball hits the portal edge. How do you stop the first window from sending multiple handoff messages and spawning duplicate balls?**

In `step(dt)` the frame goes like this:

1. The ball moves: `x += vx * dt`.
2. The right-edge check runs: `vx > 0 && x + radius >= width`.
3. If the right portal is active and `ball.y` is inside the shared segment, there is no bounce. The ball slides past the edge until its centre reaches the edge (`x >= width`). At that moment half the ball is visible in each window, so the crossing looks continuous.
4. On that frame `handoff('right')` posts the message and sets `ball = null` in the same synchronous call.

Duplicates are prevented because:

- The sender sets `ball = null` immediately, in the same call that posts the message, so the next frame has no ball to send. `step()` returns early without a ball.
- Each handoff has a unique `transferId`, and the receiver ignores IDs it has already seen.
- The message has a `to` field, so only the intended window accepts the ball.
- The receiver only hands the ball back when it moves toward the edge it arrived through. An arriving ball (moving away from that edge) cannot trigger a handoff back.
- A new owner announces `hasBall: true` immediately. The auto-respawn only runs when no window has reported a ball for 1.5 s, and only on the lowest-ID window.

## Checklist

- [x] Peer discovery through BroadcastChannel
- [x] Delta-time animation with requestAnimationFrame
- [x] Click-and-flick launching
- [x] Local to shared screen coordinate mapping with chrome offsets
- [x] Horizontal handoff preserving velocity and vertical alignment
- [x] Glowing active portal edge
- [x] Heartbeat: closing a window reverts the edge to a wall within 1.5 s
- [x] Reset / Spawn Ball button
- [x] Vertical (top/bottom) handoff and 3+ windows
- [x] No console errors, clean teardown on `beforeunload`