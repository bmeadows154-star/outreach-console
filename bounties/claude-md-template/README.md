# CLAUDE.md starter — Next.js 15 + SQLite

One file that tells Claude Code how your SaaS is built, so it stops inventing a
structure you did not choose.

## Install

Copy `CLAUDE.md` into the root of your repository:

```sh
cp CLAUDE.md /path/to/your-project/CLAUDE.md
```

Commit it. Claude Code reads it at the start of every session in that project.

It assumes one file it does not ship: `vitest.config.ts`. Vitest does not read
tsconfig, so `@/` imports — and the `server-only` marker the file tells you to
put on the database client — both fail `npm run test` until you alias them to
the project root and to an empty stub. §2 of the file says this; create the
config before you trust a passing test command.

## Make it yours (5 minutes)

The file is opinionated on purpose — vague rules are ignored. Edit these first,
because they are the parts most likely to differ from your project:

1. **§1 Stack** — swap Turso for `better-sqlite3` everywhere, or drop Drizzle for
   raw SQL, if that is what you actually run. Keep the `@types/node` line: on a
   fresh `create-next-app@15` project Vitest will not install until you have.
2. **§2 Commands** — replace the script names with the ones in your
   `package.json`. If a command here does not exist, Claude will run it and fail.
3. **§3 Structure** — delete folders you do not have. A path that does not exist
   is worse than no path at all.
4. **§7 Don't** — this is the section that changes behaviour most. Add the two or
   three things you keep correcting in review.

Delete any rule you do not agree with. A CLAUDE.md that argues with your
codebase produces confident, wrong edits.

## What it is not

It is a written context file, not a tool: nothing to install, nothing that runs.
It does not lint, test or enforce anything — it shapes what the model writes
before you read it. Every rule assumes App Router and Server Actions; on the
Pages Router most of §5 and §6 will be wrong, so rewrite them rather than
following them.

## What was actually run

The commands, paths and rules were exercised on a fresh scaffold on 2026-12-04:
Next.js 15.5.29 (App Router, Turbopack and webpack builds), React 19.1,
better-sqlite3 13.2, drizzle-orm 0.45 with drizzle-kit 0.31, Zod 4 and
Vitest 5. `db:generate` and `db:migrate` produced and applied a migration,
`npm run build` failed on a deliberate type error and passed without it, the
built server rendered live row counts, and `npm run test` passed. Three rules
in the file exist because the first draft was wrong in ways only a real run
showed: the `@types/node` pin, ORM-only defaults, and statically prerendered
database pages.

If it does not save you the review comments it promises, ask for a refund.
