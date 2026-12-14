import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { waitForSecObservationDatabase } from "./sec-observation-postgres-readiness.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const token = randomUUID().replaceAll("-", "");
const label = `money-machine.standing-paper-test=${token}`;
const container = `mm-standing-paper-test-${token}`;
const volume = `mm-standing-paper-test-${token}`;
const database = `mm_paper_${token}`;
const probeMode = process.argv.includes("--pre-profit-v1") ? "pre-profit-v1" : process.argv.includes("--pre-cycle-v1") ? "pre-cycle-v1" : process.argv.find(value => value.startsWith("--probe="))?.slice("--probe=".length);
const workerDemo = process.argv.includes("--worker-demo");
const password = "postgres";
const temporary = await mkdtemp(join(tmpdir(), "mm-standing-paper-test-"));
const report = join(temporary, "vitest-report.json");
let child;
let interrupted = false;
let primaryError;
function ensureWorkNotInterrupted() { if (interrupted) throw new Error("STANDING_PAPER_TEST_INTERRUPTED"); }

function run(command, args, options = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdio = options.capture ? [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"] : options.input === undefined ? "inherit" : ["pipe", "inherit", "inherit"];
    const processChild = spawn(command, args, { cwd: root, env: options.env ?? process.env, windowsHide: true, stdio });
    child = processChild;
    let output = "";
    if (options.capture) {
      processChild.stdout?.on("data", chunk => { output += chunk.toString(); });
      processChild.stderr?.on("data", chunk => { output += chunk.toString(); });
    }
    if (options.input !== undefined) processChild.stdin.end(options.input);
    processChild.once("error", rejectPromise);
    let timer;
    if (options.timeoutMs) timer = setTimeout(() => processChild.kill("SIGTERM"), options.timeoutMs);
    processChild.once("close", (code, signal) => {
      if (timer) clearTimeout(timer);
      if (child === processChild) child = undefined;
      if (code === 0) resolvePromise({ output });
      else rejectPromise(new Error(`${command} exited ${code ?? signal}${output ? `: ${output.trim().slice(-1200)}` : ""}`));
    });
  });
}

function onSignal(signal) {
  interrupted = true;
  if (child && !child.killed) child.kill(signal === "SIGINT" ? "SIGINT" : "SIGTERM");
}
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

async function exists(kind, name) {
  try { await run("docker", [kind, "inspect", name], { capture: true }); return true; }
  catch (error) {
    if (/no such (object|container|volume)/i.test(error.message)) return false;
    throw new Error(`Cannot verify task-owned ${kind} cleanup: ${error.message}`, { cause: error });
  }
}

