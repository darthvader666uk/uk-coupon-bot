/**
 * VoucherCodes store pages (plain HTTP, no browser)
 *
 * Server-rendered Nuxt: `<script id="__NUXT_DATA__">` holds the page state as
 * one flat array where objects point at their values by index. Each offer has
 * the full `voucherCode`. The ones that are null are per-user codes
 * (`uniqueCodeToken`), so there is nothing to collect from those.
 *
 * Slugs are the shop's own hostname. Cloudflare starts answering 429 after
 * about a hundred quick requests (2026-12-26), hence the long gap.
 *
 * Target: https://www.vouchercodes.co.uk/{hostname}
 */
import { isValidCode, guessType, delay } from "../lib/playwright-base.js";
import { canonicalDomain, displayName, resolveHostname } from "../lib/stores.js";
import { fetchText, sitemapMatches, crawl } from "../lib/http-source.js";
import { selectSlice } from "./savoo.js";
import { loadStoreDomains } from "./caramel.js";

const BASE_URL = "https://www.vouchercodes.co.uk";
const GAP_MS = 3500;
export const STORES_PER_RUN = 450;

/** The page's offers with a code, or null when it isn't a store page (layout change). */
export function extractOffers(html) {
  const json = /<script[^>]*id="__NUXT_DATA__"[^>]*>(.*?)<\/script>/s.exec(html)?.[1];
  if (!json) return null;
  const data = JSON.parse(json);
  const objects = data.filter((o) => o && typeof o === "object" && !Array.isArray(o));
  if (!objects.some((o) => "merchantSimilarOffers" in o)) return null;

  const offers = new Map();
  for (const o of objects) {
    if (!("voucherCode" in o) || !data[o.voucherCode]) continue;
    const merchant = data[o.merchant] || {};
    const flags = data[o.flags] || {};
    offers.set(data[o.id], {
      code: data[o.voucherCode],
      title: data[o.title],
      status: data[o.status],
      expires: data[data[o.timestamps]?.expires] || 0,
      storeName: data[merchant.name],
      host: data[merchant.displayURL],
      // Needs proof of who you are, so useless to most people at checkout.
      restricted: ["isNHSOffer", "requireStudentVerification", "student", "vipOnly"].some((f) => data[flags[f]] === true),
    });
  }
  return [...offers.values()];
}

/** Map one offer onto the entry shape mergeCodes expects. */
export function toEntry(o, slug, domain, now = Date.now()) {
  // Similar-shop offers can sit in the same page state.
  if (canonicalDomain(o.host || "") !== canonicalDomain(slug)) return null;
  if (o.status !== "live" || o.restricted || !isValidCode(o.code)) return null;
  if (o.expires && o.expires * 1000 < now) return null;
  const description = String(o.title || "").trim();
  return {
    code: o.code.trim(),
    storeName: displayName(domain, o.storeName),
    storeDomain: domain,
    description,
    type: guessType(description),
    value: null,
    expiry: o.expires ? new Date(o.expires * 1000).toISOString() : null,
    source: "vouchercodes",
    url: `${BASE_URL}/${slug}`,
  };
}

async function discoverStores() {
  const maps = await sitemapMatches(`${BASE_URL}/sitemap.xml`, /<loc>\s*(https:\/\/www\.vouchercodes\.co\.uk\/sitemap-merchant-[a-z0-9]+\.xml)\s*<\/loc>/g);
  const all = [];
  for (const url of maps) {
    await delay(GAP_MS);
    all.push(...(await sitemapMatches(url, /<loc>\s*https:\/\/www\.vouchercodes\.co\.uk\/([^<\/\s]+)\s*<\/loc>/g)));
  }
  if (!all.length) throw new Error("no stores listed");
  // A few old pages are "tesco-mobile.htm" rather than a hostname.
  return [...new Set(all)].filter((s) => !/\.html?$/.test(s)).sort();
}

export async function scrape(slugs = null) {
  let storeList = slugs;
  if (!storeList) {
    try {
      const all = await discoverStores();
      console.log(`[VoucherCodes] Sitemaps list ${all.length} stores`);
      storeList = selectSlice(all, STORES_PER_RUN);
    } catch (err) {
      const msg = `sitemap unavailable: ${err.message}`;
      console.log(`[VoucherCodes] ${msg}`);
      return { entries: [], checked: [], duration: 0, errors: [msg] };
    }
  }

  const known = new Set(loadStoreDomains());
  return crawl("VoucherCodes", storeList, async (slug) => {
    const html = await fetchText(`${BASE_URL}/${slug}`);
    if (!html) return null;
    const domain = resolveHostname(slug, known) || canonicalDomain(slug);
    const offers = extractOffers(html);
    if (!offers) return { domain, entries: null };
    return { domain, entries: offers.map((o) => toEntry(o, slug, domain)).filter(Boolean) };
  }, { gapMs: GAP_MS });
}
