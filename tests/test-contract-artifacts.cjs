#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const errors = [];

function read(relativePath) {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    errors.push(`missing ${relativePath}`);
    return '';
  }
  return fs.readFileSync(absolutePath, 'utf8');
}

function parseJson(relativePath) {
  const raw = read(relativePath);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (error) {
    errors.push(`${relativePath} is not valid JSON: ${error.message}`);
    return null;
  }
}

function visit(value, callback) {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, callback);
    return;
  }
  if (!value || typeof value !== 'object') return;
  callback(value);
  for (const child of Object.values(value)) visit(child, callback);
}

function resolvePointer(document, reference) {
  if (!reference.startsWith('#/')) return undefined;
  return reference.slice(2).split('/').reduce((current, part) => {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    return current && current[key];
  }, document);
}

const openapi = parseJson('public/openapi.yaml');
if (openapi) {
  if (openapi.openapi !== '3.1.0') errors.push('public/openapi.yaml must declare OpenAPI 3.1.0');
  if (!openapi.info?.title || !openapi.info?.version) errors.push('OpenAPI info title and version are required');
  if (!Array.isArray(openapi.servers) || openapi.servers.length === 0) errors.push('OpenAPI must declare a public server');
  if (!openapi.paths || Object.keys(openapi.paths).length === 0) errors.push('OpenAPI must declare at least one path');
  const access = openapi.paths?.['/deployments/{deployment_id}/access-credential']?.get;
  const alternatives = access?.security?.map((rule) => Object.keys(rule).join('+')).sort();
  if (alternatives?.join(',') !== 'ApiKeyAuth,PortalSession') {
    errors.push('Owner access must accept a deploy key or a Portal session independently');
  }
  const retry = access?.responses?.[429]?.headers?.['Retry-After'];
  if (!retry?.required || retry.schema?.type !== 'integer' || retry.schema.minimum !== 1) {
    errors.push('Owner access 429 must require Retry-After in positive seconds');
  }

  const schemas = openapi.components?.schemas;
  for (const name of ['MachineProfileCatalog', 'PublicGpuProfileCatalog']) {
    const catalog = schemas?.[name];
    if (catalog?.properties?.profiles?.maxItems !== 10000 ||
        catalog.if?.properties?.execution_class?.not?.const !== 'virtual_machine' ||
        catalog.then?.properties?.profiles?.maxItems !== 1024) {
      errors.push(`${name} must allow 10000 virtual_machine profiles and cap other classes at 1024`);
    }
  }
  const summary = schemas?.HealthHistory?.properties?.summary;
  const serving = summary?.properties?.serving?.type;
  if (!summary?.required?.includes('serving') || !serving?.includes('boolean') || !serving.includes('null')) {
    errors.push('Health summary must require a nullable boolean serving verdict');
  }
  const logs = schemas?.LogList?.properties;
  if (!logs?.log_scope?.enum?.includes('latest_restart') || logs?.retryable?.type !== 'boolean' ||
      !logs?.warning_code?.enum?.includes('runtime_not_started')) {
    errors.push('LogList must describe latest_restart scope, retryability and runtime_not_started');
  }

  const operationIds = [];
  const httpMethods = new Set(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']);
  for (const pathItem of Object.values(openapi.paths || {})) {
    for (const [method, operation] of Object.entries(pathItem || {})) {
      if (httpMethods.has(method) && operation?.operationId) operationIds.push(operation.operationId);
    }
  }
  if (new Set(operationIds).size !== operationIds.length) errors.push('OpenAPI operationId values must be unique');

  visit(openapi, (object) => {
    if (typeof object.$ref !== 'string') return;
    if (!object.$ref.startsWith('#/')) {
      errors.push(`OpenAPI contains unsupported external reference: ${object.$ref}`);
    } else if (resolvePointer(openapi, object.$ref) === undefined) {
      errors.push(`OpenAPI reference does not resolve: ${object.$ref}`);
    }
  });

  const resources = openapi.components?.schemas?.ResourceProfile?.properties;
  const expectedResourceBounds = {
    cpu_units: [0.25, 4],
    memory_mb: [256, 8192],
    storage_mb: [512, 51200],
  };
  for (const [field, [minimum, maximum]] of Object.entries(expectedResourceBounds)) {
    if (resources?.[field]?.minimum !== minimum || resources?.[field]?.maximum !== maximum) {
      errors.push(`OpenAPI ResourceProfile ${field} must declare ${minimum}..${maximum}`);
    }
  }
}

const mcp = parseJson('public/mcp-schema.json');
if (mcp) {
  if (!mcp.server?.name || !mcp.server?.package || !mcp.server?.version) errors.push('MCP schema server identity is incomplete');
  if (mcp.server?.release?.registry !== 'https://registry.npmjs.org/@varity-labs%2Fmcp/latest') {
    errors.push('MCP schema must name the public npm release source');
  }
  if (!Array.isArray(mcp.tools) || mcp.tools.length === 0) errors.push('MCP schema must declare tools');
  if (mcp.toolCount !== mcp.tools?.length) errors.push('MCP schema toolCount must equal tools.length');
  // The published server is stdio only; any other transport argument exits.
  if (!Array.isArray(mcp.server?.transports) || mcp.server.transports.length === 0) {
    errors.push('MCP schema must declare its transports');
  } else if (mcp.server.transports.some((transport) => transport !== 'stdio')) {
    errors.push(`MCP schema transports must be stdio only, got ${JSON.stringify(mcp.server.transports)}`);
  }

  if ((mcp.tools || []).some((tool) => tool.inputSchema?.additionalProperties !== false)) {
    errors.push('MCP reference must preserve the published strict tool input schemas');
  }
  const balance = (mcp.tools || []).find((tool) => tool.name === 'varity_balance');
  if (!balance || balance.annotations?.readOnlyHint !== true
    || balance.inputSchema?.type !== 'object'
    || Object.keys(balance.inputSchema?.properties || {}).length !== 0) {
    errors.push('MCP reference must include the published read-only balance tool with no credential arguments');
  }

  const toolNames = (mcp.tools || []).map((tool) => tool.name);
  if (toolNames.some((name) => typeof name !== 'string' || !name.startsWith('varity_'))) {
    errors.push('every MCP tool must have a varity_ prefixed name');
  }
  if (new Set(toolNames).size !== toolNames.length) errors.push('MCP tool names must be unique');
  if ((mcp.tools || []).some((tool) => !tool.description || !tool.inputSchema)) {
    errors.push('every MCP tool must declare description and inputSchema');
  }
  for (const page of ['ai-tools/mcp-server-spec.mdx', 'ai-tools/plugin.mdx',
    'getting-started/quickstart.mdx', 'guides/deploy-from-ai-ide.mdx']) {
    const local = read(`src/content/docs/${page}`).split(/^## /m)
      .filter((section) => !/^(?:Hosted MCP|Remote MCP connectors)\n/.test(section)).join('\n');
    const named = new Set([...local.matchAll(/`(varity_[a-z_]+)`/g)]
      .map(([, name]) => name));
    for (const name of named) {
      if (!toolNames.includes(name)) errors.push(`${page} names an unpublished MCP tool: ${name}`);
    }
  }
}

// The "Add to LM Studio" link must decode to exactly the documented stdio
// command (lmstudio.ai/docs/app/mcp/deeplink: name + URL-encoded base64 JSON).
{
  const lmStudio = read('src/content/docs/ai-tools/lm-studio.mdx');
  const links = [...lmStudio.matchAll(/lmstudio:\/\/add_mcp\?[^)\s]+/g)].map((m) => new URL(m[0]));
  const expected = { command: 'npx', args: ['-y', '@varity-labs/mcp@latest'] };
  // The entry the page shows under the link must be the same command.
  const shown = /## Add to LM Studio[\s\S]*?```json\n([\s\S]*?)```/.exec(lmStudio);
  let shownEntry = null;
  try {
    shownEntry = shown && JSON.parse(shown[1]);
  } catch {
    shownEntry = null;
  }
  if (JSON.stringify(shownEntry) !== JSON.stringify(expected)) {
    errors.push(`ai-tools/lm-studio.mdx must show the deeplink entry ${JSON.stringify(expected)} under "Add to LM Studio"`);
  }
  if (links.length !== 1) errors.push(`ai-tools/lm-studio.mdx must carry exactly one LM Studio deeplink, found ${links.length}`);
  for (const link of links) {
    let config;
    try {
      config = JSON.parse(Buffer.from(link.searchParams.get('config') || '', 'base64').toString('utf8'));
    } catch {
      config = null;
    }
    if (link.searchParams.get('name') !== 'varity') errors.push('LM Studio deeplink must name the server varity');
    if (JSON.stringify(config) !== JSON.stringify(expected)) {
      errors.push(`LM Studio deeplink must decode to ${JSON.stringify(expected)}, got ${JSON.stringify(config)}`);
    }
  }
}

// One-click install links decode to the same stdio command at @latest, with no
// env and no key placeholder. Formats: cursor.com/docs/context/mcp/install-links
// (name + base64 JSON of the server object) and
// code.visualstudio.com/api/extension-guides/ai/mcp (URL-encoded JSON with name).
{
  const expected = { command: 'npx', args: ['-y', '@varity-labs/mcp@latest'] };
  const pages = ['src/content/docs/ai-tools/mcp-server-spec.mdx', 'src/content/docs/getting-started/quickstart.mdx'];
  const decoders = {
    cursor: (url) => {
      if (url.host !== 'anysphere.cursor-deeplink' || url.pathname !== '/mcp/install') return null;
      if (url.searchParams.get('name') !== 'varity') return null;
      return JSON.parse(Buffer.from(url.searchParams.get('config') || '', 'base64').toString('utf8'));
    },
    vscode: (url) => (url.pathname === 'mcp/install' ? JSON.parse(decodeURIComponent(url.search.slice(1))) : null),
  };
  decoders['vscode-insiders'] = decoders.vscode;
  const found = { cursor: 0, vscode: 0, 'vscode-insiders': 0 };
  for (const page of pages) {
    for (const [raw] of read(page).matchAll(/\b(?:cursor|vscode|vscode-insiders):[^)\s]+/g)) {
      const url = new URL(raw);
      const scheme = url.protocol.slice(0, -1);
      if (!(scheme in decoders)) continue;
      found[scheme] += 1;
      let config;
      try {
        config = decoders[scheme](url);
      } catch {
        config = null;
      }
      if (scheme !== 'cursor' && config) {
        if (config.name !== 'varity') errors.push(`${page}: ${scheme} install link must name the server varity`);
        delete config.name;
      }
      if (JSON.stringify(config) !== JSON.stringify(expected)) {
        errors.push(`${page}: ${scheme} install link must decode to ${JSON.stringify(expected)} (no env, no key), got ${JSON.stringify(config)}`);
      }
    }
  }
  if (found.cursor < 2 || found.vscode < 1 || found['vscode-insiders'] < 1) {
    errors.push(`MCP install links missing: ${JSON.stringify(found)}`);
  }
}

