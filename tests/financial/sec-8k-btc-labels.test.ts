import { describe, expect, it } from "vitest";
import source from "../../config/intelligence/sec-8k-btc-labels.json";
import { isSec8kConfoundedLabel, parseSec8kBtcLabels, sec8kConfoundedSensitivityLabels } from "@/domain/research/sec-8k-btc-labels";

describe("owner-approved SEC BTC filing labels", () => {
  it("accepts all 363 manually reviewed labels with basis and note", () => {
    const parsed = parseSec8kBtcLabels(source);
    expect(parsed).not.toBeNull();
    expect(parsed?.labels).toHaveLength(363);
    expect(parsed?.labels.every(label => label.basis && label.note)).toBe(true);
    expect(parsed?.labels.filter(label => label.label === "BTC_PURCHASE")).toHaveLength(111);
    expect(parsed?.labels.filter(label => label.label === "NOT_BTC_PURCHASE")).toHaveLength(252);
    expect(parsed?.labels.filter(label => label.label === "UNSURE")).toHaveLength(0);
    expect(parsed?.labels.filter(label => label.label === "BTC_PURCHASE" && isSec8kConfoundedLabel(label))).toHaveLength(7);
  });

  it("excludes confounded notes only from the sensitivity purchase set", () => {
    const parsed = parseSec8kBtcLabels(source)!;
    expect(parsed.labels.filter(label => label.label === "BTC_PURCHASE")).toHaveLength(111);
    expect(sec8kConfoundedSensitivityLabels(parsed.labels)).toHaveLength(104);
    expect(sec8kConfoundedSensitivityLabels(parsed.labels).every(label => !isSec8kConfoundedLabel(label))).toBe(true);
  });

  it("keeps the four former unsure acquisitions excluded and the three Strategy non-purchase controls separate", () => {
    const parsed = parseSec8kBtcLabels(source)!;
    const byAccession = new Map(parsed.labels.map(label => [label.accession, label]));
    for (const accession of ["0001104659-25-091918", "0001104659-25-107451", "0001104659-25-108930", "0001213900-25-121293"]) {
      expect(byAccession.get(accession)?.label).toBe("NOT_BTC_PURCHASE");
    }
    for (const accession of ["0001193125-25-327598", "0001193125-26-202611", "0001193125-26-286871"]) {
      expect(byAccession.get(accession)?.label).toBe("NOT_BTC_PURCHASE");
    }
  });

  it("fails closed when basis, note, owner approval or accession uniqueness is invalid", () => {
    const labels = source.labels as Array<Record<string, unknown>>;
    expect(parseSec8kBtcLabels({ ...source, status: "PROPOSED_OWNER_REVIEW_REQUIRED" })).toBeNull();
    expect(parseSec8kBtcLabels({ ...source, labels: [{ ...labels[0], note: undefined }, ...labels.slice(1)] })).toBeNull();
    expect(parseSec8kBtcLabels({ ...source, labels: [{ ...labels[0], basis: "AUTO_CLASSIFIED" }, ...labels.slice(1)] })).toBeNull();
    expect(parseSec8kBtcLabels({ ...source, labels: [...labels, labels[0]] })).toBeNull();
  });
});
