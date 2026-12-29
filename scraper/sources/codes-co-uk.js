/**
 * codes.co.uk store pages (plain HTTP, no browser)
 *
 * Retired in 2026-09 as click-to-reveal, but the page is server-rendered
 * Next.js and its flight data carries every coupon in full: `discount_code`,
 * `expiration_date`, `validated_at`, `is_single_use_coupon`, and the numeric
 * id of the store it belongs to. The visible button only hides it.
 *
 * One request per store, ~360 KB. The store list is sitemap-stores.xml
 * (~11,200 stores), rotated a slice a run. The page's own store object gives
 * the retailer's domain (`website_url`), since the slugs aren't domains.
 *
 * Target: https://www.codes.co.uk/{slug}
 */
import { isValidCode, guessType } from "../lib/playwright-base.js";
import { canonicalDomain, displayName, resolveHostname } from "../lib/stores.js";
import { isVagueDescription } from "../lib/normalizer.js";
import { fetchText, sitemapMatches, crawl } from "../lib/http-source.js";
import { selectSlice } from "./savoo.js";
import { objectAt } from "./hukd.js";
import { loadStoreDomains } from "./caramel.js";

const BASE_URL = "https://www.codes.co.uk";
export const STORES_PER_RUN = 750;

function parseAt(text, start) {
  const raw = objectAt(text, start);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * The page's store ({ id, name, domain }) and its coupons that carry a code.
 * null when the page has no store object for this slug (layout change).
 * Coupons repeat in the flight data, sometimes with `store` as a "$..."
 * reference instead of the id, so only copies naming this store's id count.
 * `website_url` can be a subdomain (store.nike.com), so it is walked up to a
 * store we already know before falling back to the host as given.
 */
export function extractCoupons(html, slug, known = new Set()) {
  // Flight data is a JS string: its quotes arrive escaped.
  const text = html.replace(/\\"/g, '"');
  let store = null;
  for (let at = text.indexOf('"store":{"id":'); at >= 0 && !store; at = text.indexOf('"store":{"id":', at + 1)) {
    const s = parseAt(text, at + 8);
    if (s?.slug === slug && s.website_url) store = s;
  }
  if (!store) return null;
  let domain = null;
  try {
    const host = new URL(store.website_url).hostname;
    domain = resolveHostname(host, known) || canonicalDomain(host);
  } catch {
    return null;
  }

  const coupons = new Map();
  for (let at = text.indexOf('"discount_code":"'); at >= 0; at = text.indexOf('"discount_code":"', at + 1)) {
    const c = parseAt(text, text.lastIndexOf('{"id":', at));
    if (c?.discount_code && c.store === store.id && !coupons.has(c.id)) coupons.set(c.id, c);
  }
  return { store: { id: store.id, name: store.name, domain }, coupons: [...coupons.values()] };
}

/** Map one coupon onto the entry shape mergeCodes expects. */
export function toEntry(c, store, slug, now = Date.now()) {
  if (!isValidCode(c.discount_code) || c.is_single_use_coupon) return null;
  // Date only: the code is good to the end of that day.
  const expiry = c.expiration_date ? `${c.expiration_date}T23:59:59.000Z` : null;
  if (expiry && Date.parse(expiry) < now) return null;
  // Titles are often a bare "10% Off" with the detail in the longer text.
  const title = String(c.title || "").trim();
  const longer = String(c.description || "").trim();
  const description = isVagueDescription(title, store.name) && !isVagueDescription(longer, store.name) ? longer : title;
  const percent = Number(c.savings_percent) || 0;
  const amount = Number(c.savings_amount) || 0;
  const entry = {
    code: c.discount_code.trim(),
    storeName: displayName(store.domain, store.name),
    storeDomain: store.domain,
    description,
    type: percent ? "percentage" : amount ? "fixed" : guessType(`${description} ${c.description || ""}`),
    value: percent || amount || null,
    expiry,
    source: "codes-co-uk",
    url: `${BASE_URL}/${slug}`,
  };
  if (c.validated && c.validated_at) {
    entry.verified = true;
    entry.lastWorkedAt = c.validated_at;
  }
  return entry;
}

export async function scrape(slugs = null) {
  let storeList = slugs;
  if (!storeList) {
    try {
      const all = [...new Set(await sitemapMatches(`${BASE_URL}/sitemap-stores.xml`, /<loc>https:\/\/www\.codes\.co\.uk\/([^<\/]+)<\/loc>/g))].sort();
      console.log(`[codes.co.uk] Sitemap lists ${all.length} stores`);
      storeList = selectSlice(all, STORES_PER_RUN);
    } catch (err) {
      const msg = `sitemap unavailable: ${err.message}`;
      console.log(`[codes.co.uk] ${msg}`);
      return { entries: [], checked: [], duration: 0, errors: [msg] };
    }
  }

  const known = new Set(loadStoreDomains());
  return crawl("codes.co.uk", storeList, async (slug) => {
    const html = await fetchText(`${BASE_URL}/${slug}`);
    if (!html) return null;
    const page = extractCoupons(html, slug, known);
    if (!page) return { domain: slug, entries: null };
    return { domain: page.store.domain, entries: page.coupons.map((c) => toEntry(c, page.store, slug)).filter(Boolean) };
  });
}
