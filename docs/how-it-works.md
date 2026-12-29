# How UK Coupon Bot works

The technical side: the scrapers, the data files, and what the userscript does under the hood. For installing and using it, see the [README](../README.md).

## 🏗 Architecture

```
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│   GitHub Actions  │────▶│   JSON Database   │◀────│   Tampermonkey   │
│   (Daily Cron)    │     │  uk-coupons.json  │     │  (Browser Side)  │
└──────────────────┘     └──────────────────┘     └──────────────────┘
         │                        ▲                         │
         ▼                        │                         ▼
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│   Node.js Scraper │     │  GitHub REST API  │     │  Shows Codes +   │
│   HUKD + Voucher  │     │  Read/Write JSON  │     │  Auto-Fill       │
└──────────────────┘     └──────────────────┘     └──────────────────┘
```

## 🚀 Running it yourself

### 1. Run the Scraper Locally

```bash
cd scraper
npm install
npm test          # pipeline + userscript tests
cp .env.example .env
# Edit .env and add your GitHub token (optional for local runs)
node index.js
```

Without a GitHub token, the scraper runs in "dry run" mode and saves locally to `data/uk-coupons.json`.

Useful flags:

| Flag | Effect |
|---|---|
| `--source=savoo` | Run one source only |
| `--no-push` | Write everything locally, push nothing |
| `--emit=FILE` | Scrape only; write raw entries for a later merge (used by CI) |
| `--merge-dir=DIR` | Merge previously emitted entry files, no scraping (used by CI) |
| `--remove=CODE [--store=DOMAIN]` | Remove a code **and tombstone it** so it can't come back |
| `--force` | Override the "code count collapsed" save guard |

### 2. Set Up GitHub Actions (Automatic Daily Scraping)

1. Push this repo to GitHub
2. Go to repo Settings → Secrets and variables → Actions
3. The `GITHUB_TOKEN` is provided automatically by GitHub Actions
4. `scrape.yml` runs daily at 05:23 UTC. Coupert (07:30 and 19:30 UTC) and
   Wethrift (09:30 UTC) run on a self-hosted runner through their own
   workflows, as Cloudflare refuses GitHub's datacentre IPs

Each source runs as its own matrix job and uploads only its raw entries; a
single merge job combines them and commits once. A source that hangs or gets
Cloudflare-blocked fails on its own instead of taking the run with it, and
`index.js` refuses to save if the code count collapses.

To trigger manually: Actions tab → "Scrape UK Coupons" → "Run workflow"

## 📁 File Structure

```
uk-coupon-bot/
├── .github/workflows/
│   ├── scrape.yml                 # Daily cron job, one matrix job per source
│   ├── scrape-coupert.yml         # Coupert, self-hosted runner
│   └── scrape-wethrift.yml        # Wethrift, self-hosted runner
├── docs/
│   ├── how-it-works.md            # This file
│   └── chatgpt-action.yaml        # ChatGPT Custom GPT Action for the data
├── data/
│   ├── index.json                 # Store index (domain -> code count)
│   ├── stores/<domain>.json       # One file per store — what the script reads
│   ├── dead-codes.json            # Tombstones for reported-broken codes
│   └── uk-coupons.json            # Generated aggregate
├── scraper/
│   ├── index.js                   # Main scraper orchestrator
│   ├── sources/
│   │   ├── caramel.js             # Plain HTTP — Caramel API, carries lastWorkedAt
│   │   ├── coupert-www.js         # Plain HTTP — www.coupert.com store pages, dated 'saved' codes
│   │   ├── hukd.js                # Plain HTTP — HotUKDeals voucher pages, codes in the page data
│   │   ├── codes-co-uk.js         # Plain HTTP — codes.co.uk store pages, codes in Next flight data
│   │   ├── latestdeals.js         # Plain HTTP — LatestDeals retailer pages, codes in the query state
│   │   ├── couponio.js            # Plain HTTP — Couponio store pages, recently used codes only
│   │   ├── vouchercodes.js        # Plain HTTP — VoucherCodes store pages, codes in the Nuxt page data
│   │   ├── savoo.js               # Playwright scraper — best UK breadth
│   │   ├── knoji.js               # Playwright (headful) — densest per store
│   │   ├── wethrift.js            # Wethrift, self-hosted runner
│   │   └── coupert.js             # Playwright (headful) — self-hosted runner
│   ├── lib/
│   │   ├── stores.js              # Canonical domains, aliases, display names
│   │   ├── domain-corrections.json # Generated: wrong store key -> real domain
│   │   ├── attribution.js         # Rejects other retailers' offers
│   │   ├── deadcodes.js           # Tombstones for reported-broken codes
│   │   ├── shard.js               # Writes index.json + per-store files
│   │   ├── normalizer.js          # Code dedup + normalization
│   │   ├── playwright-base.js     # Shared browser logic
│   │   ├── github.js              # GitHub API writer
│   │   └── logger.js              # Scrape run logging
│   ├── scripts/
│   │   ├── test-userscript.mjs    # Browser tests for the userscript
│   │   └── test-pipeline.mjs      # Tests for tombstones, cleaning, sharding
│   ├── package.json
│   └── .env.example
├── tampermonkey/
│   └── UK Coupon Checker.user.js  # Browser userscript
└── README.md
```

