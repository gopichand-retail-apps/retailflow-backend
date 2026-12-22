# RetailFlow Backend — Agent Facts

- **Purpose:** Express API for the RetailFlow synthetic point of sale: catalog, checkout with quoted totals
  (409 `PRICE_CHANGED`), returns with disposition, audited idempotent replays, demo sessions. Synthetic data only.
- **Stack:** Express 5, TypeScript (strict), PGlite (embedded PostgreSQL), Zod, Pino, Vitest; Node `24.15.0`.
- **Ports:** API on `http://127.0.0.1:5002` (health `/health`), client origin `http://127.0.0.1:5001`. Tests use
  in-memory PGlite (`memory://`); browser tests start this API on `5004`.
- **Data:** direct start stores PGlite data under `.local/postgres`; migrations in `src/db/migrations/` run on start
  (002 adds return disposition). Back up before first start on new code. Never open the owner's data.
- **Host allowlist:** loopback names by default; `RETAILFLOW_ALLOWED_HOSTS` adds bare host names.
- **Money:** integer minor units (cents).
- **Commands (`npm.cmd`):**
  - `ci`, `run dev`, `run build` (rewrites `dist/`, which the owner's live API runs from; check port 5002 first),
    `start`
  - `run format:check`, `run lint`, `run typecheck`, `run validate:openapi`
  - `test -- --coverage` (Vitest, 90% gates), `audit`
- **Tests:** database-backed test files share one PGlite per file via `src/test-support/shared-database.ts`, reset
  to the seeded state before each test.
- **Docs:** [README.md](README.md), [docs/architecture.md](docs/architecture.md), [openapi.json](openapi.json),
  [docs/security/threat-model.md](docs/security/threat-model.md), historical blueprint
  [docs/history/agents-blueprint.md](docs/history/agents-blueprint.md) (not normative).
