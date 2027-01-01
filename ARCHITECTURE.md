# Varity Documentation Architecture

Status: current repository architecture
Last code-grounded audit: 2026-12-16

This document is the repository-level architecture layer for
`varity-docs`. The workspace-level system map owns cross-repository runtime
relationships. This file owns how public documentation and machine-readable
artifacts are authored, verified, and published.

## Context and responsibility

`varity-docs` is a static publishing surface. Developers and AI tools consume
content from `docs.varity.so`; maintainers author checked-in content and GitHub
Actions verifies each pull request targeting `master`.

Hosting: `docs.varity.so` is a CNAME to `varity-docs.pages.dev`, the
Cloudflare Pages project `varity-docs`. Cloudflare Pages builds and publishes
each push to `master` through its own Git integration, configured in the
Cloudflare dashboard (no preview deployments). Its build command is
`npm ci && npm run check && rm dist/_redirects` with output `dist`, read from
the Cloudflare API on 2026-12-16. No workflow in this repository deploys the
site.

The repository owns:

- public product documentation and navigation;
- the public OpenAPI projection;
- the public MCP tool-catalog projection;
- LLM-readable summary and full-context projections;
- static-site composition, metadata, redirects, and public assets;
- deterministic repository-local documentation verification.

It does not own shipped capability, pricing values, authentication, deployment
execution, durable state, the MCP implementation, or the public gateway
implementation.

```mermaid
flowchart LR
  A[Root product and positioning authorities]
  B[Gateway public interface source]
  C[MCP implementation source]
  H[Human maintainers]
  D[Checked-in docs and contract projections]
  V[Repository-local verification]
  S[Astro static build]
  P[docs.varity.so]
  U[Developers and AI tools]

  A --> D
  B --> D
  C --> D
  H --> D
  D --> V
  D --> S
  V --> S
  S --> P
  P --> U
```

The arrows from runtime repositories are semantic provenance, not runtime
calls. The built site does not depend on those repositories or their secrets.

## Modules and interfaces

| Module | Owner paths | What it does |
|---|---|---|
| Pages | `src/content/docs/`, `src/content.config.ts` | The Starlight content collection: every public documentation page and its frontmatter. |
| Site composition | `astro.config.mjs`, `src/components/`, `src/plugins/`, `src/styles/`, `src/assets/` | Navigation, Starlight overrides (Head, sidebar, title, content panel), shared page components, the table-scroll rehype plugin, theme and logo. |
| Legacy redirect pages | `src/pages/` | Three Astro pages that answer old paths (`/introduction/`, `/pricing/`, `/build/deploy/`) with a 301 to their current page. |
| Static files | `public/` (except the four generated or reference artifacts below) | `robots.txt`, favicon, Open Graph image and the IndexNow key file, copied into `dist/` unchanged; `_redirects` (404 fallback) is copied too, and the Cloudflare Pages build deletes it from `dist/` before publishing. |
| Machine-readable artifacts | `tools/generate-ai-gateway-artifacts.mjs`, `contracts/`, `public/openapi.yaml`, `public/mcp-schema.json`, `public/llms.txt`, `public/llms-full.txt`, `src/lib/credit-policy.mjs` | Generates the OpenAPI, LLM summary and LLM full-context files from checked-in pages and live-refreshed mirrors; described below. |
| Acquisition analytics | `src/lib/docs-analytics.mjs`, `src/components/DocsAnalytics.astro` | The Umami pageview and closed event set; described below. |
| Browser error reporting | `src/lib/betterstack-browser.mjs`, `src/components/BetterStackBrowser.astro` | The Better Stack browser error tag on `docs.varity.so` only; described below. |
| Verification | `tests/`, `package.json` scripts | `npm test` and `npm run check`; described below. |
| Agent and contributor docs | `AGENTS.md`, `CLAUDE.md`, `ANALYTICS.md`, `.github/ISSUE_TEMPLATE/` | Agent routing, the analytics contract and issue templates; text only, no build input. |
| CI | `.github/workflows/test-docs.yml`, `.github/dependabot.yml` | Runs `npm run check` on pull requests targeting `master` and on manual dispatch; `npm run check:live` compares the mirrors with their live owners before a docs release; weekly grouped Dependabot npm updates (one security PR, one version PR). |

### Human documentation module

- **Interface:** routable pages, frontmatter, links, examples, user-visible
  terminology, and navigation configured in `astro.config.mjs`.
- **Implementation:** `src/content/docs/`, `src/components/`, `src/styles/`,
  `src/assets/`, `src/content.config.ts`, and `astro.config.mjs`.
- **Seam:** Astro's content loader and static route generation.
- **Test surface:** Astro type checking/build, positioning checks, link review,
  and local browser verification.

### Machine-readable publication module

- **Interface:** stable public URLs `/openapi.yaml`, `/mcp-schema.json`,
  `/llms.txt`, and `/llms-full.txt`.
