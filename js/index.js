// omenz-authorize (JS): run OMENZ Authorize before every x402 payment your agent makes.
// Pass the x402-paying fetch you already use (e.g. from your x402 SDK). No keys leave your process.
//
//   import { authorizedFetch } from "omenz-authorize";
//   const pay = authorizedFetch(fetchWithPayment, { maxPriceUsd: 0.05, policy: { daily_cap_usd: 5 } });
//   const { response, authorization } = await pay("https://api.example.com/x402/search", { method: "POST", body: JSON.stringify({ q: "..." }) });

export const AUTHORIZE_URL = "https://www.omenz.org/api/tollbooth/v1/authorize";

export class AuthorizationError extends Error {
  constructor(kind, result) {
    const reasons = (kind === "DECLINE" ? result.decline_reasons : result.review_reasons) || [];
    super(`OMENZ Authorize ${kind}: ${reasons.join("; ") || "no reason given"}`);
    this.kind = kind;
    this.result = result;
  }
}

export async function authorize(payingFetch, url, method = "GET", checks = {}, authorizeUrl = AUTHORIZE_URL) {
  const body = { url, method: method.toUpperCase() };
  for (const [k, v] of Object.entries(checks)) if (v !== undefined && v !== null) body[k] = v;
  const r = await payingFetch(authorizeUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 402) throw new Error("the fetch did not pay the OMENZ authorization (is it an x402-paying fetch with USDC on Base?)");
  if (r.status >= 400) throw new Error(`OMENZ Authorize error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

export function authorizedFetch(payingFetch, opts = {}) {
  const { maxPriceUsd, expectedPayTo, networks, policy, passportToken, allowReview = false, authorizeUrl = AUTHORIZE_URL, onAuthorization } = opts;
  let spentTodayUsd = 0;
  return async function pay(url, init = {}) {
    const checks = { max_price_usd: maxPriceUsd, expected_pay_to: expectedPayTo, networks, policy, passport_token: passportToken };
    if (policy) checks.spend = { spent_today_usd: spentTodayUsd };
    const res = await authorize(payingFetch, url, init.method || "GET", checks, authorizeUrl);
    if (onAuthorization) await onAuthorization(res);
    if (res.decision === "DECLINE") throw new AuthorizationError("DECLINE", res);
    if (res.decision === "REVIEW" && !allowReview) throw new AuthorizationError("REVIEW", res);
    if (res.decision !== "APPROVE" && res.decision !== "REVIEW") throw new Error("unexpected authorization result");
    const response = await payingFetch(url, init);
    const amt = res.authorization && res.authorization.amount_usd;
    if (response.status < 400 && amt) spentTodayUsd += Number(amt);
    return { response, authorization: res };
  };
}

// ---------------------------------------------------------------- OMENZ Checkout (0.2.0)
// One wrapper = the whole buyer layer around every payment: checkout/open (cheapest working seller if you only
// say what you need, Authorize, seller track record, Shared Budget draw) -> pay only on GO -> checkout/close
// (settlement verified on Base, delivery checked, signed receipt, budget refund if unpaid, seller record).
//
//   import { checkoutFetch } from "omenz-authorize";
//   const buy = checkoutFetch(fetchWithPayment, { maxPriceUsd: 0.05, budgetId, budgetKey, agent: "worker-3" });
//   const { response, data, checkout, receipt } = await buy("https://api.example.com/x402/search", { method: "POST", body: "{...}" });
//   const r2 = await buy({ q: "token price" });   // let OMENZ pick the cheapest seller that answers right now

export const CHECKOUT_BASE = "https://www.omenz.org/api/tollbooth/v1/checkout";

export class CheckoutStopped extends Error {
  constructor(result) {
    super(`OMENZ Checkout ${result.decision}: ${(result.reasons || []).join("; ") || "no reason given"}`);
    this.kind = result.decision;
    this.result = result;
  }
}

async function omenz(payingFetch, url, body, headers = {}) {
  const r = await payingFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (r.status === 402) throw new Error("the fetch did not pay OMENZ Checkout (is it an x402-paying fetch with USDC on Base?)");
  if (r.status >= 400) throw new Error(`OMENZ Checkout error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}

export function checkoutFetch(payingFetch, opts = {}) {
  const { maxPriceUsd, expectedPayTo, policy, budgetId, budgetKey, agent, jobId, allowReview = false,
          creditId, creditKey, base = CHECKOUT_BASE, onCheckout } = opts;
  const credit = creditId && creditKey ? { "x-credit-id": creditId, "x-credit-key": creditKey } : null;
  const hdr = { ...(budgetKey ? { "x-budget-key": budgetKey } : {}), ...(credit || {}) };
  const path = (side) => `${base}/${side}${credit ? "/credit" : ""}`;
  return async function buy(target, init = {}) {
    const need = typeof target === "string" ? { url: target } : { q: target.q };
    const opened = await omenz(payingFetch, path("open"), {
      ...need, method: (init.method || "GET").toUpperCase(), max_price_usd: maxPriceUsd, expected_pay_to: expectedPayTo,
      policy, budget_id: budgetId, agent, job_id: jobId, purpose: init.purpose }, hdr);
    if (onCheckout) await onCheckout("open", opened);
    if (opened.decision === "STOP" || (opened.decision === "REVIEW" && !allowReview)) throw new CheckoutStopped(opened);
    const { purpose, ...fetchInit } = init;
    let response;
    try {
      response = await payingFetch(opened.pay.url, fetchInit);
    } catch (e) {
      await omenz(payingFetch, path("close"), { checkout_id: opened.checkout_id, not_paid: true }, hdr).catch(() => {});
      throw e;
    }
    let data = null;
    try { data = await response.clone().json(); } catch { try { data = await response.clone().text(); } catch {} }
    const pr = response.headers && (response.headers.get("payment-response") || response.headers.get("x-payment-response"));
    const closeBody = pr ? { checkout_id: opened.checkout_id, payment_response: pr, delivered: data }
                         : { checkout_id: opened.checkout_id, not_paid: response.status !== 200, delivered: data };
    const receipt = await omenz(payingFetch, path("close"), closeBody, hdr);
    if (onCheckout) await onCheckout("close", receipt);
    return { response, data, checkout: opened, receipt };
  };
}

// ---------------------------------------------------------------- OMENZ Transaction Guard / Control Plane (0.3.0)
// One wrapper = every payment your agent makes goes AUTHORITY -> BUDGET -> SELLER -> PRICE -> DUPLICATE CHECK
// (POST /v1/guard) -> pay only on GO -> SETTLED -> DELIVERY VERIFIED -> RECEIPT (checkout/close).
// If the paid request throws (timeout / network), it asks Settlement Rescue before you ever pay again.
//
//   import { guardFetch } from "omenz-authorize";
//   const buy = guardFetch(fetchWithPayment, { payer: myWalletAddress, maxPriceUsd: 0.05, budgetId, budgetKey });
//   const { data, receipt, guard } = await buy("https://api.example.com/x402/price", { purpose: "BTC price" });
//   const r2 = await buy({ need: "token price" });   // OMENZ Market picks the working seller, then guards it

export const OMENZ_V1 = "https://www.omenz.org/api/tollbooth/v1";

export class GuardStopped extends Error {
  constructor(result) {
    super(`OMENZ Guard ${result.decision}: ${(result.reasons || []).join("; ") || "no reason given"}`);
    this.kind = result.decision;
    this.result = result;
  }
}

// 0.4.0 free local pre-checks (no network, no fee). A failure throws GuardStopped with source "local" and costs nothing.
// Every call that passes still goes through the paid OMENZ Guard.
export class LocalChecks {
  constructor({ dedupeSeconds = 120, allowHosts, blockHosts, maxPriceUsd, dailyCapUsd, clock } = {}) {
    this.dedupeSeconds = dedupeSeconds || 0; this.maxPriceUsd = maxPriceUsd; this.dailyCapUsd = dailyCapUsd;
    this.allow = allowHosts ? new Set(allowHosts.map((h) => h.toLowerCase())) : null;
    this.block = new Set((blockHosts || []).map((h) => h.toLowerCase()));
    this.clock = clock || (() => Date.now() / 1000);
    this.seen = new Map(); this.spent = 0; this.day = null;
  }
  static canon(v) {   // canonical JSON: keys sorted at every depth (nested fields count)
    if (Array.isArray(v)) return `[${v.map((x) => LocalChecks.canon(x)).join(",")}]`;
    if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${LocalChecks.canon(v[k])}`).join(",")}}`;
    return JSON.stringify(v) ?? "null";
  }
  static key(method, url, body) {
    const head = `${method.toUpperCase()} ${url}`;
    if (body === undefined || body === null) return `${head} N`;
    let b = body;
    if (typeof URLSearchParams !== "undefined" && b instanceof URLSearchParams) b = b.toString();
    else if (typeof b === "object" && !Array.isArray(b) && Object.getPrototypeOf(b) !== Object.prototype)
      return null;   // FormData, Blob, streams, buffers: no reliable content key, so no local dedupe (the server Guard still checks)
    if (typeof b === "string") { try { return `${head} J${LocalChecks.canon(JSON.parse(b))}`; } catch { return `${head} S${b}`; } }
    return `${head} J${LocalChecks.canon(b)}`;   // JSON null -> "Jnull", distinct from no body
  }
  check(method, url, body, quotedPriceUsd) {
    const now = this.clock();
    let host = "";
    try { host = new URL(url).hostname.toLowerCase(); } catch {}
    const stop = (why) => ({ decision: "STOP", source: "local", reasons: [why], fee_usd: 0 });
    if (this.block.has(host)) return stop(`host ${host} is on your block list`);
    if (this.allow && !this.allow.has(host)) return stop(`host ${host} is not on your allow list`);
    const q = quotedPriceUsd === undefined || quotedPriceUsd === null ? null : Number(quotedPriceUsd);
    if (q !== null && this.maxPriceUsd != null && q > Number(this.maxPriceUsd)) return stop(`quoted $${q} is over your max $${this.maxPriceUsd}`);
    const day = new Date(now * 1000).toISOString().slice(0, 10);
    if (day !== this.day) { this.day = day; this.spent = 0; }
    if (q !== null && this.dailyCapUsd != null && this.spent + q > Number(this.dailyCapUsd))
      return stop(`daily cap $${this.dailyCapUsd} would be exceeded (spent $${Math.round(this.spent * 1e6) / 1e6} today in this process)`);
    this.seen = new Map([...this.seen].filter(([, t]) => now - t < this.dedupeSeconds));
    const k = LocalChecks.key(method, url, body);
    if (k !== null && this.dedupeSeconds && this.seen.has(k))
      return stop(`duplicate: the same ${method.toUpperCase()} to this URL with the same body was paid ${Math.floor(now - this.seen.get(k))}s ago (window ${this.dedupeSeconds}s)`);
    return null;
  }
  overCap(priceUsd) {   // after Guard reports the seller's real price: max price, then daily cap
    if (priceUsd === undefined || priceUsd === null) return null;
    let why = null;
    if (this.maxPriceUsd != null && Number(priceUsd) > Number(this.maxPriceUsd)) why = `the seller's price $${priceUsd} is over your max $${this.maxPriceUsd}`;
    else if (this.dailyCapUsd != null && this.spent + Number(priceUsd) > Number(this.dailyCapUsd))
      why = `daily cap $${this.dailyCapUsd} would be exceeded by the seller's price $${priceUsd} (spent $${Math.round(this.spent * 1e6) / 1e6} today in this process)`;
    return why ? { decision: "STOP", source: "local_after_guard", note: "the Guard call itself was charged; the seller was not paid", reasons: [why] } : null;
  }
  record(method, url, body, priceUsd) {
    const k = LocalChecks.key(method, url, body);
    if (k !== null) this.seen.set(k, this.clock());
    if (priceUsd !== undefined && priceUsd !== null) this.spent += Number(priceUsd);
  }
}

export function guardFetch(payingFetch, opts = {}) {
  const { payer, maxPriceUsd, budgetId, budgetKey, agent, allowCaution = false, creditId, creditKey, base = OMENZ_V1, onEvent,
    dedupeSeconds = 120, allowHosts, blockHosts, dailyCapUsd } = opts;
  const local = new LocalChecks({ dedupeSeconds, allowHosts, blockHosts, maxPriceUsd, dailyCapUsd });
  const credit = creditId && creditKey ? { "x-credit-id": creditId, "x-credit-key": creditKey } : null;
  const hdr = { ...(budgetKey ? { "x-budget-key": budgetKey } : {}), ...(credit || {}) };
  const call = (path, body) => omenz(payingFetch, `${base}/${path}`, body, hdr);
  return async function buy(target, init = {}) {
    if (target instanceof URL) target = target.href;
    const { purpose, quotedPriceUsd, ...fetchInit } = init;
    let g;
    const method = (fetchInit.method || "GET").toUpperCase();
    if (typeof target === "string") {
      const bad = local.check(method, target, fetchInit.body, quotedPriceUsd);
      if (bad) { if (onEvent) await onEvent("guard", bad); throw new GuardStopped(bad); }   // free: no OMENZ call, no fee
      g = await call(credit ? "guard/credit" : "guard", { url: target, method: (fetchInit.method || "GET").toUpperCase(), payer,
        max_price_usd: maxPriceUsd, quoted_price_usd: quotedPriceUsd, budget_id: budgetId, agent, purpose });
    } else {
      const job = await call("market/job/guarded", { need: target.need || target.q, max_price_usd: maxPriceUsd, payer, budget_id: budgetId, purpose });
      g = { ...(job.guard || {}), market: job };
      if (!job.pick) g = { decision: "STOP", reasons: ["no working provider found"], market: job };
      else if (!g.pay) g.pay = { url: job.pick.url, method: job.pick.method };
    }
    if (onEvent) await onEvent("guard", g);
    if (g.decision === "STOP" || (g.decision === "CAUTION" && !allowCaution)) throw new GuardStopped(g);
    // an attempt counts even if it throws: a blind retry is exactly what dedupe stops
    if (typeof target === "string") {
      const late = local.overCap(g.pay.amount_usd);   // the quote can be lower than the seller's real price
      if (late) { late.guard = g; if (onEvent) await onEvent("guard", late); throw new GuardStopped(late); }
    }
    if (typeof target === "string") local.record(method, target, fetchInit.body, g.pay.amount_usd ?? quotedPriceUsd);
    let response;
    try {
      response = await payingFetch(g.pay.url, fetchInit);
    } catch (e) {
      const rescue = await call("settlement/rescue", { payer, pay_to: g.pay.pay_to, amount_usd: g.pay.amount_usd }).catch(() => null);
      if (onEvent) await onEvent("rescue", rescue);
      e.omenzRescue = rescue;
      throw e;
    }
    let data = null;
    try { data = await response.clone().json(); } catch { try { data = await response.clone().text(); } catch {} }
    const pr = response.headers && (response.headers.get("payment-response") || response.headers.get("x-payment-response"));
    const receipt = g.checkout_id ? await call(credit ? "checkout/close/credit" : "checkout/close",
      pr ? { checkout_id: g.checkout_id, payment_response: pr, delivered: data }
         : { checkout_id: g.checkout_id, not_paid: response.status !== 200, delivered: data }) : null;
    if (onEvent) await onEvent("close", receipt);
    return { response, data, guard: g, receipt };
  };
}

export const SEND_CHECK_URL = "https://www.omenz.org/api/tollbooth/v1/send/check";

// OMENZ Send Check ($0.005 over x402) before your agent sends USDC/ETH on Base: SEND / CAUTION / STOP.
// STOP (sanctioned recipient, address poisoning vs your past payees, token-contract recipient, low balance) throws;
// CAUTION throws too unless allowCaution. Never signs or moves money.
export async function sendCheck(payingFetch, { to, amount, asset = "USDC", from, allowCaution = false, url = SEND_CHECK_URL } = {}) {
  const body = { to, asset };
  if (amount !== undefined) body.amount = amount;
  if (from) body.from = from;
  const r = await payingFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (r.status === 402) throw new Error("the fetch did not pay OMENZ Send Check (is it an x402-paying fetch with USDC on Base?)");
  if (r.status >= 400) throw new Error(`OMENZ Send Check error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const res = await r.json();
  if (res.verdict === "STOP" || (res.verdict === "CAUTION" && !allowCaution)) {
    const e = new Error(`OMENZ Send Check ${res.verdict}: ${(res.stop_reasons || res.caution_reasons || []).join("; ")}`);
    e.result = res;
    throw e;
  }
  return res;
}

async function _ok(r, what) {
  if (r.status === 402) throw new Error(`the fetch did not pay ${what} (is it an x402-paying fetch with USDC on Base?)`);
  if (r.status >= 400) throw new Error(`${what} error ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return r.json();
}
const _json = (method, body, headers = {}) => ({ method, headers: { "Content-Type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });

// OMENZ prepaid credits: pay once ($1 or $5), then Authorize from the balance at 2% of the checked payment (min $0.0003).
export class Credits {
  constructor(creditId, creditKey, base = OMENZ_V1) { Object.assign(this, { creditId, creditKey, base }); }
  get headers() { return { "X-Credit-Id": this.creditId, "X-Credit-Key": this.creditKey }; }
  static async buy(payingFetch, dollars = 1, base = OMENZ_V1) {
    if (![1, 5].includes(dollars)) throw new Error("dollars must be 1 or 5");
    const d = await _ok(await payingFetch(`${base}/credits/buy-${dollars}`, _json("POST", {})), "OMENZ credits");
    return new Credits(d.credit_id, d.credit_key, base);
  }
  async balance(fetchFn = fetch) { return _ok(await fetchFn(`${this.base}/credits/balance`, { headers: this.headers }), "OMENZ credits balance"); }
  async authorize(fetchFn, url, method = "GET", checks = {}, { allowReview = false } = {}) {
    const res = await _ok(await fetchFn(`${this.base}/authorize/credit`, _json("POST", { url, method, ...checks }, this.headers)), "OMENZ Authorize (credits)");
    if (res.decision === "DECLINE" || (res.decision === "REVIEW" && !allowReview)) throw new AuthorizationError(res.decision, res);
    return res;
  }
}

// OMENZ Job Jacket: minimum working state for one job; checkout = lease for a shift, checkin = new version. $0.002 per call.
export class Jacket {
  constructor(jacketId, jacketKey, base = OMENZ_V1) { Object.assign(this, { jacketId, jacketKey, base }); }
  get headers() { return { "X-Jacket-Id": this.jacketId, "X-Jacket-Key": this.jacketKey }; }
  static async create(payingFetch, objective, spec = {}, base = OMENZ_V1) {
    const d = await _ok(await payingFetch(`${base}/jacket/create`, _json("POST", { objective, ...spec })), "OMENZ Job Jacket");
    return new Jacket(d.jacket_id, d.jacket_key, base);
  }
  async checkout(payingFetch, worker, opts = {}) { return _ok(await payingFetch(`${this.base}/jacket/checkout`, _json("POST", { worker, ...opts }, this.headers)), "OMENZ Job Jacket checkout"); }
  async checkin(payingFetch, worker, update = {}, ledgerKey) {
    return _ok(await payingFetch(`${this.base}/jacket/checkin`, _json("POST", { worker, ...update }, { ...this.headers, ...(ledgerKey ? { "X-Ledger-Key": ledgerKey } : {}) })), "OMENZ Job Jacket checkin");
  }
  async history(payingFetch) { return _ok(await payingFetch(`${this.base}/jacket/history`, { headers: this.headers }), "OMENZ Job Jacket history"); }
}
