#!/usr/bin/env node
// Funds Agent: SEC Form 13F-HR holdings of big funds and famous investors, and what changed since the prior quarter.
// 13F is quarterly and filed up to 45 days after quarter end, so this is "what the whales owned", not live trading.
import { daysAgo, fetchJson, fetchText, isMain, makeEvent, normName, num, parseXml, pool, readConfig, readJson, runAgent, text, DATA_DIR } from "./lib/common.mjs";
import path from "node:path";

const TOP_HOLDINGS = Number(process.env.FUNDS_TOP_HOLDINGS || 25);
const TOP_CHANGES = Number(process.env.FUNDS_TOP_CHANGES || 25);
const KEEP_DAYS = 200;

// ── parsing (exported for tests) ─────────────────────────────────────────────
export function parseInfoTable(xml) {
  const root = parseXml(xml);
  const rows = new Map();
  for (const n of root.children.flatMap((c) => [c, ...c.children]).filter((n) => n.tag === "infoTable")) {
    if (text(n, "putCall")) continue; // options are not stock positions
    const cusip = text(n, "cusip").toUpperCase();
    const shares = num(text(n, "shrsOrPrnAmt", "sshPrnamt")) ?? 0;
    const value = num(text(n, "value")) ?? 0;
    const row = rows.get(cusip) ?? { cusip, name: text(n, "nameOfIssuer"), cls: text(n, "titleOfClass"), shares: 0, value: 0 };
    row.shares += shares;
    row.value += value;
    rows.set(cusip, row);
  }
  return [...rows.values()];
}

// Values were reported in $thousands before 2023 and in dollars after.
export const valueScale = (filingDate) => (filingDate >= "2023-01-03" ? 1 : 1000);

export function diffHoldings(cur, prev) {
  const before = new Map(prev.map((p) => [p.cusip, p]));
  const out = [];
  for (const c of cur) {
    const p = before.get(c.cusip);
    before.delete(c.cusip);
    const delta = c.shares - (p?.shares ?? 0);
    const price = c.shares ? c.value / c.shares : 0;
    const kind = !p ? "new" : delta > 0 ? "add" : delta < 0 ? "trim" : "hold";
    out.push({ ...c, change: kind, deltaShares: delta, deltaValue: Math.round(delta * price), pctChange: p?.shares ? delta / p.shares : null });
  }
  for (const p of before.values()) {
    const price = p.shares ? p.value / p.shares : 0;
    out.push({ ...p, shares: 0, value: 0, change: "exit", deltaShares: -p.shares, deltaValue: -Math.round(p.value || 0), pctChange: -1, _price: price });
  }
  return out;
}

// ── ticker resolution ────────────────────────────────────────────────────────
async function buildResolver(log) {
  const map = new Map();
  const put = (name, ticker, weight = 0) => {
    const k = normName(name);
    if (!k || !ticker) return;
    const cur = map.get(k);
    if (!cur || weight > cur.weight) map.set(k, { ticker, weight });
  };
  // 1) names + tickers already in the repo dataset (weighted by how often Congress trades them)
  const tickers = (await readJson(path.join(DATA_DIR, "tickers.json"), [])) ?? [];
  const weight = new Map(tickers.map((t) => [t.ticker, t.trade_count]));
  const trades = (await readJson(path.join(DATA_DIR, "trades.json"), [])) ?? [];
  for (const t of trades) if (t.ticker && t.asset_name) put(t.asset_name, t.ticker, weight.get(t.ticker) ?? 1);
  // 2) SEC's own ticker list (best effort)
  try {
    const sec = await fetchJson("https://www.sec.gov/files/company_tickers.json");
    for (const c of Object.values(sec)) put(c.title, c.ticker, 0.5);
  } catch (err) {
    log(`SEC ticker list unavailable (${err.message}); falling back to repo names only`);
  }
  // 3) hand-written aliases always win
  const aliases = (await readConfig("aliases.json", {})) ?? {};
  for (const [k, v] of Object.entries(aliases)) if (!k.startsWith("_")) map.set(normName(k), { ticker: v, weight: Infinity });
  return (name) => map.get(normName(name))?.ticker ?? null;
}

// ── EDGAR ────────────────────────────────────────────────────────────────────
const pad = (cik) => String(cik).padStart(10, "0");
async function latest13F(cik) {
  const sub = await fetchJson(`https://data.sec.gov/submissions/CIK${pad(cik)}.json`);
  const r = sub.filings?.recent;
  const filings = [];
  for (let i = 0; i < (r?.form?.length ?? 0); i++) {
    if (r.form[i] === "13F-HR") filings.push({ acc: r.accessionNumber[i], filed: r.filingDate[i], period: r.reportDate[i] });
  }
  return { name: sub.name, filings: filings.slice(0, 2) };
}

