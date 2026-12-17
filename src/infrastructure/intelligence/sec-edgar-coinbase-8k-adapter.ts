import "server-only";

import { parseSecEdgar8kFilingIndex } from "./sec-edgar-8k-response-adapter";

/** Coinbase compatibility profile. Identity and supported forms do not grant request approval. */
export const SEC_EDGAR_COINBASE_8K_PROFILE = Object.freeze({
  profileId: "sec-edgar-coinbase-8k/v1",
  company: "Coinbase Global, Inc.",
  cik: "0001679788",
  supportedForms: Object.freeze(["8-K", "8-K/A"] as const),
  submissionsUrl: "https://data.sec.gov/submissions/CIK0001679788.json",
} as const);

export type SecEdgarIssuerProfile = Readonly<{
  profileId: string;
  company: string;
  cik: string;
  supportedForms: readonly ("8-K" | "8-K/A")[];
  submissionsUrl: string;
}>;

export type CoinbaseSecEdgarFilingTarget = Readonly<{
  accession: string;
  form: "8-K" | "8-K/A";
}>;

export type CoinbaseSecEdgarFilingEvidence = Readonly<{
  contractVersion: "sec-edgar-8k-issuer-evidence/v1";
  status: "RECONCILED_METADATA_ONLY";
  authority: "NON_AUTHORITATIVE_SOURCE_METADATA";
  issuer: Readonly<{ name: string; cik: string }>;
  identity: Readonly<{ cik: string; accession: string; form: "8-K" | "8-K/A" }>;
  filingDate: string;
  acceptanceDateTime: string | null;
  eventDate: null;
  retrievedAt: string;
  primaryDocument: Readonly<{ filename: string; url: string; contentRetrieved: false }>;
  sources: Readonly<{ submissions: string; filingIndex: string }>;
}>;

export type CoinbaseSecEdgarAdapterResult =
  | Readonly<{ status: "BLOCKED"; code: "TARGET_INVALID" | "SUBMISSIONS_INVALID" | "ISSUER_MISMATCH" | "FILING_NOT_FOUND" | "FILING_IDENTITY_MISMATCH" | "FILING_INDEX_INVALID" }>
  | Readonly<{ status: "VERIFIED"; evidence: CoinbaseSecEdgarFilingEvidence }>;

