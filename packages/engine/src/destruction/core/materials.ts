/** Gameplay parameters. A finish can be painted over any structural material. */
export const DESTRUCTION_MATERIALS = {
  concrete: { density: 2400, strength: 1, impact: 1, hits: 1, dust: 1, core: 0x807c75, relief: 0.045, hinge: 1 },
  brick: { density: 1800, strength: 0.74, impact: 0.72, hits: 0.8, dust: 1.2, core: 0x995d47, relief: 0.025, hinge: 0.15 },
  wood: { density: 610, strength: 0.65, impact: 1.25, hits: 0.7, dust: 0.25, core: 0xc89a63, relief: 0.018, hinge: 0.65 },
  glass: { density: 2500, strength: 0.19, impact: 0.32, hits: 0.25, dust: 0.05, core: 0xbde3e7, relief: 0.002, hinge: 0 },
  steel: { density: 7800, strength: 2.8, impact: 2.9, hits: 2, dust: 0.04, core: 0x646972, relief: 0.007, hinge: 2 },
  plaster: { density: 850, strength: 0.35, impact: 0.5, hits: 0.45, dust: 1.6, core: 0xe7dfd2, relief: 0.022, hinge: 0.05 },
} as const;
export type DestructionMaterial = keyof typeof DESTRUCTION_MATERIALS;

export function materialName(name: unknown): DestructionMaterial | undefined {
  if (typeof name !== 'string') return undefined;
  const base = name.toLowerCase().split('.')[0]!;
  if (base === 'metal') return 'steel';
  if (base === 'drywall') return 'plaster';
  return Object.hasOwn(DESTRUCTION_MATERIALS, base) ? base as DestructionMaterial : undefined;
}

export function profile(piece: { material?: DestructionMaterial | undefined }) {
  return DESTRUCTION_MATERIALS[piece.material ?? 'concrete'];
}