- **Implementation:** `tools/generate-ai-gateway-artifacts.mjs` generates
  `public/llms.txt` and `public/llms-full.txt` from the checked-in pages under
  `src/content/docs/` plus the MCP catalog machine-readable fields in
  `public/mcp-schema.json`. `public/openapi.yaml` is the pretty-printed live
  platform document and its own mirror. `llms-full.txt`
  also renders the AI Gateway capability matrix, operations, capability fields
  and one line per non-TEE model from `contracts/ai-gateway.mirror.json`. That
  mirror holds only what the docs state: the printed parts of
  `https://ai.varity.app/v1/openapi.json`, and per `/v1/models` row the privacy
  class, limits, all price fields and the capabilities whose values
  `llms-full.txt` or a hand-written page states (`STATED_CAPABILITIES` in the
  generator). Confidential rows are
  validated and left out, because their membership depends on fresh replica-local
  attestation; readers look them up in the live catalog. Pages also state request
  bounds, error codes and retention from the contract, so `openapi_sha256` in the
  mirror holds one hash per contract path, component and top-level block.
  `check:live` compares the whole mirror byte for byte. It reports every contract
  change, naming the parts that moved, and every change of a mirrored model field.
  It does not report a changed value of any other model capability, so a page that
  starts to state one adds it to `STATED_CAPABILITIES` in the same change.
  The corpus also renders the funding terms (plans, Free allowance, top-ups, closed
  billing codes) from `contracts/credit-policy.mirror.json` (`credit_policy` in
  `https://varity.app/api/pricing`). Pages render the same credit-policy fields
  through `src/components/CreditPolicy.astro`; both renderers share
  `src/lib/credit-policy.mjs`, so no page copies a credit-policy value. The
  mirror's status is `live`; the generator also accepts a `pending_fixture`
  mirror while the producer does not serve `credit_policy`.
  `--refresh-mirror` rewrites `public/openapi.yaml` from
  `https://varity.app/api/openapi.json`, the AI Gateway mirror from its two live
  endpoints, and the credit-policy one once live pricing serves `credit_policy`.
  `public/mcp-schema.json` is a checked-in safety-oriented documentation
  reference tied to the latest package actually published at the public npm
  registry, not an MCP wire-contract mirror and not an unreleased source-branch
  projection. MCP clients discover executable definitions from the installed
  server's `tools/list` response. Astro copies all four files into `dist/` without
  transformation.
- **Seam:** static public-file publication.
- **Test surface:** `tests/test-contract-artifacts.cjs` and the deterministic
  drift check `tests/test-generated-artifacts.mjs`, followed by the Astro build
  and `npm run test:built-contracts`.

None of the generated files is hand-edited. The drift check regenerates both
LLM files in memory from their checked-in sources and fails on any byte
difference, so a stale projection cannot become LLM authority. `--check-live`
additionally proves that `public/openapi.yaml` and the mirrors still equal their
live upstreams (the only check that notices a changed value in
`public/openapi.yaml`) and that the MCP reference's release
marker still names npm's published latest release. This network step belongs to
release verification, not the offline merge check.

### Verification module

- **Interface:** `npm test` for deterministic repository tests and
  `npm run check` for the complete merge check.
- **Implementation:** `tests/test-contract-artifacts.cjs`,
  `tests/test-positioning-static.cjs`,
  `tests/test-architecture-governance.cjs`, package scripts, and
  `.github/workflows/test-docs.yml`.
- **Seam:** process exit status in local development and GitHub Actions.
- **Test surface:** the same commands maintainers and CI run.

Live link and upstream-contract probes remain release evidence outside this
deterministic interface. They must consume the current route inventory and
claim owners rather than maintain a second page list, product definition, or
price book.

### Acquisition analytics module

- **Interface:** one sanitized native pageview plus the closed search-results,
  CTA, and Portal-handoff events documented in `ANALYTICS.md`.
- **Implementation:** `src/lib/docs-analytics.mjs`,
  `src/components/DocsAnalytics.astro`, and the global Head override.
- **Seam:** the Umami browser tracker after exact-host, Do Not Track, route,
  UTM, event, and property validation.
- **Test surface:** `tests/test-docs-analytics.cjs`, built HTML inspection, and
  localhost browser verification.

Umami owns Docs acquisition and browser behavior only. The module cannot write
accepted deployment, runtime-health, paying, or retained-deployment truth. Its
public website ID identifies the dedicated `docs.varity.so` website; no runtime
credential is present in this repository. Automatic pageviews are disabled so
the module can strip raw URL query, hash, and referrer fields before the single
manual pageview is sent. `ANALYTICS.md` owns the full privacy and report
taxonomy contract.

### Browser error reporting module

- **Interface:** one Better Stack browser error tag mounted once from the
  global Head override.
- **Implementation:** `src/lib/betterstack-browser.mjs` and
  `src/components/BetterStackBrowser.astro`.
- **Seam:** the `betterstack.net/b.js` loader, initialised only when the
  browser hostname is exactly `docs.varity.so`.
