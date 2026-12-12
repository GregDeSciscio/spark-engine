import * as THREE from 'three/webgpu';
import {
  Destruction,
  Navigation,
  authoredStructure,
  type BodyHandle,
  type DestructionDeps,
  type DestructionEvents,
  type DestructionSave,
  type DestructionSounds,
  type Entity,
  type NavBounds,
  type NavGeometry,
  type PieceBox,
  type Vec3Like,
} from '@spark/engine';

/**
 * The level's destructible structures (ADR-011, docs/design/destruction-in-missions.md):
 * one `Destruction` per `spark.structure` the level authored, the street's
 * depot facade and its breach wall, and the tiled navmesh that follows them.
 * The structures are on the mission's `world` layer, so the hostiles' eyes and
 * rounds, the camera and both kinds of capsule meet them as they meet the
 * static level. What they do to the mission (noise, damage, the alert) is
 * the scene's business, through `StructureHooks`.
 *
 * A checkpoint is every structure's `save()`; loading one builds every
 * structure afresh, restores it, and only then lets the old ones go, which
 * keeps the effects they share (rebuilding those took seconds in the slice).
 */

/** What the structures tell the scene. */
export interface StructureHooks {
  /** Debris struck a watched character (`Destruction.watchHits`): the game decides the damage. */
  hit(h: DestructionEvents['hit'], structure: string): void;
  /** Debris came down hard somewhere: the mass of all of it that landed this step, and how fast the hardest came. */
  land(at: THREE.Vector3, mass: number, speed: number, structure: string): void;
}

export interface StructuresOptions {
  readonly boxes: ReadonlyMap<string, readonly PieceBox[]>;
  /** Structures a breach charge can open (`spark.breach` on their boxes). */
  readonly breachable: ReadonlySet<string>;
  /** The level's static walkable geometry, for the navmesh's tiles. */
  readonly geometry: NavGeometry;
  readonly smokeBoxes?: readonly NavBox[];
  readonly navBounds: NavBounds;
  readonly sounds?: DestructionSounds | undefined;
  readonly hooks: StructureHooks;
}

/** A breach charge's hole: a door, from the footing up, and the small blast that cuts it. */
export const BREACH_HOLE = {
  /** Half its width (m), along the wall. */
  halfWidth: 0.8,
  /** Its height (m) above the wall's foot. */
  height: 2.35,
  /** How far behind and in front of the charge (m) a chunk counts as the wall's thickness. */
  depth: 0.6,
  /** The blast at its middle, for the flash, the dust, the soot and the shove round the frame. */
  radius: 0.6,
  /** How high (m) its middle is. */
  centre: 1.1,
} as const;

/**
 * A demolition charge's cut along a structure's foot: blasts this far apart (m),
 * this big, this high over the foot, rippling out from the crater a step apart
 * (fixed ticks) each way. The foot itself goes with the crater: every chunk whose
 * middle is under `band` over the foot and within `depth` of the face's line (the
 * wall's thickness). A blast only breaks a chunk loose, and the depot's concrete
 * footing, broken loose, settled upright where it stood: a knee-high kerb the length
 * of the facade, gapped or not as the crater happened to leave it, so whether the
 * yard opened to the navmesh was down to the run's seed. It goes at once, not blast
 * by blast: the crater's wave has shaken most of it loose before the ripple arrives.
 */
export const DEMOLITION_CUT = { spacing: 2.5, radius: 1.25, height: 0.45, ticks: 2, band: 0.9, depth: 0.6 } as const;

/**
 * A demolished structure is felled: for `ticks` fixed steps after the charge, anything of
 * it that is loose and still turned as it was built (within `upright` rad) is set turning
 * at `spin` rad/s about its middle, its foot kicked out toward the charge and its top over
 * away from it. Cut from its footing, a wall drops straight down and lands on its edge, and
 * a rigid body balances there where brickwork would go over: the depot's lifts, and the
 * chunks of its bottom course, stood on the facade's line as a wall of rubble.
 */
