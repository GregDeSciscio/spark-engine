import * as THREE from 'three/webgpu';
import { DisposeBag, Navigation, SurfaceLibrary, Transform, TriangleSoup, type Entity, type EntityWorld, type PhysicsWorld, type Random } from '@spark/engine';
import type { MantleZone } from '../actors/mantle';
import type { ObjectiveDef } from '../mission/Objectives';
import type { ReinforcementPoint } from '../mission/Alert';
import { STREET_BOUNDS, type MissionLevel } from './MissionLevel';

/**
 * A grey-box night street built in code: the fallback level (`?level=blockout`)
 * and the reference the Blender-authored street (tools/level-authoring/street.py)
 * was drawn from. Two rows of building slabs, crates and low walls for cover,
 * neon on the facades, and the street's three lanes in grey: the alley behind
 * the west row with its passages, and the fire escape up to the catwalk (a
 * stair of blocks here; the street's is a ramp). Everything is seeded so the
 * same seed gives the same street. Bakes its own navmesh at load; call
 * `initNavigation()` first.
 */

const STREET_HALF_WIDTH = 9;
const STREET_Z_MIN = -70;
const STREET_Z_MAX = 40;
const SIDEWALK = 2.5;
const NEON_COLORS = [0xff2bd6, 0x22e8ff, 0xff7a1a, 0x4dff6a, 0xff3d5a, 0x3d7bff, 0xffd23d, 0xb14dff] as const;
// The lanes, mirrored from what street.py builds for its seed, so the garrison's routes hold in both levels.
const ALLEY_IN = 20;
const ALLEY_OUT = 23.6;
const ALLEY_X = -21.8;
const ALLEY_Z_MAX = 2;
/** The street's passages into the alley, as built: [z0, z1]. */
const PASSAGES: readonly (readonly [number, number])[] = [
  [-19.15, -15.16],
  [-32.94, -30.54],
  [-59.41, -56.45],
];
const BROKER_PASSAGE_Z = (-32.94 + -30.54) / 2;
const OVERWATCH = { x0: 10.7, x1: 12.6, y: 4.5, z0: -40.5, z1: -13.5, stairX0: 10.8, stairX1: 12.4, stairFoot: -5, steps: 18 } as const;

/** [z0, z1] minus every passage: the pieces of a west building that stand. */
function cutPassages(z0: number, z1: number): [number, number][] {
  let pieces: [number, number][] = [[z0, z1]];
  for (const [p0, p1] of PASSAGES) {
    pieces = pieces.flatMap(([a, b]): [number, number][] => {
      if (b <= p0 || a >= p1) return [[a, b]];
      const out: [number, number][] = [];
      if (p0 - a > 1) out.push([a, p0]);
      if (b - p1 > 1) out.push([p1, b]);
      return out;
    });
  }
  return pieces;
}

interface Box {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
}

