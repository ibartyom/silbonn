# Headless self-check tools

Deterministic (no browser, no WebGL) audits that run against the real game
modules through `jsdom`. They exist to catch the failures that are hard to see
by eye: unreachable rooms, sealed stairs, inter-floor physics conflicts and
NPCs that cannot path across a floor.

```bash
npx tsx tools/harness.mts        # 15 worlds: entrances, rooms, stairs (0 issues expected)
npx tsx tools/sim-stairs.mts      # a KBR agent receives "ascend" and must reach floor 2
npx tsx tools/sim-nav.mts         # cross-floor path timing + buffer stability
npx tsx tools/sim-false-surrender.mts  # false surrender -> backup pistol burst = fight
npx tsx tools/sim-floors.mts      # floor surfaces, ramp heights, open wells
npx tsx tools/sim-windows.mts     # glass shatters, portal nav, vault end point
npx tsx tools/sim-seams.mts       # no duplicated/coplanar walls, clear stair wells
npx tsx tools/sim-squad.mts       # wedge formation, circular defence, breach pins
npx tsx tools/sim-window-assault.mts  # squad enters floor 1 through a broken pane
npx tsx tools/sim-escort.mts      # field agent leads hostages out, never under fire
npx tsx tools/sim-suppress.mts    # near misses pin criminals, wreck their aim
npx tsx tools/sim-joints.mts      # no joint snaps, every pose still converges
npx tsx tools/sim-target.mts      # a surrendered/dead target never crashes the AI
npx tsx tools/sim-freeze.mts      # subtitle bursts under load: no hang, no NaN
npx tsx tools/sim-wounds.mts      # plate decay, grazes, head lethality, downed fire
npx tsx tools/sim-boot.mts        # squad composition, crate roll, shatter, rig tick
npx tsx tools/sim-frame.mts       # 1800 real game-loop frames: no NaN, no wedge
```

`npm run audit` chains the fifteen that must stay green on every change; the
navigation and false-surrender sims are extra diagnostics.

All of them print machine-readable JSON or short prose and exit non-zero on a
type error. `jsdom` and `tsx` are dev-only dependencies.
