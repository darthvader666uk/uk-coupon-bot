import { canonicalDomain, displayName, isJunkDomain, GLOBAL_STORES, ACTIVE_SOURCES, RETIRED_SOURCES } from "./stores.js";
import { belongsToStore } from "./attribution.js";

/**
 * Normalize a coupon code string: uppercase, strip spaces/hyphens
 */
export function normalizeCode(code) {
  if (!code || typeof code !== "string") return "";
  return code.trim().toUpperCase().replace(/[\s\-_]+/g, "");
}

/**
 * The form a code is stored and shown in. normalizeCode is the match key
 * only: hyphens and underscores are often part of the real code
 * (AMANDA-R1MO), so stripping them here hands out a code that fails.
 */
export function storedCode(code) {
  if (!code || typeof code !== "string") return "";
  return code.trim().toUpperCase().replace(/\s+/g, "");
}

/**
 * Clean a description string: strip CDATA wrappers, HTML tags, garbage text, collapse whitespace
 */
export function cleanDescription(desc) {
  if (!desc || typeof desc !== "string") return "";
  // Strip CDATA wrappers
  let cleaned = desc.replace(/<!\[CDATA\[/gi, "").replace(/\]\]>/g, "").trim();
  // Strip HTML tags
  cleaned = cleaned.replace(/<[^>]+>/g, "").trim();
  // Full-width forms to plain ones: Coupert writes "Get ￡5 Off", and the
  // saving and type matchers only know "£".
  // Only the full-width block: NFKC on the whole string turns ™ into "TM".
  cleaned = cleaned.replace(/[\uFF01-\uFF5E\uFFE0-\uFFE6]/g, (ch) => ch.normalize("NFKC"));
  // Collapse whitespace
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  // Filter out garbage descriptions
  const garbagePatterns = /^(sponsored|we use cookies|share this page|view all|travel|newsletter|subscribe|follow us|sign up|login|register|cookie|privacy|terms)/i;
  if (garbagePatterns.test(cleaned)) return "";
  // Caramel copies whole cards off other coupon sites. A run of that page
  // furniture is no description at all, a trailing "6 months ago Might work"
  // just needs cutting off.
  if (/bot-checked|uses today:|last used:/i.test(cleaned)) return "";
  cleaned = cleaned.replace(/\s*\d+\s*(?:h|d|w|mo|y|hours?|days?|weeks?|months?|years?)\s+ago\s+might work$/i, "");
  // Filter descriptions shorter than 5 characters (likely noise)
  if (cleaned.length < 5) return "";
  // Truncate to 200 chars without cutting mid-word. Anything already short
  // enough is returned untouched — lastIndexOf(" ", 200) on a short string
  // returns its final space, which would drop the last word of every
  // description.
  if (cleaned.length <= 200) return cleaned;
  const cutoff = cleaned.lastIndexOf(" ", 200);
  return cleaned.substring(0, cutoff > 0 ? cutoff : 200).trim();
}

const FILLER = /\b(off|save|saved|savings?|get|grab|enjoy|extra|up|to|an|a|your|on|the|with|codes?|coupons?|discounts?|promo|promotional|voucher|use|using|enter|apply|applied|applying|redeem|reveal|for|from|at|any|all|next|entire|eligible|qualifying|orders?|purchases?|offer|copy|this|these|our|more|recently|take|receive|when|and|you|can|will|ll|be|is|it|of|by|in|additional|special|exclusive|checkout|cart|basket|deal|now|uk|co|com)\b/g;

