/**
 * Coupert UK Scraper (headful Playwright)
 *
 * Coupert sits behind Cloudflare. Headless Chrome — old or new — is served
 * "Just a moment..." indefinitely, which is why the original Playwright
 * implementation silently returned nothing for months. A *headful* browser
 * loads the page normally, so the scrape runs under xvfb in CI.
 *
 * Firecrawl would also work, but the account's key is dead (HTTP 401 on every
 * request) and it costs a credit per page; a headful browser is free.
 *
 * Target: https://uk.coupert.com/promo-code/{slug}
 */
import { isValidCode, guessType, launchHeadfulBrowser } from "../lib/playwright-base.js";
import { canonicalDomain } from "../lib/stores.js";
import { selectSlice } from "./savoo.js";

const BASE_URL = "https://uk.coupert.com/promo-code";
/** Lists ~2,600 store pages (2026-09-28); the scraper used to visit 20. */
const DIRECTORY_URL = "https://uk.coupert.com/stores";
/**
 * Pause between stores. Since 2026-12-15 Coupert's Cloudflare blocks the home
 * IP for 30 minutes when it asks too fast, and the old 2s gap set that off in
 * almost every run (3,400 codes a run became 20 to 400).
 */
const GAP_MS = 5000;
/**
 * Directory stores per run, on the same rotating slice Savoo uses. At GAP_MS
 * this fits inside RUN_DEADLINE_MS, and two runs a day cover the whole
 * directory (~2,500 stores) in about three days.
 */
export const STORES_PER_RUN = 450;
/** The directory lists ~2,500 stores. Fewer links than this is a broken page. */
const MIN_DIRECTORY_LINKS = 500;
/** Stop starting new stores after this, so a slow night still gets committed. */
const RUN_DEADLINE_MS = 55 * 60 * 1000;
/**
 * This many challenged stores in a row is the 30 minute block (GAP_MS). It is
 * on the connection, so a fresh browser is refused too (16 of 16 tries on
 * 2026-12-26), and asking on regardless cost 39 stores each time.
 */
const BLOCKED_AFTER = 3;
/** How long to wait, from the first challenged store. Blocks last 30 minutes. */
const BLOCK_MS = 31 * 60 * 1000;
/**
 * Visitor tracking on Coupert's own host: up to 4 of the 5 or so requests each
 * store page makes there. The offers load without it.
 */
const TRACKING = /^https:\/\/uk\.coupert\.com\/(metricssem|api\/browser)\//;

/**
 * Stores scraped on every run, as Coupert URL slugs, ahead of the directory
 * slice. Gaming key resellers first — they rotate codes constantly and are
 * the ones other sources cover worst.
 */
export const STORES = [
  // Verified live against uk.coupert.com. Plausible-looking slugs that simply
  // have no page there (g2a, gamivo, fanatical, boots, asos, samsung...) are
  // deliberately absent: each missing slug costs ~12s of page load per run.
  // Gaming key resellers first — they rotate codes fastest and are the ones
  // other sources cover worst.
  "driffle-com", "eneba-com", "k4g-com", "kinguin-net",
  "cdkeys-uk", "allkeyshop", "electronic-first",
  // UK retail
  "argos", "currys", "very", "next", "john-lewis",
  "nike", "dunelm", "wickes", "halfords",
  "just-eat", "deliveroo", "dominos-pizza", "tui",
  // Live but absent from every directory page, so only reachable pinned.
  // Store request #2: orangecounty-cbd.com.
  "orange-county-cbd",
  // wmc.org.uk: never turned up in the data via the directory slice.
  "wales-millennium-centre",
];

/**
 * Slugs whose domain can't be derived mechanically.
 * Everything else goes through slugToDomain() below.
 */
