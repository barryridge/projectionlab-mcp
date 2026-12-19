/**
 * Thin wrappers around window.projectionlabPluginAPI methods. Each function
 * takes care of injecting the API key (passed as a page.evaluate argument,
 * never string-interpolated, to avoid any escaping bugs) and returns the raw
 * upstream value. Field projection / scrubbing happens in the tool layer.
 */

import { withPage } from "./browser.js";
import { readApiKey } from "./config.js";
import { normalizeExport, toRawPlans, type PLExport } from "./normalize.js";

export type { PLExport } from "./normalize.js";

/**
 * Raw upstream exportData payload, exactly as PL returns it. Use this for
 * snapshots (so they stay importable via PL's own Restore). Everything else
 * should use exportData(), which returns the normalized legacy-compatible view.
 */
export async function exportRaw(): Promise<any> {
  const key = readApiKey();
  return withPage(async (page) => {
    return await page.evaluate(async (k: string) => {
      return await (window as any).projectionlabPluginAPI.exportData({ key: k });
    }, key);
  });
}

/** Normalized export (see normalize.ts). Works for both V5 and legacy PL. */
export async function exportData(): Promise<PLExport> {
  return normalizeExport(await exportRaw());
}

export interface UpdateAccountResult {
  writeError: string | null;
  observed: any | null;
}

export async function updateAccount(
  id: string,
  fields: Record<string, unknown>,
): Promise<UpdateAccountResult> {
  const key = readApiKey();
  return withPage(async (page) =>
    page.evaluate(
      async ({ k, accountId, payload }) => {
        const api = (window as any).projectionlabPluginAPI;
        let writeError: string | null = null;
        try {
          await api.updateAccount(accountId, payload, { key: k });
        } catch (e: any) {
          writeError = String(e?.message ?? e);
        }
        // V5: the Plugin API mutates the live store; make sure the change is
        // flushed to the server before we report success. Best-effort — if
        // the internal store isn't where we expect, fall through and rely on
        // PL's own autosave.
        if (!writeError) {
          try {
            const pinia = (document.querySelector("#app") as any)?.__vue_app__?.config
              ?.globalProperties?.$pinia;
            const saving = pinia?._s?.get("appDataSaving");
            if (saving?.markCurrentFinancesDirty && saving?.savePendingChanges) {
              saving.markCurrentFinancesDirty({ warnBeforeUnload: false });
              await saving.savePendingChanges();
            }
          } catch (e: any) {
            writeError = `write applied but save flush failed: ${String(e?.message ?? e)}`;
          }
        }
        const data = await api.exportData({ key: k });
        let acct: any = data?.documents?.currentFinances?.accounts?.[accountId] ?? null;
        if (!acct) {
          const all = [
            ...(data?.today?.savingsAccounts || []),
            ...(data?.today?.investmentAccounts || []),
            ...(data?.today?.assets || []),
            ...(data?.today?.debts || []),
          ];
          acct = all.find((a: any) => a.id === accountId) || null;
        }
        return { writeError, observed: acct };
      },
      { k: key, accountId: id, payload: fields },
    ),
  );
}

export interface RestorePlansResult {
  writeError: string | null;
}

/**
 * Whole-section replace of `plans`. The Plugin API's restorePlans internally
 * runs both a store-replace and a syncPlans pass; we can't separate them from
 * outside, so a single writeError covers both. Callers must verify via a
 * re-exportData() after this returns.
 */
export async function restorePlans(
  newPlans: any[],
  format: PLExport["_format"] = "v5",
): Promise<RestorePlansResult> {
  // Never send normalization-only fields (active/main) back upstream.
  newPlans = toRawPlans(newPlans, format ?? "v5");
  const key = readApiKey();
  return withPage(async (page) =>
    page.evaluate(
      async ({ k, payload }) => {
        const api = (window as any).projectionlabPluginAPI;
        try {
          await api.restorePlans(payload, { key: k });
          return { writeError: null };
        } catch (e: any) {
          return { writeError: String(e?.message ?? e) };
        }
      },
      { k: key, payload: newPlans },
    ),
  );
}

export interface PluginApiSurface {
  hasRestorePlans: boolean;
  hasExportData: boolean;
  hasUpdateAccount: boolean;
}

/** Cheap probe: confirm the Plugin API still exposes the methods we need. */
export async function probePluginApi(): Promise<PluginApiSurface> {
  return withPage(async (page) =>
    page.evaluate(() => {
      const api = (window as any).projectionlabPluginAPI;
      return {
        hasRestorePlans: typeof api?.restorePlans === "function",
        hasExportData: typeof api?.exportData === "function",
        hasUpdateAccount: typeof api?.updateAccount === "function",
      };
    }),
  );
}

export async function validateApiKey(): Promise<{ valid: boolean; error?: string }> {
  const key = readApiKey();
  return withPage(async (page) =>
    page.evaluate(async (k: string) => {
      try {
        await (window as any).projectionlabPluginAPI.validateApiKey({ key: k });
        return { valid: true };
      } catch (e: any) {
        return { valid: false, error: String(e?.message ?? e) };
      }
    }, key),
  );
}
