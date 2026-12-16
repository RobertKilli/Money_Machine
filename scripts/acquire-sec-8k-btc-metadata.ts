import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { dirname, resolve } from "node:path";
import approval from "../config/intelligence/sec-8k-btc-metadata-acquisition-approval.json";
import issuers from "../config/intelligence/sec-8k-btc-issuers.json";
import { parseSecEdgar8kFilingIndex } from "../src/infrastructure/intelligence/sec-edgar-8k-response-adapter";
import { parseSec8kItemsFromIndex, sec8kFilingIndexUrl, selectSec8kMetadataRows, type Sec8kMetadataFiling, type Sec8kMetadataProfile } from "../src/domain/research/sec-8k-btc-metadata";

type CachedResponse = Readonly<{ url: string; statusCode: number; contentType: string; body: string; sha256: string; fetchedAt: string }>;
const APPROVAL_ID = "sec-8k-btc-metadata-only-acquisition-2026-12-16";
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MIN_INTERVAL_MS = 200;
const root = process.cwd();
const cacheDir = resolve(root, approval.cacheDirectory);
let networkRequests = 0;
let lastRequestAt = Number.NEGATIVE_INFINITY;

function requireApproval(args: readonly string[], contact: string | undefined): string {
  if (args.length !== 3 || args[0] !== "--acquire-approved-metadata" || args[1] !== "--approval-id" || args[2] !== APPROVAL_ID) {
    throw new Error("RUN_EXACT_COMMAND: SEC_CONTACT_EMAIL=<contact-email> npm exec -- tsx --tsconfig scripts/tsconfig.json scripts/acquire-sec-8k-btc-metadata.ts --acquire-approved-metadata --approval-id " + APPROVAL_ID);
  }
  if (approval.contractVersion !== "sec-8k-btc-metadata-acquisition-approval/v1" || approval.approvalId !== APPROVAL_ID || approval.status !== "APPROVED_NARROW_METADATA_ONLY" || approval.owner !== "Robert" || approval.approvedAt !== "2026-12-16" || approval.maxRequests !== 500 || approval.maxRequestsPerSecond !== 5 || approval.contactEmailEnv !== "SEC_CONTACT_EMAIL" || approval.minimumIntervalMs !== MIN_INTERVAL_MS || approval.primaryDocumentContent !== "FORBIDDEN" || approval.otherForms !== "FORBIDDEN" || approval.otherIssuers !== "FORBIDDEN" || approval.databaseWrites !== "FORBIDDEN") throw new Error("SEC_METADATA_APPROVAL_CONFIG_INVALID");
  if (!contact || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || contact.length > 254) throw new Error("SEC_CONTACT_EMAIL_REQUIRED");
  if (issuers.status !== "OWNER_APPROVED" || issuers.ownerVerifiedAt !== "2026-12-16" || issuers.issuers.length !== 6) throw new Error("SEC_ISSUER_APPROVAL_INVALID");
  return contact;
}

function cachePath(url: string): string {
  return resolve(cacheDir, createHash("sha256").update(url).digest("hex") + ".json");
}

function readCache(url: string): CachedResponse | null {
  const path = cachePath(url);
  if (!existsSync(path)) return null;
  const value = JSON.parse(readFileSync(path, "utf8")) as CachedResponse;
  if (value.url !== url || typeof value.body !== "string" || createHash("sha256").update(Buffer.from(value.body, "base64")).digest("hex") !== value.sha256) throw new Error("SEC_CACHE_INVALID");
  return value;
}

async function fetchCached(url: string, contact: string): Promise<CachedResponse> {
  const cached = readCache(url);
  if (cached) return cached;
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !approval.hostAllowlist.includes(parsed.hostname) || parsed.username || parsed.password) throw new Error("SEC_HOST_NOT_ALLOWED");
  if (networkRequests >= approval.maxRequests) throw new Error("SEC_REQUEST_CAP_REACHED");
  const delay = MIN_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (delay > 0) await new Promise(resolvePromise => setTimeout(resolvePromise, delay));
  lastRequestAt = Date.now();
  networkRequests++;
  const response = await new Promise<{ statusCode: number; contentType: string; body: Buffer }>((resolvePromise, rejectPromise) => {
    const req = httpsRequest({ protocol: "https:", hostname: parsed.hostname, path: parsed.pathname + parsed.search, method: "GET", rejectUnauthorized: true, headers: { Accept: parsed.hostname === "www.sec.gov" ? "text/html" : "application/json", "User-Agent": `MoneyMachine/1.0 (${contact})` } }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_BODY_BYTES) req.destroy(new Error("SEC_RESPONSE_TOO_LARGE")); else chunks.push(chunk); });
      res.on("end", () => resolvePromise({ statusCode: res.statusCode ?? 0, contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "", body: Buffer.concat(chunks) }));
      res.on("error", rejectPromise);
    });
    req.setTimeout(15_000, () => req.destroy(new Error("SEC_REQUEST_TIMEOUT")));
    req.on("error", rejectPromise);
    req.end();
  });
  if (response.statusCode !== 200 || (parsed.hostname === "data.sec.gov" && !/^application\/json(?:\s*;|$)/i.test(response.contentType)) || (parsed.hostname === "www.sec.gov" && !/^text\/html(?:\s*;|$)/i.test(response.contentType))) throw new Error("SEC_RESPONSE_REJECTED_" + response.statusCode);
  const item: CachedResponse = Object.freeze({ url, statusCode: response.statusCode, contentType: response.contentType, body: response.body.toString("base64"), sha256: createHash("sha256").update(response.body).digest("hex"), fetchedAt: new Date().toISOString() });
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cachePath(url), JSON.stringify(item), { encoding: "utf8", flag: "wx" });
  return item;
}

