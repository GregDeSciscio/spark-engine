import * as THREE from 'three/webgpu';
import { float, length, smoothstep, uv, vec2 } from 'three/tsl';
import { impactSurfaceFor, type MissionAudio } from '../audio/MissionAudio';
import {
  Decals,
  DisposeBag,
  Transform,
  prepareDecalMaterial,
  type AudioSystem,
  type Entity,
  type EntityWorld,
  type ParticleEmitterDescriptorInput,
  type ParticleSystem,
  type Random,
} from '@spark/engine';

/**
 * Shot presentation shared by every shooter: a muzzle flash (GPU burst plus a
 * one-tick point light) per gun, and the impact set (decal clipped to the
 * level mesh, sparks, a hit sound) for the whole scene. No damage rules here.
 */

export interface EffectsDeps {
  readonly entities: EntityWorld;
  readonly vfx: ParticleSystem;
  readonly scene: THREE.Scene;
}

function spawnEmitter(deps: EffectsDeps, bag: DisposeBag, preset: 'muzzleFlash' | 'sparks', overrides?: ParticleEmitterDescriptorInput): Entity | null {
  const { entities, vfx, scene } = deps;
  const eid = entities.create(Transform);
  bag.add(() => entities.destroy(eid));
  const handle = vfx.spawnEmitter(eid, preset, overrides);
  if (!handle) return null;
  scene.add(handle.object);
  bag.add(() => scene.remove(handle.object));
  return eid;
}

const FLASH_SECONDS = 0.05;

/**
 * A muzzle flash as whoever sees most of it sees it: its light (a share of the
 * gun's `flashIntensity`, out to `range` metres), the sparks a shot throws, and
 * any change to the burst's preset.
 */
export interface FlashView {
  readonly light: number;
  readonly range: number;
  readonly sparks: number;
  readonly particles?: ParticleEmitterDescriptorInput;
}

/** A hostile's, seen from down the street: in the dark it is how he gives himself away. */
export const FLASH_FROM_AFAR: FlashView = { light: 1, range: 7, sparks: 18 };

/**
 * The operator's own, seen from the shoulder camera a metre behind the gun. The
 * hostiles' burst from there (sprites up to 0.77 m, burning at 14 times white)
 * covered a third of the screen beside the crosshair when he aimed, and its light
 * lit him and the rain round him orange: every shot blinded him. Here the sparks
 * are a quarter the size and a third as bright, and the light a short flicker.
 */
export const FLASH_OVER_THE_SHOULDER: FlashView = {
  light: 0.12,
  range: 4,
  sparks: 8,
  particles: {
    size: [0.06, 0.13],
    colorOverLife: [
      [0, 5, 3.2, 1.4, 1],
      [0.5, 3.5, 1.8, 0.5, 0.8],
      [1, 1.4, 0.5, 0.1, 0],
    ],
  },
};

export class MuzzleFlash {
  private readonly deps: EffectsDeps;
  private readonly bag = new DisposeBag();
  private readonly light: THREE.PointLight;
  private readonly eid: Entity | null;
  private readonly intensity: number;
  private readonly sparks: number;
  private flashUntil = -1;

  constructor(deps: EffectsDeps, color: number, intensity: number, view: FlashView = FLASH_FROM_AFAR) {
    this.deps = deps;
    this.intensity = intensity * view.light;
    this.sparks = view.sparks;
    this.light = new THREE.PointLight(color, 0, view.range, 2);
    deps.scene.add(this.light);
    this.bag.add(() => {
      deps.scene.remove(this.light);
      this.light.dispose();
    });
    this.eid = spawnEmitter(deps, this.bag, 'muzzleFlash', view.particles);
  }

  fire(position: THREE.Vector3, direction: THREE.Vector3, now: number): void {
    this.light.position.copy(position);
    this.flashUntil = now + FLASH_SECONDS;
    if (this.eid !== null) this.deps.vfx.burstAt(this.eid, position, direction, this.sparks);
  }

  fixedUpdate(now: number): void {
    this.light.intensity = now < this.flashUntil ? this.intensity : 0;
  }

  dispose(): void {
    this.bag.dispose();
  }
}

export interface ImpactsDeps extends EffectsDeps {
  readonly audio: AudioSystem;
  readonly random: Random;
  /** Level meshes by physics entity, for clipping decals. */
  readonly worldMeshes: ReadonlyMap<Entity, THREE.Mesh>;
  readonly sfx: MissionAudio;
  /** The level's destructible structures: a round that strikes one chips its chunk (`levels/structures.ts`). */
  readonly structures?: { damage(eid: Entity, part: number, direction: THREE.Vector3, point: THREE.Vector3): boolean } | null | undefined;
}

function impactMaterial(): THREE.MeshStandardNodeMaterial {
  const m = prepareDecalMaterial(new THREE.MeshStandardNodeMaterial());
  m.color.setHex(0x0b0b0e);
  m.roughness = 0.9;
  m.metalness = 0;
  m.opacityNode = smoothstep(float(0.5), float(0.22), length(uv().sub(vec2(0.5, 0.5))));
  return m;
}

export class Impacts {
  private readonly deps: ImpactsDeps;
  private readonly bag = new DisposeBag();
  private readonly decals: Decals;
  private readonly material: THREE.MeshStandardNodeMaterial;
  private readonly sparksEid: Entity | null;

  constructor(deps: ImpactsDeps) {
    this.deps = deps;
    this.decals = new Decals(deps.scene, { dynamicCapacity: 64 });
    this.bag.add(this.decals);
    this.material = impactMaterial();
    this.bag.add(() => this.material.dispose());
    this.sparksEid = spawnEmitter(deps, this.bag, 'sparks', { capacity: 768 });
  }

  /**
   * A bullet struck level geometry at `point` with surface `normal` on entity
   * `eid`. `part` and `direction` (the ray's) say which chunk of a destructible
   * structure it was, if it was one: three pop it loose.
   */
  world(point: THREE.Vector3, normal: THREE.Vector3, eid: Entity, part = -1, direction?: THREE.Vector3): void {
    const { random, worldMeshes, vfx, sfx } = this.deps;
    if (part >= 0 && direction) this.deps.structures?.damage(eid, part, direction, point);
    const mesh = worldMeshes.get(eid);
    if (mesh) {
      this.decals.spawn({
        position: point,
        normal,
        size: random.range(0.09, 0.14),
        rotation: random.range(0, Math.PI * 2),
        target: mesh,
        material: this.material,
      });
    }
    if (this.sparksEid !== null) vfx.burstAt(this.sparksEid, point, normal, 10);
    const material = mesh ? (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) : undefined;
    sfx.impact(point, impactSurfaceFor(material?.name, point));
  }

  dispose(): void {
    this.bag.dispose();
  }
}
