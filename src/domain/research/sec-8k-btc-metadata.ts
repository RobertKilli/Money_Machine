export const SEC_8K_BTC_METADATA_VERSION = "sec-8k-btc-metadata/v1" as const;
export const SEC_8K_BTC_METADATA_START_DATE = "2024-01-01" as const;

export interface Sec8kMetadataProfile {
  readonly issuerId: string;
  readonly company: string;
  readonly cik: string;
}

export interface Sec8kMetadataFiling {
  readonly issuer: string;
  readonly cik: string;
  readonly accession: string;
  readonly form: "8-K" | "8-K/A";
  readonly filingDate: string;
  readonly acceptanceDateTime: string | null;
  readonly Items: readonly string[];
  readonly edgarIndexUrl: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Validates SEC parallel columns and selects only approved forms/date/issuer rows. */
export function selectSec8kMetadataRows(value: unknown, profile: Sec8kMetadataProfile): readonly Omit<Sec8kMetadataFiling, "Items" | "edgarIndexUrl">[] {
  if (!isRecord(value) || !/^[0-9]{10}$/.test(profile.cik)) throw new Error("SEC_SUBMISSIONS_INVALID");
  const responseCik = typeof value.cik === "number" && Number.isSafeInteger(value.cik) ? String(value.cik).padStart(10, "0") : value.cik;
  if (responseCik !== profile.cik) throw new Error("SEC_SUBMISSIONS_CIK_MISMATCH");
  const filings = isRecord(value.filings) ? value.filings : value;
  const recent = isRecord(filings.recent) ? filings.recent : filings;
  const accessions = recent.accessionNumber;
  const forms = recent.form;
  const dates = recent.filingDate;
  const accepted = recent.acceptanceDateTime ?? (Array.isArray(accessions) ? accessions.map(() => "") : null);
  if (!Array.isArray(accessions) || !Array.isArray(forms) || !Array.isArray(dates) || !Array.isArray(accepted) ||
      !accessions.every(item => typeof item === "string") || !forms.every(item => typeof item === "string") ||
      !dates.every(item => typeof item === "string") || !accepted.every(item => typeof item === "string") ||
      new Set([accessions.length, forms.length, dates.length, accepted.length]).size !== 1) throw new Error("SEC_SUBMISSIONS_COLUMNS_INVALID");
  const rows: Omit<Sec8kMetadataFiling, "Items" | "edgarIndexUrl">[] = [];
  for (let i = 0; i < accessions.length; i++) {
    const accession = accessions[i] as string;
    const form = forms[i] as string;
    const filingDate = dates[i] as string;
    const rawAccepted = accepted[i] as string;
    if (form !== "8-K" && form !== "8-K/A") continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(filingDate) || filingDate < SEC_8K_BTC_METADATA_START_DATE) continue;
    if (!/^\d{10}-\d{2}-\d{6}$/.test(accession)) throw new Error("SEC_ACCESSION_INVALID");
    let acceptanceDateTime: string | null = null;
    if (rawAccepted !== "") {
      const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(rawAccepted) && Number.isFinite(Date.parse(rawAccepted))
        ? new Date(rawAccepted).toISOString() : null;
      if (!normalized) throw new Error("SEC_ACCEPTANCE_TIME_INVALID");
      acceptanceDateTime = normalized;
    }
    rows.push(Object.freeze({ issuer: profile.company, cik: profile.cik, accession, form, filingDate, acceptanceDateTime }));
  }
  return Object.freeze(rows);
}

/** Extracts only numbered Items labels from SEC filing-index metadata; no text is retained. */
export function parseSec8kItemsFromIndex(html: string): readonly string[] {
  if (typeof html !== "string" || html.length > 2 * 1024 * 1024) throw new Error("SEC_INDEX_INVALID");
  const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]*>/g, " ").replace(/&nbsp;|&#160;/gi, " ").replace(/\s+/g, " ");
  const found = new Set<string>();
  for (const match of text.matchAll(/\bItems?\s+((?:\d{1,2}\.\d{2})(?:\s*(?:,|and)\s*\d{1,2}\.\d{2})*)/gi)) {
    for (const item of match[1]!.matchAll(/\d{1,2}\.\d{2}/g)) found.add(item[0]);
  }
  return Object.freeze([...found].sort((a, b) => a.localeCompare(b, "en", { numeric: true })));
}

export function sec8kFilingIndexUrl(cik: string, accession: string): string {
  if (!/^\d{10}$/.test(cik) || !/^\d{10}-\d{2}-\d{6}$/.test(accession)) throw new Error("SEC_INDEX_IDENTITY_INVALID");
  return `https://www.sec.gov/Archives/edgar/data/${String(Number(cik))}/${accession.replaceAll("-", "")}/${accession}-index.htm`;
}
