// PayOnce for Node (0.8.0): one purchase, one payment sent. Free, runs in your process, no OMENZ call. Needs Node 22.13+ (node:sqlite).
// Same rules as the Python version: keep one signed payment per purchaseId, save it to a local file BEFORE sending it,
// and resend that same payment on every retry, in any process on this machine that uses the same store file.
//
//   import { PayOnce, x402Signer } from "omenz-authorize/pay-once";
//   const buyer = new PayOnce(x402Signer(client), { maxPriceUsd: 0.05, store: "payments.db" });
//   const resp = await buyer.request("order-1042", "https://api.example.com/x402/search", { method: "POST", json: { q: "x" } });
//
// Scope: x402 v2, "exact" scheme, EIP-3009 USDC on Base. Use separate store files for Python and Node workers.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const BASE = "eip155:8453";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const FINAL_MARGIN_S = 10;
const UNBOUND = new Set(["authorization", "cookie", "user-agent", "traceparent", "tracestate", "x-request-id", "date"]);   // may change between retries
const OPTIONS = new Set(["method", "headers", "body", "json", "timeoutMs"]);

/** .record is what the store knows about the purchase (never the signed payment). .response is the seller's answer, if any. */
export class PayOnceError extends Error {
  constructor(message, { record = null, response = null, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name; this.record = record; this.response = response;
  }
}
/** This call sent no payment: the quote, the signature or the request broke a rule. */
export class PaymentRefused extends PayOnceError {}
/** Another worker has this purchase. This call sent no payment. */
export class PaymentInProgress extends PayOnceError {}
/** The payment was sent and no success came back. Call again with the same purchaseId: the SAME payment is resent. */
export class PaymentUncertain extends PayOnceError {}
/** The seller already answered this purchase with success. Nothing was sent. */
export class AlreadyPaid extends PayOnceError {}

const unb64 = (s) => JSON.parse(Buffer.from(s, "base64").toString("utf8"));
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const DIGITS = /^[0-9]{1,30}$/;
const amountOf = (v) => { if (!DIGITS.test(String(v))) throw new Error("bad amount"); return BigInt(v); };

/** Adapter for the x402 SDK: x402Client (from @x402/core/client or @x402/fetch) -> the sign function PayOnce needs. */
export const x402Signer = (client) => async (paymentRequired) =>
  Buffer.from(JSON.stringify(await client.createPaymentPayload(paymentRequired))).toString("base64");

function prepare(url, init) {
  for (const k of Object.keys(init)) if (!OPTIONS.has(k)) throw new TypeError(`unsupported option "${k}" (use ${[...OPTIONS].join(", ")})`);
  const headers = new Headers(init.headers);
  for (const h of ["payment-signature", "x-payment"]) if (headers.has(h)) throw new TypeError("don't pass a payment header: PayOnce signs and records the payment itself");
  const bound = [...headers].filter(([k]) => !UNBOUND.has(k));
  let { body } = init;
  if (init.json !== undefined) {
    if (body !== undefined) throw new TypeError("pass json or body, not both");
    body = JSON.stringify(init.json);
    if (body === undefined) throw new TypeError("json can't be serialized");
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }
  if (body instanceof URLSearchParams) {
    body = body.toString();
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
  }
  if (typeof body === "string" || body instanceof Uint8Array) body = Buffer.from(body);   // a copy: later changes to the caller's buffer don't count
  else if (body === undefined || body === null) body = null;
  else throw new TypeError("this body can't be resent safely: pass json, a string, URLSearchParams or bytes");
  const method = String(init.method || "GET").toUpperCase();
  const href = new URL(url).href;
  const fp = createHash("sha256").update(JSON.stringify([method, href, bound]) + "\n").update(body ?? "").digest("hex");
  return { method, href, headers, body, fp, timeoutMs: init.timeoutMs ?? 60_000 };
}

async function send(req, payment) {
  const headers = new Headers(req.headers);
  if (payment) headers.set("PAYMENT-SIGNATURE", payment);
  // redirect "manual": a payment is never carried across a redirect. The body is read here, so a cut-off answer counts as no answer.
  const r = await fetch(req.href, { method: req.method, headers, body: req.body ?? undefined, redirect: "manual", signal: AbortSignal.timeout(req.timeoutMs) });
  const bytes = await r.arrayBuffer();
  const out = new Headers(r.headers);
  out.delete("content-encoding"); out.delete("content-length");
  return new Response([204, 205, 304].includes(r.status) ? null : bytes, { status: r.status, statusText: r.statusText, headers: out });
}

function readQuote(resp, maxMicros) {
  let pr;
  try { pr = unb64(resp.headers.get("payment-required")); if (!Array.isArray(pr.accepts)) throw new Error(); }
  catch { throw new PaymentRefused("the seller's 402 has no readable x402 v2 PAYMENT-REQUIRED header", { response: resp }); }
  const usable = pr.accepts.filter((a) => {
    try {
      return a.scheme === "exact" && a.network === BASE && same(a.asset, USDC) && typeof a.payTo === "string" && amountOf(a.amount) > 0n
        && (a.extra?.assetTransferMethod ?? "eip3009") === "eip3009";
    } catch { return false; }
  });
  if (!usable.length) throw new PaymentRefused("no 'exact' USDC-on-Base (EIP-3009) option in the seller's quote", { response: resp });
  const want = usable.reduce((m, a) => (amountOf(a.amount) < amountOf(m.amount) ? a : m));
  if (amountOf(want.amount) > maxMicros)
    throw new PaymentRefused(`the seller asks $${Number(want.amount) / 1e6}, over your max $${Number(maxMicros) / 1e6}`, { response: resp });
  return { quote: { ...pr, accepts: [want] }, want: { ...want } };
}

function checkSignature(header, want) {
  let a, good;
  try {
    const d = unb64(header), c = d.accepted;
    a = d.payload.authorization;
    good = d.x402Version === 2 && c.scheme === "exact" && c.network === want.network && same(c.asset, want.asset) && same(c.payTo, want.payTo)
      && amountOf(c.amount) === amountOf(want.amount) && same(a.to, want.payTo) && amountOf(a.value) === amountOf(want.amount)
      && /^0x[0-9a-f]{64}$/i.test(a.nonce) && /^0x[0-9a-f]{40}$/i.test(a.from) && Number(a.validBefore) > 0 && Number.isSafeInteger(Number(a.validBefore))
      && /^0x([0-9a-f]{2}){65,}$/i.test(d.payload.signature);
  } catch { throw new PaymentRefused("the signer did not return an EIP-3009 x402 payment; nothing was sent"); }
  if (!good) throw new PaymentRefused("the signed payment does not match the quote (payee, amount, network or asset); nothing was sent");
  return a;
}

const publicRow = (r) => r ? { purchaseId: r.id, state: r.state, payer: r.payer, payTo: r.pay_to, amountUsd: r.micros === null ? null : r.micros / 1e6,
  nonce: r.nonce, validBefore: r.valid_before, sends: r.sends, paymentResponse: r.receipt } : null;

export class PayOnce {
  #sign; #store; #max; #claimSeconds; #clock;
  /** sign(paymentRequired) -> PAYMENT-SIGNATURE header value (or a promise of it). */
  constructor(sign, { maxPriceUsd, store = "omenz_payments.db", claimSeconds = 60, clock = () => Date.now() / 1000 } = {}) {
    if (typeof sign !== "function") throw new TypeError("sign must be a function (see x402Signer)");
    if (typeof maxPriceUsd !== "number" || !(maxPriceUsd > 0) || maxPriceUsd > 1e9) throw new TypeError("maxPriceUsd is required: the most you'd pay for one purchase");
    if (store === ":memory:" || !store) throw new TypeError("store must be a file: the record has to survive a crash");
    this.#sign = sign; this.#store = String(store); this.#max = BigInt(Math.floor(maxPriceUsd * 1e6 + 1e-6)); this.#claimSeconds = claimSeconds; this.#clock = clock;
    closeSync(openSync(this.#store, "a", 0o600));
    this.#tx((db) => db.exec("CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, fp TEXT NOT NULL, state TEXT NOT NULL, token TEXT, claimed_at REAL, " +
      "header TEXT, payer TEXT, pay_to TEXT, micros INTEGER, nonce TEXT, valid_before INTEGER, sends INTEGER NOT NULL DEFAULT 0, receipt TEXT)"));
  }