const DOMAIN_MAP = {
  "amazon-co-uk": "amazon.co.uk",
  "ebay-co-uk": "ebay.co.uk",
  "cdkeys-uk": "loaded.com",
  "apple-uk": "apple.com",
  "b-and-q": "diy.com",
  "john-lewis": "john-lewis.co.uk",
  "sports-direct": "sports-direct.co.uk",
  "dominos-pizza": "dominos.co.uk",
  "just-eat": "just-eat.co.uk",
  "ao-com": "ao.com",
  "instant-gaming": "instant-gaming.com",
  "green-man-gaming": "greenmangaming.com",
  "hrk-game": "hrkgame.com",
  "allkeyshop": "allkeyshop.com",
  "electronic-first": "electronicfirst.com",
  "gamesplanet": "gamesplanet.com",
  "gamersgate": "gamersgate.com",
  "wingamestore": "wingamestore.com",
  "gameseal": "gameseal.com",
  "fanatical": "fanatical.com",
  "kinguin-net": "kinguin.net",
  "gamivo": "gamivo.com",
  "nuuvem": "nuuvem.com",
  "yuplay": "yuplay.com",
  "2game": "2game.com",
  "nike": "nike.com",
  "samsung": "samsung.co.uk",
  "asos": "asos.co.uk",
  "boohoo": "boohoo.co.uk",
  "shein": "shein.co.uk",
  "debenhams": "debenhams.com",
  "wayfair": "wayfair.co.uk",
};

/**
 * Derive a domain from a Coupert slug.
 *
 * The old version did `slug.replace(/-/g, "") + ".co.uk"`, which turned
 * "driffle-com" into "drifflecom.co.uk" — a store that doesn't exist and can
 * never match a real hostname. Trailing "-com" / "-co-uk" are TLD markers.
 */
export function slugToDomain(slug) {
  if (DOMAIN_MAP[slug]) return DOMAIN_MAP[slug];
  if (slug.includes(".")) return slug.toLowerCase(); // already a domain
  if (slug.endsWith("-co-uk")) return `${slug.slice(0, -6).replace(/-/g, "")}.co.uk`;
  if (slug.endsWith("-com")) return `${slug.slice(0, -4).replace(/-/g, "")}.com`;
  if (slug.endsWith("-net")) return `${slug.slice(0, -4).replace(/-/g, "")}.net`;
  if (slug.endsWith("-gg")) return `${slug.slice(0, -3).replace(/-/g, "")}.gg`;
  if (slug.endsWith("-uk")) return `${slug.slice(0, -3).replace(/-/g, "")}.co.uk`;
  return `${slug.replace(/-/g, "")}.co.uk`;
}

/**
 * Runs inside the page. Each store page's JSON-LD names the merchant as an
 * Organization with its real URL (`@graph[0].mainEntity`), which beats
 * guessing from the slug: only ~730 of the directory's 2,600 slugs carry a
 * TLD at all.
 *
 * @returns {{url: string, name: string}|null}
 */
export function collectMerchant() {
  let found = null;
  const walk = (o) => {
    if (found || !o || typeof o !== "object") return;
    if (o["@type"] === "Organization" && typeof o.url === "string" && !/coupert\.com/i.test(o.url)) {
      found = { url: o.url, name: typeof o.name === "string" ? o.name : "" };
      return;
    }
    Object.values(o).forEach(walk);
  };
  for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { walk(JSON.parse(s.textContent)); } catch { /* malformed block, try the next */ }
  }
  return found;
}

/**
 * Store domain for a slug: the hand-checked map first, then the merchant URL
 * from the page, then the slug guess.
 */
export function storeDomainFor(slug, merchantUrl) {
  if (DOMAIN_MAP[slug]) return DOMAIN_MAP[slug];
  try {
    if (merchantUrl) return canonicalDomain(new URL(merchantUrl).hostname);
  } catch { /* not a URL, fall through */ }
  return slugToDomain(slug);
}

function cleanStoreName(slug) {
  return slug
    .replace(/-(com|co-uk|uk|net|gg)$/, "")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}


/**
 * Extracted from each offer card in the page. Returned by the in-page
 * collector below and turned into database entries by normaliseOffers, which
 * is a pure function so it can be tested without a browser.
 *
 * @typedef {{code: string, title: string, percent: string|null, expired: boolean}} RawCard
 */

