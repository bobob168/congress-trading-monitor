// Preloaded with `node --import` by e2e.test.mjs: replaces fetch() with a tiny fake of EDGAR + Google News so the
// real agent code paths (submissions → index.json → XML, atom feed → Form 4, RSS) run without a network.
const day = (n) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
const json = (o) => new Response(JSON.stringify(o), { status: 200 });
const xml = (s) => new Response(s, { status: 200 });

const INFO = (rows) => `<?xml version="1.0"?><informationTable xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable">${rows.map(([n, c, v, s]) => `<infoTable><nameOfIssuer>${n}</nameOfIssuer><titleOfClass>COM</titleOfClass><cusip>${c}</cusip><value>${v}</value><shrsOrPrnAmt><sshPrnamt>${s}</sshPrnamt><sshPrnamtType>SH</sshPrnamtType></shrsOrPrnAmt></infoTable>`).join("")}</informationTable>`;
const Q_NEW = INFO([["NVIDIA CORPORATION", "67066G104", 900_000_000, 6_000_000], ["APPLE INC", "037833100", 500_000_000, 2_500_000], ["MYSTERY WIDGETS", "999999999", 10_000_000, 100_000]]);
const Q_OLD = INFO([["NVIDIA CORPORATION", "67066G104", 300_000_000, 3_000_000], ["APPLE INC", "037833100", 700_000_000, 3_500_000], ["TESLA INC", "88160R101", 100_000_000, 400_000]]);

const form4 = (name, cik, sym, code, shares, price) => `<?xml version="1.0"?><ownershipDocument><issuer><issuerName>NVIDIA Corp</issuerName><issuerTradingSymbol>${sym}</issuerTradingSymbol></issuer><reportingOwner><reportingOwnerId><rptOwnerCik>${cik}</rptOwnerCik><rptOwnerName>${name}</rptOwnerName></reportingOwnerId><reportingOwnerRelationship><isOfficer>1</isOfficer><officerTitle>CFO</officerTitle></reportingOwnerRelationship></reportingOwner><nonDerivativeTable><nonDerivativeTransaction><securityTitle><value>Common</value></securityTitle><transactionDate><value>${day(1)}</value></transactionDate><transactionCoding><transactionCode>${code}</transactionCode></transactionCoding><transactionAmounts><transactionShares><value>${shares}</value></transactionShares><transactionPricePerShare><value>${price}</value></transactionPricePerShare></transactionAmounts><postTransactionAmounts><sharesOwnedFollowingTransaction><value>90000</value></sharesOwnedFollowingTransaction></postTransactionAmounts></nonDerivativeTransaction></nonDerivativeTable></ownershipDocument>`;

const FILINGS = { "000000000026000001": ["Smith Pat", "1001", "NVDA", "P", 5000, 150], "000000000026000002": ["Lee Kim", "1002", "NVDA", "P", 2000, 150], "000000000026000003": ["Tiny Tim", "1003", "NVDA", "P", 10, 150] };

globalThis.fetch = async (input) => {
  const url = String(input);
  let m;
  if (url.endsWith("/files/company_tickers.json")) return json({ 0: { ticker: "NVDA", title: "NVIDIA CORP" } });
  if ((m = url.match(/submissions\/CIK(\d+)\.json/))) return json({ name: `MOCK FUND ${Number(m[1])}`, filings: { recent: { form: ["13F-HR", "8-K", "13F-HR"], accessionNumber: ["0000000001-26-000002", "0000000001-26-000099", "0000000001-26-000001"], filingDate: [day(2), day(3), day(100)], reportDate: [day(40), day(41), day(130)] } } });
  if ((m = url.match(/Archives\/edgar\/data\/\d+\/(\d{18})\/index\.json/))) {
    const acc = m[1];
    if (FILINGS[acc]) return json({ directory: { item: [{ name: "xslF345X05", size: "" }, { name: "doc4.xml", size: "3000" }] } });
    return json({ directory: { item: [{ name: "primary_doc.xml", size: "900" }, { name: "infotable.xml", size: "50000" }] } });
  }
  if ((m = url.match(/Archives\/edgar\/data\/\d+\/(\d{18})\/doc4\.xml/))) return xml(form4(...FILINGS[m[1]]));
  if ((m = url.match(/Archives\/edgar\/data\/\d+\/(\d{18})\/infotable\.xml/))) return xml(m[1].endsWith("2") ? Q_NEW : Q_OLD);
  if (url.includes("browse-edgar")) {
    const entries = Object.keys(FILINGS).map((acc) => `<entry><title>4 - NVIDIA Corp (0001045810) (Issuer)</title><link href="https://www.sec.gov/Archives/edgar/data/1045810/${acc}/${acc.slice(0, 10)}-${acc.slice(10, 12)}-${acc.slice(12)}-index.htm"/><updated>${day(1)}T15:00:00-05:00</updated></entry>`);
    return xml(`<feed xmlns="http://www.w3.org/2005/Atom">${entries.join("")}</feed>`);
  }
  if (url.includes("news.google.com")) return xml(`<rss><channel><item><title>Pelosi buys more Nvidia - Reuters</title><link>https://ex.com/a</link><pubDate>${new Date().toUTCString()}</pubDate><source url="https://reuters.com">Reuters</source></item><item><title>Fund trims Tesla stake - CNBC</title><link>https://ex.com/b</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`);
  if (url.includes("sec.gov/news/pressreleases.rss")) return xml(`<rss><channel><item><title>SEC charges insider trading ring</title><link>https://sec.gov/n/1</link><pubDate>${new Date().toUTCString()}</pubDate></item></channel></rss>`);
  return new Response("not found", { status: 404 });
};
