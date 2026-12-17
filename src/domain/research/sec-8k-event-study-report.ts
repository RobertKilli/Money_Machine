export interface NetReturnSide {
  readonly count: number;
  readonly meanNetBps: bigint | null;
  readonly baselineCount: number;
  readonly baselineMeanNetBps: bigint | null;
  readonly decision: string;
}

export interface NetReturnComparisonRow {
  readonly horizonHours: 1 | 4 | 24;
  readonly primary: NetReturnSide;
  readonly sensitivity: NetReturnSide;
}

export function formatNetReturnComparison(rows: readonly NetReturnComparisonRow[]): string {
  const header = "| Horizon | Primary n | Primary mean net bps | Primary baseline n | Primary baseline mean bps | Primary decision | Sensitivity n | Sensitivity mean net bps | Sensitivity baseline n | Sensitivity baseline mean bps | Sensitivity decision |";
  const separator = "|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|";
  const format = (value: bigint | null) => value?.toString() ?? "N/A";
  return [header, separator, ...rows.map(row => `| +${row.horizonHours}h | ${row.primary.count} | ${format(row.primary.meanNetBps)} | ${row.primary.baselineCount} | ${format(row.primary.baselineMeanNetBps)} | ${row.primary.decision} | ${row.sensitivity.count} | ${format(row.sensitivity.meanNetBps)} | ${row.sensitivity.baselineCount} | ${format(row.sensitivity.baselineMeanNetBps)} | ${row.sensitivity.decision} |`)].join("\n");
}