## 🗂 Data Layout

The database is **sharded per store**. A single combined file is ~363 bytes per
code, so at 20k codes the userscript would pull ~7 MB from
`raw.githubusercontent.com` every 6 hours just to show a dozen codes.

```
data/
├── index.json          # { domain: codeCount } + alias table — ~22 B per store
├── stores/
│   ├── currys.co.uk.json
│   └── argos.co.uk.json # one file per store, ~1.5 KB average
├── dead-codes.json     # tombstones for reported-broken codes
└── uk-coupons.json     # generated aggregate, for humans and tooling
```

At 5,543 stores / 99,318 codes (December 2026) that's a **158 KB index** and
about 10 KB per store, against a **47 MB aggregate**.

The userscript fetches `index.json` (cached 1h), and only then the one store
file for the site you're on (cached 6h). Per-page cost stays flat however large
the database grows. Daily commits also stay small, because only the stores that
actually changed get rewritten.

`index.json` also carries the **alias table** (`asos.com` → `asos.co.uk`), so
the userscript doesn't keep a hand-synced copy. `scraper/lib/stores.js` is the
single source of truth; the index is generated from it.

## 🔗 Used By

Two things read `data/` straight from `raw.githubusercontent.com`, so check
both before renaming a field or moving a file.

- **The userscript** (`tampermonkey/`), as above.
- **Front Page**, my personal news and deals page (private repo, `~/frontpage`,
  code in `app/lib/coupons.php`). It shows codes under HotUKDeals deals and on
  its own Codes page.
  - Reads `index.json` (`stores` and `aliases`) once an hour, and every store
    file once a day (the shops current deals link to every 6 hours). Around
    4,500 requests a day.
  - From each code it uses `code`, `description`, `type`, `value`, `minSpend`,
    `expiry`, `listedAt` (falling back to `lastSeen`), `sources` and
    `testResults.worked`.
  - It keeps a code whose `listedAt` is in the last 10 days. `listedAt` is the
    newest look at the shop, by any scraper that had the code, that still
    listed it, and null once every one of them has looked again without it
    (`markListed()` in `lib/normalizer.js`). If the scrapers stop running,
    codes drop off Front Page within 10 days.
  - It keeps its own copy, so a GitHub outage only freezes its codes. The page
    keeps working.

## 🚫 Dead Codes

`data/dead-codes.json` is the memory that makes "don't use it again" work.

Without it the loop was self-defeating: removing a reported code did nothing,
because the next scrape found it at the same source and added it straight back.
Now `mergeCodes` refuses to re-add anything tombstoned.

- Keyed `STORE::CODE`, so a code dead at one store can still be live at another
  (use store `*` to block it everywhere).
