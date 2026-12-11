// Run with: node --test agents/test/
import assert from "node:assert/strict";
import test from "node:test";
import { normName, parseXml, makeEvent, mergeEvents, findDeep, text } from "../lib/common.mjs";
import { parseFeed, parseForm4 } from "../insiders.mjs";
import { diffHoldings, parseInfoTable, valueScale } from "../funds.mjs";
import { lean, makeTagger, parseFeedItems } from "../news.mjs";
import { aggregates, computeSignals } from "../signals.mjs";
import { buildAlerts, deliver } from "../alerts.mjs";

const NOW = Date.parse("2026-12-11T12:00:00Z");
const ev = (o) => makeEvent({ id: Math.random().toString(36), date: "2026-12-05", filedDate: "2026-12-08", side: "buy", amount: 100_000, ...o });

test("xml parser handles namespaces, CDATA, entities and attributes", () => {
  const doc = parseXml(`<?xml version="1.0"?><ns:a x="1" ns:y='2'><b><![CDATA[1 < 2]]></b><c>AT&amp;T</c><d/></ns:a>`);
  const a = doc.children[0];
  assert.equal(a.tag, "a");
  assert.deepEqual(a.attrs, { x: "1", y: "2" });
  assert.equal(text(a, "b"), "1 < 2");
  assert.equal(text(a, "c"), "AT&T");
  assert.ok(findDeep(doc, "d"));
});

const FORM4 = `<?xml version="1.0"?><ownershipDocument><issuer><issuerCik>0000320193</issuerCik><issuerName>Example Corp</issuerName><issuerTradingSymbol>EXM</issuerTradingSymbol></issuer>
<reportingOwner><reportingOwnerId><rptOwnerCik>0001111111</rptOwnerCik><rptOwnerName>Doe Jane</rptOwnerName></reportingOwnerId><reportingOwnerRelationship><isDirector>1</isDirector><isOfficer>true</isOfficer><officerTitle>Chief Executive Officer</officerTitle></reportingOwnerRelationship></reportingOwner>
<nonDerivativeTable>
<nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>2026-12-09</value></transactionDate><transactionCoding><transactionFormType>4</transactionFormType><transactionCode>P</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>10000</value></transactionShares><transactionPricePerShare><value>25.50</value></transactionPricePerShare><transactionAcquiredDisposedCode><value>A</value></transactionAcquiredDisposedCode></transactionAmounts><postTransactionAmounts><sharesOwnedFollowingTransaction><value>150000</value></sharesOwnedFollowingTransaction></postTransactionAmounts><ownershipNature><directOrIndirectOwnership><value>D</value></directOrIndirectOwnership></ownershipNature></nonDerivativeTransaction>
<nonDerivativeTransaction><securityTitle><value>Common Stock</value></securityTitle><transactionDate><value>2026-12-09</value></transactionDate><transactionCoding><transactionCode>F</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>500</value></transactionShares><transactionPricePerShare><value>25.50</value></transactionPricePerShare></transactionAmounts></nonDerivativeTransaction>
</nonDerivativeTable></ownershipDocument>`;

test("Form 4 parser extracts owner, role, side, size and holdings after", () => {
  const rows = parseForm4(FORM4);
  assert.equal(rows.length, 2);
  const [p, f] = rows;
  assert.equal(p.symbol, "EXM");
  assert.equal(p.side, "buy");
  assert.equal(p.shares, 10000);
  assert.equal(p.price, 25.5);
  assert.equal(p.after, 150000);
  assert.equal(p.owners[0].name, "Doe Jane");
  assert.equal(p.owners[0].role, "Chief Executive Officer, Director");
  assert.equal(f.side, "other"); // tax withholding is ignored downstream
});

test("EDGAR atom feed: de-duplicates the issuer/reporter pair and builds accession numbers", () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><title>4 - Example Corp (0000320193) (Issuer)</title><link rel="alternate" href="https://www.sec.gov/Archives/edgar/data/320193/000112233426000123/0001122334-26-000123-index.htm"/><updated>2026-12-10T16:01:02-05:00</updated></entry>
  <entry><title>4 - Doe Jane (0001111111) (Reporting)</title><link rel="alternate" href="https://www.sec.gov/Archives/edgar/data/1111111/000112233426000123/0001122334-26-000123-index.htm"/><updated>2026-12-10T16:01:02-05:00</updated></entry>
  <entry><title>8-K - Other (0000000001) (Filer)</title><link href="https://www.sec.gov/Archives/edgar/data/1/000000000026000001/x-index.htm"/><updated>2026-12-10T10:00:00-05:00</updated></entry></feed>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].acc, "000112233426000123");
  assert.equal(items[0].accDashed, "0001122334-26-000123");
});

