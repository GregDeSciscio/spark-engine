import * as THREE from 'three/webgpu';
import {
  DisposeBag,
  InstancedRenderSync,
  LevelLoader,
  SurfaceLibrary,
  createHeightFog,
  type AssetManager,
  type DestructionDeps,
  type DestructionSounds,
  type Entity,
  type EntityWorld,
  type LevelEntityDescriptor,
  type LightingSystem,
  type Logger,
  type Navigation,
  type PhysicsWorld,
  type QualitySettings,
  type RenderSync,
} from '@spark/engine';
import type { MantleZone } from '../actors/mantle';
import type { ObjectiveDef, ObjectiveKind } from '../mission/Objectives';
import type { ReinforcementPoint, ReinforcementWave } from '../mission/Alert';
import { Structures, boxGeometry, type NavBox, type StructureHooks } from './structures';

/**
 * What the mission scene needs from a level, however it was made: the
 * procedural blockout and the Blender-authored street both produce one.
 */
export interface PatrolSpec {
  readonly name: string;
  /** Feet positions; the first is the spawn. */
  readonly route: readonly THREE.Vector3[];
  /** `hvt`: a high-value target an Eliminate objective names. Dressed and labelled apart from the riflemen. */
  readonly role?: 'hvt';
}

export interface MissionLevel {
  /** Where the operator starts, feet on the ground. */
  readonly spawn: THREE.Vector3;
  /** Camera yaw at spawn. 0 looks down -Z. */
  readonly spawnYaw: number;
  /** Level meshes by physics entity, so hits can clip decals to what they struck. */
  readonly meshes: ReadonlyMap<Entity, THREE.Mesh>;
  readonly targetSpots: readonly { readonly position: THREE.Vector3; readonly yaw: number }[];
  readonly patrols: readonly PatrolSpec[];
  /** Where the sector sends hostiles in from once it is alerted (`mission/Alert.ts`). */
  readonly reinforcements: readonly ReinforcementPoint[];
  readonly objectives: readonly ObjectiveDef[];
  /**
   * Baked at load for the blockout (ADR-009). The street's is tiled round its
   * structures and rebuilt where they change (`structures.navigation`).
   */
  readonly navigation: Navigation;
  /** The level's destructible structures (`spark.type=destructible`), or null for a level with none. */
  readonly structures: Structures | null;
  /** Authored particle sources: steam vents and the like (`spark.type=vfx`). */
  readonly vfx: readonly VfxSpot[];
  /** Low obstacles the operator vaults (`spark.type=mantle`). Hostiles walk round them. */
  readonly mantles: readonly MantleZone[];
  /** The level's local lights (neon), for volumetric cones and light meters. */
  readonly lights: readonly THREE.PointLight[];
  /** The playable extents, for fog volumes and rain. */
  readonly bounds: { readonly min: THREE.Vector3; readonly max: THREE.Vector3 };
  dispose(): void;
}

/**
 * The street's playable box; both levels are built to it. It reaches past the
 * west row to take in the alley behind it (`tools/level-authoring/street.py`),
 * so the fog volume fills the lane as well as the road.
 */
export const STREET_BOUNDS = { min: new THREE.Vector3(-24.5, 0, -76), max: new THREE.Vector3(14, 12, 46) };

/**
 * What the street's navmesh covers: the street, the alley, the catwalk and the
 * depot's yard behind its facade, walkable once the facade is down. Tiles are
 * 6.4 m, so it is 7 by 21 of them.
 */
const STREET_NAV_BOUNDS = { min: { x: -25, y: -1, z: -84 }, max: { x: 14.5, y: 9, z: 46 } };

export interface VfxSpot {
  readonly preset: 'steam' | 'smoke' | 'embers';
  readonly position: THREE.Vector3;
  readonly direction: THREE.Vector3;
}

/**
 * Half-width of the moon's shadow box, in metres. The street is 110 m long and
 * the old box covered all of it, which put 351 casters in the shadow pass —
 * a third of the frame's draw calls — to shadow buildings the player cannot
 * make out through the fog. A box that follows the operator covers what is
 * actually on screen, and spends the same shadow map on a quarter of the area,
 * so near shadows come out sharper as well as cheaper.
 */
const SHADOW_HALF = 40;
/** The moon's offset from whatever it is lighting. Constant, so its direction never changes. */
const MOON_OFFSET = new THREE.Vector3(-18, 40, -10);
const ORIGIN = new THREE.Vector3(0, 0, 0);
const WORLD_UP = new THREE.Vector3(0, 1, 0);

