#!/usr/bin/env node
// Drift gate for the generated AI-facing artifacts. A stale public/llms.txt or
// public/llms-full.txt must never reach main: this regenerates each from its
// checked-in source in memory and fails on any byte difference. Workspace concept ownership is routed by
// varity-engineering/architecture/CHANGE-IMPACT.md. Regenerate with:
//   node tools/generate-ai-gateway-artifacts.mjs --update
//
// Check name: generated AI gateway artifacts match their sources
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createMarkdownProcessor } from '@astrojs/markdown-remark';
import { check, checkAiGatewayMirror, fetchCreditPolicyMirror, projectModel, renderAiGatewayCatalog, renderAiGatewayMirror } from '../tools/generate-ai-gateway-artifacts.mjs';
import { CREDIT_POLICY_FIELDS, creditPolicyMarkdown, creditPolicyField } from '../src/lib/credit-policy.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
// A page naming a field the renderer lacks throws inside generation; report it
// and keep running, so every later assertion still names its own failure.
let ok = false;
let errors;
try {
  ({ ok, errors } = check(root));
} catch (error) {
  errors = [`generating artifacts failed: ${error.message}`];
}

// llms-full.txt must carry the live AI Gateway catalog, not prose about it:
// before 2026-09-24 it named 9 of 183 model ids and none of the funding terms,
// so an LLM answering from it quoted a stale "cheapest model" and no fee.
const mirror = JSON.parse(readFileSync(new URL('../contracts/ai-gateway.mirror.json', import.meta.url), 'utf8'));
const full = readFileSync(new URL('../public/llms-full.txt', import.meta.url), 'utf8');

const platform = JSON.parse(readFileSync(new URL('../public/openapi.yaml', import.meta.url), 'utf8'));
const homepage = readFileSync(new URL('../src/components/DocsHome.astro', import.meta.url), 'utf8');
if (platform.paths?.['/deployments/{deployment_id}/domain']?.put
    && /custom domains[^.!?]*\bnot shipped\b/i.test(homepage)) {
  errors.push('homepage must not mark supported custom domains as not shipped');
}

