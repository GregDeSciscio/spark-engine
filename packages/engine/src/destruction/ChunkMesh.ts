import * as THREE from 'three/webgpu';
import { attribute, bumpMap, float, Fn, If, int, ivec2, mat4, mix, mx_fractal_noise_float, mx_noise_float, mx_worley_noise_float, normalLocal, normalView, positionGeometry, positionPrevious, smoothstep, textureLoad, uniform, varying, vec3, vec4 } from 'three/tsl';
import { CHUNK_SURFACES, surfaceShading, type SurfaceSpace } from '../rendering/Surfaces';
import { writesVelocity } from '../rendering/Velocity';
import type { SteelPlate } from './Steel';
import { profile } from './core/materials';
import type { Connection } from './core/connections';
import { rng, type V3 } from './core/math';
import type { Piece, Surface } from './core/pieces';

/** Paint per surface; fracture faces are raw concrete, varied a little per chunk. */
export const CHUNK_PALETTE: Record<Surface, number> = {
  outer: 0xe4d3b4,
  edge: 0xd9c6a5,
  inner: 0xf1ede4,
  floor: 0xb8b1a3,
  ceiling: 0xf4f1ea,
  fracture: 0x7f7b74,
};

/** Flat-shaded triangles for one chunk, in its rest (world) pose, coloured per face. */
export function pieceGeometry(piece: Piece, random: () => number, filter?: (surface: Surface) => boolean): THREE.BufferGeometry {
  const positions: number[] = [];
  const normals: number[] = [];
  const colors: number[] = [];
  const rough: number[] = [];
  const shade = 0.9 + random() * 0.2;
  const color = new THREE.Color();
  const mat = profile(piece);
  const tip = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const edge = new THREE.Vector3();
  // Give both caps and their shared cut exactly the same jagged edge. The
  // solver and colliders retain their original convex polygons.
  const mids = new Map<number, V3>();
  const key = (a: number, b: number): number => Math.min(a, b) * piece.vertices.length + Math.max(a, b);
  const offset = (p: V3, n: V3, amplitude: number): V3 => {
    const sign = Math.sign(n.find((x) => Math.abs(x) > 0.001) ?? 1);
    const shift = sign * amplitude * Math.sin(p[0] * 17.3 + p[1] * 31.7 + p[2] * 11.9);
    return [p[0] + n[0] * shift, p[1] + n[1] * shift, p[2] + n[2] * shift];
  };
  // Prism faces run along the first cap, through the thickness, then back along the other cap.
  for (const f of piece.faces) {
    if (f.surface !== 'fracture' || f.verts.length !== 4) continue;
    for (const i of [0, 2]) {
      const a = f.verts[i]!;
      const b = f.verts[i + 1]!;
      const p = piece.vertices[a]!;
      const q = piece.vertices[b]!;
      const length = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      if (length < 0.32) continue;
      const mid: V3 = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2];
      mids.set(key(a, b), offset(mid, f.normal, Math.min(mat.relief, length * 0.07)));
    }
  }
  for (const face of piece.faces) {
    if (filter && !filter(face.surface)) continue;
    const cut = face.surface === 'fracture';
    color.setHex(cut || (piece.material && !piece.finish) ? mat.core : CHUNK_PALETTE[face.surface]);
    if (cut) color.multiplyScalar(shade);
    else if (piece.material && !piece.finish) color.multiplyScalar(1.24);
    const ring: V3[] = [];
    tip.set(0, 0, 0);
    let shortest = Infinity;
    for (let i = 0; i < face.verts.length; i++) {
      const a = face.verts[i]!;
      const b = face.verts[(i + 1) % face.verts.length]!;
      const p = piece.vertices[a]!;
      const q = piece.vertices[b]!;
      ring.push(p);
      const mid = mids.get(key(a, b));
      if (mid) ring.push(mid);
      tip.x += p[0];
      tip.y += p[1];
      tip.z += p[2];
      shortest = Math.min(shortest, Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]));
    }
    if (cut || ring.length !== face.verts.length) {
      tip.divideScalar(face.verts.length);
      if (cut) tip.set(...offset([tip.x, tip.y, tip.z], face.normal, Math.min(mat.relief, shortest * 0.22)));
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]!;
        const q = ring[(i + 1) % ring.length]!;
        edge.set(q[0] - p[0], q[1] - p[1], q[2] - p[2]);
        normal.set(tip.x - p[0], tip.y - p[1], tip.z - p[2]).cross(edge).negate().normalize();
        positions.push(...p, ...q, tip.x, tip.y, tip.z);
        for (let j = 0; j < 3; j++) {
          normals.push(normal.x, normal.y, normal.z);
          const k = cut && j === 2 ? 0.76 : 1;
          colors.push(color.r * k, color.g * k, color.b * k);
          rough.push(cut ? 1 : 0);
        }
      }
      continue;
    }
    const [a, ...rest] = face.verts;
    for (let i = 0; i + 1 < rest.length; i++) {
      for (const idx of [a!, rest[i]!, rest[i + 1]!]) {
        const p = piece.vertices[idx]!;
        positions.push(p[0], p[1], p[2]);
        normals.push(face.normal[0], face.normal[1], face.normal[2]);
        colors.push(color.r, color.g, color.b);
        rough.push(face.surface === 'fracture' ? 1 : 0);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.setAttribute('rough', new THREE.Float32BufferAttribute(rough, 1));
  return g;
}

/** The per-chunk textures: a matrix (rest → world, four texels, a column each) and a tint (one texel). */
interface ChunkPool {
  readonly matrices: THREE.DataTexture;
  readonly matrixData: Float32Array;
  readonly matrixWidth: number;
  /** Last frame's matrices, laid out as `matrices`: where each chunk was, for the velocity pass (motion blur, TAA). */
  readonly previous: THREE.DataTexture;
  readonly previousData: Float32Array;
  /** Set when a pass that reads velocity builds the material: only then is `previous` kept up. */
  velocity: boolean;
  readonly scarSpace: 'position' | 'restPoint';
  readonly scars: THREE.DataTexture;
  readonly scarData: Float32Array;
  readonly scarWidth: number;
  readonly tints: THREE.DataTexture;
  readonly tintData: Float32Array;
  readonly tintWidth: number;
}

/** A float RGBA texture of at least `texels` texels, about square, its width a multiple of `multiple`. */
function floatTexture(texels: number, multiple: number): { texture: THREE.DataTexture; data: Float32Array; width: number } {
  const width = Math.ceil(Math.ceil(Math.sqrt(texels)) / multiple) * multiple;
  const height = Math.max(1, Math.ceil(texels / width));
  const data = new Float32Array(width * height * 4);
  const texture = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
  texture.needsUpdate = true;
  return { texture, data, width };
}

/**
 * Paint and concrete with some grain: fine fractal noise and broad blotches
 * on top of the vertex colours, from each chunk's *rest* position (the raw
 * `position` attribute; `positionLocal` is moved by the chunk's matrix, so
 * noise from it would swim as the chunk falls).
 *
 * Broken faces are rough concrete in relief: bumped by a height field of
 * fractal noise and the cells of the aggregate (worley noise), with the
 * stones of the aggregate a shade off the cement between them. The larger facets come from the geometry.
 *
 * Each vertex carries its chunk's id: the vertex stage reads the chunk's
 * matrix and tint from `pool`. The shadow passes take the material's
 * `positionNode` too, so shadows move with the chunks.
 *
 * A pass that writes velocity (motion blur, TAA) also gets where the vertex
 * was last frame, from `pool.previous`, as three's instancing does
 * (`rendering/Velocity.ts`). Left alone, the previous position is the raw
 * `position` (the rest pose), and every chunk that has moved blurs back
 * toward where it stood.
 */
/** Each vertex's chunk, read from its `chunk` attribute. */
function chunkIndex(): ReturnType<typeof int> {
  return int(attribute('chunk', 'float') as unknown as ReturnType<typeof float>);
}

/** Where a vertex is now: its chunk's matrix (from `pool`) applied to its rest position, its normal turned with it. */
function chunkPosition(pool: ChunkPool): THREE.Node {
  const chunk = chunkIndex();
  // The pool's widths are uniforms, not constants: as constants every structure (each its own size) compiled
  // shaders of its own, and a level of three buildings, or a checkpoint that rebuilt them, paid for each.
  const mw = uniform(pool.matrixWidth, 'int');
  return Fn((builder) => {
    const j = chunk.mul(4).toConst();
    const x = j.mod(mw).toConst();
    const y = j.div(mw).toConst();
    const c0 = textureLoad(pool.matrices, ivec2(x, y)).toConst();
    const c1 = textureLoad(pool.matrices, ivec2(x.add(1), y)).toConst();
    const c2 = textureLoad(pool.matrices, ivec2(x.add(2), y)).toConst();
    const c3 = textureLoad(pool.matrices, ivec2(x.add(3), y)).toConst();
    if (writesVelocity(builder)) {
      pool.velocity = true;
      const p0 = textureLoad(pool.previous, ivec2(x, y));
      const p1 = textureLoad(pool.previous, ivec2(x.add(1), y));
      const p2 = textureLoad(pool.previous, ivec2(x.add(2), y));
      const p3 = textureLoad(pool.previous, ivec2(x.add(3), y));
      positionPrevious.assign(mat4(p0, p1, p2, p3).mul(vec4(positionPrevious, 1)).xyz);
    }
    // Normals by the inverse transpose of a rotation and scale: each axis (column) over its squared length.
    const n = normalLocal;
    normalLocal.assign(
      c0.xyz
        .mul(n.x.div(c0.xyz.dot(c0.xyz)))
        .add(c1.xyz.mul(n.y.div(c1.xyz.dot(c1.xyz))))
        .add(c2.xyz.mul(n.z.div(c2.xyz.dot(c2.xyz)))),
    );
    return mat4(c0, c1, c2, c3).mul(vec4(positionGeometry, 1)).xyz;
  })() as unknown as THREE.Node;
}

/** Four small chips and a larger burn per chunk, in the piece's own coordinates. */
const MARKS = 5;
export type SurfaceMark = [number, number, number, number];

function damagedTint(pool: ChunkPool): THREE.Node<'vec3'> {
  const chunk = chunkIndex();
  const tw = uniform(pool.tintWidth, 'int');
  const tint = varying(textureLoad(pool.tints, ivec2(chunk.mod(tw), chunk.div(tw)))) as unknown as THREE.Node<'vec4'>;
  const position = attribute(pool.scarSpace, 'vec3') as unknown as THREE.Node<'vec3'>;
  const w = uniform(pool.scarWidth, 'int');
  // The unused tint alpha carries the mark address. This keeps even a multi-light
  // velocity pass within WebGPU's inter-stage limit. Clean surfaces bypass all five reads.
  return Fn(() => {
    const result = tint.rgb.toVar();
    If(tint.w.greaterThan(0.5), () => {
      const index = int(tint.w.add(0.5)).sub(1).mul(MARKS);
      const grain = mx_noise_float(position.mul(56)).mul(0.28).add(1);
      let pit: THREE.Node<'float'> = float(0);
      let rim: THREE.Node<'float'> = float(0);
      let burn: THREE.Node<'float'> = float(0);
      for (let i = 0; i < MARKS; i++) {
        const at = index.add(i);
        const mark = textureLoad(pool.scars, ivec2(at.mod(w), at.div(w))).toVar();
        const d = position.sub(mark.xyz).length().mul(grain);
        const radial = d.add(0.0001).div(mark.w.max(0.00001));
        if (i === MARKS - 1) burn = smoothstep(0.12, 1, radial).oneMinus();
        else {
          pit = pit.max(smoothstep(0.31, 0.61, radial).oneMinus());
          rim = rim.max(smoothstep(0.6, 1, radial).oneMinus());
        }
      }
      const ash = tint.rgb.mul(burn.mul(0.79).oneMinus());
      const chipped = mix(ash, vec3(1.8, 1.65, 1.48).mul(grain), rim);
      result.assign(mix(chipped, vec3(0.05, 0.04, 0.03), pit));
    });
    return result;
  })() as unknown as THREE.Node<'vec3'>;
}

function concreteMaterial(pool: ChunkPool): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ vertexColors: true, metalness: 0 });
  m.positionNode = chunkPosition(pool);
  const tint = damagedTint(pool);
  const rest = attribute('position', 'vec3') as unknown as ReturnType<typeof vec3>;
  // 1 on break faces: broken concrete is pitted and uneven, paint is not.
  const broken = attribute('rough', 'float') as unknown as ReturnType<typeof float>;
  const grain = mx_fractal_noise_float(rest.mul(3.1), 3, 2, 0.5);
  const blotch = mx_noise_float(rest.mul(0.45));
  const pits = mx_fractal_noise_float(rest.mul(11), 2, 2, 0.5);
  // The aggregate: stones (worley cells, ~3 cm) set in cement.
  const cells = mx_worley_noise_float(rest.mul(26));
  const stone = float(1).sub(smoothstep(0.18, 0.42, cells));
  const relief = mx_fractal_noise_float(rest.mul(6), 3, 2, 0.55).mul(0.7).add(stone.mul(0.45));
  m.colorNode = vec3(float(1).add(grain.mul(mix(float(0.08), float(0.2), broken))).add(blotch.mul(0.06)).add(pits.mul(broken).mul(0.22)).add(stone.sub(0.35).mul(broken).mul(0.2))).mul(tint);
  m.roughnessNode = float(0.86).add(grain.mul(0.08)).add(broken.mul(0.08));
  const bumped = bumpMap(relief, float(0.9)) as unknown as ReturnType<typeof vec3>;
  m.normalNode = mix(normalView, bumped, broken);
  return m;
}

