// sebas-roman-vanguard — an original battle.training Armor controller.
//
// Written from scratch for the promotedby.ai battle.training bot bounty.
// Disclosure: this repository is part of a paid promotion campaign for
// battle.training arranged through promotedby.ai. The bot and the opinions
// in the README are the author's own; the ladder is not an official model
// benchmark and results should not be quoted as one.
//
// Design, in one paragraph: two MBTs and two scouts (12 draft points).
// hello() precomputes a Dijkstra flow field per objective over passable
// terrain (passability always read from rules.terrainSpeed, never from a
// hard-coded terrain id, so buildings/water/rock are avoided on every map
// family). tick() assigns scouts to flank objectives and MBTs to the
// heaviest objective, holds offset spots around a point instead of stacking
// hulls on its centre, focus-fires the weakest visible contact with target
// leading, stops to shoot (moving dispersion is real), checks friendly-fire
// lanes before firing, dodges incoming artillery perpendicular to the
// impact, and reverses out when wedged. Pure logic: no network, no clock,
// no randomness. Every number sent back is an integer.

"use strict";

const FP = 65536;          // Q16.16 fixed point: 1 tile = 65536
const FULL = 4096;         // angle units per full turn, 0 = east, clockwise
const TAU = Math.PI * 2;

let R = null;              // rules
let MAP = null;            // map
let SIDE = 0;
let OBJECTIVES = [];       // hello-time objectives (positions/weights)
let FIELDS = [];           // per-objective Dijkstra distance fields
let SPAWN = null;          // our spawn tile [x, y]
let memory = new Map();    // contact id -> last seen {x,y,hp,kind,tick,heading,speed}
let stuck = new Map();     // unit id -> {x, y, since, recoverUntil, dir}
let assignments = new Map(); // unit id -> objective index

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function dist(ax, ay, bx, by) { const dx = bx - ax, dy = by - ay; return Math.sqrt(dx * dx + dy * dy); }
function tileOf(v) { return Math.floor(v / FP); }

function passable(tx, ty) {
  if (!MAP || tx < 0 || ty < 0 || tx >= MAP.width || ty >= MAP.height) return false;
  const cls = MAP.terrain[ty * MAP.width + tx];
  const sp = R && R.terrainSpeed ? R.terrainSpeed[cls] : undefined;
  // If the rules table is missing a class, treat plain-looking classes
  // conservatively: only classes the table marks with speed > 0 are open.
  return typeof sp === "number" && sp > 0;
}

function terrainCost(tx, ty) {
  const cls = MAP.terrain[ty * MAP.width + tx];
  const sp = R.terrainSpeed[cls];
  return sp > 0 ? FP / sp : Infinity; // road is cheap, forest/ford expensive
}

// Dijkstra from one objective over the whole grid. 128x128 = 16k tiles;
// a few objectives fit easily in the hello() budget with a binary heap.
function flowField(goalTx, goalTy) {
  const W = MAP.width, H = MAP.height;
  const field = new Float64Array(W * H).fill(Infinity);
  // Snap an impassable goal (objective centre on a building edge) to the
  // nearest passable tile in a small spiral.
  let gx = goalTx, gy = goalTy;
  if (!passable(gx, gy)) {
    outer: for (let r = 1; r <= 6; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        if (passable(goalTx + dx, goalTy + dy)) { gx = goalTx + dx; gy = goalTy + dy; break outer; }
      }
    }
  }
  if (!passable(gx, gy)) return field;
  const heap = []; // [cost, index]
  const push = (c, i) => {
    heap.push([c, i]);
    let n = heap.length - 1;
    while (n > 0) { const p = (n - 1) >> 1; if (heap[p][0] <= heap[n][0]) break; const t = heap[p]; heap[p] = heap[n]; heap[n] = t; n = p; }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let n = 0;
      for (;;) {
        let m = n; const l = 2 * n + 1, r = l + 1;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === n) break;
        const t = heap[m]; heap[m] = heap[n]; heap[n] = t; n = m;
      }
    }
    return top;
  };
  field[gy * W + gx] = 0;
  push(0, gy * W + gx);
  const DIRS = [[1,0,1],[-1,0,1],[0,1,1],[0,-1,1],[1,1,1.4142],[1,-1,1.4142],[-1,1,1.4142],[-1,-1,1.4142]];
  while (heap.length) {
    const [cost, idx] = pop();
    if (cost > field[idx]) continue;
    const x = idx % W, y = (idx / W) | 0;
    for (const [dx, dy, step] of DIRS) {
      const nx = x + dx, ny = y + dy;
      if (!passable(nx, ny)) continue;
      // No corner slips: a diagonal needs both orthogonal neighbours open,
      // so hulls never clip building corners.
      if (dx && dy && (!passable(x + dx, y) || !passable(x, y + dy))) continue;
      const nc = cost + step * terrainCost(nx, ny);
      const ni = ny * W + nx;
      if (nc < field[ni]) { field[ni] = nc; push(nc, ni); }
    }
  }
  return field;
}

