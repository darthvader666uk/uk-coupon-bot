/**
 * Caramel coupon API (plain HTTP, no browser)
 *
 * Caramel (github.com/DevinoSolutions/caramel) is the maintained open-source
 * Honey alternative. Its catalogue is served by an unauthenticated JSON
 * endpoint keyed on registrable domain, with a 60s edge cache and a page cap
 * that exists so "scrapers can't walk the catalog indefinitely". Per-store
 * queries at a polite rate are the intended use, so that is all this does:
 * one query per store already in data/index.json, never a catalogue walk.
 *
 * Runs scraper-side rather than from the userscript so no store visit is ever
 * reported to a third party.
 *
 * Target: https://grabcaramel.com/api/coupons?site={domain}&limit=50&page=N
 */
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { isValidCode, guessType, delay } from "../lib/playwright-base.js";
import { ALIASES, canonicalDomain, displayName } from "../lib/stores.js";
import { fetchStoreRequestIssues } from "../lib/github.js";
import { selectSlice } from "./savoo.js";

const API_URL = "https://grabcaramel.com/api/coupons";
const PAGE_SIZE = 50;
/** Argos has 66 codes; nothing seen needs more than two pages. */
const MAX_PAGES = 4;
// 80/min against a 120/min limit.
const REQUEST_GAP_MS = 750;
/**
 * At 750ms a request the whole index (3,700 stores) needs over 46 minutes, past
 * the 45-minute job timeout, so every run from 2026-10-03 was cancelled with
 * nothing saved. Stores Caramel already has codes for are queried every run.
 * The rest rotate, and the deadline returns what was found rather than losing it.
 */
const OTHERS_PER_RUN = 1000;
const RUN_DEADLINE_MS = 38 * 60 * 1000;
const INDEX_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data", "index.json");

/**
 * Caramel keys on the real domain, but several canonical keys here are
 * project-internal ("john-lewis.co.uk", "marks-and-spencer.co.uk") and the
 * real one lives in ALIASES. Try the canonical first and fall back to every
 * alias that folds onto it.
 *
 * ALIASES only, never HOSTNAME_ALIASES: that table maps regional twins for
 * the browser (amazon.com, ebay.com, adidas.com → the .co.uk store) so a UK
 * shopper on the .com sees UK codes. Querying a source for amazon.com
 * returns US Amazon's codes, which then land on amazon.co.uk. It did, on
 * 2026-09-16: 55 of them.
 */
export function queryDomains(domain) {
  const out = [domain];
  for (const [alias, canonical] of Object.entries(ALIASES)) {
    if (canonical === domain && alias !== domain && !out.includes(alias)) out.push(alias);
  }
  return out;
}

/** Map one Caramel record onto the entry shape mergeCodes expects. */
export function normaliseCoupon(coupon, storeDomain) {
  const description = coupon.description || coupon.title || "";
  const kind = String(coupon.discount_type || "").toUpperCase();
  const amount = typeof coupon.discount_amount === "number" && coupon.discount_amount > 0
    ? coupon.discount_amount
    : null;
  let type = guessType(description);
  if (kind === "PERCENTAGE" || kind === "PERCENT") type = "percentage";
  else if (kind === "CASH" || kind === "FIXED") type = "fixed";
  // Caramel's own expiry is "-" or an ambiguous m/d vs d/m string, so it is
  // ignored and the normaliser's conservative text extraction is left to it.
  const entry = {
    code: coupon.code,
    // Only matters for a requested store the database has never seen.
    storeName: displayName(storeDomain, storeDomain.split(".")[0].replace(/\b\w/g, (c) => c.toUpperCase())),
    storeDomain,
    description,
    type,
    value: (type === "percentage" || type === "fixed") ? amount : null,
    source: "caramel",
    url: `https://grabcaramel.com/coupons/${coupon.site || storeDomain}`,
  };
  // lastWorkedAt comes from Caramel's verification pipeline and extension
  // reports: the strongest "this code works" signal any source provides.
  // Only asserted when present so it never overwrites another source's tick.
  if (coupon.lastWorkedAt) {
    entry.lastWorkedAt = coupon.lastWorkedAt;
    entry.verified = true;
  }
  return entry;
}

