#!/usr/bin/env node
// Signals Agent: reads what the collector agents wrote (never calls them) and looks for agreement between different
// kinds of big money: stocks that politicians, funds and corporate insiders are buying (or dumping) at the same time.
// It also produces the chart-ready aggregates the dashboard uses.
import { DAY, OUT_DIR, REAL_TICKER, daysAgo, isMain, isoDay, readOutput, runAgent } from "./lib/common.mjs";

const WINDOW = Number(process.env.SIGNAL_WINDOW_DAYS || 30);
const FUND_WINDOW = Number(process.env.SIGNAL_FUND_WINDOW_DAYS || 75); // 13F is quarterly, so look back further
const DAILY_DAYS = 60;
const WEIGHT = { insider: 1.2, fund: 1.0, congress: 0.8 }; // insiders know their company best; congress amounts are wide ranges
const LABEL = { insider: "insiders", fund: "funds", congress: "Congress" };
const SOURCES = ["congress", "fund", "insider"];

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
// Size matters, but only logarithmically: $10k ≈ 1, $100k ≈ 2, $1M ≈ 3, $10M ≈ 4.
const sizeScore = (usd) => 1 + clamp(Math.log10(Math.max(usd || 0, 1000) / 10_000), -0.3, 3.5) ;

export function computeSignals(events, articles, now = Date.now()) {
  const byTicker = new Map();
  for (const e of events) {
    if (!e.ticker || !REAL_TICKER.test(e.ticker) || e.side === "other") continue;
    const since = daysAgo(e.source === "fund" ? FUND_WINDOW : WINDOW, now);
    if ((e.filedDate || e.date) < since) continue;
    const t = byTicker.get(e.ticker) ?? { ticker: e.ticker, asset: e.asset, actors: new Map(), news: 0, newsLean: 0, last: "" };
    const a = t.actors.get(e.actorId) ?? { actorId: e.actorId, actor: e.actor, source: e.source, buy: 0, sell: 0, trades: 0 };
    a[e.side] += e.amount ?? 0;
    a.trades++;
    t.actors.set(e.actorId, a);
    if ((e.filedDate || e.date) > t.last) t.last = e.filedDate || e.date;
    byTicker.set(e.ticker, t);
  }
  const newsSince = now - 7 * DAY;
  for (const a of articles) {
    if ((a.ts ?? 0) < newsSince) continue;
    for (const tk of a.tickers ?? []) {
      const t = byTicker.get(tk);
      if (!t) continue;
      t.news++;
      t.newsLean += a.lean === "buy" ? 1 : a.lean === "sell" ? -1 : 0;
    }
  }
  const rows = [];
  for (const t of byTicker.values()) {
    const sides = { buy: new Map(), sell: new Map() };
    let buyUsd = 0, sellUsd = 0;
    for (const a of t.actors.values()) {
      // An actor counts once per direction, scored by the size of their activity.
      if (a.buy > 0 || (a.buy === 0 && a.sell === 0 && a.trades)) { sides.buy.set(a.actorId, a); buyUsd += a.buy; }
      if (a.sell > 0) { sides.sell.set(a.actorId, a); sellUsd += a.sell; }
    }
    const score = (m, key) => [...m.values()].reduce((s, a) => s + WEIGHT[a.source] * sizeScore(a[key]), 0);
    const buyScore = score(sides.buy, "buy"), sellScore = score(sides.sell, "sell");
    const dir = buyScore >= sellScore ? "buy" : "sell";
    const win = sides[dir], base = dir === "buy" ? buyScore : sellScore;
    const srcs = SOURCES.filter((s) => [...win.values()].some((a) => a.source === s));
    const opposed = dir === "buy" ? sellScore : buyScore;
    // Agreement between kinds of money is the point: bonus for each extra source, penalty for the other side's activity.
    const mult = srcs.length >= 3 ? 2 : srcs.length === 2 ? 1.5 : 1;
    const news = clamp(t.news * 0.25, 0, 1) * (Math.sign(t.newsLean) === (dir === "buy" ? 1 : -1) ? 1 : 0.5);
    const total = base * mult - opposed * 0.5 + news;
    if (win.size < 2 && srcs.length < 2) continue; // one lone actor isn't a signal
    const actors = [...win.values()].sort((a, b) => b[dir] - a[dir]);
    rows.push({
      ticker: t.ticker, asset: t.asset, direction: dir, score: Math.round(total * 100) / 100, strength: total >= 9 ? "strong" : total >= 5 ? "notable" : "watch",
      actorCount: win.size, sources: srcs, buyUsd, sellUsd, netUsd: buyUsd - sellUsd, news: t.news, lastFiled: t.last,
      topActors: actors.slice(0, 5).map((a) => ({ actor: a.actor, source: a.source, usd: a[dir] })),
      why: `${win.size} ${dir === "buy" ? "buyers" : "sellers"} across ${srcs.map((s) => LABEL[s]).join(" + ")}${opposed > 0 ? `; ${dir === "buy" ? "sellers" : "buyers"} on the other side` : ""}${t.news ? `; ${t.news} news mention${t.news > 1 ? "s" : ""}` : ""}`,
    });
  }
  return rows.filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 60);
}

