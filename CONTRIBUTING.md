# Contributing to Aves

Thank you for contributing! Please follow these guidelines to keep the codebase reliable and production-ready.

## Development Workflow

1. Use **npm** (`package-lock.json` is the single lockfile; do not add `yarn.lock` or `pnpm-lock.yaml`).
2. Install dependencies: `npm ci`
3. Run type checking: `npm run typecheck`
4. Run tests with coverage gate (>= 80% on statements, branches, functions, lines): `npm run test:coverage -- --runInBand`
5. Build CJS, ESM, and `.d.ts` artifacts: `npm run build`
6. Verify tarball contents: `npm pack --dry-run`

## Pull Request Standards

- Keep changes focused and well-tested (unit + regression tests for every bug fix).
- Maintain strict TypeScript types; avoid introducing untyped `any`.
- Never log raw passwords, tokens, or database URIs.
- Update README / API docs whenever public interfaces or behavior change.