async function fetchPage(site, page) {
  const url = `${API_URL}?site=${encodeURIComponent(site)}&limit=${PAGE_SIZE}&page=${page}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "uk-coupon-bot (github.com/darthvader666uk/uk-coupon-bot)" },
  });
  if (res.status === 429) {
    const wait = Math.max(parseInt(res.headers.get("retry-after") || "30", 10), 5) * 1000;
    throw Object.assign(new Error(`rate limited, wait ${wait / 1000}s`), { wait });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Every coupon Caramel holds for one site, across pages. */
async function fetchSite(site) {
  const coupons = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await fetchPage(site, page);
    coupons.push(...(body.coupons || []));
    if (!body.hasMore) break;
    await delay(REQUEST_GAP_MS);
  }
  return coupons;
}

const SEEDS_JSON = join(dirname(INDEX_JSON), "caramel-seeds.json");

/**
 * Stores in the index, plus any seeds scripts/discover-caramel-uk.mjs found
 * on Caramel that the index has never held. A seed that yields codes is in
 * the index from the next run on, so the file only matters until then.
 */
export function loadStoreDomains() {
  const index = JSON.parse(readFileSync(INDEX_JSON, "utf8"));
  const domains = new Set(Object.keys(index.stores || {}));
  try {
    for (const site of JSON.parse(readFileSync(SEEDS_JSON, "utf8")).sites || []) domains.add(canonicalDomain(site));
  } catch { /* no seeds file, nothing to add */ }
  return [...domains];
}

/** True when a store's shard already carries a Caramel code. */
function hasCaramelCodes(domain) {
  try {
    return readFileSync(join(dirname(INDEX_JSON), "stores", `${domain}.json`), "utf8").includes('"caramel"');
  } catch {
    return false;
  }
}

/**
 * Stores people have asked for via the userscript's "Request codes for this
 * store" menu entry. Each is an open GitHub issue; one HTTP call here is the
 * cheapest way to find out whether anyone has codes for it. The merge job
 * closes the issue once the store has codes in the database.
 */
export async function requestedDomains(known) {
  try {
    const requests = await fetchStoreRequestIssues();
    const fresh = requests.map((r) => canonicalDomain(r.domain)).filter((d) => d && !known.includes(d));
    return [...new Set(fresh)];
  } catch (err) {
    console.log(`[Caramel] Could not read store requests: ${err.message}`);
    return [];
  }
}

export async function scrape(stores = null) {
  const start = Date.now();
  const entries = [];
  // Stores whose page loaded, codes or not (see markListed).
  const checked = [];
  const errors = [];
  let storeList = stores;
  if (!storeList) {
    const all = loadStoreDomains();
    const requested = await requestedDomains(all);
    if (requested.length) console.log(`[Caramel] ${requested.length} requested store(s): ${requested.join(", ")}`);
    const known = all.filter(hasCaramelCodes);
    const others = all.filter((d) => !known.includes(d)).sort();
    console.log(`[Caramel] ${known.length} stores with Caramel codes, ${others.length} others rotating ${OTHERS_PER_RUN} a run`);
    storeList = [...requested, ...known, ...selectSlice(others, OTHERS_PER_RUN)];
  }

  console.log(`[Caramel] Querying ${storeList.length} stores…`);

  for (const [i, domain] of storeList.entries()) {
    if (Date.now() - start > RUN_DEADLINE_MS) {
      console.log(`[Caramel] Deadline reached — stopping with ${storeList.length - i} stores unvisited`);
      break;
    }
    try {
      let coupons = [];
      for (const site of queryDomains(domain)) {
        coupons = await fetchSite(site);
        await delay(REQUEST_GAP_MS);
        if (coupons.length) break;
      }
      // An answer with no coupons is still an answer: Caramel has none now.
      checked.push(domain);
      if (!coupons.length) continue;

      const seen = new Set();
      let found = 0;
      for (const coupon of coupons) {
        // "failed" is Caramel's own checkout test. Skipping it only withdraws
        // Caramel's listing: a code another source still lists stays.
        if (coupon.expired || coupon.status === "failed" || !isValidCode(coupon.code) || seen.has(coupon.code)) continue;
        seen.add(coupon.code);
        entries.push(normaliseCoupon(coupon, domain));
        found++;
      }
      console.log(`[Caramel] ${domain}: ${found} codes`);
    } catch (err) {
      const reason = err.message.split("\n")[0];
      errors.push(`${domain}: ${reason}`);
      console.log(`[Caramel] ${domain}: ${reason}`);
      if (err.wait) await delay(err.wait);
    }
  }

  const duration = Date.now() - start;
  console.log(`[Caramel] Found ${entries.length} codes (${errors.length} errors) in ${duration}ms`);
  return { entries, checked, duration, errors };
}
