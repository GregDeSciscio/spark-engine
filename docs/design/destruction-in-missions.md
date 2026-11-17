# Destruction in the Task Unit sequel's missions

Accepted 2026-10-31: Greg took the four recommendations below. The street was built to it the same day (**What was built**, at the end). The engine's destruction subsystem is ready for a game (`docs/design/destruction-game-readiness.md`), and Greg chose the Task Unit sequel (ADR-005) to be that game. Its mission shape (`docs/design/mission-shape.md`) has no structural destruction: its "demolition" is a bomb-plant objective. This says where destruction fits, and what the first mission to use it should prove.

## The idea

**Destruction is how the operator makes his own approach.** The mission shape asks for two or three approaches per objective, and the street has them as authored lanes: the road, the service alley, the overwatch. Destruction adds the approach the player makes himself: a wall breached into the depot, a shed blown open for a line of sight, a catwalk dropped under a guard. It is a tactical tool with a price, not a sandbox: a breach is loud, and loud changes the mission.

## What is destructible

- **Designated soft structures, a few per mission.** Two to four per level: partition walls, sheds and lean-tos, a depot's facade, catwalks and stairs, barricades. Each is authored in Blender as `spark.type = destructible` boxes, so the level designer decides where the player can make a way and where he cannot.
- **Landmark buildings stay solid.** The street's tall facades frame the level and carry its look. Bringing them down would remove the level's readability and cost far more than a mission needs. They stay static geometry.
- **Budget:** at most about 2,000 chunks of destructible structure per mission (the slice's yard is 1,342), and the debris budget follows the quality preset (`debrisBudget`).

## How the player uses it

| Tool | What it does | Task Unit ancestor |
| --- | --- | --- |
| Breach charge | Placed on a wall (hold interact, short fuse): blows a person-sized hole and opens a lane. Bots learn it at once: the navmesh rebuilds where it changed. | Breacher loadout |
| Grenades | Frag and smoke. A frag chips cover; smoke takes the shape of the rooms (`Destruction.smoke`). | Task Unit's grenades |
| Gunfire | Bullets chip chunks (`damage`, three hits pop one): cover wears down in a firefight, on both sides. | — |
| The objective charge | The Plant objective's charge brings down what it is planted on: the depot's facade, not just a fireball. | Demolition bomb plant |

## How the mission answers

- **Noise.** A breach or a collapse is the loudest thing in a mission. It raises awareness around it like gunfire, at a larger radius, and a collapse in Quiet can tip the sector to Alerted. A silent route stays possible; a loud shortcut costs the stealth run.
- **Bots use what changed.** The navmesh follows the damage (`Navigation.tiled`, `reshape`), so a hole the player made is a hole hostiles come through. Searching hostiles check the breach.
- **Debris is dangerous.** What falls on a character hurts it (`hit`, by momentum): a dropped catwalk can take out the guard under it, and a careless breach can take out the player.
- **Checkpoints keep it.** A reload brings back every structure as it was at the checkpoint (`save`, `restore`).

## The first mission to use it: the street

Milestone 10's street mission is the place to prove it, because its objectives and lanes are already tested:
1. **The depot's facade is destructible**, and the Plant objective's charge brings it down instead of only playing a fireball (`combat/demolition.ts`).
2. **One breachable wall** between the service alley and the square: a fourth approach the player makes.
3. **Probes** for each: a breach opens a path bots then take, a breach raises the alert, the planted charge brings the facade down, and a checkpoint reload restores it.

## What the engine still needs

- **Chunks take their building's surfaces: built 2026-10-31.** A box's `spark.surface`, or its Blender material name as the surface library reads it (`brick.facade` is brick), picks what its chunks' painted faces wear: `brick`, `concrete` or `metal` (with the material's colour). The surface is sampled where each face was built, so the courses ride on a falling chunk. Broken faces stay raw concrete. The yard's depot is brick, its tower concrete and its shed painted metal. Each surface is one more draw a pass for its building. Tests: `ChunkFinish.test.ts`.
- **Sight through smoke: built 2026-10-31** in the game, as decision 3 asked (below). The engine needed nothing more than `Destruction.densityAt`.
- **A structure on the game's own layer: built 2026-10-31.** `DestructionOptions.layer`. The showcase filters its sight lines, rounds, camera and capsules by `'world'`, and a structure's chunks were always on `'default'`: a standing wall was air to all of them. Test: `Destruction.test.ts`.

## Decisions (Greg, 2026-10-31)

1. **Breach charges: a loadout, or pickups?** The Breacher loadout carries two, and missions can place more.
2. **Bringing down whole buildings: never in v1?** Never; only designated soft structures.
3. **Does smoke block hostiles' sight?** Yes, through `densityAt` on their line of sight: smoke becomes a stealth tool, as it is in Task Unit.
4. **A collapse that kills a hostile: a kill like any other?** Yes, and quiet if nobody sees it fall.