async function fetchJson(url: string, contact: string): Promise<unknown> {
  const response = await fetchCached(url, contact);
  try { return JSON.parse(Buffer.from(response.body, "base64").toString("utf8")) as unknown; }
  catch { throw new Error("SEC_JSON_INVALID"); }
}

async function main(): Promise<void> {
  const contact = requireApproval(process.argv.slice(2), process.env.SEC_CONTACT_EMAIL);
  const profiles = issuers.issuers.map(entry => ({ issuerId: entry.issuerId, company: entry.company, cik: entry.cik } satisfies Sec8kMetadataProfile));
  const rows = new Map<string, Sec8kMetadataFiling>();
  for (const profile of profiles) {
    const submissionsUrl = `https://data.sec.gov/submissions/CIK${profile.cik}.json`;
    const submissions = await fetchJson(submissionsUrl, contact);
    const selected = [...selectSec8kMetadataRows(submissions, profile)];
    if (submissions && typeof submissions === "object" && "filings" in submissions) {
      const filingData = (submissions as { filings?: { files?: unknown } }).filings;
      if (Array.isArray(filingData?.files)) {
        for (const file of filingData.files) {
          if (!file || typeof file !== "object") throw new Error("SEC_HISTORY_MANIFEST_INVALID");
          const entry = file as { name?: unknown; filingTo?: unknown };
          if (typeof entry.name !== "string" || !/^CIK\d{10}-submissions-\d{3}\.json$/.test(entry.name) || typeof entry.filingTo !== "string") throw new Error("SEC_HISTORY_MANIFEST_INVALID");
          if (entry.filingTo >= approval.filingDateFrom) {
            const historyUrl = `https://data.sec.gov/submissions/${entry.name}`;
            selected.push(...selectSec8kMetadataRows(await fetchJson(historyUrl, contact), profile));
          }
        }
      }
    }
    for (const filing of selected) {
      const key = `${filing.cik}/${filing.accession}`;
      if (rows.has(key)) continue;
      const indexUrl = sec8kFilingIndexUrl(filing.cik, filing.accession);
      const indexResponse = await fetchCached(indexUrl, contact);
      const html = Buffer.from(indexResponse.body, "base64").toString("utf8");
      const index = parseSecEdgar8kFilingIndex(html, { cik: filing.cik, accession: filing.accession });
      if (index.status !== "VALID" || index.index.form !== filing.form || index.index.filingDate !== filing.filingDate ||
          (filing.acceptanceDateTime !== null && index.index.acceptanceDateTime !== null && filing.acceptanceDateTime !== index.index.acceptanceDateTime)) throw new Error("SEC_FILING_INDEX_IDENTITY_MISMATCH");
      const completed: Sec8kMetadataFiling = Object.freeze({ ...filing, acceptanceDateTime: filing.acceptanceDateTime ?? index.index.acceptanceDateTime, Items: parseSec8kItemsFromIndex(html), edgarIndexUrl: indexUrl });
      rows.set(key, completed);
    }
  }
  if (networkRequests > approval.maxRequests) throw new Error("SEC_REQUEST_CAP_REACHED");
  const filings = [...rows.values()].sort((a, b) => (a.acceptanceDateTime ?? "9999").localeCompare(b.acceptanceDateTime ?? "9999") || a.issuer.localeCompare(b.issuer) || a.accession.localeCompare(b.accession));
  const metadata = { contractVersion: "sec-8k-btc-metadata-acquisition/v1", approvalId: APPROVAL_ID, acquiredAt: new Date().toISOString(), networkRequestCount: networkRequests, cacheDirectory: approval.cacheDirectory, filings };
  const review = [
    "# SEC 8-K BTC purchase accession review list", "",
    "Metadata only. Review each accession and add a manual label in `config/intelligence/sec-8k-btc-labels.json`: `BTC_PURCHASE`, `NOT_BTC_PURCHASE`, or `UNSURE`. No filing text was downloaded or classified.",
    "", `Network requests this run: ${networkRequests}; approval cap: ${approval.maxRequests}.`,
    "", "| Acceptance time (UTC) | Issuer | Form | Filing date | Items | Review label | Filing index |", "|---|---|---|---|---|---|---|",
    ...filings.map(filing => `| ${filing.acceptanceDateTime ?? "MISSING"} | ${filing.issuer} | ${filing.form} | ${filing.filingDate} | ${filing.Items.join(", ") || "none listed"} |  | [EDGAR index](${filing.edgarIndexUrl}) |`), "",
    "Filings without an acceptance timestamp are included and marked `MISSING`; the study runner will count them as excluded events.",
  ].join("\n");
  const metadataPath = resolve(root, approval.metadataOutput);
  const reviewPath = resolve(root, approval.reviewListOutput);
  mkdirSync(dirname(metadataPath), { recursive: true });
  writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n", "utf8");
  writeFileSync(reviewPath, review + "\n", "utf8");
  process.stdout.write(JSON.stringify({ status: "METADATA_ACQUIRED", networkRequests, filingCount: filings.length, metadataPath: approval.metadataOutput, reviewListPath: approval.reviewListOutput }, null, 2) + "\n");
}

main().catch(error => {
  process.stderr.write("SEC metadata acquisition stopped: " + (error instanceof Error ? error.message : "UNKNOWN_ERROR") + "\n");
  process.exitCode = 1;
});
