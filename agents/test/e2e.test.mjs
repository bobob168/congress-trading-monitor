// Runs the real orchestrator in a temp directory with a mocked network: collectors in parallel → signals → alerts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = mkdtempSync(path.join(tmpdir(), "agents-e2e-"));
const out = path.join(tmp, "agents");
const read = (n) => JSON.parse(readFileSync(path.join(out, `${n}.json`), "utf8"));

test("full pipeline with mocked EDGAR and news", () => {
  const r = spawnSync(process.execPath, ["--import", path.join(root, "agents", "test", "mock-fetch.mjs"), path.join(root, "agents", "run.mjs")], {
    cwd: root, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, AGENTS_OUT_DIR: out, AGENTS_STATE_DIR: path.join(tmp, "state"), NODE_OPTIONS: `--import ${path.join(root, "agents", "test", "mock-fetch.mjs")}`, INSIDER_MIN_USD: "50000" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const status = read("status");
  for (const a of status.agents) assert.ok(["ok", "partial"].includes(a.status), `${a.id}: ${a.status} ${a.warnings}`);

  const funds = read("funds");
  assert.equal(funds.positions.length, 16);
  const p = funds.positions[0];
  assert.equal(p.basis, "holdings");
  assert.equal(p.holdings[0].ticker, "NVDA"); // resolved from the SEC ticker list
  assert.equal(p.holdings.find((h) => h.asset === "APPLE INC").ticker, "AAPL"); // from aliases
  const nvda = funds.events.find((e) => e.ticker === "NVDA");
  assert.equal(nvda.side, "buy");
  assert.equal(nvda.shares, 3_000_000);
  assert.ok(funds.events.some((e) => e.ticker === "TSLA" && e.side === "sell" && /exited/.test(e.note)));

  const ins = read("insiders");
  assert.equal(ins.events.length, 2, "the $1.5k trade is below the minimum");
  assert.ok(ins.events.every((e) => e.ticker === "NVDA" && e.side === "buy"));
  assert.equal(ins.events.find((e) => e.actor === "Smith Pat").amount, 750_000);

  const news = read("news");
  const pel = news.articles.find((a) => a.title.startsWith("Pelosi"));
  assert.deepEqual(pel.people, ["Nancy Pelosi"]);
  assert.equal(pel.lean, "buy");
  assert.ok(pel.tickers.includes("NVDA"));

  // Signals joined across agents: insiders + funds both buying NVDA.
  const sig = read("signals");
  const s = sig.signals.find((x) => x.ticker === "NVDA");
  assert.ok(s && s.direction === "buy");
  assert.ok(s.sources.includes("insider") && s.sources.includes("fund"));
  assert.ok(s.news >= 1);
  assert.ok(sig.kpis.bySource.fund > 0 && sig.kpis.bySource.insider === 2);

  const alerts = read("alerts");
  assert.ok(alerts.alerts.some((a) => a.kind === "big-trade"));
  assert.ok(alerts.alerts.some((a) => a.kind === "signal" && a.ticker === "NVDA"));
});

test("a failing collector does not take down the others and keeps previous data", () => {
  // Same temp dir: first run succeeded. Now break the network entirely for the funds agent.
  const r = spawnSync(process.execPath, [path.join(root, "agents", "funds.mjs")], {
    cwd: root, encoding: "utf8", timeout: 120_000,
    env: { ...process.env, AGENTS_OUT_DIR: out, NODE_OPTIONS: `--import ${path.join(root, "agents", "test", "offline-fetch.mjs")}` },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const funds = read("funds");
  assert.equal(funds.meta.status, "error");
  assert.equal(funds.positions.length, 16, "previous positions survive an outage");
  assert.ok(funds.meta.lastSuccessAt);
});