## What was built: the street (2026-10-31)

The first mission to use destruction, built on branch `destruction-street` and merged into `main` the same day, after Greg played it. What follows is what the street does now, and the probes that hold it.

### The level

`tools/level-authoring/street.py` authors two structures, and nothing else in the street comes down.

- **The depot's facade** (`depot`, 300 chunks) closes the street's south end where the end wall stood: brick in six bays and two lifts on a concrete footing under a concrete coping, 24 m wide and 8.3 m tall, its street face at the old wall's line so the plant site is unchanged. Behind it is the depot's yard, walled in static brick with two containers in it, so a facade gone shows a depot and the level stays closed.
- **The breach wall** (`breach`, 48 chunks) blocks up the gap in the west row by the square, opened to 2.6 m like a passage. It stands on the yard-wall line with no coping or gate, a centimetre short of each facade so no chunk starts pressed into a static collider, and its boxes carry `spark.breach`. Its chunks are cut at 0.45 m, finer than the default 0.8, so a door leaves a frame. Behind it is the alley's north end: a fourth way into the alley, the one the operator makes.
- **The breach wall reads in the dark.** Bricked like its neighbours and unlit, it was a black recess that read only when the prompt came up at arm's length. It is concrete block now, grey in a row of dark brick, under a caged work lamp on a bracket off the side wall of the building that stands further out (a 6-intensity point light, range 5 m, 0.7 m in front of its face). From up the road it is a lit grey patch in a dark gap. The lamp is a lamp like the street's: at the wall the visibility meter reads 0.61 against 0.15 before, inside the west sidewalk's spread (median 0.44, kerb lamps 0.7–0.86), so setting a charge from the street is done in the light. The standing wall shades the passage behind it, where a bulb over its alley face lights nobody, like the alley's door lamps: on that side the meter still reads 0.06.

The facade is brick on concrete and the breach wall concrete block, `spark.type = destructible` boxes whose chunks wear those surfaces. The landmark facades stay static. Together they are 348 chunks, against the budget of about 2,000.

### The mission

`apps/showcase/src/levels/structures.ts` builds one `Destruction` per structure on the `'world'` layer, and the tiled navmesh round them; `scenes/mission.ts` decides what they do to the mission.

- **The navmesh follows the damage.** It is tiled at load (`Navigation.tiled`, 147 tiles of 6.4 m, built with the structures in under 0.4 s) from the level's box colliders, turned as they are (the fire escape's stair is a tilted box), and from each structure's `navGeometry`. Each structure's `reshape` invalidates its tiles, and one is rebuilt a rendered frame. The pipeline still bakes `street.navmesh.bin`, as it does the yard's, but nothing reads it: the structures have no `COL_` twins, so that mesh walks through a standing wall.
- **The charge brings the facade down.** When the Plant objective's charge blows, the structure whose face is within 3 m of it takes a crater at its foot and then the cut: a ripple of small blasts along the foot to both ends of the face, a step apart, which cuts it from its footing. The footing goes with the crater, and for three seconds anything of the facade that is loose and still upright is set turning away from the charge, so it goes over instead of landing on its edge. The whole facade comes down into its yard in under a second, and leaves the yard open to the navmesh across its width. A crater alone left it standing as an arch, however hard the blast; a cut that only broke the footing loose left the footing and the wall above it standing on the facade's line as rubble (lessons doc). The checkpoint the objective moves to is pushed 11 m out of the rubble.
- **The breach charge.** The operator carries the Breacher loadout's two. Facing a breachable wall within 1.6 m of his chest, F held for a second sets one (the prompt says so). It burns three seconds, beeping faster, then cuts a door 1.6 m wide and 2.35 m tall through the wall from its foot and blows a small charge in it for the flash, the dust and the soot. The jambs and the lintel stand. Its blast hurts whoever is within 5 m, either side.
- **Noise.** A breach is heard 75 m off, a rifle 55, the depot charge 80. Within about a third of that a hostile goes alert; beyond it, he comes to look. A breach tips the sector to alerted on its own, as the depot alarm does, with the hunt sent to a point a metre out of the hole on the side it was set from, so whoever comes from the far side comes through. A collapse is heard by its mass (the heaviest landing each half second: 20 m, plus 12 m a tonne, up to 70), and tips the sector only through the hostiles it alarms.
- **Smoke** (decision 3). The operator carries two smoke grenades (G): one lands where the view does, up to 18 m off, and floods from the ground there. A hostile's line of sight that passes through more than 1.2 of density·metres of smoke (a little over a metre of the thickest) is blind.
- **Debris.** Every character's capsule, grown 6 cm, is watched (`watchHits`), the operator's again when his stance changes it. A hit does `momentum / 200` damage. A hostile it kills is a kill like any other: the debrief counts the dead. And it is a quiet one (decision 4): it raises nothing by itself, and only a hostile who saw him go comes to look. One it only hurts goes to look where it came from, instead of going alert as a round would make him.
- **Rounds** that strike a structure chip its chunk, the operator's and the hostiles' alike: three pop it loose, so cover wears down in a firefight.
- **Checkpoints.** Each completed objective saves every structure (`save()`, through JSON, as a save file would hold it) and the kit. A reload builds every structure afresh, restores it, and only then lets the old ones go, which keeps their shared effects; the navmesh stays and rebuilds where each one stands. Replaying from the debrief builds them as authored, with a full kit.

