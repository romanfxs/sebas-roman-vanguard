// Local mock tests for controller.js.
//
// NOTE: this is our own harness, not the official battle.training
// simulator. It verifies the controller's contract (draft budget, integer
// orders, terrain avoidance, gunnery, dodging, recovery) against a fake
// observation. The official local simulator + upload smoke test still need
// to run once the battle.training account exists; results here are not a
// ladder rating and must not be quoted as one.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "controller.js"), "utf8");
eval(src); // defines globalThis.controller
const C = globalThis.controller;
const FP = 65536;

let passed = 0;
function check(name, fn) { fn(); passed++; console.log("ok -", name); }

// 32x32 map: plain, with a building wall (class 8) across the middle and
// one gap, plus a water strip (class 2). terrainSpeed marks 8 and 2 as 0.
const W = 32, H = 32;
const terrain = new Array(W * H).fill(0);
for (let y = 0; y < H; y++) if (y !== 16) terrain[y * W + 16] = 8; // wall + gap
for (let x = 0; x < W; x++) terrain[28 * W + x] = 2;               // water
const rules = {
  terrainSpeed: { 0: FP, 1: FP / 2, 2: 0, 3: Math.round(FP * 0.6), 4: 0, 5: Math.round(FP * 1.6), 6: 0, 7: FP, 8: 0 },
  centreOpensAt: 500,
  units: {
    mbt: { gun: { maxRange: 16 * FP, shellSpeed: 2 * FP, damage: 34 } },
    scout: { gun: { maxRange: 11 * FP, shellSpeed: 2 * FP, damage: 12 } },
  },
};
const objectives = [
  { x: 24.5 * FP, y: 16.5 * FP, radius: 3 * FP, weight: 4, owner: null, state: "empty" },
  { x: 24.5 * FP, y: 6.5 * FP, radius: 2 * FP, weight: 1, owner: null, state: "empty" },
  { x: 24.5 * FP, y: 25.5 * FP, radius: 2 * FP, weight: 1, owner: null, state: "empty" },
];
const hello = {
  side: 0, seed: 1, rules,
  map: { width: W, height: H, heights: new Array(W * H).fill(0), terrain, fog: new Array(W * H).fill(0), spawns: [[2, 16], [29, 16]] },
  objectives,
  draft: { roster: ["scout", "mbt", "artillery", "drone", "missile", "engineer", "apc"], costs: { scout: 2, mbt: 4, artillery: 4, drone: 2, missile: 4, engineer: 3, apc: 3 }, budget: 12, min: 3, max: 5, default: ["scout", "mbt", "artillery"] },
  units: [], enemyKinds: [],
};

check("draft fits the 12-point budget with 3-5 units", () => {
  const d = C.draft(hello);
  assert.ok(d.length >= 3 && d.length <= 5);
  assert.ok(d.reduce((s, k) => s + hello.draft.costs[k], 0) <= 12);
});

C.hello(hello);
const squad = [
  { id: 1, kind: "mbt", x: 4.5 * FP, y: 15.5 * FP, heading: 0, hp: 140, maxHp: 140, alive: true, reload: 0 },
  { id: 2, kind: "mbt", x: 4.5 * FP, y: 17.5 * FP, heading: 0, hp: 140, maxHp: 140, alive: true, reload: 0 },
  { id: 3, kind: "scout", x: 5.5 * FP, y: 10.5 * FP, heading: 0, hp: 60, maxHp: 60, alive: true, reload: 0 },
  { id: 4, kind: "scout", x: 5.5 * FP, y: 22.5 * FP, heading: 0, hp: 60, maxHp: 60, alive: true, reload: 0 },
];

check("orders are integers within bounds, one per living unit", () => {
  const out = C.tick({ tick: 600, side: 0, units: squad, contacts: [], incoming: [], score: [0, 0], objectives });
  assert.equal(out.units.length, 4);
  for (const o of out.units) {
    assert.ok(Number.isInteger(o.throttle) && Math.abs(o.throttle) <= FP);
    assert.ok(Number.isInteger(o.steer) && Math.abs(o.steer) <= FP);
  }
});

check("squad advances east toward objectives (throttle > 0)", () => {
  const out = C.tick({ tick: 601, side: 0, units: squad, contacts: [], incoming: [], score: [0, 0], objectives });
  assert.ok(out.units.every((o) => o.throttle > 0));
});

