import * as THREE from 'three/webgpu';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  CYBERPUNK_GRADE,
  ColorGradeSettings,
  Destruction,
  DisposeBag,
  RagdollWorld,
  Random,
  RenderSync,
  ShoulderCamera,
  initNavigation,
  litness,
  type CaptureAPI,
  type DestructionSave,
  type SceneDefinition,
  type SceneInstance,
} from '@spark/engine';
import { Enemy, type OperatorView } from '../actors/Enemy';
import { OPERATOR, OPERATOR_MAX_HEALTH, Operator } from '../actors/Operator';
import { CHARACTER_URL } from '../actors/rig';
import { DESTRUCTION_SOUNDS } from '../audio/destruction';
import { MissionAudio } from '../audio/MissionAudio';
import { TargetDummy } from '../actors/TargetDummy';
import { AWARENESS, overallState } from '../ai/Awareness';
import { BREACH, BreachCharge, breachDamage } from '../combat/breach';
import type { Damageable } from '../combat/Damageable';
import { BLAST, Demolition, blastDamage } from '../combat/demolition';
import { Impacts } from '../combat/effects';
import { Gore } from '../combat/gore';
import { Gunplay } from '../combat/Gunplay';
import { RIFLE_BASELINE } from '../combat/weapons';
import { createAtmosphere } from '../levels/atmosphere';
import { buildBlockout } from '../levels/blockout';
import { applyAtmosphere, loadStreetLevel, type MissionLevel } from '../levels/MissionLevel';
import type { StructureHooks } from '../levels/structures';
import { MissionRunner, type ObjectiveDef, type ObjectiveWorld } from '../mission/Objectives';
import { AlertDirector, type AlertSample, type LevelAlert } from '../mission/Alert';
import { createOperatorHud, type BriefingItem, type Debrief } from '../ui/hud';

/** `?freelook=1`: treat the pointer as locked without asking the browser. For headless capture and probes, where pointer lock cannot be granted. */
const FREELOOK = new URLSearchParams(location.search).get('freelook') === '1';
/** `?nav=1`: start with the navmesh overlay on (F4 toggles it either way). */
const NAV_OVERLAY = new URLSearchParams(location.search).get('nav') === '1';
/** `?grade=0` renders without the colour grade, for comparison shots. */
const GRADE = new URLSearchParams(location.search).get('grade') !== '0';
/** `?level=blockout` forces the procedural street; the default is the Blender-authored one, with the blockout as fallback. */
const LEVEL = new URLSearchParams(location.search).get('level') ?? 'street';
const STREET_URL = '/levels/street.glb';
/** Seconds the damage vignette takes to fade. */
const HURT_FADE = 0.8;
/** Ragdoll caps (docs/design/gore-scope.md): at most this many simulating, none older than this. */
const MAX_RAGDOLLS = 6;
const RAGDOLL_SECONDS = 12;
const OPERATION = 'Operation Last Call';
/** Hostiles the sector sends to pull an armed charge at once; the dead are replaced. */
const CHARGE_WORKERS = 2;
/** How far the blast carries as a sound the hostiles react to, metres. */
const BLAST_HEARD = 80;
/** The fuse panel warns an operator inside the blast this many seconds out. */
const DANGER_SECONDS = 6;
/** Seconds after the blast in which a hostile going alert is the explosion's doing, not a sighting. */
const SPOTTED_AFTER_BLAST = 5;
/** How far toward the moon the visibility meter looks for a roof; the tallest building is 24 m. */
const MOON_SHADOW_REACH = 60;

// ---- destruction in the mission (docs/design/destruction-in-missions.md) ----------
/** The charge's blast on the structure it was set against (m): the crater at the depot facade's foot. */
const DEMOLITION_RADIUS = 3.2;
/** The charge counts as set against a structure this close to it (m). */
const DEMOLITION_REACH = 3;
/** A checkpoint at a charge that brought a structure down is moved this far out of its rubble (m). */
const DEMOLITION_CLEAR = 11;
/** Damage per kg·m/s of debris momentum (the slice's): a 2-tonne chunk at 4 m/s takes 40, a storey coming down kills. */
const DEBRIS_DAMAGE = 1 / 200;
/** The hit test reaches a few centimetres past the controller's skin (`Destruction.watchHits`). */
const HIT_SKIN = 0.06;
/**
 * A collapse is heard: debris landing hard, by its mass. Under `min` (kg) it is
 * rubble settling; above it the noise carries `floor` metres plus `perTonne` a
 * tonne, up to `max`. One noise per `every` seconds, the heaviest landing in it.
 */
const COLLAPSE_HEARD = { min: 400, floor: 20, perTonne: 12, max: 70, every: 0.5 } as const;
/** Smoke grenades carried, and how far one is thrown (m). */
const SMOKE_GRENADES = 2;
const SMOKE_THROW = 18;
/** Smoke on a sight line (density summed per metre: a metre of the thickest is 1) that hides what is past it. */
const SMOKE_BLINDS = 1.2;
/** Seed of the structures' own stream, mixed with `?seed`: their fracture and fx draw nothing from the mission's. */
const STRUCTURE_SEED = 0x5eed5;

/**
 * Milestone 10, the Task Unit sequel's vertical slice (ADR-005,
 * `docs/design/mission-shape.md`): one mission on the Blender-authored night
 * street. Insert, reach the square, eliminate the broker, set the charge on
 * the depot wall and hold it until it blows, extract at the insert. Eight
 * riflemen and the broker on patrol routes, the per-enemy awareness ladder,
 * and the sector's Quiet → Alerted → Lockdown tiers calling reinforcements in
 * from authored ingress points. Completing an objective moves the checkpoint;
 * dying shows the failed band and Enter reloads it (full health and ammo,
 * surviving hostiles back on their routes, a burning charge lost). Reaching
 * extraction ends the run on a debrief, and Enter plays it again from the
 * insert. The level comes through the ADR-008 pipeline; the code-built
 * blockout stays as `?level=blockout`.
 *
 * Destruction (docs/design/destruction-in-missions.md): the depot's facade and
 * a bricked-up gap by the square are destructible structures. The charge
 * brings the facade down; the operator carries two breach charges (hold F at
 * the breach wall, a three-second fuse) and two smoke grenades (G). Blasts and
 * collapses are heard like gunfire, further; smoke hides the operator from
 * hostiles' eyes; debris hurts whoever it lands on, and a hostile it kills is
 * a kill nobody hears of unless someone saw it. The navmesh is tiled round the
 * structures and follows the damage, and a checkpoint keeps every structure
 * as it stood.
 */
