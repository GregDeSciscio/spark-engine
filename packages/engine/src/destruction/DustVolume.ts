import * as THREE from 'three/webgpu';
import { Break, If, cameraFar, cameraNear, cameraPosition, exp, float, Fn, instancedDynamicBufferAttribute, Loop, max, min, positionGeometry, positionView, positionWorld, saturate, smoothstep, sqrt, texture3D, uniform, varying, vec3, vec4, viewportLinearDepth } from 'three/tsl';
import { withoutOwnMotion } from '../rendering/Velocity';
import { rng } from './core/math';

interface Billow {
  origin: THREE.Vector3;
  radius: number;
  age: number;
  life: number;
  density: number;
  phase: number;
}

/** Expanding dust. The cubes bound integration only. Their back faces also work inside a plume. */
export class DustVolume {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.MeshBasicNodeMaterial>;
  private readonly clouds: Billow[] = [];
  private readonly bounds: THREE.InstancedBufferAttribute;
  private readonly state: THREE.InstancedBufferAttribute;
  private readonly noise: THREE.Data3DTexture;
  private readonly key = uniform(new THREE.Vector3());
  private readonly sun = uniform(new THREE.Vector3(0, 1, 0));
  private readonly sky = uniform(new THREE.Vector3());
  private readonly lamps = [0, 1].map(() => ({
    at: uniform(new THREE.Vector3()), tint: uniform(new THREE.Vector3()), range: uniform(1),
  }));
  private next = 0;

