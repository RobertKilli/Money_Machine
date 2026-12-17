"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { FuturesMarkMonitorView, FuturesShadowInstrumentView, FuturesShadowScoreboardView, FuturesShadowStatusReadModel } from "@/application/futures/futures-shadow-status";

export type FuturesView = "NYBEGYNNER" | "AVANSERT";
export const FUTURES_VIEW_STORAGE_KEY = "mm.futures.view";

const RISK_SENTENCE = "Futures med giring kan tape penger svært raskt, også mer enn du forventer.";
const SIMULATION_SENTENCE = "Dette er en simulering på ekte markedspriser: ingen ekte penger, ingen ordre og ingen garanti for fremtidige resultater.";

const ASSET_NAMES: Record<string, string> = { "BTC-USD-PERP": "Bitcoin", "ETH-USD-PERP": "Ether" };
const assetName = (instrumentId: string) => ASSET_NAMES[instrumentId] ?? instrumentId;

/** "9876543" at scale 2 → "$98,765.43". Exact: string and BigInt only. */
export function formatUsdPrice(priceAtoms: string, priceScale: number): string {
  const atoms = BigInt(priceAtoms);
  const negative = atoms < 0n;
  const digits = (negative ? -atoms : atoms).toString().padStart(priceScale + 1, "0");
  const whole = digits.slice(0, digits.length - priceScale).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = priceScale > 0 ? `.${digits.slice(-priceScale)}` : "";
  return `${negative ? "-" : ""}$${whole}${fraction}`;
}

/** "492345" ms → "8.2 min" (one decimal, truncated). */
function formatDelay(ms: string): string {
  const tenths = BigInt(ms) / 6_000n;
  return `${tenths / 10n}.${tenths % 10n} min`;
}

