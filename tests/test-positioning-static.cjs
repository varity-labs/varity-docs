#!/usr/bin/env node
/**
 * Static positioning audit for varity-docs source files.
 * Scans .mdx/.md source files directly — no running server required.
 * Regression test for VAR-384 (blockchain jargon in deploy/component docs).
 *
 * Usage: node tests/test-positioning-static.cjs
 * Exit 0 = clean, Exit 1 = violations found
 */

const fs = require('fs');
const path = require('path');

const DOCS_SRC = path.join(__dirname, '../src/content/docs');

// Public infrastructure vocabulary that must stay behind Varity's interface.
const HIGH_SEVERITY_PATTERNS = [
  { pattern: /\busdc\b/gi, term: 'usdc', fix: 'Use "payments" or "credit card" instead' },
  { pattern: /\bpaymaster\b/gi, term: 'paymaster', fix: 'Never mention gas sponsorship internals. Use "free for users" instead' },
  { pattern: /\berc-4337\b/gi, term: 'erc-4337', fix: 'Internal protocol — abstract away. Use "authentication" instead' },
  { pattern: /\bchain\s+id\b/gi, term: 'chain id', fix: 'Internal infrastructure detail — never expose to developers' },
  { pattern: /\bblockchain\b/gi, term: 'blockchain', fix: 'Use "distributed infrastructure" instead' },
  { pattern: /\bsmart contract\b/gi, term: 'smart contract', fix: 'Use "automated business logic" instead' },
  { pattern: /\bgas\s+fee\b/gi, term: 'gas fee', fix: 'Never mention gas. Users never see gas costs.' },
  { pattern: /\bdapp\b/gi, term: 'dapp', fix: 'Use "application" or "app" instead' },
  { pattern: /\bweb3\b/gi, term: 'web3', fix: 'Use "next-generation infrastructure" instead' },
  { pattern: /\bon-chain\b/gi, term: 'on-chain', fix: 'Use "tamper-proof" or "verifiable" instead' },
  { pattern: /\bprivy\b/gi, term: 'privy', fix: 'Use "auth provider" or "@varity-labs/ui-kit" instead — Privy is a hidden vendor name' },
];

// Paths where technical jargon is acceptable (deep API reference / architecture docs).
// SDK package docs expose actual function names (formatUSDC etc.) that cannot be renamed
// without SDK refactors — excluded per RULE 0.5 (no SDK refactors until post-beta).
const TECHNICAL_PATHS = [
  'packages/sdk',
  'packages/types',
  'packages/ui-kit',
  'build/wallets',
  'build/compute',
  'resources/glossary',
  'ai-tools/mcp-server-spec',
  'ai-tools/prompts',
];

// Collect all .mdx and .md files under docs src
function collectFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (entry.name.endsWith('.mdx') || entry.name.endsWith('.md')) {
      results.push(full);
    }
  }
  return results;
}

function isTechnicalFile(filePath) {
  const rel = path.relative(DOCS_SRC, filePath).replace(/\\/g, '/');
  return TECHNICAL_PATHS.some(tp => rel.includes(tp));
}

