# varity-docs — agent entrypoint

Workflow, gates, merge and release: `varity-ops/agents/CANON.md` §0 and §8 (not
restated here). Concept owners: `engineering:architecture/CHANGE-IMPACT.md`. Map:
[ARCHITECTURE.md](ARCHITECTURE.md) (interfaces and artifact provenance).
Cross-repository decisions: `engineering:docs/adr/`; topology:
`engineering:architecture/likec4/`; repository ids: `engineering:repos.yaml`.

## What this repository owns

The public documentation at `docs.varity.so`: a static Astro/Starlight surface,
not a control-plane runtime. Never edit backend, portal, CLI or MCP code from here.

## Rules specific to this repository

- Current code, deployed behavior and live responses own shipped capability; docs
  project that truth. `engineering:POSITIONING.md` owns product language;
  `engineering:PRICING.md` routes mutable values; unknown values stay unknown.
- `src/content/docs/` owns human-facing pages. `public/openapi.yaml`,
  `public/mcp-schema.json`, `public/llms.txt` and `public/llms-full.txt` are
  checked-in contract projections: update every affected one in the same PR.
- Never expose providers, credentials, infrastructure mechanics, private
  orchestration or unshipped features in public prose.
- Visual or navigation changes: inspect `http://localhost:4321` at 1440x900,
  768x900 and 390x844.
- Update `ARCHITECTURE.md` in the same PR when modules, interfaces, provenance
  or publication topology change. No gate status, live version literals or
  release evidence in architecture files.
- Do not restore the retired cross-repository PROPAGATION workflow; CI is
  unprivileged and checks only this checkout.

## Checks (CI runs these)

`npm ci && npm run check` is this repository's required CI check. `npm run check:live`
(live links and contracts) is release evidence, not a substitute for it.
