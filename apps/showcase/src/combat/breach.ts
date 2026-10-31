import * as THREE from 'three/webgpu';
import { DisposeBag } from '@spark/engine';
import type { MissionAudio } from '../audio/MissionAudio';

/**
 * The operator's breach charge (docs/design/destruction-in-missions.md): a
 * flat charge stuck on a breachable wall, its fuse light blinking faster as
 * the short fuse runs down. What it does when it goes is the scene's and the
 * structures' (`Structures.breach`); this is the thing on the wall and its
 * beeps. Like the satchel (`Demolition`), it waits under the street, unculled
 * for the warm-up's frame, so setting it compiles nothing.
 */

export const BREACH = {
  /** The Breacher loadout's charges; missions can place more. */
  carried: 2,
  /** Seconds interact is held at the wall to set one. */
  holdSeconds: 1,
  /** Seconds it burns once set: time to step back, not to walk away. */
  fuseSeconds: 3,
  /** How far (m) from the operator's chest the wall may be. */
  reach: 1.6,
  /** Its blast on whoever is near: lethal at the wall, nothing past `radius`; a wall in the way takes most of it. */
  radius: 5,
  peak: 160,
  occludedScale: 0.25,
  /** How far it is heard (m): a rifle carries 55, the depot charge 80. */
  heard: 75,
} as const;

/** Damage at `distance` from a breach charge: quadratic falloff, like the satchel's. */
export function breachDamage(distance: number, occluded: boolean): number {
  if (distance >= BREACH.radius) return 0;
  const k = 1 - Math.max(0, distance) / BREACH.radius;
  return BREACH.peak * k * k * (occluded ? BREACH.occludedScale : 1);
}

const PARKED_Y = -40;
const BLINK_SLOW = 0.5;
const BLINK_FAST = 0.08;

export class BreachCharge {
  private readonly bag = new DisposeBag();
  private readonly sfx: MissionAudio;
  private readonly group = new THREE.Group();
  private readonly led: THREE.MeshBasicMaterial;
  private readonly at = new THREE.Vector3();
  private set = false;
  private nextBlink = 0;
  private blinkOff = 0;
  private warmed = false;

  constructor(scene: THREE.Scene, sfx: MissionAudio) {
    this.sfx = sfx;
    const plateGeo = new THREE.BoxGeometry(0.42, 0.3, 0.05);
    const plateMat = new THREE.MeshStandardMaterial({ color: 0x3a3a2c, roughness: 0.8, metalness: 0.1 });
    const ledGeo = new THREE.SphereGeometry(0.016, 8, 6);
    this.led = new THREE.MeshBasicMaterial({ color: 0x3a0408 });
    const plate = new THREE.Mesh(plateGeo, plateMat);
    const led = new THREE.Mesh(ledGeo, this.led);
    led.position.set(0.14, 0.1, 0.035);
    for (const m of [plate, led]) {
      m.frustumCulled = false;
      this.group.add(m);
    }
    this.group.position.set(0, PARKED_Y, 0);
    scene.add(this.group);
    this.bag.add(() => {
      scene.remove(this.group);
      plateGeo.dispose();
      ledGeo.dispose();
      plateMat.dispose();
      this.led.dispose();
    });
  }

  /** Stuck on the wall at `point`, facing out along `normal`. */
  place(point: THREE.Vector3, normal: THREE.Vector3, now: number): void {
    this.set = true;
    this.at.copy(point);
    this.group.position.copy(point).addScaledVector(normal, 0.03);
    this.group.rotation.set(0, Math.atan2(normal.x, normal.z), 0);
    this.nextBlink = now;
  }

  /** It went off, or a reload took it back: into the bag. */
  clear(): void {
    this.set = false;
    this.group.position.set(0, PARKED_Y, 0);
    this.led.color.setHex(0x3a0408);
  }

  /** Blink and beep, faster as `fuseLeft` runs out. */
  fixedUpdate(now: number, fuseLeft: number): void {
    if (!this.warmed) {
      this.warmed = true;
      for (const m of this.group.children) m.frustumCulled = true;
    }
    if (!this.set) return;
    if (now >= this.nextBlink) {
      const k = 1 - Math.max(0, fuseLeft) / BREACH.fuseSeconds;
      this.nextBlink = now + THREE.MathUtils.lerp(BLINK_SLOW, BLINK_FAST, k * k);
      this.blinkOff = now + 0.05;
      this.sfx.chargeBeep(this.at, k);
    }
    this.led.color.setHex(now < this.blinkOff ? 0xff2a3a : 0x3a0408);
  }

  dispose(): void {
    this.bag.dispose();
  }
}
