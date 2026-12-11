#!/usr/bin/env node
// Congress Agent: turns the repo's STOCK Act dataset (House Clerk, Senate eFD, OGE) into the shared event format,
// and works out each politician's estimated positions. Works fully offline from public/data/.
//
// Disclosures give amount *ranges* and only trades, not balances, so "position" here means disclosed net buying
// over the lookback window (midpoint of each range), not a brokerage balance.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, daysAgo, isMain, makeEvent, readJson, runAgent, REAL_TICKER } from "./lib/common.mjs";

const EVENT_DAYS = Number(process.env.CONGRESS_EVENT_DAYS || 90); // how far back the feed goes
const POSITION_DAYS = Number(process.env.CONGRESS_POSITION_DAYS || 730); // lookback for net positions
const TOP_HOLDINGS = 15;
const MAX_EVENTS = 3000;

const side = (t) => (/^purchase/i.test(t || "") ? "buy" : /^sale/i.test(t || "") ? "sell" : "other");
const mid = (t) => {
  const lo = t.amount_range_low, hi = t.amount_range_high;
  if (lo == null) return null;
  return Math.round((lo + (hi ?? lo)) / 2);
};
const actorType = (f) => (f.branch === "executive" ? "executive" : "politician");
const subtitle = (f) => (f.branch === "executive" ? [f.office, f.agency].filter(Boolean).join(" · ") : [f.chamber === "senate" ? "Senate" : "House", [f.party, f.state].filter(Boolean).join("-")].filter(Boolean).join(" · "));

if (isMain(import.meta.url)) runAgent("congress", async ({ log }) => {
  const dir = path.join(DATA_DIR, "filer");
  const files = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith(".json"));
  if (!files.length) throw new Error(`no filer files in ${dir}`);
  const evCut = daysAgo(EVENT_DAYS), posCut = daysAgo(POSITION_DAYS);
  const events = [], positions = [];
  let latestFiling = "";

  for (const file of files) {
    const d = await readJson(path.join(dir, file));
    if (!d?.filer) continue;
    const f = d.filer;
    const book = new Map();
    let buy = 0, sell = 0, n = 0;
    for (const t of d.trades ?? []) {
      const s = side(t.transaction_type);
      const amount = mid(t);
      const filed = t.filing_date || t.transaction_date;
      if (filed > latestFiling) latestFiling = filed;
      const symbol = t.ticker && REAL_TICKER.test(t.ticker) ? t.ticker : null;
      // The feed is about stocks/ETFs: bonds, T-bills and other no-ticker assets are left out.
      if (symbol && (filed >= evCut || t.transaction_date >= evCut)) {
        events.push(makeEvent({
          id: `congress:${t.id}`, source: "congress", actorId: f.id, actor: f.full_name, actorType: actorType(f),
          role: subtitle(f), ticker: symbol, asset: t.asset_name, side: s,
          amountLow: t.amount_range_low, amountHigh: t.amount_range_high ?? t.amount_range_low, date: t.transaction_date,
          filedDate: filed, url: t.doc_url, note: [t.owner && `owner: ${t.owner}`, t.is_late ? "filed late" : null, t.comment].filter(Boolean).join(" · ") || null,
        }));
      }
      if (t.transaction_date < posCut || amount == null || s === "other") continue;
      const key = symbol;
      if (!key) continue;
      const row = book.get(key) ?? { ticker: key, asset: t.asset_name, buy: 0, sell: 0, trades: 0, last: "" };
      row[s] += amount;
      row.trades++;
      if (t.transaction_date > row.last) row.last = t.transaction_date;
      book.set(key, row);
      if (s === "buy") buy += amount; else sell += amount;
      n++;
    }
    if (!n) continue;
    const holdings = [...book.values()].map((r) => ({ ...r, value: r.buy - r.sell, net: r.buy - r.sell }))
      .sort((a, b) => b.buy + b.sell - (a.buy + a.sell)).slice(0, TOP_HOLDINGS);
    positions.push({ actorId: f.id, actor: f.full_name, actorType: actorType(f), role: subtitle(f), source: "congress", basis: "flow", photo: f.photo_url ?? null, totals: { buy, sell, trades: n }, holdings });
  }
  // Rank by size so the dashboard's default picks are the big spenders.
  positions.sort((a, b) => b.totals.buy + b.totals.sell - (a.totals.buy + a.totals.sell));
  const deduped = [...new Map(events.map((e) => [e.id, e])).values()].sort((a, b) => b.filedDate.localeCompare(a.filedDate) || (b.amount ?? 0) - (a.amount ?? 0));
  log(`${files.length} filers → ${deduped.length} events, ${positions.length} positions`);
  return {
    events: deduped.slice(0, MAX_EVENTS),
    positions: positions.slice(0, 250),
    meta: { summary: `${positions.length} filers with positions; newest disclosure ${latestFiling}`, latestFiling, eventWindowDays: EVENT_DAYS, positionWindowDays: POSITION_DAYS },
  };
});
