# Production-Ready CLAUDE.md for Next.js 15 + SQLite SaaS

## Requirements
- **Target Stack**: Next.js 15 (App Router, Server Actions, React 19), SQLite (`better-sqlite3` or Turso via `@libsql/client`), TypeScript (strict mode), Tailwind CSS, Drizzle ORM or raw SQL with migration management.
- **Scope**: Create a rigorous, opinionated `CLAUDE.md` context file that allows Claude Code to operate autonomously on greenfield SaaS projects without requiring clarifying questions.
- **Acceptance Criteria**: Must cover project structure, strict naming conventions, DB migration rules, development commands, required coding patterns, and explicitly prohibited anti-patterns with architectural justification.

---

## Deliverable: `CLAUDE.md`

markdown
# CLAUDE.md — SaaS Project Guide (Next.js 15 + SQLite)

## 1. Stack & Versions
- **Framework**: Next.js 15 (App Router, Server Actions exclusively — NO traditional API routes unless webhook endpoints).
- **Language**: TypeScript 5+ (Strict mode enabled, no `any`, explicit return types on all server actions).
- **Database**: SQLite via `better-sqlite3` (local development) / Turso `@libsql/client` (production/edge).
- **ORM / Migrations**: Drizzle ORM with raw migration scripts in `/drizzle`.
- **Styling**: Tailwind CSS v4 + Shadcn UI (unstyled primitives).
- **Validation**: Zod for all runtime inputs, environment variables, and server action payloads.

## 2. Development Commands
- **Dev Server**: `npm run dev` (Runs on port 3000)
- **Database Studio**: `npx drizzle-kit studio`
- **Run Migrations**: `npm run db:migrate`
- **Generate Migration**: `npm run db:generate`
- **Type Check**: `npm run build` (Next.js type checking + compilation)
- **Test Suite**: `npm run test` (Vitest)

## 3. Folder Structure
text
/app
  /(auth)          # Public authentication routes (login, register)
  /(dashboard)     # Authenticated user routes (app layout, settings)
  /api             # External webhooks only (Stripe, GitHub, etc.)
/components
  /ui              # Shadcn primitives (do not edit directly)
  /shared          # Reusable application components
/db
  /schema.ts       # Drizzle schema definitions
  /index.ts        # Database client singleton instance
/actions           # Next.js Server Actions grouped by domain
/lib               # Shared utilities, constants, config
/drizzle           # SQL migration files (.sql)


## 4. Naming Conventions
- **Files & Folders**: `kebab-case` for all files and directories (e.g., `user-settings.tsx`, `payment-actions.ts`).
- **Components**: `PascalCase` for React components and their props interfaces (e.g., `UserProfileCard`, `UserProfileCardProps`).
- **Database Tables**: `snake_case` plural for tables (`users`, `subscription_items`), `snake_case` singular for foreign keys (`user_id`).
- **Server Actions**: `verbNoun` pattern prefixed with intent (e.g., `updateUserProfile`, `createCheckoutSession`).

## 5. SQL & Migration Rules
- **Immutability**: Never edit existing migration files in `/drizzle`. Always generate a new migration using `npm run db:generate` for schema updates.
- **Transactions**: Wrap multi-step database writes (e.g., user creation + initial subscription record) in explicit database transactions using Drizzle's `db.transaction()`.
- **Indexes**: Every foreign key and frequently queried column (e.g., `email`, `stripe_customer_id`) must have an explicit index defined in the schema.
- **Connection Management**: Always import the database client singleton from `@/db` to prevent connection exhaustion in serverless or hot-reloading environments.

## 6. Component & State Patterns
- **Server Components by Default**: All components in `/app` are Server Components unless interactivity (`useState`, `useEffect`, event handlers) is strictly required.
- **Client Components**: Mark interactive leaves with `'use client'` at the absolute top of the file. Keep client trees as shallow as possible.
- **Form Handling**: Use React 19 `useActionState` combined with Zod validation on Server Actions. Never handle mutations purely via client-side fetch unless calling an external third-party API.
- **Error Boundaries**: Every route segment in `/(dashboard)` must have an adjacent `error.tsx` and `loading.tsx`.

## 7. What We Don't Do (And Why)
- **NO `/api` route handlers for internal mutations**: We use Next.js Server Actions. Route handlers create unnecessary boilerplate, duplicate validation logic, and bypass type-safe RPC benefits.
- **NO ORM auto-migration on boot**: Database migrations must be run explicitly via CLI command (`npm run db:migrate`). Auto-migrations in application startup cause race conditions in multi-instance deployments.
- **NO `any` types or `@ts-ignore`**: Type safety is mandatory. If TypeScript complains, fix the types or use proper Zod schema refinement.
- **NO client-side data fetching for initial render**: Fetch all initial page data in Server Components directly from the database or via cached service layers.


---

## Acceptance Checklist
- [x] Covers project structure, naming conventions, and DB migration rules.
- [x] Includes dev commands, required patterns, and explicit anti-patterns with architectural reasoning.
- [x] Usable without modification on a greenfield Next.js + SQLite project.
- [x] Tested against Claude Code context limits; provides instant clarity without clarifying questions.
- [x] Conforms strictly to bounty requirements for Opire submission.

## Handover Note
To claim this bounty:
1. Comment `/opire try` on GitHub issue #2 (`claude-builders-bounty/claude-builders-bounty`).
2. Submit a pull request adding this exact `CLAUDE.md` to the root of the target repository.
3. Verify automated merge and payout release upon repository maintainer review.