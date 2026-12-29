/**
 * Tests for the data pipeline: tombstones, alias folding, expiry, sharding.
 *
 * The headline case is the one the whole feedback loop depends on — a code
 * reported as broken must not come back on the next scrape.
 *
 * Run: node scripts/test-pipeline.mjs
 */
import { mkdtempSync, rmSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  mergeCodes, sanitizeStores, pruneExpiredCodes, extractExpiry, isExpired, enrichCode, extractValue, dropCrossStoreNoise,
  extractMinSpend, cleanDescription, removeCode, dropForeignCurrency, dropRetiredSources, markListed, isVagueDescription,
} from "../lib/normalizer.js";
import {
  loadDeadCodes, saveDeadCodes, addDeadCode, isDeadCode,
  pruneDeadCodes, purgeDeadFromStores,
} from "../lib/deadcodes.js";
import { writeShards } from "../lib/shard.js";
import { normaliseOffers, slugToDomain } from "../sources/coupert.js";
import { extractDomain } from "../sources/savoo.js";
import { selectTargets, SUBDOMAIN_OVERRIDES, storeKey, STORES_PER_RUN as KNOJI_PER_RUN } from "../sources/knoji.js";
import { belongsToStore } from "../lib/attribution.js";
import { isEmptyScrape, hasCollapsed } from "../lib/guards.js";
import { fileURLToPath } from "url";
import { dirname } from "path";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "test", "fixtures");

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const entry = (over = {}) => ({
  code: "BADCODE", storeDomain: "currys.co.uk", storeName: "Currys",
  description: "20% off", type: "unknown", source: "savoo", ...over,
});

console.log("\nDead-code loop");
{
  const dead = { meta: {}, codes: {} };
  const stores = {};
  const isDead = (code, domain) => isDeadCode(dead, code, domain);

  mergeCodes(stores, [entry()], { isDeadCode: isDead });
  check("day 1 scrape adds the code", stores["currys.co.uk"]?.codes.length === 1);

  // User reports it broken: remove + tombstone, as index.js now does.
  removeCode(stores, "BADCODE", "currys.co.uk");
  addDeadCode(dead, "BADCODE", "currys.co.uk", "reported");
  check("removal empties the store", !stores["currys.co.uk"]);

  const { stats } = mergeCodes(stores, [entry()], { isDeadCode: isDead });
  check("day 2 scrape does NOT re-add it", !stores["currys.co.uk"], "the v1 bug is back");
  check("the block is reported in stats", stats.blocked === 1);
}
{
  const dead = { meta: {}, codes: {} };
  addDeadCode(dead, "BADCODE", "currys.co.uk");
  check("tombstone is store-scoped", !isDeadCode(dead, "BADCODE", "argos.co.uk"));
  check("tombstone matches its own store", isDeadCode(dead, "BADCODE", "currys.co.uk"));
  check("code normalisation applies", isDeadCode(dead, "bad-code", "currys.co.uk"));
  check("alias resolves to canonical store", isDeadCode(dead, "BADCODE", "www.currys.co.uk"));

  addDeadCode(dead, "EVERYWHERE", "*");
  check("global tombstone blocks any store", isDeadCode(dead, "EVERYWHERE", "argos.co.uk"));

  addDeadCode(dead, "BADCODE", "currys.co.uk");
  check("repeat reports increment the counter", dead.codes["currys.co.uk::BADCODE"].reports === 2);
}
{
  const dead = { meta: {}, codes: {} };
  addDeadCode(dead, "OLD", "currys.co.uk");
  dead.codes["currys.co.uk::OLD"].lastReportedAt = new Date(Date.now() - 200 * 86400000).toISOString();
  check("expired tombstone stops blocking", !isDeadCode(dead, "OLD", "currys.co.uk"));
  check("expired tombstone is pruned", pruneDeadCodes(dead) === 1);
}
{
  const stores = { "currys.co.uk": { name: "Currys", codes: [{ code: "GONE" }, { code: "KEEP" }] } };
  const dead = { meta: {}, codes: {} };
  addDeadCode(dead, "GONE", "currys.co.uk");
  check("purge clears already-stored dead codes", purgeDeadFromStores(stores, dead) === 1);
  check("purge keeps the live ones", stores["currys.co.uk"].codes.length === 1);
}