export const DEMOLITION_FELL = { ticks: 180, spin: 1.2, upright: (15 * Math.PI) / 180 } as const;

/**
 * Each structure's fracture seed (the same boxes and seed give the same chunks),
 * and the breach wall's blast wave. A breach charge is a cutting charge, not a
 * bomb: at the engine's default pressure the wave round the door broke its frame
 * in the one strain step it loads, and every breach brought the whole wall down.
 * At this one the jambs and lintel stand round a person-sized door.
 */
const STRUCTURES: Readonly<Record<string, { seed: number; blastPressure?: number }>> = { depot: { seed: 11 }, breach: { seed: 13, blastPressure: 3e4 } };
const felledAt = new THREE.Vector3();
const felledTurn = new THREE.Quaternion();
/** Smoke sampled along a sight line every this many metres: the smoke voxel's own size. */
const SMOKE_STEP = 0.5;
/** Navmesh tiles rebuilt per rendered frame, once a structure says it changed. */
const NAV_TILES_PER_FRAME = 1;

interface Built {
  readonly name: string;
  readonly d: Destruction;
  release(): void;
}

export class Structures {
  readonly navigation: Navigation;

  private readonly deps: DestructionDeps & { readonly scene: THREE.Scene };
  private readonly options: StructuresOptions;
  private built: Built[] = [];
  private readonly byStructure = new Map<Destruction, string>();
  /** A demolition cut still rippling along a structure's foot: blasts to come, by fixed tick. */
  private cuts: Array<{ name: string; tick: number; point: THREE.Vector3; normal: THREE.Vector3 }> = [];
  /** A demolished structure being felled until `until` (fixed tick): the way its panels go over, and those already sent. */
  private fells: Array<{ name: string; until: number; axis: THREE.Vector3; felled: Set<BodyHandle> }> = [];
  private tick = 0;
  private slowFrames = 0;
  private disposed = false;

  constructor(deps: DestructionDeps & { readonly scene: THREE.Scene }, options: StructuresOptions) {
    this.deps = deps;
    this.options = options;
    for (const [name, boxes] of options.boxes) this.built.push(this.build(name, boxes, null));
    // Tiled, so the tiles a structure reports changed are rebuilt from it as it now stands.
    this.navigation = Navigation.tiled((soup, min, max) => {
      options.geometry(soup, min, max);
      for (const b of this.built) b.d.navGeometry(soup, min, max);
    }, options.navBounds);
  }

  private build(name: string, boxes: readonly PieceBox[], save: DestructionSave | null): Built {
    const { entities, scene } = this.deps;
    const own = STRUCTURES[name] ?? { seed: 1 };
    const d = new Destruction(this.deps, authoredStructure(boxes, { seed: own.seed }), { layer: 'world', smokeBoxes: this.options.smokeBoxes, ...(own.blastPressure ? { blastPressure: own.blastPressure } : {}), ...(this.options.sounds ? { sounds: this.options.sounds } : {}) });
    scene.add(d.object);
    const off = d.systems().map((s) => entities.addSystem(s));
    const { hooks } = this.options;
    d.events.on('hit', (h) => hooks.hit(h, name));
    d.events.on('land', (l) => hooks.land(l.at, l.mass, l.speed, name));
    // The navmesh hears where the structure changed; the first build has no navmesh yet, and needs none.
    d.events.on('reshape', (r) => {
      if (this.disposed) return;
      for (const box of r.regions ?? [r]) this.navigation.invalidate(box.min, box.max);
    });
    if (save) d.restore(save);
    this.byStructure.set(d, name);
    return {
      name,
      d,
      release: () => {
        for (const o of off) o();
        this.byStructure.delete(d);
        d.dispose();
      },
    };
  }

  /** The structure by its authored name. */
  get(name: string): Destruction | undefined {
    return this.built.find((b) => b.name === name)?.d;
  }

  get names(): string[] {
    return this.built.map((b) => b.name);
  }

