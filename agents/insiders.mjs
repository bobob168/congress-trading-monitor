#!/usr/bin/env node
// Insiders Agent: SEC Form 4 filings (officers, directors and 10% owners trading their own company's stock).
// Form 4 is due within 2 business days, so this is the fastest "big money" feed. Only open-market purchases (P) and
// sales (S) are kept: grants, option exercises and tax withholding are noise for conviction.
import { REAL_TICKER, all, fetchJson, fetchText, find, findDeep, isMain, makeEvent, mergeEvents, num, parseXml, pool, runAgent, text } from "./lib/common.mjs";

const MAX_FILINGS = Number(process.env.INSIDER_MAX_FILINGS || 120);
const MIN_USD = Number(process.env.INSIDER_MIN_USD || 50_000);
const KEEP_DAYS = Number(process.env.INSIDER_KEEP_DAYS || 90);
const FEED = "https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=4&company=&dateb=&owner=include&start=0&count=100&output=atom";

// ── parsing (exported for tests) ─────────────────────────────────────────────
export function parseFeed(xml) {
  const seen = new Map();
  for (const e of all(parseXml(xml).children[0], "entry")) {
    const link = find(e, "link")?.attrs.href ?? "";
    const m = link.match(/\/data\/(\d+)\/(\d{18})\//);
    if (!m) continue;
    const title = text(e, "title");
    if (!/^4(\/A)?\s+-/.test(title)) continue;
    if (!seen.has(m[2])) seen.set(m[2], { cik: m[1], acc: m[2], accDashed: `${m[2].slice(0, 10)}-${m[2].slice(10, 12)}-${m[2].slice(12)}`, link, updated: text(e, "updated") });
  }
  return [...seen.values()];
}

const flag = (v) => /^(1|true)$/i.test(String(v || "").trim());
export function parseForm4(xml) {
  const doc = parseXml(xml);
  const root = findDeep(doc, "ownershipDocument");
  if (!root) return [];
  const issuer = find(root, "issuer");
  const symbol = text(issuer, "issuerTradingSymbol").toUpperCase();
  const owners = all(root, "reportingOwner").map((o) => {
    const rel = find(o, "reportingOwnerRelationship");
    const title = text(rel, "officerTitle");
    const roles = [flag(text(rel, "isOfficer")) && (title || "Officer"), flag(text(rel, "isDirector")) && "Director", flag(text(rel, "isTenPercentOwner")) && "10% owner", flag(text(rel, "isOther")) && text(rel, "otherText")].filter(Boolean);
    return { name: text(o, "reportingOwnerId", "rptOwnerName"), cik: text(o, "reportingOwnerId", "rptOwnerCik"), role: roles.join(", ") };
  });
  const out = [];
  for (const t of all(find(root, "nonDerivativeTable"), "nonDerivativeTransaction")) {
    const code = text(t, "transactionCoding", "transactionCode");
    const shares = num(text(t, "transactionAmounts", "transactionShares", "value"));
    const price = num(text(t, "transactionAmounts", "transactionPricePerShare", "value"));
    out.push({
      symbol,
      company: text(issuer, "issuerName"),
      owners,
      code,
      side: code === "P" ? "buy" : code === "S" ? "sell" : "other",
      shares,
      price,
      date: text(t, "transactionDate", "value"),
      after: num(text(t, "postTransactionAmounts", "sharesOwnedFollowingTransaction", "value")),
      direct: text(t, "ownershipNature", "directOrIndirectOwnership", "value"),
      security: text(t, "securityTitle", "value"),
    });
  }
  return out;
}

// ── agent ────────────────────────────────────────────────────────────────────
async function filingTransactions(item) {
  const base = `https://www.sec.gov/Archives/edgar/data/${Number(item.cik)}/${item.acc}`;
  const idx = await fetchJson(`${base}/index.json`);
  const xml = (idx.directory?.item ?? []).find((f) => /\.xml$/i.test(f.name) && !/^xsl/i.test(f.name) && !/primary_doc/i.test(f.name));
  if (!xml) return [];
  const rows = parseForm4(await fetchText(`${base}/${xml.name}`));
  return rows.map((r, n) => ({ ...r, n, acc: item.acc, filed: item.updated.slice(0, 10), url: item.link }));
}

if (isMain(import.meta.url)) runAgent("insiders", async ({ prev, log, now }) => {
  const feed = parseFeed(await fetchText(FEED));
  log(`${feed.length} Form 4 filings in the latest feed; reading up to ${MAX_FILINGS}`);
  const { results, errors } = await pool(feed.slice(0, MAX_FILINGS), 3, filingTransactions);
  const events = [];
  for (const r of results.flat()) {
    if (r.side === "other" || !r.shares || !r.price) continue;
    const amount = Math.round(r.shares * r.price);
    if (amount < MIN_USD) continue;
    const owner = r.owners[0] ?? { name: "Unknown insider", cik: "0", role: "" };
    events.push(makeEvent({
      id: `insider:${r.acc}:${r.n}`,
      source: "insider", actorId: `insider_${owner.cik}`, actor: owner.name, actorType: "insider", role: `${owner.role || "Insider"} · ${r.company}`,
      ticker: REAL_TICKER.test(r.symbol) ? r.symbol : null, asset: r.company, side: r.side, amount, shares: r.shares, price: r.price, date: r.date, filedDate: r.filed, url: r.url,
      note: [r.direct === "I" ? "indirect ownership" : null, r.after != null ? `owns ${Math.round(r.after).toLocaleString("en-US")} shares after` : null].filter(Boolean).join(" · ") || null,
    }));
  }
  const merged = mergeEvents(prev?.events ?? [], events, KEEP_DAYS, now);

  // Insider "positions": net open-market flow per person per stock over the kept window.
  const byActor = new Map();
  for (const e of merged) {
    const a = byActor.get(e.actorId) ?? { actorId: e.actorId, actor: e.actor, actorType: "insider", role: e.role, source: "insider", basis: "flow", totals: { buy: 0, sell: 0, trades: 0 }, book: new Map() };
    const row = a.book.get(e.ticker ?? e.asset) ?? { ticker: e.ticker, asset: e.asset, buy: 0, sell: 0, trades: 0, last: "" };
    row[e.side] += e.amount;
    row.trades++;
    if (e.date > row.last) row.last = e.date;
    a.totals[e.side] += e.amount;
    a.totals.trades++;
    a.book.set(e.ticker ?? e.asset, row);
    byActor.set(e.actorId, a);
  }
  const positions = [...byActor.values()].map(({ book, ...a }) => ({ ...a, holdings: [...book.values()].map((r) => ({ ...r, value: r.buy - r.sell, net: r.buy - r.sell })).sort((x, y) => y.buy + y.sell - (x.buy + x.sell)).slice(0, 10) }))
    .sort((a, b) => b.totals.buy + b.totals.sell - (a.totals.buy + a.totals.sell)).slice(0, 150);
  return { events: merged, positions, warnings: [...new Set(errors)], status: feed.length && !results.length ? "error" : errors.length ? "partial" : "ok", meta: { summary: `${events.length} new trades ≥ $${MIN_USD.toLocaleString("en-US")} from ${results.length} filings`, skippedFilings: errors.length } };
});
