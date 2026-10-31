# tools/benchmarks

Frame-time regression. Runs each entry in `tests/perf/manifest.json` in **real time** (not the fixed clock — GPU timestamps only resolve properly in a running loop), samples the engine's own stats four times a second, and compares medians against this machine's baseline.

```bash
pnpm perf                        # compare, exit 1 on a regression
pnpm perf --record               # write this machine's baseline from a fresh run
pnpm perf --record --filter=mission   # add or refresh one entry, leaving the rest alone
pnpm perf --seconds=8            # longer sample window (default 4)
pnpm perf --passes=1             # one pass per scene instead of the default two
```

## Best of two passes

Each scene runs twice by default and the better pass counts, metric by metric. Contention only ever makes a number worse — another process taking the GPU for a moment cannot make a frame render faster — so the best observed pass is the honest estimate of what the machine can do, and one unlucky pass no longer fails the suite. Draw calls and triangles take the *worst* of the two instead: those are deterministic, so a difference between passes is real.

This matters more than it sounds. Two consecutive runs of the old single-pass suite on a busy machine flagged completely different scenes — bootstrap, entities and physics the first time, streaming and lights the second — while nothing in the engine had changed at all. A suite that cries wolf gets ignored, and then it is worth nothing when it is right.

## The current baseline's provenance

`desktop-pn02eil-win32-nvidia-lovelace.json` was recorded on a quiet machine on 2026-09-07. Later that day it read red on `cpuMs` for **every** entry, including scenes nothing had touched (bootstrap +23% on CPU with its `gpuMs` and its 165 fps back at baseline exactly): a machine with forty-six Chrome processes and seven gigabytes resident, not an engine that got slower.

**2026-10-23, after six weeks idle:** with the GPU at 10% and nothing else running, the unchanged baseline compared **green across all nine entries**. September's red was the machine, and the baseline needed no re-recording for that.

The mission's row was then updated, **counters only**. It had been recorded before a day of draw-call work, at 1053 draws against the 721 the scene actually made, so a regression of up to 330 draws would have passed unnoticed. Milestone 10 added the broker and a demolition rig (six emitters, three lights, a satchel) and taught the particle system to skip idle emitters, leaving the mission at **718 draws and 1,244,595 triangles**, the values now in the file. Its timing metrics were deliberately left at the September quiet recording. That day another session was driving the same GPU (Unreal, often at 90%+ with the CPU at 40–60%), so re-recording timings would have baked contention in. Instead, the change was proven against HEAD with alternating A/B runs, each taken only in a quiet window and kept only if the GPU stayed quiet throughout (`cpuMs`, median of the run):

| Run | HEAD (b9f9730) | Milestone 10 |
| --- | --- | --- |
| 1 | 16.89 ms, 721 draws | 16.07 ms, 718 draws |
| 2 | 16.42 ms | 16.28 ms |
| 3 | 16.23 ms | 16.52 ms |

Both columns sit about 3.5 ms above that morning's quiet 12.9 ms, which is the CPU load, not the code. Re-record the timings on an idle machine before trusting an absolute comparison against them.

**Later the same day, the second lanes:** the level pass added a west service alley with back blocks, plus a stair and catwalk overwatch: 32 more draws and 462,307 more triangles, past the counter tolerance by design. So the mission row was re-recorded, timings included, from one `--record --filter=mission` run. The GPU stayed under 35% throughout. The row read 15.23 ms CPU, 13.45 ms render, 750 draws and 1,706,902 triangles, until the freeze fix below re-recorded it. Before recording, the change was A/B'd against HEAD (7213218) with the GPU at 0–9%:

| | CPU (median) | Render | Draws | Render per draw |
| --- | --- | --- | --- | --- |
| HEAD, two runs | 15.35, 15.46 ms | 13.71 ms | 716–718 | 19.1 µs |
| Second lanes, two runs | 16.36, 17.17 ms | 14.44 ms | 748–750 | 19.3 µs |

