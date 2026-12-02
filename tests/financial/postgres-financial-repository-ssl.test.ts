import { describe, expect, it } from "vitest";
import { getPostgresFinancialSslMode } from "@/infrastructure/postgres/postgres-financial-repository";

describe("financial repository PostgreSQL TLS policy", () => {
  it("allows plaintext only for a loopback database explicitly marked sslmode=disable", () => {
    expect(getPostgresFinancialSslMode("postgresql://postgres:local@127.0.0.1:55432/mm_paper_test?sslmode=disable")).toBe(false);
  });

  it("preserves TLS for a loopback proxy explicitly marked sslmode=require", () => {
    expect(getPostgresFinancialSslMode("postgresql://postgres:local@localhost:6543/pooler?sslmode=require")).toBe("require");
  });

  it("requires TLS for remote hosts even when sslmode=disable is supplied", () => {
    expect(getPostgresFinancialSslMode("postgresql://postgres:local@db.example.test:5432/app?sslmode=disable")).toBe("require");
  });
});
