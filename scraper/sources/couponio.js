/**
 * Couponio.uk store pages (plain HTTP, no browser)
 *
 * Codes sit in plain attributes on each card:
 *   <p data-coupon-code-trigger data-coupon-id="815887" data-store-id="27"
 *      data-coupon-code="BABY15" data-coupon-offer-title="15% off ... at Boots">
 *
 * Couponio keeps every code it has ever listed (115 for Boots, FRESHERS20 and
 * pollen20 among them) and gives no dates. The only freshness signal is the
 * card's "Used N times · Last used 4 days ago", so only codes last used
 * within MAX_AGE_DAYS are kept. "Used" is a copy, not a confirmed checkout,
 * so it isn't passed on as lastWorkedAt.
 *
 * One request per store, ~1.3 MB. The store list is the uk-stores-N.xml
 * sitemaps, rotated a slice a run. The URL slug is the domain.
 *
 * Target: https://couponio.uk/store/{domain}
 */
import { isValidCode, guessType } from "../lib/playwright-base.js";
import { canonicalDomain, displayName } from "../lib/stores.js";
import { fetchText, sitemapMatches, crawl, decodeEntities } from "../lib/http-source.js";
import { selectSlice } from "./savoo.js";

const BASE_URL = "https://couponio.uk";
export const STORES_PER_RUN = 750;
const MAX_AGE_DAYS = 30;
const UNIT_DAYS = { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 };

/** "4 days ago" / "a month ago" -> days, or null. */
export function agoDays(text) {
  const m = /(\d+|an?)\s+(minute|hour|day|week|month|year)s?\s+ago/i.exec(text || "");
  if (!m) return null;
  const n = /^an?$/i.test(m[1]) ? 1 : Number(m[1]);
  return n * UNIT_DAYS[m[2].toLowerCase()];
}

/**
 * Cards with a code, as { id, storeId, code, title, storeName, lastUsedDays }.
 * null when the page has no coupon panel (layout change). Cards repeat across
 * the page's tabs, so they are keyed by coupon id.
 */
export function extractCards(html) {
  if (!html.includes('id="store-coupons"')) return null;
  const cards = new Map();
  for (const chunk of html.split(/<li\s+id="coupon-/).slice(1)) {
    const attr = (name) => {
      const m = new RegExp(`${name}="([^"]*)"`).exec(chunk);
      return m ? decodeEntities(m[1]) : null;
    };
    const id = attr("data-coupon-id");
    const code = attr("data-coupon-code");
    if (!id || !code || cards.has(id)) continue;
    const used = /Last used ([^<]+)/.exec(chunk);
    cards.set(id, {
      id,
      storeId: attr("data-store-id"),
      code,
      title: attr("data-coupon-offer-title"),
      storeName: attr("data-coupon-store-name"),
      lastUsedDays: used ? agoDays(used[1]) : null,
    });
  }
  // The store's own cards outnumber any borrowed from similar stores.
  const counts = {};
  for (const c of cards.values()) counts[c.storeId] = (counts[c.storeId] || 0) + 1;
  const own = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0];
  return [...cards.values()].filter((c) => c.storeId === own);
}

/** Map one card onto the entry shape mergeCodes expects. */
export function toEntry(c, domain) {
  if (!isValidCode(c.code)) return null;
  if (c.lastUsedDays === null || c.lastUsedDays > MAX_AGE_DAYS) return null;
  const description = String(c.title || "").trim();
  return {
    code: c.code.trim(),
    storeName: displayName(domain, c.storeName),
    storeDomain: domain,
    description,
    type: guessType(description),
    value: null,
    expiry: null,
    source: "couponio",
    url: `${BASE_URL}/store/${domain}`,
  };
}

async function discoverStores() {
  const index = await sitemapMatches(`${BASE_URL}/sitemap.xml`, /<loc>(https:\/\/couponio\.uk\/sitemaps\/uk-stores-\d+\.xml)<\/loc>/g);
  const all = [];
  for (const url of index) all.push(...(await sitemapMatches(url, /<loc>https:\/\/couponio\.uk\/store\/([^<\/]+)<\/loc>/g)));
  return [...new Set(all)].sort();
}

export async function scrape(domains = null) {
  let storeList = domains;
  if (!storeList) {
    try {
      const all = await discoverStores();
      console.log(`[Couponio] Sitemaps list ${all.length} stores`);
      storeList = selectSlice(all, STORES_PER_RUN);
    } catch (err) {
      const msg = `sitemap unavailable: ${err.message}`;
      console.log(`[Couponio] ${msg}`);
      return { entries: [], checked: [], duration: 0, errors: [msg] };
    }
  }

  return crawl("Couponio", storeList, async (slug) => {
    const html = await fetchText(`${BASE_URL}/store/${slug}`);
    if (!html) return null;
    const domain = canonicalDomain(slug);
    const cards = extractCards(html);
    if (!cards) return { domain, entries: null };
    return { domain, entries: cards.map((c) => toEntry(c, domain)).filter(Boolean) };
  });
}