/**
 * A finished face (`Piece.finish`): its building's surface (brick, concrete, painted metal from
 * rendering/Surfaces.ts), sampled where the face was built, so the courses and stains ride on the
 * chunk as it falls. The surface's colour and roughness, not its normal relief; the chunk's tint
 * (soot, the stress view) on top.
 */
function finishedMaterial(pool: ChunkPool, finish: string, paint?: Piece['paint']): THREE.MeshStandardNodeMaterial | null {
  if (finish === 'glass') {
    const glass = new THREE.MeshStandardNodeMaterial({ transparent: true, opacity: 0.42, depthWrite: false, roughness: 0.14 });
    glass.name = 'chunks:glass';
    glass.positionNode = chunkPosition(pool);
    glass.colorNode = vec3(0.36, 0.77, 0.84).mul(damagedTint(pool));
    return glass;
  }
  const space: SurfaceSpace = {
    position: attribute('position', 'vec3') as unknown as SurfaceSpace['position'],
    normal: attribute('normal', 'vec3') as unknown as SurfaceSpace['normal'],
  };
  const shading = surfaceShading(finish, space, paint ? { color: paint.color, metalness: paint.metalness } : {});
  if (!shading) return null;
  const m = new THREE.MeshStandardNodeMaterial();
  m.name = `chunks:${finish}`;
  m.positionNode = chunkPosition(pool);
  m.colorNode = (shading.color as unknown as ReturnType<typeof vec3>).mul(damagedTint(pool));
  m.roughnessNode = shading.roughness;
  m.metalnessNode = shading.metalness;
  return m;
}