  /** The structure a raycast's `eid` belongs to, and its name, or null for anything else. */
  of(eid: Entity): { name: string; d: Destruction } | null {
    const d = Destruction.of(this.deps.entities, eid);
    const name = d ? this.byStructure.get(d) : undefined;
    return d && name !== undefined ? { name, d } : null;
  }

  /** Whether a breach charge can be set on the structure `eid` (a ray's hit) belongs to. */
  breachable(eid: Entity): boolean {
    const s = this.of(eid);
    return s !== null && this.options.breachable.has(s.name);
  }

  /** A blast at `point`: every structure within reach of it takes it. Returns the chunks it took out. */
  explode(point: Vec3Like, radius: number, normal: Vec3Like | null = null): number {
    const p = new THREE.Vector3(point.x, point.y, point.z);
    let taken = 0;
    for (const b of this.built) if (b.d.bounds.distanceToPoint(p) < radius * 3) taken += b.d.explode(p, radius, normal);
    return taken;
  }

  /**
   * A breach charge on `name` at `point` (on its face; `normal` out of it, toward
   * whoever set it) goes off: a person-sized door is cut through the wall from its
   * foot, then a small blast at the door's middle throws the flash, the dust and
   * the soot, and shoves the frame round it. Returns the chunks the door took.
   */
  breach(name: string, point: Vec3Like, normal: Vec3Like): number {
    const d = this.get(name);
    if (!d) return 0;
    const n = new THREE.Vector3(normal.x, 0, normal.z);
    if (n.lengthSq() < 1e-6) return 0;
    n.normalize();
    const across = new THREE.Vector3(n.z, 0, -n.x);
    const foot = d.bounds.min.y;
    const door = d.pieces
      .filter((p) => {
        const dx = p.centroid[0] - point.x;
        const dz = p.centroid[2] - point.z;
        return Math.abs(dx * across.x + dz * across.z) <= BREACH_HOLE.halfWidth && Math.abs(dx * n.x + dz * n.z) <= BREACH_HOLE.depth && p.centroid[1] - foot <= BREACH_HOLE.height;
      })
      .map((p) => p.id);
    const cut = d.remove(door);
    // The blast sits a little inside the wall, the way a charge's does.
    d.explode({ x: point.x - n.x * 0.2, y: foot + BREACH_HOLE.centre, z: point.z - n.z * 0.2 }, BREACH_HOLE.radius, n);
    return cut;
  }

  /**
   * A demolition charge at the foot of `name` (at `point`, `normal` out of the face
   * it sits against) goes off: the crater at `point`, then the cut, a row of small
   * blasts along the foot to both ends of the face, rippling out from the crater.
   * The foot goes with the crater (`DEMOLITION_CUT`), and what stood on it is felled,
   * away from the charge (`DEMOLITION_FELL`). A wall glued to the ground along its
   * length stands round a crater like an arch (a blast wave loads Strain for one
   * step, and one step breaks a handful of contacts, however hard it pushes); cut
   * from its footing, it comes down. Returns the chunks the crater and the cut took.
   */
  demolish(name: string, point: Vec3Like, normal: Vec3Like, radius: number): number {
    const d = this.get(name);
    if (!d) return 0;
    const n = new THREE.Vector3(normal.x, 0, normal.z).normalize();
    const across = new THREE.Vector3(n.z, 0, -n.x);
    const foot = d.bounds.min.y;
    const at = new THREE.Vector3(point.x, foot + DEMOLITION_CUT.height, point.z);
    const along = (c: readonly number[]): number => (c[0]! - at.x) * across.x + (c[2]! - at.z) * across.z;
    // How far the face runs each way from the crater, along the foot.
    const span = (sign: number): number => {
      let reach = 0;
      for (const p of d.pieces) reach = Math.max(reach, sign * along(p.centroid));
      return reach;
    };
    // The foot goes first, all of it: the crater's wave shakes it loose well before the ripple
    // gets there, and a chunk shaken loose is no longer the structure's to take.
    const feet = d.pieces.filter((p) => p.centroid[1] - foot < DEMOLITION_CUT.band && Math.abs((p.centroid[0] - point.x) * n.x + (p.centroid[2] - point.z) * n.z) <= DEMOLITION_CUT.depth);
    const taken = d.remove(feet.map((p) => p.id)) + d.explode(point, radius, n);
    for (const sign of [-1, 1]) {
      const reach = span(sign);
      for (let k = 1, s = DEMOLITION_CUT.spacing; s <= reach + DEMOLITION_CUT.spacing / 2; k++, s += DEMOLITION_CUT.spacing) {
        this.cuts.push({ name, tick: this.tick + k * DEMOLITION_CUT.ticks, point: at.clone().addScaledVector(across, sign * Math.min(s, reach)), normal: n });
      }
    }
    // Turning about n × up takes a panel's top away from the charge (-n) and its foot toward it.
    this.fells.push({ name, until: this.tick + DEMOLITION_FELL.ticks, axis: new THREE.Vector3(-n.z, 0, n.x), felled: new Set() });
    return taken;
  }