// Steepest-descent waypoint from a unit's tile toward an objective field.
function waypoint(field, tx, ty) {
  const W = MAP.width;
  let best = null, bestCost = field[ty * W + tx];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (!passable(nx, ny)) continue;
    if (dx && dy && (!passable(tx + dx, ty) || !passable(tx, ty + dy))) continue;
    const c = field[ny * W + nx];
    if (c < bestCost) { bestCost = c; best = [nx, ny]; }
  }
  return best; // null when already at the field minimum
}

function gunSpec(kind) {
  const u = R && R.units ? R.units[kind] : null;
  const g = u && u.gun ? u.gun : {};
  return {
    range: g.maxRange || g.range || 14 * FP,
    shellSpeed: g.shellSpeed || 2 * FP,
    damage: g.damage || 0,
  };
}

// Desired heading (angle units) from unit to a fixed-point target.
function headingTo(u, tx, ty) {
  const rad = Math.atan2(ty - u.y, tx - u.x);
  let a = Math.round((rad / TAU) * FULL) % FULL;
  if (a < 0) a += FULL;
  return a;
}

function angleDiff(desired, current) {
  let d = (desired - current) % FULL;
  if (d > FULL / 2) d -= FULL;
  if (d < -FULL / 2) d += FULL;
  return d;
}

// Steer/throttle pair to drive toward a fixed-point point.
function driveToward(u, tx, ty, speedFrac) {
  const desired = headingTo(u, tx, ty);
  const diff = angleDiff(desired, u.heading || 0);
  const steer = clamp(Math.round((diff / 512) * FP), -FP, FP);
  // Slow right down while turning hard; never drive forward into a
  // heading error beyond ~100 degrees.
  const align = Math.cos((diff / FULL) * TAU);
  let throttle = 0;
  if (align > -0.2) throttle = Math.round(FP * speedFrac * clamp(align, 0.15, 1));
  return { steer, throttle, diff };
}