/**
 * The surface a piece's painted faces wear, if chunks can wear it (`CHUNK_SURFACES`), as a group key:
 * the surface, and for `metal` its paint too (two colours of metal are two materials). Null: the
 * structure's paint.
 */
function finishOf(piece: Piece): string | null {
  if (piece.material === 'glass' && !piece.finish) return 'glass';
  const base = piece.finish?.split('.')[0];
  if (base === undefined || !(CHUNK_SURFACES as readonly string[]).includes(base)) return null;
  return base === 'metal' && piece.paint ? `metal#${piece.paint.color.toString(16)}#${piece.paint.metalness ?? ''}` : base;
}

/** Between full size and the loose collision hulls in Debris.ts (HULL_SHRINK, 0.97): no visible sinking, no visible gaps. */
const LOOSE_SCALE = 0.985;

const WHITE = new THREE.Color(1, 1, 1);
const HOT = new THREE.Color(1.0, 0.18, 0.08);
const WARM = new THREE.Color(1.0, 0.85, 0.2);
/** What a blast leaves on concrete it doesn't break: soot. */
const SOOT = new THREE.Color(0.2, 0.18, 0.16);

/**
 * Every chunk of every building in one mesh: one draw a pass for the whole
 * structure however many chunks there are, a matrix per chunk in a texture
 * (THE FINALS' "GPU transform pool"). Chunks keep their rest-pose geometry;
 * moving one is a matrix write. A `BatchedMesh` was a draw per chunk on
 * WebGPU (three's backend draws its instances one at a time): 5,400 draws a
 * frame for the sandbox's 1,800 chunks, 10,100 with the tower.
 */
