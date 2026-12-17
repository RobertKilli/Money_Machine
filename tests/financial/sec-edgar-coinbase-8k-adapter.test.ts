import { describe, expect, it } from "vitest";
import { adaptCoinbaseSecEdgar8kFiling, adaptSecEdgar8kFilingForIssuer, SEC_EDGAR_COINBASE_8K_PROFILE } from "@/infrastructure/intelligence/sec-edgar-coinbase-8k-adapter";
import { adaptConfiguredSecEdgar8kFiling, getConfiguredSecEdgarIssuerProfile, SEC_8K_BTC_ISSUER_PROPOSAL } from "@/infrastructure/intelligence/sec-edgar-8k-issuer-profiles";
import { parseSecEdgar8kFilingIndex } from "@/infrastructure/intelligence/sec-edgar-8k-response-adapter";

const accepted = "2026-11-30T15:02:11.000Z";
const retrievedAt = "2026-12-07T12:00:00.000Z";
const accession8k = "0001679788-26-000101";
const accessionAmendment = "0001679788-26-000102";

function submissions(input: Readonly<{ cik?: string; accession: string; form: string; filingDate?: string; primaryDocument?: string }>) {
  return {
    cik: input.cik ?? "1679788",
    filings: {
      recent: {
        accessionNumber: [input.accession],
        form: [input.form],
        filingDate: [input.filingDate ?? "2026-11-30"],
        primaryDocument: [input.primaryDocument ?? "coin-20261130.htm"],
        acceptanceDateTime: [accepted],
      },
    },
  };
}

function filingIndex(input: Readonly<{ accession: string; form: string; cik?: string; filingDate?: string; filename?: string }>) {
  const cik = input.cik ?? "0001679788";
  const filename = input.filename ?? "coin-20261130.htm";
  const accessionDigits = input.accession.replaceAll("-", "");
  return `<html><body><div class="companyName">COINBASE GLOBAL, INC. (Filer)</div><div>CIK: <a href="/Archives/edgar/data/1679788">${cik}</a></div><div>Form ${input.form} - Current report</div><div>SEC Accession No. ${input.accession}</div><div class="formGrouping"><div class="infoHead">Filing Date</div><div class="info">${input.filingDate ?? "2026-11-30"}</div></div><div class="formGrouping"><div class="infoHead">Accepted</div><div class="info">2026-11-30 10:02:11</div></div><table class="tableFile"><tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th></tr><tr><td>1</td><td>8-K</td><td><a href="/Archives/edgar/data/1679788/${accessionDigits}/${filename}">${filename}</a></td><td>${input.form}</td><td>1</td></tr></table></body></html>`;
}

function filingIndexWithWrappedIdentityLabels(input: Readonly<{ accession: string; form: string }>) {
  return filingIndex(input)
    .replace(`CIK: <a`, `<strong>CIK:</strong><a`)
    .replace(`Form ${input.form} -`, `<strong>Form</strong> <em>${input.form}</em> -`)
    .replace(`SEC Accession No. ${input.accession}`, `<strong>SEC Accession No.</strong><span>${input.accession}</span>`);
}

