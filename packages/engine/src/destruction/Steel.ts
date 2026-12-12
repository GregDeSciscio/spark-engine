import * as THREE from 'three/webgpu';
import type { Piece } from './core/pieces';
import type { V3 } from './core/math';

/**
 * One plastic displacement per through-thickness pair of prism corners.
 * A hit distributes the load over the plate, including shared corners on
 * adjacent cells. Both skins move together so the plate keeps its gauge.
 * Strain keeps the original mass and attachment graph until a bond fails.
 */
export class SteelPlate {
  private readonly normal: THREE.Vector3;
  private readonly points: THREE.Vector3[];
  private readonly gauge: number;
  private readonly v = new THREE.Vector3();
  readonly offsets: number[];

  constructor(readonly rest: Piece) {
    this.normal = new THREE.Vector3(...rest.faces[0]!.normal).normalize();
    const n = rest.vertices.length / 2;
    this.points = rest.vertices.slice(0, n).map((p) => new THREE.Vector3(...p));
    this.gauge = Math.abs(this.v.set(...rest.vertices[n]!).sub(this.points[0]!).dot(this.normal));
    this.offsets = this.points.map(() => 0);
  }

  /** Normal impulse above yield leaves a permanent set. Thick stock resists bending. */
  bend(at: THREE.Vector3, direction: THREE.Vector3, radius: number, drive: number): number[] | null {
    const incidence = this.normal.dot(direction);
    const excess = Math.abs(incidence) * drive - 0.014 * (this.gauge / 0.2) ** 2;
    if (excess <= 0) return null;
    const depth = Math.sign(incidence) * Math.min(0.33, excess * 0.24 / Math.max(0.08, this.gauge));
    let changed = false;
    const values = this.points.map((p, i) => {
      const v = this.v.copy(p).sub(at);
      const distance2 = Math.max(0, v.lengthSq() - v.dot(this.normal) ** 2);
      const w = Math.max(0, 1 - distance2 / (radius * radius));
      const was = this.offsets[i]!;
      const next = Math.max(-0.42, Math.min(0.42, was + depth * w * w));
      if (Math.abs(next - was) > 1e-6) changed = true;
      return next;
    });
    return changed ? values : null;
  }

  /** Map a contact on the convex collision envelope back to the struck skin. */
  surface(at: THREE.Vector3, dir: THREE.Vector3): THREE.Vector3 {
    const side = dir.dot(this.normal) > 0 ? 0 : this.gauge;
    const distance = this.v.copy(at).sub(this.points[0]!).dot(this.normal);
    return at.clone().addScaledVector(this.normal, side - distance);
  }

  /** Transfer the same corner displacements to fan centres and fracture-edge vertices. */
  warp(p: THREE.Vector3, values = this.offsets): THREE.Vector3 {
    // Opposing sides of an interior edge have different neighbours. Interpolate
    // its midpoint from the two shared corners alone to keep the seam closed.
    for (let i = 0; i < this.points.length; i++) {
      const j = (i + 1) % this.points.length;
      const v = this.v.copy(this.points[i]!).lerp(this.points[j]!, 0.5).sub(p);
      if (v.lengthSq() - v.dot(this.normal) ** 2 < 1e-4) return p.addScaledVector(this.normal, (values[i]! + values[j]!) / 2);
    }
    let sum = 0;
    let weights = 0;
    for (let i = 0; i < this.points.length; i++) {
      const v = this.v.copy(p).sub(this.points[i]!);
      const d2 = Math.max(0, v.lengthSq() - v.dot(this.normal) ** 2);
      if (d2 < 1e-9) return p.addScaledVector(this.normal, values[i]!);
      const weight = 1 / (d2 * d2);
      weights += weight;
      sum += weight * values[i]!;
    }
    return p.addScaledVector(this.normal, sum / weights);
  }

  shape(values: number[]): Piece {
    const vector = new THREE.Vector3();
    const box = new THREE.Box3();
    const vertices = this.rest.vertices.map((p, i): V3 => {
      vector.set(...p).addScaledVector(this.normal, values[i % values.length]!);
      box.expandByPoint(vector);
      return [vector.x, vector.y, vector.z];
    });
    const faces = this.rest.faces.map((face) => {
      const [a, b, c] = face.verts;
      const start = new THREE.Vector3(...vertices[a!]!);
      const end = new THREE.Vector3(...vertices[c!]!);
      const n = vector.set(...vertices[b!]!).sub(start).cross(end.sub(start)).normalize();
      return { ...face, normal: [n.x, n.y, n.z] as V3 };
    });
    return { ...this.rest, faces, vertices, min: box.min.toArray() as V3, max: box.max.toArray() as V3 };
  }
}
