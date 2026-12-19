/**
 * Export-shape normalization.
 *
 * ProjectionLab V5 (app 5.0.x, export envelope schema 1) changed exportData()
 * from the legacy shape
 *
 *   { meta, plans[], today: { savingsAccounts[], investmentAccounts[], assets[], debts[] }, settings, progress }
 *
 * to a document envelope
 *
 *   { schema, exportedAt, documents: { plans[], currentFinances, settings, accountHistory } }
 *
 * where currentFinances.accounts is a map keyed by id and every record carries
 * a `kind` ("account" | "real-asset" | "debt"). Plans no longer carry an
 * `active` flag; the active and main ("baseline") plan ids live in
 * settings.plan.activeId / settings.plan.baselineId. Real assets hold their
 * market value in `value` (was `amount`), and loans are separate `debt`
 * records linked via `securedByAssetId`.
 *
 * Tools are written against the legacy shape, so we translate V5 exports into
 * a legacy-compatible view here. The raw envelope is kept on `_raw` and is what
 * gets written to snapshots, so a snapshot can still be imported through PL's
 * own Restore.
 */

export type ExportFormat = "v5" | "legacy";

export interface PLExport {
  _format?: ExportFormat;
  _raw?: any;
  meta?: any;
  plans?: any[];
  progress?: any;
  settings?: any;
  accountHistory?: any;
  activePlanId?: string | null;
  mainPlanId?: string | null;
  today?: {
    savingsAccounts?: any[];
    investmentAccounts?: any[];
    assets?: any[];
    debts?: any[];
    accounts?: Record<string, any>;
    household?: any;
    location?: any;
    filingStatus?: any;
    partnerStatus?: any;
    [k: string]: any;
  };
  [k: string]: any;
}

/** Synthetic per-plan fields added by normalization; never send them back to PL. */
export const SYNTHETIC_PLAN_FIELDS = ["active", "main"] as const;

export function isV5Envelope(raw: any): boolean {
  return !!raw && typeof raw === "object" && !!raw.documents && typeof raw.documents === "object";
}

export function looksLikeExport(raw: any): boolean {
  return !!raw && typeof raw === "object" && (!!raw.today || isV5Envelope(raw));
}

function byOrder(a: any, b: any): number {
  return (a?.order ?? 0) - (b?.order ?? 0);
}

export function normalizeExport(raw: any): PLExport {
  if (!isV5Envelope(raw)) {
    return { ...(raw ?? {}), _format: "legacy", _raw: raw };
  }

  const D = raw.documents;
  const cf = D.currentFinances ?? {};
  const accountsMap: Record<string, any> = cf.accounts ?? {};
  const all = Object.values(accountsMap).filter((a: any) => a && !a.archivedOn);
  const settings = D.settings ?? {};
  const activeId: string | null = settings?.plan?.activeId ?? null;
  const mainId: string | null = settings?.plan?.baselineId ?? null;

  const debts = all.filter((a: any) => a.kind === "debt").sort(byOrder);
  const loanByAsset = new Map<string, any>();
  for (const d of debts) if (d.securedByAssetId) loanByAsset.set(d.securedByAssetId, d);

  const savingsAccounts = all
    .filter((a: any) => a.kind === "account" && a.type === "savings")
    .sort(byOrder);
  const investmentAccounts = all
    .filter((a: any) => a.kind === "account" && a.type !== "savings")
    .sort(byOrder);
  // Real assets: expose `amount` (legacy name for market value) alongside
  // V5's `value`, and the secured loan's balance as `balance` like legacy did.
  const assets = all
    .filter((a: any) => a.kind === "real-asset")
    .sort(byOrder)
    .map((a: any) => {
      const loan = loanByAsset.get(a.id);
      return {
        ...a,
        amount: a.value,
        ...(loan ? { balance: loan.balance, loanId: loan.id, loan } : {}),
      };
    });

  const plans = [...(D.plans ?? [])]
    .sort((a: any, b: any) => (a?.meta?.index ?? 0) - (b?.meta?.index ?? 0))
    .map((p: any) => ({ ...p, active: p.id === activeId, main: p.id === mainId }));

  // Legacy tools use meta.lastUpdated as a whole-dataset freshness token.
  // settings.lastUpdated is deliberately excluded: it moves on UI navigation.
  const lastUpdated = Math.max(
    0,
    cf.lastUpdated ?? 0,
    ...(D.plans ?? []).map((p: any) => p?.lastUpdated ?? 0),
  );

  return {
    _format: "v5",
    _raw: raw,
    meta: { lastUpdated, schema: raw.schema, exportedAt: raw.exportedAt },
    plans,
    settings,
    accountHistory: D.accountHistory,
    activePlanId: activeId,
    mainPlanId: mainId,
    today: {
      savingsAccounts,
      investmentAccounts,
      assets,
      debts,
      accounts: accountsMap,
      household: cf.household,
      location: cf.location,
      partnerStatus: cf.household?.partnerStatus,
    },
  };
}

/**
 * Plans ready to hand back to restorePlans: synthetic fields stripped.
 * Legacy PL stored `active` on the plan itself, so only strip for V5.
 */
export function toRawPlans(plans: any[], format: ExportFormat = "v5"): any[] {
  if (format !== "v5") return plans;
  return plans.map((p) => {
    const out = { ...p };
    for (const f of SYNTHETIC_PLAN_FIELDS) delete out[f];
    return out;
  });
}

/** Every today record (accounts, real assets, debts) with a bucket label. */
export function todayRoster(data: PLExport): Array<any & { bucket: string }> {
  const t = data.today ?? {};
  return [
    ...(t.savingsAccounts ?? []).map((a: any) => ({ ...a, bucket: "savings" })),
    ...(t.investmentAccounts ?? []).map((a: any) => ({ ...a, bucket: "investment" })),
    ...(t.assets ?? []).map((a: any) => ({ ...a, bucket: "asset" })),
    ...(t.debts ?? []).map((a: any) => ({ ...a, bucket: "debt" })),
  ];
}