The cost per draw is the same, so the difference is the alley's content plus about 0.3 ms of new gameplay (mantle, the broker's retreat, the moon-shadow ray), not the engine. The other eight entries keep the September recording (the file's `recordedAt` is the last record of any entry). Run on both trees in the same window that afternoon, they agreed to within 0.1 ms, while both read 15–30% over September. Other apps were busy on the machine then (Chrome, Edge, ChatGPT, Docker), so `pnpm perf` read red on code that had not changed.

**The mission entry used to measure a freeze.** For 2–3 s just after `ready` the mission froze, on an idle GPU as well as a loaded one, and HEAD did too: one long animation frame with no long task inside. The harness settles for only 1.5 s, and the snapshot's `fps` and `cpuMs` are 60-frame rolling averages. When the freeze landed in the sampling window, the mission read 7–15 fps and 23–77 ms on code that runs at 60 fps once settled. When it landed beside the window, the run read clean, and samples taken during the freeze carried stale GPU times. So every earlier mission row, September's included, was read through it to some degree.

The freeze was the GPU process compiling the particle emitters' update kernels on their first dispatch (gap 17 in `docs/design/milestone-10-gaps.md`). Once it was fixed, the row was recorded again from one clean run: 61.7 fps, 15.16 ms CPU, 13.46 ms render, 3.80 ms GPU, 746 draws and 1,702,278 triangles. The draws are now steady at 746 rather than 746–750, because idle emitters stay hidden from the first frame. GPU time is the number that moved: 3.3–3.4 ms on the unfixed tree, 3.8–4.2 ms with the fix, in alternating harness runs. Measured 8 s after `ready`, both trees spend the same on the GPU (4.60–4.70 ms, particle compute 0.07 ms), so the harness now sees frames that render instead of a freeze. If the mission reads below 50 fps again, look for a long animation frame after `ready` before believing it.

**The destruction slice's rows (2026-10-30).** `slice-yard` is `apps/slice` standing: three Blender-authored destructible buildings (1,342 chunks) on one strain worker, five bots on a tiled navmesh. `slice-collapse` is the same with the probe's barrage on the sim clock: the tower's ground storey at 2 s, four rockets into the depot at 3 s, three into the shed at 4 s. The harness settles 1.5 s and samples 4 s, so the window holds all three buildings coming down. They were recorded from one `--record --filter=slice` run: the yard at 116 fps, 6.55 ms CPU, 0.80 ms GPU, 156 draws and 139,563 triangles; the collapse at 88 fps, 10.67 ms CPU, 0.92 ms GPU, 186 draws and 283,643 triangles. A run just before read 123 and 89 fps. `cpuMs - renderMs` is about 0.7 ms standing and 5 ms through the collapse: debris, hinges, strain bookkeeping and navmesh tiles. The rolling averages hide single long frames; `pnpm --filter @spark/slice probe` measures those. Re-recorded the same evening, once a world's structures shared one set of effects (22 particle emitters instead of 66): the yard 151 fps, 4.75 ms CPU, 100 draws, 97,643 triangles; the collapse 120 fps, 8.38 ms CPU, 124 draws. The GPU reading moved for another reason: the code the first rows were recorded from read 1.29 ms when measured again, against the 0.80 recorded, so that 0.80 was a quiet moment, not the code. Re-recorded again on 2026-10-31 when chunks took their building's surface (the yard's depot in brick, tower in concrete, shed in painted metal): each building draws its finished faces as a second group, so 9 more draws standing (3 buildings in 3 passes, 109) and 5 more coming down (129). CPU and GPU time did not rise. That evening `pnpm perf` read the collapse red on triangles, 245,723 against 231,803 (+6%), and three alternating runs each of `main` and the street's branch read 235,723–242,843 and 242,843–245,723, with 133 draws on all of them: a collapse in real time is not the same collapse twice, and its triangles (loose chunks, gravel) move with it. It reads red on both trees, and the row was left as it was.

