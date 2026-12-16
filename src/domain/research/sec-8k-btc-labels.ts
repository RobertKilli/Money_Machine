export const SEC_8K_BTC_LABELS_VERSION = "sec-edgar-8k-btc-labels/v1" as const;
export type Sec8kBtcLabelValue = "BTC_PURCHASE" | "NOT_BTC_PURCHASE" | "UNSURE";
export type Sec8kBtcLabelBasis = "STRATEGY_LEDGER" | "READ" | "FULL_TEXT_SEARCH";

export interface Sec8kBtcLabel {
  readonly accession: string;
  readonly issuer: string;
  readonly cik: string;
  readonly label: Sec8kBtcLabelValue;
  readonly basis: Sec8kBtcLabelBasis;
  readonly note: string;
}

export interface ParsedSec8kBtcLabels {
  readonly contractVersion: typeof SEC_8K_BTC_LABELS_VERSION;
  readonly status: "OWNER_APPROVED";
  readonly classificationMode: "MANUAL_ONLY";
  readonly ownerReviewedAt: "2026-12-16";
  readonly labels: readonly Sec8kBtcLabel[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

export function parseSec8kBtcLabels(value: unknown): ParsedSec8kBtcLabels | null {
  try {
    if (!isRecord(value) || value.contractVersion !== SEC_8K_BTC_LABELS_VERSION || value.status !== "OWNER_APPROVED" ||
        value.classificationMode !== "MANUAL_ONLY" || value.ownerReviewedAt !== "2026-12-16" || !Array.isArray(value.labels) || value.labels.length < 1 || value.labels.length > 5_000) return null;
    const accessions = new Set<string>();
    const labels: Sec8kBtcLabel[] = [];
    for (const item of value.labels) {
      if (!isRecord(item) || !/^\d{10}-\d{2}-\d{6}$/.test(String(item.accession)) || typeof item.issuer !== "string" || item.issuer.length < 1 || item.issuer.length > 160 ||
          typeof item.cik !== "string" || !/^\d{10}$/.test(item.cik) || !["BTC_PURCHASE", "NOT_BTC_PURCHASE", "UNSURE"].includes(String(item.label)) ||
          !["STRATEGY_LEDGER", "READ", "FULL_TEXT_SEARCH"].includes(String(item.basis)) || typeof item.note !== "string" || item.note.length < 1 || item.note.length > 2_000 || accessions.has(item.accession as string)) return null;
      accessions.add(item.accession as string);
      labels.push(Object.freeze({ accession: item.accession as string, issuer: item.issuer, cik: item.cik, label: item.label as Sec8kBtcLabelValue, basis: item.basis as Sec8kBtcLabelBasis, note: item.note }));
    }
    return Object.freeze({ contractVersion: SEC_8K_BTC_LABELS_VERSION, status: "OWNER_APPROVED", classificationMode: "MANUAL_ONLY", ownerReviewedAt: "2026-12-16", labels: Object.freeze(labels) });
  } catch {
    return null;
  }
}

export function isSec8kConfoundedLabel(label: Pick<Sec8kBtcLabel, "note">): boolean {
  return /\bconfounded\b/i.test(label.note);
}

/** Unmodified owner labels are used by primary analysis; this helper defines the separate confounded-exclusion sensitivity set. */
export function sec8kConfoundedSensitivityLabels(labels: readonly Sec8kBtcLabel[]): readonly Sec8kBtcLabel[] {
  return Object.freeze(labels.filter(label => label.label === "BTC_PURCHASE" && !isSec8kConfoundedLabel(label)));
}