console.log("\nStore canonicalisation");
{
  const stores = {};
  const { stats } = mergeCodes(stores, [
    entry({ code: "save20", storeDomain: "ASOS.com", description: "<![CDATA[20% off orders over £50]]>" }),
    entry({ code: "SAVE-20", storeDomain: "asos.co.uk", description: "", source: "myvouchercodes" }),
    entry({ code: "JUNK", storeDomain: "unknown.co.uk" }),
  ]);
  const asos = stores["asos.co.uk"];
  check("alias domains fold together", Object.keys(stores).length === 1 && !!asos);
  check("duplicate code is merged, not doubled", asos.codes.length === 1);
  check("sources are unioned", asos.codes[0].sources.length === 2);
  check("CDATA is stripped", asos.codes[0].description === "20% off orders over £50");
  check("value is derived", asos.codes[0].value === 20 && asos.codes[0].type === "percentage");
  check("min spend is derived", asos.codes[0].minSpend === 50);
  check("store name is real, not a page title", asos.name === "ASOS");
  check("junk domain is skipped", stats.skipped === 1);
}
{
  const stores = {};
  mergeCodes(stores, [entry({ code: "amanda-r1mo" })]);
  check("hyphen survives in the stored code", stores["currys.co.uk"].codes[0].code === "AMANDA-R1MO");
  stores["currys.co.uk"].codes[0].code = "AMANDAR1MO"; // stored by the old normaliser
  mergeCodes(stores, [entry({ code: "AMANDA-R1MO" })]);
  check("a stripped code gets its hyphen back", stores["currys.co.uk"].codes[0].code === "AMANDA-R1MO");
  check("and is not doubled", stores["currys.co.uk"].codes.length === 1);
  const { stores: clean } = sanitizeStores(stores);
  check("sanitize keeps the hyphen", clean["currys.co.uk"].codes[0].code === "AMANDA-R1MO");
}
{
  // guessDomain() builds these out of offer text; they can never match a real
  // hostname, and previously they slipped through to the sharder.
  const stores = {};
  const { stats } = mergeCodes(stores, [
    entry({ storeDomain: "instant-print..co.uk" }),
    entry({ storeDomain: "furn..co.uk" }),
    entry({ storeDomain: "nodot" }),
    entry({ storeDomain: ".leadingdot.co.uk" }),
  ]);
  check("malformed domains are rejected", stats.skipped === 4 && Object.keys(stores).length === 0,
    `skipped ${stats.skipped}, stores ${JSON.stringify(Object.keys(stores))}`);
}
{
  // The split-store case: one half holds scraped nav garbage, the other the
  // real offer text. The good description must win and re-derive the value.
  const { stores } = sanitizeStores({
    "boots.co.uk": { name: "Boots Discount Codes | July 2026", codes: [
      { code: "X1", description: "Travel\n\nView all Categories\n\nFlights", type: "unknown", value: null, sources: ["savoo"] },
    ]},
    "boots.com": { name: "Boots", codes: [
      { code: "X1", description: "22% off Selected Orders", type: "percentage", value: null, sources: ["knoji"] },
    ]},
  });
  const code = stores["boots.co.uk"].codes[0];
  check("garbage description is replaced by the good one", code.description === "22% off Selected Orders");
  check("value re-derived after the swap", code.value === 22 && code.type === "percentage");
  check("both sources retained", code.sources.length === 2);
}

