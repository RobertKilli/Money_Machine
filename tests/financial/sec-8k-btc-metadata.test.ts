import { describe, expect, it } from "vitest";
import approval from "../../config/intelligence/sec-8k-btc-metadata-acquisition-approval.json";
import issuerConfig from "../../config/intelligence/sec-8k-btc-issuers.json";
import { parseSec8kItemsFromIndex, sec8kFilingIndexUrl, selectSec8kMetadataRows } from "@/domain/research/sec-8k-btc-metadata";

const profile = { issuerId: "example", company: "Example Inc.", cik: "0000123456" };
const submissions = (overrides: Record<string, unknown> = {}) => ({
  cik: 123456,
  filings: { recent: {
    accessionNumber: ["0000123456-24-000001", "0000123456-24-000002", "0000123456-23-000003"],
    form: ["8-K", "8-K/A", "10-Q"],
    filingDate: ["2024-02-01", "2025-01-02", "2023-12-31"],
    acceptanceDateTime: ["2024-02-01T16:00:00Z", "", "2023-12-31T12:00:00Z"],
    ...overrides,
  } },
});

describe("SEC 8-K metadata acquisition contract", () => {
  it("pins the explicit metadata-only approval and request controls", () => {
    expect(approval).toMatchObject({
      approvalId: "sec-8k-btc-metadata-only-acquisition-2026-12-16",
      status: "APPROVED_NARROW_METADATA_ONLY",
      maxRequests: 500,
      maxRequestsPerSecond: 5,
      minimumIntervalMs: 200,
      contactEmailEnv: "SEC_CONTACT_EMAIL",
      primaryDocumentContent: "FORBIDDEN",
      otherForms: "FORBIDDEN",
      otherIssuers: "FORBIDDEN",
      databaseWrites: "FORBIDDEN",
    });
    expect(issuerConfig.issuers).toHaveLength(6);
  });

  it("selects only post-cutoff 8-K and 8-K/A metadata while preserving missing acceptance", () => {
    const rows = selectSec8kMetadataRows(submissions(), profile);
    expect(rows).toEqual([
      { issuer: "Example Inc.", cik: "0000123456", accession: "0000123456-24-000001", form: "8-K", filingDate: "2024-02-01", acceptanceDateTime: "2024-02-01T16:00:00.000Z" },
      { issuer: "Example Inc.", cik: "0000123456", accession: "0000123456-24-000002", form: "8-K/A", filingDate: "2025-01-02", acceptanceDateTime: null },
    ]);
  });

  it("fails closed on issuer mismatch and parallel-column mismatch", () => {
    expect(() => selectSec8kMetadataRows({ ...submissions(), cik: 999999 }, profile)).toThrow("SEC_SUBMISSIONS_CIK_MISMATCH");
    expect(() => selectSec8kMetadataRows(submissions({ form: ["8-K"] }), profile)).toThrow("SEC_SUBMISSIONS_COLUMNS_INVALID");
  });

  it("extracts only Item identifiers and builds a fixed EDGAR index URL", () => {
    expect(parseSec8kItemsFromIndex("<div>Items 2.03, 7.01 and 9.01</div><script>Items 1.01</script>")).toEqual(["2.03", "7.01", "9.01"]);
    expect(sec8kFilingIndexUrl("0000123456", "0000123456-24-000001")).toBe("https://www.sec.gov/Archives/edgar/data/123456/000012345624000001/0000123456-24-000001-index.htm");
    expect(() => sec8kFilingIndexUrl("0000123456", "../../bad")).toThrow("SEC_INDEX_IDENTITY_INVALID");
  });
});