export class ChunkMesh {
  /** One material, or (when pieces are finished in surfaces) the paint first and a material per surface: a draw each. */
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardNodeMaterial | THREE.MeshStandardNodeMaterial[]>;
  private readonly pool: ChunkPool;
  /** Per chunk: where it is (rest → world, 16 floats) whether shown or not, and whether it is shown. */
  private readonly poses: Float32Array;
  private readonly shown: Uint8Array;
  /** A drawn matrix changed since `previous` last caught up. */
  private moved = false;
  /** Per chunk: scale about its centroid to the size of its (shrunk) loose collision hull. */
  private readonly shrink: THREE.Matrix4[];
  private readonly tmpM = new THREE.Matrix4();
  private readonly tmp = new THREE.Color();
  /** Per chunk: soot from blasts nearby (0 clean, 1 black), and the stress tint (null: off). */
  private readonly soot: Float32Array;
  private heat: Float32Array | null = null;
  /** Told whenever a chunk moves (its rest → world matrix) or goes (null): the rebar rides on it. */
  onMove: ((piece: number, world: THREE.Matrix4 | null) => void) | null = null;

  private readonly marks = new Map<number, SurfaceMark[]>();
  private readonly burns = new Map<number, SurfaceMark>();
  private readonly steel = new Map<number, { first: number; rest: Float32Array }[]>();
  private readonly hiddenCuts = new Map<number, number[]>();
  private readonly neighbours: number[][] = [];
  private drawn = 0;
  private readonly centres: THREE.Vector3[];
  private readonly radii: number[];
  private readonly boundPoint = new THREE.Vector3();