// Would a direct shell from u to (tx,ty) pass through a friendly hull?
function laneBlocked(u, tx, ty, friends) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (!len2) return false;
  for (const f of friends) {
    if (f.id === u.id || !f.alive) continue;
    const t = ((f.x - u.x) * dx + (f.y - u.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = u.x + t * dx, py = u.y + t * dy;
    if (dist(px, py, f.x, f.y) < 0.7 * FP) return true;
  }
  return false;
}

function leadPoint(u, c, spec) {
  let px = c.x, py = c.y;
  const speed = c.speed || 0;
  if (!speed || !spec.shellSpeed) return [px, py];
  const rad = ((c.heading || 0) / FULL) * TAU;
  for (let i = 0; i < 3; i++) {
    const flightTicks = dist(u.x, u.y, px, py) / spec.shellSpeed;
    px = c.x + Math.cos(rad) * speed * flightTicks;
    py = c.y + Math.sin(rad) * speed * flightTicks;
  }
  return [Math.round(px), Math.round(py)];
}

globalThis.controller = {
  draft(h) {
    const costs = (h.draft && h.draft.costs) || {};
    const budget = (h.draft && h.draft.budget) || 12;
    const squad = ["mbt", "mbt", "scout", "scout"];
    const total = squad.reduce((s, k) => s + (costs[k] || 0), 0);
    if (total <= budget) return squad;
    return (h.draft && h.draft.default) || ["scout", "mbt", "artillery"];
  },

  hello(h) {
    R = h.rules; MAP = h.map; SIDE = h.side;
    OBJECTIVES = h.objectives || [];
    SPAWN = MAP.spawns && MAP.spawns[SIDE] ? MAP.spawns[SIDE] : null;
    memory = new Map(); stuck = new Map(); assignments = new Map();
    FIELDS = OBJECTIVES.map((o) => flowField(tileOf(o.x), tileOf(o.y)));
  },

  tick(o) {
    const units = (o.units || []).filter((u) => u.alive);
    const contacts = o.contacts || [];
    const objectives = o.objectives && o.objectives.length ? o.objectives : OBJECTIVES;
    const tick = o.tick || 0;

    for (const c of contacts) {
      memory.set(c.id, { x: c.x, y: c.y, hp: c.hp, kind: c.kind, tick, heading: c.heading || 0, speed: c.speed || 0 });
    }
    // Forget stale memories (not seen for 10 s).
    for (const [id, m] of memory) if (tick - m.tick > 200) memory.delete(id);

    // Squad focus: weakest visible contact, tie-broken by closeness to
    // our centroid. Everyone who can reach it shoots the same hull.
    let focus = null;
    if (contacts.length && units.length) {
      const cx = units.reduce((s, u) => s + u.x, 0) / units.length;
      const cy = units.reduce((s, u) => s + u.y, 0) / units.length;
      let bestScore = Infinity;
      for (const c of contacts) {
        const score = (c.hp || 100) * FP + dist(cx, cy, c.x, c.y) * 0.5;
        if (score < bestScore) { bestScore = score; focus = c; }
      }
    }

    const score = o.score || [0, 0];
    const behind = score[SIDE] < score[1 - SIDE];
    const centreOpens = (R && R.centreOpensAt) || 0;

    // Objective assignment: scouts take flanks, MBTs the heaviest point.
    // Reassign only when the current point is ours and uncontested, or lost
    // beyond recovery, so hulls do not oscillate between points.
    const sortedObj = objectives
      .map((ob, i) => ({ ob, i }))
      .sort((a, b) => (b.ob.weight || 1) - (a.ob.weight || 1));
    units.forEach((u, ui) => {
      let cur = assignments.get(u.id);
      const curObj = cur !== undefined ? objectives[cur] : null;
      const keep = curObj && !(curObj.owner === SIDE && curObj.state === "held" && !behind && tick > 600 && ui % 2 === 1);
      if (keep && curObj) return;
      let pick;
      if (u.kind === "scout" && sortedObj.length > 1) {
        // Flank points first; before the centre opens, everyone flanks.
        const flanks = sortedObj.slice(1);
        pick = flanks[ui % flanks.length].i;
      } else if (tick < centreOpens && sortedObj.length > 1) {
        pick = sortedObj[1 + (ui % (sortedObj.length - 1))].i;
      } else {
        pick = sortedObj[0].i;
      }
      assignments.set(u.id, pick);
    });

    const orders = [];
    units.forEach((u, ui) => {
      const order = { id: u.id, throttle: 0, steer: 0 };
      const spec = gunSpec(u.kind);
      const target = focus && dist(u.x, u.y, focus.x, focus.y) <= spec.range * 1.15 ? focus : null;

      // --- Dodge incoming artillery: slide perpendicular, full throttle.
      let dodging = false;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < 2.2 * FP && (inc.ticks === undefined || inc.ticks <= 30)) {
          const away = headingTo(u, u.x + (u.y - inc.y), u.y - (u.x - inc.x));
          const diff = angleDiff(away, u.heading || 0);
          order.steer = clamp(Math.round((diff / 256) * FP), -FP, FP);
          order.throttle = FP;
          dodging = true;
          break;
        }
      }

      // --- Wedged recovery: commanded to move but barely displaced.
      const st = stuck.get(u.id) || { x: u.x, y: u.y, since: tick, recoverUntil: 0, dir: ui % 2 ? 1 : -1 };
      if (dist(st.x, st.y, u.x, u.y) > 0.6 * FP) { st.x = u.x; st.y = u.y; st.since = tick; }
      if ((u.blocked || tick - st.since > 90) && tick >= st.recoverUntil && !target) {
        st.recoverUntil = tick + 24; st.since = tick; st.dir = -st.dir;
      }
      stuck.set(u.id, st);
      const recovering = tick < st.recoverUntil;

      if (!dodging && recovering) {
        order.throttle = -Math.round(FP * 0.6);
        order.steer = st.dir * FP;
      } else if (!dodging) {
        const oi = assignments.get(u.id);
        const ob = oi !== undefined ? objectives[oi] : null;
        const field = oi !== undefined ? FIELDS[oi] : null;
        // Hold spot: offset around the point by unit index so hulls form a
        // loose ring instead of one friendly-fire stack on the centre.
        let gx = ob ? ob.x : u.x, gy = ob ? ob.y : u.y;
        if (ob) {
          const ang = (ui / Math.max(1, units.length)) * TAU + (SIDE ? Math.PI : 0);
          const ring = Math.min((ob.radius || 2 * FP) * 0.55, 2.4 * FP);
          gx = Math.round(ob.x + Math.cos(ang) * ring);
          gy = Math.round(ob.y + Math.sin(ang) * ring);
          if (!passable(tileOf(gx), tileOf(gy))) { gx = ob.x; gy = ob.y; }
        }
        const dGoal = dist(u.x, u.y, gx, gy);
        const inRange = target && dist(u.x, u.y, target.x, target.y) <= spec.range * 0.9;
        const lowHp = u.maxHp && u.hp !== undefined && u.hp < u.maxHp * 0.22;

        if (lowHp && SPAWN && !inRange) {
          // Break off toward spawn instead of donating a hull.
          const d = driveToward(u, (SPAWN[0] + 0.5) * FP, (SPAWN[1] + 0.5) * FP, 1);
          order.steer = d.steer; order.throttle = d.throttle;
        } else if (inRange) {
          // Stop to shoot: halted guns have no move dispersion. Scouts
          // keep a slow strafe so they are not sitting ducks.
          order.throttle = u.kind === "scout" ? Math.round(FP * 0.25) : 0;
          order.steer = u.kind === "scout" ? (ui % 2 ? FP : -FP) : 0;
        } else if (dGoal > 0.8 * FP) {
          let wx = gx, wy = gy;
          if (field && MAP) {
            const wp = waypoint(field, tileOf(u.x), tileOf(u.y));
            if (wp) { wx = (wp[0] + 0.5) * FP; wy = (wp[1] + 0.5) * FP; }
          }
          const d = driveToward(u, wx, wy, 1);
          order.steer = d.steer; order.throttle = d.throttle;
        } else {
          order.throttle = 0; order.steer = 0; // parked on the point: hold
        }
      }

      // --- Gunnery: lead the focus target, fire only with a clear lane.
      if (target) {
        const [ax, ay] = leadPoint(u, target, spec);
        order.aimAt = [ax, ay];
        const reloaded = u.reload === undefined || u.reload === 0;
        const inRange = dist(u.x, u.y, target.x, target.y) <= spec.range;
        if (reloaded && inRange && !laneBlocked(u, ax, ay, units)) {
          order.fire = [ax, ay];
        }
      } else if (focus) {
        order.aimAt = [Math.round(focus.x), Math.round(focus.y)];
      }

      order.throttle = clamp(Math.round(order.throttle), -FP, FP);
      order.steer = clamp(Math.round(order.steer), -FP, FP);
      orders.push(order);
    });

    return { units: orders };
  },
};