console.log("\nExpiry");
{
  check("UK-order numeric date", extractExpiry("20% off, expires 31/12/2026") === "2026-12-31");
  check("named month", extractExpiry("valid until 31 December 2026") === "2026-12-31");
  check("impossible date rejected", extractExpiry("ends 32/13/2026") === null);
  check("vague text rejected", extractExpiry("expires soon") === null);
  check("unrelated £ not treated as a date", extractExpiry("£20 off £60 spend") === null);

  // Codes often keep working past their advertised end date, so a recently
  // expired code must survive — only long-dead ones get dropped.
  const recent = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  const { pruned, stores } = pruneExpiredCodes({
    "a.co.uk": { name: "A", codes: [
      { code: "ANCIENT", expiry: "2020-01-01" },
      { code: "JUSTEXPIRED", expiry: recent },
      { code: "FUTURE", expiry: "2099-01-01" },
      { code: "NONE", expiry: null },
    ]},
  });
  check("long-expired code pruned", pruned === 1);
  check("recently expired code is kept", stores["a.co.uk"].codes.some((c) => c.code === "JUSTEXPIRED"));
  check("future and undated codes kept", stores["a.co.uk"].codes.length === 3);
  check("isExpired flags a passed date", isExpired({ expiry: recent }));
  check("isExpired ignores a future date", !isExpired({ expiry: "2099-01-01" }));
  check("isExpired ignores no date", !isExpired({ expiry: null }));
}

console.log("\nSavoo store ownership");
{
  // Savoo pads each brand page with other retailers' offers, and the title
  // says whose they are. Believing the page instead of the title is what put
  // Wayfair and LOOKFANTASTIC codes under B&Q.
  check("own offer accepted",
    belongsToStore("£5 off First Orders Over £30 at B&Q", "b-and-q", "diy.com"));
  check("other retailer rejected",
    !belongsToStore("5% off Recycling and Waste Bins at BiGDUG", "b-and-q", "diy.com"));
  check("another retailer rejected",
    !belongsToStore("Exclusive 10% off orders at Christmas Tree World", "b-and-q", "diy.com"));
  check("no 'at X' suffix is treated as the page's own",
    belongsToStore("20% off Selected Toys", "argos", "argos.co.uk"));
  check("domain spelling still matches",
    belongsToStore("10% off HP Printers at Currys", "currys", "currys.co.uk"));
  check("hyphenated store name matches",
    belongsToStore("15% off shoes at Sports Direct", "sports-direct", "sports-direct.co.uk"));
  // Knoji's "similar coupons" block: US retailers on a UK store's page.
  check("knoji similar-coupon block rejected",
    !belongsToStore("30% off at Macy's", "anastasiabeverlyhills", "anastasia-beverly-hills.co.uk"));
  check("knoji own offer accepted",
    belongsToStore("20% off sitewide at Anastasia Beverly Hills", "anastasiabeverlyhills", "anastasia-beverly-hills.co.uk"));
}