### What the probes hold

`pnpm probe` (tools/probes/README.md) runs six more, all passing, and the fifteen it had all still pass.

| Probe | What it holds |
| --- | --- |
| `a-breach-opens-a-way-through` | A breach set from the alley side cuts a door and leaves the frame (a door's worth of the 48 chunks gone, over a third still standing). The tiles round it rebuild, and the way from the street into the alley there drops from 43 m (round by the square passage) to under 14. A hostile who was on the street when it blew comes through the door. |
| `a-breach-raises-the-alert` | With nobody able to see the operator, the breach takes the quiet sector to alerted within two seconds; four or more hostiles come to look and the sector sweeps; the nearest gets to the hole. |
| `the-charge-brings-the-facade-down` | The Plant objective's charge, held until it blows, brings the facade down: under a fifth of its 300 chunks standing within six seconds. The depot's yard, out of the navmesh's reach before, is reachable over what is left. A hostile held in the yard a metre behind the facade while the fuse runs is killed by it. |
| `a-checkpoint-keeps-the-structures` | A checkpoint taken with the breach wall holed keeps it holed through a reload; a facade blown after the checkpoint stands again, whole, and stays up; the kit is as it was; the navmesh goes through the door and not into the depot. |
| `smoke-hides-the-operator` | A hostile two and a half metres from the operator sees him in clear air, does not once a cloud is between them, gains no awareness in three seconds there, and goes alert once it clears. |
| `the-breach-wall-reads-in-the-dark` | The work lamp lights the breach wall's street face: where a charge is set from the street the operator reads 0.5 or more on the visibility meter, and on the alley side of the standing wall 0.15 or less. |

`start-to-extraction` now also checks that Enter at the debrief stands the facade up again.

### What it costs

Counters measured the afternoon it was built; timings that evening on an idle machine, in alternating runs against `main`, run by run (tools/benchmarks/README.md has the table).

- **Load:** boot to ready 8.3 s against `main`'s 6.6 s, a first boot with the shader cache cold. Building the structures and the navmesh is 0.36–0.38 s of the 1.8 s; the rest is the warm-up compiling what destruction draws.
- **Standing:** 801 draws against 746 in `pnpm perf`'s window, 1,726,516 triangles against 1,702,278. Counted exactly 15 s in, the structures cost 18 draws in the main and shadow passes and the depot's yard 10; the destruction effects' warm-up particles account for the rest in the harness's early window. Settled, 12–16 s in, the frame costs 1.6 ms more CPU than `main`'s (13.3 against 12.1 ms), 1.4 of it render submission, and 0.24 ms more GPU. The 27 draws more are 0.4 ms of that submission. The structures' parked smoke sprites uploaded their whole buffers every frame with no smoke, about 0.36 ms more; the engine now uploads only what changed and stops drawing a parked sprite once it has been drawn, which also takes 4 draws out (797 in `pnpm perf`'s window). The breach wall's lamp, cage and brackets ride in the street's existing dressing meshes: 264 triangles more (1,726,772), no draws. The perf row: 67 fps, 14.02 ms CPU, 3.68 ms GPU, recorded before both.
- **Chunks:** 348 of the mission's budget of about 2,000.

### Left open

- **Idle cost.** The smoke's share is fixed (above). The shared effects' warm-up particles still live for seconds after load, and about half of the 1.4 ms of render submission the structures add standing is still unaccounted for. Both are the engine's.
- **Pickups.** Decision 1 lets missions place more breach charges; the street places none, and there is no pickup yet.
- **Smoke and the static level.** A cloud floods round its structure's chunks only. The street's static buildings are air to it, so a cloud by a static wall pours into it and through a thin one. Out in the street this matters little; in a room of static walls it would. The engine's smoke wants the level's static boxes as solid too.
- **A quiet kill, probed.** The facade probe shows debris killing a hostile, but with `ghost` on, so it cannot also show the sector staying quiet for want of a witness: a ghosted operator makes every alert hostile search at once (tools/probes/README.md). Nothing in the street puts a hostile where a structure falls on him in play, either: the facade falls into its empty yard. A catwalk or a lean-to over a beat would.