/** Night sky, moon, fog: the scene-level look every level shares until levels carry their own lighting rigs. */
export function applyAtmosphere(
  scene: THREE.Scene,
  quality: QualitySettings,
): { readonly moon: THREE.DirectionalLight; follow(x: number, z: number): void; dispose(): void } {
  scene.background = new THREE.Color(0x05060a);
  // Fog reaches full opacity around 120 m: the level's own sightline limit (ADR-004).
  const fog = createHeightFog({ color: 0x0a0e1c, density: 0.014, groundY: 0, falloff: 5, groundBoost: 1.0 });
  scene.fogNode = fog.node;

  const moon = new THREE.DirectionalLight(0x6f88d0, 2.2);
  moon.position.copy(MOON_OFFSET);
  moon.target.position.set(0, 0, 0);
  moon.castShadow = quality.shadows;
  moon.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
  moon.shadow.camera.near = 1;
  moon.shadow.camera.far = 120;
  moon.shadow.camera.left = -SHADOW_HALF;
  moon.shadow.camera.right = SHADOW_HALF;
  moon.shadow.camera.top = SHADOW_HALF;
  moon.shadow.camera.bottom = -SHADOW_HALF;
  moon.shadow.bias = -0.0006;
  moon.shadow.normalBias = 0.04;
  const hemi = new THREE.HemisphereLight(0x2a3a66, 0x0e0b08, 1.4);
  scene.add(moon, moon.target, hemi);

  // Light-space basis, for snapping the box to shadow-map texels. Without it a
  // box that follows the player crawls: every sub-texel move of the box
  // re-rasterises every shadow edge slightly differently and the whole scene
  // shimmers. The offset is constant, so the basis is computed once.
  const toWorld = new THREE.Matrix4().lookAt(MOON_OFFSET, ORIGIN, WORLD_UP);
  const toLight = toWorld.clone().transpose();
  const texel = (SHADOW_HALF * 2) / Math.max(1, quality.shadowMapSize);
  const snapped = new THREE.Vector3();

  return {
    moon,
    /** Centre the shadow box on a point, snapped to the shadow map's own grid. */
    follow(x: number, z: number): void {
      snapped.set(x, 0, z).applyMatrix4(toLight);
      snapped.x = Math.round(snapped.x / texel) * texel;
      snapped.y = Math.round(snapped.y / texel) * texel;
      snapped.applyMatrix4(toWorld);
      moon.target.position.copy(snapped);
      moon.position.copy(snapped).add(MOON_OFFSET);
      moon.target.updateMatrixWorld();
      moon.updateMatrixWorld();
    },
    dispose() {
      scene.remove(moon, moon.target, hemi);
      moon.dispose();
      hemi.dispose();
      scene.fogNode = null;
    },
  };
}

/** The CC0 prop kit (tools/asset-pipeline/fetch-polyhaven.mjs --kit=street), served from the app's models folder. */
export const PROP_KIT = [
  'fire_hydrant',
  'metal_trash_can',
  'trashbag',
  'barrel_03',
  'barrel_stove',
  'concrete_road_barrier',
  'old_tyre',
  'street_lamp_01',
  'utility_box_01',
  'water_manhole_cover',
  'cardboard_box_01',
  'plastic_crate_03',
  'power_box_01',
  'portable_generator',
] as const;

const OBJECTIVE_KINDS: readonly ObjectiveKind[] = ['reach', 'plant', 'eliminate', 'extract'];

const PROP_URLS: Readonly<Record<string, string>> = Object.fromEntries(PROP_KIT.map((id) => [id, `/models/${id}.glb`]));