const INFO = (rows) => `<informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">${rows.map(([n, c, v, s, pc]) => `<infoTable><nameOfIssuer>${n}</nameOfIssuer><titleOfClass>COM</titleOfClass><cusip>${c}</cusip><value>${v}</value><shrsOrPrnAmt><sshPrnamt>${s}</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt>${pc ? `<putCall>${pc}</putCall>` : ""}</infoTable>`).join("")}</informationTable>`;

test("13F parser merges lots per CUSIP and skips options", () => {
  const rows = parseInfoTable(INFO([["APPLE INC", "037833100", 1000, 10], ["APPLE INC", "037833100", 500, 5], ["APPLE INC", "037833100", 999, 99, "Put"]]));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].shares, rows[0].value], [15, 1500]);
  assert.equal(valueScale("2024-02-14"), 1);
  assert.equal(valueScale("2021-02-14"), 1000);
});

test("13F quarter diff classifies new / add / trim / exit", () => {
  const prev = parseInfoTable(INFO([["A", "1", 100, 10], ["B", "2", 100, 10], ["C", "3", 100, 10]]));
  const cur = parseInfoTable(INFO([["A", "1", 300, 30], ["B", "2", 50, 5], ["D", "4", 80, 8]]));
  const by = Object.fromEntries(diffHoldings(cur, prev).map((r) => [r.cusip, r]));
  assert.equal(by["1"].change, "add");
  assert.equal(by["1"].deltaShares, 20);
  assert.equal(by["2"].change, "trim");
  assert.equal(by["3"].change, "exit");
  assert.equal(by["3"].deltaValue, -100);
  assert.equal(by["4"].change, "new");
});

test("ticker name normalisation lines up 13F and repo naming", () => {
  assert.equal(normName("Apple Inc. - Common Stock"), normName("APPLE INC"));
  assert.equal(normName("Amazon.com, Inc."), normName("AMAZON COM INC"));
  assert.equal(normName("BANK OF AMERICA CORP /DE/"), "BANK OF AMERICA");
});

test("news: Google-News style RSS, tagging and lean", () => {
  const xml = `<rss><channel><item><title>Pelosi buys Nvidia stake - Reuters</title><link>https://ex.com/1</link><pubDate>Thu, 10 Dec 2026 12:00:00 GMT</pubDate><source url="https://reuters.com">Reuters</source><description>&lt;a&gt;x&lt;/a&gt; Filing shows</description></item></channel></rss>`;
  const [a] = parseFeedItems(xml, "feed");
  assert.equal(a.title, "Pelosi buys Nvidia stake");
  assert.equal(a.publisher, "Reuters");
  assert.equal(a.ts, Date.parse("2026-12-10T12:00:00Z"));
  const tag = makeTagger({ names: [{ ticker: "NVDA", name: "Nvidia" }], people: [{ name: "Nancy Pelosi", match: ["Pelosi"] }] });
  assert.deepEqual(tag(a.title), { tickers: ["NVDA"], people: ["Nancy Pelosi"] });
  assert.deepEqual(tag("Acme (NASDAQ: ACME) jumps; $ZZZ too").tickers, ["ACME", "ZZZ"]);
  assert.equal(lean(a.title), "buy");
  assert.equal(lean("Burry sells Tesla"), "sell");
  assert.equal(lean("Burry buys and sells"), null);
});

test("signals: agreement across sources outranks lone or single-source activity", () => {
  const events = [
    ev({ source: "congress", actorId: "c1", actor: "Rep A", ticker: "AAA" }),
    ev({ source: "congress", actorId: "c2", actor: "Rep B", ticker: "AAA" }),
    ev({ source: "insider", actorId: "i1", actor: "CEO", ticker: "AAA", amount: 500_000 }),
    ev({ source: "fund", actorId: "f1", actor: "Fund", ticker: "AAA", amount: 5_000_000 }),
    ev({ source: "congress", actorId: "c1", actor: "Rep A", ticker: "BBB" }),
    ev({ source: "congress", actorId: "c2", actor: "Rep B", ticker: "BBB" }),
    ev({ source: "congress", actorId: "c3", actor: "Rep C", ticker: "LONE" }),
    ev({ source: "congress", actorId: "c4", actor: "Rep D", ticker: "OLD", filedDate: "2026-09-01", date: "2026-09-01" }),
    ev({ source: "congress", actorId: "c5", actor: "Rep E", ticker: "OLD", filedDate: "2026-09-01", date: "2026-09-01" }),
  ];
  const s = computeSignals(events, [{ ts: NOW, tickers: ["AAA"], lean: "buy" }], NOW);
  assert.deepEqual(s.map((x) => x.ticker), ["AAA", "BBB"]); // LONE and OLD excluded
  assert.equal(s[0].sources.length, 3);
  assert.ok(s[0].score > s[1].score * 2);
  assert.equal(s[0].direction, "buy");
  assert.equal(s[0].news, 1);
});