// Strip code blocks from source before checking prose
function stripCodeBlocks(src) {
  return src
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]+`/g, '');
}

let totalViolations = 0;
const files = collectFiles(DOCS_SRC);

for (const file of files) {
  const rel = path.relative(DOCS_SRC, file);
  if (isTechnicalFile(file)) continue;

  const src = fs.readFileSync(file, 'utf8');
  const prose = stripCodeBlocks(src);

  for (const { pattern, term, fix } of HIGH_SEVERITY_PATTERNS) {
    const matches = prose.match(pattern);
    if (matches) {
      console.error(`FAIL [${rel}] "${term}" (${matches.length}x) — ${fix}`);
      totalViolations++;
    }
  }
}

// Route projection invariant: static apps use a path and dynamic apps use a
// subdomain. The old blanket ban on subdomains predated the current split and
// incorrectly rejected valid dynamic-app documentation.
const URL_DOC_PATH = path.join(DOCS_SRC, 'deploy/custom-domains.mdx');
const urlDoc = fs.readFileSync(URL_DOC_PATH, 'utf8');
if (!urlDoc.includes('https://varity.app/my-app/')) {
  console.error('FAIL [deploy/custom-domains.mdx] must document the static path URL format');
  totalViolations++;
}
if (!urlDoc.includes('https://my-app.varity.app/')) {
  console.error('FAIL [deploy/custom-domains.mdx] must document the dynamic subdomain URL format');
  totalViolations++;
}

// VAR-506: ensure _redirects exists so 4everland CDN never falls through to raw IPFS gateway
const REDIRECTS_PATH = path.join(__dirname, '../public/_redirects');
if (!fs.existsSync(REDIRECTS_PATH)) {
  console.error('FAIL [public/_redirects] missing — without this file, 4everland falls through to raw IPFS gateway on all subpages (VAR-506)');
  totalViolations++;
} else {
  const redirectsContent = fs.readFileSync(REDIRECTS_PATH, 'utf8');
  if (!redirectsContent.includes('/* /404.html 404')) {
    console.error('FAIL [public/_redirects] must contain "/* /404.html 404" catch-all rule');
    totalViolations++;
  }
}

// Short paths people and tools guess (docs.varity.so/pricing returned 404 on
// 2026-10-19) redirect to a real page. Each target must exist as a content page.
for (const [route, target] of [['pricing', 'resources/pricing'], ['introduction', 'getting-started/introduction']]) {
  const redirectPath = path.join(__dirname, `../src/pages/${route}/index.astro`);
  const source = fs.existsSync(redirectPath) ? fs.readFileSync(redirectPath, 'utf8') : '';
  const exists = ['.md', '.mdx'].some((ext) => fs.existsSync(path.join(__dirname, `../src/content/docs/${target}${ext}`)));
  if (!source.includes(`Astro.redirect('/${target}/', 301)`) || !exists) {
    console.error(`FAIL [src/pages/${route}/index.astro] must 301 /${route}/ to the existing page /${target}/`);
    totalViolations++;
  }
}

const README_PATH = path.join(__dirname, '../README.md');
const readme = fs.readFileSync(README_PATH, 'utf8');
const normalizedReadme = readme.replace(/\s+/g, ' ');
if (/auto-wir(?:e|ed|ing)[^.]*ollama/i.test(normalizedReadme)) {
  console.error('FAIL [README.md] must not claim that Ollama is auto-wired');
  totalViolations++;
}

// The Playground page is also the docs_search source used inside AI Gateway.
// Keep its public product map aligned with the Portal's current pane and
// deployment-support projection instead of letting retired labels survive.
const PLAYGROUND_PATH = path.join(DOCS_SRC, 'ai-gateway/playground.mdx');
const playground = fs.readFileSync(PLAYGROUND_PATH, 'utf8').replace(/\s+/g, ' ');
const playgroundRequirements = [
  [/ask questions[^.]+build[^.]+same conversation/i, 'questions and building in one conversation'],
  [/model picker[^.]+defaults to \*\*Auto\*\*/i, 'the Auto default in the model picker'],
  [/\*\*Preview\*\*/, 'the Preview pane'],
  [/\*\*Code\*\*/, 'the Code pane'],
  [/\*\*Logs\*\*/, 'the Logs pane'],
  [/in-progress app/i, 'the in-progress app preview'],
  [/\*\*Live site\*\*/i, 'the deployed live-site toggle'],
];
for (const [pattern, requirement] of playgroundRequirements) {
  if (!pattern.test(playground)) {
    console.error(`FAIL [ai-gateway/playground.mdx] must document ${requirement}`);
    totalViolations++;
  }
}
if (/Build \(Beta\)|composer has two modes|new Build chats|switch (?:between Chat and Build|to (?:Chat|Build))|Build (?:is the default|by default)/i.test(playground.replace(/\*/g, ''))) {
  console.error('FAIL [ai-gateway/playground.mdx] must not teach the retired Build default or Chat/Build switch');
  totalViolations++;
}
if (/Terminal\*\*:\s+follow a deployment's runtime logs/i.test(playground)) {
  console.error('FAIL [ai-gateway/playground.mdx] must not describe the interactive Terminal as runtime logs');
  totalViolations++;
}

if (totalViolations === 0) {
  console.log(`PASS — all ${files.length} docs files clean of high-severity positioning violations`);
  process.exit(0);
} else {
  console.error(`\n${totalViolations} violation(s) found — fix before committing`);
  process.exit(1);
}
