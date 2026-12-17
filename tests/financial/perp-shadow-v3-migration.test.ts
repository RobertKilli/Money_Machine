import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("directional-signal/v3 additive migration", () => {
  const sql = readFileSync("supabase/migrations/20261217150000_perp_shadow_v3_tables.sql", "utf8");

  it("creates a disabled singleton and a separate warm-up table with activation provenance", () => {
    expect(sql).toMatch(/status text not null default 'DISABLED'/);
    expect(sql).toMatch(/warmup_plan_sha256 text/);
    expect(sql).toMatch(/warmup_row_count integer/);
    expect(sql).toMatch(/create table public\.perp_shadow_v3_warmup_bars/);
    expect(sql).toMatch(/warmup_row_count = 2904/);
  });

  it("keeps study records append-only and private to server roles", () => {
    for (const [table, trigger] of [["warmup_bars", "warmup"], ["decisions", "decisions"], ["hourly_accounting", "accounting"], ["events", "events"]] as const) {
      expect(sql).toMatch(new RegExp(`perp_shadow_v3_${trigger}_immutable`));
      expect(sql).toMatch(new RegExp(`alter table public\\.perp_shadow_v3_${table} enable row level security`));
    }
    expect(sql).toMatch(/revoke all on public\.perp_shadow_v3_phase[\s\S]*from anon, authenticated/);
  });

  it("does not alter the existing v1/v2 or scheduling objects", () => {
    expect(sql).not.toMatch(/alter table public\.perp_shadow_(?!v3)/);
    expect(sql).not.toMatch(/create or replace function/);
    expect(sql).not.toMatch(/cron\.|schedule/i);
  });
});
