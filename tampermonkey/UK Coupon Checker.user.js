// ==UserScript==
// @name         UK Coupon Checker
// @namespace    https://github.com/darthvader666uk/uk-coupon-bot
// @version      2.9.0
// @description  Shows available UK coupon codes for the current store. Copies a code and fills the promo box for you — you press Apply (on eBay it presses Apply and reads the answer).
// @updateURL    https://raw.githubusercontent.com/darthvader666uk/uk-coupon-bot/main/tampermonkey/UK%20Coupon%20Checker.user.js
// @downloadURL  https://raw.githubusercontent.com/darthvader666uk/uk-coupon-bot/main/tampermonkey/UK%20Coupon%20Checker.user.js
// @match        https://*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      raw.githubusercontent.com
// @connect      api.github.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * Design notes (v2 rewrite)
 * ────────────────────────
 * v1 tried to automate the whole checkout: find the promo box, find the Apply
 * button, click it, then read the page to decide whether the code worked. Every
 * one of those steps was a guess, and the failure mode of a wrong guess is
 * clicking "Place order". v2 does the part that can be done reliably — tell you
 * which codes exist, copy one, and fill the box — and leaves the click to you.
 *
 * Deliberately removed: auto-apply, auto-try-all, page-text result detection,
 * savings tracking, the notification toast, panel dragging, and the in-page
 * self-updater. None of them worked; several were unreachable code.
 *
 * Store matching is exact (plus the alias table shipped in index.json). v1 fell
 * back to substring matching, so store key "very.co.uk" matched delivery.com.
 *
 * Data is sharded: index.json holds domain -> code count plus aliases, and each
 * store has its own file. Only the store for the current site is fetched.
 */