console.log("\nCross-store noise");
{
  // Several sources harvested uppercase tokens out of nav bars and
  // related-store sidebars, so brand names became "codes" attached to every
  // page they appeared on: PBDPMR was filed against 2750 stores.
  const stores = {};
  for (let i = 0; i < 12; i++) {
    stores[`shop${i}.co.uk`] = {
      name: `Shop ${i}`,
      codes: [{ code: "LOOKFANTASTIC", description: "Recently saved £16.00" }, { code: `REAL${i}`, description: "10% off" }],
    };
  }
  const { removed, distinctNoisy } = dropCrossStoreNoise(stores);
  check("code on many stores is dropped", removed === 12 && distinctNoisy === 1, `removed ${removed}`);
  check("per-store codes survive", Object.keys(stores).length === 12);
  check("the real code is kept", stores["shop0.co.uk"].codes.length === 1
    && stores["shop0.co.uk"].codes[0].code === "REAL0");
}
{
  // A code shared by two or three retailers is plausible; don't cut those.
  const stores = {
    "a.co.uk": { name: "A", codes: [{ code: "SHARED10" }] },
    "b.co.uk": { name: "B", codes: [{ code: "SHARED10" }] },
    "c.co.uk": { name: "C", codes: [{ code: "SHARED10" }] },
  };
  check("a genuinely shared code survives", dropCrossStoreNoise(stores).removed === 0);
}
{
  // Generic codes are real on many shops, each worded its own way.
  const stores = {};
  for (let i = 0; i < 12; i++) stores[`shop${i}.co.uk`] = { name: `Shop ${i}`, codes: [{ code: "WELCOME10", description: `10% off your first order at Shop ${i}` }] };
  check("a generic code on many shops survives", dropCrossStoreNoise(stores).removed === 0);
}
{
  // Storage sizes and console names came from product copy, not offers.
  const stores = {
    "a.co.uk": { name: "A", codes: [
      { code: "100GB" }, { code: "256GB" }, { code: "PS5" }, { code: "SAVE20" },
    ]},
  };
  dropCrossStoreNoise(stores);
  check("spec strings are not codes", stores["a.co.uk"].codes.length === 1
    && stores["a.co.uk"].codes[0].code === "SAVE20",
    JSON.stringify(stores["a.co.uk"].codes.map((c) => c.code)));
}

console.log("\nDiscount values");
{
  // /(\d+)%/ on "14.1% off" matches the "1" after the point, so every
  // fractional discount was stored as its last digit.
  check("decimal percentage kept whole", extractValue("14.1% off selected products", "percentage") === 14.1);
  check("12.8% is not 8%", extractValue("12.8% off selected products", "percentage") === 12.8);
  check("whole percentages still work", extractValue("20% off everything", "percentage") === 20);
  check("single digit still works", extractValue("5% off", "percentage") === 5);
  check("fixed amounts unaffected", extractValue("£15 off orders", "fixed") === 15);

  // enrichCode must correct a wrong stored value, not just fill a null one.
  const code = { code: "GG1410", description: "14.1% off selected products", type: "percentage", value: 1 };
  enrichCode(code);
  check("wrong stored value is repaired", code.value === 14.1, `got ${code.value}`);

  const good = { code: "X", description: "20% off", type: "percentage", value: 20 };
  enrichCode(good);
  check("correct value left alone", good.value === 20);
}

console.log("\nDescription cleaning");
{
  check("short description keeps its last word",
    cleanDescription("20% off Selected Orders at LOOKFANTASTIC") === "20% off Selected Orders at LOOKFANTASTIC");
  check("nav garbage is dropped", cleanDescription("Travel\n\nView all Categories") === "");
  check("HTML is stripped", cleanDescription("<b>20% off</b> everything") === "20% off everything");
  check("min spend from 'orders over'", extractMinSpend("20% off orders over £50") === 50);
}

