#!/usr/bin/env node
/**
 * Generates the public AI-facing projections. None of these three files may be
 * hand-edited; every one of them is derived here so a stale page can never
 * become an LLM's authority. Workspace concept ownership is routed by
 * varity-engineering/architecture/CHANGE-IMPACT.md; the executable platform
 * and published MCP package remain the narrower contract owners.
 *
 *   public/llms.txt        compact page index     <- src/content/docs/** + public/mcp-schema.json
 *   public/llms-full.txt   full retrieval corpus  <- src/content/docs/** + contracts/ai-gateway.mirror.json
 *                                                   + contracts/credit-policy.mirror.json
 *   public/openapi.yaml    platform API contract  <- https://varity.app/api/openapi.json, pretty-printed
 *
 * public/openapi.yaml is its own mirror: `--refresh-mirror` writes it and only
 * `--check-live` notices a hand edit of it.
 *
 * `contracts/ai-gateway.mirror.json` holds what the docs print of the AI
 * Gateway's two public documents: https://ai.varity.app/v1/openapi.json
 * ("Varity AI Gateway API", a DIFFERENT document from the platform one, R41),
 * with a fingerprint of each of its parts, and the non-TEE rows of
 * https://ai.varity.app/v1/models. llms-full.txt renders the funding terms, the
 * capability field meanings and one line per model from it, so an LLM reading
 * the docs gets the live catalog instead of prose quantifiers ("most", "a
 * subset", a named cheapest model) that went stale within a week of being
 * written. Rates are derived from the live pricing endpoint and stamped with
 * their price-set version; `--check-live` (`npm run check:live`, run before a
 * docs release) fails when the live catalog moves, and PR CI stays hermetic.
 *
 * `contracts/credit-policy.mirror.json` holds `credit_policy` from
 * https://varity.app/api/pricing: plans, Free allowance, top-ups and the closed
 * billing codes. Pages render it through <CreditPolicy field=... /> and this
 * generator renders the same fields as text (src/lib/credit-policy.mjs). Until
 * the producer serves the field the file is a marked `pending_fixture`, which
 * `--refresh-mirror` keeps and `--check-live` accepts.
 *
 * Usage:
 *   node tools/generate-ai-gateway-artifacts.mjs                 # hermetic drift check (default)
 *   node tools/generate-ai-gateway-artifacts.mjs --update        # regenerate both llms files from checked-in sources
 *   node tools/generate-ai-gateway-artifacts.mjs --refresh-mirror  # fetch openapi.yaml and both mirrors, then --update
 *   node tools/generate-ai-gateway-artifacts.mjs --check-live    # drift check + prove the copies equal the live endpoints
 *
 * The default and `--update` paths are offline and deterministic; only
 * `--refresh-mirror` and `--check-live` touch the network.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDIT_POLICY_FIELDS, creditPolicyMarkdown } from '../src/lib/credit-policy.mjs';

const SITE = 'https://docs.varity.so';

const DOCS_DIR = 'src/content/docs';
const MCP_SCHEMA_PATH = 'public/mcp-schema.json';
const OPENAPI_PATH = 'public/openapi.yaml';
const AI_GATEWAY_MIRROR_PATH = 'contracts/ai-gateway.mirror.json';
const CREDIT_POLICY_MIRROR_PATH = 'contracts/credit-policy.mirror.json';

/** The live platform OpenAPI document that public/openapi.yaml mirrors. */
const CANONICAL_OPENAPI_URL = 'https://varity.app/api/openapi.json';
const PRICING_URL = 'https://varity.app/api/pricing';
const MCP_PACKAGE_URL = 'https://registry.npmjs.org/@varity-labs%2Fmcp/latest';
const AI_GATEWAY_OPENAPI_URL = 'https://ai.varity.app/v1/openapi.json';
const AI_GATEWAY_MODELS_URL = 'https://ai.varity.app/v1/models';

const GENERATED_ARTIFACTS = ['public/llms.txt', 'public/llms-full.txt'];

const HEADER_PREAMBLE =
  'Use these docs as the public Varity documentation context. Current MCP install command:';