check("flow field routes through the wall gap, not into buildings", () => {
  // Unit just west of the wall, far from the gap: its waypoint must pull
  // it toward y=16 (the gap), i.e. steer south-east, not straight east.
  const u = [{ id: 1, kind: "mbt", x: 14.5 * FP, y: 4.5 * FP, heading: 0, hp: 140, maxHp: 140, alive: true, reload: 0 }];
  const out = C.tick({ tick: 602, side: 0, units: u, contacts: [], incoming: [], score: [0, 0], objectives });
  assert.ok(out.units[0].steer > 0, "expected a southward steer toward the gap");
});

check("focus fire: aims and fires at weakest contact in range", () => {
  const contacts = [
    { id: 91, kind: "mbt", x: 14.5 * FP, y: 15.5 * FP, hp: 140, heading: 2048, speed: 0 },
    { id: 92, kind: "scout", x: 13.5 * FP, y: 17.5 * FP, hp: 20, heading: 2048, speed: 0 },
  ];
  const out = C.tick({ tick: 603, side: 0, units: squad, contacts, incoming: [], score: [0, 0], objectives });
  const mbt = out.units[0];
  assert.ok(mbt.aimAt, "aimAt set");
  assert.ok(mbt.fire, "fire order issued");
  // Aim point should be near the weak scout, not the full-hp MBT.
  assert.ok(Math.abs(mbt.aimAt[0] - 13.5 * FP) < 2 * FP && Math.abs(mbt.aimAt[1] - 17.5 * FP) < 2 * FP);
});

check("friendly-fire lane blocks the shot", () => {
  const units = [
    { id: 1, kind: "mbt", x: 4.5 * FP, y: 16.5 * FP, heading: 0, hp: 140, maxHp: 140, alive: true, reload: 0 },
    { id: 2, kind: "mbt", x: 8.5 * FP, y: 16.5 * FP, heading: 0, hp: 140, maxHp: 140, alive: true, reload: 0 },
  ];
  const contacts = [{ id: 91, kind: "mbt", x: 14.5 * FP, y: 16.5 * FP, hp: 50, heading: 2048, speed: 0 }];
  const out = C.tick({ tick: 604, side: 0, units, contacts, incoming: [], score: [0, 0], objectives });
  assert.ok(!out.units[0].fire, "rear MBT must hold fire through its teammate");
  assert.ok(out.units[1].fire, "front MBT has a clear lane and fires");
});

check("incoming artillery triggers a full-throttle dodge", () => {
  const out = C.tick({ tick: 605, side: 0, units: [squad[0]], contacts: [], incoming: [{ x: 5.5 * FP, y: 15.5 * FP, ticks: 10 }], score: [0, 0], objectives });
  assert.equal(out.units[0].throttle, FP);
});

check("dead units get no orders; empty observation does not throw", () => {
  const out = C.tick({ tick: 606, side: 0, units: [{ ...squad[0], alive: false }], contacts: [], incoming: [], score: [0, 0], objectives });
  assert.equal(out.units.length, 0);
  assert.doesNotThrow(() => C.tick({ tick: 607, side: 0, units: [], contacts: [], incoming: [], score: [0, 0], objectives }));
});

check("tick stays fast on a full-size map (128x128 hello + 200 ticks)", () => {
  const BW = 128, BH = 128;
  const bt = new Array(BW * BH).fill(0);
  for (let i = 0; i < BW * BH; i++) if (i % 97 === 0) bt[i] = 8;
  const big = {
    ...hello,
    map: { width: BW, height: BH, heights: new Array(BW * BH).fill(0), terrain: bt, fog: new Array(BW * BH).fill(0), spawns: [[4, 64], [123, 64]] },
    objectives: objectives.map((o) => ({ ...o, x: o.x * 4, y: o.y * 4 })),
  };
  const t0 = Date.now();
  C.hello(big);
  for (let t = 0; t < 200; t++) {
    C.tick({ tick: 600 + t, side: 0, units: squad, contacts: [{ id: 91, kind: "mbt", x: 20 * FP, y: 16 * FP, hp: 90, heading: 2048, speed: 1000 }], incoming: [], score: [0, 0], objectives: big.objectives });
  }
  const ms = Date.now() - t0;
  console.log(`   hello+200 ticks on 128x128: ${ms} ms`);
  assert.ok(ms < 5000);
});

console.log(`\n${passed} mock checks passed.`);
