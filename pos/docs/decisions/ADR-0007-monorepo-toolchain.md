# ADR-0007: TypeScript monorepo with pnpm, Turborepo, Fastify, React/Vite, Vitest and Playwright

- **Status:** Accepted
- **Date:** 2026-11-06
- **Related tasks:** M1-T01, M1-T03, M1-T05, M1-T12

## Context
One language end to end lets `packages/contracts` (Zod) type the server, the browser clients and the AI integration from the same schemas. The team is one AI lead plus short-lived helpers, so uniform tooling and fast feedback matter more than per-component optimization.

## Decision
- **TypeScript (strict)** everywhere, with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `verbatimModuleSyntax`.
- **pnpm workspaces + Turborepo** for the monorepo (`apps/*`, `packages/*`, `services/*`, `tests/*`); one `pnpm check` runs lint, typecheck and tests.
- **Fastify** for the hub API; **React + Vite** PWA for POS, KDS and admin; **Vitest** for unit and integration tests; **Playwright** for E2E; **ESLint (flat config) + Prettier**.
- Internal packages export **TypeScript source** (`exports` points at `./src/index.ts`); apps bundle their dependencies at build time. No build step is needed to run tests across packages.
- **TypeScript is pinned to the 6.x line.** TypeScript 7 (the native compiler) became `latest` on npm, but `typescript-eslint` supports `<6.1` as of 2026-11-06. Revisit when typed linting supports 7.
- New packages are created with `scripts/scaffold-package.mjs`, so every workspace has the same scripts and config shape.

## Alternatives considered
- **Separate repos per app:** more ceremony for shared contracts. Rejected.
- **Nx or Bazel:** heavier than needed for about 25 small workspaces. Rejected for now.
- **NestJS or Express:** NestJS adds decorators and DI ceremony; Express is slower and less typed than Fastify. Rejected.
- **Next.js for the POS UI:** server rendering is irrelevant for a kiosk PWA on a LAN; Vite is simpler. Rejected.

## Consequences
- Good: one toolchain, fast tests, shared types, simple scaffolding.
- Bad: `node_modules` per worktree is large for parallel helpers (pnpm's shared store mitigates it); the TS pin must be revisited.
