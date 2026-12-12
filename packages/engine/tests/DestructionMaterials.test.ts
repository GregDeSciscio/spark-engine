import * as THREE from 'three/webgpu';
import { beforeAll, describe, expect, it } from 'vitest';
import { Random } from '../src/core/Random';
import { EntityWorld } from '../src/ecs/EntityWorld';
import { Destruction } from '../src/destruction/Destruction';
import { DustVolume } from '../src/destruction/DustVolume';
import { SteelPlate } from '../src/destruction/Steel';
import { authoredStructure } from '../src/destruction/core/authored';
import { PhysicsWorld, initRapier } from '../src/physics/PhysicsWorld';
import { resolveEmitterDescriptor } from '../src/vfx/descriptor';

const panel = () => authoredStructure([{
  kind: 'wall', material: 'steel', finish: 'metal', cell: 0.48,
  center: [0, 1.6, 0], halfExtents: [1.6, 1.6, 0.12], quaternion: [0, 0, 0, 1],
}], { seed: 19 });

async function setup(template: ReturnType<typeof panel>) {
  const entities = new EntityWorld({ capacity: 128 });
  const physics = await PhysicsWorld.create({ entities, fixedStepHz: 60 });
  const d = new Destruction({ entities, physics, random: new Random(10) }, template);
  const dir = new THREE.Vector3(0, 0, 1);
  const hit = () => {
    physics.step();
    return physics.raycast({ x: 0, y: 1.6, z: -2 }, dir, 4)!;
  };
  return { d, physics, dir, hit, dispose() { entities.dispose(); physics.dispose(); } };
}

describe('permanent material damage', () => {
  beforeAll(async () => { await initRapier(); });

  it('refits steel render and collision geometry and restores both without changing the authored template', async () => {
    const template = panel();
    const original = JSON.stringify(template.pieces);
    const a = await setup(template);
    const before = a.hit();
    const count = a.physics.bodies.colliderCount;
    expect(a.d.damage(before.part, 2, a.dir, before.point)).toBe(false);
    const bent = a.hit();
    expect(bent.point.z).toBeGreaterThan(before.point.z + 0.02);
    expect(a.physics.bodies.colliderCount).toBe(count);
    const save = a.d.save();
    expect(save.steel!.length).toBeGreaterThan(1);
    expect(save.marks!.length).toBeGreaterThan(0);
    const g = a.d.chunks.mesh.geometry;
    expect(g.getAttribute('position').array).not.toEqual(g.getAttribute('restPoint').array);
    expect(JSON.stringify(template.pieces)).toBe(original);

    const b = await setup(template);
    b.d.restore(JSON.parse(JSON.stringify(save)));
    expect(b.hit().point.z).toBeCloseTo(bent.point.z, 4);
    expect(b.d.save().marks).toEqual(save.marks);
    expect(b.d.save().steel).toEqual(save.steel);
    expect(b.d.chunks.mesh.geometry.getAttribute('position').array).toEqual(g.getAttribute('position').array);
    a.dispose();
    b.dispose();
  });

  it('holds its gauge, ignores grazing loads and caps accumulated yield', () => {
    const piece = panel().pieces[0]!;
    const plate = new SteelPlate(piece);
    const at = new THREE.Vector3(...piece.centroid);
    expect(plate.bend(at, new THREE.Vector3(1, 0, 0), 2, 1)).toBeNull();
    for (let i = 0; i < 10; i++) {
      const next = plate.bend(at, new THREE.Vector3(0, 0, 1), 2, 1);
      if (next) plate.offsets.splice(0, next.length, ...next);
    }
    const shape = plate.shape(plate.offsets);
    expect(Math.max(...plate.offsets.map(Math.abs))).toBeCloseTo(0.42);
    for (let i = 0; i < plate.offsets.length; i++) {
      const p = new THREE.Vector3(...shape.vertices[i]!);
      const q = new THREE.Vector3(...shape.vertices[i + plate.offsets.length]!);
      expect(p.distanceTo(q)).toBeCloseTo(0.24, 5);
    }
  });

  it('bounds impact history per chunk and retains the strongest burn on moving debris', async () => {
    const a = await setup(panel());
    const at = new THREE.Vector3(0, 1.6, -0.12);
    const p = a.hit().part;
    for (let i = 0; i < 12; i++) a.d.chunks.mark(p, at, 0.01 * (i + 1));
    a.d.chunks.mark(p, at, 0.7, true);
    a.d.chunks.mark(p, at, 0.2, true);
    const save = a.d.save();
    expect(save.marks).toHaveLength(5);
    expect(save.marks!.at(-1)![2][3]).toBe(0.7);
    a.d.debris.detach([p]);
    const b = await setup(panel());
    b.d.restore(JSON.parse(JSON.stringify(a.d.save())));
    expect(b.d.save().marks).toEqual(save.marks);
    expect(b.d.save().debris.bodies).toHaveLength(1);
    a.dispose();
    b.dispose();
  });
});

describe('GPU effects', () => {
  it('merges local dust, bounds simultaneous volumes and releases expired instances', () => {
    const dust = new DustVolume(2);
    const origin = new THREE.Vector3();
    const scene = new THREE.Scene();
    const lamp = new THREE.PointLight(0xff4400, 30);
    scene.add(dust.mesh, lamp);
    dust.emit(origin, 2, 1);
    dust.emit(origin, 2, 1);
    expect(dust.count).toBe(1);
    for (const x of [6, 12, 24]) dust.emit(new THREE.Vector3(x, 0, 0), 2, 1);
    dust.update(0.1, origin);
    expect(dust.mesh.geometry.instanceCount).toBe(2);
    lamp.intensity = 0;
    dust.update(6, origin);
    expect(dust.count).toBe(0);
    expect(dust.mesh.visible).toBe(false);
    dust.dispose();
    expect(scene.children).not.toContain(dust.mesh);
    lamp.dispose();
  });

  it('rejects an invalid GPU bounce and leaves ordinary emitters unchanged', () => {
    const geometry = new THREE.BoxGeometry();
    const material = new THREE.MeshStandardNodeMaterial();
    const render = { kind: 'mesh', geometry, material, align: 'velocity', bounce: { restitution: 0.34, friction: 0.47 } } as const;
    expect(resolveEmitterDescriptor({ render, space: 'world' }).render).toEqual(render);
    expect(() => resolveEmitterDescriptor({ render, space: 'local' })).toThrow(/world space/);
    expect(() => resolveEmitterDescriptor({ render: { ...render, bounce: { friction: -1, restitution: 1 } } })).toThrow(/friction/);
    expect(resolveEmitterDescriptor().render.kind).toBe('sprite');
    geometry.dispose();
    material.dispose();
  });
});
