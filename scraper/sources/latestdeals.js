/**
 * LatestDeals retailer pages (plain HTTP, no browser)
 *
 * Retired in 2026-09 as click-to-reveal: the button shows only the last two
 * characters. The page embeds its TanStack Query state as a JS object literal
 * (seroval, `$R[n]=` references, `!0` for true), and every post in it carries
 * the full `code`, `merchantSlugDomain`, `verified` and
 * `voucherFeedback.lastWorkedAt`.
 *
 * The list includes old posts and has no expired flag, so codes neither
 * posted nor seen working in MAX_AGE_DAYS are left out.
 *
 * One request per retailer, ~180 KB. The retailer list is the merchant
 * sitemap (~8,200), rotated a slice a run. The URL slug is the domain.
 *
 * Target: https://www.latestdeals.co.uk/retailers/{domain}
 */
import { isValidCode, guessType } from "../lib/playwright-base.js";
import { canonicalDomain, displayName } from "../lib/stores.js";
import { fetchText, sitemapMatches, crawl } from "../lib/http-source.js";
import { selectSlice } from "./savoo.js";

const BASE_URL = "https://www.latestdeals.co.uk/retailers";
const SITEMAP_URL = "https://assets.latestdeals.co.uk/sitemaps/sitemap-merchants-0.xml";
export const STORES_PER_RUN = 750;
const MAX_AGE_DAYS = 120;

/** A JS string literal's body, unescaped. */
function unquote(raw) {
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

/** The first `name:"..."` (or `name:!0`) in a post's text. */
function field(seg, name) {
  const m = new RegExp(`[{,]${name}:(?:"((?:[^"\\\\]|\\\\.)*)"|(!0|!1))`).exec(seg);
  if (!m) return null;
  return m[2] ? m[2] === "!0" : unquote(m[1]);
}

/**
 * Posts with a code for this retailer, as plain objects. null when the page
 * has no post list for it (layout change). Each post runs from its `{_id:"`
 * to the next one: nested objects (screenshot, feedback) carry no `_id`.
 */
export function extractPosts(html, domain) {
  // A page with no post for this retailer is not "checked, no codes": GitHub's
  // IPs are served the shell with an empty list, which would read as every
  // stored code gone.
  if (!html.includes(`merchantSlugDomain:"${domain}"`)) return null;
  const starts = [...html.matchAll(/\{_id:"/g)].map((m) => m.index);
  const posts = [];
  for (const [i, s] of starts.entries()) {
    const seg = html.slice(s, starts[i + 1] ?? s + 4000);
    const code = field(seg, "code");
    if (!code || field(seg, "merchantSlugDomain") !== domain) continue;
    posts.push({
      code,
      title: field(seg, "title"),
      merchantName: field(seg, "merchantName"),
      type: field(seg, "type"),
      created: field(seg, "created"),
      endDate: field(seg, "endDate"),
      verified: field(seg, "verified") === true,
      lastWorkedAt: field(seg, "lastWorkedAt"),
    });
  }
  return posts;
}

/** Map one post onto the entry shape mergeCodes expects. */
export function toEntry(p, domain, now = Date.now()) {
  if (!isValidCode(p.code)) return null;
  if (p.endDate && Date.parse(p.endDate) < now) return null;
  const newest = [p.created, p.lastWorkedAt].filter(Boolean).sort().pop();
  if (!newest || now - Date.parse(newest) > MAX_AGE_DAYS * 86400000) return null;
  const description = String(p.title || "").trim();
  const entry = {
    code: p.code.trim(),
    storeName: displayName(domain, p.merchantName),
    storeDomain: domain,
    description,
    type: guessType(description),
    value: null,
    expiry: p.endDate || null,
    source: "latestdeals",
    url: `${BASE_URL}/${domain}`,
  };
  if (p.verified && p.lastWorkedAt) {
    entry.verified = true;
    entry.lastWorkedAt = p.lastWorkedAt;
  }
  return entry;
}

export async function scrape(domains = null) {
  let storeList = domains;
  if (!storeList) {
    try {
      const all = [...new Set(await sitemapMatches(SITEMAP_URL, /<loc>https:\/\/www\.latestdeals\.co\.uk\/retailers\/([^<\/]+)<\/loc>/g))].sort();
      console.log(`[LatestDeals] Sitemap lists ${all.length} retailers`);
      storeList = selectSlice(all, STORES_PER_RUN);
    } catch (err) {
      const msg = `sitemap unavailable: ${err.message}`;
      console.log(`[LatestDeals] ${msg}`);
      return { entries: [], checked: [], duration: 0, errors: [msg] };
    }
  }

  return crawl("LatestDeals", storeList, async (slug) => {
    const html = await fetchText(`${BASE_URL}/${slug}`);
    if (!html) return null;
    const domain = canonicalDomain(slug);
    const posts = extractPosts(html, slug);
    if (!posts) return { domain, entries: null };
    return { domain, entries: posts.map((p) => toEntry(p, domain)).filter(Boolean) };
  });
}
