# Contributing to Varity documentation

## Quick links

- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Documentation site](https://docs.varity.so)
- [Discord](https://discord.gg/7vWsdwa2Bg) for questions, [issues](https://github.com/varity-labs/varity-docs/issues) for bugs

## Make a change

```bash
git clone https://github.com/YOUR_USERNAME/varity-docs.git   # your fork
cd varity-docs
npm install
npm run dev                                                   # http://localhost:4321
```

Pages live in `src/content/docs/` and reload as you edit. Before you open a pull
request, run the complete check that CI runs:

```bash
npm run check
```

Commit messages look like `docs: fix typo in storage examples`.

## Page standards

Every page needs frontmatter:

```mdx
---
title: "Clear, specific, under 60 characters"
description: "One sentence, under 160 characters."
---
```

- The `title` is the page heading: start the body at H2 (`##`), do not skip levels.
- Headings in sentence case: "Getting started", not "Getting Started".
- Be concise, use the active voice and "you", and explain any term a newcomer would not know.
- Components are [Starlight's](https://starlight.astro.build/guides/components/); copy the usage of an existing page.
- Link related pages at the end when there is a next step.

## Code examples

Every example must work: paste it into a test project and run it before you publish it.

- Show all imports, and complete components rather than fragments.
- Name the language of every code block, and the file (`title="src/app.tsx"`) when the code belongs to one.
- Read secrets from environment variables and use realistic IDs (`user_2NffrFeUfNV2Hib`, not `USER_ID`).
- Show the expected output when it helps.

## Terminology

Use consistent terminology throughout:

| Use | Instead of |
|-----|------------|
| App | Application, dApp |
| Deploy | Ship, Launch |
| Log in / Log out | Login / Logout (as verbs) |
| Set up (verb) | Setup (as verb) |
| Account | Wallet, smart wallet |
| Free operations | Gasless, gas-free, no-gas |
| Cloud compute / Cloud hosting | Akash, provider names, DePIN |

### Capitalization

- **Varity** — Always capitalized
- **VarityKit** — The CLI tool (camelCase with lowercase 'y')
- **TypeScript / JavaScript** — Official casing

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