// A page may contain horizontal rules of its own.
const retrievalSections = full.split(/\n\n---\n\n(?=## [^\n]+\n\nURL: )/);
for (const [slug, heading, nextStep] of [
  ['ai-tools/mcp-server-spec', 'Hosted MCP', '`tools/list`'],
  ['guides/deploy-from-ai-ide', 'Remote MCP connectors', '](/ai-tools/mcp-server-spec/#hosted-mcp)'],
]) {
  const source = readFileSync(new URL(`../src/content/docs/${slug}.mdx`, import.meta.url), 'utf8');
  const retrieval = retrievalSections
    .find((section) => section.includes(`\nURL: https://docs.varity.so/${slug}/\n`)) ?? '';
  for (const [label, body] of [['page', source], ['retrieval', retrieval]]) {
    const hosted = body.split(/^## /m).find((section) => section.startsWith(`${heading}\n`)) ?? '';
    if (!/https:\/\/mcp\.varity\.so\/(?=[\s)*`]|$)/.test(hosted)) {
      errors.push(`${slug} ${label} hosted setup is missing the connector URL`);
    }
    for (const required of ['https://mcp.varity.so/.well-known/oauth-protected-resource',
      '`401`', 'https://varity.app', '`deploy`', nextStep]) {
      if (!hosted.includes(required)) errors.push(`${slug} ${label} hosted setup is missing ${required}`);
    }
    if (/No hosted MCP endpoint|mcp\.varity\.so[^.\n]*\bis retired\b/i.test(body)) {
      errors.push(`${slug} ${label} describes the live hosted MCP endpoint as retired`);
    }
  }
}

for (const [slug, heading] of [['installation', 'Option 1: MCP Server'], ['quickstart', 'Path 3: Build from scratch with AI tools']]) {
  const route = `getting-started/${slug}`;
  const source = readFileSync(new URL(`../src/content/docs/${route}.mdx`, import.meta.url), 'utf8');
  const retrieval = retrievalSections
    .find((section) => section.includes(`\nURL: https://docs.varity.so/${route}/\n`)) ?? '';
  for (const [label, body] of [['page', source], ['retrieval', retrieval]]) {
    const local = (body.split(/^## /m).find((section) => section.startsWith(heading)) ?? '').replace(/\s+/g, ' ');
    if (!/absolute (?:project )?path.*archive upload.*private copy.*`UPLOAD_UNAVAILABLE`.*Chat and Build/.test(local)) {
      errors.push(`${slug} ${label} must describe the local private-copy path and its upload fallback`);
    }
    if (!local.includes('`source: "upload"`')) errors.push(`${slug} ${label} must select upload mode`);
    if (!local.includes('Publish project source to GitHub only if you choose to make it public.') ||
        /push the project to GitHub first|GitHub is required|must (?:push|publish).*? to GitHub/i.test(local)) {
      errors.push(`${slug} ${label} must keep GitHub publication optional for folder deploys`);
    }
  }
}

const agentTutorial = retrievalSections
  .find((section) => section.includes('\nURL: https://docs.varity.so/tutorials/deploy-ai-agent/\n')) ?? '';
if (!/\*\*CLI:\*\*[\s\S]*varitykit app deploy[\s\S]*\*\*MCP \(AI coding tools\):\*\*[\s\S]*varity_deploy_template/.test(agentTutorial)) {
  errors.push('the deploy-ai-agent retrieval section must label the CLI and MCP examples');
}
if (/^[ \t]+$/m.test(full)) errors.push('llms-full.txt contains whitespace-only lines');

// The prose and its retrieval copy must not deny operations the published
// inference contract serves, and the two copies must stay identical. Every
// endpoint key the page publishes appears exactly once per copy and each one
// agrees with the API mirror, so neither table can drift by addition, omission
// or a flipped status. Account routes the page collapses into prose, and
// `GET /v1/inference/*` (which endpoints.mdx owns per route), are out of scope.
// Normalize parameter names, not endpoint meaning.
const COMPATIBILITY_URL = 'https://docs.varity.so/ai-gateway/compatibility/';
const compatibility = readFileSync(new URL('../src/content/docs/ai-gateway/compatibility.mdx', import.meta.url), 'utf8');
const normalizePath = (path) => path.replace(/\/\{[^}/\n]+\}/g, '/{}');
// The final page of llms-full.txt ends without the separator.
const compatibilityCorpus = full.split('\n\n---\n\n').map((section, index, sections) =>
  index < sections.length - 1 ? `${section}\n\n---\n\n` : section)
  .find((section) => section.includes(`\nURL: ${COMPATIBILITY_URL}\n`)) ?? '';
const endpointRows = (body) => [...body.matchAll(/^\|\s*`(GET|POST|DELETE) ([^`]+)`\s*\|([^|]+)\|/gm)]
  .map(([, method, path, status]) => ({ key: `${method} ${normalizePath(path)}`, status }));
const endpoints = [['compatibility page', compatibility], ['compatibility retrieval', compatibilityCorpus]];
if (!compatibilityCorpus) errors.push('compatibility retrieval corpus resolves to an empty section');
const pageKeys = [...new Set(endpointRows(compatibility).map((row) => row.key))];
const corpusKeys = [...new Set(endpointRows(compatibilityCorpus).map((row) => row.key))];
const endpointGuide = readFileSync(new URL('../src/content/docs/ai-gateway/endpoints.mdx', import.meta.url), 'utf8');
const endpointCorpus = retrievalSections.find((section) =>
  section.includes('\nURL: https://docs.varity.so/ai-gateway/endpoints/\n')) ?? '';
const createGuide = endpointGuide.split('### `POST /v1/videos`')[1]?.split('\n##')[0].replace(/\s+/g, ' ') ?? '';
if (!/same `Idempotency-Key`[^.]*identical[^.]*same job/i.test(createGuide) ||
    !/different body[^.]*409 duplicate_request/i.test(createGuide)) {
  errors.push('video creation must distinguish identical retries from changed bodies under the same key');
}
if (!/409 video_consent_required[^.]*nothing was queued or charged/i.test(createGuide) ||
    !/read `consent.policy_text`.*only if you agree[^.]*every[^.]*`consents`[^.]*`true`[^.]*new `Idempotency-Key`/i.test(createGuide)) {
  errors.push('video consent must explain the refusal, policy review, acknowledgements and new key');
}
const contentGuide = normalizePath(endpointGuide).split('### `GET /v1/videos/{}/content`')[1]?.split('\n##')[0] ?? '';
if (!/explicit\s+deletion[^.]*404 video_not_found/i.test(contentGuide) ||
    !/completed[^.]*expir[^.]*410 video_expired/i.test(contentGuide)) {
  errors.push('video downloads must distinguish explicit deletion (404 video_not_found) from expired completed media (410 video_expired)');
}
const billingGuide = readFileSync(new URL('../src/content/docs/ai-gateway/billing-and-keys.mdx', import.meta.url), 'utf8');
for (const [label, body] of [['billing', billingGuide], ['endpoints', endpointGuide]]) {
  if (!/generation[^.]*times out[^.]*release[^.]*hold/i.test(body) ||
      !/expir[^.]*not refund/i.test(body)) {
    errors.push(`${label} must distinguish a generation timeout from expiry after settlement`);
  }
}
const limitsGuide = readFileSync(new URL('../src/content/docs/ai-gateway/limits.mdx', import.meta.url), 'utf8');
const videoLimits = limitsGuide.split('## Video Jobs\n')[1]?.split('\n##')[0] ?? '';
if (!/separate[^.]*chat/i.test(videoLimits) || !videoLimits.includes('429 concurrency_limit_exceeded')) {
  errors.push('video concurrency must be separate from chat and document the 429 refusal');
}
if (!/per (?:API |inference )?key/i.test(videoLimits) ||
    !videoLimits.includes('429 rate_limit_exceeded') || !videoLimits.includes('Retry-After')) {
  errors.push('video reads must document per-key pacing and Retry-After on 429');
}
const videoOperations = Object.entries(mirror.openapi.paths)
  .filter(([path]) => /^\/v1\/videos(?:\/|$)/.test(path))
  .flatMap(([path, item]) => Object.keys(item)
    .filter((method) => /^(get|post|put|patch|delete|head|options|trace)$/.test(method))
    .map((method) => `${method.toUpperCase()} ${normalizePath(path)}`)).sort();
if (videoOperations.length !== 5) errors.push('review video coverage: expected five contracted operations');
for (const operation of videoOperations.filter((key) => key !== 'POST /v1/videos')) {
  if (!normalizePath(videoLimits).includes(`\`${operation}\``)) {
    errors.push(`video pacing must cover ${operation}`);
  }
}
for (const [label, source] of [...endpoints, ['endpoint guide', endpointGuide], ['endpoint retrieval', endpointCorpus]]) {
  const operations = [...source.matchAll(/^(?:\|\s*|### )`([A-Z]+ \/v1\/videos(?:\/[^`\n]*)?)`/gm)]
    .map(([, key]) => normalizePath(key)).sort();
  if (operations.join('\n') !== videoOperations.join('\n')) {
    errors.push(`${label} must match the video contract: ${videoOperations.join(', ')}`);
  }
  const body = normalizePath(source);
  const quote = body.split('`POST /v1/videos/quote`')[1]?.trimStart().split(/\n\n|\n\|/)[0] ?? '';
  const create = body.split('`POST /v1/videos`')[1]?.trimStart().split(/\n\n|\n\|/)[0] ?? '';
  if (!/no job/i.test(quote) || !/no hold/i.test(quote) || !/no charge/i.test(quote) ||
      !/re-quotes/i.test(create) || !/hold/i.test(create)) {
    errors.push(`${label} must distinguish a free video quote from the hold at creation`);
  }
  const deletion = body.split('`DELETE /v1/videos/{}`')[1]?.trimStart().split(/\n\n|\n\|/)[0] ?? '';
  if (!/completed or failed/i.test(deletion) || !/not cancel/i.test(deletion) || !deletion.includes('409 video_not_ready')) {
    errors.push(`${label} must distinguish video deletion from cancellation`);
  }
}
if (!mirror.openapi.paths['/v1/billing/transactions'] && /`(?:GET \/v1\/billing)?\/transactions`/.test(full)) {
  errors.push('billing and limits must not advertise uncontracted transactions');
}
for (const key of pageKeys.filter((key) => !corpusKeys.includes(key))) {
  errors.push(`compatibility retrieval is missing the status row for ${key}`);
}
for (const key of corpusKeys.filter((key) => !pageKeys.includes(key))) {
  errors.push(`compatibility retrieval carries the status row for ${key} the page lacks`);
}
for (const [label, body] of endpoints) {
  const rows = endpointRows(body);
  for (const key of new Set(rows.map((row) => row.key))) {
    const matches = rows.filter((row) => row.key === key);
    if (matches.length !== 1) errors.push(`${label} must carry exactly one status row for ${key} (found ${matches.length})`);
    const [method, path] = key.split(' ');
    const contractPath = Object.keys(mirror.openapi?.paths ?? {})
      .find((candidate) => normalizePath(candidate) === path);
    if (!contractPath) {
      // The mirror holds only served operations; a row it lacks may still be
      // published, but only to say the route is not implemented.
      if (!path.includes('*') && /^\s*\*\*Supported\.\*\*/.test(matches[0].status)) {
        errors.push(`${label} publishes ${key} as supported, but the AI Gateway contract does not serve it`);
      }
    } else if (!(method.toLowerCase() in mirror.openapi.paths[contractPath])) {
      errors.push(`${label} publishes ${key}, but the contract serves no ${method} there`);
    } else if (!/^\s*\*\*Supported\.\*\*/.test(matches[0].status)) {
      errors.push(`${label} must mark served ${key} as supported`);
    }
  }
}
const modelsGuidance = readFileSync(new URL('../src/content/docs/ai-gateway/models.mdx', import.meta.url), 'utf8');
if (/There is no per-model retrieval route|GET \/v1\/models\/\{id\}` returns `404`/.test(modelsGuidance)) {
  errors.push('model selection guidance must not deny the served model-detail route');
}
for (const [label, body] of endpoints) {
  for (const field of ['store: true', 'previous_response_id', 'background: true']) {
    if (!body.includes(`\`${field}\``)) errors.push(`${label} must disclose the stateless Responses refusal for ${field}`);
  }
}
for (const [label, body] of endpoints) {
  for (const [code, status] of [
    ['confidential_feature_unsupported', 400],
    ['confidential_attestation_unbound', 502],
    ['confidential_attestation_unavailable', 503],
  ]) {
    if (!body.includes(`| \`${code}\` | \`${status}\` |`)) {
      errors.push(`${label} must document ${status} ${code}`);
    }
  }
}
// A delimiting split keeps the `## Responses` heading before the first separator,
// so both checks below can actually fail on a stale copy.
for (const [label, body] of endpoints) {
  if (body.includes('the Assistants and Responses APIs')) {
    errors.push(`${label} still lists Responses among the unimplemented APIs`);
  }
  if (!/^## Responses$/m.test(body)) {
    errors.push(`${label} must carry the stateless Responses section`);
  }
}

// Readers recovering or updating an app must be able to reach the canonical
// storage guidance, including its migration/durability limits, from both the
// human pages and the retrieval corpus. Resolve real Astro headings and links;
// the wording and heading names may change without changing this contract.
const storageUrl = 'https://docs.varity.so/deploy/databases/';
const updateWorkflows = ['env-variables', 'rollback', 'deploy-your-app']
  .map((slug) => `https://docs.varity.so/deploy/${slug}/`);
const markdown = await createMarkdownProcessor({ syntaxHighlight: false });
const renderPages = async (pages) => new Map(await Promise.all([...pages].map(async ([url, body]) =>
  [url, await markdown.render(body)])));
const corpusPages = (text) => new Map(text.split('\n\n---\n\n').flatMap((section) => {
  const page = /^## [^\n]+\n\nURL: (\S+)\nDescription:[^\n]*\n\n([\s\S]*)$/.exec(section);
  return page && [storageUrl, ...updateWorkflows].includes(page[1]) ? [[page[1], page[2]]] : [];
}));
const sourcePages = new Map([storageUrl, ...updateWorkflows].map((url) => [url,
  readFileSync(new URL(`../src/content/docs${new URL(url).pathname.slice(0, -1)}.mdx`, import.meta.url), 'utf8')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, ''),
]));
const sourceRendered = await renderPages(sourcePages);
const retrievalPages = corpusPages(full);
const retrievalRendered = await renderPages(retrievalPages);
const guidanceLinks = (page, pageUrl) => [...(page?.code ?? '').matchAll(/href="([^"]+)"/g)]
  .map((match) => new URL(match[1], pageUrl))
  .filter((url) => `${url.origin}${url.pathname}` === storageUrl && url.hash);
const navigationErrors = (sources, retrieval) => {
  const failures = [];
  for (const url of updateWorkflows) {
    const sourceLinks = guidanceLinks(sources.get(url), url);
    const retrievalLinks = guidanceLinks(retrieval.get(url), url);
    if (!sourceLinks.length) failures.push(`${url} has no link to persistent-storage update guidance`);
    for (const target of sourceLinks) {
      const slug = decodeURIComponent(target.hash.slice(1));
      for (const [label, pages] of [['source', sources], ['llms-full.txt', retrieval]]) {
        if (!pages.get(storageUrl)?.metadata.headings.some((heading) => heading.slug === slug)) {
          failures.push(`${label} cannot resolve ${target.href} from ${url}`);
        }
      }
      if (!retrievalLinks.some((link) => link.href === target.href)) {
        failures.push(`llms-full.txt omits the guidance link from ${url}`);
      }
    }
  }
  return failures;
};
const navigation = navigationErrors(sourceRendered, retrievalRendered);
errors.push(...navigation);
if (!navigation.length) {
  const brokenHeading = new Map(sourcePages);
  brokenHeading.set(storageUrl, sourcePages.get(storageUrl).replace(/^#{1,6}[ \t].*$/gm, ''));
  const absentPage = new Map(retrievalPages);
  absentPage.delete(storageUrl);
  const absentProjection = new Map(retrievalPages);
  absentProjection.set(updateWorkflows[0], retrievalPages.get(updateWorkflows[0])
    .replace(/\[([^\]]+)\]\(\/deploy\/databases\/#[^)]+\)/g, '$1'));
  // A fragment-only link stays on its containing workflow page. It must not
  // be mistaken for a link to the database guidance in either publication.
  const fragmentOnlySource = new Map(sourcePages);
  const fragmentOnlyProjection = new Map(retrievalPages);
  for (const pages of [fragmentOnlySource, fragmentOnlyProjection]) {
    pages.set(updateWorkflows[1], pages.get(updateWorkflows[1])
      .replace(/\]\(\/deploy\/databases\/(#[^)]+)\)/g, ']($1)'));
  }
  for (const [label, sources, retrieval] of [
    ['missing source target heading', await renderPages(brokenHeading), retrievalRendered],
    ['missing retrieval target page', sourceRendered, await renderPages(absentPage)],
    ['missing retrieval guidance link', sourceRendered, await renderPages(absentProjection)],
    ['fragment-only source guidance link', await renderPages(fragmentOnlySource), retrievalRendered],
    ['fragment-only retrieval guidance link', sourceRendered, await renderPages(fragmentOnlyProjection)],
  ]) {
    if (!navigationErrors(sources, retrieval).length) errors.push(`storage guidance navigation must reject ${label}`);
  }
}
if (mirror.openapi?.info?.title !== 'Varity AI Gateway API') {
  errors.push('contracts/ai-gateway.mirror.json does not hold the AI Gateway contract (R41: mirror only the document it names)');
}
if (!Array.isArray(mirror.models) || mirror.models.length === 0) {
  errors.push('contracts/ai-gateway.mirror.json holds no models');
}
const catalogSnapshot = full.split('\n## AI Gateway live contract snapshot\n')[1] ?? '';
{
  // A live row: the mirror's own row plus the privacy copy that validation reads.
  const mirrored = mirror.models.find((m) => m.privacy === 'private');
  const standard = { ...mirrored, capabilities: { ...mirrored.capabilities, privacy: 'private' } };
  const tee = { ...standard, id: 'a-confidential', privacy: 'tee', privacy_routes: ['tee'],
    capabilities: { ...standard.capabilities, privacy: 'tee', privacy_routes: ['tee'] } };
  const snapshot = (...data) => renderAiGatewayMirror(mirror.openapi, { data });
  const expected = snapshot(standard);
  if (mirror.models.some((m) => m.privacy === 'tee') ||
      snapshot(standard, tee) !== expected || snapshot({ ...tee, id: 'b-confidential' }, standard) !== expected) {
    errors.push('replica-local TEE membership must not enter the static mirror');
  }
  for (const change of [{ id: 'other' }, { privacy: 'anonymized',
    capabilities: { ...standard.capabilities, privacy: 'anonymized', privacy_routes: ['anonymized'] } },
    { context_window: -1 }, { max_completion_tokens: -1 },
    { capabilities: { ...standard.capabilities, privacy_routes: ['private', 'anonymized'] } },
    ...['input_modalities', 'output_modalities', 'chat_completions', 'tool_calls', 'streaming_tool_calls', 'max_tools',
      // Stated by hand-written pages (limits, compatibility, index), not by llms-full.txt's model lines.
      'max_images_per_message', 'streaming', 'speech', 'transcription']
      .map((field) => ({ capabilities: { ...standard.capabilities, [field]: 'changed' } })),
    ...['status', 'unit', 'currency', 'input', 'output', 'cached_input', 'request', 'version']
      .map((field) => ({ customer_pricing: { ...standard.customer_pricing, [field]: 'changed' } }))]) {
    if (snapshot({ ...standard, ...change }) === expected) errors.push(`published model drift must change the mirror: ${JSON.stringify(change).slice(-80)}`);
  }
  if (snapshot({ ...standard, capabilities: { ...standard.capabilities, seed: 'changed' } }) !== expected) {
    errors.push('a capability that no page prints must not enter the mirror');
  }
  // Pages also state request bounds and retention from the contract, so a change
  // anywhere in it must show in the mirror, under the name of the part that moved.
  const contract = { info: { title: 't', version: 'v' }, 'x-varity-data-handling': { retention_days: 30 },
    paths: { '/v1/embeddings': { post: { summary: 's', requestBody: { maxItems: 2048 } } } },
    components: { schemas: { Key: { maxLength: 80 } } } };
  const fingerprints = (change) => {
    const live = structuredClone(contract);
    change(live);
    return JSON.parse(renderAiGatewayMirror(live, { data: [standard] })).openapi_sha256 ?? {};
  };
  const before = fingerprints(() => {});
  for (const [part, change] of [
    ['x-varity-data-handling', (live) => { live['x-varity-data-handling'].retention_days = 31; }],
    ['paths./v1/embeddings', (live) => { live.paths['/v1/embeddings'].post.requestBody.maxItems = 1; }],
    ['components.schemas.Key', (live) => { live.components.schemas.Key.maxLength = 81; }],
  ]) {
    const after = fingerprints(change);
    const moved = Object.keys(after).filter((name) => after[name] !== before[name]);
    if (moved.join() !== part) errors.push(`contract drift in ${part} must move exactly its fingerprint (moved: ${moved.join() || 'none'})`);
  }
  // The live check names the parts that moved, so a reader knows which pages to reread.
  const dir = mkdtempSync(join(tmpdir(), 'docs-mirror-'));
  try {
    mkdirSync(join(dir, 'contracts'));
    writeFileSync(join(dir, 'contracts/ai-gateway.mirror.json'), renderAiGatewayMirror(contract, { data: [standard] }));
    const report = async (live, row) => (await checkAiGatewayMirror(dir, async (url) =>
      new Response(JSON.stringify(String(url).endsWith('/models') ? { data: [row] } : live)))).join();
    const keyMoved = { ...contract, components: { schemas: { Key: { maxLength: 81 } } } };
    if (await report(contract, standard) !== '') errors.push('an equal AI Gateway mirror must not be reported');
    if (!(await report(keyMoved, standard)).includes('contract parts that moved: components.schemas.Key)')) errors.push('the live check must name the contract part that moved');
    if (!(await report(contract, { ...standard, context_window: -1 })).includes('contract parts that moved: none)')) errors.push('the live check must say when only models moved');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const rows of [[tee], [standard, { ...tee, id: '' }], [standard, { ...tee, privacy: 'unknown' }],
    [standard, { ...tee, privacy: 'private' }], [standard, tee, tee],
    [{ ...standard, confidential: { modes: ['tee'] } }],
    [{ ...standard, privacy_routes: ['tee'] }],
    [{ ...standard, capabilities: { ...standard.capabilities, privacy_routes: ['private', 'tee'] } }],
    [{ ...standard, privacy_routes: [], capabilities: { ...standard.capabilities, privacy_routes: ['private'] } }],
    [standard, { ...tee, privacy_routes: ['private'], capabilities: { ...tee.capabilities, privacy_routes: ['private'] } }]]) {
    try {
      snapshot(...rows);
      errors.push('invalid or empty static catalog accepted');
    } catch (error) {
      if (!/catalog/.test(error.message)) throw error;
    }
  }
  snapshot({ ...standard, privacy_routes: [], capabilities: { ...standard.capabilities, privacy_routes: [] } });
  if (renderAiGatewayCatalog({ openapi: mirror.openapi, models: [standard, tee] }) !==
      renderAiGatewayCatalog({ openapi: mirror.openapi, models: [standard] })) {
    errors.push('injected confidential row reached the published catalog');
  }
}
const videoLines = catalogSnapshot.split('\n').filter((line) => line.includes('per_video_quote'));
const quotedModels = mirror.models.filter((model) => model.privacy !== 'tee' && model.customer_pricing.unit === 'per_video_quote');
if (!quotedModels.length || videoLines.length !== quotedModels.length ||
    videoLines.some((line) => !line.includes('POST /v1/videos/quote') || /\b(?:input|output|cached_input|request) \d/.test(line))) {
  errors.push('per_video_quote entries must direct readers to POST /v1/videos/quote instead of numeric rates');
}
if (!catalogSnapshot.includes('[live model catalog](https://ai.varity.app/v1/models)')) {
  errors.push('the catalog snapshot must link to the live model catalog for confidential models');
}
for (const model of mirror.models ?? []) {
  const published = catalogSnapshot.includes(`\n- \`${model.id}\`: `);
  if (model.privacy === 'tee' && published) errors.push(`catalog snapshot publishes TEE model ${model.id} without fresh attestation`);
  if (model.privacy !== 'tee' && !published) errors.push(`catalog snapshot is missing model ${model.id}`);
}
// Funding terms come from credit_policy, rendered from its mirror into both the
// pages (<CreditPolicy field=... />) and llms-full.txt; the AI Gateway's old
// commercial-contract block must not reappear as a second, conflicting owner.
const creditPolicy = JSON.parse(readFileSync(new URL('../contracts/credit-policy.mirror.json', import.meta.url), 'utf8'));
for (const field of CREDIT_POLICY_FIELDS) {
  const rendered = creditPolicyMarkdown(creditPolicy, field);
  if (!full.includes(rendered)) errors.push(`llms-full.txt is missing credit policy field ${field}`);
  if (/\bcredits?\b/i.test(rendered.replace(/`[^`]*`/g, ''))) errors.push(`credit policy field ${field} renders credits; render USD`);
}
if (full.includes('funding_service_fee_percent')) errors.push('llms-full.txt renders the superseded AI Gateway funding fee');
const failsClosed = (mutate, label) => {
  const broken = structuredClone(creditPolicy);
  mutate(broken.credit_policy);
  try {
    for (const field of CREDIT_POLICY_FIELDS) creditPolicyField(broken, field);
    errors.push(`credit policy rendering must fail closed on ${label}`);
  } catch { /* expected */ }
};
failsClosed((p) => { p.errorCodes.push('new_billing_code'); }, 'a billing code without a meaning');
failsClosed((p) => { p.errorCodes.pop(); }, 'a meaning whose code left the contract');
failsClosed((p) => { delete p.free.dailyAiCredits; }, 'a missing field');
failsClosed((p) => { p.free.promoCategories.push('new_category'); }, 'an unnamed spend category');
failsClosed((p) => { delete p.static.freeSites; }, 'a missing free static-site allowance');
if (!CREDIT_POLICY_FIELDS.includes('free-static-sites')) errors.push('credit policy must render the free static-site allowance (free-static-sites)');
else if (creditPolicyField({ credit_policy: { ...creditPolicy.credit_policy, static: { freeSites: 3 } } }, 'free-static-sites') !== '3 static sites') errors.push('free-static-sites must render "3 static sites" for freeSites 3');
// An absent or unreadable (null) live credit_policy must never be mirrored.
for (const body of [{}, { credit_policy: null }]) {
  const fakeFetch = async () => new Response(JSON.stringify(body), { status: 200 });
  if ((await fetchCreditPolicyMirror(fakeFetch)) !== null) {
    errors.push(`fetchCreditPolicyMirror must return null for ${JSON.stringify(body)}`);
  }
}
// The API key percentage is stated on one page, ai-gateway/models.mdx#pricing,
// and must equal the mirrored managed rate; every other page links there.
const rate = /^provider_cost_times_(\d+)_(\d+)$/.exec(mirror.openapi?.['x-varity-commercial-contract']?.managed_rate ?? '');
if (!rate) errors.push('contracts/ai-gateway.mirror.json managed_rate is not provider_cost_times_<multiplier>');
const percent = rate ? Math.round((Number(`${rate[1]}.${rate[2]}`) - 1) * 100) : null;
const RATE_OWNER = 'ai-gateway/models.mdx';
// Pages name fields; they never copy the code list.
const docsDir = new URL('../src/content/docs/', import.meta.url);
for (const page of readdirSync(docsDir, { recursive: true }).filter((name) => /\.mdx?$/.test(name))) {
  const source = readFileSync(new URL(page, docsDir), 'utf8');
  for (const code of creditPolicy.credit_policy.errorCodes) {
    if (source.includes(code)) errors.push(`${page} copies billing code ${code}; use <CreditPolicy field="billing-codes" /> or link /api/errors/#capacity-and-billing`);
  }
  // Founder 2026-10-19: customers see USD only, never credits. Code literals
  // (`insufficient_credits`, `/api/credits`) are interface names and stay.
  const prose = source.replace(/`[^`]*`/g, '').replace(/credit card/gi, '');
  const word = /\bcredits?\b/i.exec(prose);
  if (word) errors.push(`${page} says "${word[0]}" to customers; state the amount in USD`);
  const stated = [...source.matchAll(/cost plus (\d+)%/g)].map((m) => Number(m[1]));
  if (page.replaceAll('\\', '/') !== RATE_OWNER) {
    if (stated.length) errors.push(`${page} states the API key percentage; link /ai-gateway/models/#pricing instead`);
  } else if (stated.length !== 1 || stated[0] !== percent) {
    errors.push(`${RATE_OWNER} must state the API key rate once as "cost plus ${percent}%" (found ${JSON.stringify(stated)})`);
  }
}
// Only the API key rate (provider cost plus a published percentage) is public.
// Chat/Build economics must never reach a public file, even when a producer
// leaks them: on 2026-10-18 the gateway served credit_policy.aiPricing
// .chatBuildDivisor and the mirror republished it. Any of these in a mirror
// or a published artifact fails the check, so --refresh-mirror cannot ship it.
const leak = /chat[-_ ]?build\.v\d|chatBuild|aiPricing|divisor|markup|margin|contribution/i;
for (const dir of ['contracts', 'public']) {
  for (const name of readdirSync(new URL(`../${dir}/`, import.meta.url))) {
    if (!/\.(json|ya?ml|txt)$/.test(name)) continue;
    const match = readFileSync(new URL(`../${dir}/${name}`, import.meta.url), 'utf8').match(leak);
    if (match) errors.push(`${dir}/${name} exposes internal Chat/Build economics ("${match[0]}")`);
  }
}
// Per-replica health and timestamps must never enter the mirror, or
// check:live would fail on every read instead of on a real catalog change.
const volatile = /"(availability|refreshed_at|evidence|observed_at)":/;
if (volatile.test(JSON.stringify(mirror.models))) errors.push('contracts/ai-gateway.mirror.json models carry volatile fields');
const projected = projectModel({ id: 'm', privacy: 'private', context_window: 1, max_completion_tokens: 1,
  capabilities: { tool_calls: true, availability: {}, refreshed_at: 'x', evidence: {} },
  customer_pricing: { status: 'configured', version: 'v', observed_at: 'x' }, availability: {}, refreshed_at: 'x' });
if (volatile.test(JSON.stringify(projected)) || projected.capabilities.tool_calls !== true
    || projected.customer_pricing.version !== 'v') {
  errors.push('projectModel must keep the printed fields and drop the volatile ones');
}
// --check-live reports every drift, not only the first: a stale AI Gateway
// mirror must not hide an MCP release-marker mismatch behind it. The public
// entry point runs with a stubbed fetch: the credit policy matches its mirror,
// the AI Gateway is unreachable, and npm names another version. The platform
// OpenAPI matches public/openapi.yaml in the first run and differs in the second,
// because only this check notices a hand edit of that file.
for (const [platformChange, expectedErrors] of [[{}, 2], [{ openapi: 'changed' }, 3]]) {
  const stubFetch = `
    import { readFileSync } from 'node:fs';
    const stored = (path) => readFileSync(new URL(path, ${JSON.stringify(new URL('../', import.meta.url).href)}), 'utf8');
    const json = (body) => new Response(body, { status: 200 });
    globalThis.fetch = async (url) => {
      url = String(url);
      if (url === 'https://varity.app/api/openapi.json') return json(JSON.stringify({ ...JSON.parse(stored('public/openapi.yaml')), ...${JSON.stringify(platformChange)} }));
      if (url.startsWith('https://ai.varity.app/')) throw new Error('unreachable in test');
      if (url === 'https://varity.app/api/pricing') return json(JSON.stringify({ credit_policy: JSON.parse(stored('contracts/credit-policy.mirror.json')).credit_policy }));
      if (url.startsWith('https://registry.npmjs.org/')) return json(JSON.stringify({ version: '0.0.0-live-check-test' }));
      throw new Error('unexpected fetch ' + url);
    };`;
  const run = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(stubFetch)}`,
    fileURLToPath(new URL('../tools/generate-ai-gateway-artifacts.mjs', import.meta.url)), '--check-live',
  ], { encoding: 'utf8' });
  const liveErrors = run.stderr.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim());
  if (run.status !== 1) errors.push(`--check-live must exit 1 on injected drift (got ${run.status}: ${run.stderr})`);
  if (!liveErrors.some((e) => e.includes('ai.varity.app'))) {
    errors.push(`checkLive must report the unreachable AI Gateway (got ${JSON.stringify(liveErrors)})`);
  }
  if (!liveErrors.some((e) => e.includes('public/mcp-schema.json release marker') && e.includes('0.0.0-live-check-test'))) {
    errors.push(`checkLive must report the MCP release-marker mismatch even when the AI Gateway check fails (got ${JSON.stringify(liveErrors)})`);
  }
  if (liveErrors.length !== expectedErrors || liveErrors.some((e) => e.startsWith('public/openapi.yaml is stale')) !== (expectedErrors === 3)) {
    errors.push(`checkLive must report exactly the ${expectedErrors} injected drifts (got ${JSON.stringify(liveErrors)})`);
  }
}

if (!ok || errors.length) {
  console.error('FAIL generated AI gateway artifacts match their sources');
  for (const error of errors) console.error(`  ${error}`);
  process.exit(1);
}

console.log(
  'PASS generated AI gateway artifacts match their sources (public/llms.txt, public/llms-full.txt)'
);
