// Shared plumbing for the agents. Agents never import each other: the only thing they share is this file and the
// JSON "bus" directory (public/data/agents/). Each agent writes <name>.json there; downstream agents read it.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const DATA_DIR = process.env.AGENTS_DATA_DIR || path.join(ROOT, "public", "data");
export const OUT_DIR = process.env.AGENTS_OUT_DIR || path.join(DATA_DIR, "agents");
export const STATE_DIR = process.env.AGENTS_STATE_DIR || path.join(ROOT, "agents", ".state");
export const CONFIG_DIR = path.join(ROOT, "agents", "config");

// Registry used for the status board. `needs` documents who reads whose output (it is not enforced at runtime).
export const AGENTS = [
  { id: "congress", label: "Congress Agent", kind: "collector", role: "Reads House, Senate and executive-branch STOCK Act disclosures", needs: [] },
  { id: "funds", label: "Funds Agent", kind: "collector", role: "Pulls SEC 13F holdings of big funds and famous investors", needs: [] },
  { id: "insiders", label: "Insiders Agent", kind: "collector", role: "Pulls SEC Form 4 insider buys and sells", needs: [] },
  { id: "news", label: "News Agent", kind: "collector", role: "Reads news feeds and tags stocks and people", needs: [] },
  { id: "signals", label: "Signals Agent", kind: "analyst", role: "Finds stocks several kinds of big money agree on", needs: ["congress", "funds", "insiders", "news"] },
  { id: "alerts", label: "Alerts Agent", kind: "notifier", role: "Pushes big trades and signals to your channels", needs: ["signals", "congress", "funds", "insiders"] },
];

// True when the file is run directly (so test files can import an agent's parsers without running it).
export const isMain = (metaUrl) => !!process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === metaUrl;

export const DAY = 86400_000;
export const isoDay = (d = new Date()) => new Date(d).toISOString().slice(0, 10);
export const daysAgo = (n, from = Date.now()) => isoDay(from - n * DAY);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const hash = (s) => createHash("sha1").update(String(s)).digest("hex").slice(0, 12);
export const log = (agent, ...a) => console.log(`[${agent}]`, ...a);

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value, { pretty = false } = {}) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, pretty ? 2 : 0));
  await rename(tmp, file);
}

export const readConfig = (name, fallback = null) => readJson(path.join(CONFIG_DIR, name), fallback);
export const readOutput = (agent, dir = OUT_DIR) => readJson(path.join(dir, `${agent}.json`), null);

// ── HTTP ─────────────────────────────────────────────────────────────────────
// SEC asks every client to identify itself and to stay under 10 requests/second.
export const USER_AGENT = process.env.SEC_USER_AGENT || "congress-trading-monitor-agents (set SEC_USER_AGENT='Your Name you@example.com')";
let lastSec = 0;
async function secThrottle() {
  const wait = lastSec + 150 - Date.now();
  lastSec = Math.max(Date.now(), lastSec + 150);
  if (wait > 0) await sleep(wait);
}

export async function fetchText(url, { headers = {}, timeoutMs = 25_000, retries = 2 } = {}) {
  const isSec = /(^|\.)sec\.gov\//.test(url.replace(/^https?:\/\//, ""));
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      if (isSec) await secThrottle();
      const res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: "*/*", ...headers },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 || res.status >= 500) throw new Error(`HTTP ${res.status}`);
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.fatal = true;
        throw err;
      }
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (err.fatal) break;
      await sleep(600 * (attempt + 1));
    }
  }
  throw new Error(`${lastErr?.message || lastErr} (${url})`);
}
export const fetchJson = async (url, opts) => JSON.parse(await fetchText(url, opts));

// Run `fn` over items with limited concurrency; failures are collected, not thrown.
export async function pool(items, limit, fn) {
  const results = [];
  const errors = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        try {
          results[idx] = await fn(items[idx], idx);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }),
  );
  return { results: results.filter((r) => r !== undefined), errors };
}

// ── Tiny XML parser (no dependencies) ───────────────────────────────────────
// Enough for SEC Form 4 / 13F documents and RSS / Atom. Namespace prefixes are dropped.
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
export const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENT[e] ?? m;
  });

export function parseXml(xml) {
  const root = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.-]+)((?:\s+[^\s=>\/]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[3]) {
      const tag = m[3].replace(/^.*:/, "");
      if (m[2]) {
        if (stack.length > 1) stack.pop();
      } else {
        const attrs = {};
        for (const a of m[4].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1].replace(/^.*:/, "")] = decode(a[2] ?? a[3]);
        const node = { tag, attrs, children: [], text: "" };
        top.children.push(node);
        if (!m[5]) stack.push(node);
      }
    } else if (m[6] !== undefined) top.text += decode(m[6]);
  }
  return root;
}

// find(node, "a", "b") → first child a then its first child b. all(node, "x") → every direct child x.
export const find = (node, ...tags) => tags.reduce((n, t) => n?.children.find((c) => c.tag === t), node);
export const all = (node, tag) => node?.children.filter((c) => c.tag === tag) ?? [];
export const text = (node, ...tags) => {
  const n = tags.length ? find(node, ...tags) : node;
  return n ? n.text.trim() : "";
};
export function* walk(node) {
  yield node;
  for (const c of node.children) yield* walk(c);
}
export const findDeep = (node, tag) => {
  for (const n of walk(node)) if (n.tag === tag) return n;
  return null;
};
export const num = (v) => {
  const n = Number(String(v ?? "").replace(/[$,\s]/g, ""));
  return Number.isFinite(n) && String(v ?? "").trim() !== "" ? n : null;
};