async function cleanup() {
  const errors = [];
  for (const [args, kind, name] of [
    [["rm", "--force", "--volumes", container], "container", container],
    [["volume", "rm", volume], "volume", volume],
  ]) {
    try { await run("docker", args, { capture: true }); }
    catch (error) { if (!/no such (object|container|volume)/i.test(error.message)) errors.push(error); }
    try { if (await exists(kind, name)) errors.push(new Error(`Task-owned ${kind} still exists: ${name}`)); }
    catch (error) { errors.push(error); }
  }
  try { await rm(temporary, { recursive: true, force: true }); }
  catch (error) { errors.push(error); }
  for (const path of [report, temporary]) {
    try { await lstat(path); errors.push(new Error(`Temporary test resource remains: ${path}`)); }
    catch (error) { if (error.code !== "ENOENT") errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "STANDING_PAPER_TEST_CLEANUP_FAILED");
  console.log("Standing paper PostgreSQL cleanup verified: task container, volume, report, and temporary directory removed.");
}

try {
  await writeFile(report, "");
  ensureWorkNotInterrupted();
  await run("docker", ["info", "--format", "{{.ServerVersion}}"], { capture: true });
  const port = await new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return rejectPort(new Error("Could not allocate local PostgreSQL port"));
      const selected = address.port;
      server.close(error => error ? rejectPort(error) : resolvePort(selected));
    });
  });
  await run("docker", ["volume", "create", "--label", label, volume], { capture: true });
  await run("docker", ["run", "--detach", "--name", container, "--label", label, "--publish", `127.0.0.1:${port}:5432`, "--volume", `${volume}:/var/lib/postgresql/data`, "--env", "POSTGRES_USER=postgres", "--env", `POSTGRES_PASSWORD=${password}`, "--env", `POSTGRES_DB=${database}`, "postgres:17-alpine"], { capture: true });
  await waitForSecObservationDatabase({ run, container, database, ensureWorkNotInterrupted });
  ensureWorkNotInterrupted();
  const bootstrap = `create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls; create schema auth; create table auth.users (id uuid primary key); create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;`;
  await run("docker", ["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { input: bootstrap, capture: true });
  const migrations = (await readdir(join(root, "supabase", "migrations"))).filter(name => name.endsWith(".sql"))
    .filter(name => probeMode !== "pre-cycle-v1" || !name.includes("standing_paper_cycle_execution"))
    .filter(name => probeMode !== "pre-profit-v1" || !name.includes("standing_paper_profit_recording"))
    .sort();
  for (const migration of migrations) {
    ensureWorkNotInterrupted();
    if (probeMode === "interrupt-migration") setTimeout(() => onSignal("SIGINT"), 250).unref();
    const input = probeMode === "interrupt-migration" ? "select pg_sleep(30);" : await readFile(join(root, "supabase", "migrations", migration), "utf8");
    await run("docker", ["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { input, capture: true });
    ensureWorkNotInterrupted();
  }
  if (probeMode === "failure") await run("docker", ["exec", "-i", container, "psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { input: "drop table public.standing_paper_policies cascade;", capture: true });
  console.log(`Applied ${migrations.length} migrations to the task-owned local PostgreSQL database${probeMode === "pre-cycle-v1" ? " (cycle-v2 migration intentionally omitted)" : probeMode === "pre-profit-v1" ? " (profit-recording migration intentionally omitted)" : ""}.`);
  const env = { ...process.env, MONEY_MACHINE_INTEGRATION_TEST: "1", ...(probeMode === "pre-cycle-v1" ? { MONEY_MACHINE_PRE_CYCLE_TEST: "1" } : {}), ...(probeMode === "pre-profit-v1" ? { MONEY_MACHINE_PRE_PROFIT_TEST: "1" } : {}), MM_STANDING_PAPER_TEST_DATABASE_URL: `postgresql://postgres:${password}@127.0.0.1:${port}/${database}` };
  let suiteError;
  ensureWorkNotInterrupted();
  if (probeMode === "interrupt-tests") setTimeout(() => onSignal("SIGINT"), 250).unref();
  const testArgs = [resolve(root, "node_modules", "vitest", "vitest.mjs"), "run", "--config", "vitest.integration.config.ts", "tests/integration/standing-paper-policy.test.ts", ...(probeMode ? [] : ["tests/integration/perp-paper.test.ts"])];
  if (probeMode === "pre-profit-v1") testArgs.push("--testNamePattern=keeps legacy rounds working without profit schema and rejects opted in drafts before writes");
  if (probeMode === "pre-cycle-v1") testArgs.push("--testNamePattern=keeps v1 status reads and worker rounds working without the cycle-v2 schema|rejects cycle-v2 before heartbeat or writes when its migration is absent|uses the snapshotted cycle version for a run waiting on the policy lock|rejects stored cycle v2 before heartbeat when its schema is absent");
  testArgs.push("--reporter=json", `--outputFile=${report}`);
  try { await run(process.execPath, testArgs, { env }); }
  catch (error) { suiteError = error; }
  if (probeMode === "interrupt-tests") throw new Error(interrupted ? "STANDING_PAPER_TEST_INTERRUPTED_AS_EXPECTED" : "STANDING_PAPER_TEST_INTERRUPT_PROBE_FAILED");
  if (probeMode === "interrupt-migration") throw new Error(interrupted ? "STANDING_PAPER_TEST_INTERRUPTED_AS_EXPECTED" : "STANDING_PAPER_MIGRATION_INTERRUPT_PROBE_FAILED");
  const reportText = await readFile(report, "utf8");
  if (!reportText.trim() && suiteError) throw suiteError;
  const output = JSON.parse(reportText);
  const assertions = output.testResults?.flatMap(file => file.assertionResults ?? []) ?? [];
  console.log(assertions.map(item => `${item.status}: ${item.title}${item.failureMessages?.length ? `\n${item.failureMessages.join("\n")}` : ""}`).join("\n"));
  const cases = [
    "binds profit recording terms to separate owner confirmation before first activation",
    "persists profit recording from reconciled sales across restart replay and concurrent recorders",
    "protects profit from a sale before a later buy in the same round",
    "rolls back profit terms and policy activation together after an injected transition failure",
    "rolls back sale ledger checkpoint and profit recording together after an allocation failure",
    "rejects tampered durable profit allocation on record replay and hosted preflight",
    "status reports corrupt and incomplete profit history unavailable without repairing allocations",
    "grants only owner scoped reads of immutable record only profit material",
    "creates one owned empty PAPER/NOK account under concurrent requests without deposits or policy writes",
    "preflights the exact hosted target and rejects wrong account, policy, status, or capital without writes",
    "posts one policy-scoped 200 NOK initial contribution across hosted worker rounds and restart",
    "settles a one-deposit BUY-SELL-BUY cycle atomically across restart, replay, concurrency, pause, and stop",
    "hosted worker resumes from the saved cycle configuration and cannot accept caller overrides",
      "requires explicit cycle-v2 start capital before heartbeat or any write",
    "runs v2 workers through one seed, concurrent round replay, restart, sale and rebuy",
    "serializes concurrent hosted processes to one policy-scoped initial contribution",
    "rolls back hosted initial capital and all settlement writes after a forced transaction failure",
    "continues one account across runner instances; replay and concurrent budget use stay idempotent",
    "creates only one DRAFT under concurrent owner requests and requires fresh confirmation to activate",
    "rejects activation when persisted cycle-v2 limits change after the owner reviewed them",
    "rejects existing ledger activity and foreign ownership without inserting policy history",
    "rejects a pre-existing account ledger and an external ledger change between rounds",
    "rechecks account eligibility after waiting for the locked account row",
    "rejects malformed checkpoints without writing or resetting loss margin",
    "rollback after persistence writes leaves no partial settlement",
    "deposit and process restart preserve contribution-adjusted loss margin",
    "pause and stop block new rounds before orders are written",
    "enforces policy ownership, expected status, and one transition under double-click concurrency",
    "lets an in-flight worker round finish before pause or stop, then blocks the next round",
    "resumes at the next durable round after process restart without replaying settlements",
    "converges two workers starting the same round to one durable settlement",
    "waits without writes while paused and resumes after deterministic policy transition",
    "observes STOPPED as a worker exit state without writing a round",
    "persists per-instance heartbeat, paused wait, normal exit, stale liveness and owner scope",
    "summarizes all owned heartbeat instances while returning a capped detail list",
    "stops with a checkpoint failure code and leaves the transaction untouched",
    "stops on ledger divergence without committing a worker round",
    "finishes an in-flight transaction after stop signal and enters no next round",
    "requires a continuous interval and interrupts interval waiting immediately",
    "stops the actual CLI process through its control channel during a locked settlement",
    "reads a consistent owned paper status snapshot and never exposes another owner's policy",
    "bounds history independently for each policy and accepts distinct runner timestamps",
    "grants authenticated status reads through migrations while preserving owner RLS",
    "keeps v1 status reads and worker rounds working without the cycle-v2 schema",
    "creates the seven USD ledger accounts for a PERP_FUTURES account",
    "keeps SPOT accounts at two ledger accounts and SPOT as the default product",
    "rejects PERP_FUTURES accounts that are not PAPER and USD",
    "refuses to change product_kind after creation",
    "allows one PERP_FUTURES account per owner",
    "refuses a standing paper policy on a PERP_FUTURES account",
    "refuses perp journals on SPOT accounts and spot settlements on PERP accounts",
    "installs append-only triggers on every perp paper table",
    "creates one owned PERP_FUTURES account under concurrent requests",
    "persists a replay whose ledger balances equal the in-memory simulation",
    "returns the stored run for the same key and input, and conflicts on a different input",
    "refuses another owner's account and SPOT accounts",
    "stores exactly one run under concurrent persists of the same request",
    "leaves no rows after a failure injected after JOURNALS",
    "leaves no rows after a failure injected after POSITIONS",
    "stores a run with no trades as just the starting deposit",
    "grants the owner reads of every perp table, a stranger none, and anon nothing",
    "refuses perp rows that link to another account's run or journal, or to the wrong journal type",
    "treats the same replay with keys in another order as the same request",
    "rejects a stored position update after a persisted run",
    "rebuilds the same journals, open positions and closed records as the in-memory replay",
    "shows the owner their balances, positions and latest run, and nothing to another owner",
    "caps recent closes at 50",
    "stores bars idempotently and refuses a revised close",
    "stores funding idempotently and refuses a revised rate",
    "stores one prediction per bar, its score, and exposes it in the status",
    "runs a tick end to end, keeping one instrument's revision out of the other's writes",
    "stores a LIVE prediction's observed time and its v2 score, and counts only those in the gate",
    "creates the shadow dispatch clock function, closed to client roles",
    "creates the mark monitor dispatch function, closed to client roles",
    "stores v2 shadow predictions and observed scores in their own tables, closed to client roles",
    "creates perp_mark_ticks closed to client roles",
    "perp_mark_ticks is append only",
    "rejects a non-positive price or a wrong instrument",
    "insert is idempotent",
    "loadMarkHealth reports FRESH, STALE and NO_DATA",
    "keeps market and shadow tables append-only and closed to client roles",
  ];
  const preCycleCases = [
    "keeps v1 status reads and worker rounds working without the cycle-v2 schema",
    "rejects cycle-v2 before heartbeat or writes when its migration is absent",
    "uses the snapshotted cycle version for a run waiting on the policy lock",
    "rejects stored cycle v2 before heartbeat when its schema is absent",
  ];
  const expectedCases = probeMode === "pre-profit-v1" ? ["keeps legacy rounds working without profit schema and rejects opted in drafts before writes"] : probeMode === "pre-cycle-v1" ? preCycleCases : cases;
  if (probeMode === "failure") {
    if (!suiteError || !assertions.some(item => item.status === "failed")) throw new Error("STANDING_PAPER_FAILURE_PROBE_DID_NOT_FAIL");
    console.log("Confirmed deliberate PostgreSQL suite failure; later work stopped and cleanup completed.");
    suiteError = undefined;
  }
  for (const title of probeMode === "failure" ? [] : expectedCases) {
    const test = assertions.find(item => item.title === title);
    if (test?.status !== "passed") throw new Error(`STANDING_PAPER_TEST_CASE_NOT_CONFIRMED ${title}: ${test?.status ?? "missing"}${test?.failureMessages?.length ? `: ${test.failureMessages.join(" | ")}` : ""}`);
  }
  ensureWorkNotInterrupted();
  if (suiteError) throw suiteError;
  if (probeMode === "pre-cycle-v1") console.log("Confirmed all targeted pre-cycle compatibility checks passed; cycle-v2 migration was not applied.");
  else if (probeMode === "pre-profit-v1") console.log("Confirmed targeted legacy compatibility passed; profit-recording migration was not applied.");
  else if (probeMode !== "failure") console.log("Confirmed all standing paper PostgreSQL cases passed (not skipped).");
  if (workerDemo) {
    ensureWorkNotInterrupted();
    const tsx = resolve(root, "node_modules", "tsx", "dist", "cli.mjs");
    await run(process.execPath, ["--conditions=react-server", tsx, "--tsconfig", resolve(root, "scripts", "tsconfig.json"), resolve(root, "scripts", "standing-paper-worker-demo.ts")], { env });
  }
} catch (error) { primaryError = interrupted && probeMode?.startsWith("interrupt-") ? new Error("STANDING_PAPER_TEST_INTERRUPTED_AS_EXPECTED", { cause: error }) : error; }
finally {
  try { await cleanup(); }
  catch (error) { if (!primaryError) primaryError = error; else console.error(error.message); }
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
}
if (primaryError) { console.error(primaryError.message); process.exitCode = interrupted && /INTERRUPTED_AS_EXPECTED/.test(primaryError.message) ? 0 : interrupted ? 130 : 1; }
