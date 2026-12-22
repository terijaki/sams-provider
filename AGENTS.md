# Project Guidelines

Instructions for AI coding agents working in this repository.

## Quick Overview

- **SAMS provider:** event-fed volleyball data service. Syncs SAMS, stores a provider-owned read model, and publishes projection events to consumer apps.
- **No public read API.** Consumers receive SQS events and serve their own local projections.
- **Infra:** AWS CDK stacks in `lib/stacks/` + `bin/cdk.ts`. Shared constructs live in `lib/construct/` and `lib/db/`.
- **Domain:** testable sync/refresh/event code in `src/`.
- **Lambdas:** thin handlers in `lambda/`.

## Commands

- **Install:** `bun install` (CI: `bun install --frozen-lockfile`)
- **Lint / format / typecheck:** `bun lint` / `bun fmt --check` / `bun check` (or `bun lint --fix` / `bun fmt` to write)
- **Tests:** `bun test` / `bun run test` (Phase 2 — Vitest/Vite removed; oracle suites via `bun run test:oracle`)
- **Full gate:** `bun run verify`
- **CDK:** `varlock run -- bunx cdk synth` and `varlock run -- bunx cdk deploy --all --concurrency 4` (independent stacks in parallel; app has at most five)
- **Shared account stacks (OIDC + budget, not in `--all`):** local `varlock run -- bun run cdk:deploy:shared` for the **dev** account; prod CI deploys them after merge to `main`.
- **Register a consumer club (prod by default):** `varlock run -- bun run register --club "Club Name" --account 123456789012`. Use `--environment dev` only for internal tests. See `src/cli/README.md`.

Use **Bun 1.5** (pinned in `.bun-version`; `packageManager: bun@1.5.0`) for install, lint, format, typecheck, and tests. Prefer `varlock run -- bun …` / `bunx cdk …` over removed vite-plus/`vp` / Vitest entrypoints. Do not put an npm-style `--` between `bun run <script>` and its flags. `AGENT=1` (and `--only-failures`) quiet passing output for agents.

## DynamoDB data migrations

- Prefer **read-path compatibility** and **expand-and-contract** schema changes so production rarely needs a one-off data migration.
- When a backfill or data migration is genuinely required, add `migrations/<YYYY-MM-DD>-<slug>.ts` with `defineMigration({ id, phase, risk, description, reason?, dryRun, apply })` instead of ad-hoc `[DO NOT MERGE]` scripts.
- Register **expand** / backfill steps as `risk: "low"` (`pre-deploy` or `post-deploy` as appropriate) so deploy workflows auto-run them with ledger locking in `SamsDataTable` (`pk = MIGRATION#<id>`, `sk = MIGRATION`; no GSI / ttl).
- Register **destructive** or contract steps as `risk: "high"` with a non-empty `reason` (risk + rollback). They never auto-apply; run **Run DynamoDB migration** (`workflow_dispatch`) dry-run → owner approval → apply. PRs that touch `migrations/**` or the migration runner/workflow receive the `critical-path` label.
- Deploy stays fail-closed if a ledger row is `running`. Recover with `bun migrations/cli.ts --mode unlock --id <id> --confirm` (apply did not finish) or `--mode mark-done --id <id> --confirm` (apply already succeeded), or the same modes on **Run DynamoDB migration**. Do not hand-edit ledger items.

## Conventions

- Formatting and linting via Bun 1.5 native `bun fmt` / `bun lint` (configured in `bunfig.toml`).
- Strings: double quotes, semicolons, 2-space indentation.
- Dates: native `Date` via `src/date/wall-clock.ts` for SAMS Berlin-local (`Europe/Berlin`) date/time strings.
- Prefer `for...of` over `.forEach`.
- Never cast as `unknown` or `any`.
- Secrets: Varlock only. Runtime Lambdas read `/sams-provider/sams/api-key` from SSM; do not bake the key into Lambda environment variables. Sentry uses the CDK-injected `SENTRY_DSN` Lambda environment variable (public client DSN from `utils/cdk-sentry.ts`; set `SENTRY_DSN=off` at synth time to disable locally).
- Do not mention other club apps in code or comments.

## AWS accounts

Two accounts: **dev** (`449952321849`, internal testing) and **prod** (`550271577754`, public consumer registrations). GitHub Actions uses Environments `dev` / `prod` with the same secret name `AWS_ROLE_ARN`. Shared stacks are not part of `cdk deploy --all`. Prod CI deploys them after merge to `main`; the dev account still uses local `cdk:deploy:shared`. See `docs/SETUP.md`.

## Agent skills

Agent workflows live in `.agents/skills/`. Invoke them when the user names a skill or the task matches a skill description.

### Issue tracker