export function buildBlockout(scene: THREE.Scene, entities: EntityWorld, physics: PhysicsWorld, random: Random): MissionLevel {
  const bag = new DisposeBag();
  const spawned: Entity[] = [];
  const meshes = new Map<Entity, THREE.Mesh>();
  const navSoup = new TriangleSoup();
  bag.add(() => {
    for (const eid of spawned) entities.destroy(eid);
  });

  // ---- shared geometry and materials ----------------------------------------
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const surfaces = new SurfaceLibrary();
  bag.add(surfaces);
  const asphalt = surfaces.get('asphalt');
  const sidewalk = surfaces.get('concrete');
  const facade = surfaces.get('brick');
  const crate = surfaces.get('metal', { color: 0x3a3f4a, roughness: 0.55, metalness: 0.35 });
  const barrier = surfaces.get('metal', { color: 0x4a3a2a, roughness: 0.6, metalness: 0.2 });
  bag.add(() => unitBox.dispose());

  physics.layers.define('world', 'player', 'target', 'enemy');

  const addBox = (box: Box, material: THREE.Material, options: { shadow?: boolean; body?: boolean } = {}): THREE.Mesh => {
    const mesh = new THREE.Mesh(unitBox, material);
    mesh.position.set(box.x, box.y, box.z);
    mesh.scale.set(box.hx * 2, box.hy * 2, box.hz * 2);
    mesh.castShadow = options.shadow ?? true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    if (options.body ?? true) {
      const eid = entities.create([Transform, { x: box.x, y: box.y, z: box.z }]);
      physics.addBody(eid, { type: 'fixed', shape: { kind: 'box', hx: box.hx, hy: box.hy, hz: box.hz }, layer: 'world', friction: 0.8, events: false });
      spawned.push(eid);
      meshes.set(eid, mesh);
      navSoup.addBox(box.x, box.y, box.z, box.hx, box.hy, box.hz);
    }
    return mesh;
  };

  // ---- ground: street and raised sidewalks -------------------------------------
  const length = STREET_Z_MAX - STREET_Z_MIN;
  const zMid = (STREET_Z_MAX + STREET_Z_MIN) / 2;
  addBox({ x: 0, y: -0.5, z: zMid, hx: 80, hy: 0.5, hz: 100 }, asphalt, { shadow: false });
  for (const side of [-1, 1] as const) {
    const x = side * (STREET_HALF_WIDTH + SIDEWALK / 2);
    addBox({ x, y: 0.075, z: zMid, hx: SIDEWALK / 2, hy: 0.075, hz: length / 2 }, sidewalk, { shadow: false });
  }

  // ---- buildings: slabs along both sides, gaps for alleys ------------------------
  // The west row stops at the alley and is cut where the street has its passages.
  const neonLights: THREE.PointLight[] = [];
  const mantles: MantleZone[] = [];
  const mantleOn = (box: Box): void => {
    mantles.push({ minX: box.x - box.hx, maxX: box.x + box.hx, minZ: box.z - box.hz, maxZ: box.z + box.hz, bottom: box.y - box.hy, top: box.y + box.hy });
  };
  let neonIndex = 0;
  for (const side of [-1, 1] as const) {
    let z = STREET_Z_MIN;
    while (z < STREET_Z_MAX) {
      const depth = random.range(8, 16);
      const height = random.range(9, 24);
      const setback = random.range(0, 1.5);
      const front = STREET_HALF_WIDTH + SIDEWALK + setback;
      const back = side < 0 ? Math.min(front + depth, ALLEY_IN) : front + depth;
      const x = side * (front + back) / 2;
      const pieces = side < 0 ? cutPassages(z, z + depth) : [[z, z + depth] as [number, number]];
      for (const [z0, z1] of pieces) addBox({ x, y: height / 2, z: (z0 + z1) / 2, hx: (back - front) / 2, hy: height / 2, hz: (z1 - z0) / 2 }, facade);
      // A neon sign on the street face of most buildings, on its widest piece.
      if (random.next() < 0.55) {
        const color = NEON_COLORS[neonIndex++ % NEON_COLORS.length] as number;
        const signY = random.range(3, Math.min(height - 1, 9));
        const sign = new THREE.Mesh(unitBox, new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 2.5, roughness: 0.4 }));
        const faceX = side * front;
        const widest = pieces.reduce((a, b) => (b[1] - b[0] > a[1] - a[0] ? b : a), pieces[0] ?? [z, z + depth]);
        const signZ = (widest[0] + widest[1]) / 2;
        sign.position.set(faceX - side * 0.12, signY, signZ);
        sign.scale.set(0.2, random.range(0.6, 1.4), random.range(1.6, 3.2));
        scene.add(sign);
        bag.add(() => (sign.material as THREE.Material).dispose());
        const light = new THREE.PointLight(color, 22, 8, 2);
        light.position.set(faceX - side * 0.6, signY, signZ);
        scene.add(light);
        neonLights.push(light);
      }
      z += depth + random.range(1.5, 4);
    }
  }

  // ---- cover: crates and low barriers in the street ------------------------------
  for (let i = 0; i < 22; i++) {
    const big = random.next() < 0.4;
    const hx = big ? 1 : 0.5;
    const hy = 0.5;
    const hz = big ? 0.5 : 0.5;
    const x = random.range(-STREET_HALF_WIDTH + 1.5, STREET_HALF_WIDTH - 1.5);
    const z = random.range(STREET_Z_MIN + 6, STREET_Z_MAX - 12);
    const box = { x, y: hy, z, hx, hy, hz };
    addBox(box, crate);
    if (big && random.next() < 0.5) addBox({ x, y: 2 * hy + hy, z, hx: 0.5, hy, hz: 0.5 }, crate);
    else mantleOn(box);
  }
  for (let i = 0; i < 6; i++) {
    const x = random.range(-STREET_HALF_WIDTH + 2, STREET_HALF_WIDTH - 2);
    const z = random.range(STREET_Z_MIN + 10, STREET_Z_MAX - 16);
    const box = { x, y: 0.4, z, hx: 1.6, hy: 0.4, hz: 0.18 };
    addBox(box, barrier);
    mantleOn(box);
  }

  // ---- the alley: a far wall, its two ends, the knee walls the operator vaults ----
  addBox({ x: -(ALLEY_OUT + 2), y: 5, z: (STREET_Z_MIN - 2 + ALLEY_Z_MAX + 2) / 2, hx: 2, hy: 5, hz: (ALLEY_Z_MAX - STREET_Z_MIN + 4) / 2 }, facade);
  for (const z of [ALLEY_Z_MAX + 0.5, STREET_Z_MIN - 0.5]) addBox({ x: ALLEY_X, y: 4.5, z, hx: 2.1, hy: 4.5, hz: 0.5 }, facade);
  for (const box of [
    { x: -22.6, y: 0.55, z: -27, hx: 1, hy: 0.55, hz: 0.15 },
    { x: -20.95, y: 0.55, z: -48.5, hx: 0.95, hy: 0.55, hz: 0.15 },
  ]) {
    addBox(box, barrier);
    mantleOn(box);
  }

  // ---- the overwatch: a stair of blocks up to the catwalk ------------------------
  const o = OVERWATCH;
  const run = (o.stairFoot - o.z1) / o.steps;
  for (let k = 1; k <= o.steps; k++) {
    const top = (k * o.y) / o.steps;
    addBox({ x: (o.stairX0 + o.stairX1) / 2, y: top / 2, z: o.stairFoot - (k - 0.5) * run, hx: (o.stairX1 - o.stairX0) / 2, hy: top / 2, hz: run / 2 }, barrier);
  }
  addBox({ x: (o.x0 + o.x1) / 2, y: o.y - 0.05, z: (o.z0 + o.z1) / 2, hx: (o.x1 - o.x0) / 2, hy: 0.05, hz: (o.z1 - o.z0) / 2 }, barrier);
  addBox({ x: o.x0 + 0.03, y: o.y + 0.3, z: (o.z0 + o.z1) / 2, hx: 0.03, hy: 0.3, hz: (o.z1 - o.z0) / 2 }, barrier);
  addBox({ x: (o.x0 + o.x1) / 2, y: o.y + 0.3, z: o.z0 + 0.03, hx: (o.x1 - o.x0) / 2, hy: 0.3, hz: 0.03 }, barrier);

  // ---- far end: a wall so the street reads as enclosed ------------------------
  addBox({ x: 0, y: 6, z: STREET_Z_MIN - 1, hx: STREET_HALF_WIDTH + SIDEWALK + 2, hy: 6, hz: 1 }, facade);
  addBox({ x: 0, y: 6, z: STREET_Z_MAX + 1, hx: STREET_HALF_WIDTH + SIDEWALK + 2, hy: 6, hz: 1 }, facade);

  bag.add(() => {
    for (const light of neonLights) {
      scene.remove(light);
      light.dispose();
    }
  });

  const navigation = Navigation.bake(navSoup.positions, navSoup.indices);
  bag.add(navigation);

  // Range targets on the right sidewalk near the spawn, out of the patrol lanes.
  const targetSpots = [
    { position: new THREE.Vector3(9.5, 0.15, 24), yaw: 0 },
    { position: new THREE.Vector3(9.5, 0.15, 16), yaw: 0 },
  ];
  // The same garrison the street authors (eight riflemen and the broker), so the two levels play the same.
  const patrols = [
    { name: 'Rifleman 1', route: [new THREE.Vector3(5, 0, -4), new THREE.Vector3(-2, 0, -12), new THREE.Vector3(-4, 0, 6)] },
    { name: 'Rifleman 2', route: [new THREE.Vector3(4, 0, -24), new THREE.Vector3(-5, 0, -34)] },
    { name: 'Rifleman 3', route: [new THREE.Vector3(0, 0, -52), new THREE.Vector3(6, 0, -42), new THREE.Vector3(-6, 0, -44)] },
    // Kept off the insert: closer than this and the operator is seen before they move.
    { name: 'Rifleman 4', route: [new THREE.Vector3(7, 0, 12), new THREE.Vector3(-4, 0, 6), new THREE.Vector3(6, 0, 2)] },
    // The alley's watcher.
    { name: 'Rifleman 5', route: [new THREE.Vector3(ALLEY_X, 0, -10), new THREE.Vector3(ALLEY_X, 0, -44), new THREE.Vector3(-15.5, 0, BROKER_PASSAGE_Z)] },
    { name: 'Rifleman 6', route: [new THREE.Vector3(-5, 0, -62), new THREE.Vector3(5, 0, -64), new THREE.Vector3(2, 0, -56)] },
    { name: 'Rifleman 7', route: [new THREE.Vector3(-6, 0, -28), new THREE.Vector3(6, 0, -36), new THREE.Vector3(-4, 0, -40)] },
    { name: 'Rifleman 8', route: [new THREE.Vector3(7, 0, -2), new THREE.Vector3(7, 0, -20), new THREE.Vector3(2, 0, -30)] },
    { name: 'Broker', role: 'hvt' as const, route: [new THREE.Vector3(-7, 0, -38), new THREE.Vector3(-3, 0, -40), new THREE.Vector3(-6, 0, -34)] },
  ];
  // Ingress points for the alert director; the street authors the same set as
  // `spark.type=reinforce` empties (see `tools/level-authoring/street.py`).
  const reinforcements: ReinforcementPoint[] = [
    { id: 'depot_north', wave: 'alerted', position: new THREE.Vector3(-6.5, 0, -66), route: 'Rifleman 3' },
    { id: 'side_west', wave: 'alerted', position: new THREE.Vector3(ALLEY_X, 0, BROKER_PASSAGE_Z - 1.5), route: 'Rifleman 2' },
    { id: 'depot_east', wave: 'lockdown', position: new THREE.Vector3(7.5, 0, -60), route: 'Rifleman 3' },
    { id: 'square_east', wave: 'lockdown', position: new THREE.Vector3(7.5, 0, -14), route: 'Rifleman 1' },
    { id: 'extract_south', wave: 'lockdown', position: new THREE.Vector3(-6, 0, 22), route: null },
  ];

  // Insert at the near end, cross the street, take the broker, set the charge at the far wall, come back out.
  const objectives: ObjectiveDef[] = [
    { id: 'square', kind: 'reach', label: 'Reach the square', position: new THREE.Vector3(0, 0, -8), radius: 3 },
    { id: 'broker', kind: 'eliminate', label: 'Eliminate the broker', position: new THREE.Vector3(-7, 0, -38), radius: 1, target: 'Broker' },
    { id: 'charge', kind: 'plant', label: 'Set the charge on the depot wall', position: new THREE.Vector3(0, 0, STREET_Z_MIN + 1.4), radius: 2.2, holdSeconds: 3, fuseSeconds: 20, defuseSeconds: 4 },
    { id: 'extract', kind: 'extract', label: 'Extract at the insert', position: new THREE.Vector3(0, 0, STREET_Z_MAX - 6), radius: 3 },
  ];

  return {
    spawn: new THREE.Vector3(0, 0, STREET_Z_MAX - 6),
    spawnYaw: 0,
    meshes,
    targetSpots,
    patrols,
    reinforcements,
    objectives,
    navigation,
    // The blockout is grey boxes and nothing more: no structure comes down in it.
    structures: null,
    vfx: [],
    mantles,
    lights: neonLights,
    bounds: STREET_BOUNDS,
    dispose: () => bag.dispose(),
  };
}