(function () {
  "use strict";

  // ─── CONFIG ──────────────────────────────────────────────────────────────
  const DATA_BASE = "https://raw.githubusercontent.com/darthvader666uk/uk-coupon-bot/main/data";
  const INDEX_URL = `${DATA_BASE}/index.json`;
  const STORE_URL = (domain) => `${DATA_BASE}/stores/${encodeURIComponent(domain)}.json`;
  const REPO = "darthvader666uk/uk-coupon-bot";
  /*
   * One hour, not a day. The index holds the store keys, so a stale one hides
   * any store whose key has changed since it was cached — and it hides it
   * completely, because an unresolved host renders no panel and therefore no
   * refresh button to recover with. A repair of 279 store domains on
   * 2026-09-10 would have been invisible for 24 hours. The file is 27 KB, so
   * bounding that at an hour costs nothing worth counting.
   */
  const INDEX_TTL_MS = 60 * 60 * 1000;
  const STORE_TTL_MS = 6 * 60 * 60 * 1000;
  const INDEX_KEY = "ukcp_index";
  const INDEX_TIME_KEY = "ukcp_index_time";
  const STORE_KEY = (domain) => `ukcp_store_${domain}`;
  const STORE_TIME_KEY = (domain) => `ukcp_store_time_${domain}`;
  const STALE_AFTER_DAYS = 21;
  const HIDDEN_SITES_KEY = "ukcp_hidden_sites";
  const VOTES_KEY = "ukcp_votes";
  // A fine-grained GitHub token (Issues: read and write, this repo only), set
  // from the Tampermonkey menu. With it a thumbs-down files the report itself.
  const TOKEN_KEY = "ukcp_github_token";
  // `domain::CODE` -> ISO time, so toggling a vote can't file the same report twice.
  const REPORTED_KEY = "ukcp_reported";
  // Basket results (state.tested) saved per eBay checkout, keyed by the
  // `sessionid` in pay.ebay.co.uk's URL: a reload keeps them, a new checkout
  // (a changed basket) starts fresh. Other shops have no basket id in the URL,
  // so theirs are kept per shop. Kept 2 days.
  const TESTED_KEY = "ukcp_tested";
  const TESTED_TTL_MS = 2 * 86400000;

  // ─── SMALL HELPERS ───────────────────────────────────────────────────────
  const log = (...args) => console.log("[UK Coupon Checker]", ...args);

  function currentHost() {
    return location.hostname.toLowerCase().replace(/^www\./, "");
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str == null ? "" : String(str);
    // innerHTML escapes & < > only, and this also goes into title="…".
    return div.innerHTML.replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function daysAgo(dateString) {
    if (!dateString) return null;
    const d = new Date(dateString);
    if (isNaN(d.getTime())) return null;
    const days = Math.floor((Date.now() - d.getTime()) / 86400000);
    if (days < 1) return "today";
    if (days === 1) return "yesterday";
    if (days < 30) return `${days}d ago`;
    return `${Math.floor(days / 30)}mo ago`;
  }

  function discountLabel(code) {
    if (code.type === "percentage" && code.value != null) return `${code.value}% off`;
    if (code.type === "fixed" && code.value != null) return `£${code.value} off`;
    if (code.type === "free_shipping") return "Free delivery";
    if (code.type === "bogo") return "BOGO";
    return null;
  }

  // ─── PERSISTED STATE ─────────────────────────────────────────────────────
  function basketKey() {
    const sid = new URLSearchParams(location.search).get("sessionid");
    return state.domain === "ebay.co.uk" && sid ? `ebay:${sid}` : `shop:${state.domain}`;
  }

  function loadTested() {
    const key = basketKey();
    return (key && readObject(TESTED_KEY)[key]?.codes) || {};
  }

  function saveTested() {
    const key = basketKey();
    if (!key) return;
    const all = readObject(TESTED_KEY);
    for (const k of Object.keys(all)) if (Date.now() - all[k].savedAt > TESTED_TTL_MS) delete all[k];
    all[key] = { savedAt: Date.now(), codes: state.tested };
    GM_setValue(TESTED_KEY, all);
  }

  function readObject(key) {
    const raw = GM_getValue(key, null);
    if (!raw) return {};
    if (typeof raw === "object") return raw;
    try {
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }

  function isSiteHidden(host) {
    return readObject(HIDDEN_SITES_KEY)[host] === true;
  }

  function setSiteHidden(host, hidden) {
    const sites = readObject(HIDDEN_SITES_KEY);
    if (hidden) sites[host] = true;
    else delete sites[host];
    GM_setValue(HIDDEN_SITES_KEY, sites);
  }

  /** Votes are keyed `domain::CODE` -> "up" | "down". */
  function getVote(domain, code) {
    return readObject(VOTES_KEY)[`${domain}::${code}`] || null;
  }

  function setVote(domain, code, vote) {
    const votes = readObject(VOTES_KEY);
    const key = `${domain}::${code}`;
    if (vote) votes[key] = vote;
    else delete votes[key];
    GM_setValue(VOTES_KEY, votes);
  }

  // ─── STORE MATCHING ──────────────────────────────────────────────────────
  /**
   * Resolve the current hostname to a store key, walking up the subdomain
   * chain so checkout.currys.co.uk finds currys.co.uk.
   *
   * Exact matches and the index's alias table only — no substring fallback.
   * The aliases are shipped in index.json rather than copied into this file;
   * a second hand-synced table was a standing source of "why isn't this store
   * matching" bugs.
   */
  function resolveDomain(host, indexStores, aliases) {
    const parts = host.split(".");
    for (let i = 0; i < parts.length - 1; i++) {
      const candidate = parts.slice(i).join(".");
      const mapped = aliases[candidate];
      if (mapped && indexStores[mapped]) return mapped;
      if (indexStores[candidate]) return candidate;
    }
    return null;
  }

  /**
   * Shopify can move a store's checkout off its own domain: shop.app for Shop
   * Pay, checkout.shopify.com for older setups. The hostname then says nothing
   * about the store, but the checkout app links back to it in the header —
   * `a#cart-link` points at `https://<store>/cart` and the logo link at the
   * store root. Resolve those instead. Only on these hosts: reading anchors on
   * every unknown page would be both a cost and a false-positive risk.
   */
  const HOSTED_CHECKOUT_HOSTS = /(^|\.)(shop\.app|checkout\.shopify\.com)$/;

  /** Store hostnames a hosted checkout links back to, most reliable first. */
  function hostedCheckoutLinks(host) {
    if (!HOSTED_CHECKOUT_HOSTS.test(host)) return [];
    const anchors = [
      document.querySelector("a#cart-link[href]"),
      ...document.querySelectorAll("header a[href], [role='banner'] a[href]"),
    ];
    const hosts = [];
    for (const a of anchors) {
      if (!a) continue;
      let linked;
      try { linked = new URL(a.href).hostname.toLowerCase().replace(/^www\./, ""); } catch { continue; }
      if (!linked || linked === host || HOSTED_CHECKOUT_HOSTS.test(linked) || /shopify/.test(linked)) continue;
      if (!hosts.includes(linked)) hosts.push(linked);
    }
    return hosts;
  }

  function hostedCheckoutStore(host, indexStores, aliases) {
    // The shop's number in the path (shop.app/checkout/<n>/…, or
    // checkout.shopify.com/<n>/checkouts/…) is the surest key: the Shop Pay
    // page doesn't always link back to the store.
    const shopNumber = HOSTED_CHECKOUT_HOSTS.test(host) && /^\/(?:checkout\/)?(\d{6,})\//.exec(location.pathname)?.[1];
    const byNumber = shopNumber && aliases[`shopify:${shopNumber}`];
    if (byNumber && indexStores[byNumber]) return byNumber;
    for (const linked of hostedCheckoutLinks(host)) {
      const domain = resolveDomain(linked, indexStores, aliases);
      if (domain) return domain;
    }
    return null;
  }

  /** Past its stated end date. */
  function isExpired(code) {
    if (!code.expiry) return false;
    return code.expiry < new Date().toISOString().slice(0, 10);
  }

  /**
   * Codes worth showing. Leaves out the ones every source has dropped
   * (listedAt is null) and the ones past their end date, unless someone has
   * seen it work since. A code you marked as working always stays. Nothing is
   * deleted: a code comes back as soon as a source lists it again.
   */
  function liveCodes(codes) {
    return codes.filter((c) => {
      if (getVote(state.domain, c.code) === "up") return true;
      if (c.listedAt === null) return false;
      return !isExpired(c) || (c.lastWorkedAt || "").slice(0, 10) > c.expiry.slice(0, 10);
    });
  }

  function isStale(code) {
    if (!code.lastSeen) return false;
    const seen = new Date(code.lastSeen).getTime();
    if (isNaN(seen)) return false;
    return Date.now() - seen > STALE_AFTER_DAYS * 86400000;
  }

  /**
   * Lower sorts first. Your own verdict outranks everything else: a code you
   * marked as not working has no business sitting at the top of the list, and
   * one you confirmed should lead.
   */
  function rankOf(code) {
    const vote = getVote(state.domain, code.code);
    if (vote === "down") return 3;
    if (isExpired(code) || state.tested[code.code]?.worked === false) return 2;
    if (vote === "up") return 0;
    return 1;
  }

  function sortCodes(codes) {
    // No code in the database has test results yet, so sorting by success rate
    // was a no-op in v1. Sort by what we actually know: your own votes, then
    // how recently a source still listed the code, then how many sources agree.
    return [...codes].sort((a, b) => {
      const rankA = rankOf(a);
      const rankB = rankOf(b);
      if (rankA !== rankB) return rankA - rankB;
      const seenA = a.lastSeen ? new Date(a.lastSeen).getTime() : 0;
      const seenB = b.lastSeen ? new Date(b.lastSeen).getTime() : 0;
      if (seenB !== seenA) return seenB - seenA;
      return (b.sources?.length || 0) - (a.sources?.length || 0);
    });
  }

  // ─── DATA FETCHING ───────────────────────────────────────────────────────
  /*
   * The database is sharded: a small index of domain -> code count, and one
   * file per store. A single combined file would be several MB once the
   * database grows, re-downloaded by every browser on a timer to show a dozen
   * codes. This way the per-page cost stays flat however large it gets.
   */
  function fetchJSON(url, { cacheKey, timeKey, ttl, force }) {
    return new Promise((resolve, reject) => {
      // On a failed fetch, old data beats no panel at all.
      const fail = (err) => {
        const stale = cacheKey ? GM_getValue(cacheKey, null) : null;
        if (!stale) return reject(err);
        try {
          resolve(typeof stale === "string" ? JSON.parse(stale) : stale);
        } catch {
          reject(err);
        }
      };
      if (!force && cacheKey) {
        const cached = GM_getValue(cacheKey, null);
        const cachedAt = GM_getValue(timeKey, 0);
        if (cached && Date.now() - cachedAt < ttl) {
          try {
            resolve(typeof cached === "string" ? JSON.parse(cached) : cached);
            return;
          } catch {
            /* fall through to a fresh fetch */
          }
        }
      }

      GM_xmlhttpRequest({
        method: "GET",
        url,
        timeout: 15000,
        onload: (res) => {
          if (res.status !== 200) {
            fail(new Error(`HTTP ${res.status}`));
            return;
          }
          try {
            const data = JSON.parse(res.responseText);
            if (cacheKey) {
              GM_setValue(cacheKey, data);
              GM_setValue(timeKey, Date.now());
            }
            resolve(data);
          } catch {
            fail(new Error("Invalid JSON"));
          }
        },
        onerror: () => fail(new Error("Network error")),
        ontimeout: () => fail(new Error("Timed out")),
      });
    });
  }

  function fetchIndex(force) {
    return fetchJSON(INDEX_URL, {
      cacheKey: INDEX_KEY,
      timeKey: INDEX_TIME_KEY,
      ttl: INDEX_TTL_MS,
      force,
    });
  }

  function fetchStore(domain, force) {
    return fetchJSON(STORE_URL(domain), {
      cacheKey: STORE_KEY(domain),
      timeKey: STORE_TIME_KEY(domain),
      ttl: STORE_TTL_MS,
      force,
    });
  }

  // ─── PROMO INPUT DETECTION ───────────────────────────────────────────────
  /*
   * v1 took the first `input[name*="code" i]` on the page, which happily
   * matched postcode and gift-card fields, hidden inputs included. v2 scores
   * every visible text input and requires a positive score, so when it isn't
   * confident it fills nothing and says so.
   */
  const PROMO_RE = /promo|coupon|voucher|discount|offer[\s_-]?code|promotion/i;
  const REJECT_RE = /post[\s_-]?code|postal|zip|country|search|email|phone|mobile|address|card[\s_-]?number|cardnum|cvv|cvc|expiry|quantity|password|first[\s_-]?name|last[\s_-]?name|town|city|county/i;

  function collectInputs(root, out) {
    for (const el of root.querySelectorAll("input, textarea")) {
      out.push(el);
      if (el.shadowRoot) collectInputs(el.shadowRoot, out);
    }
    // Open shadow roots are common on modern checkout components.
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) collectInputs(el.shadowRoot, out);
    }
    return out;
  }

  function isUsableInput(el) {
    if (el.disabled || el.readOnly) return false;
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (!["text", "search", "tel", ""].includes(type) && el.tagName !== "TEXTAREA") return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 10) return false;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return false;
    return true;
  }

  /** All the text a human would associate with this input. */
  function inputContext(el) {
    const bits = [
      el.name,
      el.id,
      el.placeholder,
      el.getAttribute("aria-label"),
      el.getAttribute("data-testid"),
      el.className,
    ];
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      for (const id of labelledBy.split(/\s+/)) {
        bits.push(document.getElementById(id)?.textContent);
      }
    }
    if (el.id) {
      bits.push(document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent);
    }
    bits.push(el.closest("label")?.textContent);
    return bits.filter(Boolean).join(" ");
  }

  function scoreInput(el) {
    const context = inputContext(el);
    if (!context) return 0;
    if (REJECT_RE.test(context)) return 0;
    if (!PROMO_RE.test(context)) return 0;

    let score = 1;
    // A direct name/id hit beats a match that only appeared in a class name.
    if (PROMO_RE.test(el.name || "") || PROMO_RE.test(el.id || "")) score += 3;
    if (PROMO_RE.test(el.placeholder || "")) score += 2;
    if (el.closest("form")) score += 1;
    return score;
  }

  function findPromoInput() {
    let best = null;
    let bestScore = 0;
    for (const el of collectInputs(document, [])) {
      if (!isUsableInput(el)) continue;
      const score = scoreInput(el);
      if (score > bestScore) {
        best = el;
        bestScore = score;
      }
    }
    return best;
  }

  /**
   * Set the value in a way React/Vue controlled inputs actually notice.
   * Never clicks anything — the user presses the site's own Apply button.
   */
  function fillInput(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.focus();
    el.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Clipboard API needs a secure context and permission; fall back.
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;top:-9999px;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      let ok = false;
      try {
        ok = document.execCommand("copy");
      } catch {
        ok = false;
      }
      ta.remove();
      return ok;
    }
  }

  // ─── STYLES ──────────────────────────────────────────────────────────────
  /* Injected only after a store match, so unmatched sites pay nothing. */
  function injectStyles() {
    GM_addStyle(`
      #ukcp-badge, #ukcp-panel {
        --ukcp-bg: #1a1a2e;
        --ukcp-surface: #16213e;
        --ukcp-accent: #e94560;
        --ukcp-text: #eeeeee;
        --ukcp-muted: #9aa0b4;
        --ukcp-border: #2c3252;
        --ukcp-green: #4caf50;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        box-sizing: border-box;
      }
      #ukcp-badge *, #ukcp-panel * { box-sizing: border-box; }

      #ukcp-badge {
        position: fixed; bottom: 20px; right: 20px; z-index: 2147483000;
        width: 52px; height: 52px; border-radius: 50%;
        background: var(--ukcp-accent); color: #fff;
        display: flex; align-items: center; justify-content: center;
        font-size: 15px; font-weight: 700; cursor: pointer;
        box-shadow: 0 6px 20px rgba(0,0,0,.4);
        border: none; transition: transform .15s ease;
      }
      #ukcp-badge:hover { transform: scale(1.08); }

      #ukcp-panel {
        position: fixed; bottom: 84px; right: 20px; z-index: 2147483000;
        width: 380px; max-width: calc(100vw - 40px); max-height: 70vh;
        background: var(--ukcp-bg); color: var(--ukcp-text);
        border: 1px solid var(--ukcp-border); border-radius: 14px;
        box-shadow: 0 16px 48px rgba(0,0,0,.5);
        font-size: 13px; overflow: hidden;
        display: none; flex-direction: column;
      }
      #ukcp-panel.ukcp-open { display: flex; }

      .ukcp-head {
        display: flex; align-items: center; gap: 10px;
        padding: 14px 16px; background: var(--ukcp-surface);
        border-bottom: 1px solid var(--ukcp-border);
      }
      .ukcp-head img { width: 28px; height: 28px; border-radius: 6px; background: #fff; padding: 2px; flex-shrink: 0; }
      .ukcp-head-text { flex: 1; min-width: 0; }
      .ukcp-head h3 { margin: 0; font-size: 14px; color: #fff; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .ukcp-head-sub { font-size: 11px; color: var(--ukcp-muted); margin-top: 2px; }
      .ukcp-icon-btn {
        background: none; border: none; color: var(--ukcp-muted);
        cursor: pointer; font-size: 15px; padding: 4px; line-height: 1; border-radius: 4px;
      }
      .ukcp-icon-btn:hover { color: #fff; background: rgba(255,255,255,.08); }

      .ukcp-status {
        padding: 8px 16px; font-size: 11px; color: var(--ukcp-muted);
        background: rgba(0,0,0,.2); border-bottom: 1px solid var(--ukcp-border);
      }
      .ukcp-status.ukcp-ok { color: var(--ukcp-green); }

      .ukcp-list { overflow-y: auto; flex: 1; padding: 6px; }
      .ukcp-item {
        display: flex; align-items: center; gap: 10px;
        padding: 10px; border-radius: 10px; margin-bottom: 4px;
        background: var(--ukcp-surface); border: 1px solid transparent;
      }
      .ukcp-item:hover { border-color: var(--ukcp-border); }
      .ukcp-item.ukcp-voted-down { opacity: .45; }
      .ukcp-item-main { flex: 1; min-width: 0; cursor: pointer; }
      .ukcp-code {
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 13px; font-weight: 700; color: #fff; letter-spacing: .4px;
        white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .ukcp-desc { font-size: 11px; color: var(--ukcp-muted); margin-top: 3px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ukcp-tags { display: flex; gap: 6px; margin-top: 5px; flex-wrap: wrap; }
      .ukcp-tag {
        font-size: 10px; padding: 2px 6px; border-radius: 4px;
        background: rgba(255,255,255,.07); color: var(--ukcp-muted);
      }
      .ukcp-tag.ukcp-value { background: rgba(76,175,80,.15); color: var(--ukcp-green); }
      .ukcp-tag.ukcp-stale { background: rgba(255,152,0,.15); color: #ff9800; }
      .ukcp-tag.ukcp-expired { background: rgba(244,67,54,.15); color: #f44336; }
      .ukcp-votes { display: flex; gap: 2px; flex-shrink: 0; }
      .ukcp-vote {
        background: none; border: none; cursor: pointer; font-size: 13px;
        padding: 3px 5px; border-radius: 5px; opacity: .5;
      }
      .ukcp-vote:hover { opacity: 1; background: rgba(255,255,255,.08); }
      .ukcp-vote.ukcp-active { opacity: 1; background: rgba(255,255,255,.14); }

      .ukcp-foot {
        padding: 10px 16px; border-top: 1px solid var(--ukcp-border);
        background: var(--ukcp-surface); display: flex; justify-content: space-between;
        align-items: center; font-size: 11px; color: var(--ukcp-muted);
      }
      .ukcp-link { background: none; border: none; color: var(--ukcp-muted); cursor: pointer; font-size: 11px; text-decoration: underline; padding: 0; }
      .ukcp-link:hover { color: #fff; }
      .ukcp-link:disabled { opacity: .5; cursor: wait; }
      .ukcp-foot { gap: 10px; }
      .ukcp-section { padding: 10px 8px 4px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; color: var(--ukcp-muted); border-top: 1px solid rgba(255,255,255,.1); margin-top: 6px; }
      .ukcp-empty { padding: 24px 16px; text-align: center; color: var(--ukcp-muted); font-size: 12px; }
    `);
  }

  // ─── UI ──────────────────────────────────────────────────────────────────
  const state = {
    domain: null,
    storeName: null,
    codes: [],
    panel: null,
    badge: null,
    /** Per-session basket test results, keyed by code: { worked, saving }. */
    tested: {},
    testing: false,
  };

  function setStatus(message, ok) {
    const el = state.panel?.querySelector(".ukcp-status");
    if (!el) return;
    el.textContent = message;
    el.className = "ukcp-status" + (ok ? " ukcp-ok" : "");
  }

  /** The badge count: codes still worth trying here, so not voted down or turned down by this basket. */
  function visibleCodes() {
    return state.codes.filter((c) => getVote(state.domain, c.code) !== "down" && state.tested[c.code]?.worked !== false);
  }

  function togglePanel(force) {
    if (!state.panel) return;
    const open = force !== undefined ? force : !state.panel.classList.contains("ukcp-open");
    state.panel.classList.toggle("ukcp-open", open);
    if (open) refreshStatusForPage();
  }

  function refreshStatusForPage() {
    const input = findPromoInput();
    if (input) setStatus("Promo box found — click a code to copy and fill it.", true);
    else setStatus("Click a code to copy it. No promo box detected on this page.");
  }

  /** Click a code: always copy, fill only when we're confident about the box. */
  async function useCode(codeObj) {
    const copied = await copyToClipboard(codeObj.code);
    const input = findPromoInput();

    if (input) {
      // While eBay is still answering the last code, fill nothing: a new value
      // in the box would be read against the old answer.
      if (state.ebayReading) return setStatus("Still waiting for eBay's answer on the last code.");
      fillInput(input, codeObj.code);
      if (state.domain === "ebay.co.uk") {
        if (Date.now() < GM_getValue(EBAY_PAUSE_KEY, 0)) {
          return setStatus(`"${codeObj.code}" filled. Press Apply yourself: auto-apply is paused after eBay's security check.`, true);
        }
        if (await ebayPressApply(input)) return;
      }
      setStatus(`"${codeObj.code}" copied and filled — now press the site's Apply button.`, true);
    } else if (copied) {
      setStatus(`"${codeObj.code}" copied. Paste it into the promo box yourself.`, true);
    } else {
      setStatus(`Couldn't copy automatically — select and copy "${codeObj.code}" manually.`);
    }
  }

  // ─── EBAY RESULT READER ──────────────────────────────────────────────────
  /*
   * eBay only. Clicking a code fills the box and presses eBay's Apply for you,
   * but only a button INSIDE the voucher box whose whole label is "Apply" or
   * "Redeem", and only once eBay has enabled it. "Confirm and pay" sits
   * outside the box and never matches, so the v1 risk (pressing the wrong
   * button) doesn't arise. No enabled Apply within 2 seconds: nothing is
   * pressed and you press it yourself. One code per click, never a sweep.
   * After Apply (pressed by this or by you) it reads eBay's answer next to the
   * voucher box and acts on it, for codes in this list only:
   *   restricted (some of your items, minimum spend, already used)
   *       -> "not for this basket" tag, NOT reported
   *   dead (invalid, expired)     -> thumbs-down, which files the report
   *   accepted                    -> thumbs-up
   * Restricted is checked first, and anything unrecognised is left alone and
   * logged: "can't be applied to some of your items" means the code is live
   * but not for these items, and reporting it would delete it for everyone.
   * Only lines that appear after the click count, so the answer to the last
   * code isn't read as the answer to this one.
   */
  const EBAY_RESTRICTED_RE = /some of your items|(?:can't|cannot) be applied to your order|not eligible|isn't eligible|minimum|at least £|spend (?:£|over|at least)|only (?:valid|applies|available)|excluded|can't be (?:used|combined) with|cannot be (?:used|combined) with|already (?:been )?(?:used|redeemed)|selected (?:items|sellers)/i;
  const EBAY_DEAD_RE = /wrong code|invalid|(?:isn't|is not|not) (?:a )?valid|expired|no longer (?:valid|available|active)|does(?:n't| not) exist|not recogni[sz]ed|\bended\b/i;
  const EBAY_OK_RE = /applied|redeemed|you saved|you're saving/i;
  const NEGATION_RE = /can't|cannot|couldn't|unable|\bnot\b|isn't|sorry/i;
  // Too many codes too fast and eBay asks for a security check ("Complete the
  // security challenge to continue"). That says nothing about the code, so no
  // vote, and auto-apply stops for a while so it doesn't keep tripping it.
  const EBAY_CHALLENGE_RE = /security challenge|captcha|verify (?:that )?you're (?:a )?human|verify you are (?:a )?human/i;
  const EBAY_PAUSE_KEY = "ukcp_ebay_pause_until";
  const EBAY_PAUSE_MS = 15 * 60000;
  const EBAY_WAIT_MS = 10000;
  const EBAY_SETTLE_MS = 3000;

  /** The voucher box and its message, without climbing into the whole page. */
  function ebayVoucherArea(input) {
    let area = input.parentElement;
    for (let i = 0; i < 5 && area?.parentElement; i++) {
      if ((area.parentElement.innerText || "").length > 300) break;
      area = area.parentElement;
    }
    return area;
  }

  function areaLines(area) {
    return (area?.isConnected ? area.innerText || "" : "")
      .replace(/[‘’]/g, "'")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && l.length < 200);
  }

  /** True when the code shows as page text (an applied-voucher line), outside this panel. */
  function pageShowsCode(code) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest("#ukcp-panel, #ukcp-badge")) continue;
      if (node.nodeValue.toUpperCase().includes(code)) return true;
    }
    return false;
  }

  function ebayVerdict(lines) {
    const find = (re, skip) => lines.find((l) => re.test(l) && !(skip && skip.test(l)));
    let line = find(EBAY_CHALLENGE_RE);
    if (line) return { verdict: "challenge", line };
    line = find(EBAY_RESTRICTED_RE);
    if (line) return { verdict: "restricted", line };
    line = find(EBAY_DEAD_RE);
    if (line) return { verdict: "dead", line };
    line = find(EBAY_OK_RE, NEGATION_RE);
    if (line) return { verdict: "ok", line };
    return null;
  }

  function actOnEbayVerdict(codeObj, { verdict, line }) {
    const code = codeObj.code;
    log(`eBay said "${line}" for ${code}: ${verdict}`);
    if (verdict === "challenge") {
      GM_setValue(EBAY_PAUSE_KEY, Date.now() + EBAY_PAUSE_MS);
      setStatus(`eBay wants a security check, so "${code}" wasn't tested. Complete it, then press Apply yourself. Auto-apply is paused for 15 minutes.`);
      return;
    }
    if (verdict === "dead") {
      // handleVote toggles, so only call it when the code isn't already down.
      if (getVote(state.domain, code) !== "down") handleVote(codeObj, "down");
      return;
    }
    state.tested[code] = { worked: verdict === "ok", saving: 0 };
    saveTested();
    if (verdict === "ok") setVote(state.domain, code, "up");
    state.codes = sortCodes(state.codes);
    renderList();
    updateBadgeCount();
    if (verdict === "ok") setStatus(`eBay accepted "${code}", marked as working.`, true);
    else setStatus(`eBay: "${line}" Not reported, "${code}" may work on other items.`);
  }

  async function readEbayAnswer(input) {
    const code = (input.value || "").trim().toUpperCase();
    const codeObj = state.codes.find((c) => c.code.toUpperCase() === code);
    if (!codeObj || state.ebayReading) return;
    state.ebayReading = true;
    const area = ebayVoucherArea(input);
    const before = new Set(areaLines(area));
    const shownBefore = code.length >= 4 && pageShowsCode(code);
    const started = Date.now();
    setStatus(`Waiting for eBay's answer on "${codeObj.code}"…`);
    try {
      while (Date.now() - started < EBAY_WAIT_MS) {
        await new Promise((r) => setTimeout(r, 400));
        // eBay may re-render the box, so find it again if the old one is gone.
        const now = area?.isConnected ? area : ebayVoucherArea(findPromoInput() || input);
        const lines = areaLines(now);
        const fresh = lines.filter((l) => !before.has(l));
        // The same message twice in a row adds no new line, so after a few
        // seconds read the whole box.
        const result = ebayVerdict(fresh) || (Date.now() - started > EBAY_SETTLE_MS ? ebayVerdict(lines) : null);
        if (result) return actOnEbayVerdict(codeObj, result);
        if (!shownBefore && code.length >= 4 && pageShowsCode(code)) {
          return actOnEbayVerdict(codeObj, { verdict: "ok", line: `${code} shown on the page` });
        }
      }
      log(`no eBay answer recognised for ${code}:`, areaLines(area));
      setStatus(`Couldn't read eBay's answer for "${codeObj.code}". Vote it yourself.`);
    } finally {
      state.ebayReading = false;
    }
  }

  /** eBay's own Apply button inside the voucher box, once it's enabled. */
  function ebayApplyButton(input) {
    const area = ebayVoucherArea(input);
    if (!area) return null;
    return [...area.querySelectorAll("button, [role='button'], input[type='submit']")].find(
      (b) => /^\s*(apply|redeem)\s*$/i.test(b.innerText || b.value || "")
        && !b.disabled && b.getAttribute("aria-disabled") !== "true"
    ) || null;
  }

  /** Press Apply for a code just filled. The click listener below then reads the answer. */
  async function ebayPressApply(input) {
    // eBay enables Apply on its next render after the box changes.
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const btn = ebayApplyButton(input);
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  /** Listen for the Apply click (or Enter in the box) on eBay's checkout. */
  function watchEbayApply() {
    document.addEventListener("click", (e) => {
      const btn = e.target.closest?.("button, [role='button'], input[type='submit']");
      if (!btn || btn.closest("#ukcp-panel")) return;
      if (!/^\s*(apply|redeem)\b/i.test(btn.innerText || btn.value || "")) return;
      const input = findPromoInput();
      if (input && ebayVoucherArea(input)?.contains(btn)) readEbayAnswer(input);
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.target === findPromoInput()) readEbayAnswer(e.target);
    }, true);
  }

  const reportsInFlight = new Set();

  function reportFailedCode(code) {
    const reported = readObject(REPORTED_KEY);
    const key = `${state.domain}::${code}`;
    if (reported[key] || reportsInFlight.has(key)) {
      setStatus(`"${code}" was already reported. It goes on the next nightly run.`);
      return;
    }
    const title = `❌ Code failed: ${code} @ ${state.domain}`;
    const body = [
      `**Code:** \`${code}\``,
      `**Store:** ${state.domain}`,
      `**Page:** ${location.origin}${location.pathname}`,
      "",
      "Reported from the UK Coupon Checker userscript.",
    ].join("\n");
    const url =
      `https://github.com/${REPO}/issues/new` +
      `?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    const openPage = () => {
      if (typeof GM_openInTab === "function") GM_openInTab(url, { active: true });
      else window.open(url, "_blank");
    };
    // The scraper picks these up on its next run via fetchFailedCodeIssues().
    // No token: open the prefilled issue for you to submit.
    const token = GM_getValue(TOKEN_KEY, "");
    if (!token) {
      openPage();
      return;
    }
    reportsInFlight.add(key);
    GM_xmlhttpRequest({
      method: "POST",
      url: `https://api.github.com/repos/${REPO}/issues`,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      data: JSON.stringify({ title, body, labels: ["failed-code"] }),
      onload: (res) => {
        reportsInFlight.delete(key);
        if (res.status === 201) {
          GM_setValue(REPORTED_KEY, { ...readObject(REPORTED_KEY), [key]: new Date().toISOString() });
          setStatus(`"${code}" reported. It's removed on the next nightly run.`, true);
        } else if ([401, 403, 429].includes(res.status)) {
          // Bad token or rate limit: a tab per click would not help.
          setStatus(`Report failed (HTTP ${res.status}): check the GitHub token, or wait a minute and try again.`);
        } else {
          setStatus(`Report failed (HTTP ${res.status}), opening GitHub instead.`);
          openPage();
        }
      },
      onerror: () => {
        reportsInFlight.delete(key);
        setStatus("Report failed, opening GitHub instead.");
        openPage();
      },
    });
  }

  /**
   * Ask for a store to be added. Lives in the Tampermonkey menu rather than
   * the page, so unsupported sites still get nothing injected. Same shape as
   * reportFailedCode: a prefilled issue, picked up by the nightly scrape.
   */
  function requestStore(host) {
    const title = `🏪 Store request: ${host}`;
    const body = [
      `**Store:** ${host}`,
      `**Page:** ${location.origin}${location.pathname}`,
      "",
      "Requested from the UK Coupon Checker userscript.",
    ].join("\n");
    const url =
      `https://github.com/${REPO}/issues/new` +
      `?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
    if (typeof GM_openInTab === "function") GM_openInTab(url, { active: true });
    else window.open(url, "_blank");
  }

  // ─── SHOPIFY BASKET TEST ─────────────────────────────────────────────────
  /*
   * The one platform where "did it work" can be read from the store itself
   * rather than guessed from page text. Shopify's cart API accepts a discount
   * code on POST /cart/update.js and answers with discount_codes[].applicable,
   * which is the merchant's own verdict for THIS basket, plus the new total.
   * Nothing on the page is clicked and the code is cleared again afterwards.
   *
   * Refused outright when the basket is empty (nothing to discount, and every
   * code would read as failed) or already carries a discount (a second code
   * replaces the first on Shopify, and taking a shopper's own discount off is
   * the one thing this must never do). Both lessons are Caramel's, learned on
   * live stores.
   *
   * Shopify also rate-limits discount attempts hard: measured 2026-09-16 on
   * theessencevault.co.uk, the seventh attempt got a 429 and the whole site
   * then refused the IP for several minutes. So this is a probe, not a sweep:
   * four codes per click, leaving room for the clearing call, and a 429 stops
   * everything at once. Clicking again tests the next four.
   */
  const CART_REQUEST_GAP_MS = 1000;
  const CART_TESTS_PER_RUN = 4;

  async function cartRequest(path, body) {
    const res = await fetch(path, {
      method: body ? "POST" : "GET",
      credentials: "include",
      headers: { Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) throw Object.assign(new Error("rate limited"), { rateLimited: true });
    if (!res.ok) throw new Error(`cart ${res.status}`);
    return res.json();
  }

  /** True on a Shopify storefront whose cart API is reachable from this page. */
  async function detectShopifyCart() {
    try {
      const cart = await cartRequest("/cart.js");
      return typeof cart.token === "string" && Array.isArray(cart.items);
    } catch {
      return false;
    }
  }

  function money(minor, currency) {
    const amount = (minor / 100).toFixed(2);
    return currency === "GBP" || !currency ? `£${amount}` : `${amount} ${currency}`;
  }

  function existingDiscount(cart) {
    const applied = (cart.discount_codes || []).find((d) => d.applicable);
    if (applied) return applied.code;
    const auto = cart.cart_level_discount_applications?.[0]?.title;
    if (auto) return auto;
    return cart.total_discount > 0 ? "a discount" : null;
  }

  async function testCodesInBasket() {
    if (state.testing) return;
    // Untested first, in the panel's own order, so the most promising codes go
    // in the small budget and a second click carries on where this one stopped.
    const untested = state.codes.filter((c) => getVote(state.domain, c.code) !== "down" && !state.tested[c.code]);
    if (!untested.length) {
      setStatus(Object.keys(state.tested).length ? "Every code here has been tested in this basket." : "Nothing to test — every code here is thumbed down.");
      return;
    }
    const candidates = untested.slice(0, CART_TESTS_PER_RUN);
    const remaining = untested.length - candidates.length;

    let cart;
    try {
      cart = await cartRequest("/cart.js");
    } catch (err) {
      setStatus(`Couldn't read the basket: ${err.message}`);
      return;
    }
    if (!cart.item_count) {
      setStatus("Add something to your basket first — codes can't be tested against an empty one.");
      return;
    }
    const held = existingDiscount(cart);
    if (held) {
      setStatus(`Your basket already has ${held} applied. Testing would replace it, so nothing was touched.`);
      return;
    }

    state.testing = true;
    const btn = state.panel.querySelector(".ukcp-test");
    if (btn) btn.disabled = true;
    const before = cart.total_price;
    const currency = cart.currency;
    let worked = 0;
    let best = null;
    let rateLimited = false;

    try {
      for (let i = 0; i < candidates.length; i++) {
        const codeObj = candidates[i];
        setStatus(`Testing ${i + 1}/${candidates.length}: ${codeObj.code}…`);
        let result;
        try {
          result = await cartRequest("/cart/update.js", { discount: codeObj.code });
        } catch (err) {
          rateLimited = !!err.rateLimited;
          break;
        }
        if (!Array.isArray(result.discount_codes)) {
          setStatus("This store's basket doesn't accept codes before checkout.");
          break;
        }
        const verdict = result.discount_codes.find((d) => d.code?.toUpperCase() === codeObj.code.toUpperCase());
        const ok = verdict?.applicable === true;
        // A saving has to fit inside the basket it was measured against; a
        // total that went UP or below zero is a store glitch, not a discount.
        const delta = before - result.total_price;
        const saving = ok && delta > 0 && delta <= before ? delta : 0;
        state.tested[codeObj.code] = { worked: ok, saving };
        if (ok) {
          worked++;
          setVote(state.domain, codeObj.code, "up");
          if (!best || saving > best.saving) best = { code: codeObj.code, saving };
        }
        await new Promise((r) => setTimeout(r, CART_REQUEST_GAP_MS));
      }
    } finally {
      // Clear whatever is left on the basket, then check the total is back
      // where it started. Never leave a shopper's cart in a state they didn't
      // put it in.
      let restored = false;
      try {
        await cartRequest("/cart/update.js", { discount: "" });
        const after = await cartRequest("/cart.js");
        restored = after.total_price === before;
      } catch (err) {
        rateLimited = rateLimited || !!err.rateLimited;
      }

      state.testing = false;
      if (btn) btn.disabled = false;
      state.codes = sortCodes(state.codes);
      renderList();
      updateBadgeCount();

      const tested = Object.keys(state.tested).filter((c) => candidates.some((k) => k.code === c)).length;
      const more = remaining ? ` ${remaining} left — click again in a few minutes.` : "";
      if (rateLimited) {
        setStatus(`The store is limiting code attempts.${restored ? "" : " Check your basket total before paying."} Wait a few minutes before trying more.`);
      } else if (!restored) {
        setStatus("Done, but the basket total didn't return to where it started — check it before paying.");
      } else if (worked && best?.saving) {
        setStatus(`${worked} of ${tested} tested work here. Best: ${best.code} saves ${money(best.saving, currency)}.${more}`, true);
      } else if (worked) {
        setStatus(`${worked} of ${tested} tested accepted by this basket.${more}`, true);
      } else {
        setStatus(`None of ${tested} tested applied to this basket. Some need a minimum spend or specific items.${more}`);
      }
    }
  }

  /** The ⊘ button: mark or unmark a code as not for this basket. Never reported. */
  function toggleNotHere(codeObj) {
    const code = codeObj.code;
    const was = state.tested[code]?.worked === false;
    if (was) delete state.tested[code];
    else state.tested[code] = { worked: false, saving: 0 };
    saveTested();
    state.codes = sortCodes(state.codes);
    renderList();
    updateBadgeCount();
    setStatus(was ? `"${code}" back in the main list.` : `"${code}" moved to Not for this basket. Not reported.`, !was);
  }

  function handleVote(codeObj, vote) {
    // After a 👎 the list re-sorts and the next code slides under the same
    // button, so a double-click would report two codes. Ignore a second 👎
    // that quickly.
    if (vote === "down" && Date.now() < (state.downLockUntil || 0)) return;
    const current = getVote(state.domain, codeObj.code);
    const next = current === vote ? null : vote;
    setVote(state.domain, codeObj.code, next);

    // Re-rank so a rejected code drops to the bottom immediately rather than
    // sitting at the top greyed out.
    state.codes = sortCodes(state.codes);
    renderList();

    if (next === "down") {
      state.downLockUntil = Date.now() + 600;
      // A thumbs-down is the report: one click, not two.
      setStatus(`"${codeObj.code}" moved to the bottom, reporting it…`);
      reportFailedCode(codeObj.code);
    } else if (next === "up") {
      setStatus(`Thanks — "${codeObj.code}" marked as working.`, true);
    } else {
      setStatus("Vote cleared.");
    }
    updateBadgeCount();
  }

  function updateBadgeCount() {
    if (state.badge) state.badge.textContent = String(visibleCodes().length);
  }

  function buildCodeItem(codeObj) {
    const item = document.createElement("div");
    item.className = "ukcp-item";
    const vote = getVote(state.domain, codeObj.code);
    if (vote === "down") item.classList.add("ukcp-voted-down");

    const value = discountLabel(codeObj);
    const seen = daysAgo(codeObj.lastSeen);
    const tags = [];
    if (value) tags.push(`<span class="ukcp-tag ukcp-value">${escapeHtml(value)}</span>`);
    if (codeObj.minSpend != null) tags.push(`<span class="ukcp-tag">min £${escapeHtml(codeObj.minSpend)}</span>`);
    if (seen) {
      // A code no source has listed for weeks is probably gone, even though
      // nobody has reported it yet — say so rather than ranking it silently.
      const stale = isStale(codeObj);
      tags.push(`<span class="ukcp-tag${stale ? " ukcp-stale" : ""}">seen ${escapeHtml(seen)}</span>`);
    }
    if (codeObj.expiry) {
      const past = isExpired(codeObj);
      tags.push(
        `<span class="ukcp-tag${past ? " ukcp-expired" : ""}" title="${past ? "Past its end date — often still works, worth a try" : ""}">` +
        `${past ? "expired" : "expires"} ${escapeHtml(codeObj.expiry)}</span>`
      );
    }
    if (codeObj.sources?.length > 1) tags.push(`<span class="ukcp-tag">${codeObj.sources.length} sources</span>`);
    const tested = state.tested[codeObj.code];
    if (tested?.worked) {
      tags.push(`<span class="ukcp-tag ukcp-value">✓ ${tested.saving ? `saves ${escapeHtml(money(tested.saving))}` : "accepted"}</span>`);
    } else if (tested) {
      tags.push(`<span class="ukcp-tag ukcp-expired">✗ not for this basket</span>`);
    }

    item.innerHTML = `
      <div class="ukcp-item-main" role="button" tabindex="0">
        <div class="ukcp-code">${escapeHtml(codeObj.code)}</div>
        ${codeObj.description ? `<div class="ukcp-desc" title="${escapeHtml(codeObj.description)}">${escapeHtml(codeObj.description)}</div>` : ""}
        ${codeObj.terms ? `<div class="ukcp-desc" title="${escapeHtml(codeObj.terms)}">${escapeHtml(codeObj.terms)}</div>` : ""}
        ${tags.length ? `<div class="ukcp-tags">${tags.join("")}</div>` : ""}
      </div>
      <div class="ukcp-votes">
        <button class="ukcp-vote${vote === "up" ? " ukcp-active" : ""}" data-vote="up" title="This worked">👍</button>
        <button class="ukcp-vote${tested?.worked === false ? " ukcp-active" : ""}" data-vote="basket" title="Not for this basket: move it down, no report">⊘</button>
        <button class="ukcp-vote${vote === "down" ? " ukcp-active" : ""}" data-vote="down" title="Didn't work — hide it">👎</button>
      </div>
    `;

    const main = item.querySelector(".ukcp-item-main");
    main.addEventListener("click", () => useCode(codeObj));
    main.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        useCode(codeObj);
      }
    });
    for (const btn of item.querySelectorAll(".ukcp-vote")) {
      btn.addEventListener("click", () =>
        btn.dataset.vote === "basket" ? toggleNotHere(codeObj) : handleVote(codeObj, btn.dataset.vote));
    }
    return item;
  }

  function renderList() {
    const list = state.panel.querySelector(".ukcp-list");
    list.innerHTML = "";
    const codes = state.codes;
    if (codes.length === 0) {
      list.innerHTML = `<div class="ukcp-empty">No codes for this store.</div>`;
      return;
    }
    // Codes this basket turned down (eBay's "can't be applied to some of your
    // items", or a failed Shopify basket test) still work elsewhere, so they
    // get their own section at the bottom instead of being hidden or reported.
    const notHere = (c) => state.tested[c.code]?.worked === false && getVote(state.domain, c.code) !== "down";
    for (const c of codes.filter((c) => !notHere(c))) list.appendChild(buildCodeItem(c));
    const rest = codes.filter(notHere);
    if (!rest.length) return;
    const head = document.createElement("div");
    head.className = "ukcp-section";
    head.textContent = `Not for this basket (${rest.length})`;
    list.appendChild(head);
    for (const c of rest) list.appendChild(buildCodeItem(c));
  }

  function buildUI() {
    const badge = document.createElement("button");
    badge.id = "ukcp-badge";
    badge.title = `Coupon codes for ${state.storeName}`;
    badge.textContent = String(visibleCodes().length);
    badge.addEventListener("click", () => togglePanel());

    const panel = document.createElement("div");
    panel.id = "ukcp-panel";
    panel.innerHTML = `
      <div class="ukcp-head">
        <img src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(state.domain)}&sz=32" alt="" onerror="this.style.display='none'">
        <div class="ukcp-head-text">
          <h3>${escapeHtml(state.storeName)}</h3>
          <div class="ukcp-head-sub">${state.codes.length} code${state.codes.length === 1 ? "" : "s"}</div>
        </div>
        <button class="ukcp-icon-btn ukcp-refresh" title="Refresh from GitHub">↻</button>
        <button class="ukcp-icon-btn ukcp-close" title="Close">✕</button>
      </div>
      <div class="ukcp-status"></div>
      <div class="ukcp-list"></div>
      <div class="ukcp-foot">
        <button class="ukcp-link ukcp-test" hidden title="Tries up to ${CART_TESTS_PER_RUN} codes against your basket through the store's own cart API, then clears them. Nothing is clicked.">Test codes in basket</button>
        <button class="ukcp-link ukcp-hide-site">Hide on ${escapeHtml(currentHost())}</button>
      </div>
    `;

    // Only offered where the verdict can be read from the store, not guessed.
    detectShopifyCart().then((yes) => {
      if (!yes) return;
      const test = panel.querySelector(".ukcp-test");
      test.hidden = false;
      test.addEventListener("click", testCodesInBasket);
    });

    panel.querySelector(".ukcp-close").addEventListener("click", () => togglePanel(false));
    panel.querySelector(".ukcp-hide-site").addEventListener("click", () => {
      setSiteHidden(currentHost(), true);
      panel.remove();
      badge.remove();
    });
    panel.querySelector(".ukcp-refresh").addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.textContent = "⏳";
      try {
        // Refresh the index too. Refreshing only the store re-reads whatever
        // key the cached index already had, so a renamed store could never be
        // recovered from here.
        await fetchIndex(true).catch(() => null);
        const fresh = await fetchStore(state.domain, true);
        state.codes = sortCodes(liveCodes(fresh.codes || []));
        state.storeName = fresh.name || state.storeName;
        renderList();
        updateBadgeCount();
        panel.querySelector(".ukcp-head-sub").textContent =
          `${state.codes.length} code${state.codes.length === 1 ? "" : "s"}`;
        setStatus("Refreshed.", true);
      } catch (err) {
        setStatus(`Refresh failed: ${err.message}`);
      }
      btn.textContent = "↻";
    });

    document.body.appendChild(badge);
    document.body.appendChild(panel);
    state.badge = badge;
    state.panel = panel;

    renderList();
    refreshStatusForPage();
    if (state.domain === "ebay.co.uk") watchEbayApply();
  }

  // ─── ENTRY POINT ─────────────────────────────────────────────────────────
  async function main() {
    if (!location.protocol.startsWith("http")) return;

    const host = currentHost();
    if (isSiteHidden(host)) {
      log(`hidden on ${host} — use Tampermonkey storage to undo`);
      return;
    }

    // Registered before the index is read, so a store added since the index
    // was cached can still be reached: an unmatched host has no panel and so
    // no ↻ button.
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("Set GitHub token for reports", () => {
        const entered = prompt(
          "Fine-grained GitHub token (Issues: read and write, uk-coupon-bot only).\n" +
          "With it, a thumbs-down files the report itself. Leave empty to remove it.",
          ""
        );
        if (entered === null) return;
        GM_setValue(TOKEN_KEY, entered.trim());
        alert(entered.trim() ? "Token saved. Thumbs-down now reports codes directly." : "Token removed.");
      });
      GM_registerMenuCommand("Refresh codes", async () => {
        const fresh = await fetchIndex(true).catch(() => null);
        const d = fresh && resolveDomain(host, fresh.stores || {}, fresh.aliases || {});
        if (d) await fetchStore(d, true).catch(() => null);
        location.reload();
      });
    }

    let index;
    try {
      index = await fetchIndex(false);
    } catch (err) {
      log("could not load index:", err.message);
      return;
    }

    // Resolve against the index first — only then is a store file worth
    // fetching, so unsupported sites cost one small cached request and stop.
    const domain = resolveDomain(host, index?.stores || {}, index?.aliases || {})
      || hostedCheckoutStore(host, index?.stores || {}, index?.aliases || {});
    if (!domain) {
      // No UI, no styles, nothing injected. Only a menu entry to ask for it.
      // On a hosted checkout, ask for the store it links to, not shop.app.
      const wanted = hostedCheckoutLinks(host)[0] || host;
      if (typeof GM_registerMenuCommand === "function") {
        GM_registerMenuCommand("Request codes for this store", () => requestStore(wanted));
      }
      return;
    }

    let store;
    try {
      store = await fetchStore(domain, false);
    } catch (err) {
      log(`could not load store ${domain}:`, err.message);
      return;
    }

    // state.domain first: liveCodes and sortCodes read your saved votes, which
    // are keyed by domain, so before this everything looks unvoted.
    state.domain = domain;
    state.tested = loadTested();
    state.storeName = store.name || domain;

    const codes = sortCodes(liveCodes(store.codes || []));
    if (codes.length === 0) return;
    state.codes = codes;

    injectStyles();
    buildUI();
    log(`${codes.length} codes for ${state.storeName} (${domain})`);
  }

  main();
})();