Issues are tracked in **GitHub Issues** — use the `gh` CLI (`gh issue create`, `gh issue view`, `gh issue list`, `gh issue comment`, `gh issue close`). Infer the repo from `git remote -v`.

For `/to-tickets`: link sub-issues with `gh api repos/<owner>/<repo>/issues/<parent>/sub_issues -X POST --input -` (pass `sub_issue_id` as the child's database `.id`, not `#number`). Wire blockers with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -f issue_id=<blocker-db-id>`.

### Domain docs

This repository is configured as single-context: root `CONTEXT.md` and `docs/adr` are the domain sources. See [`docs/agents/domain.md`](docs/agents/domain.md).

### Consumer documentation

Club-facing docs: root README, `docs/consumers/`, and `packages/sams-provider-events/README.md`. See [`src/AGENTS.md`](src/AGENTS.md) for scope and tone — keep maintainer workflow out of consumer-facing pages.

## PR merge gate

Order:

1. **Implement, CI green.** Finish the change and wait until required checks pass.
2. **Bugbot once when truly ready.** Comment `bugbot run` once when the PR is ready for review. Bugbot runs only when mentioned; never on an already-reviewed commit. Rerun only after a substantial fix.
3. **Batch findings.** Collect all Bugbot and CI findings and fix them in one batch.
4. **Independent review of the final commit.** A fresh, separate agent on the Auto model that did not write the code reviews the final commit. It posts a short report in the PR, with no personal names and no mention of who reviewed or wrote it, covering:
   - what the PR does (including what the diff does not spell out)
   - the safety fact (the one fact it is safe because of, marked proven by a test or script, or unproven)
   - blast radius
   - damage if wrong and who would notice
   - complexity (`small` / `medium` / `large`, and whether it should have been split)
   - door type (`two-way` = revert/redeploy undoes it; `one-way` = data migration or deletion, schema change, breaking API change, messages to users, production permissions)
   - testing needed
   - whether all Bugbot findings were handled
   - verdict (`approve` or `changes needed`) plus risk tier

   Changes needed → fix in one batch and rerun the review on the new final commit.

5. **Merge or hand over by tier.**

Risk tiers:

- **Low** — two-way door with small blast radius: the Engineering agent may merge once CI is green, the review approves, and needed testing is done.
- **High** — one-way door, large blast radius, or high complexity: hand to the owner, who merges.
- **Critical path** — any change to auth and sign-in, payments and billing, permissions and roles, personal data, or secrets: an agent never merges it; the owner always merges; such PRs get the `critical-path` label.

If Engineering and the reviewer disagree on the tier, the higher one wins.

### Critical-path paths

Keep this list identical to `.cursor/rules/pr-merge-gate.mdc` and `.github/workflows/critical-path-label.yml`:

- `.env.schema` — Varlock secret schema (`SAMS_API_KEY`, alert email)
- `env.d.ts` — generated sensitive env types from Varlock
- `utils/sams-client.ts` — SAMS client constructed from the API key
- `utils/github-oidc.ts` — GitHub Actions OIDC trust subjects and deploy role ARNs
- `src/config/schema.ts` — SSM paths including `/sams-provider/sams/api-key` and runtime secret shape
- `src/config/load.ts` — loads the SAMS API key SecureString from SSM
- `src/cli/register.ts` — prod consumer registration and EventBridge delivery permissions
- `lib/stacks/github-oidc.ts` — account IAM role GitHub Actions assumes to deploy
- `lib/stacks/event.ts` — cross-account event delivery IAM role
- `lib/stacks/sync.ts` — Lambda IAM grants for the SAMS API key SSM parameter
- `lib/db/entities/sams/roster.ts` — stored player/official personal names
- `lib/db/schemas.ts` — roster player/official schemas
- `src/sync/roster-mapping.ts` — maps SAMS roster people into the read model
- `src/sync/teams.ts` — roster fetch/map/upsert orchestration for player and official data
- `lib/db/repositories/sams-rosters-repository.ts` — roster PII persistence
- `src/projections/team-roster.ts` — roster projections published to consumers
- `packages/sams-provider-events/src/schemas.ts` — consumer event schemas including roster people
- `packages/sams-provider-events/src/types.ts` — consumer event types including roster people
- `migrations/**` — DynamoDB migration modules and runner
- `.github/workflows/verify-and-deploy.yml` — deploy job assumes `AWS_ROLE_ARN`
- `.github/workflows/destroy-branch-stacks.yml` — destroy job assumes `AWS_ROLE_ARN`
- `.github/workflows/run-migration.yml` — high-risk migration workflow_dispatch
- `.github/workflows/critical-path-label.yml` — labeling gate itself; changes must be owner-merged