- **Test surface:** `tests/test-betterstack-browser.cjs` and built HTML
  inspection.

The tag reports uncaught browser errors on the published site to the dedicated
`docs.varity.so` error application. The application's public js tag token
(`js_tag_token` in the Errors API, distinct from its ingest token) is compiled
into every page like the Umami website ID; no runtime credential is present.
Local dev servers and preview hosts never initialise the tag, and it does not
identify users.

## Content and artifact provenance

| Published surface | Checked-in owner | Narrower authority to reconcile | Required verification |
|---|---|---|---|
| Human pages | `src/content/docs/` | Workspace manifest, positioning, pricing, security, and current public behavior | `npm run check` plus browser review when visual/navigation behavior changes |
| OpenAPI | `public/openapi.yaml` (generated) | Live `https://varity.app/api/openapi.json`, the gateway-owned public platform interface | `check:live` before a docs release, JSON/OpenAPI structure, internal references, unique operation IDs, API-reference link, build copy |
| MCP safety reference | `public/mcp-schema.json` | Installed published package `tools/list` response owns the executable contract; this reference may narrow prose that overclaims lifecycle guarantees | Release-identity drift, JSON/schema structure, tool-count/name uniqueness, reference-page links, build copy |
| LLM summary | `public/llms.txt` (generated) | `src/content/docs/` and `public/mcp-schema.json` | Generated-artifact drift check, required identity/artifact links, no placeholder content, build copy |
| LLM full context | `public/llms-full.txt` (generated) | `src/content/docs/`, `contracts/ai-gateway.mirror.json` (refreshed from live `https://ai.varity.app/v1/openapi.json` + `/v1/models`) and `contracts/credit-policy.mirror.json` (refreshed from live `https://varity.app/api/pricing` `credit_policy`) | Generated-artifact drift check, every mirrored model id and credit-policy field present, no superseded funding fee, no page copying a billing code or the credit rate, required identity/artifact links, nontrivial full-content size, `check:live` before a docs release, build copy |
| Redirects and static assets | `public/` | Current hosting behavior and brand assets | Redirect invariant, Astro build, visual review where applicable |

The contract projections are public documentation artifacts. They must not
contain infrastructure credentials, private provider details, internal
orchestration logic, customer data, or claims that exceed the shipped product.

## Build and publication flow

```text
source content + components + public artifacts
  -> npm test
     -> architecture governance
     -> contract projection conformance
     -> generated-artifact drift check
     -> positioning guardrails
  -> npm run lint
  -> npm run build
  -> dist/
  -> verify unchanged built contract copies
```

That is `npm run check`. CI runs it, and the Cloudflare Pages build runs it
again before it publishes `dist/`, so a failing check stops the release.

`dist/`, `.astro/`, and `node_modules/` are generated and never authoritative.
The repository CI uses only `contents: read`, checks out no private repository,
and requires no production credential.

## Failure semantics

- A malformed or internally inconsistent contract projection fails `npm test`.
- A generated artifact that no longer matches its checked-in source fails
  `npm test` until it is regenerated with
  `node tools/generate-ai-gateway-artifacts.mjs --update`.
- A high-severity public terminology violation fails `npm test`.
- A missing `AGENTS.md`, `ARCHITECTURE.md` or `CLAUDE.md` fails `npm test`.
- An Astro type or rendering error fails lint/build.
- External-link availability is not a deterministic merge assertion. Verify
  relevant external links during review or a separately governed scheduled
  check.
- A green static build does not prove that product claims match live behavior.
  The author must reconcile the narrower product authority before editing.

## Change navigation

| Change | Inspect and update together |
|---|---|
| Public deployment field or route | Gateway interface, OpenAPI, API reference, affected guides, MCP/CLI/portal consumers outside this repo |
| MCP tool name or input/output contract | MCP implementation, MCP catalog, MCP reference, LLM artifacts |
| Supported capability | Workspace manifest and gate evidence first, then affected pages and LLM artifacts |
| Pricing language | Root pricing/positioning authority, affected pages and LLM artifacts; never hardcode live values |
| Page or information architecture | Page source, `astro.config.mjs`, links, metadata, sitemap behavior, local responsive review |
| Publishing topology or artifact provenance | This file, CI/workflows, and a workspace ADR when load-bearing |

## Security and privacy

- The static site holds no runtime secret and repository CI has no private
  checkout token.
- The analytics tracker is exact-host fenced, respects Do Not Track, and fails
  closed on unknown routes, events, properties, Portal links, and UTM values.
  It never reads search input text or sends raw URL query, hash, or referrer
  fields.
- The browser error tag is exact-host fenced, drops browser-extension frames,
  and never identifies users. Uncaught errors leave the browser only from the
  published `docs.varity.so` host.
- All content in this public repository must be safe for public disclosure.
- Examples use environment-variable names and non-secret sample values only.
- Public interface documentation must stay provider-neutral and must not expose
  proprietary orchestration logic.
- Security incidents and sensitive reports follow `SECURITY.md`, not public
  issues or documentation pages.