console.log("\nCoupert parsing");
{
  // Exactly what collectCards() returns from a real Driffle page, including
  // the cards below the "That You've Missed" heading.
  const cards = [
    { code: "CJ05", title: "Enjoy a Special 5% Discount with Driffle Promo Code", percent: "5%", expired: false },
    { code: "VLADDY10", title: "Exclusive 10% Savings Using Driffle Discount Code", percent: "10%", expired: false },
    { code: "PLSDONATES15", title: "Enjoy 15% off with Driffle Discount Code", percent: "15%", expired: false },
    { code: "FREECODE666", title: "Get 500 Gems and Lucky Drops", percent: null, expired: false },
    { code: "TWITTER1", title: "Get Exclusive Rewards with code", percent: null, expired: false },
    { code: "GGBOOST", title: "Enjoy a 12% Discount with Exclusive Driffle Promo Code", percent: null, expired: false },
    { code: "CRKCHRONOSLIVE26", title: "Exclusive Rewards from CRKCHRONOSLIVE26", percent: null, expired: false },
    { code: "AKS1450", title: "Save on your order with Driffle Discount Code", percent: null, expired: false },
    { code: "72KMEMBERS", title: "500 Gems with code Code", percent: null, expired: false },
    { code: "GG9GG", title: "Grab Up To 20% Off With Codes From Reddit", percent: "20%", expired: true },
    { code: "plsdonate2", title: "20 Giftbux with Code", percent: null, expired: true },
  ];

  const offers = normaliseOffers(cards);
  const codes = offers.map((o) => o.code);
  check("parses every live code", offers.length === 9, `got ${offers.length}: ${codes.join(",")}`);
  check("finds the codes we were missing",
    ["CJ05", "VLADDY10", "PLSDONATES15", "GGBOOST"].every((c) => codes.includes(c)));
  check("drops the expired section", !codes.includes("GG9GG") && !codes.includes("plsdonate2"));
  check("expired can be opted back in", normaliseOffers(cards, { includeExpired: true }).length === 11);

  const by = Object.fromEntries(offers.map((o) => [o.code, o]));
  check("percentage from the card badge", by.CJ05.value === 5 && by.CJ05.type === "percentage");
  check("percentage from the title when no badge", by.GGBOOST.value === 12);
  check("reward code gets no bogus discount", by.FREECODE666.value === null, `got ${by.FREECODE666.value}`);
  check("description kept with its own code", by.VLADDY10.description.includes("10% Savings"));

  check("junk is rejected", normaliseOffers([{ code: "Details", title: "x", percent: null, expired: false }]).length === 0);
  check("duplicates collapse", normaliseOffers([
    { code: "CJ05", title: "a", percent: null, expired: false },
    { code: "cj05", title: "b", percent: null, expired: false },
  ]).length === 1);
}
{
  // "driffle-com" previously became "drifflecom.co.uk" -- a store that cannot
  // exist, so these codes never reached driffle.com.
  check("slug -com -> .com", slugToDomain("driffle-com") === "driffle.com");
  check("slug -co-uk -> .co.uk", slugToDomain("amazon-co-uk") === "amazon.co.uk");
  check("mapped slug wins", slugToDomain("cdkeys-uk") === "loaded.com");
  check("plain slug defaults to .co.uk", slugToDomain("argos") === "argos.co.uk");
  check("already-a-domain slug passes through", slugToDomain("primelicense.com") === "primelicense.com");
}

