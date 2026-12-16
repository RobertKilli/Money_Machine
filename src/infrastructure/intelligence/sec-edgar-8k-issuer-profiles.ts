import "server-only";
import config from "../../../config/intelligence/sec-8k-btc-issuers.json";
import { adaptSecEdgar8kFilingForIssuer, type CoinbaseSecEdgarAdapterResult, type SecEdgarIssuerProfile } from "./sec-edgar-coinbase-8k-adapter";

export const SEC_8K_BTC_ISSUER_PROPOSAL = Object.freeze({
  ...config,
  issuers: Object.freeze(config.issuers.map(issuer => Object.freeze({
    ...issuer,
    supportedForms: Object.freeze([...issuer.supportedForms]),
  }))),
});

/** Configured profiles are usable only after owner approval and strict CIK validation. */
export function getConfiguredSecEdgarIssuerProfile(issuerId: string): SecEdgarIssuerProfile | null {
  if (SEC_8K_BTC_ISSUER_PROPOSAL.status !== "OWNER_APPROVED" ||
      SEC_8K_BTC_ISSUER_PROPOSAL.contractVersion !== "sec-edgar-8k-btc-issuers/v1" ||
      SEC_8K_BTC_ISSUER_PROPOSAL.ownerVerifiedAt !== "2026-12-16") return null;
  const ciks = SEC_8K_BTC_ISSUER_PROPOSAL.issuers.map(issuer => issuer.cik);
  if (SEC_8K_BTC_ISSUER_PROPOSAL.issuers.length !== 6 ||
      SEC_8K_BTC_ISSUER_PROPOSAL.issuers.some(issuer => !/^\d{10}$/.test(issuer.cik)) ||
      new Set(ciks).size !== ciks.length) return null;
  const entry = SEC_8K_BTC_ISSUER_PROPOSAL.issuers.find(issuer => issuer.issuerId === issuerId);
  if (!entry || !/^\d{10}$/.test(entry.cik) || !["8-K", "8-K/A"].every(form => entry.supportedForms.includes(form))) return null;
  return Object.freeze({
    profileId: "sec-edgar-" + entry.issuerId + "/v1",
    company: entry.company,
    cik: entry.cik,
    supportedForms: Object.freeze(["8-K", "8-K/A"] as const),
    submissionsUrl: "https://data.sec.gov/submissions/CIK" + entry.cik + ".json",
  });
}

export function adaptConfiguredSecEdgar8kFiling(issuerId: string, input: unknown): CoinbaseSecEdgarAdapterResult {
  const profile = getConfiguredSecEdgarIssuerProfile(issuerId);
  return profile === null ? Object.freeze({ status: "BLOCKED", code: "TARGET_INVALID" }) : adaptSecEdgar8kFilingForIssuer(input, profile);
}