export function aggregates(events, now = Date.now()) {
  const since = daysAgo(WINDOW, now);
  const recent = events.filter((e) => e.ticker && (e.filedDate || e.date) >= since && e.side !== "other");
  // net flow per ticker
  const tick = new Map();
  for (const e of recent) {
    const t = tick.get(e.ticker) ?? { ticker: e.ticker, asset: e.asset, buy: 0, sell: 0, actors: new Set(), bySource: {} };
    t[e.side] += e.amount ?? 0;
    t.actors.add(e.actorId);
    const s = (t.bySource[e.source] ??= { buy: 0, sell: 0 });
    s[e.side] += e.amount ?? 0;
    tick.set(e.ticker, t);
  }
  const tickers = [...tick.values()].map(({ actors, ...t }) => ({ ...t, net: t.buy - t.sell, actors: actors.size }));
  // per-day, per-source buy/sell (by date the trade was filed publicly; 13F by filing date)
  const dayCut = daysAgo(DAILY_DAYS, now);
  const days = new Map();
  for (const e of events) {
    const d = e.filedDate || e.date;
    if (!d || d < dayCut || e.side === "other") continue;
    const row = days.get(d) ?? { date: d };
    row[`${e.source}_${e.side}`] = (row[`${e.source}_${e.side}`] ?? 0) + (e.amount ?? 0);
    row[`${e.source}_n`] = (row[`${e.source}_n`] ?? 0) + 1;
    days.set(d, row);
  }
  // actor leaderboard
  const act = new Map();
  for (const e of recent) {
    const a = act.get(e.actorId) ?? { actorId: e.actorId, actor: e.actor, source: e.source, actorType: e.actorType, role: e.role, buy: 0, sell: 0, trades: 0 };
    a[e.side] += e.amount ?? 0;
    a.trades++;
    act.set(e.actorId, a);
  }
  const actors = [...act.values()].sort((a, b) => b.buy + b.sell - (a.buy + a.sell)).slice(0, 40);
  return { tickers: tickers.sort((a, b) => b.buy + b.sell - (a.buy + a.sell)).slice(0, 80), daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)), actors };
}

if (isMain(import.meta.url)) runAgent("signals", async ({ log, now }) => {
  const inputs = {};
  for (const name of ["congress", "funds", "insiders", "news"]) inputs[name] = await readOutput(name);
  const have = Object.entries(inputs).filter(([, v]) => v).map(([k]) => k);
  if (!have.length) throw new Error(`no agent output found in ${OUT_DIR}; run the collector agents first`);
  const events = [...(inputs.congress?.events ?? []), ...(inputs.funds?.events ?? []), ...(inputs.insiders?.events ?? [])];
  const articles = inputs.news?.articles ?? [];
  const signals = computeSignals(events, articles, now);
  const agg = aggregates(events, now);
  const counts = Object.fromEntries(SOURCES.map((s) => [s, events.filter((e) => e.source === s).length]));
  const today = isoDay(now);
  const kpis = {
    events: events.length,
    bySource: counts,
    filedToday: events.filter((e) => e.filedDate === today).length,
    filedLast7d: events.filter((e) => e.filedDate >= daysAgo(7, now)).length,
    articles: articles.length,
    strongSignals: signals.filter((s) => s.strength === "strong").length,
  };
  log(`${events.length} events from ${have.join(", ")} → ${signals.length} signals`);
  return { events: [], positions: [], extra: { signals, ...agg, kpis, windowDays: WINDOW, fundWindowDays: FUND_WINDOW, inputs: have }, meta: { summary: `${signals.length} signals from ${have.join(" + ")}`, eventCount: signals.length } };
});