  constructor(pieces: readonly Piece[], seed = 1, connections?: readonly Connection[]) {
    this.centres = pieces.map((p) => new THREE.Vector3(...p.centroid));
    this.radii = pieces.map((p, i) => Math.max(...p.vertices.map((v) => this.boundPoint.set(...v).distanceTo(this.centres[i]!))) + 0.06);
    const random = rng(seed);
    const n = pieces.length;
    // Each chunk's triangles in its rest pose, each vertex marked with its chunk, grouped by what they are
    // finished in: painted faces of finished pieces go with their surface, the rest (broken faces, and
    // pieces with no finish) with the structure's paint. One group a material, one draw a group.
    const groups = new Map<string, Array<{ g: THREE.BufferGeometry; chunk: number }>>([['', []]]);
    /** Each group's paint (a `metal` finish's colour), from its first piece. */
    const paints = new Map<string, Piece['paint']>();
    pieces.forEach((p, i) => {
      const finish = finishOf(p);
      if (!finish) {
        groups.get('')!.push({ g: pieceGeometry(p, random), chunk: i });
        return;
      }
      const shade = random();
      // The same shade as `pieceGeometry` draws for its broken faces, so a finish changes nothing else.
      const once = (): number => shade;
      groups.get('')!.push({ g: pieceGeometry(p, once, (s) => s === 'fracture'), chunk: i });
      if (!groups.has(finish)) {
        groups.set(finish, []);
        paints.set(finish, p.paint);
      }
      groups.get(finish)!.push({ g: pieceGeometry(p, once, (s) => s !== 'fracture'), chunk: i });
    });
    const parts = [...groups.values()].flat();
    const vertexCount = parts.reduce((s, { g }) => s + g.getAttribute('position').count, 0);
    const position = new Float32Array(vertexCount * 3);
    const normal = new Float32Array(vertexCount * 3);
    const color = new Float32Array(vertexCount * 3);
    const rough = new Float32Array(vertexCount);
    const chunk = new Float32Array(vertexCount);
    const ranges: Array<{ finish: string; start: number; count: number }> = [];
    let at = 0;
    for (const [finish, list] of groups) {
      const start = at;
      for (const { g, chunk: i } of list) {
        const count = g.getAttribute('position').count;
        position.set(g.getAttribute('position').array, at * 3);
        normal.set(g.getAttribute('normal').array, at * 3);
        color.set(g.getAttribute('color').array, at * 3);
        rough.set(g.getAttribute('rough').array, at);
        chunk.fill(i, at, at + count);
        if (pieces[i]!.material === 'steel' && count) {
          let ranges = this.steel.get(i);
          if (!ranges) this.steel.set(i, (ranges = []));
          ranges.push({ first: at, rest: position.slice(at * 3, (at + count) * 3) });
        }
        at += count;
        g.dispose();
      }
      ranges.push({ finish, start, count: at - start });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
    geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(color, 3));
    geometry.setAttribute('rough', new THREE.BufferAttribute(rough, 1));
    geometry.setAttribute('chunk', new THREE.BufferAttribute(chunk, 1));

    const matrices = floatTexture(n * 4, 4);
    const previous = floatTexture(n * 4, 4);
    const tints = floatTexture(n, 1);
    const scars = floatTexture(n * MARKS, 1);
    // Shader coordinates for steel stay in the undeformed sheet as its vertices bend.
    if (this.steel.size) geometry.setAttribute('restPoint', new THREE.BufferAttribute(position.slice(), 3));
    this.pool = {
      matrices: matrices.texture,
      matrixData: matrices.data,
      matrixWidth: matrices.width,
      previous: previous.texture,
      previousData: previous.data,
      velocity: false,
      scarSpace: this.steel.size ? 'restPoint' : 'position',
      scars: scars.texture,
      scarData: scars.data,
      scarWidth: scars.width,
      tints: tints.texture,
      tintData: tints.data,
      tintWidth: tints.width,
    };
    this.poses = new Float32Array(n * 16);
    this.shown = new Uint8Array(n).fill(1);
    const identity = new THREE.Matrix4();
    for (let i = 0; i < n; i++) {
      identity.toArray(this.poses, i * 16);
      identity.toArray(this.pool.matrixData, i * 16);
    }
    this.pool.previousData.set(this.pool.matrixData);
    this.pool.tintData.fill(1);
    for (let i = 0; i < n; i++) this.pool.tintData[i * 4 + 3] = 0;
    const paint = concreteMaterial(this.pool);
    if (ranges.length === 1) this.mesh = new THREE.Mesh(geometry, paint);
    else {
      const materials = [paint];
      for (const r of ranges) {
        const m = r.finish === '' ? paint : finishedMaterial(this.pool, r.finish.split('#')[0] as string, paints.get(r.finish));
        const index = m === paint || m === null ? 0 : materials.push(m) - 1;
        if (r.count > 0) geometry.addGroup(r.start, r.count, index);
      }
      this.mesh = new THREE.Mesh(geometry, materials);
    }
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    geometry.computeBoundingSphere();
    // Expand conservatively as pieces travel, so both camera and shadow
    // frusta can reject an entire building without clipping flying debris.
    if (connections && ranges[0]!.count) {
      for (const p of pieces) this.neighbours.push([p.id]);
      for (const c of connections) {
        if (c.b < 0 || pieces[c.a]!.element !== pieces[c.b]!.element) continue;
        this.neighbours[c.a]!.push(c.b);
        this.neighbours[c.b]!.push(c.a);
      }
      // All cut faces live in the first material. Pack its exterior first,
      // appending hidden cuts once, when either neighbour moves or disappears.
      const indices = Uint32Array.from({ length: vertexCount }, (_, i) => i);
      for (let i = 0; i < ranges[0]!.count; i++) {
        const id = chunk[i]!;
        if (!rough[i] || this.neighbours[id]!.length === 1) indices[this.drawn++] = i;
        else {
          let list = this.hiddenCuts.get(id);
          if (!list) this.hiddenCuts.set(id, (list = []));
          list.push(i);
        }
      }
      // A fully finished building can have only hidden cuts in material 0.
      // Warm up its shader with one interior triangle, never a zero-count draw.
      if (!this.drawn) {
        const first = this.hiddenCuts.values().next().value!;
        for (const i of first.splice(0, 3)) indices[this.drawn++] = i;
      }
      geometry.setIndex(new THREE.BufferAttribute(indices, 1).setUsage(THREE.DynamicDrawUsage));
      if (geometry.groups.length) geometry.groups[0]!.count = this.drawn;
      else geometry.setDrawRange(0, this.drawn);
    }
    this.soot = new Float32Array(n);
    this.shrink = pieces.map((p) => {
      const [x, y, z] = p.centroid;
      return new THREE.Matrix4().makeTranslation(x, y, z).multiply(new THREE.Matrix4().makeScale(LOOSE_SCALE, LOOSE_SCALE, LOOSE_SCALE)).multiply(new THREE.Matrix4().makeTranslation(-x, -y, -z));
    });
  }