- Tombstones expire after 180 days — codes do get reissued.
- Added by `--remove`, and by the `failed-code` GitHub issues the userscript
  opens when you thumbs-down a code.

## 📅 Expiry

Codes carry an `expiry` when a source states one. When sources disagree the
later date wins, as sites often extend a code. An expired code stays in the
data for 90 days, but the userscript hides it unless `lastWorkedAt` is after the
end date, in which case it is ranked last and tagged in red.

The userscript also hides any code whose `listedAt` is null, meaning every
source has looked again without finding it. Both kinds come back by themselves
if a source lists them again, and a code you gave a 👍 is never hidden.

## 🔧 Data Schema

Each code entry:

```json
{
  "code": "SAVE20NOW",
  "description": "20% off orders over £50",
  "terms": "Selected items only. One use per customer.",
  "type": "percentage",
  "value": 20,
  "minSpend": 50,
  "expiry": "2026-08-01",
  "source": "savoo",
  "sources": ["savoo", "knoji"],
  "url": "https://www.savoo.co.uk/amazon-discount-codes",
  "addedAt": "2026-07-13T12:00:00Z",
  "lastSeen": "2026-07-13T12:00:00Z",
  "testResults": {
    "total": 5,
    "worked": 3,
    "lastTested": "2026-07-12"
  }
}
```

## 🎯 Tampermonkey Features

- **Exact store matching** — the current hostname is resolved against the database
  by exact domain plus an explicit alias table, walking up subdomains so
  `checkout.currys.co.uk` finds `currys.co.uk`. There is no fuzzy fallback.
- **Badge** — code count in the bottom-right corner. Nothing is injected at all
  (no styles, no DOM) on sites that aren't in the database.
- **Code panel** — click the badge for every code with its discount, minimum
  spend, how recently a source listed it, and how many sources agree.
- **Copy + fill** — clicking a code copies it and fills the promo box *if* a
  high-confidence match is found. You press Apply, except on eBay (below).
- **eBay auto-apply** — on eBay checkout, a filled code is applied by pressing
  eBay's own Apply button, but only an enabled button inside the voucher box
  whose whole label is Apply or Redeem. Confirm and pay sits outside the box
  and can never match. eBay's reply is then read: "wrong code", invalid or
  expired votes the code down and reports it. "Can't be applied to some of
  your items" or "to your order", minimum spend and already used move it to
  Not for this basket, unreported. A security challenge means no vote and
  auto-apply pauses for 15 minutes.
- **⊘ Not for this basket** — a third button on every code, on any shop,
  moves it to its own section at the bottom without reporting it. Kept per
  eBay checkout `sessionid`, or per shop for 2 days elsewhere. The badge
  counts only codes still worth trying.
- **Test codes in basket** (Shopify stores only) — tries up to four codes
  against your basket through the store's own cart API, reads Shopify's
  `applicable` verdict and the new total, then clears the code again. Nothing
  on the page is clicked. Working codes get a 👍 and show their saving. Refuses
  to run on an empty basket or one that already has a discount applied, and
  stops at once if the store rate-limits attempts (Shopify allows about six).
- **👍 / 👎 per code** — thumbs-down hides the code on that store and files a
  `failed-code` GitHub issue, which the scraper reads on its next run and
  removes. With a token set (Tampermonkey menu: "Set GitHub token for
  reports", a fine-grained token with Issues read and write on this repo
  only) it files the issue itself. Without one it opens the prefilled issue
  for you to submit.
- **Request codes for this store** — on a site the database does not know,
  nothing is injected, but the Tampermonkey menu offers a prefilled
  `store-request` issue. The nightly scrape asks Caramel for that domain and
  closes the issue once the store has codes.
- **Follows Shopify checkouts** — when a store's checkout lives on `shop.app`
  or `checkout.shopify.com`, the panel resolves the store from the shop
  number in the checkout URL (a `shopify:<number>` alias in
  `HOSTNAME_ALIASES`, the number is the `id` in `https://<store>/meta.json`),
  or failing that from the checkout's own back-link to it, so the codes are still there at the promo box. The
  basket test stays on the store's own domain, where the cart API is.