  #tx(fn) {   // fn is synchronous: one writer at a time, across processes
    const db = new DatabaseSync(this.#store);
    try {
      db.exec("PRAGMA busy_timeout=30000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      try { const out = fn(db); db.exec("COMMIT"); return out; }
      catch (e) { try { db.exec("ROLLBACK"); } catch {} throw e; }
    } finally { db.close(); }
  }
  #row(id) { return this.#tx((db) => db.prepare("SELECT * FROM purchases WHERE id=?").get(id)) ?? null; }

  /** null if unknown, else { state: SIGNING | SENT | PAID, payer, payTo, amountUsd, nonce, validBefore, sends, paymentResponse }. */
  status(purchaseId) { return publicRow(this.#row(String(purchaseId))); }

  /** init: method, headers, json or body, timeoutMs. Resolves to a Response on success, or to any answer that needed no payment. */
  async request(purchaseId, url, init = {}) {
    if ((typeof purchaseId !== "string" && typeof purchaseId !== "number") || purchaseId === "") throw new TypeError("purchaseId is required: your own stable id for this purchase (order, task or job id)");
    const id = String(purchaseId), req = prepare(url, init);
    let row = this.#row(id);
    if (row && row.fp !== req.fp) throw new PaymentRefused("this purchaseId was already used for a different request", { record: publicRow(row) });
    if (!row || row.state === "SIGNING") {
      const first = await send(req);
      if (first.status !== 402) return first;
      row = await this.#signOnce(id, req.fp, first);
    }
    if (row?.state === "PAID") throw new AlreadyPaid("this purchase already succeeded; nothing was sent", { record: publicRow(row) });
    return this.#pay(id, req, row);
  }

  async #signOnce(id, fp, resp) {
    const { quote, want } = readQuote(resp, this.#max);
    const token = randomUUID(), now = this.#clock();
    const other = this.#tx((db) => {
      const r = db.prepare("SELECT * FROM purchases WHERE id=?").get(id);
      if (r && r.fp !== fp) throw new PaymentRefused("this purchaseId was already used for a different request", { record: publicRow(r) });
      if (r && r.state !== "SIGNING") return r;   // another worker signed while we asked for the price: use its payment
      const age = r ? now - r.claimed_at : null;
      if (r && age >= 0 && age < this.#claimSeconds) throw new PaymentInProgress("another worker is signing this purchase", { record: publicRow(r) });
      // an old SIGNING claim was never sent (a payment is saved before it is sent), so taking it over is safe
      db.prepare("INSERT OR REPLACE INTO purchases (id, fp, state, token, claimed_at) VALUES (?,?,'SIGNING',?,?)").run(id, fp, token, now);
      return null;
    });
    if (other) return other;
    let header, a;
    try { header = String(await this.#sign(quote)); a = checkSignature(header, want); }
    catch (e) {   // never sent: free the claim
      this.#tx((db) => db.prepare("DELETE FROM purchases WHERE id=? AND token=? AND state='SIGNING'").run(id, token));
      throw e;
    }
    const saved = this.#tx((db) => db.prepare("UPDATE purchases SET state='SENT', header=?, payer=?, pay_to=?, micros=?, nonce=?, valid_before=? WHERE id=? AND token=? AND state='SIGNING'")
      .run(header, a.from, a.to, Number(a.value), a.nonce, Number(a.validBefore), id, token).changes);
    if (Number(saved) !== 1) throw new PaymentInProgress("signing took too long and another worker took over; this signature was discarded unsent", { record: this.status(id) });
    return this.#row(id);
  }

  async #pay(id, req, row) {
    const state = this.#tx((db) => {   // re-read under the lock: it may have been paid or released since
      const cur = db.prepare("SELECT state, header FROM purchases WHERE id=?").get(id);
      if (!cur || !row || cur.header !== row.header) return "CHANGED";
      if (cur.state !== "PAID") db.prepare("UPDATE purchases SET sends=sends+1 WHERE id=?").run(id);
      return cur.state;
    });
    if (state === "CHANGED") throw new PaymentInProgress("this purchase changed while we were about to send; call again");
    if (state === "PAID") throw new AlreadyPaid("this purchase already succeeded; nothing was sent", { record: this.status(id) });
    let resp;
    try { resp = await send(req, row.header); }
    catch (cause) {
      throw new PaymentUncertain(`no answer after sending the payment (${cause?.name || "error"}). Call again with the same purchaseId: the same payment is resent, not a new one`, { record: this.status(id), cause });
    }
    if (!resp.ok) throw new PaymentUncertain(`the seller answered ${resp.status} to the payment. It may or may not have settled; no new payment will be signed for this purchaseId`, { record: this.status(id), response: resp });
    this.#tx((db) => db.prepare("UPDATE purchases SET state='PAID', receipt=? WHERE id=? AND header=?").run(resp.headers.get("payment-response"), id, row.header));
    return resp;
  }