  constructor(readonly capacity: number) {
    const random = rng(2929);
    const data = Uint8Array.from({ length: 32 ** 3 }, () => random() * 256);
    const noise = new THREE.Data3DTexture(data, 32, 32, 32);
    this.noise = noise;
    noise.format = THREE.RedFormat;
    noise.minFilter = noise.magFilter = THREE.LinearFilter;
    noise.wrapS = noise.wrapT = noise.wrapR = THREE.RepeatWrapping;
    noise.needsUpdate = true;
    const cube = new THREE.BoxGeometry(2, 2, 2);
    const g = new THREE.InstancedBufferGeometry();
    g.index = cube.index;
    g.setAttribute('position', cube.getAttribute('position'));
    g.setAttribute('normal', cube.getAttribute('normal'));
    g.addEventListener('dispose', () => cube.dispose());
    const attr = (): THREE.InstancedBufferAttribute => new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.bounds = attr();
    // Centre/radius and extinction/age/noise phase are per instance.
    this.state = attr();
    const box = instancedDynamicBufferAttribute(this.bounds) as unknown as THREE.Node<'vec4'>;
    const props = instancedDynamicBufferAttribute(this.state) as unknown as THREE.Node<'vec4'>;
    const sphere = varying(box);
    const params = varying(props);
    const m = new THREE.MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, side: THREE.BackSide, fog: true });
    m.name = 'Dust:scattering';
    m.positionNode = withoutOwnMotion(positionGeometry.mul(box.w).add(box.xyz));
    m.colorNode = Fn(() => {
      const ray = positionWorld.sub(cameraPosition).normalize().toVar();
      const toCentre = sphere.xyz.sub(cameraPosition).toVar();
      const along = toCentre.dot(ray);
      const miss = toCentre.sub(ray.mul(along)).toVar();
      const radius = max(sphere.w, 0.001);
      const half = sqrt(max(radius.mul(radius).sub(miss.dot(miss)), 0));
      const start = max(0, along.sub(half));
      // Convert the opaque depth from view Z to distance along this pixel's ray.
      const z = (viewportLinearDepth as unknown as THREE.Node<'float'>).mul(cameraFar.sub(cameraNear)).add(cameraNear);
      const opaque = z.mul(positionView.length()).div(max(positionView.z.negate(), 0.0001));
      const stride = min(opaque, along.add(half)).sub(start).div(8).toVar();
      const light = vec3(0).toVar();
      const transmission = float(1).toVar();
      const base = this.sky.add(this.key.mul(ray.dot(this.sun).mul(0.21).add(0.52))).toVar();
      // Reject empty rays before touching the volume or evaluating local lights.
      If(stride.greaterThan(0.0001), () => {
        Loop(8, ({ i }) => {
          const p = cameraPosition.add(ray.mul(start.add(stride.mul(float(i).add(0.5))))).toVar();
          const local = p.sub(sphere.xyz).div(radius).toVar();
          const uvw = local.mul(0.12).add(vec3(params.z, params.y.mul(-0.06), params.z.mul(0.41))).toVar();
          const a = texture3D(noise, uvw).level(float(0)).r;
          const b = texture3D(noise, uvw.mul(2.37)).level(float(0)).r;
          const shape = smoothstep(0.18, 1, local.dot(local)).oneMinus();
          const density = shape.mul(smoothstep(0.15, 0.87, a.mul(0.72).add(b.mul(0.28)))).mul(params.x);
          const opacity = exp(density.mul(stride).negate()).oneMinus().toVar();
          const scatter = base.mul(saturate(local.dot(this.sun).mul(0.35).add(0.7))).toVar();
          for (const lamp of this.lamps) {
            const delta = p.sub(lamp.at).toVar();
            const d2 = delta.dot(delta);
            const falloff = saturate(d2.div(lamp.range).oneMinus());
            scatter.addAssign(lamp.tint.mul(falloff.mul(falloff).div(d2.add(0.7))));
          }
          light.addAssign(scatter.mul(transmission).mul(opacity));
          transmission.mulAssign(opacity.oneMinus());
          If(transmission.lessThan(0.015), () => { Break(); });
        });
      });
      const alpha = transmission.oneMinus();
      return vec4(light.div(max(alpha, 0.001)).mul(vec3(0.61, 0.53, 0.43)), alpha);
    })();
    g.instanceCount = 1; // Compile during warm-up with a zero-size proxy.
    this.mesh = new THREE.Mesh(g, m);
    this.mesh.name = 'Volumetric dust';
    this.mesh.frustumCulled = false;
  }

  get count(): number {
    return this.clouds.length;
  }

  emit(at: THREE.Vector3, radius: number, density: number): void {
    if (density <= 0 || radius <= 0) return;
    const near = this.clouds.find((c) => c.age < 0.32 && c.origin.distanceToSquared(at) < c.radius ** 2);
    if (near) {
      near.density = Math.min(2.4, near.density + 0.32 * density);
      near.radius = Math.min(5, Math.max(near.radius, radius));
      return;
    }
    const cloud = { origin: at.clone(), radius: Math.min(5, radius), age: 0, life: 2.3 + Math.min(radius, 4) * 0.6, density, phase: (++this.next * 0.618) % 1 };
    if (this.count === this.capacity) {
      const weight = (c: Billow): number => c.density * (1 - c.age / c.life) * c.radius;
      const weakest = this.clouds.reduce((a, b) => weight(a) < weight(b) ? a : b);
      if (weight(weakest) > weight(cloud)) return;
      this.clouds.splice(this.clouds.indexOf(weakest), 1);
    }
    this.clouds.push(cloud);
  }

  /** Follow scene lighting, including the blast flash. Keep the two strongest local lights. */
  private lighting(): void {
    let root: THREE.Object3D = this.mesh;
    while (root.parent) root = root.parent;
    let strongest = 0;
    this.sky.value.setScalar(0.38);
    this.key.value.setScalar(0);
    const nearby: { light: THREE.PointLight; at: THREE.Vector3; score: number }[] = [];
    root.traverseVisible((light) => {
      if (!(light instanceof THREE.Light) || !light.intensity) return;
      if (light instanceof THREE.DirectionalLight && light.intensity > strongest) {
        strongest = light.intensity;
        this.key.value.fromArray(light.color.toArray()).multiplyScalar(strongest * 0.38);
        this.sun.value.copy(light.getWorldPosition(new THREE.Vector3())).sub(light.target.getWorldPosition(new THREE.Vector3())).normalize();
      } else if (light instanceof THREE.HemisphereLight || light instanceof THREE.AmbientLight) {
        this.sky.value.addScaledVector(new THREE.Vector3(...light.color.toArray()), light.intensity * 0.22);
      } else if (light instanceof THREE.PointLight) {
        const at = light.getWorldPosition(new THREE.Vector3());
        let score = 0;
        for (const c of this.clouds) score = Math.max(score, light.intensity / (1 + at.distanceToSquared(c.origin)));
        nearby.push({ light, at, score });
      }
    });
    nearby.sort((a, b) => b.score - a.score);
    this.lamps.forEach((lamp, i) => {
      const item = nearby[i];
      if (!item) {
        lamp.tint.value.setScalar(0);
        return;
      }
      lamp.at.value.copy(item.at);
      lamp.tint.value.fromArray(item.light.color.toArray()).multiplyScalar(item.light.intensity * 0.19);
      lamp.range.value = (item.light.distance || 1000) ** 2;
    });
  }

  update(dt: number, eye: THREE.Vector3): void {
    for (let i = this.count - 1; i >= 0; i--) {
      const cloud = this.clouds[i]!;
      cloud.age += dt;
      if (cloud.age >= cloud.life || cloud.density * (1 - cloud.age / cloud.life) ** 2 < 0.009) this.clouds.splice(i, 1);
    }
    this.mesh.geometry.instanceCount = this.count;
    this.mesh.visible = this.count > 0;
    if (!this.count) return;
    this.lighting();
    this.clouds.sort((a, b) => b.origin.distanceToSquared(eye) - a.origin.distanceToSquared(eye));
    this.clouds.forEach((c, i) => {
      const t = c.age / c.life;
      const r = c.radius * (0.2 + 0.8 * (1 - Math.exp(-5 * t)));
      this.bounds.setXYZW(i, c.origin.x + t * 0.43, c.origin.y + t * 1.3, c.origin.z + t * 0.16, r);
      this.state.setXYZW(i, c.density * (1 - t) ** 2, c.age, c.phase, 0);
    });
    this.bounds.needsUpdate = this.state.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
    this.noise.dispose();
  }
}