function readText(path) {
  return readFileSync(path, 'utf8');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Walk `src/content/docs` for every content page, sorted by URL for stable output. */
function collectPageFiles(docsRoot) {
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const absolute = join(dir, name);
      if (statSync(absolute).isDirectory()) {
        walk(absolute);
      } else if (/\.mdx?$/.test(name)) {
        files.push(absolute);
      }
    }
  };
  walk(docsRoot);
  return files;
}

/** Minimal frontmatter parser: the docs frontmatter uses single-line scalar keys only. */
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const fields = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const pair = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (!pair) continue;
      let value = pair[2].trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      fields[pair[1]] = value;
    }
  }
  return { fields, body: match ? text.slice(match[0].length) : text };
}

/** `foo/index.mdx` -> `foo`, `index.mdx` -> ``, `foo/bar.mdx` -> `foo/bar`. */
function slugFor(absolute, docsRoot) {
  const rel = relative(docsRoot, absolute).split(sep).join('/').replace(/\.mdx?$/, '');
  if (rel === 'index') return '';
  return rel.endsWith('/index') ? rel.slice(0, -'/index'.length) : rel;
}

/** Names of the JSX components a page imports, so their tags can be unwrapped without touching prose. */
function importedComponentNames(body) {
  const names = new Set();
  for (const match of body.matchAll(/^import\s+(.+?)\s+from\s+['"][^'"]+['"];?\s*$/gm)) {
    const clause = match[1].trim();
    const named = /\{([^}]*)\}/.exec(clause);
    if (named) {
      for (const part of named[1].split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop().trim();
        if (/^[A-Z][A-Za-z0-9_]*$/.test(name)) names.add(name);
      }
    }
    const fallback = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim();
    if (/^[A-Z][A-Za-z0-9_]*$/.test(fallback)) names.add(fallback);
  }
  return names;
}

/**
 * Turn an MDX page into retrieval text: drop ESM imports and JSX component
 * wrappers/self-closing components, keep their children and all prose, code,
 * tables and links. A self-closing component with a text renderer (for
 * example `<CreditPolicy field="plans" />`) is replaced by that text instead.
 * Mirrors are left as relative links.
 */
