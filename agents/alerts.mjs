#!/usr/bin/env node
// Alerts Agent: decides what is worth interrupting you for and sends it. It reads other agents' output, remembers
// what it already sent (agents/.state/alerts.json) and never sends the same thing twice.
//
// Channels (all optional; with none set, alerts still show up on the dashboard):
//   ALERT_WEBHOOK_URL         Discord / Slack / generic JSON webhook (type detected from the URL)
//   TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID
import path from "node:path";
import { STATE_DIR, daysAgo, hash, isMain, readConfig, readJson, readOutput, runAgent, writeJson } from "./lib/common.mjs";

const usd = (n) => (n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${n}`);
const VERB = { buy: "bought", sell: "sold" };

export function buildAlerts({ signals = [], events = [], cfg, now = Date.now() }) {
  const out = [];
  const since = daysAgo(cfg.maxAgeDays ?? 3, now);
  const watch = (cfg.watchlist ?? []).map((w) => w.toLowerCase());
  const tickers = new Set((cfg.watchTickers ?? []).map((t) => t.toUpperCase()));
  for (const e of events) {
    if ((e.filedDate || e.date) < since || e.side === "other") continue;
    const big = (e.amount ?? 0) >= cfg.minTradeUsd;
    const watched = watch.some((w) => e.actor.toLowerCase().includes(w)) || (e.ticker && tickers.has(e.ticker));
    if (!big && !watched) continue;
    out.push({
      key: `trade:${e.id}`, kind: watched && !big ? "watchlist" : "big-trade", side: e.side, ticker: e.ticker, source: e.source, url: e.url, filedDate: e.filedDate, amount: e.amount,
      title: `${e.actor} ${VERB[e.side]} ${e.ticker ?? e.asset}`,
      text: `${watched && !big ? "👀" : "💰"} ${e.actor} ${VERB[e.side]} ${e.ticker ?? e.asset} (${e.amountLow === e.amountHigh ? usd(e.amount) : `${usd(e.amountLow)}–${usd(e.amountHigh)}`}, ${e.source}${e.note ? `, ${e.note}` : ""}) · filed ${e.filedDate}`,
    });
  }
  for (const s of signals) {
    if (s.score < cfg.minSignalScore || s.sources.length < 2 || s.lastFiled < since) continue;
    out.push({
      key: `signal:${s.ticker}:${s.direction}:${s.lastFiled}`, kind: "signal", side: s.direction, ticker: s.ticker, source: s.sources.join("+"), url: null, filedDate: s.lastFiled, amount: Math.abs(s.netUsd),
      title: `${s.strength} ${s.direction} signal: ${s.ticker}`,
      text: `📡 ${s.strength.toUpperCase()} ${s.direction.toUpperCase()} signal on ${s.ticker}: ${s.why} (score ${s.score}). Top: ${s.topActors.slice(0, 3).map((a) => `${a.actor} ${usd(a.usd)}`).join(", ")}`,
    });
  }
  return out.sort((a, b) => (b.filedDate || "").localeCompare(a.filedDate || "") || (b.amount ?? 0) - (a.amount ?? 0));
}

async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
}

export async function deliver(messages, env = process.env) {
  const channels = [];
  const text = messages.join("\n\n");
  if (env.ALERT_WEBHOOK_URL) {
    const url = env.ALERT_WEBHOOK_URL;
    const body = /discord(app)?\.com\/api\/webhooks/.test(url) ? { content: text.slice(0, 1990) } : /hooks\.slack\.com/.test(url) ? { text } : { text, messages };
    channels.push(["webhook", () => post(url, body)]);
  }
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    channels.push(["telegram", () => post(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { chat_id: env.TELEGRAM_CHAT_ID, text: text.slice(0, 4000), disable_web_page_preview: true })]);
  }
  const results = [];
  for (const [name, send] of channels) {
    try {
      await send();
      results.push({ channel: name, ok: true });
    } catch (err) {
      results.push({ channel: name, ok: false, error: err.message.replace(env.TELEGRAM_BOT_TOKEN || "\0", "***") });
    }
  }
  return results;
}

if (isMain(import.meta.url)) runAgent("alerts", async ({ prev, log, now }) => {
  const cfg = { minTradeUsd: 1e6, minSignalScore: 6, maxAgeDays: 3, maxMessagesPerRun: 8, ...(await readConfig("alerts.json", {})) };
  const signals = (await readOutput("signals"))?.signals ?? [];
  const events = [];
  for (const n of ["congress", "funds", "insiders"]) events.push(...((await readOutput(n))?.events ?? []));
  if (!signals.length && !events.length) throw new Error("nothing to evaluate yet; run the other agents first");

  const statePath = path.join(STATE_DIR, "alerts.json");
  const state = (await readJson(statePath, { sent: {} })) ?? { sent: {} };
  const candidates = buildAlerts({ signals, events, cfg, now });
  const fresh = candidates.filter((a) => !state.sent[a.key]);
  const hasChannel = !!(process.env.ALERT_WEBHOOK_URL || (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID));
  const batch = fresh.slice(0, cfg.maxMessagesPerRun ?? 8);
  let delivery = [];
  if (batch.length && hasChannel) {
    const extra = fresh.length - batch.length;
    delivery = await deliver([...batch.map((a) => a.text), ...(extra > 0 ? [`…and ${extra} more on the dashboard`] : [])]);
  }
  const delivered = delivery.some((d) => d.ok);
  const stamp = new Date(now).toISOString();
  // Mark as handled when delivered, or when there is nowhere to deliver (dashboard-only), so the feed doesn't repeat.
  if (delivered || !hasChannel) for (const a of fresh) state.sent[a.key] = stamp;
  const cutoff = new Date(now - 30 * 86400_000).toISOString();
  for (const [k, v] of Object.entries(state.sent)) if (v < cutoff) delete state.sent[k];
  await writeJson(statePath, state, { pretty: true });

  const history = [...fresh.map((a) => ({ ...a, id: hash(a.key), sentAt: stamp, delivered })), ...(prev?.alerts ?? [])].filter((a, i, arr) => arr.findIndex((b) => b.id === a.id) === i).slice(0, 100);
  for (const d of delivery.filter((x) => !x.ok)) log(`delivery to ${d.channel} failed: ${d.error}`);
  log(`${candidates.length} alert-worthy, ${fresh.length} new, ${hasChannel ? (delivered ? "delivered" : "delivery FAILED") : "no channel configured (dashboard only)"}`);
  return {
    events: [], positions: [], extra: { alerts: history, channels: { webhook: !!process.env.ALERT_WEBHOOK_URL, telegram: !!process.env.TELEGRAM_BOT_TOKEN, delivery }, config: cfg },
    warnings: delivery.filter((d) => !d.ok).map((d) => `${d.channel}: ${d.error}`), status: delivery.some((d) => !d.ok) && !delivered ? "error" : "ok",
    meta: { summary: `${fresh.length} new alerts${hasChannel ? "" : " (no channel set: dashboard only)"}`, eventCount: history.length },
  };
});
