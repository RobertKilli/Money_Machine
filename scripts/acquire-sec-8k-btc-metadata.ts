import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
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
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--cache-only") {
    if (!existsSync(cacheDir)) throw new Error("SEC_CACHE_DIRECTORY_MISSING");
    const files = readdirSync(cacheDir).filter(file => file.endsWith(".json")).sort((left, right) => {
      const leftHost = new URL((JSON.parse(readFileSync(resolve(cacheDir, left), "utf8")) as CachedResponse).url).hostname;
      const rightHost = new URL((JSON.parse(readFileSync(resolve(cacheDir, right), "utf8")) as CachedResponse).url).hostname;
      return Number(leftHost === "www.sec.gov") - Number(rightHost === "www.sec.gov") || left.localeCompare(right);
    });
    if (files.length === 0) throw new Error("SEC_CACHE_EMPTY");
    let submissionsCount = 0;
    let filingIndexCount = 0;
    let filingRowsChecked = 0;
    const cachedFilingMetadata = new Map<string, Omit<Sec8kMetadataFiling, "Items" | "edgarIndexUrl">>();
    for (const file of files) {
      const cached = JSON.parse(readFileSync(resolve(cacheDir, file), "utf8")) as CachedResponse;
      if (!cached || typeof cached.url !== "string" || cached.statusCode !== 200 || typeof cached.contentType !== "string" || typeof cached.body !== "string" ||
          createHash("sha256").update(Buffer.from(cached.body, "base64")).digest("hex") !== cached.sha256 || file !== createHash("sha256").update(cached.url).digest("hex") + ".json") throw new Error("SEC_CACHE_INVALID");
      const parsedUrl = new URL(cached.url);
      if (parsedUrl.protocol !== "https:" || !approval.hostAllowlist.includes(parsedUrl.hostname)) throw new Error("SEC_CACHE_HOST_INVALID");
      const bytes = Buffer.from(cached.body, "base64");
      if (parsedUrl.hostname === "data.sec.gov") {
        if (!/^application\/json(?:\s*;|$)/i.test(cached.contentType)) throw new Error("SEC_CACHE_CONTENT_TYPE_INVALID");
        const match = parsedUrl.pathname.match(/^\/submissions\/(?:CIK(\d{10})(?:-submissions-\d{3})?\.json)$/);
        if (!match) throw new Error("SEC_CACHE_PATH_INVALID");
        const profile = issuers.issuers.find(entry => entry.cik === match[1]);
        if (!profile) throw new Error("SEC_CACHE_ISSUER_INVALID");
        const selectedRows = selectSec8kMetadataRows(JSON.parse(bytes.toString("utf8")) as unknown, { issuerId: profile.issuerId, company: profile.company, cik: profile.cik });
        filingRowsChecked += selectedRows.length;
        for (const row of selectedRows) cachedFilingMetadata.set(`${row.cik}/${row.accession}`, row);
        submissionsCount++;
      } else if (parsedUrl.hostname === "www.sec.gov") {
        if (!/^text\/html(?:\s*;|$)/i.test(cached.contentType)) throw new Error("SEC_CACHE_CONTENT_TYPE_INVALID");
        const match = parsedUrl.pathname.match(/^\/Archives\/edgar\/data\/(\d+)\/(\d{18})\/(\d{10}-\d{2}-\d{6})-index\.htm$/);
        if (!match) throw new Error("SEC_CACHE_PATH_INVALID");
        const cik = match[1]!.padStart(10, "0");
        const profile = issuers.issuers.find(entry => entry.cik === cik);
        if (!profile) throw new Error("SEC_CACHE_ISSUER_INVALID");
        const result = parseSecEdgar8kFilingIndex(bytes.toString("utf8"), { cik, accession: match[3]! });
        if (result.status !== "VALID") throw new Error("SEC_CACHE_FILING_INDEX_INVALID");
        const source = cachedFilingMetadata.get(`${cik}/${match[3]!}`);
        if (source && (source.form !== result.index.form || source.filingDate !== result.index.filingDate ||
            (source.acceptanceDateTime !== null && result.index.acceptanceDateTime !== null && source.acceptanceDateTime !== result.index.acceptanceDateTime))) throw new Error("SEC_CACHE_FILING_IDENTITY_MISMATCH");
        filingIndexCount++;
      } else throw new Error("SEC_CACHE_HOST_INVALID");
    }
    process.stdout.write(JSON.stringify({ status: "CACHE_ONLY_VALIDATED", cacheEntryCount: files.length, submissionsResponses: submissionsCount, filingIndexResponses: filingIndexCount, selectedFilingRowsChecked: filingRowsChecked, networkRequests: 0 }, null, 2) + "\n");
    return;
  }
  const contact = requireApproval(args, process.env.SEC_CONTACT_EMAIL);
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