  /** Once a fixed step: a demolition cut's blasts as they come due, and the felling of what they cut. */
  fixedUpdate(): void {
    this.tick++;
    if (this.fells.length > 0) this.fell();
    if (this.cuts.length === 0) return;
    this.cuts = this.cuts.filter((c) => {
      if (c.tick > this.tick) return true;
      this.get(c.name)?.explode(c.point, DEMOLITION_CUT.radius, c.normal);
      return false;
    });
  }

  /** Anything of a structure being felled that is loose and still turned as built is sent over, once. */
  private fell(): void {
    const bodies = this.deps.physics.bodies;
    const upright = Math.cos(DEMOLITION_FELL.upright / 2);
    this.fells = this.fells.filter((f) => {
      const d = this.get(f.name);
      if (!d || this.tick > f.until) return false;
      const { debris } = d;
      for (let p = 0; p < d.pieces.length; p++) {
        if (debris.state[p]! < 0) continue;
        const body = debris.bodyOf(p);
        if (!body || f.felled.has(body) || !bodies.pose(body, felledAt, felledTurn) || Math.abs(felledTurn.w) < upright) continue;
        f.felled.add(body);
        bodies.setVelocity(body, null, { x: f.axis.x * DEMOLITION_FELL.spin, y: 0, z: f.axis.z * DEMOLITION_FELL.spin });
      }
      return true;
    });
  }

  /** A round struck chunk `part` of the structure `eid` belongs to: three pop it loose. Returns whether `eid` is one. */
  damage(eid: Entity, part: number, direction: Vec3Like, point?: Vec3Like): boolean {
    const s = this.of(eid);
    if (!s) return false;
    s.d.damage(part, 1, direction, point);
    return true;
  }

  /** A smoke grenade at `point` (in open air): its cloud floods round the nearest structure's chunks. */
  smoke(point: Vec3Like): void {
    Destruction.nearest(this.deps.entities, point)?.smoke('smoke', point);
  }

  /** Whether any structure has a cloud in the air: the cheap test before sampling a line. */
  get smoky(): boolean {
    return this.built.some((b) => b.d.smokes.cloudCount > 0);
  }

  /**
   * How much smoke a sight line from `from` to `to` passes through: the density
   * summed along it, per metre (a metre of the thickest smoke is 1). Zero in clear air.
   */
  smokeBetween(from: THREE.Vector3, to: THREE.Vector3, at = new THREE.Vector3()): number {
    if (!this.smoky) return 0;
    const length = from.distanceTo(to);
    const steps = Math.max(1, Math.ceil(length / SMOKE_STEP));
    let depth = 0;
    for (let i = 0; i < steps; i++) {
      at.lerpVectors(from, to, (i + 0.5) / steps);
      depth += Destruction.densityAt(this.deps.entities, 'smoke', at) * (length / steps);
    }
    return depth;
  }