export interface StreetLevelDeps extends DestructionDeps {
  readonly entities: EntityWorld;
  readonly physics: PhysicsWorld;
  readonly lighting: LightingSystem;
  readonly assets: AssetManager;
  readonly renderSync: RenderSync;
  readonly scene: THREE.Scene;
  readonly logger: Logger;
  /** The takes the structures play (`audio/destruction.ts`). */
  readonly sounds?: DestructionSounds | undefined;
  /** What the structures tell the mission: debris hitting a character, debris landing hard. */
  readonly hooks: StructureHooks;
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function str(v: unknown, fallback: string): string {
  return typeof v === 'string' && v.length > 0 ? v : fallback;
}

/**
 * The Blender-authored level (tools/level-authoring/street.py) through the
 * engine's level loader (ADR-008). The loader turns COL_ nodes, spawns and
 * lights into entities; the gameplay-only types (objective, patrol, target,
 * reinforce, vfx) come back as `unknown` descriptors and are read here, the
 * one place the showcase interprets its own extras. Its destructible boxes
 * become `Structures`, and the navmesh is tiled at load from the COL_ boxes
 * and the structures, so it can follow the damage. The one the asset pipeline
 * bakes beside the GLB knows nothing of the structures (they have no COL_
 * twins), so it is not read.
 */
export async function loadStreetLevel(deps: StreetLevelDeps, url = '/levels/street.glb'): Promise<MissionLevel> {
  const { entities, physics, assets, renderSync, scene, logger, lighting } = deps;
  const bag = new DisposeBag();

  // Repeated kit pieces become instanced batches instead of an object each:
  // one draw per sub-mesh however many times the piece is placed, in the
  // shadow pass as well as the main one. The street is not especially
  // repetitive — nine lamp posts, six trash bags, a handful of barrels — so
  // the threshold comes down to two, which is worth 142 draw calls here
  // (docs/rendering/effect-costs.md has the measurement).
  const instanced = new InstancedRenderSync(entities);
  bag.add(entities.addSystem(instanced));

  const level = await new LevelLoader({ entities, assets, renderSync, scene, physics, lighting, props: PROP_URLS, teams: ['player'], castShadow: true, receiveShadow: true, instanced, instanceThreshold: 2, shadowMinRadius: 0.35 }).load(url);
  bag.add(level);

  // The level's material names are surface names; swap in the procedural wet-city surfaces.
  const surfaces = new SurfaceLibrary();
  bag.add(surfaces);
  const surfaced = surfaces.applyTo(level.root);

  // Decals clip against the render twin of each collider: COL_<name> ↔ <name>.
  const meshes = new Map<Entity, THREE.Mesh>();
  let colliderIndex = 0;
  const objectives: (ObjectiveDef & { order: number })[] = [];
  const routes = new Map<string, { index: number; position: THREE.Vector3 }[]>();
  const roles = new Map<string, 'hvt'>();
  const reinforcements: (ReinforcementPoint & { order: number })[] = [];
  const targets: { index: number; position: THREE.Vector3 }[] = [];
  const vfx: VfxSpot[] = [];
  const mantles: MantleZone[] = [];
  let spawnYaw = 0;
  const positionOf = (d: LevelEntityDescriptor): THREE.Vector3 => new THREE.Vector3(d.node.position[0], d.node.position[1], d.node.position[2]);

  const navBoxes: NavBox[] = [];
  const breachable = new Set<string>();

  for (const d of level.descriptors) {
    if (d.kind === 'destructible') {
      if (d.node.spark.breach === true) breachable.add(d.structure);
      continue;
    }
    if (d.kind === 'collider') {
      if (d.shape === 'box') navBoxes.push({ position: d.node.position, quaternion: d.node.quaternion, halfExtents: d.halfExtents });
      else logger.warn(`street: ${d.node.path} is a trimesh collider, which the tiled navmesh does not take`);
      const eid = level.colliders[colliderIndex++];
      const twin = eid !== undefined ? level.renderTwin(eid) : null;
      if (eid !== undefined && twin) meshes.set(eid, twin);
      continue;
    }
    if (d.kind === 'spawn') {
      spawnYaw = num(d.node.spark.yaw, 0);
      continue;
    }
    if (d.kind !== 'unknown') continue;
    const s = d.node.spark;
    switch (d.type) {
      case 'objective': {
        const kind = str(s.kind, 'reach');
        if (!OBJECTIVE_KINDS.includes(kind as ObjectiveKind)) {
          logger.warn(`street: objective ${d.node.path} has unknown kind "${kind}"; skipped`);
          break;
        }
        objectives.push({
          id: str(s.id, d.node.name),
          kind: kind as ObjectiveKind,
          label: str(s.label, d.node.name),
          position: positionOf(d),
          radius: num(s.radius, 3),
          holdSeconds: num(s.hold, 3),
          fuseSeconds: num(s.fuse, 0),
          defuseSeconds: num(s.defuse, 4),
          ...(typeof s.target === 'string' && s.target.length > 0 ? { target: s.target } : {}),
          order: num(s.order, objectives.length),
        });
        break;
      }
      case 'patrol': {
        const route = str(s.route, 'patrol');
        const list = routes.get(route) ?? [];
        list.push({ index: num(s.index, list.length), position: positionOf(d) });
        routes.set(route, list);
        if (s.role === 'hvt') roles.set(route, 'hvt');
        break;
      }
      case 'reinforce': {
        // `wave` says which alert tier calls this ingress in; `route` is the
        // patrol the arrival adopts once its sweep runs out.
        const wave = str(s.wave, 'alerted') === 'lockdown' ? 'lockdown' : ('alerted' as ReinforcementWave);
        const route = s.route === undefined ? null : str(s.route, '');
        reinforcements.push({
          id: str(s.id, d.node.name),
          wave,
          position: positionOf(d),
          route: route === '' ? null : route,
          order: num(s.index, reinforcements.length),
        });
        break;
      }
      case 'target':
        targets.push({ index: num(s.index, targets.length), position: positionOf(d) });
        break;
      case 'vfx': {
        const preset = str(s.preset, 'steam');
        if (preset === 'steam' || preset === 'smoke' || preset === 'embers') {
          vfx.push({ preset, position: positionOf(d), direction: new THREE.Vector3(num(s.dx, 0), num(s.dy, 1), num(s.dz, 0)) });
        }
        break;
      }
      case 'mantle': {
        // The empty stands at the obstacle's base; `hx`/`hz` are its footprint, `top` its height in world y.
        const at = positionOf(d);
        const hx = num(s.hx, 0.5);
        const hz = num(s.hz, 0.5);
        mantles.push({ minX: at.x - hx, maxX: at.x + hx, minZ: at.z - hz, maxZ: at.z + hz, bottom: at.y, top: num(s.top, at.y + 1) });
        break;
      }
      default:
        logger.warn(`street: unknown spark.type "${d.type}" on ${d.node.path}`);
    }
  }

  const spawnPoint = level.spawn('player');
  if (!spawnPoint) throw new Error('street: no spark.type=spawn with team=player');
  const lights: THREE.PointLight[] = [];
  for (const eid of level.lights) {
    const light = lighting.lights.get(eid) as THREE.PointLight | undefined;
    if (light?.isPointLight) lights.push(light);
  }
  objectives.sort((a, b) => a.order - b.order);
  const patrols: PatrolSpec[] = [...routes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, points]) => {
      const role = roles.get(name);
      return { name, route: points.sort((a, b) => a.index - b.index).map((p) => p.position), ...(role ? { role } : {}) };
    });
  // An Eliminate that names a route nobody walks can never complete: say so at load, not at the end of the mission.
  for (const o of objectives) {
    if (o.target !== undefined && !routes.has(o.target)) logger.warn(`street: objective "${o.id}" targets "${o.target}", which no patrol route is called`);
  }
  targets.sort((a, b) => a.index - b.index);
  reinforcements.sort((a, b) => a.order - b.order);

  const builtAt = performance.now();
  const structures = new Structures(deps, { boxes: level.destructibles, breachable, geometry: boxGeometry(navBoxes), smokeBoxes: navBoxes, navBounds: STREET_NAV_BOUNDS, sounds: deps.sounds, hooks: deps.hooks });
  bag.add(structures);
  const navigation = structures.navigation;
  const stats = navigation.stats();
  logger.info(
    `street: ${level.entities.length} entities, ${level.colliders.length} colliders (${meshes.size} with render twins), ${level.lights.length} lights, ${level.props.length} props, ${surfaced} surfaced meshes, ${vfx.length} vfx spots, ${objectives.length} objectives, ${patrols.length} patrols, ${reinforcements.length} ingress points, ${mantles.length} mantle zones, structures ${structures
      .stats()
      .map((s) => `${s.name} (${s.chunks} chunks)`)
      .join(', ')}, navmesh ${stats.tiles} tiles ${stats.polys} polys in ${(performance.now() - builtAt).toFixed(0)} ms with the structures`,
  );

  return {
    spawn: new THREE.Vector3(spawnPoint.x, spawnPoint.y, spawnPoint.z),
    spawnYaw,
    meshes,
    targetSpots: targets.map((t) => ({ position: t.position, yaw: 0 })),
    patrols,
    reinforcements: reinforcements.map(({ order: _order, ...r }) => r),
    objectives: objectives.map(({ order: _order, ...o }) => o),
    navigation,
    structures,
    vfx,
    mantles,
    lights,
    bounds: STREET_BOUNDS,
    dispose: () => bag.dispose(),
  };
}
