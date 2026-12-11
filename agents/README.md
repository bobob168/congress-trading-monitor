# Agents

Six small agents that run on their own and cooperate only through JSON files in `public/data/agents/`.

```
 Congress ─┐
 Funds    ─┼─► Signals ─► Alerts
 Insiders ─┤      ▲
 News     ─┴──────┘
```

| Agent | Source | Cadence of the underlying data | Needs network |
|---|---|---|---|
| `congress.mjs` | House / Senate / OGE STOCK Act data already in `public/data/` | days (45-day filing limit) | no |
| `funds.mjs` | SEC 13F-HR for the funds in `config/funds.json` (Berkshire, Scion, Pershing, ARK, …) | quarterly | SEC EDGAR |
| `insiders.mjs` | SEC Form 4 (open-market buys and sells by officers, directors, 10% owners) | 2 business days | SEC EDGAR |
| `news.mjs` | Google News RSS queries + SEC press releases (`config/news.json`) | minutes | yes |
| `signals.mjs` | reads the four files above; finds stocks several kinds of money agree on, and builds chart data | – | no |
| `alerts.mjs` | reads signals + events; sends new big trades / watchlist hits / signals | – | only to deliver |

Every collector writes the same event shape (`source`, `actor`, `ticker`, `side`, `amount`, `date`, `filedDate`, …), so adding a
new source means adding one file that writes `public/data/agents/<name>.json` and registering it in `lib/common.mjs`.
A collector that fails keeps its previous data and is marked `error` in `status.json`; it never takes the others down.

## Run

```bash
export SEC_USER_AGENT="Your Name you@example.com"   # SEC requires a contact in the User-Agent
node agents/run.mjs                # everything once (collectors in parallel → signals → alerts)
node agents/run.mjs --watch 30     # repeat every 30 minutes
node agents/run.mjs --only congress,news
node agents/insiders.mjs           # any agent can also run alone
npm run agents:test
```

## Alerts

Without configuration alerts appear only in `alerts.json`. To get pushed:

```bash
export ALERT_WEBHOOK_URL=...                 # Discord, Slack or generic JSON webhook (detected from the URL)
export TELEGRAM_BOT_TOKEN=... TELEGRAM_CHAT_ID=...
```

Thresholds and your watchlist live in `config/alerts.json`. Sent alerts are remembered in `agents/.state/` (git-ignored).

## Caveats

- Congress disclosures are *amount ranges* (we use the midpoint) and *trades*, not balances: a "position" is disclosed net buying over the last 2 years.
- 13F is quarterly, delayed up to 45 days, long-only US equities; 13F lists company names, not tickers, so names are matched to tickers
  (repo names, SEC ticker list, `config/aliases.json`). Unmatched names are shown by name and are excluded from cross-source signals.
- Signals are a transparent heuristic (see the top of `signals.mjs`), not investment advice.
