import * as THREE from 'three/webgpu';
import { beforeAll, describe, expect, it } from 'vitest';
import { findConnections } from '../src/destruction/core/connections';
import type { P2, V3 } from '../src/destruction/core/math';
import { prism, type Piece } from '../src/destruction/core/pieces';
import { Debris, GONE, RUBBLE, STANDING, type DebrisOptions } from '../src/destruction/Debris';
import { Hinges } from '../src/destruction/Hinges';
import { Transform } from '../src/ecs/components/Transform';
import { EntityWorld } from '../src/ecs/EntityWorld';
import type { Entity } from '../src/ecs/EntityWorld';
import { PhysicsWorld, initRapier } from '../src/physics/PhysicsWorld';

/**
 * The debris and hinge layers on real Rapier, through the handle layer
 * (ADR-010): hanging, tiring, the step guard, sleeping, landing, shattering
 * into clusters, taking one chunk out of a body, and the link budget.
 */

/** An axis-aligned box as a piece (a slab, its own element, unless said otherwise). */
function box(id: number, min: V3, max: V3, kind: Piece['kind'] = 'slab', element = id): Piece {
  const w = max[0] - min[0];
  const h = max[1] - min[1];
  const poly: P2[] = [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ];
  return prism({ id, element, kind, poly, frame: { origin: min, u: [1, 0, 0], v: [0, 1, 0] }, thickness: max[2] - min[2], width: w, height: h, minus: 'outer', plus: 'inner', density: 2400 });
}

interface World {
  entities: EntityWorld;
  physics: PhysicsWorld;
  owner: Entity;
  debris: Debris;
  pieces: Piece[];
  dispose(): void;
}

/** A physics world at 60 Hz with a 40 m ground slab, and a structure entity owning `pieces`. */
async function world(pieces: Piece[], solverIterations?: number, options?: DebrisOptions): Promise<World> {
  const entities = new EntityWorld({ capacity: 1024 });
  const physics = await PhysicsWorld.create({ entities, fixedStepHz: 60, solverIterations });
  const ground = entities.create([Transform, { y: -0.5 }]);
  physics.addBody(ground, { type: 'fixed', shape: { kind: 'box', hx: 20, hy: 0.5, hz: 20 }, events: false });
  const owner = entities.create();
  const debris = new Debris(physics, owner, pieces, options);
  return {
    entities,
    physics,
    owner,
    debris,
    pieces,
    dispose(): void {
      debris.dispose();
      entities.dispose();
      physics.dispose();
    },
  };
}

/**
 * A 2 m post on the ground with a 1 m slab chunk glued to its top side, 3 m
 * up. The glue breaks (as Strain would) and the slab chunk comes loose.
 */
async function rig(strength?: number): Promise<World & { hinges: Hinges; step: (n: number) => void }> {
  const pieces = [box(0, [0, 0, 0], [0.4, 3, 0.4]), box(1, [0.4, 2.75, 0], [1.4, 3, 0.4])];
  const w = await world(pieces, 6); // as Destruction runs it: hinges want the stiffer solve
  const connections = findConnections(pieces);
  const hinges = new Hinges(w.debris, connections, pieces, strength === undefined ? {} : { strength });
  // As Destruction wires it: nothing a hinge holds settles into rubble.
  w.debris.canPile = (id) => !hinges.holds(w.debris.body(id)!.body);
  const side = connections.find((c) => c.a === 0 && c.b === 1)!;
  hinges.add([side.id]);
  w.debris.detach([1]);
  const step = (n: number): void => {
    for (let i = 0; i < n; i++) {
      w.debris.fixedUpdate();
      hinges.fixedUpdate(1 / 60, 9.81);
      w.physics.step();
    }
  };
  return { ...w, hinges, step };
}

function pieceCenter(w: World, p: number): THREE.Vector3 {
  return new THREE.Vector3(...w.pieces[p]!.centroid).applyMatrix4(w.debris.restToWorld(p, new THREE.Matrix4()));
}

