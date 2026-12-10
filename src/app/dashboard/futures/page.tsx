import { redirect } from "next/navigation";
import { FuturesShadowPanel } from "@/components/futures-shadow-panel";
import { getCurrentUser } from "@/lib/auth/current-user";

export const dynamic = "force-dynamic";

export default async function FuturesShadowPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return <main className="mx-auto min-h-screen max-w-7xl px-5 py-10 sm:px-8">
    <header className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div><p className="text-xs font-semibold tracking-[0.2em] text-[var(--accent)]">MONEY MACHINE</p><h1 className="mt-3 text-3xl font-semibold sm:text-4xl">Futures (simulering)</h1><p className="mt-3 max-w-2xl text-sm text-[var(--muted)]">Modellens long/short-vurderinger på ekte Kraken-markpriser, fulgt opp time for time. Ingen ordre og ingen ekte penger.</p></div>
      <nav className="flex gap-2"><a className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm" href="/dashboard">Portfolio</a><a className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm" href="/dashboard/paper">Paper-status</a></nav>
    </header>
    <FuturesShadowPanel />
    <footer className="mt-8 border-t border-[var(--border)] pt-5 text-xs text-[var(--muted)]">Simulerte og etterprøvde resultater er ikke faktisk investeringsresultat, prognose eller garanti. Markedsdata: Kraken Futures offentlige endepunkter.</footer>
  </main>;
}