  /** Every structure's destroyed state, by name: plain data, for a checkpoint. */
  save(): Record<string, DestructionSave> {
    return Object.fromEntries(this.built.map((b) => [b.name, b.d.save()]));
  }

  /**
   * Every structure as `saves` recorded it (as authored where a save is missing, or
   * with `null`): built afresh, restored, and only then the old ones let go. The
   * navmesh stays and rebuilds where each one stands, a tile a frame.
   */
  load(saves: Readonly<Record<string, DestructionSave>> | null): void {
    this.cuts = [];
    this.fells = [];
    const old = this.built;
    this.built = [...this.options.boxes].map(([name, boxes]) => this.build(name, boxes, saves?.[name] ?? null));
    for (const b of old) b.release();
    for (const b of this.built) this.navigation.invalidate(b.d.bounds.min, b.d.bounds.max);
  }

  /** Once a rendered frame: a navmesh tile where a structure changed, every other frame while frames run long. */
  update(dt: number, listener: THREE.Vector3): void {
    if (dt < 1 / 40 || ++this.slowFrames % 2 === 0) this.navigation.update(NAV_TILES_PER_FRAME);
    for (const b of this.built) b.d.listener.copy(listener);
  }

  /** The blast shake to add to the camera this frame; the structures share it, so it is added once. */
  get shakeOffset(): THREE.Vector3 | null {
    return this.built[0]?.d.shakeOffset ?? null;
  }

  /** Rebuild every waiting navmesh tile now; returns how many. */
  flushNav(): number {
    let n = 0;
    while (this.navigation.pendingTiles > 0) n += this.navigation.update(4);
    return n;
  }

  stats(): Array<{ name: string; chunks: number; standing: number; bodies: number; cascading: boolean; clouds: number }> {
    return this.built.map((b) => {
      const s = b.d.stats();
      return { name: b.name, chunks: s.chunks, standing: s.standing, bodies: s.bodies, cascading: s.cascading, clouds: s.smoke.clouds };
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const b of this.built) b.release();
    this.built = [];
    this.navigation.dispose();
  }
}

/** A box collider of the level, as the loader describes it: centre, turn, half extents (scale applied). */
export interface NavBox {
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
  readonly halfExtents: readonly [number, number, number];
}

/**
 * A level's box colliders as navmesh geometry: each one's eight corners in the
 * world, turned as it is (the fire escape's stair is a tilted box), for the tiles
 * it reaches. The same triangles the offline bake took from the COL_ nodes.
 */
export function boxGeometry(boxes: readonly NavBox[]): NavGeometry {
  const v = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const prepared = boxes.map((b) => {
    q.set(...b.quaternion);
    const [hx, hy, hz] = b.halfExtents;
    const positions: number[] = [];
    const min = new THREE.Vector3(Infinity, Infinity, Infinity);
    const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    // Bottom ring then top ring, (x0,z0) (x1,z0) (x1,z1) (x0,z1): TriangleSoup's box order, so its winding holds.
    for (const sy of [-1, 1])
      for (const [sx, sz] of [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ] as const) {
        v.set(sx * hx, sy * hy, sz * hz).applyQuaternion(q);
        v.x += b.position[0];
        v.y += b.position[1];
        v.z += b.position[2];
        positions.push(v.x, v.y, v.z);
        min.min(v);
        max.max(v);
      }
    return { positions, min, max };
  });
  return (soup, min, max) => {
    for (const b of prepared) {
      if (b.max.x < min.x || b.min.x > max.x || b.max.y < min.y || b.min.y > max.y || b.max.z < min.z || b.min.z > max.z) continue;
      soup.add(b.positions, BOX_INDICES);
    }
  };
}

/** Outward-wound faces of the box above, the order TriangleSoup and the offline bake use. */
const BOX_INDICES = [0, 1, 2, 0, 2, 3, 4, 7, 6, 4, 6, 5, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0];
