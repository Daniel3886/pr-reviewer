// Optional review packs, enabled per run with `/review +db +ci` or by default
// in the config (`"packs": ["db"]`). A pack adds a checklist to the prompt and,
// optionally, tools that run in the checks job (no secrets, read-only token).
// Tool commands are defined here, never by the PR, and only run when the
// files they inspect exist.

import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const HADOLINT = 'hadolint/hadolint:v2.12.0';
const ACTIONLINT = 'rhysd/actionlint:1.7.7';
const GITLEAKS = 'zricethezav/gitleaks:v8.24.0';

export const PACKS = {
  db: {
    title: 'Database and migrations',
    category: 'database',
    checklist: `- Migrations (Flyway, Liquibase, Alembic, Prisma, raw SQL): never edit a migration that may already
  have been applied; add a new one. Flag edited or renamed versioned migrations.
- Data safety: DELETE/UPDATE without a narrow WHERE, dropping columns or tables that still hold data,
  adding NOT NULL or UNIQUE to a populated table without first backfilling or cleaning the data
  (and say whether deleting rows instead of backfilling silently loses user data).
- Locking and downtime: long table rewrites, index creation without CONCURRENTLY (Postgres), changes
  that break the currently deployed version of the app during a rolling deploy (expand/contract).
- Schema vs code: entity/ORM mappings that disagree with the migrated schema (nullability, types,
  lengths, enum storage), missing indexes for new query patterns, N+1 queries, missing transactions
  around multi-step writes, wrong transaction boundaries.
- Is there a test that runs the migrations against a real database engine (not only an in-memory one)?`,
  },
  ci: {
    title: 'CI/CD workflows',
    category: 'ci',
    checklist: `- GitHub Actions: third-party actions pinned to a full commit SHA, not a tag or branch.
- A top-level or per-job \`permissions:\` block granting the least needed (default to \`contents: read\`).
- \`pull_request_target\` / \`workflow_run\` workflows that check out or run PR code with secrets.
- Script injection: \`\${{ github.event.* }}\` (titles, branch names, comment bodies) interpolated
  directly into \`run:\` scripts instead of passed through env vars.
- \`actions/checkout\` with \`persist-credentials\` left on when later steps run untrusted code.
- Secrets echoed to logs, caches keyed on untrusted input, missing \`concurrency\` / \`timeout-minutes\`.
- Does CI actually run the tests and build the same artifact that gets deployed?`,
    tools(dir) {
      if (!existsSync(join(dir, '.github/workflows'))) return [];
      return [{
        name: 'actionlint', requires: 'docker',
        run: `docker run --rm --quiet --network none -v "$PWD:/repo:ro" -w /repo ${ACTIONLINT} -no-color`,
      }];
    },
  },
  docker: {
    title: 'Container images',
    category: 'docker',
    checklist: `- Multi-stage build: build tools and sources stay out of the final image.
- Runs as a non-root USER; no needless capabilities; read-only friendly.
- Base image pinned (tag plus digest ideally), small and maintained (distroless, -slim, -alpine, JRE not JDK).
- Layer order for cache hits (dependency manifests copied and resolved before the source).
- .dockerignore exists and excludes .git, build output, local env files and secrets.
- No secrets in ARG/ENV/COPY or left in a layer (even if deleted later).
- HEALTHCHECK or an equivalent probe; exec-form ENTRYPOINT so signals reach the app (graceful shutdown).
- JVM in containers: memory sized from the container limit (-XX:MaxRAMPercentage), not a fixed -Xmx that
  ignores it; same idea for Node (--max-old-space-size) and others.
- docker-compose: no published database ports or default passwords meant for production.`,
    tools(dir) {
      const files = findFiles(dir, (name) => /^Dockerfile(\..+)?$|\.Dockerfile$|^Containerfile$/i.test(name));
      if (!files.length) return [];
      const list = files.map((f) => `"${relative(dir, f)}"`).join(' ');
      return [{
        name: 'hadolint', requires: 'docker',
        run: `for f in ${list}; do echo "== $f"; docker run --rm --quiet -i --network none ${HADOLINT} hadolint --no-color - < "$f" || rc=1; done; exit \${rc:-0}`,
      }];
    },
  },
  security: {
    title: 'Security',
    category: 'security',
    checklist: `- Injection: SQL/JPQL built by string concatenation, shell commands, path traversal, SSRF, unsafe
  deserialization, XXE, template injection.
- AuthN/AuthZ: endpoints that change state without authentication or authorisation checks, IDOR,
  admin APIs reachable from the network they should not be.
- Input validation on every external input (HTTP bodies, query params, network packets, files),
  size limits, and errors that leak stack traces or internals.
- Secrets: hard-coded credentials, keys in config files or tests, secrets logged.
- Framework specifics, e.g. Spring: Actuator endpoints exposed without auth (env, heapdump, beans),
  CSRF, CORS wildcards, H2 console enabled, permissive security filter chains.
- Dependencies: known-vulnerable or unmaintained libraries added by this PR.
- Network services: binding to 0.0.0.0 vs localhost, amplification or abuse (e.g. open DNS resolvers).`,
    tools() {
      return [{
        name: 'gitleaks', requires: 'docker',
        run: `docker run --rm --quiet --network none -v "$PWD:/repo:ro" ${GITLEAKS} dir /repo --redact --no-banner --exit-code 1`,
      }];
    },
  },
  prod: {
    title: 'Production readiness',
    category: 'production',
    checklist: `- Configuration: environment-specific values in profiles/env vars, safe defaults, nothing that only
  works on the author's machine (absolute paths, localhost URLs, dev credentials).
- Failure handling: timeouts and retries (with backoff) on every network call, behaviour when a
  dependency is down, bounded queues and thread pools, no unbounded memory growth.
- Graceful shutdown: in-flight work drained, resources closed, signals handled.
- Observability: useful structured logs at the right level (no secrets, no log spam on hot paths),
  health/readiness endpoints, metrics for the things that will page someone.
- Data durability: backups, idempotent writes, what happens on a crash mid-operation.
- Running as the right user with least privilege (e.g. not root unless the port or feature needs it, and
  then explain why).
- Startup: fails fast and loudly on bad config instead of running half-broken.`,
  },
};