// ── Event model ──────────────────────────────────────────────────────────────
// Every collector emits events in this one shape, which is what lets the other agents and the dashboard work
// across sources without knowing where a trade came from.
//   source: congress | fund | insider     side: buy | sell | other
export function makeEvent(e) {
  const low = e.amountLow ?? e.amount ?? null;
  const high = e.amountHigh ?? e.amount ?? low;
  return {
    id: e.id,
    source: e.source,
    actorId: e.actorId,
    actor: e.actor,
    actorType: e.actorType, // politician | executive | fund | investor | insider
    role: e.role ?? null,
    ticker: e.ticker ?? null,
    asset: e.asset ?? null,
    side: e.side,
    amountLow: low,
    amountHigh: high,
    amount: low == null ? null : Math.round((low + (high ?? low)) / 2),
    shares: e.shares ?? null,
    price: e.price ?? null,
    date: e.date, // when the trade happened (13F: quarter end)
    filedDate: e.filedDate ?? e.date, // when it became public
    url: e.url ?? null,
    note: e.note ?? null,
  };
}

export const REAL_TICKER = /^[A-Z]{1,5}([.-][A-Z])?$/;

export function mergeEvents(prev, next, keepDays, now = Date.now()) {
  const cutoff = daysAgo(keepDays, now);
  const byId = new Map();
  for (const e of [...prev, ...next]) if ((e.filedDate || e.date) >= cutoff) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => (b.filedDate || "").localeCompare(a.filedDate || "") || (b.amount ?? 0) - (a.amount ?? 0));
}

// ── Agent runner ─────────────────────────────────────────────────────────────
// collect(ctx) returns { events, positions, extra }. On failure the previous output is kept and flagged, so a flaky
// network never wipes the dashboard.
export async function runAgent(name, collect) {
  const started = Date.now();
  const file = path.join(OUT_DIR, `${name}.json`);
  const prev = await readJson(file, null);
  let out;
  try {
    const res = await collect({ prev, name, log: (...a) => log(name, ...a), now: started });
    const warnings = res.warnings ?? [];
    const events = res.events ?? [];
    const ok = res.status ?? (warnings.length && !events.length && !(res.positions ?? []).length ? "error" : warnings.length ? "partial" : "ok");
    out = {
      agent: name,
      generatedAt: new Date().toISOString(),
      events,
      positions: res.positions ?? [],
      ...(res.extra ?? {}),
      meta: {
        status: ok,
        durationMs: Date.now() - started,
        eventCount: events.length,
        positionCount: (res.positions ?? []).length,
        warnings: warnings.slice(0, 10),
        lastSuccessAt: ok === "error" ? prev?.meta?.lastSuccessAt ?? null : new Date().toISOString(),
        ...(res.meta ?? {}),
      },
    };
    if (ok === "error" && prev) out = { ...prev, meta: { ...prev.meta, status: "error", durationMs: Date.now() - started, warnings: warnings.slice(0, 10), lastAttemptAt: new Date().toISOString() } };
  } catch (err) {
    log(name, "FAILED:", err.message);
    out = prev
      ? { ...prev, meta: { ...prev.meta, status: "error", durationMs: Date.now() - started, warnings: [err.message], lastAttemptAt: new Date().toISOString() } }
      : { agent: name, generatedAt: new Date().toISOString(), events: [], positions: [], meta: { status: "error", durationMs: Date.now() - started, eventCount: 0, positionCount: 0, warnings: [err.message], lastSuccessAt: null } };
  }
  await writeJson(file, out);
  await rebuildStatus();
  log(name, `${out.meta.status}: ${out.meta.eventCount} items, ${out.meta.positionCount} positions in ${(out.meta.durationMs / 1000).toFixed(1)}s${out.meta.warnings.length ? ` (${out.meta.warnings[0]})` : ""}`);
  return out;
}

// status.json is derived from each agent's own file, so parallel agents can't clobber each other's entries.
export async function rebuildStatus() {
  const agents = [];
  for (const a of AGENTS) {
    const out = existsSync(path.join(OUT_DIR, `${a.id}.json`)) ? await readOutput(a.id) : null;
    agents.push({ ...a, status: out?.meta?.status ?? "never-run", generatedAt: out?.generatedAt ?? null, lastSuccessAt: out?.meta?.lastSuccessAt ?? null, durationMs: out?.meta?.durationMs ?? null, eventCount: out?.meta?.eventCount ?? 0, positionCount: out?.meta?.positionCount ?? 0, summary: out?.meta?.summary ?? null, warnings: out?.meta?.warnings ?? [] });
  }
  await writeJson(path.join(OUT_DIR, "status.json"), { generatedAt: new Date().toISOString(), agents });
}

// ── Name → ticker resolution (13F gives issuer names, not tickers) ──────────
const DROP = new Set("INC CORP CORPORATION CO COMPANY LTD LIMITED PLC NEW DEL THE HOLDINGS HLDGS GROUP LP LLC COM CL CLASS A B C SHS ADR ORD N V SA NV AG".split(" "));
export function normName(s) {
  return String(s || "")
    .toUpperCase()
    .replace(/&/g, " AND ")
    .replace(/\s+-\s+.*$/, "") // "Apple Inc. - Common Stock"
    .replace(/\/[A-Z]{2}\/?/g, " ")
    .replace(/[^A-Z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !DROP.has(w))
    .join(" ");
}
