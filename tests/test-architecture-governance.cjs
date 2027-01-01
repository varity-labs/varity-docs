#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const required = {
  'AGENTS.md': [
    '# varity-docs — agent entrypoint',
    '## Checks (CI runs these)',
    'ARCHITECTURE.md',
  ],
  'ARCHITECTURE.md': [
    '# Varity Documentation Architecture',
    '## Modules and interfaces',
    '## Content and artifact provenance',
    '## Build and publication flow',
    '## Failure semantics',
    '## Security and privacy',
  ],
};

const errors = [];

const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const nodeVersion = fs.readFileSync(path.join(root, '.nvmrc'), 'utf8').trim();
const workflowPaths = [
  '.github/workflows/test-docs.yml',
];

if (packageJson.engines?.node !== '>=22.22.0') {
  errors.push('package.json must require Node >=22.22.0');
}
if (nodeVersion !== '22') {
  errors.push('.nvmrc must select Node 22');
}
for (const workflowPath of workflowPaths) {
  const workflow = fs.readFileSync(path.join(root, workflowPath), 'utf8');
  if (!/^\s*node-version-file:\s*['"]?\.nvmrc['"]?\s*$/m.test(workflow) || /^\s*node-version:/m.test(workflow)) {
    errors.push(`${workflowPath} must read the Node version from .nvmrc`);
  }
}

const mergeWorkflow = fs.readFileSync(
  path.join(root, '.github/workflows/test-docs.yml'),
  'utf8',
);
if (!/^\s*run:\s*npm run check\s*$/m.test(mergeWorkflow)) {
  errors.push('docs merge CI must run the complete npm run check interface');
}
for (const partialCommand of [
  'npm test',
  'npm run lint',
  'npm run build',
  'npm run test:built-contracts',
  'npm run test:built-analytics',
  'npm run test:built-errors',
]) {
  if (mergeWorkflow.includes(`run: ${partialCommand}`)) {
    errors.push(`docs merge CI must not duplicate the partial check: ${partialCommand}`);
  }
}

for (const [relativePath, markers] of Object.entries(required)) {
  const absolutePath = path.join(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    errors.push(`missing required architecture entrypoint: ${relativePath}`);
    continue;
  }

  const content = fs.readFileSync(absolutePath, 'utf8');
  for (const marker of markers) {
    if (!content.includes(marker)) {
      errors.push(`${relativePath} is missing required marker: ${marker}`);
    }
  }
}

// File-size, doc-budget and entry-file check (.github/file-budgets.json).
const CODE = /\.(mjs|cjs|js|ts|astro|css|py|sh)$/;
function globToRegExp(glob) {
  const re = glob.split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp(`^${re}$`);
}
function budgetFor(file, limits) {
  if (file === 'AGENTS.md') return ['lines', limits.agents_lines];
  if (file.endsWith('.md')) return ['bytes', limits.doc_bytes];
  if (file.startsWith('tests/') || /\.test\.[^/]+$/.test(file)) return CODE.test(file) ? ['lines', limits.test_lines] : null;
  return CODE.test(file) ? ['lines', limits.src_lines] : null;
}
const REQUIRED_LIMITS = ['src_lines', 'test_lines', 'doc_bytes', 'agents_lines'];
function readBudgetConfig(dir) {
  const config = JSON.parse(fs.readFileSync(path.join(dir, '.github/file-budgets.json'), 'utf8'));
  for (const key of REQUIRED_LIMITS) {
    if (typeof config.limits?.[key] !== 'number') throw new Error(`file-budgets.json: limits.${key} must be a number`);
  }
  for (const [file, entry] of Object.entries(config.allowlist || {})) {
    if (typeof entry?.size !== 'number') throw new Error(`file-budgets.json: allowlist["${file}"].size must be a number`);
  }
  return config;
}
function checkBudgets(dir, files) {
  const config = readBudgetConfig(dir);
  const exempt = (config.exempt || []).map(globToRegExp);
  const allowlist = config.allowlist || {};
  const failures = [];
  for (const file of files) {
    if (exempt.some((re) => re.test(file))) continue;
    const budget = budgetFor(file, config.limits);
    if (!budget) continue;
    const [unit, limit] = budget;
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    const size = unit === 'bytes' ? Buffer.byteLength(text) : (text.match(/\n/g) || []).length; // = wc -l
    const entry = allowlist[file];
    if (entry && size > entry.size) failures.push(`${file}: grew to ${size} ${unit}, allowlisted at ${entry.size} (${entry.reason})`);
    if (!entry && size > limit) failures.push(`${file}: ${size} ${unit} is over the ${limit} limit and not allowlisted`);
  }
  if (!fs.existsSync(path.join(dir, 'CLAUDE.md')) || fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8') !== '@AGENTS.md\n') {
    failures.push('CLAUDE.md must be exactly "@AGENTS.md"');
  }
  for (const file of ['AGENTS.md', 'ARCHITECTURE.md']) {
    if (!fs.existsSync(path.join(dir, file))) continue;
    for (const [, target] of fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
      if (!fs.existsSync(path.join(dir, path.dirname(file), decodeURIComponent(target.split('#')[0])))) {
        failures.push(`${file}: link to ${target} does not resolve`);
      }
    }
  }
  for (const p of config.keep || []) if (!fs.existsSync(path.join(dir, p))) failures.push(`keep path is missing: ${p}`);
  for (const p of config.forbid || []) if (fs.existsSync(path.join(dir, p))) failures.push(`retired path exists: ${p}`);
  return failures;
}
const trackedFiles = require('child_process').execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
for (const failure of checkBudgets(root, trackedFiles)) errors.push(`file budget: ${failure}`);

if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL ${error}`);
  process.exit(1);
}

console.log('PASS architecture governance entrypoints and file budgets');