export const PACK_CATEGORIES = [...new Set(Object.values(PACKS).map((p) => p.category))];

export function resolvePacks(requested = [], defaults = []) {
  const names = [...new Set([...(defaults || []), ...(requested || [])].map((n) => String(n).toLowerCase()))];
  const unknown = names.filter((n) => !PACKS[n]);
  if (unknown.length) {
    throw new Error(`Unknown pack ${unknown.map((n) => `\`+${n}\``).join(', ')}. Available: ${Object.keys(PACKS).map((n) => `+${n}`).join(', ')}.`);
  }
  return names;
}

export function packTools(names, dir) {
  const out = [];
  for (const n of names) {
    for (const t of PACKS[n]?.tools?.(dir) || []) out.push({ ...t, pack: n });
  }
  return out;
}

export function packPrompt(names) {
  if (!names.length) return '';
  return (
    '## Extra review packs requested for this run\n' +
    'Apply these checklists to the changed code and to any related files the PR touches. ' +
    `Use the pack's category for findings it produces. Only report items that apply to concrete code.\n\n` +
    names.map((n) => `### +${n}: ${PACKS[n].title} (category \`${PACKS[n].category}\`)\n${PACKS[n].checklist}`).join('\n\n')
  );
}

const SKIP_DIRS = ['node_modules', '.git', 'target', 'build'];

function findFiles(dir, match, depth = 4, skip = SKIP_DIRS) {
  const out = [];
  const walk = (d, level) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (skip.includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) { if (level < depth) walk(p, level + 1); }
      else if (match(e.name)) out.push(p);
    }
  };
  walk(dir, 0);
  return out.sort();
}

export { findFiles };