describe("Coinbase SEC EDGAR 8-K profile adapter", () => {
  it("pins the Coinbase issuer profile and only the selected current-report forms", () => {
    expect(SEC_EDGAR_COINBASE_8K_PROFILE).toMatchObject({ company: "Coinbase Global, Inc.", cik: "0001679788", supportedForms: ["8-K", "8-K/A"] });
    expect(SEC_EDGAR_COINBASE_8K_PROFILE.submissionsUrl).toBe("https://data.sec.gov/submissions/CIK0001679788.json");
  });

  it("uses a supplied issuer profile and leaves the proposal CIK placeholders inert", () => {
    const accession = "0000000042-26-000001";
    const html = filingIndex({ accession, form: "8-K", cik: "0000000042", filename: "issuer-8k.htm" })
      .replaceAll("1679788", "42")
      .replaceAll("COINBASE GLOBAL, INC.", "SYNTHETIC ISSUER, INC.");
    const profile = Object.freeze({
      profileId: "sec-edgar-synthetic-issuer/v1",
      company: "Synthetic Issuer, Inc.",
      cik: "0000000042",
      supportedForms: Object.freeze(["8-K", "8-K/A"] as const),
      submissionsUrl: "https://data.sec.gov/submissions/CIK0000000042.json",
    });
    const result = adaptSecEdgar8kFilingForIssuer({
      target: { accession, form: "8-K" },
      submissions: submissions({ cik: "42", accession, form: "8-K", primaryDocument: "issuer-8k.htm" }),
      filingIndexHtml: html,
      retrievedAt,
    }, profile);
    expect(result).toMatchObject({ status: "VERIFIED", evidence: { issuer: { name: profile.company, cik: profile.cik }, identity: { accession } } });
    expect(getConfiguredSecEdgarIssuerProfile("coinbase-global")).toMatchObject({ cik: "0001679788", company: "Coinbase Global, Inc." });
    expect(adaptConfiguredSecEdgar8kFiling("coinbase-global", {})).toEqual({ status: "BLOCKED", code: "TARGET_INVALID" });
    const mismatched = adaptSecEdgar8kFilingForIssuer({
      target: { accession, form: "8-K" },
      submissions: submissions({ cik: "43", accession, form: "8-K", primaryDocument: "issuer-8k.htm" }),
      filingIndexHtml: html,
      retrievedAt,
    }, profile);
    expect(mismatched).toEqual({ status: "BLOCKED", code: "ISSUER_MISMATCH" });
  });

  it("uses the owner-approved six-issuer list with unique ten-digit CIKs and no Metaplanet entry", () => {
    const { issuers } = SEC_8K_BTC_ISSUER_PROPOSAL;
    const ciks = issuers.map(issuer => issuer.cik);
    expect(SEC_8K_BTC_ISSUER_PROPOSAL).toMatchObject({ status: "OWNER_APPROVED", ownerVerifiedAt: "2026-12-16" });
    expect(SEC_8K_BTC_ISSUER_PROPOSAL.ownerReviewNote).toContain("Metaplanet was excluded");
    expect(issuers).toHaveLength(6);
    expect(issuers.every(issuer => /^\d{10}$/.test(issuer.cik))).toBe(true);
    expect(new Set(ciks).size).toBe(ciks.length);
    expect(issuers.map(issuer => [issuer.issuerId, issuer.cik])).toEqual([
      ["coinbase-global", "0001679788"], ["strategy", "0001050446"], ["tesla", "0001318605"],
      ["block", "0001512673"], ["semler-scientific", "0001554859"], ["twenty-one-capital", "0002070457"],
    ]);
    expect(issuers.some(issuer => issuer.issuerId === "metaplanet")).toBe(false);
  });

  it.each([
    { accession: accession8k, form: "8-K" as const },
    { accession: accessionAmendment, form: "8-K/A" as const },
  ])("reconciles synthetic $form identity across submissions and filing index", ({ accession, form }) => {
    const result = adaptCoinbaseSecEdgar8kFiling({
      target: { accession, form },
      submissions: submissions({ accession, form }),
      filingIndexHtml: filingIndex({ accession, form }),
      retrievedAt,
    });

    expect(result).toMatchObject({
      status: "VERIFIED",
      evidence: {
        authority: "NON_AUTHORITATIVE_SOURCE_METADATA",
        issuer: { name: "Coinbase Global, Inc.", cik: "0001679788" },
        identity: { cik: "0001679788", accession, form },
        filingDate: "2026-11-30",
        acceptanceDateTime: accepted,
        eventDate: null,
        primaryDocument: { filename: "coin-20261130.htm", contentRetrieved: false },
      },
    });
    expect(JSON.stringify(result)).not.toContain("MICROSOFT");
  });

  it("parses supported form hyphens and identity labels wrapped in markup", () => {
    const result = adaptCoinbaseSecEdgar8kFiling({
      target: { accession: accession8k, form: "8-K" },
      submissions: submissions({ accession: accession8k, form: "8-K" }),
      filingIndexHtml: filingIndexWithWrappedIdentityLabels({ accession: accession8k, form: "8-K" }),
      retrievedAt,
    });

    expect(result).toMatchObject({ status: "VERIFIED", evidence: { identity: { cik: "0001679788", accession: accession8k, form: "8-K" } } });
  });

  it("converts filing-index Accepted from Eastern time with EST and EDT rules", () => {
    const est = parseSecEdgar8kFilingIndex(filingIndex({ accession: accession8k, form: "8-K" }), { cik: "0001679788", accession: accession8k });
    const edtHtml = filingIndex({ accession: accession8k, form: "8-K" }).replace("2026-11-30 10:02:11", "2026-07-15 10:02:11");
    const edt = parseSecEdgar8kFilingIndex(edtHtml, { cik: "0001679788", accession: accession8k });
    expect(est).toMatchObject({ status: "VALID", index: { acceptanceDateTime: "2026-11-30T15:02:11.000Z" } });
    expect(edt).toMatchObject({ status: "VALID", index: { acceptanceDateTime: "2026-07-15T14:02:11.000Z" } });
  });

  it("rejects a submissions response for another issuer", () => {
    expect(adaptCoinbaseSecEdgar8kFiling({
      target: { accession: accession8k, form: "8-K" },
      submissions: submissions({ cik: "789019", accession: accession8k, form: "8-K" }),
      filingIndexHtml: filingIndex({ accession: accession8k, form: "8-K" }),
      retrievedAt,
    })).toEqual({ status: "BLOCKED", code: "ISSUER_MISMATCH" });
  });

  it("rejects disagreement between the approved target and submissions form", () => {
    expect(adaptCoinbaseSecEdgar8kFiling({
      target: { accession: accession8k, form: "8-K/A" },
      submissions: submissions({ accession: accession8k, form: "8-K" }),
      filingIndexHtml: filingIndex({ accession: accession8k, form: "8-K" }),
      retrievedAt,
    })).toEqual({ status: "BLOCKED", code: "FILING_IDENTITY_MISMATCH" });
  });

  it.each([
    { name: "accession", input: filingIndex({ accession: accessionAmendment, form: "8-K" }) },
    { name: "CIK", input: filingIndex({ accession: accession8k, form: "8-K", cik: "0000789019" }) },
  ])("rejects an index whose $name differs from the selected Coinbase target", ({ input }) => {
    expect(adaptCoinbaseSecEdgar8kFiling({
      target: { accession: accession8k, form: "8-K" },
      submissions: submissions({ accession: accession8k, form: "8-K" }),
      filingIndexHtml: input,
      retrievedAt,
    })).toEqual({ status: "BLOCKED", code: "FILING_INDEX_INVALID" });
  });
});