const fail = (code: Extract<CoinbaseSecEdgarAdapterResult, { status: "BLOCKED" }>['code']): CoinbaseSecEdgarAdapterResult => Object.freeze({ status: "BLOCKED", code });
const ACCESSION = /^\d{10}-\d{2}-\d{6}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const normalizeCik = (value: unknown): string | null => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value).padStart(10, "0");
  if (typeof value === "string" && /^\d{1,10}$/.test(value)) return value.padStart(10, "0");
  return null;
};
const validDate = (value: unknown): value is string => typeof value === "string" && DATE.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00.000Z`)) && new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10) === value;
const validRetrievedAt = (value: unknown): value is string => typeof value === "string" && UTC_MILLIS.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 40_000 && value.every((entry) => typeof entry === "string");

function parseSubmissions(value: unknown): Readonly<{ status: "VALID"; cik: string; rows: readonly Readonly<{ accession: string; form: string; filingDate: string; primaryDocument: string; acceptanceDateTime: string | null }>[] }> | Readonly<{ status: "INVALID" }> {
  if (!isRecord(value)) return { status: "INVALID" };
  const cik = normalizeCik(value.cik);
  if (!cik) return { status: "INVALID" };
  const filings = isRecord(value.filings) ? value.filings : null;
  const recent = filings && isRecord(filings.recent) ? filings.recent : null;
  if (!recent) return { status: "INVALID" };
  const accessions = recent.accessionNumber;
  const forms = recent.form;
  const dates = recent.filingDate;
  const documents = recent.primaryDocument;
  const accepted = recent.acceptanceDateTime;
  if (!isStringArray(accessions) || !isStringArray(forms) || !isStringArray(dates) || !isStringArray(documents) || (accepted !== undefined && !isStringArray(accepted))) return { status: "INVALID" };
  const accessionsColumn = accessions;
  const formsColumn = forms;
  const datesColumn = dates;
  const documentsColumn = documents;
  const acceptedColumn = accepted as string[] | undefined;
  const columns: string[][] = [accessionsColumn, formsColumn, datesColumn, documentsColumn, ...(acceptedColumn === undefined ? [] : [acceptedColumn])];
  if (new Set(columns.map((column) => column.length)).size !== 1) return { status: "INVALID" };
  const rows = accessionsColumn.map((accession, index) => {
    const form = formsColumn[index]!;
    const filingDate = datesColumn[index]!;
    const primaryDocument = documentsColumn[index]!;
    const rawAccepted = acceptedColumn?.[index] ?? "";
    const acceptanceDateTime = rawAccepted === "" ? null : typeof rawAccepted === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(rawAccepted) && Number.isFinite(Date.parse(rawAccepted)) ? new Date(rawAccepted).toISOString() : "INVALID";
    if (!ACCESSION.test(accession) || !/^[A-Z0-9/-]{1,20}$/.test(form) || !validDate(filingDate) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(primaryDocument) || primaryDocument.includes("..") || acceptanceDateTime === "INVALID") return null;
    return Object.freeze({ accession, form, filingDate, primaryDocument, acceptanceDateTime });
  });
  if (rows.some((row) => row === null)) return { status: "INVALID" };
  return Object.freeze({ status: "VALID", cik, rows: Object.freeze(rows as NonNullable<typeof rows[number]>[]) });
}

/**
 * Reconciles one filing against synthetic or caller-provided SEC
 * submissions/index material. This function performs no network access and
 * returns metadata evidence only; it never classifies an event.
 */
export function adaptSecEdgar8kFilingForIssuer(input: unknown, profile: SecEdgarIssuerProfile): CoinbaseSecEdgarAdapterResult {
  try {
    if (!profile || typeof profile.profileId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}\/v[1-9][0-9]*$/.test(profile.profileId) || typeof profile.company !== "string" || profile.company.length < 1 || profile.company.length > 160 || !/^[0-9]{10}$/.test(profile.cik) || !Array.isArray(profile.supportedForms) || profile.supportedForms.length === 0 || profile.supportedForms.some(form => form !== "8-K" && form !== "8-K/A") || typeof profile.submissionsUrl !== "string" || profile.submissionsUrl !== `https://data.sec.gov/submissions/CIK${profile.cik}.json`) return fail("TARGET_INVALID");
    if (!isRecord(input) || Reflect.ownKeys(input).length !== 4 || !["target", "submissions", "filingIndexHtml", "retrievedAt"].every((key) => Object.hasOwn(input, key))) return fail("TARGET_INVALID");
    const { target, submissions: rawSubmissions, filingIndexHtml, retrievedAt } = input;
    if (!isRecord(target) || Reflect.ownKeys(target).length !== 2 || typeof target.accession !== "string" || !ACCESSION.test(target.accession) || !profile.supportedForms.includes(target.form as "8-K" | "8-K/A") || !validRetrievedAt(retrievedAt) || typeof filingIndexHtml !== "string" || filingIndexHtml.length > 2 * 1024 * 1024) return fail("TARGET_INVALID");
    const parsed = parseSubmissions(rawSubmissions);
    if (parsed.status !== "VALID") return fail("SUBMISSIONS_INVALID");
    if (parsed.cik !== profile.cik) return fail("ISSUER_MISMATCH");
    const matches = parsed.rows.filter((row) => row.accession === target.accession);
    if (matches.length !== 1) return fail("FILING_NOT_FOUND");
    const row = matches[0]!;
    if (row.form !== target.form) return fail("FILING_IDENTITY_MISMATCH");
    const indexResult = parseSecEdgar8kFilingIndex(filingIndexHtml, { cik: profile.cik, accession: target.accession });
    if (indexResult.status !== "VALID") return fail("FILING_INDEX_INVALID");
    const index = indexResult.index;
    if (index.form !== row.form || index.filingDate !== row.filingDate || index.primaryDocument !== row.primaryDocument || (row.acceptanceDateTime !== null && index.acceptanceDateTime !== null && row.acceptanceDateTime !== index.acceptanceDateTime)) return fail("FILING_IDENTITY_MISMATCH");
    const filingIndex = `https://www.sec.gov/Archives/edgar/data/${String(Number(profile.cik))}/${target.accession.replaceAll("-", "")}/${target.accession}-index.htm`;
    const primaryDocumentUrl = `https://www.sec.gov/Archives/edgar/data/${String(Number(profile.cik))}/${target.accession.replaceAll("-", "")}/${row.primaryDocument}`;
    return Object.freeze({ status: "VERIFIED", evidence: Object.freeze({
      contractVersion: "sec-edgar-8k-issuer-evidence/v1",
      status: "RECONCILED_METADATA_ONLY",
      authority: "NON_AUTHORITATIVE_SOURCE_METADATA",
      issuer: Object.freeze({ name: profile.company, cik: profile.cik }),
      identity: Object.freeze({ cik: profile.cik, accession: row.accession, form: row.form as "8-K" | "8-K/A" }),
      filingDate: row.filingDate,
      acceptanceDateTime: row.acceptanceDateTime ?? index.acceptanceDateTime,
      eventDate: null,
      retrievedAt,
      primaryDocument: Object.freeze({ filename: row.primaryDocument, url: primaryDocumentUrl, contentRetrieved: false as const }),
      sources: Object.freeze({ submissions: profile.submissionsUrl, filingIndex }),
    }) });
  } catch {
    return fail("TARGET_INVALID");
  }
}

/** Backwards-compatible Coinbase entry point over the issuer-profile adapter. */
export function adaptCoinbaseSecEdgar8kFiling(input: unknown): CoinbaseSecEdgarAdapterResult {
  return adaptSecEdgar8kFilingForIssuer(input, SEC_EDGAR_COINBASE_8K_PROFILE);
}
