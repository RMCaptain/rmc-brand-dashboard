// mp-scope.js — the global marketplace picker + per-marketplace math shared by
// every dashboard page (brands, products, brand, dashboard, reports).
//
// CONTRACT: classic script, loads before the page's inline script, exposes
// window.MpScope. The selected scope lives in localStorage 'mpFilter' (a
// marketplace CODE like 'CA' / 'US' / 'UK' / 'WMCA', or 'all') so one choice
// follows the user across pages. The CAD/USD toggle (localStorage
// 'currency') is the display currency in every view: a scoped marketplace's
// native figures are FX-converted into it like everything else.
//
// Money math: every server payload built by buildBrandMetricsForRange carries
// byMp = { [mp_id]: { code, currency, units, sales, adSpend, fees, … , source,
// flags } } on skus, brand summaries and financials. All view blends the
// marketplaces in scope through CAD using fx.toCad; a scoped view reads that
// marketplace's slice as-is. Payloads without byMp (Today / Yesterday) fall
// back to the legacy CAD/USD pair via legacyNum().
(function () {
  'use strict';
  const CUR_SYM = { CAD: 'CA$', USD: 'US$', GBP: '£' };
  const CUR_LOCALE = { CAD: 'en-CA', USD: 'en-US', GBP: 'en-GB' };
  const MP_BADGE = { CA: 'background:#1e3a5f;color:#60a5fa', US: 'background:#1a3a1a;color:#4ade80', UK: 'background:#3a1a2a;color:#f472b6', WMCA: 'background:#3a2a10;color:#fbbf24' };
  const FALLBACK_CUR = { CA: 'CAD', US: 'USD', UK: 'GBP', WMCA: 'CAD' };
  const FLAG_LABEL = { units: 'Units', sales: 'Sales', adSpend: 'Ad spend', refunds: 'Refunds', refundAmount: 'Refund $', fees: 'Fees', amazonFees: 'Fees' };
  const COUNT_METRICS = new Set(['units', 'refunds', 'refundCount', 'sbDays']);

  const state = {
    filter: (() => { try { return localStorage.getItem('mpFilter') || 'all'; } catch { return 'all'; } })(),
    registry: [],
    fx: () => null,
    currency: () => { try { return localStorage.getItem('currency') || 'CAD'; } catch { return 'CAD'; } },
    datasets: () => [],
    onChange: null,
    ready: false,
  };

  const byCode = code => state.registry.find(m => m.code === code) || null;
  const scoped = () => state.filter !== 'all';
  // Display currency is ALWAYS the top-right CAD/USD toggle (Mike, 2026-09-09):
  // a scoped marketplace converts its native figures into it like everything else.
  function displayCurrency() { return state.currency() || 'CAD'; }
  const nativeCurrencyOf = code => byCode(code)?.currency || FALLBACK_CUR[code] || 'CAD';
  const curSym = () => CUR_SYM[displayCurrency()] || (displayCurrency() + ' ');
  const locale = () => CUR_LOCALE[displayCurrency()] || 'en-CA';

  function toCadRate(cur) {
    const fx = state.fx() || {};
    if (fx.toCad && fx.toCad[cur] != null) return fx.toCad[cur];
    if (cur === 'CAD') return 1;
    if (cur === 'USD') return fx.usdToCad || 1.38;
    return 1;
  }
  function toDisplay(v, cur) {
    const dc = displayCurrency();
    if (!v) return 0;
    if (cur === dc) return v;
    const inCad = v * toCadRate(cur);
    return dc === 'CAD' ? inCad : inCad / toCadRate(dc);
  }
  // Legacy CAD/USD pair → display value under the current scope.
  function legacyNum(cad, usd) {
    if (state.filter === 'CA') return toDisplay(cad || 0, 'CAD');
    if (state.filter === 'US') return toDisplay(usd || 0, 'USD');
    if (scoped()) return 0;
    return toDisplay(cad || 0, 'CAD') + toDisplay(usd || 0, 'USD');
  }
  function fmt(v, opts = {}) {
    if (v == null || isNaN(v)) return '—';
    const abs = opts.abs ? Math.abs(v) : v;
    return curSym() + abs.toLocaleString(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  // Native-currency formatter (a marketplace's own symbol regardless of scope).
  function fmtIn(v, cur) {
    if (v == null || isNaN(v)) return '—';
    return (CUR_SYM[cur] || cur + ' ') + v.toLocaleString(CUR_LOCALE[cur] || 'en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function scopedMps(byMp) {
    return Object.values(byMp || {}).filter(m => !scoped() || m.code === state.filter);
  }
  function sumMp(byMp, metric) {
    let total = 0, any = false;
    const isCount = COUNT_METRICS.has(metric);
    for (const m of scopedMps(byMp)) {
      if (m[metric] == null) continue;
      any = true;
      total += isCount ? m[metric] : toDisplay(m[metric], m.currency);
    }
    return any ? total : null;
  }
  function scopedFlags(byMp) {
    const out = [];
    for (const m of scopedMps(byMp)) for (const [metric, f] of Object.entries(m.flags || {})) out.push({ mp: m.code, metric, ...f });
    return out;
  }
  function sourceOf(byMp) {
    const set = new Set(scopedMps(byMp).map(m => m.source));
    if (!set.size) return null;
    return set.size === 1 ? [...set][0] : 'mixed';
  }
  function flagTitle(flags) {
    return flags.map(f => `${f.mp} ${FLAG_LABEL[f.metric] || f.metric}: Amazon ${f.amazon} vs Sellerboard ${f.sellerboard} (${f.delta > 0 ? '+' : ''}${f.delta}${f.deltaPct != null ? `, ${f.deltaPct}%` : ''})`).join('\n');
  }
  function flagBadge(flags, size = 'text-xs') {
    if (!flags || !flags.length) return '';
    return `<span class="${size} text-amber-400 cursor-help" title="Amazon and Sellerboard disagree on the days both have data. Sellerboard is shown.\n${flagTitle(flags)}">⚑${flags.length > 1 ? flags.length : ''}</span>`;
  }
  function sourceBadge(source) {
    if (!source) return '';
    const map = { sellerboard: ['Sellerboard', '#1a3a2a', '#4ade80'], mixed: ['Sellerboard + Amazon', '#3a2f1a', '#fbbf24'], amazon: ['Amazon', '#1e293b', '#94a3b8'] };
    const [label, bg, fg] = map[source] || map.amazon;
    return `<span style="background:${bg};color:${fg};font-size:9px;font-weight:600;padding:1px 6px;border-radius:3px;letter-spacing:0.04em" title="Source of the money metrics in this view. Sellerboard is shown wherever it has data; Amazon fills the rest.">${label}</span>`;
  }
  function mpBadge(code, extraStyle = '') {
    const s = MP_BADGE[code] || 'background:#2a2a2a;color:#888';
    return `<span style="${s};font-size:9px;font-weight:700;padding:1px 5px;border-radius:3px;letter-spacing:0.05em;vertical-align:middle;display:inline-block;${extraStyle}">${code}</span>`;
  }
  const storefrontFor = code => byCode(code)?.storefront || (code === 'US' ? 'https://www.amazon.com' : code === 'UK' ? 'https://www.amazon.co.uk' : 'https://www.amazon.ca');
  const sellerCentralFor = code => byCode(code)?.sellerCentral || (code === 'US' ? 'https://sellercentral.amazon.com' : code === 'UK' ? 'https://sellercentral.amazon.co.uk' : 'https://sellercentral.amazon.ca');
  const labelFor = code => byCode(code)?.label || ({ CA: 'Amazon.ca', US: 'Amazon.com', UK: 'Amazon.co.uk', WMCA: 'Walmart.ca' })[code] || code;

  // COGS per unit for an ASIN on a marketplace code. Sellerboard-derived
  // cost (brand.cogsSb, refreshed after every feed ingest, native currency)
  // is the source of truth; manual cogsPerMarketplace is the fallback where
  // Sellerboard has no data; the legacy single cost applies to the brand's
  // home marketplace last.
  function cogsFor(brand, asin, code) {
    const sb = brand?.cogsSb?.[asin]?.[code]?.unit;
    if (sb != null) return sb;
    const per = brand?.cogsPerMarketplace?.[asin]?.[code];
    if (per != null) return per;
    const home = (brand?.marketplace || 'CA').split(',')[0].trim();
    return code === home ? (brand?.cogs?.[asin] ?? 0) : 0;
  }
  // 'sellerboard' | 'manual' | 'legacy' | null — where cogsFor's value came from.
  function cogsSourceFor(brand, asin, code) {
    if (brand?.cogsSb?.[asin]?.[code]?.unit != null) return 'sellerboard';
    if (brand?.cogsPerMarketplace?.[asin]?.[code] != null) return 'manual';
    const home = (brand?.marketplace || 'CA').split(',')[0].trim();
    return code === home && brand?.cogs?.[asin] != null ? 'legacy' : null;
  }
  // A slice is "active" when any money moved on it — either sign. Fees go
  // NEGATIVE on FBA reimbursements and netProfit-only rows carry cost
  // adjustments; a `> 0` test silently dropped both (understated a Trimax
  // week by C$122 in the profit sums, found 2026-09-22).
  function activeSlice(m) {
    return !!m && ((m.units || 0) !== 0 || (m.sales || 0) !== 0 || (m.adSpend || 0) !== 0
      || (m.fees || 0) !== 0 || (m.refundAmount || 0) !== 0 || (m.promo || 0) !== 0 || (m.netProfit || 0) !== 0
      || (m.promoCredit || 0) !== 0 || (m.dealFees || 0) !== 0);
  }
  // Marketplaces with activity on a sku's byMp, as codes.
  function activeCodes(byMp) {
    return Object.values(byMp || {}).filter(activeSlice).map(m => m.code);
  }

  // Subscribe & Save under the current scope (2026-10-23: S&S ignored the
  // marketplace picker). Per-marketplace counts live in brand.asinSnsByMp
  // (persisted by saveSyncResults from the same date — a blob written before
  // the next sync lacks it, so scoped reads return null = an honest dash).
  // The summed asinSns view serves 'all'.
  function snsFor(brand, asin = null) {
    if (!brand) return null;
    if (!scoped()) {
      const src = brand.asinSns || {};
      if (asin != null) return src[asin] ?? null;
      const n = Object.values(src).reduce((a, x) => a + x, 0);
      return n || null;
    }
    const mp = byCode(state.filter);
    const store = mp && brand.asinSnsByMp ? brand.asinSnsByMp[mp.id] : null;
    if (!store) return null;
    if (asin != null) return store.subs?.[asin] ?? 0;
    return Object.values(store.subs || {}).reduce((a, x) => a + x, 0);
  }

  // Traffic (sessions / page views / Buy Box / CVR) under the current scope.
  // byMp slices carry per-marketplace traffic (daily_metrics_mp) since
  // 2026-10-23; the blended summary numbers serve 'all'. Scoped with no
  // per-marketplace rows in the range → nulls (dashes), never a blended
  // number passed off as a marketplace's.
  function trafficOf(obj) {
    const none = { sessions: null, pageViews: null, buyBox: null, cvr: null };
    if (!obj) return none;
    if (!scoped()) {
      return { sessions: obj.sessions ?? null, pageViews: obj.pageViews ?? null, buyBox: obj.buyBox ?? null, cvr: obj.avgCvr ?? obj.cvr ?? null };
    }
    const s = scopedMps(obj.byMp).find(m => m.sessions != null || m.buyBox != null || m.pageViews != null);
    if (!s) return none;
    return { sessions: s.sessions ?? null, pageViews: s.pageViews ?? null, buyBox: s.buyBox ?? null, cvr: s.avgCvr ?? s.cvr ?? null };
  }

  // ── Picker UI ──
  function ensureSelect() {
    let sel = document.getElementById('mpSwitch');
    if (sel) return sel;
    const tog = document.querySelector('.cur-toggle');
    if (!tog || !tog.parentNode) return null;
    sel = document.createElement('select');
    sel.id = 'mpSwitch';
    sel.className = 'rmc-select';
    sel.style.cssText = 'width:auto;color-scheme:dark;font-size:12px;padding:6px 10px';
    sel.title = 'Marketplace';
    const all = document.createElement('option');
    // Phones: the full label clipped mid-word in the wrapped nav row.
    all.value = 'all';
    all.textContent = (window.matchMedia && matchMedia('(max-width: 640px)').matches) ? '🌐 All' : '🌐 All marketplaces';
    sel.appendChild(all);
    sel.addEventListener('change', () => setFilter(sel.value));
    tog.parentNode.insertBefore(sel, tog);
    return sel;
  }
  function updateUI() {
    const sel = document.getElementById('mpSwitch');
    if (sel && sel.value !== state.filter) sel.value = state.filter;
  }
  function syncOptions() {
    const sel = ensureSelect();
    if (!sel) return;
    const present = new Set();
    for (const d of (state.datasets() || [])) for (const m of (d?.marketplaces || [])) present.add(m.code);
    // Options: registry actives, anything the loaded data carries, and the
    // persisted selection itself (so a UK choice survives a page whose data
    // hasn't arrived yet). A persisted code the registry has never heard of
    // is the only thing that falls back to All.
    const wanted = state.registry.filter(m => m.active || present.has(m.code) || m.code === state.filter);
    for (const code of present) if (!wanted.some(m => m.code === code)) wanted.push({ code, label: code, flag: '' });
    const options = () => Array.from(sel.options || []);
    const have = new Set(options().map(o => o.value));
    for (const m of wanted) {
      if (have.has(m.code)) continue;
      const opt = document.createElement('option');
      opt.value = m.code;
      opt.textContent = `${m.flag || ''} ${m.label}`.trim();
      sel.appendChild(opt);
      have.add(m.code);
    }
    if (state.filter !== 'all' && state.registry.length && !byCode(state.filter)) setFilter('all', { silent: true });
    updateUI();
  }
  function setFilter(v, { silent = false } = {}) {
    state.filter = v;
    try { localStorage.setItem('mpFilter', v); } catch {}
    updateUI();
    if (!silent && state.onChange) state.onChange(v);
  }
  async function init({ onChange, fx, currency, datasets } = {}) {
    if (onChange) state.onChange = onChange;
    if (fx) state.fx = fx;
    if (currency) state.currency = currency;
    if (datasets) state.datasets = datasets;
    ensureSelect();
    updateUI();
    try {
      state.registry = await fetch('/api/marketplaces').then(r => r.json());
    } catch (e) { console.warn('[MpScope] registry load failed:', e.message); }
    state.ready = true;
    syncOptions();
    return state.registry;
  }

  // Per-SKU economics in the DISPLAY currency — the one shared implementation
  // of the Sellerboard-first rule (brand.html/products.html mirror this):
  // every ACTIVE scoped slice Sellerboard-covered → Σ per-slice netProfit
  // (nets promos + refund costs); otherwise revenue − COGS − fees − ad spend
  // − posted refunds, null when fees are absent or a selling marketplace has
  // no unit cost. Returns { rev, units, adSpend, fees, feesKnown, cogs,
  // cogsOk, netProfit, estimated }.
  function skuNet(brand, s) {
    if (!s) return { rev: 0, units: 0, adSpend: 0, fees: null, feesKnown: false, cogs: 0, cogsOk: true, netProfit: null, estimated: false };
    const hasBy = s.byMp && Object.keys(s.byMp).length;
    if (hasBy) {
      let fees = 0, feesKnown = false, cogsTot = 0, cogsOk = true, refunds = 0, credit = 0, dealFees = 0;
      let npSb = 0, allSb = true, anyActive = false;
      const rev = sumMp(s.byMp, 'sales') || 0, units = sumMp(s.byMp, 'units') || 0, spend = sumMp(s.byMp, 'adSpend') || 0;
      for (const m of scopedMps(s.byMp)) {
        const legacyFees = m.code === 'CA' ? s.feesCad : m.code === 'US' ? s.feesUsd : null;
        const f = m.fees != null ? m.fees : legacyFees;
        if (f != null) { feesKnown = true; fees += toDisplay(f, m.currency); }
        if (activeSlice(m)) {
          anyActive = true;
          if (m.source === 'sellerboard' && m.netProfit != null) npSb += toDisplay(m.netProfit, m.currency);
          else allSb = false;
        }
        if (m.cogsSb != null && m.source === 'sellerboard') cogsTot += toDisplay(m.cogsSb, m.currency);
        else {
          const c = cogsFor(brand, s.asin, m.code);
          if (m.units > 0 && !(c > 0)) cogsOk = false;
          cogsTot += toDisplay(m.units * c, m.currency);
        }
        refunds += toDisplay(m.code === 'CA' ? (s.refundPostedCad || 0) : m.code === 'US' ? (s.refundPostedUsd || 0) : (m.refundAmount || 0), m.currency);
        // Brand promo credits (income) and event deal fees (cost): folded into
        // Sellerboard netProfit server-side, applied explicitly below.
        credit += toDisplay(m.promoCredit || 0, m.currency);
        dealFees += toDisplay(m.dealFees || 0, m.currency);
      }
      if (anyActive && allSb) return { rev, units, adSpend: spend, fees: feesKnown ? fees : null, feesKnown, cogs: cogsTot, cogsOk: true, netProfit: npSb, promoCredit: credit, dealFees, estimated: false };
      const netProfit = (feesKnown && cogsOk && cogsTot > 0) ? rev - cogsTot - fees - spend - refunds + credit - dealFees : null;
      return { rev, units, adSpend: spend, fees: feesKnown ? fees : null, feesKnown, cogs: cogsTot, cogsOk, netProfit, promoCredit: credit, dealFees, estimated: !!s.feesEstimated };
    }
    // Legacy CAD/USD pair (Today/Yesterday live endpoints).
    const uCa = s.unitsCad ?? s.unitsCa ?? 0, uUs = s.unitsUsd ?? s.unitsUs ?? 0;
    const cCa = cogsFor(brand, s.asin, 'CA'), cUs = cogsFor(brand, s.asin, 'US');
    const feesKnown = s.feesCad != null || s.feesUsd != null;
    const fees = feesKnown ? legacyNum(s.feesCad, s.feesUsd) : null;
    const cogsOk = (!(uCa > 0) || cCa > 0) && (!(uUs > 0) || cUs > 0);
    const rev = legacyNum(s.revenueCad, s.revenueUsd);
    const units = state.filter === 'CA' ? uCa : state.filter === 'US' ? uUs : scoped() ? 0 : (s.units ?? uCa + uUs);
    const cogsTot = legacyNum(uCa * cCa, uUs * cUs);
    const spend = legacyNum(s.spendCad, s.spendUsd);
    const refunds = legacyNum(s.refundPostedCad, s.refundPostedUsd);
    const netProfit = (feesKnown && cogsOk && cogsTot > 0) ? rev - cogsTot - fees - spend - refunds : null;
    return { rev, units, adSpend: spend, fees, feesKnown, cogs: cogsTot, cogsOk, netProfit, estimated: !!s.feesEstimated };
  }

  // Inventory for the current marketplace scope (Mike, 2026-12-03: UK parity).
  // brand.asinInventoryByMp holds one snapshot per marketplace (CA/US/UK);
  // sku.inventory is the CA+US blend. Scoped → that marketplace's stock
  // (CA/US fall back to the blend until the first per-marketplace snapshot;
  // other marketplaces show null = no data). All → CA+US blend plus every
  // non-CA/US marketplace's stock.
  // The two marketplaces the CA+US blend (sku.inventory) is built from —
  // fixed ids, so the All view can never double-count them even before the
  // registry has loaded (same pair as sync/marketplaces WIDE_TABLE_IDS).
  const BLEND_IDS = new Set(['A2EUQ1WTGCTBG2', 'ATVPDKIKX0DER']);
  function inventoryOf(brand, s, code) {
    const c = code || (scoped() ? state.filter : 'all');
    const store = brand && brand.asinInventoryByMp;
    const asin = s && s.asin;
    const blank = () => ({ onHand: 0, inbound: 0, reserved: 0, researching: 0, unfulfillable: 0 });
    if (c !== 'all') {
      const id = byCode(c)?.id;
      const mpStore = id && store && store[id];
      if (mpStore) return mpStore[asin] || blank();
      return (c === 'CA' || c === 'US') ? ((s && s.inventory) || null) : null;
    }
    let out = (s && s.inventory) ? { ...blank(), ...s.inventory } : null;
    if (store) {
      for (const [id, mpStore] of Object.entries(store)) {
        if (BLEND_IDS.has(id)) continue;   // CA/US already in the blend — never count twice
        const v = mpStore && mpStore[asin];
        if (!v) continue;
        out = out || blank();
        for (const k of ['onHand', 'inbound', 'reserved', 'researching', 'unfulfillable']) out[k] = (out[k] || 0) + (v[k] || 0);
      }
    }
    return out;
  }

  window.MpScope = {
    inventoryOf,
    state, init, setFilter, syncOptions, updateUI,
    filter: () => state.filter, scoped, byCode, displayCurrency, nativeCurrencyOf, curSym, locale,
    toCadRate, toDisplay, legacyNum, fmt, fmtIn,
    scopedMps, sumMp, scopedFlags, sourceOf, flagBadge, sourceBadge, mpBadge,
    storefrontFor, sellerCentralFor, labelFor, cogsFor, cogsSourceFor, activeCodes, activeSlice, skuNet, snsFor, trafficOf,
    CUR_SYM, CUR_LOCALE, MP_BADGE,
  };
})();
