/**
 * Coupert store pages on www.coupert.com (plain HTTP, no browser)
 *
 * uk.coupert.com sits behind Cloudflare and needs the headful self-hosted
 * runner (sources/coupert.js, 20 hand-picked slugs). www.coupert.com/store/
 * {domain} does not: it answers plain fetch, is allowed by robots.txt, sits in
 * their public sitemap and is keyed by real domain, so it can be asked about
 * every store in the index from GitHub's runners.
 *
 * The page embeds its data as `storeInfoEnc` in __NEXT_DATA__: JSON behind a
 * one-character marker that says how it was encoded (see decodeStoreInfo).
 * Inside, three blocks matter:
 *
 *   coupon_info                 the listed offers; `code` is blank for deals
 *                               and for some merchants entirely
 *   page_data.save_amount       codes Coupert tested, with the date and the
 *                               amount saved — yesterday's date, typically
 *   page_data.outflow_save_amount  codes people last saved with, dated
 *
 * The dated blocks are the point: they map onto lastWorkedAt, the "seen
 * working" field the panel trusts most, and here they are populated where
 * Caramel's were nearly empty. Big UK names (Argos, Very, Halfords, Amazon)
 * are 410 on www and stay with the headful scraper; the two are complementary.
 *
 * Target: https://www.coupert.com/store/{domain}
 */
import { isValidCode, guessType, delay } from "../lib/playwright-base.js";
import { displayName, canonicalDomain } from "../lib/stores.js";
import { loadStoreDomains, queryDomains, requestedDomains } from "./caramel.js";
import { selectSlice } from "./savoo.js";

const STORE_URL = "https://www.coupert.com/store";
const SITEMAP_URL = "https://www.coupert.com/sitemap/stores.xml";
/**
 * Cloudflare in front of www.coupert.com allows roughly one request a second
 * and 429s within seconds at two and a half. Measured 2026-09-16: thirty
 * requests at 1s spacing all passed. 1.2s leaves margin; a 429 waits and
 * retries the same store once rather than losing it for the day.
 */
const REQUEST_GAP_MS = 1200;
const RATE_LIMIT_WAIT_MS = 30000;
/**
 * ~1,600 stores at that pace is 45 minutes, the job's ceiling, so take a
 * rotating slice: every store is visited every second day, which is fine for
 * codes that live 90 days and dates that only need to be roughly fresh.
 */
export const STORES_PER_RUN = 800;
const FETCH_TIMEOUT_MS = 30000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/*
 * Ported from module 97014 in Coupert's pages/_app chunk, which picks the
 * scheme by the first character:
 *
 *   "~"  every printable character shifted by two, wrapping within 0x20..0x7E
 *   "!"  (from 2026-10-26) each character is an index into DICT, a fixed
 *        alphabet ordered by how often JSON uses it. Indexes are written in
 *        DIGITS minus its "0", and "0" escapes the next character into a
 *        second block of 62, so the commonest characters cost one byte.
 *
 * A payload with no marker is AES, which they have not served to date.
 */
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const DICT = (() => {
  let d = '"eotsi ra:,_ncmdlpu01hf2gv/by5.436wS[]xF{}97-CkD8AOEPTq\\%RMNI';
  for (let n = 0x20; n <= 0x7e; n++) if (!d.includes(String.fromCharCode(n))) d += String.fromCharCode(n);
  return d;
})();

export function decodeStoreInfo(enc) {
  if (enc[0] === "!") {
    let text = "";
    for (let i = 1; i < enc.length; i++) {
      const escaped = enc[i] === "0";
      const digit = DIGITS.indexOf(enc[escaped ? ++i : i]);
      const idx = escaped ? DIGITS.length - 1 + digit : digit - 1;
      if (digit < 0 || idx >= DICT.length) throw new Error(`bad storeInfoEnc character at ${i}`);
      text += DICT[idx];
    }
    return JSON.parse(text);
  }
  if (enc[0] !== "~") throw new Error(`unknown storeInfoEnc marker ${JSON.stringify(enc[0])}`);
  const text = [...enc.slice(1)].map((c) => {
    const n = c.charCodeAt(0);
    return n >= 0x20 && n <= 0x7e ? String.fromCharCode(0x20 + (n - 0x20 + 2) % 95) : c;
  }).join("");
  return JSON.parse(text);
}

/** "2026-09-1500:00:00" → "2026-09-15T00:00:00Z". Their dates have no separator. */
function isoDate(s) {
  const m = /^(\d{4}-\d{2}-\d{2})(\d{2}:\d{2}:\d{2})?/.exec(s || "");
  return m ? `${m[1]}T${m[2] || "00:00:00"}Z` : null;
}

function typeFor(detail, off, title) {
  if (detail === "percent") return "percentage";
  if (detail === "money") return "fixed";
  if (detail === "free_shipping") return "free_shipping";
  return guessType(title);
}

/**
 * Entries for one store from its decoded blob. A code can appear in more than
 * one block; the listed offer supplies the description, the dated blocks the
 * most recent lastWorkedAt.
 */