**The mission's row, the street's destruction (2026-10-31): counters only.** The street gained two destructible structures (the depot's facade, 300 chunks, and the breach wall, 48: `docs/design/destruction-in-missions.md`), and the depot's yard behind the facade, five static boxes where the end wall was. The row went from 746 draws and 1,702,278 triangles to **801 and 1,726,516**, the same on every run, past the draw tolerance by design, so those two values were written into the row by hand. Counted exactly on the fixed clock (one frame rendered with and without each part, main and shadow passes), 15 s into the mission the structures cost 18 draws: their chunk meshes 10 (one draw per surface: the facade's brick, concrete and base, the breach wall's brick and base) and their smoke sprites 8, which are drawn whether or not there is smoke. The yard's boxes cost 10. The world's shared destruction effects cost nothing once idle, but their warm-up particles are still alive in the harness's window (1.5–5.5 s after `ready`): 88 draws at 0.5 s, 16 at 5 s, none at 15 s. That is part of the 55. The parked smoke sprites and the effects' warm-up are both the engine's to trim.

The timings were not re-recorded that afternoon. Another application held the GPU at 48–78% the whole afternoon (`Discovery.exe`, an Unreal build), and alternating runs of `main` (f1f48c5, from a worktree) and the branch in that window measured each tree at whatever the machine allowed: `main` 17.56 then 30.53 ms CPU, the branch 30.96 then 33.93 ms; GPU time 2.14 and 2.17 ms against 2.21 and 2.30. One run of the branch read 18.64 ms against the row's 15.16. Nothing can be told apart at that noise but the GPU's tenth of a millisecond.

**Its timings, on an idle machine (2026-10-31, evening).** With the GPU back at 0%, `main` and the branch were run alternately, ten runs of each, every run in a fresh browser (so boot to ready is a first boot, shader cache cold), with the harness's window (1.5 s settled, 4 s sampled) and a later one, 12–16 s after `ready`, when the destruction effects' warm-up particles are gone. Same-tree runs still spread by up to a quarter, so only the 14 runs that began with the GPU at 1% or less are counted, and the difference is taken run by run, over the six pairs where both were quiet:

| Medians | `main` (7 runs) | Branch (7 runs) | Branch − `main` (6 pairs) |
| --- | --- | --- | --- |
| Boot to ready | 6.6 s | 8.3 s | +1.8 s |
| CPU, harness window | 12.58 ms | 14.47 ms | +2.3 ms |
| Render, harness window | 11.22 ms | 12.81 ms | +2.0 ms |
| GPU, harness window | 3.25 ms | 3.69 ms | +0.36 ms |
| Draws, harness window | 746 | 801 | +55 |
| CPU, 12–16 s | 12.12 ms | 13.32 ms | +1.6 ms |
| Render, 12–16 s | 10.83 ms | 11.89 ms | +1.4 ms |
| GPU, 12–16 s | 3.46 ms | 3.62 ms | +0.24 ms |
| Draws, 12–16 s | 720 | 747 | +27 |

Nearly all of it is render submission, and the 27 draws at the scene's average 15 µs a draw explain only 0.4 ms of the settled 1.4. Part of the rest was the structures' smoke. Each structure parks two smoke sprites (smoke and gas), each drawing one invisible sprite under the street so the warm-up compiles its shader, and each sprite's three instance buffers, sized for four full clouds (12,215 sprites, 244,320 bytes), were flagged for upload every frame, smoke or none: 977 KB a frame for the street's two structures. A first estimate put that at 0.6 ms (four windows with the sprites hidden against everything shown, in one run), but hostiles walked in and out of view through it, the frame's draws swinging between 741 and 821, and that swing alone moves render by a millisecond. Measured in a still scene (below), it was 0.36 ms. Where the other half-millisecond or so goes is not known; the A/B's pairs spread from 0 to 1.9 ms, as wide as it.

The row was then recorded from one `--record --filter=mission` run, taken after 30 s with nothing on the GPU, with every other process's GPU use logged through it (`nvidia-smi pmon`: a mean of 1.2%, one second in 30 at 10% or more): **67.2 fps, 14.02 ms CPU, 12.37 ms render, 3.68 ms GPU**, 801 draws and 1,726,516 triangles, inside the quiet branch runs' range (CPU 13.97–17.23 ms). The whole suite, run just before, compared every timing in every row green, so the machine was the one the other rows were recorded on. The 15.16 ms the row held before was `main`'s code on a slower day: `main` read 12.58 ms here.

**The smoke's idle cost, fixed (2026-10-31, later).** The engine's smoke now uploads only the slots that changed (`updateRanges`: the alphas and shades of the sprites in use, the positions of those that moved) and nothing while a kind has no cloud, and a parked sprite stops drawing once the renderer has drawn it once, so the warm-up still compiles it and the first grenade compiles nothing. Measured in one page on the fixed build, with every hostile dead and the operator held at one spot and view so the frame's draws stood still (794 and 790), windows of the old behaviour (the parked sprites drawn and their buffers uploaded whole every frame) against the new, alternating over twelve cycles: 0.36 ms more render submission and 0.36 ms more CPU with the old (medians; 9 cycles of 12 the same way), GPU no different. The fix takes 4 draws out of the mission's frame, not the 8 the exact count above gave the sprites: `pnpm perf` reads 797 draws and 1,726,508 triangles against 801 and 1,726,516. A separate-boot A/B of the two builds that evening could not see the 0.36 ms: other processes held the GPU at 4–15% and the paired differences spread over ±2 ms. The row's counters were written in by hand and its timings left at the quiet recording above, which now overstate the code by about a third of a millisecond, safe for a regression gate.

**The breach wall's lamp (2026-10-31, later).** The breach wall became concrete block under a caged work lamp so it reads in the dark (`docs/design/destruction-in-missions.md`). The lamp, its cage and its brackets join meshes the street already draws (the dressing batches), so draws stay at 797 and triangles go from 1,726,508 to 1,726,772, written into the row by hand. Its point light is one more local light for the clustered lighting to cull per screen tile. Timings were not measured: the machine was loaded that hour (a counters run read 51 ms CPU).

## Baselines are per machine

Results land in `tests/perf/baselines/<hostname>-<platform>-<gpu>.json`, so two machines never fight over one file, and a run on an unknown machine records rather than fails. `--record` **merges**: recording one entry keeps every other entry that run did not measure.

## What counts as a regression

| Metric | Tolerance |
| --- | --- |
| `cpuMs`, `renderMs`, `gpuMs`, `frameMs` | +10%, **and** at least +0.35 ms |
| `drawCalls`, `triangles` | +5% |

The absolute floor on the time metrics exists because a percentage is meaningless below the harness's own noise. The cheap scenes measure 1–2 ms of GPU time, where a machine that happens to be busy moves the median by ±0.2 ms — 20%, and nothing to do with the code. Draw calls and triangles are exact and deterministic, so they have no floor: if those move, something really changed.

If a run reports a regression you believe is noise, re-run it on an idle machine before touching the baseline. Re-recording to make a red suite green throws away the only signal the suite has.

## The manifest

Each entry is `{ scene, backend, preset }`, plus an optional `app` (default `benchmark`). The showcase carries `{ "app": "showcase", "scene": "mission", ... }` — one vite server per app is started on demand, so the game is measured next to the engine's scenes rather than only being measured by hand.

## When everything regresses at once

A code change makes one thing slower. A machine change makes everything slower together — a display switching refresh rate, another process on the GPU, a laptop on battery, a hot room. When three quarters of the compared entries regress in the same run, the suite says so in as many words instead of printing a wall of findings that share one cause, and tells you to check the machine before touching the baseline.

The tell is `frameMs`. Every benchmark scene finishes its work in 2–6 ms and then waits to present, so `frameMs` measures whatever paces presentation, not the engine. **Headless Chromium paces rAF at about 126 Hz** (`docs/rendering/effect-costs.md` records the same ceiling), which is why every scene in a run lands on the same 7.9 ms. A baseline holding 6.1 ms across the board was recorded under a pacing that no longer applies — it is not evidence that the engine got slower, and re-recording is the fix for it, not investigation.

Because of that, `frameMs` is only reported when `cpuMs`, `renderMs` or `gpuMs` moved as well. The showcase mission, at 14 ms of CPU, is the one entry doing enough work to be measuring itself rather than the ceiling.

## What is worth trusting on a busy machine

`drawCalls` and `triangles` are exact — trust them completely. `cpuMs`, `renderMs` and `gpuMs` are medians of a few seconds and move with whatever else the machine is doing: over one session the showcase mission measured 66, 64, 71 and 57 fps on identical code. If a change matters at the couple-of-millisecond level, alternate A/B/A/B runs rather than believing one reading, and prefer a deterministic counter as the headline number when you have one.

## Reading the numbers

`cpuMs` is the whole frame on the CPU and `renderMs` is the part of it spent submitting draws, so `cpuMs - renderMs` is roughly what the game's systems cost. A scene where `renderMs` dominates and `gpuMs` is small is bound by draw submission — more draw calls, not heavier ones. That is the showcase mission: about 720 draws, 11–14 ms of submission and 2–3 ms of GPU (2026-10-23).