/** True for text that says nothing beyond the figure and the shop: "10% off", "Save More With This Code". */
export function isVagueDescription(desc, storeName = "") {
  const plain = (t) => (t || "").toLowerCase().replace(/['’]/g, "");
  const name = plain(storeName);
  const text = name ? plain(desc).replaceAll(name, " ") : plain(desc);
  return !text.replace(FILLER, "").replace(/[^a-z]/g, "");
}

/**
 * The description to keep when another source offers one for the same code.
 * Ours is only swapped when it is vague and theirs is not, and only when they
 * agree on the saving: two sites often disagree, and the figure we show has to
 * match the text next to it. Text that dropForeignCurrency or
 * dropMisattributed would delete the code for is never taken.
 */
function betterDescription(code, incomingDesc, domain, storeName) {
  const incoming = cleanDescription(incomingDesc);
  if (!incoming || !belongsToStore(incoming, domain, storeName)) return code.description;
  if (!code.description) return incoming;
  if (FOREIGN_CURRENCY.test(incoming)) return code.description;
  if (!isVagueDescription(code.description, storeName) || isVagueDescription(incoming, storeName)) return code.description;
  if (code.value == null) return incoming;
  // enrichCode re-reads a percentage from the text, so it has to lead with ours.
  const lead = code.type === "percentage" ? extractValue(incoming, "percentage") : null;
  if (lead !== null) return lead === code.value ? incoming : code.description;
  const figure = code.type === "fixed" ? /£\s*(\d+(?:\.\d+)?)/g : /(\d+(?:\.\d+)?)\s*%/g;
  return [...incoming.matchAll(figure)].some((m) => Number(m[1]) === code.value) ? incoming : code.description;
}

/** The later of two end dates. A site still listing a code has often extended it. */
function laterExpiry(a, b) {
  if (!a || !b) return a || b || null;
  return b.slice(0, 10) > a.slice(0, 10) ? b : a;
}

/**
 * Extract discount value from description based on type
 */
export function extractValue(description, type) {
  if (!description) return null;

  if (type === "percentage") {
    // The decimal part must be included: /(\d+)%/ on "14.1% off" matches the
    // "1" after the point, so every fractional discount was stored as its
    // last digit — 14.1% became 1%, 12.8% became 8%.
    const match = description.match(/(\d+(?:\.\d+)?)\s*%\s*off/i);
    return match ? parseFloat(match[1]) : null;
  }

  if (type === "fixed") {
    const match = description.match(/£(\d+(?:\.\d{1,2})?)/);
    return match ? parseFloat(match[1]) : null;
  }

  return null;
}

/**
 * Extract minimum spend requirement from description
 */
export function extractMinSpend(description) {
  if (!description) return null;
  const match = description.match(
    /(?:min(?:imum)?\s*(?:spend|order)?\s*(?:of\s*)?|spend\s+(?:at\s+least\s+)?|orders?\s+(?:over|above|of)\s+|when\s+you\s+spend\s+|over\s+|on\s+)£(\d+(?:\.\d{1,2})?)/i
  );
  return match ? parseFloat(match[1]) : null;
}

const MONTHS = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

/**
 * Pull an expiry date out of description text. Deliberately conservative — a
 * wrong date silently deletes a working code, so anything ambiguous returns
 * null and the code just lives until the staleness prune catches it.
 *
 * @returns {string|null} ISO date (YYYY-MM-DD)
 */
export function extractExpiry(description, now = new Date()) {
  if (!description || typeof description !== "string") return null;
  const text = description.toLowerCase();

  // Only trust dates that are explicitly framed as an end date.
  const framed = /(?:expires?|expiry|ends?|valid\s+until|until|till|before)\s*:?\s*(.{0,24})/i.exec(text);
  if (!framed) return null;
  const tail = framed[1];

  // 31/12/2026, 31-12-26, 31.12.2026 — UK order (day first).
  const numeric = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/.exec(tail);
  if (numeric) {
    const day = parseInt(numeric[1], 10);
    const month = parseInt(numeric[2], 10) - 1;
    let year = parseInt(numeric[3], 10);
    if (year < 100) year += 2000;
    const d = new Date(Date.UTC(year, month, day));
    if (d.getUTCMonth() === month && d.getUTCDate() === day) return d.toISOString().slice(0, 10);
    return null;
  }

  // "31 December 2026" / "31st Dec" / "December 31"
  const named = /\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})\b(?:\s+(\d{4}))?/.exec(tail)
    || /\b([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:\s+(\d{4}))?/.exec(tail);
  if (named) {
    const monthFirst = isNaN(parseInt(named[1], 10));
    const day = parseInt(monthFirst ? named[2] : named[1], 10);
    const monthKey = (monthFirst ? named[1] : named[2]).slice(0, 3);
    if (!(monthKey in MONTHS)) return null;
    const month = MONTHS[monthKey];
    let year = named[3] ? parseInt(named[3], 10) : now.getUTCFullYear();
    // No year given and the date has already passed this year — assume next.
    if (!named[3]) {
      const candidate = new Date(Date.UTC(year, month, day));
      if (candidate.getTime() < now.getTime() - 86400000) year += 1;
    }
    const d = new Date(Date.UTC(year, month, day));
    if (d.getUTCMonth() === month && d.getUTCDate() === day) return d.toISOString().slice(0, 10);
  }

  return null;
}

/**
 * How long past its stated expiry a code is still kept. Retailers routinely
 * leave codes working after the advertised end date, and a source can list one
 * again with a new date. The userscript hides them meanwhile, unless they have
 * been seen working since.
 */
export const EXPIRY_GRACE_DAYS = 90;

/** True if the stated expiry has passed — the scraper itself does not act on it. */
export function isExpired(code, now = new Date()) {
  if (!code.expiry) return false;
  return code.expiry < now.toISOString().slice(0, 10);
}

/**
 * Drop only codes long past their expiry. Anything recently expired is kept,
 * because it may well still work.
 */
export function pruneExpiredCodes(stores, { now = new Date(), graceDays = EXPIRY_GRACE_DAYS } = {}) {
  const cutoff = new Date(now.getTime() - graceDays * 86400000).toISOString().slice(0, 10);
  let pruned = 0;
  for (const domain of Object.keys(stores)) {
    const before = stores[domain].codes.length;
    stores[domain].codes = stores[domain].codes.filter((c) => !c.expiry || c.expiry >= cutoff);
    pruned += before - stores[domain].codes.length;
    if (stores[domain].codes.length === 0) delete stores[domain];
  }
  return { stores, pruned };
}

/**
 * Guess coupon type from description text
 */
export function guessTypeFromDescription(desc) {
  if (!desc) return "unknown";
  const lower = desc.toLowerCase();
  if (/\d+%\s*off/.test(lower)) return "percentage";
  if (/£\d+/.test(lower)) return "fixed";
  if (/free\s+(delivery|shipping)/.test(lower)) return "free_shipping";
  if (/buy\s+\d+\s+get/.test(lower)) return "bogo";
  return "unknown";
}

/**
 * Generate a dedup key from code + store
 */
export function dedupKey(code, storeDomain) {
  return `${normalizeCode(code)}::${storeDomain.toLowerCase()}`;
}

/**
 * Re-clean a stored code in place. Codes written before the description and
 * value-extraction fixes landed keep their old dirty fields forever, because
 * mergeCodes only ever built those fields for *new* codes. This backfills them
 * on every run so the database converges on clean data.
 *
 * @returns {boolean} true if anything changed
 */
export function enrichCode(code) {
  let changed = false;

  const cleanedDesc = cleanDescription(code.description);
  if (cleanedDesc !== code.description) {
    code.description = cleanedDesc;
    changed = true;
  }

  if (!code.type || code.type === "unknown") {
    const inferred = guessTypeFromDescription(code.description);
    if (inferred !== code.type) {
      code.type = inferred;
      changed = true;
    }
  }

  if (code.value === null || code.value === undefined) {
    const value = extractValue(code.description, code.type);
    if (value !== null) {
      code.value = value;
      changed = true;
    }
  } else if (code.type === "percentage") {
    // Repair values stored by the old decimal-losing regex. The description is
    // what the user reads next to the figure, so it wins.
    const value = extractValue(code.description, code.type);
    if (value !== null && value !== code.value) {
      code.value = value;
      changed = true;
    }
  }

  if (code.minSpend === null || code.minSpend === undefined) {
    const minSpend = extractMinSpend(code.description) ?? extractMinSpend(code.terms);
    if (minSpend !== null) {
      code.minSpend = minSpend;
      changed = true;
    }
  }

  if (!code.expiry) {
    const expiry = extractExpiry(code.description);
    if (expiry) {
      code.expiry = expiry;
      changed = true;
    }
  }

  // A type we can't back with a number is worse than no type at all — the UI
  // renders "fixed" with a null value as a blank discount.
  if ((code.type === "percentage" || code.type === "fixed") && code.value === null) {
    code.type = "unknown";
    changed = true;
  }

  return changed;
}

/**
 * Merge new codes into existing store data. Returns updated stores object.
 * - Folds alias domains onto their canonical store
 * - Drops codes attributed to fabricated ("junk") domains
 * - Deduplicates by code+store
 * - Keeps highest successRate
 * - Updates lastSeen timestamp
 */
export function mergeCodes(existingStores, newEntries, options = {}) {
  const now = new Date().toISOString();
  // Injected rather than imported so normalizer stays free of file I/O and
  // deadcodes.js can import from here without a cycle.
  const isDead = options.isDeadCode || (() => false);
  let added = 0;
  let updated = 0;
  let skipped = 0;
  let blocked = 0;

  // Which scraper saw what, and when it last looked at each store. A code is
  // live while at least one scraper still listed it at its last look (see
  // markListed). Keyed by scraper (`via`), not source label: coupert and
  // coupert-www both label their codes "coupert" but check different pages.
  for (const { storeDomain, via, source } of options.checked || []) {
    const store = existingStores[canonicalDomain(storeDomain)];
    if (store) store.checked = { ...store.checked, [via || source]: now };
  }

  for (const entry of newEntries) {
    const domain = canonicalDomain(entry.storeDomain);
    if (!domain || isJunkDomain(domain)) {
      skipped++;
      continue;
    }

    // Reported as broken — do not resurrect it.
    if (isDead(entry.code, domain)) {
      blocked++;
      continue;
    }

    if (!existingStores[domain]) {
      existingStores[domain] = {
        name: displayName(domain, entry.storeName),
        category: entry.category || "general",
        codes: [],
      };
    }

    const store = existingStores[domain];
    store.name = displayName(domain, store.name);
    const seenKey = entry.via || entry.source || "unknown";
    store.checked = { ...store.checked, [seenKey]: now };
    const normalised = normalizeCode(entry.code);
    const existing = store.codes.find(
      (c) => normalizeCode(c.code) === normalised
    );

    if (existing) {
      // Update: keep higher successRate, refresh lastSeen
      if (entry.successRate !== undefined && entry.successRate > (existing.testResults?.worked || 0) / Math.max(existing.testResults?.total || 1, 1)) {
        existing.testResults = existing.testResults || { total: 0, worked: 0 };
        existing.testResults.worked = Math.round(entry.successRate * existing.testResults.total);
      }
      existing.lastSeen = now;
      existing.seenBy = { ...existing.seenBy, [seenKey]: now };
      // Codes stored before storedCode existed lost their hyphens. Take the
      // separators back from a source that still has them.
      if (existing.code === normalised && storedCode(entry.code) !== normalised) existing.code = storedCode(entry.code);
      if (entry.verified !== undefined) existing.verified = !!entry.verified;
      // Keep the most recent "seen working" timestamp across sources.
      if (entry.lastWorkedAt && (!existing.lastWorkedAt || entry.lastWorkedAt > existing.lastWorkedAt)) {
        existing.lastWorkedAt = entry.lastWorkedAt;
      }
      existing.expiry = laterExpiry(existing.expiry, entry.expiry);
      if (entry.source && !existing.sources?.includes(entry.source)) {
        existing.sources = [...(existing.sources || []), entry.source];
      }
      existing.description = betterDescription(existing, entry.description, domain, store.name);
      const terms = cleanDescription(entry.terms);
      if (terms) existing.terms = terms;
      enrichCode(existing);
      updated++;
    } else {
      const cleanedDesc = cleanDescription(entry.description);
      const terms = cleanDescription(entry.terms);
      const inferredType = entry.type !== "unknown" ? entry.type : guessTypeFromDescription(cleanedDesc);
      const created = {
        code: storedCode(entry.code),
        description: cleanedDesc || "",
        ...(terms ? { terms } : {}),
        type: inferredType,
        value: entry.value || extractValue(cleanedDesc, inferredType),
        minSpend: entry.minSpend || extractMinSpend(cleanedDesc),
        expiry: entry.expiry || null,
        source: entry.source || "unknown",
        sources: [entry.source || "unknown"],
        url: entry.url || "",
        addedAt: now,
        lastSeen: now,
        seenBy: { [seenKey]: now },
        testResults: { total: 0, worked: 0, lastTested: null },
        // Some sources say whether they have checked the code works.
        ...(entry.verified !== undefined ? { verified: !!entry.verified } : {}),
        ...(entry.lastWorkedAt ? { lastWorkedAt: entry.lastWorkedAt } : {}),
      };
      enrichCode(created);
      store.codes.push(created);
      added++;
    }
  }

  return { stores: existingStores, stats: { added, updated, skipped, blocked } };
}

/**
 * Bring an entire stores object up to current standards. Safe to run on every
 * scrape — it is idempotent.
 *
 * - Folds alias domains onto their canonical store, merging the code lists
 * - Drops stores on fabricated domains
 * - Replaces scraped-page-title names with real store names
 * - Re-cleans every code's description and backfills type/value/minSpend
 */
/**
 * A code found on this many different stores is a scraping artifact, not a
 * coupon.
 *
 * Several sources hunt for uppercase tokens inside anything whose class name
 * contains "deal"/"offer"/"voucher", which sweeps up related-store sidebars and
 * brand names. The fingerprint is unmistakable: "PBDPMR" was filed against
 * 2750 stores and "LOOKFANTASTIC" against 1339.
 *
 * Counted per code AND description, not per code alone. Generic codes are
 * real on many shops (on 2026-11-12 WELCOME10 was on 143, SAVE10 on 73), each
 * with its own wording, and a per-code cut deleted every copy. The junk is
 * one block repeated word for word: Coupert filed JESSICA, "Recently saved
 * £16.00", under 125 stores. Copies with no description are left alone, as
 * the scrapers that harvested bare tokens have been retired.
 */
export const MAX_STORES_PER_CODE = 8;

/**
 * Tokens the uppercase-word matchers pick up that are obviously not codes:
 * storage sizes, console names, bare units.
 */
const NOT_A_CODE = /^(\d+(GB|TB|MB|KG|ML|CM|MM|W|K)|PS\d|XBOX|HDMI|USB|LED|LCD|OLED|SIM|VAT|UK|EU|USA)$/i;

/** Drop a code+description repeated on implausibly many stores, plus obvious non-codes. */
export function dropCrossStoreNoise(stores, maxStores = MAX_STORES_PER_CODE) {
  const key = (c) => (c.description ? `${normalizeCode(c.code)}\u0000${c.description}` : null);
  const storeCount = new Map();
  for (const store of Object.values(stores)) {
    for (const c of store.codes || []) {
      const k = key(c);
      if (k) storeCount.set(k, (storeCount.get(k) || 0) + 1);
    }
  }

  const noisy = new Set();
  for (const [k, n] of storeCount) if (n >= maxStores) noisy.add(k);

  let removed = 0;
  for (const domain of Object.keys(stores)) {
    const before = (stores[domain].codes || []).length;
    stores[domain].codes = (stores[domain].codes || []).filter((c) =>
      !noisy.has(key(c)) && !NOT_A_CODE.test(normalizeCode(c.code)));
    removed += before - stores[domain].codes.length;
    if (stores[domain].codes.length === 0) delete stores[domain];
  }

  return { removed, distinctNoisy: noisy.size };
}

/**
 * Drop codes whose own description names a different retailer.
 *
 * Every aggregator pads a store's page with other shops' offers, labelled
 * "... at <Retailer>". The scrapers filter these out now, but codes collected
 * before that landed are still on file, so the cleanup runs over the whole
 * database on every scrape rather than only on new entries.
 */
export function dropMisattributed(stores) {
  let removed = 0;
  for (const domain of Object.keys(stores)) {
    const store = stores[domain];
    const before = (store.codes || []).length;
    store.codes = (store.codes || []).filter((c) =>
      belongsToStore(c.description, domain, store.name)
    );
    removed += before - store.codes.length;
    if (store.codes.length === 0) delete stores[domain];
  }
  return removed;
}

/**
 * Currencies that prove a code came from a store's non-UK site.
 *
 * Knoji is a US site, so its "UK" store pages are often the American ones:
 * 7 For All Mankind arrived as 44 codes reading "$15 off", none of which a
 * shopper can use at a British checkout.
 *
 * Every store is filtered except the game-key resellers in GLOBAL_STORES,
 * which genuinely quote dollars to UK buyers. The TLD cannot decide this:
 * B&Q trades on diy.com and Debenhams on debenhams.com, so a ".com means
 * global" rule would wave through exactly the US codes this removes.
 */
const FOREIGN_CURRENCY = /[$€]|\b(USD|EUR|Euros?|dollars?)\b/i;

export function dropForeignCurrency(stores) {
  let removed = 0;
  for (const domain of Object.keys(stores)) {
    if (GLOBAL_STORES.has(domain)) continue;
    const store = stores[domain];
    const before = (store.codes || []).length;
    store.codes = (store.codes || []).filter((c) => !FOREIGN_CURRENCY.test(c.description || ""));
    removed += before - store.codes.length;
  }
  return removed;
}

/**
 * Drop codes that only a retired scraper ever vouched for.
 *
 * Deleting a source used to leave its codes in place forever: nothing re-scrapes
 * them, so `lastSeen` freezes and they sit there looking merely stale. HotUKDeals
 * is the case in point, since it invented its store domains out of offer text.
 */
export function dropRetiredSources(stores) {
  let removed = 0;
  for (const domain of Object.keys(stores)) {
    const store = stores[domain];
    const before = (store.codes || []).length;
    store.codes = (store.codes || []).filter((c) => {
      const sources = c.sources?.length ? c.sources : [c.source];
      return sources.some((s) => ACTIVE_SOURCES.has(s));
    });
    removed += before - store.codes.length;
  }
  return removed;
}

export function sanitizeStores(stores) {
  const result = {};
  const stats = { merged: 0, droppedStores: 0, droppedCodes: 0, cleanedCodes: 0, renamed: 0 };

  for (const [rawDomain, store] of Object.entries(stores)) {
    const domain = canonicalDomain(rawDomain);

    if (isJunkDomain(domain)) {
      stats.droppedStores++;
      stats.droppedCodes += (store.codes || []).length;
      continue;
    }

    if (!result[domain]) {
      result[domain] = {
        name: displayName(domain, store.name),
        category: store.category || "general",
        codes: [],
      };
      if (result[domain].name !== store.name) stats.renamed++;
    } else {
      stats.merged++;
    }

    const target = result[domain];
    for (const [via, at] of Object.entries(store.checked || {})) {
      if (!target.checked?.[via] || at > target.checked[via]) target.checked = { ...target.checked, [via]: at };
    }
    for (const code of store.codes || []) {
      const normalised = normalizeCode(code.code);
      if (!normalised) {
        stats.droppedCodes++;
        continue;
      }

      const existing = target.codes.find((c) => normalizeCode(c.code) === normalised);
      if (existing) {
        // Same code arriving from both halves of a split store — keep the
        // richer record and union the source lists. One half often holds
        // scraped nav garbage while the other holds the real offer text, so
        // adopt the incoming description when ours cleans away to nothing,
        // then re-derive type/value from whichever text we ended up with.
        existing.description = betterDescription(existing, code.description, domain, target.name);
        if (!existing.terms && code.terms) existing.terms = code.terms;
        existing.sources = [...new Set([...(existing.sources || []), ...(code.sources || [])])];
        if (new Date(code.lastSeen || 0) > new Date(existing.lastSeen || 0)) {
          existing.lastSeen = code.lastSeen;
        }
        for (const [via, at] of Object.entries(code.seenBy || {})) {
          if (!existing.seenBy?.[via] || at > existing.seenBy[via]) existing.seenBy = { ...existing.seenBy, [via]: at };
        }
        existing.expiry = laterExpiry(existing.expiry, code.expiry);
        if (!existing.url && code.url) existing.url = code.url;
        enrichCode(existing);
        stats.droppedCodes++;
        continue;
      }

      code.code = storedCode(code.code);
      if (enrichCode(code)) stats.cleanedCodes++;
      target.codes.push(code);
    }
  }

  // Codes whose description names another retailer.
  stats.misattributed = dropMisattributed(result);

  // Dollar/euro codes on a UK store, i.e. a US page scraped as if it were ours.
  stats.foreignCurrency = dropForeignCurrency(result);

  // Codes left behind by a scraper that has since been deleted.
  stats.retiredSource = dropRetiredSources(result);

  // Strip sidebar/brand-name artifacts before dropping empty stores.
  const noise = dropCrossStoreNoise(result);
  stats.noiseRemoved = noise.removed;
  stats.noisyCodes = noise.distinctNoisy;

  // Drop stores left with nothing after cleaning.
  for (const domain of Object.keys(result)) {
    if (result[domain].codes.length === 0) {
      delete result[domain];
      stats.droppedStores++;
    }
  }

  return { stores: result, stats };
}

/**
 * Remove codes older than maxAgeDays that haven't been seen recently
 */
export function pruneStaleCodes(stores, maxAgeDays = 90, manualMaxAgeDays = 90) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - maxAgeDays);
  // Hand-added codes are never re-seen by a scraper, so the scraper cutoff
  // would delete them after 30 days.
  const manualCutoff = new Date();
  manualCutoff.setDate(manualCutoff.getDate() - manualMaxAgeDays);
  // A hand-added code with a known end date (a club's season codes) stays
  // until that date instead of the 90 days.
  const today = new Date().toISOString().slice(0, 10);
  let pruned = 0;

  for (const domain of Object.keys(stores)) {
    const before = stores[domain].codes.length;
    stores[domain].codes = stores[domain].codes.filter((c) => {
      const lastSeen = new Date(c.lastSeen || c.addedAt);
      const manualOnly = (c.sources || [c.source]).every((s) => s === "manual");
      if (manualOnly && c.expiry && c.expiry >= today) return true;
      return lastSeen > (manualOnly ? manualCutoff : cutoff);
    });
    pruned += before - stores[domain].codes.length;

    // Remove empty stores
    if (stores[domain].codes.length === 0) {
      delete stores[domain];
    }
  }

  return { stores, pruned };
}