console.log("\nSharding");
{
  const dir = mkdtempSync(join(tmpdir(), "ukcp-"));
  try {
    const db = { stores: {
      "currys.co.uk": { name: "Currys", codes: [{ code: "A" }, { code: "B" }] },
      "argos.co.uk": { name: "Argos", codes: [{ code: "C" }] },
      "empty.co.uk": { name: "Empty", codes: [] },
    }};
    const first = writeShards(dir, db);
    check("one file per non-empty store", first.stores === 2 && first.changed === 2);
    const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
    check("index lists domain -> count", index.stores["currys.co.uk"] === 2);
    check("index ships the alias table", typeof index.aliases === "object");
    check("aliases only point at stores we have", Object.values(index.aliases).every((d) => index.stores[d]));
    check("store file carries its codes",
      JSON.parse(readFileSync(join(dir, "stores", "currys.co.uk.json"), "utf8")).codes.length === 2);
    check("empty store gets no file", !existsSync(join(dir, "stores", "empty.co.uk.json")));

    const second = writeShards(dir, db);
    check("unchanged stores are not rewritten", second.changed === 0);

    delete db.stores["argos.co.uk"];
    const third = writeShards(dir, db);
    check("removed store's file is deleted", third.removed === 1 && !existsSync(join(dir, "stores", "argos.co.uk.json")));

    const traversal = writeShards(dir, { stores: { "../evil": { name: "x", codes: [{ code: "A" }] } } });
    check("path traversal in a domain is refused", traversal.stores === 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\nTombstone persistence");
{
  const dir = mkdtempSync(join(tmpdir(), "ukcp-"));
  try {
    const file = join(dir, "dead-codes.json");
    const dead = loadDeadCodes(file);
    check("missing file loads empty", Object.keys(dead.codes).length === 0);
    addDeadCode(dead, "X", "currys.co.uk", "reported");
    saveDeadCodes(file, dead);
    check("reloads from disk", isDeadCode(loadDeadCodes(file), "X", "currys.co.uk"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("\nShort retailer names in attribution");
{
  // A four-character floor on the claimed name waved every short retailer
  // through, which filed "$20 Off Storewide at HSN" under De'Longhi. Short
  // names now have to match a store identifier exactly, because substring
  // matching on two or three letters is worse than useless.
  check("short foreign retailer rejected",
    !belongsToStore("$20 Off Storewide at HSN", "delonghi", "delonghi.co.uk", "De'Longhi"));
  check("short own name still accepted",
    belongsToStore("10% off at CPC", "cpc", "cpc.co.uk", "CPC"));
  check("\"at checkout\" is not a shop",
    belongsToStore("Use this Very code for 20% off at checkout.", "very.co.uk", "Very")
    && belongsToStore("Enter the code at the checkout", "very.co.uk", "Very")
    && belongsToStore("20% off with this code at checkout on your first order", "very.co.uk", "Very"));
  check("another shop named before \"at checkout\" is still rejected",
    !belongsToStore("20% off at Macy's at checkout", "very.co.uk", "Very"));
  check("short name is not matched as a substring",
    !belongsToStore("20% off at UR", "purely", "purely.co.uk", "Purely"));
  check("B&Q matches through its display name",
    belongsToStore("£5 off First Orders at B&Q", "bq", "diy.com", "B&Q"));
}

console.log("\nForeign currency on UK stores");
{
  // Knoji is a US site, so its "UK" pages are often the American ones:
  // 7 For All Mankind arrived as 44 codes reading "$15 off".
  const stores = {
    "funko.co.uk": { codes: [{ code: "A", description: "$25 off" }, { code: "B", description: "20% off" }] },
    "diy.com": { codes: [{ code: "C", description: "Earn 500 Euros" }, { code: "D", description: "10% off" }] },
    "debenhams.com": { codes: [{ code: "E", description: "$5 off" }] },
    "eneba.com": { codes: [{ code: "F", description: "$100 Xbox Gift Card For $86" }] },
  };
  const removed = dropForeignCurrency(stores);
  check("dollar code dropped from a UK store", !stores["funko.co.uk"].codes.some((c) => c.code === "A"));
  check("sterling code kept", stores["funko.co.uk"].codes.some((c) => c.code === "B"));
  check("euro code dropped", !stores["diy.com"].codes.some((c) => c.code === "C"));
  // A ".com means global" rule would have kept this one.
  check("UK store on a .com is still filtered", stores["debenhams.com"].codes.length === 0);
  check("game-key reseller keeps its dollars", stores["eneba.com"].codes.length === 1);
  check("removal is counted", removed === 3, `got ${removed}`);
}

console.log("\nSavoo slug suffixes");
{
  // Savoo uses all three suffixes. Missing -voucher-codes invented phantom
  // stores that shadow the real ones.
  check("voucher-codes suffix stripped", extractDomain("direct-fireplaces-voucher-codes") === "direct-fireplaces.co.uk");
  check("discount-codes suffix stripped", extractDomain("currys-discount-codes") === "currys.co.uk");
  check("slug carrying its own TLD is left alone", extractDomain("box.co.uk-discount-codes") === "box.co.uk");
}

console.log("\nRetired sources");
{
  // HotUKDeals invented its store domains out of offer text ("full price
  // items" -> fullprice.co.uk). Deleting the scraper has to take its codes
  // with it, or they sit there forever with nothing able to re-confirm them.
  const stores = {
    "a.co.uk": { codes: [{ code: "A", sources: ["hotukdeals"] }, { code: "B", sources: ["savoo"] }] },
    "b.co.uk": { codes: [{ code: "C", sources: ["hotukdeals", "savoo"] }] },
    "c.co.uk": { codes: [{ code: "D", source: "hotukdeals" }] },
  };
  const removed = dropRetiredSources(stores);
  check("retired-only code dropped", !stores["a.co.uk"].codes.some((c) => c.code === "A"));
  check("live code kept", stores["a.co.uk"].codes.some((c) => c.code === "B"));
  check("code with one live source kept", stores["b.co.uk"].codes.length === 1);
  check("legacy single-source field honoured", stores["c.co.uk"].codes.length === 0);
  check("removal counted", removed === 2, `got ${removed}`);
}

console.log("\nRefusing to save");
{
  // A headful browser with no X server fails in 130ms and returns zero codes.
  // That used to save, exit 0 and push a commit, so a dead scraper looked
  // exactly like a quiet night.
  check("empty scrape is refused",
    isEmptyScrape({ scraped: true, entryCount: 0 }));
  check("a normal run is not refused",
    !isEmptyScrape({ scraped: true, entryCount: 1200 }));
  check("one code is enough to proceed",
    !isEmptyScrape({ scraped: true, entryCount: 1 }));
  check("--reclean scrapes nothing and is exempt",
    !isEmptyScrape({ scraped: false, entryCount: 0 }));
  check("--force overrides",
    !isEmptyScrape({ scraped: true, entryCount: 0, force: true }));

  check("halving the database is refused",
    hasCollapsed({ before: 2662, after: 4 }));
  check("ordinary churn is allowed",
    !hasCollapsed({ before: 2662, after: 2600 }));
  check("exactly half is refused",
    hasCollapsed({ before: 2000, after: 999 }));
  check("a small database is exempt from the collapse guard",
    !hasCollapsed({ before: 40, after: 1 }));
  check("--force overrides the collapse guard",
    !hasCollapsed({ before: 2662, after: 4, force: true }));
}

console.log("\nKnoji target selection");
{
  // Discovery used to be capped at a third of the run, so an override queueing behind
  // 900 guesses never got probed. B&Q sat unreachable for exactly that reason.
  const many = Array.from({ length: 900 }, (_, i) => `store${i}.co.uk`);
  const targets = selectTargets(many, {});
  check("override is probed despite 900 competing stores",
    targets.some((t) => t.subdomain === "bq"));
  check("override is taken first", targets[0]?.subdomain === "bq");
  check("per-run cap still respected", targets.length <= KNOJI_PER_RUN, `${targets.length} targets`);

  // A store confirmed absent from Knoji still costs one request a month, not
  // one a night — the pin must not defeat the miss cache.
  const fresh = { bq: { miss: true, at: new Date().toISOString() } };
  check("a fresh cached miss is still skipped, even when pinned",
    !selectTargets(many, fresh).some((t) => t.subdomain === "bq"));

  const old = { bq: { miss: true, at: "2020-01-01T00:00:00Z" } };
  check("an expired miss is retried",
    selectTargets(many, old).some((t) => t.subdomain === "bq"));

  check("diy.com derives the Knoji subdomain from the override",
    storeKey("diy.com") === "bq" && SUBDOMAIN_OVERRIDES["diy.com"] === "bq");
}

console.log("\nLater sources fill gaps");
{
  const c = { code: "X", description: "Get ￡5 Off with This Exclusive Code", type: "unknown", value: null };
  enrichCode(c);
  check("a full-width pound is read as a saving", c.description.includes("£5") && c.type === "fixed" && c.value === 5, JSON.stringify(c));
  const stores = {};
  mergeCodes(stores, [entry({ code: "FILLME" })]);
  mergeCodes(stores, [entry({ code: "FILLME", source: "hukd", expiry: "2026-12-31T23:59:59.000Z" })]);
  check("a later source's expiry fills an empty one", stores["currys.co.uk"].codes[0].expiry === "2026-12-31T23:59:59.000Z");

  const only = () => stores["currys.co.uk"].codes[0];
  const see = (over) => mergeCodes(stores, [entry({ code: "FILLME", source: "hukd", ...over })]);
  see({ expiry: "2027-02-28T23:59:59.000Z" });
  check("an extended end date replaces the old one", only().expiry.startsWith("2027-02-28"));
  see({ expiry: "2027-01-10" });
  check("an earlier end date does not", only().expiry.startsWith("2027-02-28"));

  see({ description: "15% off vacuum cleaners" });
  check("a description with another saving is not taken", only().description === "20% off", only().description);
  see({ description: "20% off orders worth $80 of vacuum cleaners" });
  check("a dollar description is not taken", only().description === "20% off", only().description);
  see({ description: "Use this Currys code for 20% off your next order" });
  check("boilerplate does not replace a vague description", only().description === "20% off", only().description);
  see({ description: "20% off vacuum cleaners at Macy's" });
  check("text the attribution check would delete the code for is not taken", only().description === "20% off", only().description);
  see({ description: "20% off vacuum cleaners", terms: "Minimum spend £40. One use each." });
  check("a useful description replaces a vague one", only().description === "20% off vacuum cleaners", only().description);
  check("terms are kept and give the minimum spend", only().terms.startsWith("Minimum") && only().minSpend === 40, JSON.stringify(only()));
  see({ description: "20% off everything in the kitchen range" });
  check("a useful description is left alone", only().description === "20% off vacuum cleaners");

  check("vague text is recognised", isVagueDescription("Save More With This Code") && !isVagueDescription("10% off sitewide"));
  check("a stale-listing tail is cut off", cleanDescription("15% off 6 months ago Might work") === "15% off");
  check("page furniture is not a description", cleanDescription("10% Off Storewide at Zola w/Code Last used: 2mo ago Uses today: 1") === "");
}

console.log("\nListed at last check");
{
  const T1 = "2026-11-01T00:00:00.000Z", T2 = "2026-11-05T00:00:00.000Z";
  const stores = { "currys.co.uk": { name: "Currys", checked: { savoo: T2 }, codes: [
    { code: "GONE10", sources: ["savoo"], lastSeen: T1, seenBy: { savoo: T1 } },
    { code: "BOTH10", sources: ["savoo", "hukd"], lastSeen: T1, seenBy: { savoo: T1, hukd: T1 } },
    { code: "OLDREC", sources: ["knoji"], lastSeen: T1 },
  ] } };
  markListed(stores);
  const [gone, both, old] = stores["currys.co.uk"].codes;
  check("a code missing from the source's latest look is not listed", gone.listedAt === null);
  check("another source still listing it keeps it listed", both.listedAt === T1);
  check("a code from before seenBy is backfilled from lastSeen", old.listedAt === T1 && old.seenBy.knoji === T1);

  const s2 = { "currys.co.uk": { name: "Currys", codes: [
    { code: "STALE5", sources: ["savoo"], lastSeen: T1, seenBy: { savoo: T1 } },
  ] } };
  mergeCodes(s2, [], { checked: [{ storeDomain: "currys.co.uk", via: "savoo" }] });
  markListed(s2);
  check("a look that found no codes still counts as a check", s2["currys.co.uk"].codes[0].listedAt === null);

  const s3 = { "currys.co.uk": { name: "Currys", checked: { savoo: T2, knoji: T1 }, codes: [
    { code: "HELDUP", sources: ["savoo", "knoji"], lastSeen: T1, seenBy: { savoo: T1, knoji: T1 } },
    { code: "ONLYOLD", sources: ["knoji"], lastSeen: T1, seenBy: { knoji: T1 } },
  ] } };
  markListed(s3);
  check("a retired source can't keep a dropped code listed", s3["currys.co.uk"].codes[0].listedAt === null);
  check("a code only a retired source had stays until it ages out", s3["currys.co.uk"].codes[1].listedAt === T1);
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