async function loadInfoTable(cik, filing) {
  const base = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${filing.acc.replace(/-/g, "")}`;
  const idx = await fetchJson(`${base}/index.json`);
  const files = (idx.directory?.item ?? []).filter((f) => /\.xml$/i.test(f.name) && !/primary_doc/i.test(f.name));
  files.sort((a, b) => Number(b.size || 0) - Number(a.size || 0));
  if (!files.length) throw new Error(`no information table in ${filing.acc}`);
  const rows = parseInfoTable(await fetchText(`${base}/${files[0].name}`, { timeoutMs: 60_000 }));
  const k = valueScale(filing.filed);
  return { rows: rows.map((r) => ({ ...r, value: r.value * k })), url: `${base}/` };
}

if (isMain(import.meta.url)) runAgent("funds", async ({ log, prev }) => {
  const cfg = (await readConfig("funds.json", { funds: [] })).funds;
  const resolve = await buildResolver(log);
  const events = [], positions = [], warnings = [];

  const { results, errors } = await pool(cfg, 3, async (f) => {
    const { name, filings } = await latest13F(f.cik);
    if (!filings.length) throw new Error(`${f.label}: no 13F-HR filings found`);
    const cur = await loadInfoTable(f.cik, filings[0]);
    const prior = filings[1] ? await loadInfoTable(f.cik, filings[1]).catch(() => null) : null;
    return { f, name, filing: filings[0], cur, prior };
  });
  warnings.push(...errors);

  for (const { f, name, filing, cur, prior } of results) {
    const total = cur.rows.reduce((s, r) => s + r.value, 0) || 1;
    const rows = prior ? diffHoldings(cur.rows, prior.rows) : cur.rows.map((r) => ({ ...r, change: "hold", deltaShares: 0, deltaValue: 0, pctChange: null }));
    const actorId = `fund_${Number(f.cik)}`;
    const actor = f.person ? `${f.person} (${f.label})` : name || f.label;
    const held = rows.filter((r) => r.change !== "exit").sort((a, b) => b.value - a.value);
    positions.push({
      actorId, actor, actorType: f.person ? "investor" : "fund", role: `13F · ${name || f.label} · period ${filing.period}`, source: "fund", basis: "holdings",
      totals: { value: total, positions: held.length, asOf: filing.period, filed: filing.filed },
      holdings: held.slice(0, TOP_HOLDINGS).map((r) => ({ ticker: resolve(r.name), asset: r.name, value: r.value, shares: r.shares, pct: r.value / total, change: r.change, deltaShares: r.deltaShares, pctChange: r.pctChange })),
    });
    if (prior) {
      const moves = rows.filter((r) => r.change !== "hold" && Math.abs(r.deltaValue) > 0).sort((a, b) => Math.abs(b.deltaValue) - Math.abs(a.deltaValue)).slice(0, TOP_CHANGES);
      for (const r of moves) {
        events.push(makeEvent({
          id: `fund:${f.cik}:${filing.acc}:${r.cusip}`, source: "fund", actorId, actor, actorType: f.person ? "investor" : "fund", role: `13F quarter ending ${filing.period}`,
          ticker: resolve(r.name), asset: r.name, side: r.deltaShares > 0 ? "buy" : "sell", amount: Math.abs(r.deltaValue), shares: Math.abs(r.deltaShares),
          price: r.shares ? Math.round((r.value / r.shares) * 100) / 100 : null, date: filing.period, filedDate: filing.filed, url: cur.url,
          note: { new: "new position", add: "added to position", trim: "trimmed position", exit: "exited position" }[r.change] + (r.pctChange != null && r.change !== "new" ? ` (${r.change === "exit" ? "-100" : (r.pctChange * 100).toFixed(0)}% shares)` : ""),
        }));
      }
    }
    log(`${actor}: ${held.length} holdings, quarter ${filing.period}`);
  }

  // Keep what we had for funds that failed this time.
  const have = new Set(positions.map((p) => p.actorId));
  const cutoff = daysAgo(KEEP_DAYS);
  for (const p of prev?.positions ?? []) if (!have.has(p.actorId) && cfg.some((f) => `fund_${Number(f.cik)}` === p.actorId)) positions.push(p);
  const ev = new Map();
  for (const e of [...(prev?.events ?? []), ...events]) if (e.filedDate >= cutoff && (have.has(e.actorId) ? events.includes(e) : true)) ev.set(e.id, e);
  const finalEvents = [...ev.values()].sort((a, b) => b.filedDate.localeCompare(a.filedDate) || (b.amount ?? 0) - (a.amount ?? 0));
  const resolved = finalEvents.filter((e) => e.ticker).length;
  return { events: finalEvents, positions, warnings: [...new Set(warnings)], status: !results.length ? "error" : warnings.length ? "partial" : "ok", meta: { summary: `${positions.length}/${cfg.length} funds; ${resolved}/${finalEvents.length} moves mapped to tickers` } };
});
