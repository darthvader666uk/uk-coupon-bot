/**
 * The fetch loop shared by the plain-HTTP store-page sources (codes.co.uk,
 * LatestDeals, Couponio, VoucherCodes): one GET per store page, a gap between requests, a
 * run deadline, and an early stop when the very first pages all fail (a
 * block, not a bad page). Same rules as hukd.js, which predates this file.
 */
import { delay } from "./playwright-base.js";

export const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";
const ABORT_AFTER_CONSECUTIVE_FAILURES = 5;

/** Page text, or null for a 404/410 (no page for this store). */
export async function fetchText(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "en-GB" } });
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/** Every <loc> in a sitemap that matches `pattern`, first capture group. */
export async function sitemapMatches(url, pattern) {
  const xml = await fetchText(url);
  if (!xml) throw new Error(`no sitemap at ${url}`);
  return [...xml.matchAll(pattern)].map((m) => m[1]);
}

/**
 * Visit each item in turn. `visit(item)` returns null when the store has no
 * page, { domain, entries: null } when the page loaded without its listing
 * (layout change: must not count as "checked, no codes"), or
 * { domain, entries } otherwise.
 */
export async function crawl(label, items, visit, { gapMs = 1500, deadlineMs = 38 * 60 * 1000 } = {}) {
  const start = Date.now();
  const entries = [];
  // Stores whose page loaded, codes or not (see markListed).
  const checked = [];
  const errors = [];
  let anySuccess = false;
  let consecutiveFailures = 0;

  console.log(`[${label}] Fetching ${items.length} stores…`);
  for (const [i, item] of items.entries()) {
    if (Date.now() - start > deadlineMs) {
      console.log(`[${label}] Deadline reached — stopping with ${items.length - i} stores unvisited`);
      break;
    }
    try {
      const page = await visit(item);
      anySuccess = true;
      consecutiveFailures = 0;
      if (!page) continue;
      if (!page.entries) {
        errors.push(`${item}: no listing on page`);
        continue;
      }
      checked.push(page.domain);
      entries.push(...page.entries);
      if (page.entries.length) console.log(`[${label}] ${item}: ${page.entries.length} codes -> ${page.domain}`);
    } catch (err) {
      consecutiveFailures++;
      const reason = err.message.split("\n")[0];
      errors.push(`${item}: ${reason}`);
      console.log(`[${label}] ${item}: ${reason}`);
      // A run of 429s mid-crawl means we have been rate limited: stop asking.
      if ((!anySuccess || reason === "HTTP 429") && consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) {
        const msg = `blocked after ${consecutiveFailures} consecutive failures`;
        console.log(`[${label}] ${msg}`);
        errors.push(msg);
        break;
      }
    } finally {
      await delay(gapMs);
    }
  }

  const duration = Date.now() - start;
  console.log(`[${label}] Found ${entries.length} codes (${errors.length} errors) in ${duration}ms`);
  return { entries, checked, duration, errors };
}

/** The few entities these sites put in attributes and titles. */
export function decodeEntities(s) {
  return String(s || "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&pound;/g, "£")
    .replace(/&amp;/g, "&");
}
