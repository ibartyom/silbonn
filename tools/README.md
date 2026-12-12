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
```

All of them print machine-readable JSON or short prose and exit non-zero on a
type error. `jsdom` and `tsx` are dev-only dependencies.
