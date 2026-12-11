#!/usr/bin/env node
// Orchestrator. Collector agents run as separate processes in parallel (a crash or timeout in one can't hurt the
// others), then the Signals agent reads their output, then the Alerts agent reads that.
//
//   node agents/run.mjs                      run everything once
//   node agents/run.mjs --only congress,news run a subset (the analysts still run afterwards unless --no-analysis)
//   node agents/run.mjs --watch 30           repeat every 30 minutes
//   node agents/run.mjs --no-alerts          skip the alerts agent
import { spawn } from "node:child_process";
import path from "node:path";
import { ROOT, AGENTS, rebuildStatus, sleep } from "./lib/common.mjs";

const args = process.argv.slice(2);
const opt = (name) => { const i = args.findIndex((a) => a === `--${name}` || a.startsWith(`--${name}=`)); if (i < 0) return null; return args[i].includes("=") ? args[i].split("=")[1] : args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true; };
const only = opt("only") ? String(opt("only")).split(",") : null;
const watch = Number(opt("watch")) || 0;
const timeoutMs = (Number(opt("timeout")) || 300) * 1000;

function runOne(id) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [path.join(ROOT, "agents", `${id}.mjs`)], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const pipe = (s) => s.on("data", (d) => process.stdout.write(d));
    pipe(child.stdout); pipe(child.stderr);
    const timer = setTimeout(() => { console.log(`[run] ${id} timed out after ${timeoutMs / 1000}s, killing`); child.kill("SIGKILL"); }, timeoutMs);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ id, code, ms: Date.now() - started }); });
  });
}

async function cycle() {
  const t0 = Date.now();
  console.log(`\n=== agent run ${new Date().toISOString()} ===`);
  const collectors = AGENTS.filter((a) => a.kind === "collector" && (!only || only.includes(a.id)));
  const phase1 = await Promise.all(collectors.map((a) => runOne(a.id)));
  const analysts = AGENTS.filter((a) => a.kind === "analyst");
  const phase2 = []; for (const a of analysts) phase2.push(await runOne(a.id));
  const phase3 = [];
  if (!args.includes("--no-alerts")) for (const a of AGENTS.filter((x) => x.kind === "notifier")) phase3.push(await runOne(a.id));
  await rebuildStatus();
  const all = [...phase1, ...phase2, ...phase3];
  console.log(`=== done in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${all.map((r) => `${r.id}${r.code === 0 ? "✓" : "✗"}`).join(" ")} ===`);
  return all.every((r) => r.code === 0);
}

let ok = await cycle();
while (watch) {
  console.log(`[run] sleeping ${watch} min…`);
  await sleep(watch * 60_000);
  ok = await cycle();
}
process.exit(ok ? 0 : 1);