export const missionScene: SceneDefinition = {
  name: 'mission',
  async create(ctx): Promise<SceneInstance> {
    const bag = new DisposeBag();
    const { entities, physics, animation, assets, audio, ui, input, random, quality, vfx, logger } = ctx;
    const scene = new THREE.Scene();

    // Dynamic resolution only makes sense on a wall clock; never on the capture clock.
    ctx.renderer.setDynamicResolutionEnabled(ctx.config.fixedFrameDelta === null && quality.dynamicResolution);
    bag.add(() => ctx.renderer.setDynamicResolutionEnabled(false));

    // The look: crushed teal shadows, magenta highlights, vignette, grain (ADR-005).
    if (GRADE) {
      ctx.renderer.pipeline.setColorGrade(new ColorGradeSettings(CYBERPUNK_GRADE));
      bag.add(() => ctx.renderer.pipeline.setColorGrade(null));
    }

    // ---- image-based lighting until the level ships its own -------------------
    const pmrem = new THREE.PMREMGenerator(ctx.renderer.three);
    const envTarget = pmrem.fromScene(new RoomEnvironment(), 0.04);
    scene.environment = envTarget.texture;
    scene.environmentIntensity = 0.12;
    bag.add(() => {
      envTarget.dispose();
      pmrem.dispose();
    });

    // ---- level ----------------------------------------------------------------
    const renderSync = new RenderSync(entities);
    bag.add(entities.addSystem(renderSync));
    const sky = applyAtmosphere(scene, quality);
    bag.add(sky);
    await initNavigation();
    // What the structures tell the mission, once there are actors to tell (below).
    let structureHit: StructureHooks['hit'] = () => {};
    let structureLand: StructureHooks['land'] = () => {};
    const hooks: StructureHooks = { hit: (h, name) => structureHit(h, name), land: (at, mass, speed, name) => structureLand(at, mass, speed, name) };
    let level: MissionLevel;
    if (LEVEL === 'blockout') {
      level = buildBlockout(scene, entities, physics, random.fork());
    } else {
      try {
        level = await loadStreetLevel(
          {
            entities,
            physics,
            assets,
            renderSync,
            scene,
            logger,
            lighting: ctx.lighting,
            vfx,
            audio,
            quality,
            config: ctx.config,
            // Their own stream: the structures leave every fork the mission takes below where it was.
            random: new Random((ctx.config.seed ^ STRUCTURE_SEED) >>> 0),
            sounds: DESTRUCTION_SOUNDS,
            hooks,
          },
          STREET_URL,
        );
      } catch (error) {
        logger.warn(`mission: street level failed (${error instanceof Error ? error.message : String(error)}); falling back to the blockout`);
        level = buildBlockout(scene, entities, physics, random.fork());
      }
    }
    bag.add(level);
    const structures = level.structures;
    const weather = createAtmosphere({ entities, vfx, scene, quality, pipeline: ctx.renderer.pipeline, gpu: ctx.renderer.capabilities.backend === 'webgpu' }, level, sky.moon);
    bag.add(weather);
    const navigation = level.navigation;
    const navLines = new THREE.LineSegments(
      new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(navigation.debugLines(), 3)),
      new THREE.LineBasicMaterial({ color: 0x4dff9a, transparent: true, opacity: 0.6, depthTest: false }),
    );
    navLines.position.y = 0.06;
    navLines.renderOrder = 10;
    navLines.visible = NAV_OVERLAY;
    // Its geometry is replaced as tiles are rebuilt, so its bounds would go stale.
    navLines.frustumCulled = false;
    let navLinesAt = navigation.rebuilt;
    scene.add(navLines);
    bag.add(() => {
      scene.remove(navLines);
      navLines.geometry.dispose();
      (navLines.material as THREE.Material).dispose();
    });

    // ---- audio: the mission's cue set (tools/audio); cues without takes are silent no-ops ----
    const sfx = await MissionAudio.load({ audio, animation, random: random.fork(), logger });
    bag.add(sfx);
    bag.add(() => audio.stopAll(0.1));

    // ---- actors ----------------------------------------------------------------
    const model = await assets.loadModel(CHARACTER_URL);
    bag.add(() => assets.release(CHARACTER_URL));
    const effects = { entities, vfx, scene };
    const impacts = new Impacts({ ...effects, audio, random: random.fork(), worldMeshes: level.meshes, sfx, structures });
    bag.add(impacts);
    const gore = new Gore({ ...effects, physics, random: random.fork(), worldMeshes: level.meshes });
    bag.add(gore);
    const ragdolls = new RagdollWorld(entities, physics);
    bag.add(ragdolls);
    const plantSite = level.objectives.find((o) => o.kind === 'plant')?.position;
    const demolition = new Demolition({ ...effects, physics, worldMeshes: level.meshes, sfx, ...(plantSite ? { site: plantSite } : {}) });
    bag.add(demolition);
    bag.add(entities.addSystem(ragdolls.system()));
    const operator = new Operator({ entities, physics, animation, renderSync, scene, model, sfx, mantles: level.mantles }, level.spawn, level.spawnYaw);
    bag.add(operator);
    const dummies = level.targetSpots.map((spot, i) => {
      const dummy = new TargetDummy({ entities, physics, animation, renderSync, scene, model, labels: ui.labels }, `Target ${i + 1}`, spot.position, spot.yaw);
      bag.add(dummy);
      return dummy;
    });
    // Smoke hides the operator from a hostile's eye (decision 3 of docs/design/destruction-in-missions.md).
    const smokeAt = new THREE.Vector3();
    const obscured = (eye: THREE.Vector3, target: THREE.Vector3): boolean => structures !== null && structures.smokeBetween(eye, target, smokeAt) >= SMOKE_BLINDS;
    const enemyDeps = { ...effects, physics, animation, renderSync, model, labels: ui.labels, navigation, random: random.fork(), audio, impacts, sfx, ragdolls, gore, obscured };
    const enemies = level.patrols.map((spec) => {
      const enemy = new Enemy(enemyDeps, spec);
      bag.add(enemy);
      return enemy;
    });
    // Reinforcements: one dormant hostile per authored ingress point, built now
    // so an arrival costs a pose. Each adopts the patrol its point names once
    // its sweep runs out, so a called-in rifleman ends up somewhere useful.
    const routeOf = new Map(level.patrols.map((p) => [p.name, p.route]));
    const reinforcements = level.reinforcements.map((point, i) => {
      const ingress = new THREE.Vector3(point.position.x, point.position.y, point.position.z);
      const adopted = point.route === null ? [] : (routeOf.get(point.route) ?? []);
      const enemy = new Enemy(enemyDeps, { name: `Reinforcement ${i + 1}`, route: [ingress, ...adopted], reinforcement: true });
      bag.add(enemy);
      return enemy;
    });
    enemies.push(...reinforcements);
    /** Hostiles that exist right now: the dormant reinforcements are not in the world yet. */
    const liveHostiles = (): Enemy[] => enemies.filter((e) => !e.dead && !e.dormant);
    const targets: Damageable[] = [...dummies, ...enemies];
    // Debris that strikes a character is a structure's `hit`. A hostile's capsule never changes;
    // the operator's does with his stance, so his is watched again when it does (`watchOperator`).
    for (const e of enemies) bag.add(Destruction.watchHits(physics, e.eid, { kind: 'capsule', halfHeight: OPERATOR.height / 2 - OPERATOR.radius, radius: OPERATOR.radius + HIT_SKIN }));
    let watchedHeight = 0;
    let unwatchOperator = (): void => {};
    const watchOperator = (): void => {
      const height = operator.colliderHeight;
      if (height === watchedHeight) return;
      watchedHeight = height;
      const radius = Math.min(OPERATOR.radius, height / 2 - 0.02);
      unwatchOperator = Destruction.watchHits(physics, operator.eid, { kind: 'capsule', halfHeight: Math.max(0.01, height / 2 - radius), radius: radius + HIT_SKIN });
    };
    watchOperator();
    bag.add(() => unwatchOperator());
    // Ragdoll hips touching the world: the body landing.
    bag.add(
      physics.events.on('collisionStart', (pair) => {
        for (const e of enemies) {
          if (!e.dead) continue;
          if (e.ownsRagdollPart(pair.a) || e.ownsRagdollPart(pair.b)) {
            e.onRagdollContact(now);
            return;
          }
        }
      }),
    );
    // Beds, neon and lamp hums at the level's lights, steam at the authored vents, and every footstep marker in the level.
    sfx.startAmbience({ lights: () => MissionAudio.emittersFromScene(scene), steam: level.vfx.filter((v) => v.preset === 'steam').map((v) => v.position) });
    sfx.bindFootsteps((eid) => (eid === operator.eid ? 1 : 0.85));

    // ---- camera --------------------------------------------------------------
    const camera = new ShoulderCamera({ aspect: ctx.renderer.aspect, near: 0.05, far: 200 });
    camera.setLook(level.spawnYaw, THREE.MathUtils.degToRad(6));
    ui.setCamera(camera.camera);
    audio.setListenerCamera(camera.camera);
    bag.add(() => {
      ui.setCamera(null);
      audio.setListenerCamera(null);
    });
    // The camera pulls in against the world, never against the player's own capsule.
    const occluder = (origin: THREE.Vector3, direction: THREE.Vector3, maxDistance: number): number | null =>
      physics.raycast(origin, direction, maxDistance, { layers: 'world', excludeEid: operator.eid })?.distance ?? null;
    const feet = new THREE.Vector3();
    const syncCamera = (): void => {
      operator.feet(feet);
      camera.target.copy(feet);
      camera.height = operator.height;
      camera.aiming = operator.aiming;
    };
    syncCamera();
    camera.snap(occluder);

    // ---- gunplay and hearing -------------------------------------------------------
    let now = 0;
    const gunplay = new Gunplay(
      {
        ...effects,
        physics,
        audio,
        labels: ui.labels,
        random: random.fork(),
        camera,
        operator,
        targets,
        impacts,
        gore,
        sfx,
        onShot: (position, loudness) => {
          for (const e of enemies) e.hear(position, loudness, now);
        },
      },
      RIFLE_BASELINE,
      operator.muzzle,
    );
    bag.add(gunplay);
    // How lit the operator is: the lighting query at chest height, shadowed by the level (ADR-005).
    const chest = new THREE.Vector3();
    const lightDir = new THREE.Vector3();
    const lightOccluder = (from: THREE.Vector3, to: THREE.Vector3): boolean => {
      lightDir.copy(to).sub(from);
      const d = lightDir.length();
      return physics.raycast(from, lightDir, d, { layers: 'world' }) !== null;
    };
    // The moon keeps one direction however its shadow box follows the operator, so one ray toward it says whether he stands in its shadow.
    const toMoon = sky.moon.position.clone().sub(sky.moon.target.position).normalize();
    const sampleLit = (): void => {
      operator.feet(chest);
      chest.y += 1.2;
      const moonlit = physics.raycast(chest, toMoon, MOON_SHADOW_REACH, { layers: 'world' }) === null;
      const ambient = AWARENESS.nightAmbient * (moonlit ? 1 : 1 - AWARENESS.moonShare);
      const e = ctx.lighting.illuminanceAt(chest, { ambient, occluder: lightOccluder, maxOccluded: 3 });
      operator.lit = litness(e, AWARENESS.litReference);
    };
    const enemyFeet = new THREE.Vector3();
    const otherFeet = new THREE.Vector3();
    const onAlert = (source: Enemy): void => {
      source.feet(enemyFeet);
      operator.feet(feet);
      for (const other of enemies) {
        if (other === source) continue;
        other.feet(otherFeet);
        // The broker's shout carries twice as far: his guard is the street.
        if (otherFeet.distanceTo(enemyFeet) <= AWARENESS.warnRadius * (source.isTarget ? 2 : 1)) other.warn(feet, now);
      }
    };

    // ---- objectives and checkpoints ----------------------------------------------
    const mission = new MissionRunner({ entities, scene, labels: ui.labels, renderSync }, level.objectives, { position: level.spawn, yaw: level.spawnYaw });
    bag.add(mission);
    const workerFeet = new THREE.Vector3();
    const objectiveWorld: ObjectiveWorld = {
      get hostilesAlive() {
        return liveHostiles().length;
      },
      targetPosition(name, out) {
        const target = enemies.find((e) => e.name === name && !e.dead && !e.dormant);
        if (!target) return false;
        target.feet(out);
        return true;
      },
      // Only a hostile kneeling at the charge works on it; one walking past on patrol does not.
      hostileWithin(position, radius) {
        return enemies.some((e) => e.working && Math.hypot(e.feet(workerFeet).x - position.x, workerFeet.z - position.z) <= radius);
      },
    };
    let interactHeld = false;
    let qaInteract = false;
    let qaGhost = false;
    let wasAlert = false;
    let hitsShown = 0;
    const listenerPos = new THREE.Vector3();

    // ---- the run: what the debrief reports, and how it ends -----------------------
    const run = { startedAt: 0, shots: 0, hits: 0, spotted: 0, reloads: 0, peakTier: 'quiet' as LevelAlert };
    let debrief: Debrief | null = null;
    const TIER_RANK: Record<LevelAlert, number> = { quiet: 0, alerted: 1, lockdown: 2 };
    const rating = (): string => (run.spotted === 0 ? 'ghost' : run.peakTier !== 'lockdown' ? 'professional' : 'loud');
    // Once the operator is out, the street stops trying to kill them: the
    // hostiles are handed a view in which there is nobody left to shoot.
    const playerView: OperatorView = {
      get eid() {
        return operator.eid;
      },
      get dead() {
        return operator.dead || debrief !== null || qaGhost;
      },
      get stance() {
        return operator.stance;
      },
      get speed() {
        return operator.speed;
      },
      get lit() {
        return operator.lit;
      },
      get colliderHeight() {
        return operator.colliderHeight;
      },
      feet: (out) => operator.feet(out),
      takeDamage: (damage, zone, at) => operator.takeDamage(damage, zone, at),
    };

    // ---- HUD and pointer lock ------------------------------------------------
    const hud = createOperatorHud(ui);
    bag.add(hud);
    const briefing = (): BriefingItem[] => {
      const index = mission.status().index;
      return mission.objectives.map((o, i) => ({ kind: o.kind, label: o.label, state: i < index ? 'done' : i === index ? 'now' : 'todo' }));
    };
    // Free look: the pointer is treated as locked. Forced by `?freelook=1`, or adopted
    // when the browser refuses pointer lock outright (an embedding without the permission).
    let freelook = FREELOOK;
    const onPointerDown = (): void => {
      if (!freelook && !input.isPointerLocked && !input.isCaptured) input.requestPointerLock();
    };
    ctx.config.container.addEventListener('pointerdown', onPointerDown);
    bag.add(() => ctx.config.container.removeEventListener('pointerdown', onPointerDown));

    // ---- the sector's alert state: Quiet -> Alerted -> Lockdown -------------------
    // Per-enemy awareness says what one rifleman knows; this says what the
    // street knows. Going loud calls hostiles in from the authored ingress
    // points and puts everyone still on patrol into a sweep.
    const reinforcementByPoint = new Map(level.reinforcements.map((point, i) => [point.id, reinforcements[i] as Enemy]));
    const lastContact = new THREE.Vector3();
    let hadContact = false;
    let alertTier: LevelAlert = 'quiet';
    const director = new AlertDirector({
      points: level.reinforcements,
      deploy: (point, target) => {
        const enemy = reinforcementByPoint.get(point.id);
        if (!enemy || !enemy.dormant) return false;
        enemy.deploy(now, target);
        logger.info(`mission: reinforcement in at "${point.id}" (${point.wave})`);
        return true;
      },
      hunt: (target) => {
        for (const e of liveHostiles()) e.hunt(target, now);
      },
      onTier: (tier, previous) => {
        alertTier = tier;
        if (debrief === null && TIER_RANK[tier] > TIER_RANK[run.peakTier]) run.peakTier = tier;
        hud.setLevelAlert(tier);
        if (tier === 'quiet') for (const e of enemies) e.relax();
        if (tier === 'lockdown') sfx.lockdownStinger();
        logger.info(`mission: sector ${previous} -> ${tier}`);
      },
      onReinforcement: () => hud.flashReinforcement(),
    });

    // ---- destruction: what the structures do to the mission ---------------------------
    // A blast or a collapse is heard like a shot, further (docs/design/destruction-in-missions.md):
    // close to it a hostile goes alert, and the sector with him; further off he comes to look.
    let lastLoudAt = -Infinity;
    const makeNoise = (at: THREE.Vector3, loudness: number): void => {
      lastLoudAt = now;
      for (const e of enemies) e.hear(at, loudness, now);
    };
    // A collapse is debris landing hard: the heaviest landing in each window is one noise, by its mass.
    const landing = { mass: 0, at: new THREE.Vector3() };
    let landingWindowEnds = 0;
    structureLand = (at, mass) => {
      if (mass <= landing.mass) return;
      landing.mass = mass;
      landing.at.copy(at);
    };
    const hearCollapses = (): void => {
      if (now < landingWindowEnds || landing.mass === 0) return;
      landingWindowEnds = now + COLLAPSE_HEARD.every;
      if (landing.mass >= COLLAPSE_HEARD.min) makeNoise(landing.at, Math.min(COLLAPSE_HEARD.max, COLLAPSE_HEARD.floor + (landing.mass / 1000) * COLLAPSE_HEARD.perTonne));
      landing.mass = 0;
    };
    // Debris that lands on a character hurts it by momentum. A hostile it kills is a kill like any
    // other (the debrief counts the dead) and a quiet one: only a hostile who saw him go comes to look.
    const debrisDown = new THREE.Vector3(0, -1, 0);
    const victimAt = new THREE.Vector3();
    structureHit = (h) => {
      const damage = h.momentum * DEBRIS_DAMAGE;
      if (h.eid === operator.eid) {
        operator.takeDamage(damage, 'head', now);
        return;
      }
      const victim = enemies.find((e) => e.eid === h.eid);
      if (!victim?.struck(damage, now, { point: h.at.clone(), direction: debrisDown })) return;
      victim.feet(victimAt);
      victimAt.y += 1;
      for (const other of liveHostiles()) if (other.sees(victimAt)) other.warn(victimAt, now);
      logger.info(`mission: ${victim.name} killed by debris (${h.momentum.toFixed(0)} kg·m/s)`);
    };
    // The Breacher's kit: two breach charges and two smoke grenades.
    let breachCharges: number = BREACH.carried;
    let smokeGrenades = SMOKE_GRENADES;
    // What a reload puts back: every structure as it stood at the checkpoint (null: as built), and the kit then.
    let checkpointStructures: Record<string, DestructionSave> | null = null;
    let checkpointKit = { breach: breachCharges, smoke: smokeGrenades };
    const saveCheckpoint = (): void => {
      // Plain data, as a save file would hold it.
      checkpointStructures = structures ? (JSON.parse(JSON.stringify(structures.save())) as Record<string, DestructionSave>) : null;
      checkpointKit = { breach: breachCharges, smoke: smokeGrenades };
    };

    // ---- the charge ----------------------------------------------------------------
    // Arming it trips the depot alarm: the sector goes alerted, sends the hunt
    // to the charge, and the nearest hostiles go to pull it. Replacements are
    // sent as workers die. The blast hurts whatever is near, through
    // `blastDamage`, and every hostile in earshot comes to look.
    const chargeAt = new THREE.Vector3();
    const blastAt = new THREE.Vector3();
    const towardVictim = new THREE.Vector3();
    const victimChest = new THREE.Vector3();
    let nextWorkerCheck = 0;
    const alertSample = (): AlertSample => {
      const hostiles = liveHostiles();
      return {
        contacts: hostiles.filter((e) => e.state === 'alert').length,
        searching: hostiles.filter((e) => e.state === 'suspicious' || e.state === 'searching').length,
        casualties: enemies.filter((e) => e.dead).length,
        live: hostiles.length,
        lastKnown: hadContact ? lastContact : null,
      };
    };
    const standDownWorkers = (): void => {
      for (const e of enemies) e.assignWork(null);
    };
    const sendWorkers = (): void => {
      const assigned = enemies.filter((e) => e.assigned && !e.dead && !e.dormant).length;
      if (assigned >= CHARGE_WORKERS) return;
      const free = liveHostiles()
        .filter((e) => !e.assigned)
        .map((e) => ({ e, d: e.feet(workerFeet).distanceTo(chargeAt) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, CHARGE_WORKERS - assigned);
      for (const { e } of free) {
        e.assignWork(chargeAt);
        sfx.bark(e.eid, 'defuse');
      }
    };
    /** Distance from the blast to `point`, and whether the level stands between them. */
    const blastLine = (point: THREE.Vector3): { distance: number; occluded: boolean } => {
      towardVictim.copy(point).sub(blastAt);
      const distance = towardVictim.length();
      const hit = distance > 0.01 ? physics.raycast(blastAt, towardVictim, distance, { layers: 'world' }) : null;
      return { distance, occluded: hit !== null };
    };
    /**
     * The charge brings down what it was set against (docs/design/destruction-in-missions.md):
     * the structure whose face is within reach of it, blown at its foot. Returns that face's
     * normal, out toward the charge, or null when it was set against nothing that comes down.
     */
    const facadeAt = new THREE.Vector3();
    let demolishedFrom: THREE.Vector3 | null = null;
    const demolish = (at: THREE.Vector3): THREE.Vector3 | null => {
      if (!structures) return null;
      for (const name of structures.names) {
        const d = structures.get(name);
        if (!d) continue;
        d.bounds.clampPoint(facadeAt.set(at.x, at.y + 0.8, at.z), facadeAt);
        const normal = new THREE.Vector3(at.x - facadeAt.x, 0, at.z - facadeAt.z);
        if (facadeAt.distanceTo(at) > DEMOLITION_REACH || normal.lengthSq() < 1e-6) continue;
        normal.normalize();
        const taken = structures.demolish(name, facadeAt.addScaledVector(normal, -0.2), normal, DEMOLITION_RADIUS);
        logger.info(`mission: the charge took ${taken} chunks out of "${name}" and cut it from its footing`);
        return normal;
      }
      return null;
    };
    const detonate = (): void => {
      demolition.detonate(now);
      demolishedFrom = demolish(chargeAt);
      lastLoudAt = now;
      standDownWorkers();
      blastAt.copy(chargeAt);
      blastAt.y += 0.6;
      for (const e of liveHostiles()) {
        e.feet(victimChest);
        victimChest.y += 1.2;
        const line = blastLine(victimChest);
        const damage = blastDamage(line.distance, line.occluded);
        if (damage > 0) {
          towardVictim.normalize();
          e.hit('torso', damage, now, { point: victimChest.clone(), direction: towardVictim.clone() });
        }
      }
      operator.feet(victimChest);
      victimChest.y += 1.2;
      const line = blastLine(victimChest);
      const damage = blastDamage(line.distance, line.occluded) * BLAST.operatorScale;
      if (damage > 0) operator.takeDamage(damage, 'torso', now);
      camera.shake(THREE.MathUtils.clamp(1.15 - line.distance / 60, 0.25, 1));
      for (const e of enemies) e.hear(chargeAt, BLAST_HEARD, now);
    };
    const onObjectiveEvent = (kind: 'armed' | 'defused' | 'detonated' | 'completed', objective: ObjectiveDef): void => {
      switch (kind) {
        case 'armed':
          chargeAt.copy(objective.position);
          demolition.arm(chargeAt, now);
          sfx.startAlarm(chargeAt);
          director.raise('alerted', now, alertSample(), chargeAt);
          nextWorkerCheck = now;
          hud.toast('charge armed: hold the site', 'warn');
          logger.info(`mission: charge armed at "${objective.id}", ${objective.fuseSeconds ?? 0}s fuse`);
          break;
        case 'defused':
          demolition.disarm();
          sfx.stopAlarm();
          sfx.alertStinger();
          standDownWorkers();
          hud.toast('charge pulled: set it again', 'bad');
          logger.info(`mission: charge at "${objective.id}" pulled by the garrison`);
          break;
        case 'detonated':
          detonate();
          logger.info(`mission: charge at "${objective.id}" detonated`);
          break;
        case 'completed':
          // A checkpoint at a charge that brought a structure down would be under its rubble: out of it.
          if (objective.kind === 'plant' && demolishedFrom) mission.checkpoint.position.addScaledVector(demolishedFrom, DEMOLITION_CLEAR);
          saveCheckpoint();
          logger.info(`mission: objective "${objective.id}" complete, checkpoint moved`);
          sfx.objectiveComplete(objective.kind, mission.complete);
          if (objective.kind === 'eliminate') hud.toast(objective.target ? 'target down' : 'area clear', 'good');
          if (mission.complete) endRun();
          break;
      }
    };
    const endRun = (): void => {
      debrief = {
        rating: rating(),
        seconds: now - run.startedAt,
        // Hostiles down, however: the rifle's own count misses what the blast took.
        kills: enemies.filter((e) => e.dead).length,
        shots: gunplay.stats.shots - run.shots,
        hits: gunplay.stats.hits - run.hits,
        spotted: run.spotted,
        peakTier: run.peakTier,
        reloads: run.reloads,
      };
      sfx.stopAlarm();
      hud.setDebrief(debrief);
      if (!FREELOOK) input.exitPointerLock();
      logger.info(`mission: extracted in ${debrief.seconds.toFixed(1)}s, ${debrief.kills} kills, spotted ${debrief.spotted}x, sector peaked ${debrief.peakTier} (${debrief.rating})`);
    };

    // ---- the breach charge and the smoke grenade ---------------------------------------
    // Hold F facing a breachable wall to set a charge; three seconds later it cuts a door through
    // it, hurts whoever is near, and is heard down the street. The navmesh opens where the door is.
    const breachCharge = new BreachCharge(scene, sfx);
    bag.add(breachCharge);
    const breachAim = { structure: '', point: new THREE.Vector3(), normal: new THREE.Vector3() };
    let facingBreach = false;
    let breachHold = 0;
    let breachSet: { structure: string; point: THREE.Vector3; normal: THREE.Vector3; blowsAt: number } | null = null;
    const reachFrom = new THREE.Vector3();
    const reachDir = new THREE.Vector3();
    /** The breachable wall the operator faces, within reach of his chest: into `breachAim`. */
    const findBreach = (): boolean => {
      if (!structures || operator.dead) return false;
      operator.feet(reachFrom);
      reachFrom.y += 1.1;
      camera.groundForward(reachDir);
      const hit = physics.raycast(reachFrom, reachDir, BREACH.reach, { layers: 'world', excludeEid: operator.eid });
      const wall = hit ? structures.of(hit.eid) : null;
      if (!hit || !wall || !structures.breachable(hit.eid)) return false;
      breachAim.structure = wall.name;
      breachAim.point.set(hit.point.x, hit.point.y, hit.point.z);
      breachAim.normal.set(hit.normal.x, 0, hit.normal.z).normalize();
      return true;
    };
    const blowBreach = (): void => {
      if (!breachSet || !structures) return;
      const { structure, point, normal } = breachSet;
      breachSet = null;
      breachCharge.clear();
      const cut = structures.breach(structure, point, normal);
      // Whoever is near, either side of the wall; what is left of it shields a little.
      blastAt.copy(point).addScaledVector(normal, 0.3);
      for (const e of liveHostiles()) {
        e.feet(victimChest);
        victimChest.y += 1.2;
        const line = blastLine(victimChest);
        const damage = breachDamage(line.distance, line.occluded);
        if (damage <= 0) continue;
        towardVictim.normalize();
        e.hit('torso', damage, now, { point: victimChest.clone(), direction: towardVictim.clone() });
      }
      operator.feet(victimChest);
      victimChest.y += 1.2;
      const line = blastLine(victimChest);
      const damage = breachDamage(line.distance, line.occluded);
      if (damage > 0) operator.takeDamage(damage, 'torso', now);
      camera.shake(THREE.MathUtils.clamp(0.9 - line.distance / 40, 0.15, 0.8));
      // Heard from a metre out of the hole, on the side it was set from: whoever comes to look from
      // the far side comes through it. A breach is not a sound to investigate but a charge going
      // off: anyone who heard it calls it in, and the sector goes alerted with the hunt sent there
      // (the loud shortcut costs the stealth run). A collapse is only heard, and tips the sector
      // only through whoever it alarms.
      const heardAt = point.clone().addScaledVector(normal, 1);
      heardAt.y = structures.get(structure)?.bounds.min.y ?? point.y;
      makeNoise(heardAt, BREACH.heard);
      if (liveHostiles().some((e) => e.feet(workerFeet).distanceTo(heardAt) <= BREACH.heard)) director.raise('alerted', now, alertSample(), heardAt);
      logger.info(`mission: breach charge on "${structure}" cut ${cut} chunks`);
    };
    /** One fixed step of the breach: aiming, setting (interact held), the fuse. */
    const updateBreach = (dt: number, interact: boolean): void => {
      facingBreach = breachSet === null && breachCharges > 0 && findBreach();
      if (facingBreach && interact) {
        breachHold += dt;
        if (breachHold >= BREACH.holdSeconds) {
          breachHold = 0;
          breachCharges -= 1;
          breachSet = { structure: breachAim.structure, point: breachAim.point.clone(), normal: breachAim.normal.clone(), blowsAt: now + BREACH.fuseSeconds };
          breachCharge.place(breachSet.point, breachSet.normal, now);
          hud.toast('breach charge set: get clear', 'warn');
          logger.info(`mission: breach charge set on "${breachSet.structure}", ${BREACH.fuseSeconds}s fuse, ${breachCharges} left`);
        }
      } else breachHold = 0;
      breachCharge.fixedUpdate(now, breachSet ? breachSet.blowsAt - now : 0);
      if (breachSet && now >= breachSet.blowsAt) blowBreach();
    };
    /** The kit back as the checkpoint had it, and nothing burning. */
    const resetBreach = (): void => {
      breachCharges = checkpointKit.breach;
      smokeGrenades = checkpointKit.smoke;
      breachSet = null;
      breachHold = 0;
      breachCharge.clear();
    };
    // A smoke grenade (G) lands where the view does, up to a throw away, and floods from the ground there.
    let smokeQueued = false;
    const throwDir = new THREE.Vector3();
    const throwTo = new THREE.Vector3();
    const throwSmoke = (): void => {
      if (!structures || smokeGrenades <= 0 || operator.dead) return;
      camera.viewForward(throwDir);
      const hit = physics.raycast(camera.camera.position, throwDir, SMOKE_THROW, { layers: 'world', excludeEid: operator.eid });
      if (hit) throwTo.set(hit.point.x + hit.normal.x * 0.4, hit.point.y + hit.normal.y * 0.4, hit.point.z + hit.normal.z * 0.4);
      else throwTo.copy(camera.camera.position).addScaledVector(throwDir, SMOKE_THROW);
      const floor = physics.raycast(throwTo, debrisDown, 30, { layers: 'world' });
      if (floor) throwTo.y = floor.point.y + 0.5;
      structures.smoke(throwTo);
      smokeGrenades -= 1;
    };

    // Checkpoint reload: back to the last completed objective; dead hostiles stay dead, the rest reset.
    const reticle = { x: 0, y: 0 };

    // ---- QA hook (`window.__spark.game`) for scripted probes, like Task Unit's render_game_to_text ----
    let autoFire = 0;
    let shotsSeen = 0;
    const qaTarget = new THREE.Vector3();
    const qaTo = new THREE.Vector3();
    const qa = {
      /** Aim the shot line through a world point. Iterates, since the shoulder pivot moves with the yaw. */
      lookAt(x: number, y: number, z: number): void {
        qaTarget.set(x, y, z);
        for (let i = 0; i < 4; i++) {
          qaTo.copy(qaTarget).sub(camera.pivot);
          camera.setLook(Math.atan2(-qaTo.x, -qaTo.z), -Math.atan2(qaTo.y, Math.hypot(qaTo.x, qaTo.z)));
          syncCamera();
          camera.snap(occluder);
        }
      },
      /** Hold the trigger until this many rounds have left the gun. */
      fire(rounds: number): void {
        autoFire = rounds;
      },
      aim(on: boolean): void {
        operator.aiming = on;
        qaAim = on;
      },
      /** Hold a movement direction (camera-relative, -1..1 each) until called with zeros. */
      move(forward: number, strafe: number): void {
        operator.autoMove = forward === 0 && strafe === 0 ? null : { forward, strafe };
      },
      /** Change stance the way the C / X keys do. */
      stance: (next: 'stand' | 'crouch' | 'prone') => operator.setStance(next),
      /** Take damage as if an enemy round landed. */
      hurt: (damage: number) => operator.takeDamage(damage, 'torso', now),
      /** Hold (or let go of) the interact key, the way F does. */
      interact: (on: boolean) => {
        qaInteract = on;
      },
      /**
       * Put the operator somewhere at once, keeping health and stance: a probe
       * about a charge being pulled needs the operator out of sight of it
       * without a minute's walk. `y` (feet) defaults to the street.
       */
      teleport: (x: number, z: number, y = 0) => {
        const health = operator.health;
        operator.respawn(new THREE.Vector3(x, y, z), camera.getYaw());
        operator.health = health;
      },
      /**
       * Hostiles perceive nobody, the way they do once the operator is out at
       * extraction. A probe about the sector calming down needs the operator
       * out of every sight line for a minute, and nothing on the street
       * guarantees one; this does, and the rest of the alert model runs as is.
       */
      ghost: (on: boolean) => {
        qaGhost = on;
      },
      /** The level's mantle zones, so a probe can find a crate to vault without hard-coding where the seed put it. */
      mantleZones: () => level.mantles,
      /**
       * Whether the navmesh joins two points, which is whether a hostile can
       * follow from one to the other, and how far the way round is.
       */
      navPath: (from: [number, number, number], to: [number, number, number]) => {
        const corners: { x: number; y: number; z: number }[] = [];
        const start = { x: from[0], y: from[1], z: from[2] };
        const complete = navigation.findPath(start, { x: to[0], y: to[1], z: to[2] }, corners);
        let length = 0;
        let prev = start;
        for (const c of corners) {
          length += Math.hypot(c.x - prev.x, c.y - prev.y, c.z - prev.z);
          prev = c;
        }
        return { complete, corners: corners.length, length, end: corners.length > 0 ? [prev.x, prev.y, prev.z] : null };
      },
      /**
       * The structures: each one's chunks and how many still stand, its loose bodies
       * and smoke; the kit; a breach charge burning; the navmesh's tiles.
       */
      structures: () => ({
        list: structures?.stats() ?? [],
        breachCharges,
        smokeGrenades,
        facingBreach,
        breach: breachSet ? { structure: breachSet.structure, fuse: Math.max(0, breachSet.blowsAt - now) } : null,
        nav: { pending: navigation.pendingTiles, rebuilt: navigation.rebuilt },
      }),
      /** Rebuild every navmesh tile waiting on a structure's change now; returns how many. */
      flushNav: () => structures?.flushNav() ?? 0,
      /** A smoke cloud at a point, as a grenade landing there makes (none is spent). */
      smoke: (x: number, y: number, z: number) => structures?.smoke({ x, y, z }),
      /** Whether the named hostile sees the operator's chest right now: range, cone, the level and smoke. Null if no such live hostile. */
      sees: (name: string): boolean | null => {
        const e = enemies.find((x) => x.name === name && !x.dead && !x.dormant);
        if (!e) return null;
        operator.feet(qaTo);
        qaTo.y += 1.2;
        return e.sees(qaTo);
      },
      /**
       * A blast at a point on every structure in reach, as a charge there would make,
       * hurting nobody: a probe's way to change a structure that is not the point of it.
       */
      blast: (x: number, y: number, z: number, radius: number) => structures?.explode({ x, y, z }, radius) ?? 0,
      /** What the objective's charge does to a structure from feet position (x, y, z), without the objective: the crater and the cut. */
      demolish: (x: number, y: number, z: number): boolean => demolish(new THREE.Vector3(x, y, z)) !== null,
      /** Put a named hostile somewhere at once (feet), his path dropped. Returns whether there was one. */
      placeHostile: (name: string, x: number, z: number, y = 0): boolean => {
        const e = enemies.find((x2) => x2.name === name && !x2.dead && !x2.dormant);
        e?.place(new THREE.Vector3(x, y, z));
        return e !== undefined;
      },
      /** The debrief once the run has ended at extraction, else null. */
      debrief: () => debrief,
      /** Enter on the debrief: the mission again from the insert. */
      replay: () => replay(),
      /** Let rounds pass through, so a probe about something else can cross a hot street. */
      invulnerable: (on: boolean) => {
        operator.invulnerable = on;
      },
      /**
       * Damage a named hostile the way a round would (alert, barks, ragdoll on
       * death). The probe suite makes casualties with this so that a test of
       * the alert ladder is not also a test of marksmanship. Returns whether
       * it killed, or null if no such live hostile.
       */
      damage: (name: string, amount: number): boolean | null => {
        const target = enemies.find((e) => e.name === name && !e.dead && !e.dormant);
        return target ? target.hit('torso', amount, now) : null;
      },
      /** The audio layer: cue count, beds, emitters in range and playing. */
      audio: () => sfx.stats(),
      /** The sector's alert tier, what it still has to send, and what it has sent. */
      alert: () => ({ ...director.status(now), tier: alertTier }),
      /** The mission's current objective, its hold progress and the live checkpoint. */
      objective: () => {
        const ms = mission.status();
        return {
          id: ms.objective?.id ?? null,
          kind: ms.objective?.kind ?? null,
          label: ms.objective?.label ?? null,
          index: ms.index,
          total: ms.total,
          distance: ms.distance,
          inRange: ms.inRange,
          progress: ms.progress,
          phase: ms.phase,
          fuse: ms.fuse,
          defuse: ms.defuse,
          complete: ms.complete,
          checkpoint: mission.checkpoint.position.toArray(),
          target: ms.objective?.target ?? null,
          workers: enemies.filter((e) => e.assigned && !e.dead && !e.dormant).map((e) => ({ name: e.name, working: e.working })),
          sinceBlast: demolition.sinceBlast(now),
        };
      },
      /** Current animation state per layer, plus the blend parameters. */
      anim: () => ({
        base: animation.getState(operator.eid),
        upper: animation.getState(operator.eid, 1),
        flinch: animation.getState(operator.eid, 2),
        stance: operator.stance,
        speed: operator.speed,
        grounded: operator.grounded,
      }),
      pivot: () => camera.pivot.toArray(),
      cameraPos: () => camera.camera.position.toArray(),
      viewForward: () => camera.viewForward(new THREE.Vector3()).toArray(),
      /** Raw physics ray between two world points, for probing what a shot line meets. */
      ray(from: [number, number, number], to: [number, number, number], solid = false) {
        const o = new THREE.Vector3(...from);
        const d = new THREE.Vector3(...to).sub(o);
        const len = d.length();
        const hit = physics.raycast(o, d, len, { layers: ['world', 'target', 'enemy'], excludeEid: operator.eid, solid });
        return hit ? { eid: hit.eid, distance: hit.distance, point: [hit.point.x, hit.point.y, hit.point.z], len } : { eid: null, len };
      },
      stats: () => ({
        shots: gunplay.stats.shots,
        hits: gunplay.stats.hits,
        kills: gunplay.stats.kills,
        ammo: gunplay.weapon.ammo,
        reloading: gunplay.weapon.reloading,
        aimBlocked: gunplay.aimBlocked,
        spreadDeg: gunplay.spreadNow(),
        health: operator.health,
        lit: operator.lit,
        stance: operator.stance,
        colliderHeight: operator.colliderHeight,
        feet: operator.feet(new THREE.Vector3()).toArray(),
        grounded: operator.grounded,
        mantling: operator.mantling,
        mantles: operator.mantleCount,
        targets: dummies.map((d) => ({ name: d.name, health: d.health, dead: d.dead, feet: d.feet(new THREE.Vector3()).toArray() })),
        enemies: enemies
          .filter((e) => !e.dormant)
          .map((e) => ({
            name: e.name,
            // The body a `ray` reports hitting, so a probe can tell "the line reaches him" from "something is in the way".
            eid: e.eid,
            state: e.state,
            posture: e.posture,
            awareness: e.awareness,
            health: e.health,
            dead: e.dead,
            role: e.maxHealth > 100 ? 'hvt' : 'rifleman',
            feet: e.feet(new THREE.Vector3()).toArray(),
            ...e.coverState(),
          })),
        alert: alertTier,
      }),
    };
    let qaAim = false;
    const capture = (globalThis as { __spark?: CaptureAPI }).__spark;
    if (capture) capture.game = qa;
    bag.add(() => {
      if (capture && capture.game === qa) capture.game = undefined;
    });

    const retry = (): void => {
      const cp = mission.checkpoint;
      operator.respawn(cp.position, cp.yaw);
      camera.setLook(cp.yaw, THREE.MathUtils.degToRad(6));
      // Hostiles who were on the level stay dead; reinforcements were called in
      // by an alert this reload undoes, so they go back out of the world.
      for (const e of enemies) if (!e.dead || e.isReinforcement) e.reset();
      director.reset(now);
      hadContact = false;
      gunplay.resetAmmo();
      // A charge that was burning is lost with the operator; one that blew stays blown.
      if (mission.armedCharge) demolition.disarm();
      sfx.stopAlarm();
      // Every structure as it stood at the checkpoint, and the kit as it was then.
      structures?.load(checkpointStructures);
      resetBreach();
      mission.resetProgress();
      hud.setFailed(false);
      run.reloads += 1;
    };
    /** From the debrief: the whole mission again, from the insert, every hostile back on his route. */
    const replay = (): void => {
      debrief = null;
      hud.setDebrief(null);
      mission.restart();
      demolition.reset();
      sfx.stopAlarm();
      // A fresh street: every structure as it was built, the full kit.
      structures?.load(null);
      checkpointStructures = null;
      checkpointKit = { breach: BREACH.carried, smoke: SMOKE_GRENADES };
      resetBreach();
      for (const e of enemies) e.reset();
      director.reset(now);
      hadContact = false;
      operator.respawn(level.spawn, level.spawnYaw);
      camera.setLook(level.spawnYaw, THREE.MathUtils.degToRad(6));
      gunplay.resetAmmo();
      Object.assign(run, { startedAt: now, shots: gunplay.stats.shots, hits: gunplay.stats.hits, spotted: 0, reloads: 0, peakTier: 'quiet' });
      wasAlert = false;
      hud.setFailed(false);
      logger.info('mission: replay from the insert');
    };

    logger.info(
      `mission: operator at (${level.spawn.x.toFixed(1)}, ${level.spawn.z.toFixed(1)}), ${enemies.length} hostiles, ${dummies.length} targets, ${ctx.lighting.budget} local lights in budget`,
    );

    return {
      scene,
      camera: camera.camera,
      update(dt) {
        if (!freelook && input.pointerLockUnavailable) {
          freelook = true;
          logger.warn(`mission: pointer lock unavailable here (${input.pointerLockError}); using free look`);
        }
        const locked = freelook || input.isPointerLocked;
        if (locked) {
          const d = input.pointerDelta;
          camera.look(d.x, d.y);
        }
        operator.update(input, camera, now, dt);
        if (qaAim) operator.aiming = true;
        if (input.wasPressed('F4')) navLines.visible = !navLines.visible;
        // The overlay is drawn from the navmesh as it is: redrawn once tiles have been rebuilt since.
        if (navLines.visible && navigation.rebuilt !== navLinesAt) {
          navLinesAt = navigation.rebuilt;
          navLines.geometry.setAttribute('position', new THREE.BufferAttribute(navigation.debugLines(), 3));
        }
        if (input.wasPressed('KeyG') && debrief === null) smokeQueued = true;
        if (debrief !== null && input.wasPressed('Enter')) replay();
        else if (operator.dead && input.wasPressed('Enter')) retry();
        interactHeld = !operator.dead && debrief === null && (input.isDown('KeyF') || qaInteract);
        // The click that takes control must not also fire; nothing fires once the run is over.
        const live = debrief === null;
        gunplay.update(live && ((locked && input.isButtonDown(0)) || autoFire > 0), live && ((locked && input.wasButtonPressed(0)) || autoFire > 0), input.wasPressed('KeyR') || (autoFire > 0 && gunplay.weapon.ammo === 0));
        const weapon = gunplay.weapon;
        operator.reloading = weapon.reloading;
        hud.setLocked(locked || debrief !== null, freelook && !FREELOOK ? 'free look: pointer lock is unavailable in this view. Open the page in a browser tab for mouse look.' : null);
        hud.setBriefing(OPERATION, briefing());
        hud.setAiming(operator.aiming);
        const viewportHeight = ctx.config.container.clientHeight || 720;
        hud.setSpread(camera.projectAngleRadius(THREE.MathUtils.degToRad(gunplay.spreadNow()), viewportHeight));
        gunplay.reticleOffset(viewportHeight, reticle);
        hud.setReticle(reticle.x, reticle.y, gunplay.aimBlocked);
        hud.setAmmo(weapon.ammo, weapon.reserve, weapon.reloading, weapon.reloadProgress);
        hud.setHealth(operator.health / OPERATOR_MAX_HEALTH, Math.max(0, 1 - (now - operator.lastHitAt) / HURT_FADE) * (operator.dead ? 1 : 0.85));
        sfx.setHeartbeat(operator.dead ? 0 : operator.health / OPERATOR_MAX_HEALTH);
        hud.setVisibility(operator.lit);
        const hostiles = liveHostiles();
        const alertState = overallState(hostiles.map((e) => e.state));
        hud.setAlert(alertState);
        if (alertState === 'alert' && !wasAlert && debrief === null) {
          sfx.alertStinger();
          // A blast or a collapse puts everyone near it on edge; that is not being seen.
          if (Math.min(demolition.sinceBlast(now), now - lastLoudAt) > SPOTTED_AFTER_BLAST) run.spotted += 1;
        }
        wasAlert = alertState === 'alert';
        hud.setStatus(operator.stance, operator.speed, operator.grounded);
        hud.setScore(gunplay.stats.hits, gunplay.stats.kills, hostiles.length);
        if (gunplay.stats.hits !== hitsShown) {
          hitsShown = gunplay.stats.hits;
          hud.hit();
        }
        hud.setFailed(operator.dead && debrief === null);
        const ms = mission.status();
        const holding = ms.phase === 'hold';
        sfx.setPlantProgress(holding ? ms.progress : 0);
        const breachPrompt = facingBreach ? (breachHold > 0 ? 'setting breach charge' : 'hold F to set a breach charge') : null;
        const promptText = holding && ms.inRange ? (ms.progress > 0 ? 'setting charge' : 'hold F to set the charge') : breachPrompt;
        if (structures) hud.setGear(breachCharges, smokeGrenades);
        hud.setObjective(ms.index, ms.total, ms.objective?.kind ?? null, ms.objective?.label ?? null, ms.distance, ms.progress, promptText);
        if (ms.phase === 'armed' && ms.objective) {
          operator.feet(feet);
          const inBlast = Math.hypot(feet.x - ms.objective.position.x, feet.z - ms.objective.position.z) < BLAST.radius;
          hud.setCharge({ fuse: ms.fuse, total: ms.objective.fuseSeconds ?? 0, defuse: ms.defuse, danger: inBlast && ms.fuse < DANGER_SECONDS });
        } else hud.setCharge(null);
      },
      fixedUpdate(fixedDt) {
        now += fixedDt;
        operator.fixedUpdate(fixedDt);
        watchOperator();
        gunplay.fixedUpdate(fixedDt);
        if (autoFire > 0) {
          autoFire = Math.max(0, autoFire - (gunplay.stats.shots - shotsSeen));
        }
        shotsSeen = gunplay.stats.shots;
        for (const d of dummies) d.fixedUpdate(now);
        sampleLit();
        for (const e of enemies) e.fixedUpdate(fixedDt, now, playerView, onAlert);
        gore.fixedUpdate(fixedDt);
        // Retire ragdolls past the cap or the age limit; their bones keep the last pose.
        const live = ragdolls.list();
        for (let i = 0; i < live.length; i++) {
          const r = live[i];
          if (!r) continue;
          if (live.length - i > MAX_RAGDOLLS || r.age > RAGDOLL_SECONDS) enemies.find((e) => e.eid === r.owner)?.retireRagdoll();
        }
        // ---- the sector reads the fight and answers it -------------------------
        const hostiles = liveHostiles();
        let contacts = 0;
        let searching = 0;
        for (const e of hostiles) {
          if (e.state === 'alert') contacts++;
          else if (e.state === 'suspicious' || e.state === 'searching') searching++;
        }
        operator.feet(feet);
        if (contacts > 0) {
          lastContact.copy(feet);
          hadContact = true;
        }
        director.fixedUpdate(fixedDt, now, {
          contacts,
          searching,
          casualties: enemies.filter((e) => e.dead).length,
          live: hostiles.length,
          lastKnown: hadContact ? lastContact : null,
        });

        mission.fixedUpdate(fixedDt, feet, interactHeld, objectiveWorld);
        for (const event of mission.takeEvents()) onObjectiveEvent(event.kind, event.objective);
        const armed = mission.status();
        demolition.fixedUpdate(fixedDt, now, armed.fuse, armed.objective?.fuseSeconds ?? 0);
        if (mission.armedCharge && now >= nextWorkerCheck) {
          nextWorkerCheck = now + 1;
          sendWorkers();
        }
        // ---- what the operator does to the structures, and what they do back ----
        // F is the plant's while its volume is in reach; anywhere else, a breachable wall's.
        updateBreach(fixedDt, interactHeld && !(armed.phase === 'hold' && armed.inRange));
        structures?.fixedUpdate();
        if (smokeQueued) {
          smokeQueued = false;
          throwSmoke();
        }
        hearCollapses();
      },
      lateUpdate(dt) {
        syncCamera();
        camera.update(dt, occluder);
        camera.camera.getWorldPosition(listenerPos);
        // The structures hear from the camera; a navmesh tile where one changed; their blast shake, once.
        if (structures) {
          structures.update(dt, listenerPos);
          const shake = structures.shakeOffset;
          if (shake) camera.camera.position.add(shake);
        }
        // The shadow box travels with the operator; everything past it is fog anyway.
        sky.follow(feet.x, feet.z);
        weather.update(feet);
        sfx.update(dt, listenerPos);
      },
      resize(width, height) {
        camera.setAspect(width / height);
      },
      dispose() {
        bag.dispose();
      },
    };
  },
};