test("signals: sellers flip direction", () => {
  const events = [1, 2, 3].map((n) => ev({ source: "congress", actorId: `c${n}`, actor: `R${n}`, ticker: "ZZZ", side: "sell" }));
  assert.equal(computeSignals(events, [], NOW)[0].direction, "sell");
});

test("aggregates produce per-ticker net, daily series and actor leaderboard", () => {
  const events = [ev({ source: "congress", actorId: "c1", actor: "A", ticker: "AAA" }), ev({ source: "insider", actorId: "i1", actor: "B", ticker: "AAA", side: "sell", amount: 40_000 })];
  const agg = aggregates(events, NOW);
  assert.equal(agg.tickers[0].net, 60_000);
  assert.equal(agg.daily[0].congress_buy, 100_000);
  assert.equal(agg.daily[0].insider_sell, 40_000);
  assert.equal(agg.actors.length, 2);
});

test("alerts: big trades, watchlist and cross-source signals; old ones ignored", () => {
  const cfg = { minTradeUsd: 1_000_000, minSignalScore: 6, maxAgeDays: 3, watchlist: ["Warren Buffett"], watchTickers: [] };
  const events = [
    ev({ id: "1", source: "fund", actorId: "f", actor: "Whale", ticker: "AAA", amount: 2_000_000, filedDate: "2026-12-10" }),
    ev({ id: "2", source: "fund", actorId: "f2", actor: "Warren Buffett (Berkshire)", ticker: "BBB", amount: 1000, filedDate: "2026-12-10" }),
    ev({ id: "3", source: "fund", actorId: "f3", actor: "Whale", ticker: "CCC", amount: 9_000_000, filedDate: "2026-11-01", date: "2026-11-01" }),
    ev({ id: "4", source: "congress", actorId: "c", actor: "Small", ticker: "DDD", amount: 1000, filedDate: "2026-12-10" }),
  ];
  const signals = [{ ticker: "AAA", direction: "buy", score: 8, sources: ["fund", "insider"], strength: "notable", netUsd: 1, lastFiled: "2026-12-10", why: "w", topActors: [] }, { ticker: "X", direction: "buy", score: 8, sources: ["fund"], lastFiled: "2026-12-10", topActors: [] }];
  const a = buildAlerts({ signals, events, cfg, now: NOW });
  assert.deepEqual(a.map((x) => x.kind).sort(), ["big-trade", "signal", "watchlist"]);
});

test("alerts: delivery picks Discord / Slack / Telegram payloads and hides tokens in errors", async () => {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: !String(url).includes("telegram") }; };
  try {
    assert.deepEqual(await deliver(["a"], {}), []);
    const r = await deliver(["a", "b"], { ALERT_WEBHOOK_URL: "https://discord.com/api/webhooks/1/x", TELEGRAM_BOT_TOKEN: "SECRET", TELEGRAM_CHAT_ID: "9" });
    assert.equal(calls[0].body.content, "a\n\nb");
    assert.equal(r[0].ok, true);
    assert.equal(r[1].ok, false);
    assert.ok(!JSON.stringify(r).includes("SECRET"));
    await deliver(["s"], { ALERT_WEBHOOK_URL: "https://hooks.slack.com/services/T/B/x" });
    assert.equal(calls.at(-1).body.text, "s");
  } finally { globalThis.fetch = orig; }
});

test("mergeEvents keeps the window and de-duplicates by id", () => {
  const old = ev({ id: "old", filedDate: "2026-01-01" }), keep = ev({ id: "k" });
  const merged = mergeEvents([old, keep], [{ ...keep, amount: 5 }], 30, NOW);
  assert.deepEqual(merged.map((e) => e.id), ["k"]);
  assert.equal(merged[0].amount, 5);
});
