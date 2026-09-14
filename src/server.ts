/**
 * MCP server setup. Registers all ProjectionLab tools.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import {
  plExport,
  plGetAccounts,
  plGetAccount,
  plGetMilestones,
  plGetIncomeExpenses,
  plGetMonteCarlo,
  plGetWithdrawalStrategy,
  plGetTaxVariables,
} from "./tools/export.js";
import { plUpdateAccount } from "./tools/update.js";
import { plSnapshot, plListSnapshots, plSnapshotStats } from "./tools/snapshot.js";
import { plRestorePreview, plRestoreApply } from "./tools/restore.js";
import { plSessionStatus, plValidateKey, plReloadSession, plLoginInteractive } from "./tools/session.js";
import { plCreateScenario } from "./tools/clone.js";
import { plDeleteScenario, plGetPlanEvents } from "./tools/plan_admin.js";

function jsonContent(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errorContent(err: any) {
  const msg = String(err?.message ?? err);
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: `Error: ${msg}` }],
  };
}

function safeTool<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      const result = await fn(args);
      return jsonContent(result);
    } catch (err) {
      return errorContent(err);
    }
  };
}

const planIdShape = {
  plan_id: z
    .string()
    .optional()
    .describe("Plan id to read from. Defaults to the active plan."),
};

export function createServer(): McpServer {
  const server = new McpServer(
    { name: "projectionlab-mcp", version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS },
  );

  // Diagnostics — always available, never throw.
  server.tool(
    "pl_session_status",
    "Diagnostics. Returns whether the API key file is present, whether the browser context is alive, whether the user is signed in, and whether the plugin API is registered. Never throws — call this first if anything looks off.",
    {},
    safeTool(plSessionStatus),
  );

  server.tool(
    "pl_validate_key",
    "Cheap auth probe — calls validateApiKey() upstream. Returns { valid: boolean, error?: string }. Use before bulk writes to fail fast on a stale key.",
    {},
    safeTool(plValidateKey),
  );

  server.tool(
    "pl_reload_session",
    "Close the in-memory browser context and re-launch a fresh one against the on-disk persistent profile. Use after the user runs `pl-mcp login` so newly-written Firebase cookies take effect — without this, the server keeps using the stale auth state from when its browser was first launched. Returns the same shape as pl_session_status.",
    {},
    safeTool(plReloadSession),
  );

  server.tool(
    "pl_login_interactive",
    "Open a headed browser window for the user to sign into ProjectionLab (Firebase auth). The server temporarily shuts down its headless Chromium, opens the visible login window, polls for sign-in, and then re-launches its headless context against the freshly-signed-in profile. Other tool calls during login are rejected with `login_in_progress`. Use this whenever pl_session_status reports signedIn:false — no separate CLI command needed.",
    {
      timeout_seconds: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("How long to wait for the user to complete sign-in. Defaults to 300 (5 minutes)."),
    },
    safeTool(plLoginInteractive),
  );

  // Reads.
  server.tool(
    "pl_export",
    "High-level snapshot of the user's ProjectionLab plan: top-level counts, per-plan account-type breakdowns, withdrawal strategy id, filing status. Use this for orientation; reach for the scoped pl_get_* tools for specific data.",
    {},
    safeTool(plExport),
  );

  server.tool(
    "pl_get_accounts",
    "Today-account roster: every savings, investment, and asset account with its id (the id required by pl_update_account), name, type, owner, balance, and (where applicable) costBasis. For real-estate assets, PL stores loan balance in `balance` and market value in `amount`; this tool also returns a nested `realEstate` block with `marketValue`, derived `netEquity`, `loan` (apr / monthly payment / interest type / compounding — only when financed), and `propertyTax` / `insurance` / `maintenance` / `monthlyHOA` rates plus `appreciation`. The `realEstate` block is sourced from the active plan's asset event (what the UI tile shows) when one exists for the asset; `realEstate._source` indicates `active-plan-event` or `today-record`, and `realEstate.overriddenFields` lists fields the user has explicitly overridden on the plan side. Mortgages don't appear as separate debt accounts — they hang off the asset row.",
    {},
    safeTool(plGetAccounts),
  );

  server.tool(
    "pl_get_account",
    "Look up a single account by id or by case-insensitive name substring. If multiple accounts match the name, returns them all as `candidates` so the caller can disambiguate with the user.",
    {
      id: z.string().optional().describe("Today-account id"),
      name: z.string().optional().describe("Case-insensitive substring of account name"),
    },
    safeTool(plGetAccount),
  );

  server.tool(
    "pl_get_milestones",
    "Plan milestones (title, year, age, type, completed).",
    planIdShape,
    safeTool(plGetMilestones),
  );

  server.tool(
    "pl_get_income_expenses",
    "Plan-level income and expense events (name, amount, frequency, owner, year range, type).",
    planIdShape,
    safeTool(plGetIncomeExpenses),
  );

  server.tool(
    "pl_get_monte_carlo",
    "Plan Monte Carlo settings.",
    planIdShape,
    safeTool(plGetMonteCarlo),
  );

  server.tool(
    "pl_get_withdrawal_strategy",
    "Active withdrawal strategy id, enabled state, spend mode, income config, and the nested config block for the active strategy.",
    planIdShape,
    safeTool(plGetWithdrawalStrategy),
  );

  server.tool(
    "pl_get_tax_variables",
    "Plan tax variables: filing status, capital gains and dividend modes/rates, income tax mode/rate, Medicare/IRMAA, TCJA reversion, estate, wealth tax mode.",
    planIdShape,
    safeTool(plGetTaxVariables),
  );

  server.tool(
    "pl_get_plan_events",
    "Return the raw events array for a plan and collection (or all collections if omitted). Use this to discover event ids and back-references before constructing pl_create_scenario modifications. Defaults to the active plan.",
    {
      plan_id: z.string().optional().describe("Plan id (from pl_export). Defaults to the active plan."),
      collection: z
        .enum(["income", "expenses", "assets", "accounts", "priorities"])
        .optional()
        .describe("Which event collection to return. Omit for all."),
    },
    safeTool(plGetPlanEvents),
  );

  // Write.
  server.tool(
    "pl_update_account",
    "Atomically update fields on one account. Auto-snapshots before mutating (so the change is reversible via pl_restore_apply). Pass either `id` (preferred) or `name` (case-insensitive substring; multi-match returns candidates instead of writing). `fields` may include `balance` and/or `costBasis`. The call snapshots, resolves the account, sends the update, then re-reads to verify; returns { verified, beforeFields, observedFields, writeError, snapshot }. ALWAYS confirm with the user before calling — name the exact account, field, current value, and new value, and wait for a literal 'yes'.",
    {
      id: z.string().optional().describe("Today-account id (from pl_get_accounts)"),
      name: z.string().optional().describe("Case-insensitive substring of account name (alternative to id)"),
      fields: z
        .record(z.string(), z.unknown())
        .describe('Fields to update, e.g. { "balance": 125000 } or { "balance": 125000, "costBasis": 90000 }'),
      skip_snapshot: z
        .boolean()
        .optional()
        .describe(
          "If true, skip the pre-write snapshot. Only use when the caller has just snapshotted (e.g., pl_restore_apply doing a batch). Defaults to false.",
        ),
    },
    safeTool(plUpdateAccount),
  );

  // Scenarios — atomic clone-with-modifications, plus delete.
  server.tool(
    "pl_create_scenario",
    "Append a cloned plan (optionally with field-level modifications) for what-if analysis. Use this to create scenarios the user can compare in PL's UI (e.g., 'Mortgage Paid Off 2026' vs Baseline). Source defaults to the active plan; `new_name` is required and must not collide (case-insensitive trim). `modifications` is an array of { kind: 'set_event_fields', collection, match, fields } operations applied to the cloned plan. The call snapshots first, dry-runs all match resolutions, writes via the Plugin API's restorePlans, then re-exports to verify neighbor invariants (other plans unchanged, today.* rosters unchanged, active plan unchanged, modifications observed). ALWAYS confirm with the user before calling — name the source plan, the new name, and summarize each modification's before/after; wait for a literal 'yes'. Snapshot rollback does NOT undo scenario creation — use pl_delete_scenario to remove.",
    {
      source_plan_id: z
        .string()
        .optional()
        .describe("Plan id to clone from (from pl_export). Defaults to the active plan."),
      new_name: z.string().describe("Name for the new scenario plan. Must be unique (case-insensitive trim)."),
      modifications: z
        .array(
          z.object({
            kind: z.literal("set_event_fields"),
            collection: z.enum(["income", "expenses", "assets", "accounts", "priorities"]),
            match: z.object({
              id: z.string().optional(),
              name: z.string().optional(),
              type: z.string().optional(),
              assetId: z.string().optional(),
              accountId: z.string().optional(),
            }),
            fields: z.record(z.string(), z.unknown()),
          }),
        )
        .optional()
        .describe(
          "Field-level edits applied to the cloned plan. `match` keys AND together and must resolve to exactly one event. `fields` rejects structural keys (id, key, _meta, planPath, id-refs).",
        ),
    },
    safeTool(plCreateScenario),
  );

  server.tool(
    "pl_delete_scenario",
    "Delete a plan by id. id-only (no name lookup) because deletion is irreversible — snapshot rollback does NOT restore deleted plans. The agent must look up the id via pl_export FIRST and surface name+id to the user before calling. Refuses to delete the active plan or the last remaining plan. Includes a freshness gate against concurrent UI edits. ALWAYS confirm with the user — name the plan (id and name), event counts, and remaining plan count; wait for a literal 'yes'.",
    {
      id: z.string().describe("Plan id (from pl_export). Required — no default."),
    },
    safeTool(plDeleteScenario),
  );

  // Snapshots & rollback.
  server.tool(
    "pl_snapshot",
    "Full exportData written to a timestamped JSON file under PROJECTIONLAB_BACKUPS_DIR (default ~/.config/projectionlab/backups/). Returns { path, bytes, takenAt }. The Plugin API key is automatically redacted before write. Use pl_restore_preview / pl_restore_apply to roll back from a snapshot.",
    {
      destination: z
        .string()
        .optional()
        .describe("Override the backup directory. Defaults to PROJECTIONLAB_BACKUPS_DIR."),
    },
    safeTool(plSnapshot),
  );

  server.tool(
    "pl_list_snapshots",
    "List recent snapshots (most recent first). Each entry includes { index, path, takenAt, ageSeconds, bytes }. Index 0 = most recent — useful as the n_back arg to pl_restore_preview / pl_restore_apply (which uses 1-based: n_back: 1 means index 0).",
    {
      limit: z.number().int().positive().optional().describe("Maximum entries to return (default 20)."),
    },
    safeTool(plListSnapshots),
  );

  server.tool(
    "pl_snapshot_stats",
    "Aggregate diagnostics over all snapshots in the backups directory: { count, totalBytes, oldest, newest }. Use to monitor disk growth and decide when to prune (no auto-prune in v1; prune manually with `rm`).",
    {},
    safeTool(plSnapshotStats),
  );

  server.tool(
    "pl_restore_preview",
    "Read-only preview of what pl_restore_apply would do. Provide exactly one of `snapshot_path`, `n_back` (1 = most recent snapshot), or `before_time` (ISO 8601). Returns { snapshot, changes, additions, deletions } where changes lists per-account before/after for balance and costBasis. Additions (accounts that exist now but not in the snapshot) and deletions (in snapshot, not now) are surfaced but not acted upon — restore is balance/costBasis only. Always preview before applying.",
    {
      snapshot_path: z.string().optional().describe("Absolute path to a snapshot JSON file."),
      n_back: z.number().int().positive().optional().describe("How many snapshots back to restore. 1 = most recent."),
      before_time: z.string().optional().describe("ISO 8601 timestamp; restores from the most recent snapshot taken at or before this time."),
    },
    safeTool(plRestorePreview),
  );

  server.tool(
    "pl_restore_apply",
    "Apply the restore previewed by pl_restore_preview. Same arg shape (exactly one of snapshot_path / n_back / before_time). Takes one pre-restore snapshot covering the entire batch, then re-applies each changed account's balance and (where present) costBasis via pl_update_account with skip_snapshot=true. Returns { snapshot, preRestoreSnapshot, applied, additions, deletions }. ALWAYS run pl_restore_preview first and confirm the change list with the user (literal 'yes') before calling this.",
    {
      snapshot_path: z.string().optional().describe("Absolute path to a snapshot JSON file."),
      n_back: z.number().int().positive().optional().describe("How many snapshots back to restore. 1 = most recent."),
      before_time: z.string().optional().describe("ISO 8601 timestamp; restores from the most recent snapshot taken at or before this time."),
    },
    safeTool(plRestoreApply),
  );

  return server;
}