function steps(w: World, n: number): void {
  for (let i = 0; i < n; i++) {
    w.debris.fixedUpdate();
    w.physics.step();
  }
}

describe('gradual destruction (hinges)', () => {
  beforeAll(async () => {
    await initRapier();
  });

  it('a chunk that came loose hangs from the edge it broke at instead of falling', async () => {
    const r = await rig();
    r.step(180);
    expect(r.debris.state[0]).toBe(STANDING);
    expect(r.hinges.linkCount).toBe(1);
    const y = pieceCenter(r, 1).y;
    // It swung down to hang below the post's top edge (≈ 3 m), not onto the ground.
    expect(y).toBeGreaterThan(1.9);
    expect(y).toBeLessThan(2.9);
    r.dispose();
  });

  it('rubble left on something that is then destroyed falls instead of floating', async () => {
    const w = await world([box(0, [0, 0, 0], [1, 2, 1]), box(1, [0, 2, 0], [1, 2.5, 1])]);
    w.debris.detach([1]); // came loose, but it sits on the post
    steps(w, 90);
    expect(w.debris.state[1]).toBe(RUBBLE);
    w.debris.remove(0); // the post is blown away
    steps(w, 150);
    // It woke, fell and settled again: on the ground now, not two metres up.
    expect(pieceCenter(w, 1).y).toBeLessThan(0.6);
    w.dispose();
  });

  it('a hinge too weak for what hangs from it tires and lets go', async () => {
    const r = await rig(2_000);
    r.step(240);
    expect(r.hinges.counters.torn).toBe(1);
    expect(r.hinges.linkCount).toBe(0);
    // Fallen to the ground (loose or settled into rubble there): where its centroid is now.
    expect(pieceCenter(r, 1).y).toBeLessThan(0.6);
    r.dispose();
  });

  it('a step that throws a chunk is undone, and one thrown again and again is let go', async () => {
    const r = await rig();
    r.debris.onTrapped = (body) => r.hinges.release(body);
    r.step(60);
    const before = pieceCenter(r, 1);
    // A hinge fighting a contact, as the solver sometimes does: 200 m/s out of nowhere, three steps running
    // (sideways, which the ball joint allows; straight up it would mostly soak up).
    for (let i = 0; i < 3; i++) {
      r.physics.bodies.setVelocity(r.debris.bodyOf(1)!, { x: 0, y: 0, z: 200 });
      r.physics.step();
      r.debris.fixedUpdate();
      r.hinges.fixedUpdate(1 / 60, 9.81);
      expect(pieceCenter(r, 1).distanceTo(before)).toBeLessThan(0.1);
    }
    expect(r.debris.counters.flung).toBe(3);
    // Trapped: the hinge let go, and the chunk falls like anything else.
    expect(r.hinges.linkCount).toBe(0);
    expect(r.hinges.counters.torn).toBe(1);
    r.step(240);
    expect(pieceCenter(r, 1).y).toBeLessThan(0.6);
    r.dispose();
  });

  it('nothing settles on a loose body, and stillness under a hinge does not count', async () => {
    // A block on a block on the ground, both loose; the lower one held (as a hinge would hold it).
    const w = await world([box(0, [0, 0, 0], [1, 1, 1]), box(1, [0, 1, 0], [1, 1.5, 1])]);
    let held = true;
    w.debris.canPile = (id) => !(held && w.debris.body(id)!.pieces.includes(0));
    w.debris.detach([0]);
    w.debris.detach([1]);
    steps(w, 120);
    // Still for two seconds, but what the upper one rests on can still move away.
    expect(w.debris.state[0]).toBeGreaterThanOrEqual(0);
    expect(w.debris.state[1]).toBeGreaterThanOrEqual(0);
    // Let go, the lower one has to stay put on its own before it settles; then the upper one settles on it.
    held = false;
    steps(w, 1);
    expect(w.debris.state[0]).toBeGreaterThanOrEqual(0);
    steps(w, 30);
    expect(w.debris.state[0]).toBe(RUBBLE);
    steps(w, 30);
    expect(w.debris.state[1]).toBe(RUBBLE);
    w.dispose();
  });

  it('rubble is not held up by a chunk hanging under it', async () => {
    // A block settled on a post and overhanging it; under the overhang, a loose chunk that hinges hold
    // (it lies on a stub here, but would hang from the block). The post goes: the block comes down.
    const w = await world([box(0, [0, 0, 0], [1, 2, 1]), box(1, [0, 2, 0], [2, 2.5, 1]), box(2, [1.05, 1.5, 0], [2, 1.97, 1]), box(3, [1.05, 0, 0], [2, 1.5, 1])]);
    w.debris.canPile = (id) => !w.debris.body(id)!.pieces.includes(2);
    w.debris.detach([2]);
    w.debris.detach([1]);
    steps(w, 60);
    expect(w.debris.state[1]).toBe(RUBBLE);
    w.debris.remove(0);
    steps(w, 120);
    // It tipped off where the post was; counted as held up by the hanging chunk, it stayed level, 2.25 m up.
    expect(pieceCenter(w, 1).y).toBeLessThan(2);
    w.dispose();
  });

  it('over budget, nothing settles in mid-air: bodies settle once they lie on something', async () => {
    const w = await world([box(0, [0, 8, 0], [1, 8.5, 1]), box(1, [3, 9, 0], [4, 9.5, 1]), box(2, [6, 10, 0], [7, 10.5, 1])], undefined, { maxBodies: 2 });
    for (const p of [0, 1, 2]) w.debris.detach([p]);
    for (let i = 0; i < 40; i++) {
      steps(w, 1);
      // Falling, one over budget: none of them is settled where it is.
      for (const p of [0, 1, 2]) if (pieceCenter(w, p).y > 1) expect(w.debris.state[p]).toBeGreaterThanOrEqual(0);
    }
    steps(w, 120);
    for (const p of [0, 1, 2]) {
      expect(w.debris.state[p]).toBe(RUBBLE);
      expect(pieceCenter(w, p).y).toBeLessThan(0.6);
    }
    w.dispose();
  });

  it('rubble on a loose chunk that is crushed falls instead of floating', async () => {
    const w = await world([box(0, [0, 0, 0], [1, 2, 1]), box(1, [0, 2, 0], [1, 2.5, 1])]);
    w.debris.detach([1]);
    steps(w, 60);
    expect(w.debris.state[1]).toBe(RUBBLE);
    // The post fails but stays where it stood, holding the rubble up as a loose body; then it is crushed.
    w.debris.detach([0]);
    steps(w, 5);
    expect(w.debris.state[1]).toBe(RUBBLE);
    expect(w.debris.crush(w.debris.bodyOf(0)!)).not.toBeNull();
    steps(w, 150);
    expect(pieceCenter(w, 1).y).toBeLessThan(0.6);
    w.dispose();
  });

  it('a stack of rubble falls at once when what it rests on goes, not peeled away from below', async () => {
    // A standing table 12 m long, 2 m up, and three layers of 24 blocks settled on it, each layer on the
    // one below: wider than a loss gathers rubble from, and more than a step's support queries.
    const pieces: Piece[] = [box(0, [0, 2, 0], [12, 2.5, 2])];
    for (let layer = 0; layer < 3; layer++)
      for (let i = 0; i < 12; i++) for (let k = 0; k < 2; k++) pieces.push(box(pieces.length, [i, 2.5 + layer * 0.5, k], [i + 1, 3 + layer * 0.5, k + 1]));
    const w = await world(pieces);
    const blocks = pieces.slice(1).map((p) => p.id);
    for (const p of blocks) w.debris.detach([p]);
    steps(w, 240);
    for (const p of blocks) expect(w.debris.state[p]).toBe(RUBBLE);
    w.debris.remove(0);
    // Judged chunk by chunk, each layer was held up by the one under it until that one fell: the
    // stack hung in the air and came away from the bottom up, over many steps.
    steps(w, 2);
    for (const p of blocks) expect(w.debris.state[p]).not.toBe(RUBBLE);
    expect(w.debris.counters.dropped).toBe(blocks.length);
    steps(w, 180);
    for (const p of blocks) expect(pieceCenter(w, p).y).toBeLessThan(1.8);
    w.dispose();
  });

  it('rubble on a support that came loose but stayed put stays, and falls once that moves off', async () => {
    const w = await world([box(0, [0, 0, 0], [1, 2, 1]), box(1, [0, 2, 0], [1, 2.5, 1])]);
    w.debris.detach([1]);
    steps(w, 60);
    expect(w.debris.state[1]).toBe(RUBBLE);
    // The post fails but stands where it stood: the block on it stays settled.
    w.debris.detach([0]);
    steps(w, 30);
    expect(w.debris.state[1]).toBe(RUBBLE);
    // Knocked aside, it holds nothing up within a few steps of moving off.
    w.physics.bodies.setVelocity(w.debris.bodyOf(0)!, { x: 3, y: 0, z: 0 });
    let fell = -1;
    for (let i = 0; i < 20 && fell < 0; i++) {
      steps(w, 1);
      if (w.debris.state[1] !== RUBBLE) fell = i;
    }
    expect(fell).toBeGreaterThanOrEqual(0);
    expect(fell).toBeLessThan(6);
    w.dispose();
  });

  it('rubble that settled as one body falls again as one body', async () => {
    const w = await world([box(0, [0, 0, 0], [2, 2, 1]), box(1, [0, 2, 0], [1, 2.5, 1]), box(2, [1, 2, 0], [2, 2.5, 1])]);
    w.debris.detach([1, 2]);
    steps(w, 60);
    expect(w.debris.state[1]).toBe(RUBBLE);
    expect(w.debris.state[2]).toBe(RUBBLE);
    w.debris.remove(0);
    steps(w, 1);
    expect(w.debris.state[1]).toBeGreaterThanOrEqual(0);
    expect(w.debris.state[2]).toBe(w.debris.state[1]);
    // Where it lay: one body, its chunks where they were, not thrown.
    expect(pieceCenter(w, 1).y).toBeGreaterThan(2.1);
    w.dispose();
  });

  it('subdivides a single occupied cell on impact, preserving mixed masses', async () => {
    const pieces = [box(0, [0, 4, 0], [0.5, 4.25, 1]), box(1, [0.5, 4, 0], [1, 4.25, 1])];
    pieces[0]!.mass = 75;
    pieces[1]!.mass = 975;
    const w = await world(pieces);
    const { debris, physics } = w;
    debris.detach([0, 1]);
    expect(physics.bodies.mass(debris.bodyOf(0)!)).toBeCloseTo(1050, 2);
    let events = 0;
    debris.onShatter = (ids) => {
      events++;
      expect(new Set(ids.map((id) => debris.bodyOf(id))).size).toBe(2);
    };
    for (let i = 0; i < 90 && !events; i++) steps(w, 1);
    expect(events).toBe(1);
    expect(debris.counters.refined).toBe(1);
    for (const p of pieces) expect(physics.bodies.mass(debris.bodyOf(p.id)!)).toBeCloseTo(p.mass, 2);
    w.dispose();
  });

  it('reports a landing without a phantom shatter when the budget is full', async () => {
    const w = await world([box(0, [0, 4, 0], [0.5, 4.25, 1]), box(1, [0.5, 4, 0], [1, 4.25, 1])], 6, { maxBodies: 1 });
    w.debris.detach([0, 1]);
    let lands = 0;
    w.debris.onLand = () => lands++;
    steps(w, 80);
    expect(w.debris.counters.constrained).toBeGreaterThan(0);
    expect(w.debris.counters.shattered).toBe(0);
    expect(lands).toBeGreaterThan(0);
    w.dispose();
  });

  it('a wall that lands hard still standing as built is crushed; a slab that lands hard shatters', async () => {
    // A storey-high wall of four chunks (two rows of two) and a slab of two, side by side, three metres up.
    const w = await world([
      box(0, [0, 3, 0], [1, 4.5, 0.2], 'wall', 10),
      box(1, [1, 3, 0], [2, 4.5, 0.2], 'wall', 10),
      box(2, [0, 4.5, 0], [1, 6, 0.2], 'wall', 10),
      box(3, [1, 4.5, 0], [2, 6, 0.2], 'wall', 10),
      box(4, [5, 3, 0], [6, 3.3, 1], 'slab', 11),
      box(5, [6, 3, 0], [7, 3.3, 1], 'slab', 11),
    ]);
    const buckled: number[][] = [];
    w.debris.onBuckle = (_at, _mass, pieces) => buckled.push([...pieces]);
    w.debris.detach([0, 1, 2, 3]);
    w.debris.detach([4, 5]);
    steps(w, 90);
    // The wall took the landing on its feet, as a member under a falling storey would: grit, not a
    // block standing on to hold the next storey up.
    expect(buckled).toEqual([[0, 1, 2, 3]]);
    for (const p of [0, 1, 2, 3]) expect(w.debris.state[p]).toBe(GONE);
    // The slab broke apart where it landed, as before.
    expect(w.debris.counters.shattered).toBe(1);
    expect(w.debris.state[4]).not.toBe(GONE);
    expect(w.debris.state[5]).not.toBe(GONE);
    w.dispose();
  });

  it('a chunk asleep on something wakes and falls when that is destroyed', async () => {
    const w = await world([box(0, [0, 0, 0], [1, 2, 1]), box(1, [0, 2, 0], [1, 2.5, 1])]);
    w.debris.canPile = () => false; // held, as if a hinge had it: Rapier sleeps it as a body instead of it turning to rubble
    w.debris.detach([1]);
    steps(w, 150);
    expect(w.physics.bodies.isSleeping(w.debris.bodyOf(1)!)).toBe(true);
    w.debris.remove(0);
    steps(w, 120);
    expect(pieceCenter(w, 1).y).toBeLessThan(0.6);
    w.dispose();
  });

  it('a chunk that drops onto the ground is heard landing once, as hard as it fell', async () => {
    const w = await world([box(0, [0, 3, 0], [1, 3.5, 1])]);
    const lands: Array<{ y: number; mass: number; speed: number }> = [];
    w.debris.onLand = (at, mass, speed) => lands.push({ y: at.y, mass, speed });
    w.debris.detach([0]);
    steps(w, 180);
    // 3 m down: about 7.7 m/s at the ground. A bounce may count again, but softer, and resting is silent.
    expect(lands.length).toBeGreaterThanOrEqual(1);
    expect(lands.length).toBeLessThanOrEqual(2);
    expect(lands[0]!.speed).toBeGreaterThan(6.5);
    expect(lands[0]!.speed).toBeLessThan(8.5);
    expect(lands[0]!.y).toBeLessThan(0.6);
    expect(lands[0]!.mass).toBeGreaterThan(1000);
    w.dispose();
  });

  it('resumes a multi-step fracture after a JSON checkpoint without reporting the impact twice', async () => {
    const pieces: Piece[] = [];
    for (let x = 0; x < 10; x++) for (let z = 0; z < 10; z++) pieces.push(box(pieces.length, [x, 5, z], [x + 1, 5.3, z + 1]));
    const w = await world(pieces);
    w.debris.detach(pieces.map((p) => p.id));
    for (let i = 0; i < 120 && !w.debris.counters.shattered; i++) steps(w, 1);
    const snapshot = w.debris.save();
    expect(snapshot.breaks?.[0]?.started).toBe(true);
    w.dispose();

    const restored = await world(pieces);
    restored.debris.load(JSON.parse(JSON.stringify(snapshot)));
    const { debris } = restored;
    expect(debris.save().breaks).toEqual(snapshot.breaks);
    steps(restored, 1);
    expect(debris.save().bodies.length).toBeGreaterThan(snapshot.bodies.length);
    expect(debris.save().breaks).toHaveLength(0);
    expect(debris.counters.shattered).toBe(0);
    restored.dispose();
  });

  it('a slab that lands hard shatters into clusters over a few steps, every chunk still accounted for', async () => {
    // A 6 m × 6 m slab of 1 m chunks, 5 m up.
    const pieces: Piece[] = [];
    for (let i = 0; i < 6; i++) for (let k = 0; k < 6; k++) pieces.push(box(pieces.length, [i, 5, k], [i + 1, 5.3, k + 1]));
    const w = await world(pieces);
    const { debris } = w;
    debris.detach(pieces.map((p) => p.id));
    const step = (): void => steps(w, 1);
    for (let i = 0; i < 120 && debris.counters.shattered === 0; i++) step();
    expect(debris.counters.shattered).toBe(1);
    // The break-out finishes within a couple of steps (36 colliders, a budget of 64 a step).
    step();
    step();
    // 2 m cells: clusters of up to four chunks, not 36 single-chunk bodies.
    const bodies = new Set(pieces.map((p) => debris.state[p.id]!));
    expect(bodies.size).toBeGreaterThan(2);
    expect(bodies.size).toBeLessThan(18);
    // Every chunk is in exactly one place, now and once it has all settled: rubble, or a body that lists it.
    const accounted = (): void => {
      for (const p of pieces) {
        const s = debris.state[p.id]!;
        if (s === RUBBLE) continue;
        expect(s).toBeGreaterThanOrEqual(0);
        expect(debris.body(s)!.pieces).toContain(p.id);
      }
    };
    accounted();
    for (let i = 0; i < 120; i++) step();
    accounted();
    // And every chunk has exactly one collider, owned by the structure and naming the chunk.
    for (const p of pieces) {
      const c = debris.colliderOf(p.id)!;
      expect(w.physics.bodies.info(c)).toMatchObject({ owner: w.owner, part: p.id });
    }
    w.dispose();
  });

  it('a chunk taken out of a body leaves the rest of that body as it was', async () => {
    const w = await world([0, 1, 2, 3].map((i) => box(i, [i, 3, 0], [i + 1, 3.3, 1])));
    const id = w.debris.detach([0, 1, 2, 3]);
    const handle = w.debris.body(id)!.body;
    w.debris.remove(1);
    expect(w.debris.body(id)!.body).toBe(handle);
    expect([...w.debris.body(id)!.pieces].sort()).toEqual([0, 2, 3]);
    expect(w.physics.bodies.colliders(handle)).toHaveLength(3);
    w.dispose();
  });

  it('a link dropped over budget is dropped once, so its bodies still count as held by the rest', async () => {
    // A post, a chunk on it, and two chunks side by side off that chunk's end.
    const pieces = [box(0, [0, 0, 0], [0.4, 3, 0.4]), box(1, [0.4, 2.75, 0], [1.4, 3, 0.4]), box(2, [1.4, 2.75, 0], [2.4, 3, 0.2]), box(3, [1.4, 2.75, 0.2], [2.4, 3, 0.4])];
    const connections = findConnections(pieces);
    const conn = (a: number, b: number): number => connections.find((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a))!.id;
    const w = await world(pieces);
    const hinges = new Hinges(w.debris, connections, pieces);
    w.debris.detach([1]);
    w.debris.detach([2, 3]);
    hinges.add([conn(0, 1), conn(1, 2)]);
    hinges.fixedUpdate(1 / 60, 9.81);
    expect(hinges.linkCount).toBe(2);
    // The budget shrinks to one link, and the outer pair gains a hinge: its link must be remade, and can't be.
    hinges.options.maxLinks = 1;
    hinges.add([conn(1, 3)]);
    hinges.fixedUpdate(1 / 60, 9.81);
    expect(hinges.linkCount).toBe(1);
    expect(hinges.holds(w.debris.bodyOf(1)!)).toBe(true);
    expect(hinges.audit()).toMatchObject({ untracked: 0, deadLinks: 0, badCounts: 0 });
    w.dispose();
  });
});
