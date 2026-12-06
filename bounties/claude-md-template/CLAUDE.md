# CLAUDE.md — SaaS Project Guide (Next.js 15 + SQLite)

Project context for Claude Code. Read this before touching any file. If a rule
here conflicts with your instinct, the rule wins; if it conflicts with the
codebase, stop and ask instead of rewriting the codebase to match.

## 1. Stack & Versions

- **Framework**: Next.js 15, App Router, Server Actions for all mutations.
- **Language**: TypeScript 5+, `strict: true`, no `any`, explicit return types on every exported function.
- **Database**: SQLite via `better-sqlite3` in development, Turso `@libsql/client` in production.
- **ORM / Migrations**: Drizzle ORM; SQL migrations live in `/drizzle`.
- **Styling**: Tailwind CSS v4 + Shadcn UI primitives.
- **Validation**: Zod for every runtime input — server action payloads, environment variables, webhook bodies.
- **Toolchain truths**: `@types/node` must be `^22` or newer. `create-next-app@15` writes `^20`, and Vitest 5 then refuses to install (`ERESOLVE`), so bump it before adding Vitest. `better-sqlite3` is already in Next's default `serverExternalPackages` list, so the database driver works in `next build` and `next start` with no `next.config.ts` change; add `serverExternalPackages` only for a native module that is *not* on that list.

## 2. Development Commands

- `npm run dev` — `next dev`, port 3000
- `npm run build` — production build, and the type-check gate: a single TS error fails the build
- `npm run test` — `vitest run`
- `npm run db:generate` — `drizzle-kit generate`: diff `db/schema.ts`, write a new `.sql` file to `/drizzle`
- `npm run db:migrate` — `drizzle-kit migrate`: apply pending migrations, reading `drizzle.config.ts` and `.env`
- `npx drizzle-kit studio` — browser UI for the local database. It serves nothing on the local port; it opens `https://local.drizzle.studio`, so it needs internet, and it binds `0.0.0.0` by default — pass `--host 127.0.0.1`.

`vitest.config.ts` must exist with two aliases, or `npm run test` fails on the
first import: `@/` is not resolved by Vitest (it is a Next/tsconfig concept),
and `server-only` throws the moment Vitest loads it. Alias `@` to the project
root and `server-only` to an empty stub file.

## 3. Folder Structure

```
/app
  /(auth)          public authentication routes (login, register)
  /(dashboard)     authenticated routes (app layout, settings)
  /api             external webhooks only (Stripe, GitHub); no internal mutations
/components
  /ui              Shadcn primitives — do not edit directly
  /shared          reusable application components
/db
  schema.ts        Drizzle schema definitions
  index.ts         database client singleton
/actions           server actions, grouped by domain
/lib               utilities, constants, config
/drizzle           generated SQL migrations
/__tests__         Vitest specs
drizzle.config.ts  schema path, migration output, database url
```

## 4. Naming Conventions

- **Files and folders**: `kebab-case` (`user-settings.tsx`, `payment-actions.ts`).
- **Components**: `PascalCase`, props interface named `<Component>Props`.
- **Tables**: `snake_case` plural (`users`, `subscription_items`); foreign keys `snake_case` singular (`user_id`).
- **Server actions**: verb-first, intent-revealing (`updateUserProfile`, `createCheckoutSession`).

## 5. SQL & Migration Rules

- **Never edit an applied migration.** Schema change means `npm run db:generate`, then `npm run db:migrate`.
- **Wrap multi-step writes in a transaction** with `db.transaction()` — for example creating a user and their first subscription row together.
- **Index every foreign key** and every column you filter or sort on (`email`, `stripe_customer_id`).
- **Import the client singleton from `@/db`.** Constructing a new client per request exhausts file handles under hot reload and in serverless.
- **Give required columns a database-level default, not `$defaultFn`.** `$defaultFn` runs in the ORM only: the generated migration has no `DEFAULT`, so every raw `INSERT` — a seed script, a psql/better-sqlite3 console, another service — fails `NOT NULL`. Use `` .default(sql`(unixepoch())`) `` for timestamps so the column is valid to every client, and keep `$defaultFn` for values only your app can compute.

## 6. Component & State Patterns

- **Server Components by default.** A component becomes a Client Component only when it needs state, effects or event handlers.
- **Client leaves stay shallow.** Put `'use client'` on the smallest interactive component, never on a route or layout.
- **Mutations** go through a Server Action plus `useActionState`, with the same Zod schema validating on the server. Do not mutate through client-side `fetch` unless calling a third-party API.
- **Any page that reads the database opts out of static rendering.** A Server Component with no dynamic API in it is prerendered at build time: the rows it read are baked into the HTML and the page never updates, while the database moves on. Export `const dynamic = 'force-dynamic'` (or set `revalidate`) on every route whose content comes from the database, and confirm the route shows as dynamic (`ƒ`) in the build output.
- **Every route segment under `/(dashboard)`** ships an `error.tsx` and a `loading.tsx`.

## 7. What We Don't Do (And Why)

- **No `/api` route handlers for internal mutations.** They duplicate validation and throw away type-safe RPC. Route handlers exist for inbound webhooks only.
- **No migrations at boot.** Two instances starting at once race each other; migrations are a deploy step, run explicitly.
- **No `any`, no `@ts-ignore`, no non-null `!` to silence the compiler.** Fix the type or model the case with Zod. A suppressed error is a runtime bug you have deferred.
- **No client-side fetching for first render.** Load initial data in the Server Component, from the database or a cached service layer.
- **No stale-by-construction pages.** If the data changes and the page does not, that is a caching bug, not a design choice.
- **No new dependency** for something the standard library or an installed package already does. Ask before adding one.
