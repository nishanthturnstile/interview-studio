# Interview Studio

Interview Studio supports hiring drives from résumé intake through L1 and L2
interviews, panelist feedback, and director review. The interview and assessment
can be completed manually when AI, transcription, or code execution is unavailable.

## Repository map

- `apps/web/src` contains the React UI. Start at `main.tsx` for TanStack Router
  routes and at `staff/`, `drives/`, or `interviews/` for feature code.
- `apps/server/src` contains the Hono HTTP and WebSocket server (`main.ts`,
  `app.ts`) and pg-boss worker (`worker.ts`). Business rules live in `staff/`,
  `drives/`, `interviews/`, `preparation/`, and `capture/`.
- `packages/contracts/src` contains shared Zod schemas and TypeScript types
  exported by `@studio/contracts`.
- `apps/server/drizzle` contains PostgreSQL migrations, snapshots, and the journal.
- `tests/browser` contains Playwright flows. Synthetic intake documents live in
  `tests/fixtures/intake`. Vitest tests live alongside source.

Use the [README](README.md) for setup and test fixtures, the [product plan](docs/core/product-plan.md)
for role and workflow rules, and the [architecture](docs/core/architecture.md) for
service boundaries. Check the [roadmap](docs/core/requirements-roadmap.md) and
[implementation plans](docs/impl-plan/) for slice-specific acceptance criteria.

## Development and verification

Use `mise install` to install the pinned Node.js and pnpm versions. Run commands
from the repository root. Prefix pnpm commands with `mise exec --` when mise is
inactive in your shell.

- `pnpm install --frozen-lockfile` installs workspace dependencies.
- `pnpm local:init` creates or updates the ignored `.env` and preserves existing credentials.
- `docker compose up -d --build --wait` starts or rebuilds the local stack, which
  defaults to `http://127.0.0.1:3000`.
- `pnpm dev` runs the web app at `http://127.0.0.1:5173` and proxies `/api`,
  including WebSocket upgrades. Set `STUDIO_API_ORIGIN` for a custom backend origin.
- `pnpm check` runs Biome and TypeScript checks.
- `pnpm test` runs Vitest. Use `pnpm test <path>` to focus on a test file.
- `pnpm build` builds the production web assets served by Hono.
- `pnpm db:generate` generates Drizzle migrations. Review the SQL, then use
  `pnpm db:migrate` to apply pending app and queue migrations locally.

CI runs `pnpm check`, `pnpm build`, and `pnpm test` with PostgreSQL. Locally, set
`STUDIO_TEST_DATABASE_URL` to a fresh test database with a role that can create
databases to include the PostgreSQL-backed suites. Those suites skip without it.

For browser tests, install Chromium with `pnpm exec playwright install chromium`
and run `pnpm test:browser` against the running stack. Set `STUDIO_BASE_URL` for a
custom origin. Follow the README for an isolated Compose project, Mailpit, and
synthetic staff and interview fixtures. Run recovery drills only against the
dedicated test project because they stop services and inject test database failures.

## Code conventions

- Use the pinned Biome and root `biome.json` for supported files. Keep formatting
  scoped to changed files and use the existing workspace tooling and lockfile.
- Update shared request and response schemas in `@studio/contracts` together
  with their server and browser callers. Validate untrusted input on the server.
  Keep browser API requests same-origin.
- Reuse the shadcn/Base UI components in `apps/web/src/components/ui` and the
  theme tokens in `apps/web/src/globals.css`. Preserve keyboard behavior and
  check both themes and narrow layouts when changing UI.
- For database changes, update the relevant feature's Drizzle schema and include
  the generated SQL and migration metadata. Keep upgrades from existing data
  working. Preserve transactional state changes and make retried jobs safe.

## Interview and data boundaries

- Enforce staff roles, panelist assignment, and candidate attempt scope on the
  server, including live connections and file access. Preserve revocation when
  invitations, assignments, sessions, or round state change.
- Preserve submitted assessment versions and the exact saved artifacts they cite.
  The panelist owns ratings and decisions. AI output stays an editable draft.
- Require both participants' consent for capture. Preserve stop behavior on
  withdrawal, disconnect, or closure, and keep audio transient. On submission,
  retain approved evidence and remove the temporary transcript and unapproved
  transcript-derived drafts. Prevent late jobs from restoring deleted material.
- Use synthetic data in tests, fixtures, and provider rehearsals. Keep `.env`,
  local credentials, invitation secrets, real candidate documents, and real
  interview content out of source control and logs. Keep original uploads in
  private storage and code execution behind the worker's private runner boundary.

## Dependency documentation

For library, framework, SDK, API, CLI, or cloud-service questions, use Context7
with network access outside the default sandbox. Run
`npx ctx7@latest library <name> "<specific question>"` first unless a valid
`/org/project` ID was supplied. Then run
`npx ctx7@latest docs <libraryId> "<specific question>"`. Prefer the official
match and use the version-specific ID when the question depends on a version.
Limit each question to three commands and keep secrets out of queries. If the
CLI reports a quota error, report it and suggest `npx ctx7@latest login` or
setting `CONTEXT7_API_KEY`. Refactoring, standalone scripts, business logic
debugging, code review, and general programming questions can use repository
context.
