import type { DestructionSoundName, DestructionSounds } from '@spark/engine';

/**
 * What the street's structures sound like: the destruction sandbox's takes
 * (apps/destruction/public/sfx, layered and leveled by its prepare_sfx.py),
 * served at /sfx by vite.config.ts as the slice serves them, not copied. The
 * engine knows how each one plays. No `air` bed: the mission has its own rain
 * and city under everything (`MissionAudio`).
 */
const TAKES: Record<DestructionSoundName, number> = { boom: 4, collapse: 4, crumble: 4, crack: 3, creak: 4, thud: 4, clang: 3 };

export const DESTRUCTION_SOUNDS: DestructionSounds = {
  takes: Object.fromEntries((Object.keys(TAKES) as DestructionSoundName[]).map((name) => [name, Array.from({ length: TAKES[name] }, (_, i) => `${import.meta.env.BASE_URL}sfx/${name}-${i + 1}.mp3`)])),
};