  /** Allow a NEW signature for a purchase that never settled. chainState(payer, nonce, validBefore) -> { used, blockTime } read at one block.
   *  Released only if unused at a block whose own time is past the payment's expiry. The local clock is never trusted here. */
  async release(purchaseId, chainState) {
    const row = this.#row(String(purchaseId));
    if (!row || row.state !== "SENT") throw new PaymentRefused("only a sent, unconfirmed payment can be released", { record: publicRow(row) });
    const { used, blockTime } = await chainState(row.payer, row.nonce, row.valid_before);
    if (used !== false) throw new PaymentRefused("the payment was used on-chain, or that could not be ruled out. Ask the seller for the result", { record: publicRow(row) });
    if (!Number.isSafeInteger(blockTime)) throw new PaymentRefused("chainState gave no block time; nothing was released", { record: publicRow(row) });
    const left = row.valid_before + FINAL_MARGIN_S - blockTime;
    if (left > 0) throw new PaymentRefused(`the signed payment can still settle; try again in about ${left}s`, { record: publicRow(row) });
    const gone = this.#tx((db) => db.prepare("DELETE FROM purchases WHERE id=? AND header=? AND state='SENT'").run(row.id, row.header).changes);
    if (Number(gone) !== 1) throw new PaymentRefused("this purchase changed while the chain was being checked; nothing was released", { record: this.status(row.id) });
  }
}

/** Free check against a Base RPC: USDC.authorizationState(payer, nonce) and the time of that same block. */
export function baseChainState(rpcUrl = "https://mainnet.base.org") {
  const rpc = async (method, params) => {
    const r = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(20_000) });
    const out = r.ok ? (await r.json()).result : null;
    if (!out) throw new Error(`the Base RPC gave no result for ${method}; try again`);
    return out;
  };
  return async (payer, nonce) => {
    const data = "0xe94a0102" + payer.slice(2).toLowerCase().padStart(64, "0") + nonce.slice(2).toLowerCase().padStart(64, "0");
    const block = await rpc("eth_getBlockByNumber", ["latest", false]);
    const out = await rpc("eth_call", [{ to: USDC, data }, block.number]);
    if (!/^0x[0-9a-f]{64}$/i.test(out)) throw new Error("unexpected RPC answer");
    return { used: BigInt(out) !== 0n, blockTime: Number(block.timestamp) };
  };
}

/** Same check through OMENZ Settlement Status ($0.005 over x402, paid by payingFetch), for agents without an RPC. */
export function omenzChainState(payingFetch, url = "https://www.omenz.org/api/tollbooth/v1/settlement/status") {
  return async (payer, nonce, validBefore) => {
    const r = await payingFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ authorization: { from: payer, nonce, validBefore } }) });
    if (r.status !== 200) throw new Error(`OMENZ Settlement Status answered ${r.status}`);
    const d = await r.json();
    if (!["USED", "PENDING", "EXPIRED_UNUSED"].includes(d.verdict) || !d.chain_time) throw new Error(`OMENZ Settlement Status could not tell: ${d.verdict}`);
    return { used: d.verdict === "USED", blockTime: Number(d.chain_time) };
  };
}
