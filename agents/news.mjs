#!/usr/bin/env node
// News Agent: reads RSS/Atom feeds about congressional trades, insider moves and whale investors, de-duplicates them,
// and tags each headline with stocks and people it mentions plus a rough buy/sell lean (keyword heuristic).
import path from "node:path";
import { DATA_DIR, DAY, all, decode, fetchText, find, hash, isMain, parseXml, pool, readConfig, readJson, runAgent, text } from "./lib/common.mjs";

const STOP_NAMES = new Set(["Target", "Block", "Snap", "General", "Ally", "Visa", "Ford", "Dollar", "Public", "First", "National", "American", "United", "Global", "Energy", "Capital", "International", "Digital", "Financial", "Health", "Southern", "Western", "Pacific", "Atlantic", "Mid", "Core", "Match", "Gap", "Sun", "Rocket", "Chase", "Carnival", "Trade", "Nu", "Fox", "News"]);
const BUY = /\b(buy|buys|bought|buying|purchas\w*|adds?|added|boosts?|boosted|raises? stake|new stake|stakes?|piles? into|loads? up|accumulat\w*)\b/i;
const SELL = /\b(sell|sells|sold|selling|dump\w*|trims?|trimmed|cuts? stake|exits?|exited|offloads?|unloads?|dumps?|slash\w*)\b/i;

// ── parsing (exported for tests) ─────────────────────────────────────────────
const stripHtml = (s) => decode(String(s || "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
export function parseFeedItems(xml, feedName) {
  const root = parseXml(xml);
  const doc = root.children.find((c) => c.tag === "rss" || c.tag === "feed" || c.tag === "RDF") ?? root.children[0];
  const channel = find(doc, "channel") ?? doc;
  const items = [...all(channel, "item"), ...all(doc, "item"), ...all(doc, "entry")];
  return items.map((it) => {
    const link = text(it, "link") || find(it, "link")?.attrs.href || text(it, "guid");
    const date = text(it, "pubDate") || text(it, "updated") || text(it, "published") || text(it, "date");
    const ts = Date.parse(date);
    const src = find(it, "source");
    let title = stripHtml(text(it, "title"));
    let publisher = src ? stripHtml(src.text) : null;
    // Google News appends " - Publisher" to the headline.
    if (publisher && title.endsWith(` - ${publisher}`)) title = title.slice(0, -publisher.length - 3);
    return { title, link, publisher: publisher || feedName, ts: Number.isFinite(ts) ? ts : null, summary: stripHtml(text(it, "description") || text(it, "summary")).slice(0, 280), feed: feedName };
  }).filter((a) => a.title && a.link);
}

export function lean(title) {
  const b = BUY.test(title), s = SELL.test(title);
  return b && !s ? "buy" : s && !b ? "sell" : null;
}

export function makeTagger({ names = [], people = [] }) {
  const nameRes = names.map(({ ticker, name }) => ({ ticker, re: new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`) }));
  const peopleRes = people.map((p) => ({ name: p.name, res: p.match.map((m) => new RegExp(`\\b${m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`)) }));
  return (title) => {
    const tickers = new Set();
    for (const m of title.matchAll(/\((?:NASDAQ|NYSE|NYSEARCA|NYSE American|AMEX|OTC)[:\s]+([A-Z.]{1,5})\)/g)) tickers.add(m[1]);
    for (const m of title.matchAll(/\$([A-Z]{1,5})\b/g)) tickers.add(m[1]);
    for (const { ticker, re } of nameRes) if (re.test(title)) tickers.add(ticker);
    const who = peopleRes.filter((p) => p.res.some((re) => re.test(title))).map((p) => p.name);
    return { tickers: [...tickers].slice(0, 5), people: [...new Set(who)] };
  };
}

async function loadTaggerInputs() {
  const tickers = (await readJson(path.join(DATA_DIR, "tickers.json"), [])) ?? [];
  const trades = (await readJson(path.join(DATA_DIR, "trades.json"), [])) ?? [];
  const top = tickers.filter((t) => /^[A-Z]{1,5}$/.test(t.ticker)).sort((a, b) => b.trade_count - a.trade_count).slice(0, 300);
  const nameBy = new Map();
  for (const t of trades) if (t.ticker && t.asset_name && !nameBy.has(t.ticker)) nameBy.set(t.ticker, t.asset_name);
  const names = [];
  for (const t of top) {
    const raw = nameBy.get(t.ticker);
    if (!raw) continue;
    const clean = raw.replace(/\s+-\s+.*$/, "").replace(/[,.]?\s+(Inc|Corp|Corporation|Co|Company|Ltd|PLC|Holdings|Group|N\.V\.|S\.A\.)\.?(\s|$)/gi, " ").replace(/\./g, "").trim();
    const nice = clean === clean.toUpperCase() ? clean.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : clean;
    if (nice.length >= 4 && !STOP_NAMES.has(nice) && !/^(The|Class)\b/.test(nice)) names.push({ ticker: t.ticker, name: nice });
  }
  const funds = (await readConfig("funds.json", { funds: [] })).funds;
  const cfg = await readConfig("news.json", { feeds: [], people: [] });
  const people = [...(cfg.people ?? []).map((p) => ({ name: p.name, match: p.match ?? [p.name] })), ...funds.filter((f) => f.person).map((f) => ({ name: f.person, match: [f.person, f.label] }))];
  return { names, people, cfg };
}

if (isMain(import.meta.url)) runAgent("news", async ({ prev, log, now }) => {
  const { names, people, cfg } = await loadTaggerInputs();
  const tag = makeTagger({ names, people });
  const feeds = cfg.feeds.map((f) => ({ ...f, url: f.url ?? `https://news.google.com/rss/search?q=${encodeURIComponent(f.query)}&hl=en-US&gl=US&ceid=US:en` }));
  const { results, errors } = await pool(feeds, 4, async (f) => parseFeedItems(await fetchText(f.url), f.name));
  const cutoff = now - (cfg.maxAgeDays ?? 14) * DAY;
  const byKey = new Map();
  for (const a of [...(prev?.articles ?? []), ...results.flat()]) {
    const ts = a.ts ?? now;
    if (ts < cutoff) continue;
    const key = hash(a.title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 80));
    if (byKey.has(key)) continue;
    const { tickers, people: who } = a.tickers ? { tickers: a.tickers, people: a.people } : tag(a.title);
    byKey.set(key, { id: `news:${key}`, title: a.title, link: a.link, publisher: a.publisher, ts, date: new Date(ts).toISOString().slice(0, 10), summary: a.summary, feed: a.feed, tickers, people: who, lean: a.lean !== undefined ? a.lean : lean(a.title) });
  }
  const articles = [...byKey.values()].sort((a, b) => b.ts - a.ts).slice(0, cfg.maxArticles ?? 250);
  log(`${results.flat().length} items from ${results.length}/${feeds.length} feeds → ${articles.length} unique articles`);
  return { events: [], positions: [], extra: { articles }, warnings: errors, status: !articles.length && errors.length ? "error" : errors.length ? "partial" : "ok", meta: { summary: `${articles.length} articles; ${articles.filter((a) => a.tickers.length).length} tagged with a stock`, eventCount: articles.length } };
});