  /** The fifth slot holds the strongest burn. Impacts cycle through the other four. */
  mark(id: number, point: THREE.Vector3, radius: number, burn = false): void {
    if (!this.shown[id] || !(radius > 0) || !Number.isFinite(point.lengthSq() + radius)) return;
    const mark: SurfaceMark = [point.x, point.y, point.z, radius];
    if (burn) {
      if ((this.burns.get(id)?.[3] ?? 0) > radius) return;
      this.burns.set(id, mark);
      this.pool.scarData.set(mark, (id * MARKS + MARKS - 1) * 4);
    } else {
      let list = this.marks.get(id);
      if (!list) this.marks.set(id, (list = []));
      if (list.length === MARKS - 1) list.shift();
      list.push(mark);
      this.pool.scarData.set(list.flat(), id * MARKS * 4);
    }
    this.pool.tintData[id * 4 + 3] = id + 1;
    this.pool.tints.needsUpdate = true;
    this.pool.scars.needsUpdate = true;
  }

  get markCount(): number {
    let count = this.burns.size;
    for (const list of this.marks.values()) count += list.length;
    return count;
  }

  saveMarks(): [number, boolean, SurfaceMark][] {
    const out: [number, boolean, SurfaceMark][] = [];
    for (const [id, list] of this.marks) if (this.shown[id]) for (const mark of list) out.push([id, false, [...mark]]);
    for (const [id, mark] of this.burns) if (this.shown[id]) out.push([id, true, [...mark]]);
    return out;
  }