- **Hide on this site** — persistent per-hostname, survives reloads.
- **Cached** — the database is fetched at most once every 6 hours.

### What v2 deliberately does not do

v1 tried to drive the whole checkout — find the promo box, find the Apply
button, click it, then read the page text to decide whether the code worked.
Each step was a guess, and a wrong guess could click "Place order". Removed in
v2: auto-apply, auto-try-all, page-text result detection, savings tracking, the
notification toast, panel dragging, and the in-page self-updater.

eBay is the one exception (v2.7.0): it is a single known checkout, so the
Apply button can be found exactly rather than guessed, and its replies are
read line by line, with anything unrecognised left alone.

## 📊 Sources

Codes in the database per source, December 2026 (a code listed by 2 sources counts for both):

| Source | Method | Codes held | Notes |
|--------|--------|-----------|-------|
| Coupert | Playwright (headful) + plain HTTP | 41,000+ | Self-hosted runner: Cloudflare refuses datacentre IPs. `coupert-www.js` reads the dated "saved" codes on www store pages |
| Knoji | Playwright (headful) | 29,000+ | Densest per store, codes in a `data-code` attribute |
| Wethrift | Self-hosted runner | 22,000+ | |
| Caramel | Plain HTTP | 15,000+ | Caramel API, carries `lastWorkedAt`. Also answers store requests |
| HotUKDeals | Plain HTTP | 7,000+ | Voucher pages, codes in the page data |
| codes.co.uk | Plain HTTP | new 2026-12-16 | ~11,200 stores, codes and expiry dates in the Next flight data |
| LatestDeals | Plain HTTP (NAS runner) | new 2026-12-16 | ~8,200 retailers, codes in the embedded query state. Codes older than 120 days dropped |
| Couponio | Plain HTTP (NAS runner) | new 2026-12-16 | ~6,000 stores, no dates, so only codes "last used" in the past 30 days |
| VoucherCodes | Plain HTTP (NAS runner) | new 2026-12-26 | ~1,400 stores, codes in the Nuxt page data. Per-user codes are never in the page, NHS and student ones are skipped |
| Savoo | Playwright | 4,000+ | Good UK breadth |
| manual | By hand | a few | Codes that worked at checkout, or a club's member codes |

**Retired sources:** the old HotUKDeals scraper (invented store domains out of offer
text, 4 usable entries in 18, replaced by `hukd.js`), MyVoucherCodes, NetVoucherCodes, Voucherbox, MoneySavingExpert (click-to-reveal: no
codes in the HTML),
Honey (bot protection), Vouchercloud (Cloudflare), GG.deals (Cloudflare, blocked everywhere since 2026-12-21), RetailMeNot, Wowcher

Codes are only kept for a store whose domain actually resolves, and non-sterling
codes are dropped except on the game-key resellers listed in `GLOBAL_STORES`,
which genuinely quote dollars to UK buyers.

## ⚠️ Notes

- Codes are scraped from public sources — no warranty on validity
- Some codes may be targeted/expired — thumbs them down to help clean up
- The scraper respects rate limits (1.5-2s between requests)
- Scraped codes no source has listed for 30 days are pruned. Codes added by
  hand (source `manual`) last 90 days, or until their `expiry` if one is set
- **Bot protection:** Coupert and Wethrift sit behind Cloudflare, which serves
  headless Chrome — old *or* new — an endless "Just a moment..." page. Both are
  scraped with a **headful** browser instead, which loads normally. CI has no
  display, so the workflow runs the scrape under `xvfb-run`.

  ```
  headless (default)   ->  challenged
  headless=new         ->  challenged
  headful              ->  loads normally
  ```

  Running a source locally works without `xvfb` — a browser window will open.
- **No API keys.** An earlier version routed Coupert and GG.deals through
  Firecrawl. That key expired, and because the GG.deals pre-fetch only logged
  the error and carried on, the scraper served a cache frozen since
  2026-07-13 while still refreshing each code's `lastSeen` — so long-dead codes
  looked current. The dependency is gone.