/** Basis points as a percent with two decimals, exact: "5833" → "58.33 %". */
function bpsAsPercent(bps: string): string {
  const value = BigInt(bps);
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? "-" : ""}${abs / 100n}.${String(abs % 100n).padStart(2, "0")} %`;
}

export function gateProgress(board: FuturesShadowScoreboardView): { scored: number; minimum: number; percent: number } {
  const percent = board.gateMinimum > 0 ? Math.min(100, Math.floor((board.scoredDirectional * 100) / board.gateMinimum)) : 0;
  return { scored: board.scoredDirectional, minimum: board.gateMinimum, percent };
}

/** One plain-language line about the latest prediction, for someone who does not trade. */
export function newbieSentence(view: FuturesShadowInstrumentView): string {
  const name = assetName(view.instrumentId);
  const prediction = view.latestPrediction;
  if (!prediction) return `Modellen har ingen vurdering av ${name} ennå.`;
  if (view.freshness !== "FRESH") return `Ingen fersk vurdering av ${name} akkurat nå – dataene er ikke oppdatert.`;
  const hours = prediction.horizonBars;
  if (prediction.direction === "LONG") return `Modellen tror ${name} går opp de neste ${hours} timene – men handler ikke, dette er en test.`;
  if (prediction.direction === "SHORT") return `Modellen tror ${name} går ned de neste ${hours} timene – men handler ikke, dette er en test.`;
  return `Modellen står over ${name} nå – signalet er ikke tydelig nok.`;
}

const freshnessWord: Record<FuturesShadowInstrumentView["freshness"], string> = { FRESH: "Oppdatert", STALE: "Utdatert", NONE: "Ingen data" };

function SimulationNotice() {
  return <div role="note" className="rounded-xl border border-amber-400/40 p-4 text-sm">
    <p><strong className="text-[var(--accent)]">SHADOW · simulering</strong> — {SIMULATION_SENTENCE}</p>
    <p className="mt-1">{RISK_SENTENCE}</p>
  </div>;
}

function NewbieCard({ view }: { view: FuturesShadowInstrumentView }) {
  const progress = gateProgress(view.scoreboardLive);
  const board = view.scoreboardLive;
  return <article className="rounded-2xl border border-[var(--border)] p-6">
    <h3 className="text-lg font-semibold">{assetName(view.instrumentId)}</h3>
    {view.latestMark
      ? <p className="mt-2 text-2xl font-semibold">{formatUsdPrice(view.latestMark.priceAtoms, view.latestMark.priceScale)}</p>
      : <p className="mt-2 text-sm text-[var(--muted)]">Ingen markedsdata ennå.</p>}
    <p className="mt-3">{newbieSentence(view)}</p>
    {view.latestMark && <p className="mt-1 text-xs text-[var(--muted)]">Sist oppdatert {view.latestMark.closeTime.slice(0, 16).replace("T", " ")} UTC · {freshnessWord[view.freshness]}</p>}
    <p className="mt-3 text-sm text-[var(--muted)]">
      {board.scoredDirectional === 0
        ? "Ingen spådommer er avsluttet og sjekket ennå."
        : `Av ${board.scoredDirectional} avsluttede spådommer traff ${board.hits}. Etter kostnader var resultatet ${BigInt(board.sumNetBps) >= 0n ? "i pluss" : "i minus"} i simuleringen.`}
    </p>
    <p className="mt-2 text-sm text-[var(--muted)]">Hver spådom sjekkes fra prisen da spådommen faktisk ble laget, ikke fra da timen stengte.</p>
    <p className="mt-2 text-sm text-[var(--muted)]">Modellen må først bevise seg over minst {progress.minimum} sjekkede spådommer og gå i pluss etter kostnader før noe annet vurderes. Antall sjekket så langt: {progress.percent} % av minimum.</p>
  </article>;
}

function Board({ title, board }: { title: string; board: FuturesShadowScoreboardView }) {
  return <div>
    <h4 className="text-sm font-semibold">{title}</h4>
    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
      <dt>Scored directional</dt><dd>{board.scoredDirectional} / {board.gateMinimum}</dd>
      <dt>Total / pending</dt><dd>{board.total} / {board.pending}</dd>
      <dt>Hit rate</dt><dd>{board.hitRateBps === null ? "—" : bpsAsPercent(board.hitRateBps)} ({board.hits} hits)</dd>
      <dt>Sum net</dt><dd>{board.sumNetBps} bps</dd>
      <dt>Net expectancy</dt><dd>{board.netExpectancyBps === null ? "—" : `${board.netExpectancyBps} bps`}</dd>
      <dt>Max drawdown</dt><dd>{board.maxDrawdownBps} bps</dd>
      <dt>Gate criteria</dt><dd>{board.gateCriteriaMet ? "met" : "not met"}</dd>
    </dl>
  </div>;
}

function AdvancedCard({ view }: { view: FuturesShadowInstrumentView }) {
  return <article className="rounded-2xl border border-[var(--border)] p-6">
    <div className="flex flex-wrap items-baseline justify-between gap-3">
      <h3 className="text-lg font-semibold">{view.instrumentId}</h3>
      <span className="text-xs text-[var(--muted)]">{freshnessWord[view.freshness]}</span>
    </div>
    {view.latestMark
      ? <p className="mt-2 text-sm">Mark close {formatUsdPrice(view.latestMark.priceAtoms, view.latestMark.priceScale)} · bar {view.latestMark.openTime} → {view.latestMark.closeTime} · fetched {view.latestMark.fetchedAt}</p>
      : <p className="mt-2 text-sm text-[var(--muted)]">Ingen markedsdata ennå.</p>}
    <div className="mt-4 grid gap-6 sm:grid-cols-2">
      <Board title="LIVE, observed entry (gate)" board={view.scoreboardLive} />
      <Board title="LIVE + BACKFILL" board={view.scoreboardAll} />
    </div>
    {view.v2 && <div className="mt-4">
      <Board title="v2 (24 t hold), LIVE, observed entry" board={view.v2.scoreboard} />
      <p className="mt-2 text-xs">Uavhengige 24-timers vinduer: {view.v2.independentWindows} uavhengige av {view.v2.scoreboard.scoredDirectional} avsluttede. Timevise spådommer overlapper, så porten betyr «ikke avkreftet ennå», aldri «bevist». Simulering.</p>
    </div>}
    {view.recent.length > 0 && <div className="mt-4 overflow-x-auto">
      <table className="w-full text-left text-xs">
        <thead><tr><th>Decision bar close</th><th>Dir</th><th>Reason</th><th>Mode</th><th>Basis</th><th>Delay</th><th>Trend bps</th><th>Mom. bps</th><th>Vol bps</th><th>Net bps</th><th>Hit</th></tr></thead>
        <tbody>{view.recent.map((item) => <tr key={item.decisionBarCloseTime}>
          <td>{item.decisionBarCloseTime}</td><td>{item.direction}</td><td>{item.reasonCode}</td><td>{item.mode}</td><td>{item.scoringBasis === "OBSERVED_MINUTE" ? "observed" : "bar close"}</td><td>{item.decisionDelayMs === null ? "—" : formatDelay(item.decisionDelayMs)}</td>
          <td>{item.trendBps ?? "—"}</td><td>{item.momentumBps ?? "—"}</td><td>{item.meanAbsReturnBps ?? "—"}</td>
          <td>{item.score ? item.score.netBps : "pending"}</td><td>{item.score?.hit === null || item.score === null ? "—" : item.score.hit ? "yes" : "no"}</td>
        </tr>)}</tbody>
      </table>
    </div>}
  </article>;
}

function ViewSwitch({ view, onChange }: { view: FuturesView; onChange?: (view: FuturesView) => void }) {
  const button = (value: FuturesView, label: string) => <button type="button" aria-pressed={view === value} onClick={() => onChange?.(value)}
    className={`rounded-lg border px-3 py-1 text-sm ${view === value ? "border-[var(--accent)] text-[var(--accent)]" : "border-[var(--border)]"}`}>{label}</button>;
  return <div role="group" aria-label="Visning" className="flex gap-2">{button("NYBEGYNNER", "Nybegynner")}{button("AVANSERT", "Avansert")}</div>;
}

function markMonitorText(row: FuturesMarkMonitorView): string {
  if (row.status === "NO_DATA" || row.ageSeconds === null) return "Ingen minuttpris ennå";
  return `Minuttpris: ${row.status}, ${row.ageSeconds} s gammel, ${row.missingMinutesLastHour} minutter mangler siste time`;
}

function MarkMonitorLines({ rows }: { rows: readonly FuturesMarkMonitorView[] }) {
  if (rows.length === 0) return null;
  return <ul className="space-y-1 text-xs text-[var(--muted)]">{rows.map((row) => <li key={row.instrumentId}>{row.instrumentId} · {markMonitorText(row)}</li>)}</ul>;
}

export function FuturesShadowPanelView({ model, view, onViewChange }: { model: FuturesShadowStatusReadModel; view: FuturesView; onViewChange?: (view: FuturesView) => void }) {
  return <div className="space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-semibold">{view === "NYBEGYNNER" ? "Hva tror modellen?" : "Futures shadow predictor"}</h2>
      <ViewSwitch view={view} onChange={onViewChange} />
    </div>
    <SimulationNotice />
    {view === "AVANSERT" && <p className="text-xs text-[var(--muted)]">Last run: {model.lastRun ? `${model.lastRun.outcome} · ${model.lastRun.startedAt}` : "none"} · generated {model.generatedAt}</p>}
    {view === "AVANSERT" && <MarkMonitorLines rows={model.markMonitor} />}
    {view === "AVANSERT" && model.v3 && <section aria-label="BTC trend v3 paper phase" className="rounded-2xl border border-[var(--border)] p-5">
      <h3 className="font-semibold">BTC trend v3 · paper only</h3>
      <p className="mt-1 text-sm text-[var(--muted)]">Phase: {model.v3.status}{model.v3.activationTime ? ` · activation ${model.v3.activationTime}` : ""}</p>
      {model.v3.warmupPlanSha256 && <p className="mt-1 break-all text-xs text-[var(--muted)]">Warm-up plan SHA-256: {model.v3.warmupPlanSha256} · rows {model.v3.warmupRowCount}</p>}
      {model.v3.weekly.length > 0 && <div className="mt-3 overflow-x-auto">
        <table className="w-full text-left text-xs"><thead><tr><th className="py-1">UTC week</th><th>Run</th><th>Mean exposure</th><th>Max exposure</th><th>Max drawdown (scaled)</th></tr></thead>
          <tbody>{model.v3.weekly.map((row) => <tr key={`${row.weekStart}-${row.strategy}`}><td className="py-1">{row.weekStart}</td><td>{row.strategy}</td>
            <td>{row.meanExposurePercentMicro}</td><td>{row.maximumExposurePercentMicro}</td><td>{row.maximumDrawdownScaled}</td></tr>)}</tbody></table>
      </div>}
    </section>}
    <div className="grid gap-6 lg:grid-cols-2">
      {model.instruments.map((instrument) => view === "NYBEGYNNER"
        ? <NewbieCard key={instrument.instrumentId} view={instrument} />
        : <AdvancedCard key={instrument.instrumentId} view={instrument} />)}
    </div>
  </div>;
}

// The chosen view lives in localStorage when it is available, otherwise in memory for this page.
let memoryView: FuturesView = "NYBEGYNNER";
const viewListeners = new Set<() => void>();
function readStoredView(): FuturesView {
  try {
    const stored = window.localStorage.getItem(FUTURES_VIEW_STORAGE_KEY);
    if (stored === "NYBEGYNNER" || stored === "AVANSERT") return stored;
  } catch {
    // Storage can be unavailable; fall back to memory.
  }
  return memoryView;
}
function subscribeView(listener: () => void): () => void {
  viewListeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { viewListeners.delete(listener); window.removeEventListener("storage", listener); };
}

type LoadState = { kind: "LOADING" } | { kind: "ERROR" } | { kind: "DATA"; model: FuturesShadowStatusReadModel };

export function FuturesShadowPanel({ initial }: { initial?: FuturesShadowStatusReadModel }) {
  const view = useSyncExternalStore(subscribeView, readStoredView, () => "NYBEGYNNER" as FuturesView);
  const [state, setState] = useState<LoadState>(initial ? { kind: "DATA", model: initial } : { kind: "LOADING" });

  useEffect(() => {
    if (initial) return;
    let mounted = true;
    fetch("/api/dashboard/futures-shadow", { cache: "no-store" })
      .then(async (response) => (response.ok ? { kind: "DATA" as const, model: (await response.json()) as FuturesShadowStatusReadModel } : { kind: "ERROR" as const }))
      .catch(() => ({ kind: "ERROR" as const }))
      .then((next) => { if (mounted) setState(next); });
    return () => { mounted = false; };
  }, [initial]);

  const changeView = (next: FuturesView) => {
    memoryView = next;
    try { window.localStorage.setItem(FUTURES_VIEW_STORAGE_KEY, next); } catch { /* kept in memory only */ }
    viewListeners.forEach((listener) => listener());
  };

  if (state.kind === "LOADING") return <section role="status" className="rounded-2xl border border-[var(--border)] p-8"><h2 className="text-xl font-semibold">Laster futures-data …</h2></section>;
  if (state.kind === "ERROR") return <section role="status" className="rounded-2xl border border-rose-400/40 p-8"><h2 className="text-xl font-semibold">Futures-data utilgjengelig</h2><p className="mt-2 text-sm text-[var(--muted)]">Lagrede markedsdata kunne ikke leses akkurat nå.</p></section>;
  return <FuturesShadowPanelView model={state.model} view={view} onViewChange={changeView} />;
}