/**
 * Set each code's `listedAt`: the newest time a scraper saw it on a look at
 * the store that it has not since contradicted. null when every scraper that
 * had the code has looked again and no longer lists it.
 *
 * This is what readers should judge liveness by, rather than lastSeen's age.
 * Each source works through its stores in turn, a few days per cycle, so a
 * code last seen four days ago on a store last checked four days ago is as
 * current as anything we know. Age alone hid most single-source codes.
 *
 * Codes from before seenBy existed get one entry per source at lastSeen.
 */
export function markListed(stores) {
  for (const store of Object.values(stores)) {
    const checked = store.checked || {};
    for (const c of store.codes || []) {
      if (!c.seenBy) c.seenBy = Object.fromEntries((c.sources || [c.source]).map((s) => [s, c.lastSeen]));
      let listedAt = null;
      const live = Object.keys(c.seenBy).some((via) => !RETIRED_SOURCES.has(via));
      for (const [via, at] of Object.entries(c.seenBy)) {
        if (live && RETIRED_SOURCES.has(via)) continue; // never looks again
        if (checked[via] && checked[via] > at) continue; // looked again, gone
        if (!listedAt || at > listedAt) listedAt = at;
      }
      c.listedAt = listedAt;
    }
  }
}

/**
 * Remove a single code from a store (or from all stores if storeDomain omitted).
 * Mutates `stores` in place. Deletes the store if its codes array becomes empty.
 *
 * @param {object} stores - The stores object from the database
 * @param {string} code - The code to remove (case-insensitive, spaces/hyphens ignored)
 * @param {string} [storeDomain] - Optional: only remove from this specific domain
 * @returns {{ stores: object, removed: number, matchedDomains: string[] }}
 */
export function removeCode(stores, code, storeDomain) {
  const target = normalizeCode(code);
  if (!target) return { stores, removed: 0, matchedDomains: [] };
  let removed = 0;
  const matchedDomains = [];
  for (const [domain, store] of Object.entries(stores)) {
    if (storeDomain && domain.toLowerCase() !== storeDomain.toLowerCase()) continue;
    const before = (store.codes || []).length;
    store.codes = (store.codes || []).filter(c => normalizeCode(c.code) !== target);
    const diff = before - store.codes.length;
    if (diff > 0) {
      removed += diff;
      matchedDomains.push(domain);
      if (store.codes.length === 0) delete stores[domain];
    }
  }
  return { stores, removed, matchedDomains };
}