// Every install command and config entry in the docs runs @varity-labs/mcp@latest.
for (const file of require('child_process').execFileSync('git', ['ls-files', 'src', 'public/llms.txt', 'public/llms-full.txt', 'public/mcp-schema.json'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)) {
  if (!/\.(?:mdx?|astro|txt|json)$/.test(file)) continue;
  for (const [hit] of read(file).matchAll(/(?:npx (?:-y )?|(?<!"package": )["'])@varity-labs\/mcp(?:@[^\s"`']*)?/g)) {
    if (!hit.endsWith('@varity-labs/mcp@latest')) errors.push(`${file}: install command must use @varity-labs/mcp@latest, found ${hit}`);
  }
  // `claude mcp add` reads -e as a list, so a name after -e is taken as one more variable and the add fails.
  if (/claude mcp add (?:[^\n]* )?-e [^\n]*? varity --/.test(read(file))) errors.push(`${file}: put the server name before -e in claude mcp add`);
}

// Every MCP tool a page names must exist in the release named by /mcp-schema.json.
{
  const known = new Set((mcp.tools || []).map((tool) => tool.name));
  for (const file of require('child_process').execFileSync('git', ['ls-files', 'src/content'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)) {
    if (file.startsWith('src/content/docs/ai-gateway/')) continue; // varity_* there are AI Gateway response fields, not MCP tools
    for (const [, name] of read(file).matchAll(/`(varity_[a-z]+(?:_[a-z]+)*)`/g)) {
      if (!known.has(name) && !read(file).includes(`hosted-only \`${name}\``)) errors.push(`${file}: names MCP tool ${name}, which /mcp-schema.json ${mcp.server?.version} does not have`);
    }
  }
}

const apiReference = read('src/content/docs/ai-tools/api-reference.mdx');
const mcpReference = read('src/content/docs/ai-tools/mcp-server-spec.mdx');
const aiOverview = read('src/content/docs/ai-tools/overview.mdx');
const llms = read('public/llms.txt');
const llmsFull = read('public/llms-full.txt');

if (!apiReference.includes('/openapi.yaml')) errors.push('API reference must link /openapi.yaml');
const ownerAccess = apiReference.match(
  /^### Deployments\n\n(?:\|.*\n)+\n((?:[^|\n]+\n)+)\n### Machines$/m
)?.[1].replace(/\s+/g, ' ') ?? '';
if (!/deployment owner['’]s deploy key or Developer Portal session/i.test(ownerAccess) ||
    !/private application credential/i.test(ownerAccess) ||
    !/10 times per account in a rolling 10-minute window/.test(ownerAccess) ||
    !/429[^.]*seconds[^.]*Retry-After/.test(ownerAccess)) {
  errors.push('Explain owner authentication, credential read limits and 429 retry timing in the paragraph after the Deployments table');
}
if (!mcpReference.includes('/mcp-schema.json')) errors.push('MCP reference must link /mcp-schema.json');
if (!mcpReference.includes('/openapi.yaml')) errors.push('MCP reference must link /openapi.yaml');
for (const artifact of ['/openapi.yaml', '/mcp-schema.json', '/llms.txt', '/llms-full.txt']) {
  if (!aiOverview.includes(artifact)) errors.push(`AI tools overview must link ${artifact}`);
}

for (const [name, content] of [['public/llms.txt', llms], ['public/llms-full.txt', llmsFull]]) {
  if (!content.startsWith('# Varity Docs')) errors.push(`${name} must identify Varity Docs`);
  if (!content.includes('https://docs.varity.so')) errors.push(`${name} must link the canonical docs origin`);
  if (/\b(TODO|TBD|PLACEHOLDER)\b/i.test(content)) errors.push(`${name} contains unresolved placeholder text`);
}
if (llmsFull.length <= llms.length) errors.push('public/llms-full.txt must contain more context than public/llms.txt');

// Public docs route pricing to executable/live owners. Until a generated,
// expiring pricing projection exists, copied numeric prices fail closed.
const pricingPage = read('src/content/docs/resources/pricing.mdx');
// No accelerator-quote owner: GPU containers are not offered.
for (const owner of ['/api/pricing', '/api/pricing/machine-quote', 'ai.varity.app/v1/models']) {
  if (!pricingPage.includes(owner)) errors.push(`resources/pricing.mdx must route to ${owner}`);
}
const previouslyCopiedPrices = [
  'First 3 static sites free',
  '$1/month per site',
  'Up to $7/mo',
  '$0.16/GB-month',
  '$0.09/GB-month',
  '5% service fee',
  '$0.038356',
];
for (const staleLiteral of previouslyCopiedPrices) {
  if (llmsFull.includes(staleLiteral)) {
    errors.push(`public docs restored removed mutable price literal: ${staleLiteral}`);
  }
}

// GPU containers are not offered (founder 2026-10-27), and no producer emits
// `capability_disabled`. Pages do not mention them at all rather than describe
// a refusal mechanism the platform does not implement.
function docsPages(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) return docsPages(rel);
    return /\.mdx?$/.test(entry.name) ? [rel] : [];
  });
}
for (const page of docsPages('src/content/docs')) {
  const content = read(page);
  if (/capability_disabled/.test(content)) errors.push(`${page} documents capability_disabled, which no producer emits`);
  if (/\bGPU\s+containers?\b|\(containers, VMs/i.test(content)) errors.push(`${page} mentions GPU containers, which are not offered`);
}
// #184: environment values reach the compute host that runs the deployment.
if (!/compute host that runs your deployment can read its environment values/.test(read('src/content/docs/deploy/env-variables.mdx'))) {
  errors.push('deploy/env-variables.mdx must disclose that the compute host can read environment values');
}
// The free Starter app and free static sites need no card (gateway
// routes/deployments.ts free-app and free-static admission read no card).
const billingDoc = read('src/content/docs/resources/billing.mdx');
if (/after saving a card|Each card can back only one free app/.test(billingDoc) || !/No card is needed/.test(billingDoc)) {
  errors.push('resources/billing.mdx must say the free Starter app and free static sites need no card');
}
// The AI Gateway add-on injects these names (gateway ai-cloud-attachments.ts).
for (const name of ['VARITY_AI_API_KEY', 'VARITY_AI_BASE_URL', 'VARITY_AI_MODEL']) {
  if (!read('src/content/docs/deploy/env-variables.mdx').includes(name)) {
    errors.push(`deploy/env-variables.mdx must name ${name}, injected by the AI Gateway add-on`);
  }
}
// Browser sign-in leads; a deploy key is for CI (MCP varity_login, varitykit
// browser/device login in platform cli/varitykit/services/oauth_login.py).
if (/Paste your deploy key|prompt you for a deploy key/.test(read('src/content/docs/cli/commands/auth.mdx'))) {
  errors.push('cli/commands/auth.mdx must lead with browser sign-in, not pasting a deploy key');
}
for (const page of ['ai-tools/opencode.mdx', 'ai-tools/lm-studio.mdx', 'tutorials/build-with-ai.mdx']) {
  if (!/browser tab/.test(read(`src/content/docs/${page}`))) errors.push(`${page} must say the first deploy signs in through a browser tab`);
}
if (/capability_disabled/.test(llmsFull)) errors.push('public/llms-full.txt documents capability_disabled, which no producer emits');
// The Portal asks for a payment method before it creates a deploy key, and
// Chat and Build puts a site online without one. Local MCP browser sign-in
// leads, with a deploy key available for CI.
for (const page of ['src/content/docs/ai-tools/mcp-server-spec.mdx', 'src/content/docs/getting-started/quickstart.mdx']) {
  const content = read(page);
  if (!/payment method/.test(content)) errors.push(`${page} must say the Portal asks for a payment method before it creates a deploy key`);
  if (!content.includes('dashboard/ai-gateway?tab=chat&mode=build')) errors.push(`${page} must link Chat and Build for a site without a card`);
}
for (const file of ['src/content/docs/ai-tools/mcp-server-spec.mdx', 'src/content/docs/ai-tools/plugin.mdx',
  'src/content/docs/getting-started/quickstart.mdx', 'src/content/docs/guides/deploy-from-ai-ide.mdx',
  'public/llms-full.txt']) {
  const content = read(file);
  if (!content.includes('`varity_login`') || !/browser\s+tab/.test(content) ||
      /where browser sign-in is available|not switched on yet|until browser sign-in is\s+switched on/i.test(content)) {
    errors.push(`${file} must describe available browser sign-in through varity_login`);
  }
}

// MCP facts the published package contradicts: a key pasted into chat, the
// retired HTTP transport, an image-credentials input no tool accepts, and an
// anchor no page defines.
// A redeploy restarts the last successful release; only a new deploy with the
// same app name builds pushed code, and the build reads the repository, not a
// local checkout. These phrases taught the opposite.
const RETIRED_MCP_TEXT = /with key|--transport http|image_credentials|llmstxt-alternative|Build and redeploy my Varity app|Each redeploy publishes a fresh build|`varity_redeploy`, or dashboard action|git checkout <known-good-commit>|fresh deploy from your local history|opens the portal settings page|with no key to copy, is coming/;
function scanTree(relativeDir, skip) {
  for (const entry of fs.readdirSync(path.join(root, relativeDir), { withFileTypes: true })) {
    const relativePath = `${relativeDir}/${entry.name}`;
    if (skip.includes(relativePath)) continue;
    if (entry.isDirectory()) {
      scanTree(relativePath, skip);
    } else if (/\.(mdx?|txt|json|ya?ml)$/.test(entry.name)) {
      const match = RETIRED_MCP_TEXT.exec(fs.readFileSync(path.join(root, relativePath), 'utf8'));
      if (match) errors.push(`${relativePath} documents retired MCP text "${match[0]}"`);
    }
  }
}
// RFC 9116: a contact and an expiry still ahead. Renew Expires when this fails.
const securityTxt = read('public/.well-known/security.txt');
if (!/^Contact: mailto:security@varity\.so$/m.test(securityTxt) || !/^Policy: https:\/\/docs\.varity\.so\//m.test(securityTxt) ||
    !(Date.parse(/^Expires: (.+)$/m.exec(securityTxt)?.[1]) > Date.now())) {
  errors.push('public/.well-known/security.txt must carry Contact, Policy and an Expires date still ahead');
}

scanTree('src', []);
scanTree('public', []);

// Check the guide a reader sees as well as the source, without depending on
// Starlight's emphasis, heading links or line wrapping.
function gatewayGuide(slug, rules) {
  const file = process.env.VERIFY_DIST === '1'
    ? `dist/ai-gateway/${slug}/index.html`
    : `src/content/docs/ai-gateway/${slug}.mdx`;
  const text = read(file).replace(/<[^>]+>|[*`]/g, '').replace(/’/g, "'").replace(/\s+/g, ' ');
  const obsolete = /composer has two modes|Build \(Beta\)|New Build chats|in Build, you choose|Chat keeps only|from Build is different|(?:Deep research|Compare models) \(Chat\)/i.exec(text);
  if (obsolete) errors.push(`${file} still teaches a mode switch: ${obsolete[0]}`);
  for (const [topic, pattern] of Object.entries(rules)) {
    if (!pattern.test(text)) errors.push(`${file} must explain ${topic}`);
  }
}

const retryExclusions = /The Playground skips this automatic retry for Deep research, Web search, Read links \(reading a page with the model's own web tool\), and X search\./i;
const modelFallback = /The gateway tries the next model within the same request\. This is different from the \[?new request the Playground sends when a reply breaks off(?:\]\(\/ai-gateway\/playground\/\))?\./i;
if (retryExclusions.test("It never retries anything except Deep research, Web search, Read links (reading a page with the model's own web tool), or X search.")) {
  errors.push('retry exclusions accepted the opposite list');
}
if (modelFallback.test('The gateway tries the next model within the same request. This is identical to the new request the Playground sends when a reply breaks off.')) {
  errors.push('model fallback accepted identical requests');
}

gatewayGuide('playground', {
  'one automatic retry per broken reply': /if a reply breaks off, the Playground automatically sends a new request at most once per reply\./i,
  'when the Playground skips this automatic retry': retryExclusions,
  'possible charges for both requests': /you may also be charged for the first request\./i,
  'when to continue a broken reply': /if a second break ends the reply, press Continue\./i,
  'single confirmation and unknown results': /You can confirm each plan only once\. If the Playground can't tell whether the plan finished, it says so and won't run the plan again\./i,
  'where to check a publish result': /Publish tells you where to check: your repository for saved changes or Deployments for your app\./i,
  'one conversation': /ask questions[^.]+build[^.]+same conversation/i,
  'model choice versus permission': /choosing a model does not grant permission/i,
  'plan review': /Plan first[^.]+next message.*Build this plan/,
  'building without publishing': /Build this plan starts work without approving publication/,
  'publishing at the displayed price': /Build this plan and publish approves publishing[^.]+at the price shown/,
  'permission choices': /Manual.*Accept edits.*Auto[^.]+edit drafts without asking/i,
  'inline output': /tables[^.]+document[^.]+slides[^.]+in the reply[^.]+not as downloadable files/i,
  'existing downloads': /earlier replies[^.]+Download/i,
  'connector consent': /adding a connector does not authorize[^.]+tools/i,
  'one call versus a workspace grant': /Run tool approves one call.*read-only tool.*Allow in this workspace.*30 days.*Revoke/i,
});
gatewayGuide('models', {
  'model fallback versus a new request': modelFallback,
  'optional catalog fields': /auto_models.*request_limits.*older catalogs may omit both/i,
  'model routing, not consent': /Auto[^.]+chooses a model\. It does not approve actions/i,
});
gatewayGuide('your-data', {
  'device retention': /signing out normally leaves[^.]+on this device/i,
  'local removal versus live apps': /Sign out and remove.*does not stop a deployed app/i,
  'connector disclosure': /connector[^.]+receives[^.]+arguments/i,
});
gatewayGuide('skills-plugins-connectors', {
  'skills grant nothing': /runs no code and grants no permission/i,
  'plugins connect nothing': /installing a plugin never connects anything/i,
  'connector consent': /adding a connector does not authorize its tools/i,
  'device storage': /saved in this browser, not on Varity's servers/i,
});

if (process.env.VERIFY_DIST === '1') {
  for (const artifact of ['openapi.yaml', 'mcp-schema.json', 'llms.txt', 'llms-full.txt', '.well-known/security.txt']) {
    const publicPath = path.join(root, 'public', artifact);
    const distPath = path.join(root, 'dist', artifact);
    if (!fs.existsSync(distPath)) {
      errors.push(`missing built contract artifact: dist/${artifact}`);
    } else if (fs.readFileSync(publicPath).compare(fs.readFileSync(distPath)) !== 0) {
      errors.push(`dist/${artifact} must be an unchanged copy of public/${artifact}`);
    }
  }
}

if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL ${error}`);
  process.exit(1);
}

console.log(`PASS public contract artifacts (${Object.keys(openapi?.paths || {}).length} OpenAPI paths, ${mcp?.tools?.length || 0} MCP tools)`);
