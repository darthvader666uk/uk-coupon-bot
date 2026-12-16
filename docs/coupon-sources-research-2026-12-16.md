# New coupon sources: research brief, 2026-12-16

Follow-up to [coupon-sources-research-2026-09-16.md](coupon-sources-research-2026-09-16.md).
All probes were plain `curl` GETs with a desktop Chrome UA from deathstar (home IP), a
handful per site. Codes quoted below were seen in the live HTML on 2026-12-16.

## Headline

The "click-to-reveal, no code in the HTML" verdict in `how-it-works.md` was wrong for
three retired sources. Their codes sit in framework state embedded in the page (Next.js
flight data, Nuxt data, TanStack dehydrated state). The button only shows the last few
characters, which is why they looked hidden.

## Strong: full codes over plain HTTP, no bot wall

| Site | Stores | Where the code is | Example (Currys / Boots) |
|---|---|---|---|
| codes.co.uk (was retired) | ~11,200 (`sitemap-stores.xml`) | Next flight data `self.__next_f`, escaped JSON `\"discount_code\":\"...\"`, with `expiration_date`, `start_date` | 61 code fields on `/currys`: `GAMING100`, `ALLLOGI20OFF`, `DJI30` |
| LatestDeals (was retired) | ~8,200 (`assets.latestdeals.co.uk/sitemaps/sitemap-index.xml`) | TanStack dehydrated state, JS literal `,code:"..."` with `type:"voucher"`. URL is `/retailers/<domain>` | 26 on Currys: `CURRYS6`, `DYSON125`, `BOSCHAIRFRYER30` |
| Couponio.uk | ~6,100 (8 `uk-stores-N.xml` files in `couponio.uk/sitemap.xml`) | Plain `data-coupon-code="..."` attributes | 115 on `/store/boots.com`: `BABY15`, `AVEENOHAIR25`. Check the page does not mix in similar-store codes |
| VoucherCodes (was retired) | ~1,500 (`sitemap-merchant-<letter>.xml`) | `<script id="__NUXT_DATA__">` devalue array, field `voucherCode`. About half are `null` with a per-user `uniqueCodeToken` (not leakable) | `MDAMULTI10`, `LKA10R` |
| CouponFollow | ~350 `.uk` plus global `.com` stores (`cf-sites.xml.gz`) | Astro island `props`, `"code":[0,"<base64>"]`: base64 of comma-separated ints XORed with a key from the site's `encryption.*.js` (`ffGndlgFCNFyjAx` today, can rotate). Also `isVerified`, `expiresOn`, `lastSuccessDate` | `LKA5`, `LEGO3for2`, `VISION150OFF` |
| Discoup UK | 767 (`discoup.com/uk/sitemap-programs-auto.xml`) | One extra GET per offer: `/uk/api/offers/popup-<uuid>` returns the code. ~24 requests a store, keep to ~1/s | `LKA5`, `SAM50`, `TRADETV100` |

Overlap: all of these show the same big Currys codes Coupert already has (`LKA5`,
`MDAMULTI10`, `GAMING100`), so the gain is new merchants and freshness, not new codes on
stores we already cover. Expiry was not checked on any site: filter on
`expiration_date` / `expiresOn` when ingesting.

## Affiliate network feeds (first-party, need a publisher account)

| Network | Endpoint | Cost | Catch |
|---|---|---|---|
| Awin | `POST api.awin.com/publisher/{id}/promotions`, filter `regionCodes:["GB"]`, `updatedSince` | £5 refundable deposit | `voucher.code` is `null` until joined to that advertiser. `membership:notJoined` still lists which ones have codes |
| Tradedoubler | `GET api.tradedoubler.com/1.0/vouchers.json?token=` | Free | Unknown whether non-joined programmes are returned |
| Rakuten Advertising | `GET api.rakutenmarketing.com/coupon/1.0`, UK network id 3 | Free | XML, 500 per call |
| Webgains | Platform API, OAuth personal token | Free | Endpoint path not confirmed |

Docs only, nothing tested (all need an account).

## Maybe

- HotUKDeals RSS `hotukdeals.com/rss/vouchers`: 30 items, 7 had a regex-able code. Overlaps `hukd.js`, only useful as a cheap poll between runs.
- Voucherbox: JS calls `/ajax/get-vouchercode/<id>`, returned 404 to curl. A browser network capture would settle it.
- Picodi UK: last 3 chars in HTML, probably has a Discoup-style popup endpoint.
- SimplyCodes: extension endpoint `api.simplycodes.com/v2/promotion/mdp/codes/reseller-grouped?slug=` is behind Cloudflare. US-heavy. Not pushed past the block.
- LinkMyDeals: free plan (25 calls a day), JSON, UK share unknown.
- Telegram `t.me/s/freeukdeals`: open, but Amazon seller one-off codes only.

## Dead ends

- Cloudflare / 403 to curl: dealspotr, couponbirds, dontpayfull, simplycodes.com pages, promopro, worthepenny, promocodie, hotdeals, myfavouritevouchercodes, tenereteam, netvouchercodes, Groupon.
- No codes without login: Student Beans, UNiDAYS, Blue Light Card, Health Service Discounts, TOTUM, MyVoucherCodes (client-side Hawk widget), Cuponation UK.
- Extension backends: Pouch (hosts no longer resolve), Rakuten/Karma/Capital One Shopping/Honey (no code endpoint).
- Social: Facebook Ad Library (JS challenge), Bluesky search (now 403), Mastodon (spam only).
- Reddit (r/CouponFinder, r/UKFrugal, code subs): referral spam and astroturfing (Couponly again). One useful signal: extensions are seen as US-only and useless in the UK.

## Suggested order

1. `codes.co.uk`: biggest store list, plain HTTP, has expiry dates. One regex.
2. LatestDeals and Couponio: same shape, one regex each.
3. VoucherCodes: needs a small devalue resolver, half the codes.
4. Awin publisher account (£5), the only first-party feed.
5. CouponFollow and Discoup if the first four leave gaps.