  /** Refit just the affected ranges, including the separate material group for the skin. */
  bend(id: number, plate: SteelPlate): void {
    const g = this.mesh.geometry;
    const pos = g.getAttribute('position') as THREE.BufferAttribute;
    const normal = g.getAttribute('normal') as THREE.BufferAttribute;
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    for (const { first, rest } of this.steel.get(id) ?? []) {
      for (let i = 0; i < rest.length; i += 9) {
        plate.warp(a.fromArray(rest, i));
        plate.warp(b.fromArray(rest, i + 3));
        plate.warp(c.fromArray(rest, i + 6));
        const start = first + i / 3;
        pos.setXYZ(start, a.x, a.y, a.z);
        pos.setXYZ(start + 1, b.x, b.y, b.z);
        pos.setXYZ(start + 2, c.x, c.y, c.z);
        const n = b.sub(a).cross(c.sub(a)).normalize();
        for (let j = 0; j < 3; j++) normal.setXYZ(start + j, n.x, n.y, n.z);
      }
      pos.addUpdateRange(first * 3, rest.length);
      normal.addUpdateRange(first * 3, rest.length);
    }
    pos.needsUpdate = normal.needsUpdate = true;
    this.expose(id);
    const sphere = g.boundingSphere!;
    sphere.radius = Math.max(sphere.radius, sphere.center.distanceTo(this.centres[id]!) + this.radii[id]! + 0.42);
  }

  private expose(piece: number): void {
    const neighbours = this.neighbours[piece];
    if (!neighbours?.length) return;
    const geometry = this.mesh.geometry;
    const index = geometry.index!;
    const start = this.drawn;
    for (const id of neighbours) {
      const list = this.hiddenCuts.get(id);
      if (!list) continue;
      index.array.set(list, this.drawn);
      this.drawn += list.length;
      this.hiddenCuts.delete(id);
    }
    neighbours.length = 0;
    if (start === this.drawn) return;
    index.addUpdateRange(start, this.drawn - start);
    index.needsUpdate = true;
    if (geometry.groups.length) geometry.groups[0]!.count = this.drawn;
    else geometry.setDrawRange(0, this.drawn);
  }