export function extractEntries(info, storeDomain) {
  const byCode = new Map();
  const upsert = (code, fields) => {
    if (!isValidCode(code)) return;
    const key = code.trim().toUpperCase();
    const cur = byCode.get(key) || { code: code.trim(), storeName: displayName(storeDomain), storeDomain, description: "", type: "unknown", value: null, source: "coupert", url: `${STORE_URL}/${storeDomain}` };
    if (fields.description && !cur.description) cur.description = fields.description;
    if (fields.type && fields.type !== "unknown" && cur.type === "unknown") { cur.type = fields.type; cur.value = fields.value ?? null; }
    if (fields.lastWorkedAt && (!cur.lastWorkedAt || fields.lastWorkedAt > cur.lastWorkedAt)) { cur.lastWorkedAt = fields.lastWorkedAt; cur.verified = true; }
    if (fields.verified) cur.verified = true;
    byCode.set(key, cur);
  };

  for (const c of info.coupon_info || []) {
    if (!c.code) continue;
    const off = parseFloat(String(c.promotion_off || "").replace(/[^\d.]/g, ""));
    upsert(c.code, {
      description: c.title || c.description || "",
      type: typeFor(c.promotion_detail, c.promotion_off, c.title),
      value: Number.isFinite(off) && off > 0 ? off : null,
      lastWorkedAt: isoDate(c.last_saving_time),
      verified: c.verified_code === 1,
    });
  }
  const pd = info.store_info?.page_data || {};
  for (const t of pd.save_amount || []) {
    upsert(t.code, { description: t.savings_amount ? `Recently saved ${t.savings_amount}` : "", lastWorkedAt: isoDate(t.testing_time) });
  }
  for (const s of [...(pd.outflow_save_amount?.list || []), ...(pd.outflow_save_amount?.coupon_list || [])]) {
    upsert(s.code, { description: s.saving_amount ? `Recently saved ${s.saving_amount}` : "", lastWorkedAt: isoDate(s.saving_date) });
  }
  return [...byCode.values()];
}

async function fetchText(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "text/html" }, signal: ctl.signal });
    return { status: res.status, text: res.ok ? await res.text() : "" };
  } finally {
    clearTimeout(timer);
  }
}

/** The blob for one store page, or null when Coupert has no page for it. */
async function fetchStoreInfo(site) {
  const { status, text } = await fetchText(`${STORE_URL}/${site}`);
  if (status === 404 || status === 410) return null;
  if (status === 429) throw Object.assign(new Error("rate limited"), { rateLimited: true });
  if (status !== 200) throw new Error(`HTTP ${status}`);
  const m = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(text);
  const enc = m && JSON.parse(m[1])?.props?.pageProps?.storeInfoEnc;
  return enc ? decodeStoreInfo(enc) : null;
}

/** UK stores in Coupert's own sitemap: free discovery, one request. */
export async function sitemapUkStores() {
  try {
    const { status, text } = await fetchText(SITEMAP_URL);
    if (status !== 200) throw new Error(`HTTP ${status}`);
    return [...text.matchAll(/<loc>https:\/\/www\.coupert\.com\/store\/([^<]+\.co\.uk)<\/loc>/g)].map((m) => m[1]);
  } catch (err) {
    console.log(`[Coupert-www] sitemap unavailable (${err.message}) — index stores only`);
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
    const known = loadStoreDomains();
    const fromSitemap = (await sitemapUkStores()).map(canonicalDomain).filter((d) => !known.includes(d));
    if (fromSitemap.length) console.log(`[Coupert-www] ${fromSitemap.length} UK store(s) from the sitemap not yet in the index`);
    // Requested stores first, every run: the sitemap only lists .co.uk stores, and Caramel has no codes for
    // many .com ones Coupert does (ihg.com, pointahotels.com, leonardo-hotels.com).
    const requested = await requestedDomains(known);
    if (requested.length) console.log(`[Coupert-www] ${requested.length} requested store(s): ${requested.join(", ")}`);
    const rest = [...new Set([...known, ...fromSitemap])].filter((d) => !requested.includes(d));
    storeList = [...requested, ...selectSlice(rest, Math.max(0, STORES_PER_RUN - requested.length))]; // same run length
  }

  console.log(`[Coupert-www] Querying ${storeList.length} stores…`);
  let hits = 0;
  for (const domain of storeList) {
    try {
      let info = null;
      for (const site of queryDomains(domain)) {
        try {
          info = await fetchStoreInfo(site);
        } catch (err) {
          if (!err.rateLimited) throw err;
          console.log(`[Coupert-www] rate limited at ${site} — waiting ${RATE_LIMIT_WAIT_MS / 1000}s`);
          await delay(RATE_LIMIT_WAIT_MS);
          info = await fetchStoreInfo(site);
        }
        await delay(REQUEST_GAP_MS);
        if (info) break;
      }
      if (!info) continue;
      checked.push(domain);
      const found = extractEntries(info, domain);
      entries.push(...found);
      hits++;
      console.log(`[Coupert-www] ${domain}: ${found.length} codes (${found.filter((e) => e.lastWorkedAt).length} dated)`);
    } catch (err) {
      const reason = err.message.split("\n")[0];
      errors.push(`${domain}: ${reason}`);
      console.log(`[Coupert-www] ${domain}: ${reason}`);
    }
  }

  const duration = Date.now() - start;
  console.log(`[Coupert-www] Found ${entries.length} codes across ${hits} stores (${errors.length} errors) in ${duration}ms`);
  return { entries, checked, duration, errors };
}