function mdxToText(body, componentText) {
  let text = body.replace(/^import\s+.+?\s+from\s+['"][^'"]+['"];?[ \t]*$/gm, '');
  text = text.replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  for (const name of importedComponentNames(body)) {
    const tag = escapeRegExp(name);
    const render = componentText[name];
    if (render) {
      text = text.replace(new RegExp(`<${tag}\\b([^>]*)\\/>`, 'g'), (_, attrs) =>
        render(Object.fromEntries([...attrs.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))));
    }
    if (name === 'TabItem') {
      text = text.replace(/<TabItem\b[^>]*\blabel="([^"]+)"[^>]*>/g, '**$1:**\n');
    }
    text = text.replace(new RegExp(`<${tag}\\b[^>]*\\/>`, 'g'), '');
    text = text.replace(new RegExp(`<${tag}\\b[^>]*>`, 'g'), '');
    text = text.replace(new RegExp(`</${tag}\\s*>`, 'g'), '');
  }
  return text.replace(/^[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}

/** Ordered, deterministic page list derived entirely from the checked-in docs. */
function loadPages(root, creditPolicyMirror) {
  const docsRoot = join(root, DOCS_DIR);
  const componentText = { CreditPolicy: ({ field }) => creditPolicyMarkdown(creditPolicyMirror, field) };
  const pages = collectPageFiles(docsRoot).map((absolute) => {
    const { fields, body } = parseFrontmatter(readText(absolute));
    const slug = slugFor(absolute, docsRoot);
    return {
      slug,
      url: slug ? `${SITE}/${slug}/` : `${SITE}/`,
      title: fields.title || slug || 'Varity Docs',
      description: fields.description || '',
      body: mdxToText(body, componentText),
    };
  });
  return pages.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

/** Header shared by both LLM projections; executable MCP tools come from the installed server. */
function renderHeader(pages, schema) {
  const home = pages.find((page) => page.slug === '');
  const summary = home?.description || 'Predictable cloud hosting for supported apps.';
  const lines = [
    '# Varity Docs',
    '',
    `> ${summary}`,
    '',
    HEADER_PREAMBLE,
    '',
    '```bash',
    schema.server.install.claudeCode,
    '```',
    '',
    'MCP clients must discover executable tool definitions from the installed server\'s `tools/list` response. The Docs `/mcp-schema.json` artifact copies the named release\'s `tools/list`; it is not the wire contract.',
    '',
  ];
  return lines.join('\n');
}

function renderLlmsIndex(pages, schema) {
  const lines = pages.map(
    (page) => `- [${page.title}](${page.url}): ${page.description}`
  );
  return `${renderHeader(pages, schema)}\n\n## Pages\n\n${lines.join('\n')}\n`;
}

/**
 * The part of one /v1/models entry whose values the docs state: what modelLine
 * prints, then what only hand-written pages state (limits, compatibility and
 * index), and every price field except `observed_at`. Add a field here before a page states its value.
 */
const STATED_CAPABILITIES = ['input_modalities', 'output_modalities', 'chat_completions', 'tool_calls', 'streaming_tool_calls', 'max_tools',
  'max_images_per_message', 'privacy_routes', 'streaming', 'speech', 'transcription'];
export function projectModel({ id, privacy, context_window, max_completion_tokens, capabilities, customer_pricing }) {
  const { observed_at, ...pricing } = customer_pricing ?? {};
  const stated = Object.fromEntries(STATED_CAPABILITIES.map((field) => [field, capabilities?.[field]]));
  return { id, privacy, context_window, max_completion_tokens, capabilities: stated, customer_pricing: pricing };
}

/** The part of the AI Gateway contract that renderAiGatewayCatalog prints, and the managed rate that models.mdx states. */
function projectOpenApi(openapi) {
  const fields = openapi.components?.schemas?.Model?.properties?.capabilities?.properties ?? {};
  const mapValues = (object, project) => Object.fromEntries(Object.entries(object).map(([key, value]) => [key, project(value)]));
  return {
    info: { title: openapi.info?.title, version: openapi.info?.version },
    'x-varity-capability-matrix': openapi['x-varity-capability-matrix'],
    'x-varity-commercial-contract': { managed_rate: openapi['x-varity-commercial-contract']?.managed_rate },
    paths: mapValues(openapi.paths ?? {}, ({ parameters, ...operations }) => mapValues(operations, ({ summary }) => ({ summary }))),
    components: { schemas: { Model: { properties: { capabilities: {
      properties: mapValues(fields, ({ description, $ref }) => ({ description, $ref })) } } } } },
  };
}

// One short hash per path, component and top-level block. Pages also state request bounds, error
// codes and retention from the contract; the hash that moves names the part whose pages need a look.
function fingerprintOpenApi({ paths, components, ...blocks }) {
  const parts = { ...blocks };
  for (const [route, item] of Object.entries(paths ?? {})) parts[`paths.${route}`] = item;
  for (const [kind, items] of Object.entries(components ?? {})) {
    for (const [name, item] of Object.entries(items)) parts[`components.${kind}.${name}`] = item;
  }
  return Object.fromEntries(Object.entries(parts).map(([name, part]) =>
    [name, createHash('sha256').update(JSON.stringify(part)).digest('hex').slice(0, 16)]));
}

// The projection drops both copies of the routes and the confidential metadata.
// Check them first, including on rows that will not enter the static mirror.
function consistentRoutes({ privacy, privacy_routes: routes, capabilities, confidential }) {
  if (privacy !== 'tee' && confidential !== undefined) return false;
  const copy = capabilities.privacy_routes;
  for (const list of [routes, copy]) {
    if (list === undefined) continue;
    if (!Array.isArray(list) || new Set(list).size !== list.length) return false;
    if (!list.length) continue;
    if (list.some((route) => !['private', 'anonymized', 'tee'].includes(route) ||
        (route === 'tee') !== (privacy === 'tee'))) return false;
    if (!list.includes(privacy) || (privacy === 'anonymized' && list.includes('private'))) return false;
  }
  return routes === undefined || copy === undefined ||
    (routes.length === copy.length && routes.every((route) => copy.includes(route)));
}

export function renderAiGatewayMirror(openapi, models) {
  // Validate before excluding replica-local membership. A malformed privacy
  // class must never silently remove a published model or publish a TEE row.
  const ids = new Set();
  for (const model of models.data) {
    const id = model?.id;
    if (typeof id !== 'string' || !id.trim() || ids.has(id) ||
        !['private', 'anonymized', 'tee'].includes(model.privacy) ||
        (model.privacy === 'tee') !== id.endsWith('-confidential') ||
        model.capabilities?.privacy !== model.privacy || !consistentRoutes(model)) {
      throw new Error('invalid model identity or privacy in AI Gateway catalog');
    }
    ids.add(id);
  }
  const projected = models.data.filter(isStaticModel).map(projectModel).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!projected.length) throw new Error('refusing to mirror an empty static catalog');
  return `${JSON.stringify({ openapi: projectOpenApi(openapi), openapi_sha256: fingerprintOpenApi(openapi), models: projected }, null, 2)}\n`;
}

const isStaticModel = (model) => model.privacy !== 'tee' && !model.id.endsWith('-confidential');

const flag = (value) => (value === true ? 'yes' : value === false ? 'no' : 'unknown');

function modelLine(model) {
  const caps = model.capabilities;
  const price = model.customer_pricing;
  const rates = price.status !== 'configured'
    ? `price ${price.status}`
    : price.unit === 'per_video_quote'
    ? 'per_video_quote: POST /v1/videos/quote for the current price'
    : [`${price.currency} ${price.unit}`, `input ${price.input}`, `output ${price.output}`,
      `cached_input ${price.cached_input}`, ...(price.request === undefined ? [] : [`request ${price.request}`]),
      `(price set ${price.version})`].join(' ');
  return `- \`${model.id}\`: privacy ${model.privacy}; in ${caps.input_modalities.join(',')} -> out `
    + `${caps.output_modalities.join(',')}; chat ${flag(caps.chat_completions)}; tool_calls ${flag(caps.tool_calls)}; `
    + `streaming_tool_calls ${flag(caps.streaming_tool_calls)}; max_tools ${caps.max_tools ?? 'not known'}; `
    + `context ${model.context_window}; max completion ${model.max_completion_tokens}; ${rates}`;
}

/** The AI Gateway section of llms-full.txt, rendered only from the checked-in mirror. */
export function renderAiGatewayCatalog(mirror) {
  const fields = mirror.openapi.components?.schemas?.Model?.properties?.capabilities?.properties ?? {};
  const matrix = mirror.openapi['x-varity-capability-matrix'] ?? {};
  const models = mirror.models.filter(isStaticModel);
  const operations = Object.entries(mirror.openapi.paths ?? {}).flatMap(([route, ops]) => Object.entries(ops).map(([method, op]) => `- ${method.toUpperCase()} ${route}${op.summary ? `: ${op.summary}` : ''}`));
  return [
    '## AI Gateway live contract snapshot',
    '',
    `Source: ${AI_GATEWAY_OPENAPI_URL} (${mirror.openapi.info?.title} ${mirror.openapi.info?.version}) and ${AI_GATEWAY_MODELS_URL}, snapshotted in varity-docs ${AI_GATEWAY_MIRROR_PATH}. The live endpoints are authoritative; read them at runtime.`,
    '',
    '### Capability matrix (x-varity-capability-matrix)',
    '',
    ...Object.entries(matrix).map(([key, value]) => `- ${key}: ${value}`),
    '',
    '### Operations in the contract (paths)',
    '',
    ...operations,
    '',
    '### Catalog capability fields (components.schemas.Model.properties.capabilities)',
    '',
    ...Object.entries(fields).map(([name, spec]) => `- \`${name}\`: ${spec.description
      ?? (spec.$ref ? `see ${spec.$ref}` : 'no description in the contract')}`),
    '',
    `### Models (${models.length})`,
    '',
    `For confidential model IDs and current attestation details, consult the [live model catalog](${AI_GATEWAY_MODELS_URL}).`,
    '',
    ...models.map(modelLine),
  ].join('\n');
}

/**
 * Funding terms for AI Gateway and Varity Cloud alike: the credit policy
 * replaces the AI Gateway's own commercial-contract block as the funding owner.
 */
function renderCreditPolicy(mirror) {
  return [
    '## Billing policy snapshot',
    '',
    // Contract names stay in code spans so agents read them as identifiers, not prose.
    `Source: ${PRICING_URL} (field \`credit_policy\`), snapshotted in varity-docs \`${CREDIT_POLICY_MIRROR_PATH}\` `
      + `(status ${mirror.status}, version ${mirror.credit_policy.version}). The live endpoint is authoritative; read it at runtime.`,
    '',
    ...CREDIT_POLICY_FIELDS.flatMap((field) => [`### ${field}`, '', creditPolicyMarkdown(mirror, field), '']),
  ].join('\n').trimEnd();
}

function renderLlmsFull(pages, schema, aiGatewayMirror, creditPolicyMirror) {
  const sections = pages.map(
    (page) =>
      `## ${page.title}\n\nURL: ${page.url}\nDescription: ${page.description}\n\n${page.body}`
  );
  sections.push(renderCreditPolicy(creditPolicyMirror), renderAiGatewayCatalog(aiGatewayMirror));
  return `${renderHeader(pages, schema)}\n\n${sections.join('\n\n---\n\n')}\n`;
}

/** public/openapi.yaml is a deterministic pretty-print of the live platform document. */
async function fetchPlatformOpenApi(fetchImpl) {
  return `${JSON.stringify(await fetchJson(CANONICAL_OPENAPI_URL, fetchImpl), null, 2)}\n`;
}

/** Compute both llms files in memory from sources checked into `root`. */
export function generate(root) {
  const creditPolicyMirror = JSON.parse(readText(join(root, CREDIT_POLICY_MIRROR_PATH)));
  const pages = loadPages(root, creditPolicyMirror);
  const schema = JSON.parse(readText(join(root, MCP_SCHEMA_PATH)));
  const aiGatewayMirror = JSON.parse(readText(join(root, AI_GATEWAY_MIRROR_PATH)));
  return {
    'public/llms.txt': renderLlmsIndex(pages, schema),
    'public/llms-full.txt': renderLlmsFull(pages, schema, aiGatewayMirror, creditPolicyMirror),
  };
}

/** Hermetic drift check: each committed artifact must equal its checked-in source derivation. */
export function check(root) {
  const expected = generate(root);
  const errors = [];
  for (const [artifact, content] of Object.entries(expected)) {
    let actual;
    try {
      actual = readText(join(root, artifact));
    } catch {
      errors.push(`missing generated artifact: ${artifact}`);
      continue;
    }
    if (actual !== content) {
      errors.push(
        `stale generated artifact: ${artifact} (regenerate with: node tools/generate-ai-gateway-artifacts.mjs --update)`
      );
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Network check: prove each checked-in mirror still equals its live upstream.
 * Every check runs and reports on its own, so one stale or unreachable source
 * never hides drift in another (an MCP release-marker mismatch stays visible
 * while the AI Gateway mirror is stale).
 */
async function checkLive(root, fetchImpl = fetch) {
  const checks = [
    () => checkPlatformOpenApi(root, fetchImpl),
    () => checkAiGatewayMirror(root, fetchImpl),
    () => checkCreditPolicyMirror(root, fetchImpl),
    () => checkMcpReleaseMarker(root, fetchImpl),
  ];
  const errors = [];
  for (const run of checks) {
    try {
      errors.push(...(await run()));
    } catch (error) {
      errors.push(error.message);
    }
  }
  return errors;
}

async function checkPlatformOpenApi(root, fetchImpl) {
  if ((await fetchPlatformOpenApi(fetchImpl)) !== readText(join(root, OPENAPI_PATH))) {
    return [`${OPENAPI_PATH} is stale vs ${CANONICAL_OPENAPI_URL} (refresh with --refresh-mirror)`];
  }
  return [];
}

export async function checkAiGatewayMirror(root, fetchImpl) {
  const live = await fetchAiGatewayMirror(fetchImpl);
  const stored = readText(join(root, AI_GATEWAY_MIRROR_PATH));
  if (live === stored) return [];
  const [now, was] = [live, stored].map((text) => JSON.parse(text).openapi_sha256 ?? {});
  const moved = Object.keys({ ...was, ...now }).filter((part) => was[part] !== now[part]);
  return [`${AI_GATEWAY_MIRROR_PATH} is stale vs ${AI_GATEWAY_OPENAPI_URL} + ${AI_GATEWAY_MODELS_URL} `
    + `(refresh with --refresh-mirror; contract parts that moved: ${moved.join(', ') || 'none'})`];
}

async function checkCreditPolicyMirror(root, fetchImpl) {
  const creditPolicyLive = await fetchCreditPolicyMirror(fetchImpl);
  const creditPolicyStored = readText(join(root, CREDIT_POLICY_MIRROR_PATH));
  const pending = JSON.parse(creditPolicyStored).status === 'pending_fixture';
  if (creditPolicyLive === null ? !pending : creditPolicyLive !== creditPolicyStored) {
    return [`${CREDIT_POLICY_MIRROR_PATH} is stale vs ${PRICING_URL} credit_policy (refresh with --refresh-mirror)`];
  }
  return [];
}

async function checkMcpReleaseMarker(root, fetchImpl) {
  const publishedPackage = await fetchJson(MCP_PACKAGE_URL, fetchImpl);
  const mcpProjection = JSON.parse(readText(join(root, MCP_SCHEMA_PATH)));
  if (publishedPackage.version !== mcpProjection.server?.version) {
    return [
      `${MCP_SCHEMA_PATH} release marker is ${mcpProjection.server?.version || 'missing'}, but npm latest is ${publishedPackage.version}`,
    ];
  }
  return [];
}

function update(root) {
  const artifacts = generate(root);
  for (const [artifact, content] of Object.entries(artifacts)) {
    writeFileSync(join(root, artifact), content);
  }
  return Object.keys(artifacts);
}

async function fetchJson(url, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(url, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new Error(`could not reach ${url}: ${error.message}`);
  }
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return JSON.parse(await response.text());
}

/** The mirror file body the live AI Gateway would produce now. */
async function fetchAiGatewayMirror(fetchImpl) {
  const openapi = await fetchJson(AI_GATEWAY_OPENAPI_URL, fetchImpl);
  const models = await fetchJson(AI_GATEWAY_MODELS_URL, fetchImpl);
  if (!Array.isArray(models.data) || models.data.length === 0) {
    throw new Error(`${AI_GATEWAY_MODELS_URL} returned no models; refusing to mirror an empty catalog`);
  }
  return renderAiGatewayMirror(openapi, models);
}

/**
 * The credit-policy mirror body live pricing would produce now, or null while it
 * serves no readable credit_policy (absent, or null when the producer could not
 * read it) so an unreadable policy is never written into the mirror.
 */
export async function fetchCreditPolicyMirror(fetchImpl) {
  const pricing = await fetchJson(PRICING_URL, fetchImpl);
  if (pricing.credit_policy == null) return null;
  const mirror = { status: 'live', source: `${PRICING_URL} (field credit_policy)`, credit_policy: pricing.credit_policy };
  return `${JSON.stringify(mirror, null, 2)}\n`;
}

async function refreshMirror(root, fetchImpl = fetch) {
  // Everything is fetched before anything is written.
  const platformOpenApi = await fetchPlatformOpenApi(fetchImpl);
  const aiGatewayMirror = await fetchAiGatewayMirror(fetchImpl);
  const creditPolicyMirror = await fetchCreditPolicyMirror(fetchImpl);
  writeFileSync(join(root, OPENAPI_PATH), platformOpenApi);
  writeFileSync(join(root, AI_GATEWAY_MIRROR_PATH), aiGatewayMirror);
  if (creditPolicyMirror !== null) writeFileSync(join(root, CREDIT_POLICY_MIRROR_PATH), creditPolicyMirror);
}

function rootDir() {
  return fileURLToPath(new URL('..', import.meta.url));
}

async function main() {
  const root = rootDir();
  const args = new Set(process.argv.slice(2));

  if (args.has('--refresh-mirror')) {
    await refreshMirror(root);
    update(root);
    console.log(`refreshed ${OPENAPI_PATH} and the mirrors, and regenerated artifacts`);
    return;
  }

  if (args.has('--update')) {
    const written = update(root);
    console.log(`regenerated ${written.join(', ')}`);
    return;
  }

  const { ok, errors } = check(root);
  if (args.has('--check-live')) {
    errors.push(...(await checkLive(root)));
  }
  if (ok && errors.length === 0) {
    console.log(
      `PASS generated AI gateway artifacts match their sources (${GENERATED_ARTIFACTS.join(', ')})`
    );
    return;
  }
  console.error('FAIL generated AI gateway artifacts match their sources');
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}

const invokedDirectly =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedDirectly) {
  await main();
}