/**
 * Runs inside the page. Kept free of closures over Node scope so it can be
 * passed straight to page.evaluate().
 *
 * Cards under the "That You've Missed" heading are ones Coupert has marked
 * expired or invalid, so each card records which side of that heading it is
 * on. The "Alternatives" block at the foot of the page lists *other*
 * retailers' codes; those aren't .item-wrapper cards, so they never appear
 * here — worth knowing, because attributing them to this store would put
 * working codes on the wrong shop.
 */
export function collectCards() {
  const expiredHeading = Array.from(document.querySelectorAll("h2,h3"))
    .find((h) => /That You'?ve Missed/i.test(h.textContent || ""));

  return Array.from(document.querySelectorAll(".item-wrapper"))
    .map((card) => {
      const code = card.querySelector(".hiddenCode")?.textContent?.trim() || "";
      if (!code) return null; // a deal, not a code
      const title = card.querySelector(".coupon-title")?.textContent?.trim()
        || card.querySelector(".desc-text")?.textContent?.trim()
        || "";
      const percent = card.querySelector(".percent")?.textContent?.trim() || null;
      // DOCUMENT_POSITION_FOLLOWING (4) means the heading comes after the card,
      // i.e. the card is in the live section above it.
      const expired = expiredHeading
        ? !(card.compareDocumentPosition(expiredHeading) & 4)
        : false;
      return { code, title, percent, expired };
    })
    .filter(Boolean);
}

/**
 * Turn raw cards into database entries. Pure — no DOM, no network.
 *
 * @param {RawCard[]} cards
 * @param {{includeExpired?: boolean}} [options]
 */
export function normaliseOffers(cards, options = {}) {
  const { includeExpired = false } = options;
  const offers = [];
  const seen = new Set();

  for (const card of cards || []) {
    if (!card || !card.code) continue;
    if (card.expired && !includeExpired) continue;

    const code = String(card.code).trim();
    if (!isValidCode(code) || seen.has(code.toUpperCase())) continue;
    seen.add(code.toUpperCase());

    const description = (card.title || "").trim();
    let value = null;
    let type = "unknown";

    // The card's own discount badge, e.g. "10%".
    const badge = /^(\d{1,2}(?:\.\d+)?)\s*%$/.exec(card.percent || "");
    if (badge) {
      value = parseFloat(badge[1]);
      type = "percentage";
    } else {
      // No badge: fall back to the title. Coupert phrases these as "12%
      // Discount" or "10% Savings" as often as "10% off", and guessType only
      // recognises the last of those, so match the figure directly.
      const inline = /(\d{1,2}(?:\.\d+)?)\s*%/.exec(description);
      if (inline) {
        value = parseFloat(inline[1]);
        type = "percentage";
      } else {
        type = guessType(description);
      }
    }

    offers.push({ code, description, type, value, expired: !!card.expired });
  }

  return offers;
}

export async function scrape(stores = null) {
  const start = Date.now();
  const entries = [];
  // Stores whose page loaded, codes or not (see markListed).
  const checked = [];
  const errors = [];
  let storeList = stores || STORES;

  let browser;
  try {
    browser = await launchHeadfulBrowser();
  } catch (err) {
    const msg = `could not launch browser: ${err.message}`;
    console.log(`[Coupert] ${msg}`);
    return { entries, duration: Date.now() - start, errors: [msg] };
  }

  const context = await browser.newContext({
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "en-GB",
    viewport: { width: 1280, height: 800 },
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  await context.route(TRACKING, (route) => route.abort());

  /**
   * Cloudflare challenges the first request or two, then issues the context a
   * clearance cookie and lets the rest through. Failures are collected and
   * retried after a block has been waited out, or once at the end.
   */
  const failed = [];
  let blockedInARow = 0;
  let blockedSince = 0;

  /*
   * One page, reused for every store. Opening a fresh tab per store crashed
   * the browser partway through a 20-store run:
   *   "browserContext.newPage: Protocol error (Target.createTarget):
   *    Failed to open a new tab"
   */
  let page = null;
  async function getPage() {
    if (page && !page.isClosed()) return page;
    page = await context.newPage();
    return page;
  }

  async function scrapeStore(slug, isRetry) {
    const url = `${BASE_URL}/${slug}`;
    const began = Date.now();
    try {
      page = await getPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });

      /*
       * Cloudflare shows a "Just a moment..." interstitial that clears itself
       * after a few seconds and hands the context a clearance cookie, after
       * which the rest of the run sails through. Sit through it rather than
       * treating it as a failure — bailing early was throwing away the very
       * request that would have earned the clearance.
       */
      if (/just a moment/i.test(await page.title().catch(() => ""))) {
        await page.waitForFunction(
          () => !/just a moment/i.test(document.title),
          undefined, { timeout: 25000 }
        ).catch(() => {});
      }

      try {
        await page.waitForSelector(".item-wrapper", { timeout: 12000 });
      } catch {
        // No offer list. Either still challenged (retrying may help once
        // clearance lands) or the slug has no page at all (retrying wastes
        // 12s), which the title tells us apart.
        const title = await page.title().catch(() => "");
        if (!/just a moment/i.test(title)) {
          blockedInARow = 0;
          console.log(`[Coupert] ${slug}: no offers on page — skipping`);
          return;
        }
        throw new Error("Cloudflare challenge");
      }

      const cards = await page.evaluate(collectCards);
      const offers = normaliseOffers(cards);
      const merchant = await page.evaluate(collectMerchant).catch(() => null);
      const storeDomain = storeDomainFor(slug, merchant?.url);
      const storeName = merchant?.name || cleanStoreName(slug);
      checked.push(storeDomain);
      blockedInARow = 0;

      for (const offer of offers) {
        entries.push({
          code: offer.code,
          storeName,
          storeDomain,
          description: offer.description,
          type: offer.type,
          value: offer.value,
          source: "coupert",
          url,
        });
      }
      console.log(`[Coupert] ${slug}: ${offers.length} codes -> ${storeDomain}`);
    } catch (err) {
      const title = page ? await page.title().catch(() => "") : "";
      const reason = /just a moment/i.test(title) ? "Cloudflare challenge" : err.message.split("\n")[0];
      if (reason === "Cloudflare challenge" && !blockedInARow++) blockedSince = began;
      if (!isRetry) {
        failed.push(slug);
        console.log(`[Coupert] ${slug}: ${reason} — will retry`);
      } else {
        errors.push(`${slug}: ${reason}`);
        console.log(`[Coupert] ${slug}: ${reason} (retry failed)`);
      }
    } finally {
      // The page is shared, so don't close it — but a crashed page must be
      // replaced or every subsequent store fails with the same error.
      if (page && page.isClosed()) page = null;
    }
  }

  /*
   * Cloudflare accepts a residential IP but rejects GitHub's datacentre
   * ranges outright — every store is challenged and every retry fails. Rather
   * than spend five minutes proving that on each run, bail once enough stores
   * in a row have failed with nothing succeeding. The threshold allows for the
   * first couple of requests being challenged before clearance is granted.
   */
  const ABORT_AFTER_CONSECUTIVE_FAILURES = 4;
  let consecutiveFailures = 0;
  let anySuccess = false;

  /*
   * The directory page also sits behind Cloudflare, so it gets the same wait
   * for the interstitial. If it can't be read the run falls back to the
   * pinned stores alone, which is what every run did before.
   */
  if (!stores) {
    try {
      page = await getPage();
      // The first request in a fresh context is challenged and stays that way
      // on that page, but earns the cookie that lets the next one through,
      // the same reason stores are retried at the end. So load it up to three
      // times rather than once.
      for (let attempt = 1; attempt <= 3; attempt++) {
        await page.goto(DIRECTORY_URL, { waitUntil: "domcontentloaded", timeout: 45000 });
        // A count, not just any link: on 2026-12-29 the page came back with
        // none beyond the pinned stores, and the run checked only those.
        const listed = await page.waitForFunction(
          (min) => document.querySelectorAll('a[href*="/promo-code/"]').length >= min,
          MIN_DIRECTORY_LINKS, { timeout: 20000 }).catch(() => null);
        if (listed) break;
        if (attempt === 3) throw new Error(`still "${await page.title().catch(() => "")}" after 3 loads`);
      }
      const slugs = await page.$$eval('a[href*="/promo-code/"]', (as) =>
        as.map((a) => /\/promo-code\/([a-z0-9-]+)\/?$/.exec(new URL(a.href).pathname)?.[1]).filter(Boolean));
      const rest = [...new Set(slugs)].filter((s) => !STORES.includes(s)).sort();
      console.log(`[Coupert] Directory lists ${rest.length} stores beyond the ${STORES.length} pinned`);
      anySuccess = true; // Cloudflare let the directory through
      // The slice moves every run. GitHub starts both daily runs hours late, so
      // going by the clock gave them the same slice. Off GitHub, every 12 hours.
      const turn = Number(process.env.GITHUB_RUN_NUMBER) || Math.floor(Date.now() / 43200000);
      storeList = [...STORES, ...selectSlice(rest, STORES_PER_RUN, turn)];
    } catch (err) {
      // ::warning:: shows on the run's page, as the job itself stays green.
      const msg = `directory unavailable (${err.message.split("\n")[0]}), pinned stores only`;
      console.log(`::warning::[Coupert] ${msg}`);
      errors.push(msg);
    }
  }
  console.log(`[Coupert] Scraping ${storeList.length} stores (headful Playwright)…`);

  storeList = [...storeList]; // missed stores are put back in below
  for (let i = 0; i < storeList.length; i++) {
    const slug = storeList[i];
    // Leaves about 10s for each store still to be retried.
    if (Date.now() - start > RUN_DEADLINE_MS - failed.length * 10000) {
      console.log(`[Coupert] Deadline reached — stopping with ${storeList.length - i} stores unvisited`);
      break;
    }
    const before = entries.length;
    await scrapeStore(slug, false);
    await new Promise((r) => setTimeout(r, GAP_MS));
    if (entries.length > before) {
      anySuccess = true;
      consecutiveFailures = 0;
    } else {
      consecutiveFailures++;
    }
    if (!anySuccess && consecutiveFailures >= ABORT_AFTER_CONSECUTIVE_FAILURES) {
      const msg = `blocked after ${consecutiveFailures} consecutive failures — this IP is refused by Cloudflare`;
      console.log(`[Coupert] ${msg}`);
      errors.push(msg);
      failed.length = 0; // retrying would be equally pointless
      break;
    }
    if (anySuccess && blockedInARow >= BLOCKED_AFTER) {
      const until = blockedSince + BLOCK_MS;
      if (until > start + RUN_DEADLINE_MS) {
        console.log(`::warning::[Coupert] blocked with no time to wait it out — stopping with ${storeList.length - i - 1 + failed.length} stores unvisited`);
        failed.length = 0;
        break;
      }
      console.log(`[Coupert] Blocked — waiting ${Math.ceil((until - Date.now()) / 60000)} min, then retrying ${failed.length} store(s)`);
      await new Promise((r) => setTimeout(r, until - Date.now()));
      blockedInARow = 0;
      storeList.splice(i + 1, 0, ...failed.splice(0));
    }
  }

  if (failed.length) {
    console.log(`[Coupert] Retrying ${failed.length} store(s) now clearance is established…`);
    for (const slug of failed) {
      if (Date.now() - start > RUN_DEADLINE_MS) break;
      await scrapeStore(slug, true);
      await new Promise((r) => setTimeout(r, GAP_MS));
    }
  }

  if (page && !page.isClosed()) await page.close().catch(() => {});
  await context.close().catch(() => {});
  await browser.close().catch(() => {});

  const duration = Date.now() - start;
  console.log(`[Coupert] Found ${entries.length} codes (${errors.length} errors) in ${duration}ms`);
  return { entries, checked, duration, errors };
}