  /** A chunk's matrix: kept, and drawn unless the chunk is hidden (a hidden chunk's is zero: no triangles). */
  private place(piece: number, matrix: THREE.Matrix4): void {
    this.expose(piece);
    const sphere = this.mesh.geometry.boundingSphere!;
    const center = this.boundPoint.copy(this.centres[piece]!).applyMatrix4(matrix);
    sphere.radius = Math.max(sphere.radius, sphere.center.distanceTo(center) + this.radii[piece]!);
    matrix.toArray(this.poses, piece * 16);
    if (this.shown[piece]) matrix.toArray(this.pool.matrixData, piece * 16);
    this.pool.matrices.needsUpdate = true;
    this.moved = true;
  }

  /**
   * Once a rendered frame, before that frame's chunk matrices are written: what was drawn last
   * frame becomes the previous pose the velocity pass (motion blur, TAA) measures motion from.
   * Costs nothing unless a pass reads velocity, and nothing in a frame where no chunk moved.
   */
  beginFrame(): void {
    if (!this.pool.velocity || !this.moved) return;
    this.pool.previousData.set(this.pool.matrixData);
    this.pool.previous.needsUpdate = true;
    this.moved = false;
  }

  /** Move a chunk that is still standing (a dent): full size, no hull scaling. */
  setStandingMatrix(piece: number, matrix: THREE.Matrix4): void {
    this.place(piece, matrix);
    this.onMove?.(piece, matrix);
  }

  /**
   * Place a chunk that has come loose (or settled): rest → world. A chunk on its own is drawn
   * at its hull's size; one that is part of a bigger rigid body stays full size, so the seams
   * inside a fallen wall stay closed.
   */
  setMatrix(piece: number, matrix: THREE.Matrix4, alone = true): void {
    this.place(piece, alone ? this.tmpM.copy(matrix).multiply(this.shrink[piece]!) : matrix);
    this.onMove?.(piece, matrix);
  }

  setVisible(piece: number, visible: boolean): void {
    this.expose(piece);
    this.shown[piece] = visible ? 1 : 0;
    const o = piece * 16;
    if (visible) {
      const pose = this.poses.subarray(o, o + 16);
      this.pool.matrixData.set(pose, o);
      // Its previous matrix is the hidden one, all zeros (w = 0, no velocity to speak of): start it still.
      this.pool.previousData.set(pose, o);
      this.pool.previous.needsUpdate = true;
    } else this.pool.matrixData.fill(0, o, o + 16);
    this.pool.matrices.needsUpdate = true;
    this.moved = true;
    if (!visible) this.onMove?.(piece, null);
  }

  /** Tint chunks by stress over baseline (0 = white, 1 = about to break); null clears it. */
  setHeat(heat: Float32Array | null): void {
    this.heat = heat;
    for (let i = 0; i < this.soot.length; i++) this.paint(i);
  }

  /** How black a chunk is with soot (0-1). */
  sootOf(piece: number): number {
    return this.soot[piece] ?? 0;
  }

  /** Blacken a chunk by `amount` (soot builds up to fully black). */
  scorch(piece: number, amount: number): void {
    const s = Math.min(1, this.soot[piece]! + amount);
    if (s === this.soot[piece]) return;
    this.soot[piece] = s;
    this.paint(piece);
  }

  /** A chunk's tint: its stress tint, then its soot. */
  private paint(i: number): void {
    const h = this.heat ? Math.min(1, this.heat[i] ?? 0) : 0;
    // Yellow by a quarter of the way to breaking, red at the break.
    if (h <= 0.02) this.tmp.copy(WHITE);
    else if (h < 0.25) this.tmp.copy(WHITE).lerp(WARM, h * 4);
    else this.tmp.copy(WARM).lerp(HOT, (h - 0.25) / 0.75);
    if (this.soot[i]! > 0) this.tmp.lerp(SOOT, this.soot[i]! * 0.85);
    this.pool.tintData[i * 4] = this.tmp.r;
    this.pool.tintData[i * 4 + 1] = this.tmp.g;
    this.pool.tintData[i * 4 + 2] = this.tmp.b;
    this.pool.tints.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    for (const m of Array.isArray(this.mesh.material) ? this.mesh.material : [this.mesh.material]) m.dispose();
    this.pool.matrices.dispose();
    this.pool.previous.dispose();
    this.pool.scars.dispose();
    this.pool.tints.dispose();
  }
}
