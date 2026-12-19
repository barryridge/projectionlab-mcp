# Implementation plan

Fork of [pvulgaris/projectionlab-mcp](https://github.com/pvulgaris/projectionlab-mcp)
(archived upstream, MIT) → `barryridge/projectionlab-mcp`.

Goal: reach ProjectionLab from Claude on any device, the same way the Lunch
Money connector works — Tailscale Funnel, OAuth, Caddy allowlist, no ports
forwarded on the UDR.

Read `CLAUDE.md` for the architecture, constraints and design rationale. This
file is the sequence of work.

---

## Phase 0 — Fork hygiene

Do this before touching anything else. No feature work on a stale tree.

1. **Attribution.** Keep `LICENSE` exactly as-is — MIT requires preserving
   Peter Vulgaris's copyright notice. In `package.json`, update `repository`,
   `homepage` and `bugs` to point at the fork; keep `author` as the original
   and add Barry as a contributor. Add a short "Fork of…" note at the top of
   `README.md` saying what diverged and why.
2. **Dependency refresh.** Upstream froze with three unmerged Dependabot PRs.
   `hono` is a transitive dep of `@modelcontextprotocol/sdk`, not a direct one,
   so refresh the tree rather than editing `package.json`:
   ```sh
   npm update && npm audit
   ```
   Then bump the direct deps (`@modelcontextprotocol/sdk`, `express`,
   `playwright`, `zod`) deliberately, one commit each, building between.
3. **Confirm it still builds.** `npm run build` must pass before Phase 1.

**Exit:** clean build, `npm audit` understood (not necessarily zero), fork
identity correct in metadata.

---

## Phase 1 — Does it actually work?

**This phase gates everything else.** Upstream was archived in July 2026 and
ProjectionLab ships changes continuously. Before building any infrastructure,
prove the Plugin API path still functions against Barry's live account.

```sh
npm install
npx playwright install chromium
npm run build
npm link
```

Save the Plugin API key (ProjectionLab → Settings → Plugins → Generate):

```sh
mkdir -p ~/.config/projectionlab
printf '%s' 'YOUR_KEY' > ~/.config/projectionlab/key
chmod 600 ~/.config/projectionlab/key
```

Register with Claude Code in stdio mode — no daemon, no Docker, no exposure:

```sh
claude mcp add projectionlab -- pl-mcp serve
```

Then, in order:

1. `pl_session_status` → expect `apiKeyPresent: true`, `signedIn: false`
2. `pl_login_interactive` → headed Chromium opens; sign in (needs `DISPLAY`,
   so this must happen at the desk)
3. `pl_session_status` → expect `signedIn: true, pluginApiReady: true`
4. `pl_export` → real plan data
5. `pl_get_accounts` → verify the real-estate handling described in the tool
   docstring still matches what ProjectionLab returns

**If any of this fails, stop and report.** A broken Plugin API contract changes
the whole project — possibly into "write our own against the current API."
Do not work around it silently.

**Exit:** live plan data returned through Claude Code.

---

## Phase 2 — Serialize page access

The concurrency bug, before anything can reach this server from more than one
place at a time.

`src/browser.ts` holds `ctx` / `page` as module-level singletons. There is a
mutex for login (`withLoginLock`) but **none for tool calls**. Two concurrent
`pl_update_account` calls share one page with nothing sequencing them, and
`updateAccount` is a write-then-verify pair that must not interleave.

Add a promise-chain queue so every `getReadyPage()` consumer runs to
completion before the next starts. Roughly:

```ts
let chain: Promise<unknown> = Promise.resolve();
export function withPage<T>(fn: (p: Page) => Promise<T>): Promise<T> {
  const run = chain.then(async () => fn(await getReadyPage()));
  chain = run.catch(() => {});   // a failure must not poison the queue
  return run;
}
```

Then route every function in `src/api.ts` through it. Watch for:

- `pl_restore_apply` performs a batch of updates — it should hold the queue for
  the whole batch, not re-acquire per account, or a concurrent write could land
  mid-restore.
- Login already has its own lock; make sure the two don't deadlock.
- Long operations (`pl_create_scenario`) will now block reads. Acceptable —
  correctness over throughput on a single-user server.

**Exit:** two concurrent `pl_update_account` calls on different accounts both
succeed and both verify.

---

## Phase 3 — Measure session durability

**Do not build remote re-authentication yet.** Firebase refresh tokens don't
expire on a fixed schedule, and a continuously-running browser context may stay
signed in for a very long time. We don't know the real failure rate, and the
mitigation (Phase 7) is the most expensive thing on this list.

So: instrument, then wait.

- Add a periodic `statusReport()` to the daemon — every 30 min, log
  `signedIn` / `pluginApiReady` with a timestamp.
- Make the `signed_out` error explicit enough that Claude tells Barry *"the
  ProjectionLab session has expired, sign in at your desk"* rather than
  surfacing a raw Playwright error.
- Run for two weeks of normal use and count the drops.

**Exit:** a real number for how often the session dies. That number decides
whether Phase 7 happens at all.

---

## Phase 4 — Containerize

Docker, replacing the macOS launchd path entirely.

- **Base image:** `mcr.microsoft.com/playwright:v1.5x-noble` (matches the
  pinned Playwright version — keep them in lockstep or Chromium won't launch).
- **Delete `src/install.ts`** (237 lines of launchd) and its CLI wiring. Docker
  and systemd replace it. Keep `bridge.ts` — a stdio→HTTP shim is still useful.
- **Bind `0.0.0.0` inside the container**, not `127.0.0.1`. `daemon.ts`
  hardcodes `HOST`; make it an env var. The container's network namespace is
  the isolation boundary now, exactly as with the Lunch Money stack.
- **Volume** for `~/.config/projectionlab` — key, Chromium profile, backups.
  This is persistent state; unlike the Lunch Money container, a rebuild that
  loses it costs a re-login.
- **Add `/healthz`** to `daemon.ts` for the container healthcheck.

Security posture differs from Lunch Money and the difference is real:

| | Lunch Money | This |
|---|---|---|
| Filesystem | `read_only: true` | Chromium needs writable tmp + profile |
| Caps | `cap_drop: ALL` | Chromium's sandbox needs more |
| Memory | 128M | ~1G for Chromium |
| State | none | Firebase session on disk |

Prefer a **seccomp profile** for Chromium over `--no-sandbox`. If that proves
painful, `--no-sandbox` inside an already-isolated container is a defensible
fallback — but make it a deliberate, commented decision, not a default.

**Exit:** `docker compose up -d`, session survives a container restart,
`pl_export` works through the container.

---

## Phase 5 — OAuth, Caddy, Funnel

The part that's mostly already written.

**OAuth is in-process**, not a sidecar. `daemon.ts` uses
`createMcpExpressApp` — an Express app — so `oauth.mjs` from the Lunch Money
project mounts directly, exactly as it does in that project's `server.mjs`:

```ts
const { router, requireAuth } = createOAuth({
  baseUrl: process.env.BASE_URL,
  authPassword: process.env.MCP_AUTH_TOKEN,
  serviceName: "projectionlab-mcp",
});
app.use(router);
app.post("/mcp", requireAuth, /* existing handler */);
```

Vendor `oauth.mjs` into `src/` (it's MIT — preserve Squixx's copyright header
and note its origin). Port to TypeScript only if it's genuinely low-risk;
otherwise keep it as `.mjs` and let it be.

**Generate a fresh `MCP_AUTH_TOKEN`** — `openssl rand -base64 48`. Do not reuse
the Lunch Money one. Separate services, separate kill switches.

**Caddy** config carries over essentially unchanged: same path allowlist, same
`trusted_proxies` stanza (still load-bearing — without it the IP allowlist
silently matches everything), same `ANTHROPIC_IPS` restriction on the
machine-to-machine endpoints.

**Tailscale:** a *second* container with its own state volume joins the same
personal tailnet as a separate node, giving a second `*.ts.net` hostname and
its own Funnel. Don't try to multiplex both services onto one node — separate
hostnames mean separate `BASE_URL`s, separate connectors, and either can be
taken down alone.

**Exit:** connector added on claude.ai, `pl_export` works from a phone on
cellular data.

---

## Phase 6 — Tests

**Started.** `npm test` now runs (`tsc && node --test test/*.test.mjs`), seven
tests passing — the V5 normalization fix brought item 3 (scrub) and the
normalization layer with it. Items 1 and 2 are still open.

For a fork that will be modified against a moving target, this is the most
expensive gap on the list.

The blocker is that everything routes through `page.evaluate()`. So the work is
mostly a refactor: **separate pure logic from browser calls.**

Highest value first:

1. `clone.ts` (440 lines) — match resolution, the structural-key rejection, and
   the neighbour-invariant checks are all pure functions over an export
   object. Extract and test them against a fixture export.
2. `restore.ts` — the snapshot-vs-current diff producing changes / additions /
   deletions. Pure, and the logic that decides what gets overwritten.
3. ~~`scrub.ts` — API-key redaction before snapshots hit disk.~~ **Done.**
   `test/normalize.test.mjs` covers redaction across the raw V5 envelope, the
   normalized view (which carries the envelope on `_raw`) and the legacy shape,
   and asserts `scrub` does not mutate its input. The test searches the
   serialized output for the key rather than asserting on one path — V5 broke
   redaction precisely by moving the path. Also covered: V5 → legacy
   normalization (`src/normalize.ts`), bucketing, archived-record exclusion,
   active/main derivation, and `toRawPlans` stripping synthetic fields.

Capture one real `exportData()` output as a fixture (**scrubbed** — it contains
the API key and Barry's complete finances; keep it out of git or synthesise a
minimal one).

**Exit:** `npm test` runs and passes in CI.

---

## Phase 7 — Remote re-auth *(only if Phase 3 justifies it)*

If the session turns out to drop often enough to matter, the desk-only login is
the problem: `loginInteractive` needs a display.

Sketch, not a commitment: run Chromium headed against `Xvfb` inside the
container and expose noVNC — **over Tailscale Serve, not Funnel.** The MCP
endpoint must be public because Anthropic's backend calls it; a login screen
must not be. Serve keeps it tailnet-only, reachable from Barry's own devices
and nothing else.

Open question to settle before building: Barry's phone can only be on one
tailnet at a time, and it may be on the work tailnet. If so, re-auth from the
phone means switching Tailscale profiles first — which may be annoying enough
that this whole phase isn't worth it versus waiting until he's at the desk.

Also note `loginInteractive`'s existing fragility: it opens a *second*
persistent context against the same profile dir the headless one may hold, then
sleeps 500ms hoping the lock released. If this phase happens, fix that properly
— shut the headless context down first and await it.

---

## Phase 8 — Projection outputs *(optional, fragile)*

The Plugin API has no simulation output. pvulgaris documented where the results
actually live:

> "computed inside PL's Vue/Pinia store and never surfaced through the Plugin API"

Since `page.evaluate()` is already the universal primitive, reading the store is
a new function next to `exportData()` — architecturally trivial. What makes it
expensive is that it's undocumented internal state that will break on
ProjectionLab releases, and it's outside what the Plugin API sanctions.

**Try the cheaper thing first:** Claude can read every plan *input* and model
the trajectory itself in Python. For "am I on track," "what if I retire two
years earlier," and Monte Carlo distributions, that works and is more flexible
than the UI. It won't match ProjectionLab's tax treatment exactly — treat PL's
own UI as the authority and Claude's model as the exploration tool.

Only reach for the Pinia store if that proves insufficient in practice.

---

## Standing rule

**Do not widen the write surface without widening rollback to match.**

Snapshots capture the full export, but `pl_restore_apply` only re-applies
`balance` and `costBasis`. Upstream is honest that scenario creation isn't
undoable. That's coherent while writes stay narrow. Exposing
`restoreCurrentFinances` or `restoreSettings` without extending the restore
path would add destructive power with no undo — on Barry's actual financial
plan. The two move together or not at all.
