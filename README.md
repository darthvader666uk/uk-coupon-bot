# 🎟 UK Coupon Bot

Discount codes for about 5,500 UK shops, shown right there on the shop's own page when you get to checkout.

SO this is how it works: a bot collects UK discount codes several times a day from 10 coupon sites (Coupert, Knoji, Wethrift, Caramel, HotUKDeals, Savoo, codes.co.uk, LatestDeals, Couponio and VoucherCodes) and keeps them all in this repo as public files. A small browser script then checks which shop you're on and shows you that shop's codes. No sign up, no account, no affiliate links, and it's free.

## Installing it:

1. Install [Tampermonkey](https://www.tampermonkey.net/) in your browser (Chrome, Edge and Firefox all work)
2. Click this link: **[Install UK Coupon Checker](https://raw.githubusercontent.com/darthvader666uk/uk-coupon-bot/main/tampermonkey/UK%20Coupon%20Checker.user.js)**
3. Tampermonkey opens an install page, press Install

That's it. Updates come through by themselves (Tampermonkey checks for new versions every so often). If you want the latest straight away, just click the install link again.

## Using it:

Go to a shop you're buying from. If there are codes for it, a round badge pops up in the bottom right corner with the number of codes. Click it to open the list.

1. Click a code. It's copied, and IF the script can find the discount box on the page it fills it in for you
2. Press the shop's Apply button
3. Tell it how it went (buttons on the right of each code):
   - 👍 it worked
   - ⊘ not for this basket (more on that below)
   - 👎 it doesn't work at all

The list puts the most likely codes first: the ones you have marked as working, then the ones a coupon site listed most recently, then the ones more than 1 site agrees on.

## Not for this basket:

Loads of codes are real but only work on certain things (a minimum spend, 1 category, members only). Those aren't dead, they just don't fit what's in your basket right now.

So ⊘ moves the code down into its own "Not for this basket" section at the bottom. It stays there for you to try another day, and nobody else is affected. 👎 is for codes that don't work at all, and it reports them so they get removed for everyone.

## eBay:

On eBay checkout it goes a step further. Click a code and it fills the voucher box, presses Apply for you and reads what eBay says back:

- "Looks like that's the wrong code" → voted down and reported
- "Can't be applied to some of your items" (or "to your order") → moved to Not for this basket
- eBay accepts it → marked as working
- eBay asks for a security check → nothing is voted, and it stops pressing Apply for 15 minutes (complete the check and press Apply yourself)

It ONLY ever presses the Apply button inside the voucher box, never Confirm and pay. Try codes one at a time with a bit of a gap, eBay doesn't like lots of codes in a row.

## Shopify shops:

Lots of smaller UK shops run on Shopify. On those you get a Test codes in basket button at the bottom of the list. It tries up to 4 codes against your basket through the shop's own system, tells you which work and how much each saves, then takes them back off. Nothing on the page gets clicked.

Your basket needs something in it, and it won't touch a basket that already has a discount on. Shopify only allows a few tries every few minutes, so if it says wait, give it a bit.

It also follows you onto Shop Pay checkouts (the shop.app pages), so the codes are still there when you get to pay.

## Codes not showing?

- **No badge at all:** the shop isn't in the list yet. Open the Tampermonkey menu on that site and press Request codes for this store. It opens a GitHub issue, and the next run looks for codes for that shop.
- **Badge, but no box filled:** the script only fills the box when it's sure it's the discount box (not the postcode box!). The code is still copied, so just paste it in.
- **Don't want it on a site:** press Hide on (the site) at the bottom of the list.

## Fair warning:

These codes come from coupon sites, and almost none of them have been tested by anyone. Plenty will be expired or only for certain items, which is exactly why the 👎 and ⊘ buttons are there. Codes are hidden once no coupon site lists them anymore, or once they pass their end date (unless someone has seen it work since).

## Reporting codes that don't work:

Pressing 👎 opens a ready-filled GitHub issue for you to submit (you need a GitHub account). The next run removes the code and closes the issue.

IF you report a lot, you can skip that step: make a fine-grained GitHub token with only Issues (read and write) on this repo, then in the Tampermonkey menu press Set GitHub token for reports. 👎 then files the report straight away. This bit only works for the repo owner, GitHub does not let fine-grained tokens write to someone else's repo. Everyone else, stick with the ready-filled issue.

## Privacy:

The panel only shows up on shops it has codes for. On every other site it checks the shop list (downloaded once an hour) and does nothing else.

- It doesn't track you, and there are no affiliate or tracking links
- Your votes and hidden sites stay in your browser
- The only things that leave your browser are the code files it downloads from GitHub, the shop's icon (from Google's favicon service), and any report you choose to send

## Using the codes yourself:

Everything is public JSON, so you can use it in your own app, a spreadsheet or a ChatGPT bot.

- Shop list: https://cdn.jsdelivr.net/gh/darthvader666uk/uk-coupon-bot@main/data/index.json
- One shop: https://cdn.jsdelivr.net/gh/darthvader666uk/uk-coupon-bot@main/data/stores/boots.co.uk.json

`index.json` has `stores` (shop → number of codes) and `aliases` (other domains → the main one, e.g. boots.com → boots.co.uk). Each shop file has a `codes` list with `code`, `description`, `type`, `value`, `minSpend`, `expiry`, `sources` and `lastSeen`. A shop that isn't in the list is a 404.

Old codes stay in the files for a while, so filter them or you'll get loads of dead ones. This is what works well:

1. `lastSeen` in the last 4 days
2. `expiry` empty or in the future
3. `value` set
4. Codes with 2 or more `sources` first

jsDelivr can be up to 12 hours behind the bot (it sends proper JSON, raw GitHub sends text). For ChatGPT, [docs/chatgpt-action.yaml](docs/chatgpt-action.yaml) is a ready-made Custom GPT Action, with the setup steps at the top of the file.

## How it all works:

The scrapers, the data layout, the dead-code list and running it all yourself are in [docs/how-it-works.md](docs/how-it-works.md).

## Helping out:

The easiest help is just using it and pressing 👎 / 👍 honestly. Requesting shops helps too. Pull requests for new sources or fixes are welcome, run `npm test` in `scraper/` first (it runs the pipeline and userscript tests).

## License:

MIT, do what you want with it.

<a href="https://www.buymeacoffee.com/darthvader666uk" target="_blank"><img src="https://cdn.buymeacoffee.com/buttons/default-orange.png" alt="Buy Me A Coffee" style="height: 51px !important;width: 217px !important;" ></a>
