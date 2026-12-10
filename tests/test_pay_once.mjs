// PayOnce for Node: real x402 SDK signatures (throwaway unfunded key) against a local seller that settles each nonce once. No network, no money.
// Needs: npm i --no-save @x402/core @x402/evm viem
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { PayOnce, x402Signer } from "omenz-authorize/pay-once";

const signer = (key, log, delay = 0) => {
  const inner = x402Signer(new x402Client().register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(key))));
  return async (pr) => { log?.push(1); await sleep(delay); return inner(pr); };
};
const [, , mode, wUrl, wStore, wKey] = process.argv;
if (mode === "worker") {   // a separate process racing for the same purchase
  const b = new PayOnce(signer(wKey, null, 200), { maxPriceUsd: 0.05, store: wStore });
  for (let i = 0; i < 60; i++) {
    try { await b.request("race", wUrl + "/ok", { method: "POST", json: { q: 1 } }); console.log("PAID"); break; }
    catch (e) { if (e.name === "AlreadyPaid") { console.log("ALREADY"); break; } if (!["PaymentInProgress", "PaymentUncertain"].includes(e.name)) throw e; await sleep(100); }
  }
  process.exit(0);
}

const S = { nonces: new Set(), sent: [], hits: {} };
const srv = http.createServer(async (q, r) => {
  for await (const _ of q);
  const sig = q.headers["payment-signature"], p = q.url;
  if (p === "/free") return r.end("{}");
  if (!sig) {
    const a = { scheme: "exact", network: p === "/eth" ? "eip155:1" : "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: p === "/dear" ? "900000" : "3000",
      payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
    r.writeHead(402, { "payment-required": Buffer.from(JSON.stringify({ x402Version: 2, error: "pay", resource: { url: "http://x/", description: "d", mimeType: "application/json" }, accepts: [a] })).toString("base64") });
    return r.end();
  }
  const nonce = JSON.parse(Buffer.from(sig, "base64")).payload.authorization.nonce;
  S.sent.push(nonce); if (p !== "/never") S.nonces.add(nonce);
  const n = (S.hits[p] = (S.hits[p] || 0) + 1);
  if (p === "/drop" && n === 1) return q.socket.destroy();
  if (p === "/cut" && n === 1) { r.writeHead(200, { "content-length": "100" }); r.write("half"); return setTimeout(() => q.socket.destroy(), 50); }
  if (p === "/slow" && n === 1) return;   // never answers
  if (p === "/never" || p === "/rebill") { r.writeHead(402); return r.end(); }
  if (p === "/redir") { r.writeHead(307, { location: "/ok" }); return r.end(); }
  if (p === "/empty") { r.writeHead(204); return r.end(); }
  r.writeHead(200, { "payment-response": "cmVjZWlwdA==" }); r.end('{"a":1}');
}).listen(0, "127.0.0.1");
await new Promise((ok) => srv.once("listening", ok));
const U = `http://127.0.0.1:${srv.address().port}`, tmp = mkdtempSync(join(tmpdir(), "payonce-")), KEY = generatePrivateKey(), res = [];
const check = (name, good) => { res.push(!!good); console.log(good ? "PASS" : "FAIL", name); };
const kind = async (f) => { try { await f(); return null; } catch (e) { return e.name; } };
const file = (n) => join(tmp, n + ".db");
const fresh = (n, log, o = {}) => { S.nonces.clear(); S.sent.length = 0; S.hits = {}; return new PayOnce(o.sign || signer(KEY, log), { maxPriceUsd: 0.05, store: file(n), ...o }); };
const sql = (n, q) => { const d = new DatabaseSync(file(n)); d.exec(q); d.close(); };
const post = (q) => ({ method: "POST", json: { q } });

let log = [], b = fresh("basic", log), r = await b.request("a", U + "/ok", post(1));
check("normal purchase pays once, body readable", r.status === 200 && (await r.json()).a === 1 && log.length === 1 && S.nonces.size === 1);
check("paid purchase is not paid again", await kind(() => b.request("a", U + "/ok", post(1))) === "AlreadyPaid" && S.sent.length === 1);
check("same id, different body refused", await kind(() => b.request("a", U + "/ok", post(2))) === "PaymentRefused" && S.sent.length === 1);
check("a new purchaseId is a new purchase", (await b.request("b", U + "/ok", post(1))).ok && S.nonces.size === 2);
check("status never shows the signed payment", b.status("a").state === "PAID" && !("header" in b.status("a")) && b.status("zzz") === null);
check("204 answer works", (await b.request("e", U + "/empty")).status === 204);

for (const [p, what] of [["/drop", "connection lost"], ["/cut", "answer cut off half way"], ["/slow", "timeout"]]) {
  log = []; b = fresh("lost" + p.slice(1), log); const o = { ...post(1), timeoutMs: 700 };
  const k = await kind(() => b.request("d", U + p, o));
  const b2 = new PayOnce(signer(KEY, log), { maxPriceUsd: 0.05, store: file("lost" + p.slice(1)) });   // as after a restart
  r = await b2.request("d", U + p, o);
  check(`${what}: uncertain, then the SAME payment is resent after a restart`, k === "PaymentUncertain" && r.ok && log.length === 1 && S.nonces.size === 1 && S.sent.length === 2);
}
log = []; b = fresh("rebill", log); for (let i = 0; i < 3; i++) await kind(() => b.request("r", U + "/rebill"));
check("seller re-bills 3 times: still one signature", log.length === 1 && S.sent.length === 3 && new Set(S.sent).size === 1);

log = []; b = fresh("caps", log);
check("over max price refused unsigned", await kind(() => b.request("x", U + "/dear")) === "PaymentRefused" && !log.length);
for (const [max, pays] of [[0.003, true], [0.0029995, false]]) {
  b = fresh("cap" + max, null, { maxPriceUsd: max });
  check(`max $${max} against a $0.003 price: ${pays ? "paid" : "refused"}`, await kind(() => b.request("m", U + "/ok")) === (pays ? null : "PaymentRefused"));
}
log = []; b = fresh("caps", log);
check("other network refused unsigned", await kind(() => b.request("y", U + "/eth")) === "PaymentRefused" && !log.length);
check("free answer returned, nothing recorded", (await b.request("z", U + "/free")).ok && b.status("z") === null);
check("redirect is not followed with a payment", await kind(() => b.request("rd", U + "/redir")) === "PaymentUncertain" && S.sent.length === 1);
const badInits = [{ headers: { "Payment-Signature": "x" } }, { headers: [["X-PAYMENT", "x"]] }, { dispatcher: {} }, { method: "POST", body: new ReadableStream() }, { method: "POST", body: new FormData() }, { json: 1, body: "1" }];
check("payment headers, unknown options and streams refused", (await Promise.all(badInits.map((o) => kind(() => b.request("q", U + "/ok", o))))).every((k) => k === "TypeError") && S.sent.length === 1);
check("no id, no max price, or a memory store refused", await kind(() => b.request("", U + "/ok")) === "TypeError" && await kind(() => new PayOnce(signer(KEY), {})) === "TypeError"
  && await kind(() => new PayOnce(signer(KEY), { maxPriceUsd: 1, store: ":memory:" })) === "TypeError");

const good = signer(KEY), bend = (f) => async (pr) => { const d = JSON.parse(Buffer.from(await good(pr), "base64")); f(d); return Buffer.from(JSON.stringify(d)).toString("base64"); };
for (const [what, f] of [["another payee", (d) => { d.payload.authorization.to = "0x" + "1".repeat(40); }], ["another network", (d) => { d.accepted.network = "eip155:1"; }],
  ["a higher amount", (d) => { d.payload.authorization.value = "9000"; }], ["no signature", (d) => { d.payload.signature = "0x"; }]]) {
  b = fresh("bad", null, { sign: bend(f) });
  check(`signed for ${what}: refused, unsent`, await kind(() => b.request("s", U + "/ok")) === "PaymentRefused" && !S.sent.length && b.status("s") === null);
}
b = fresh("bad", null, { sign: () => { throw new RangeError("x"); } });
check("signer crash frees the purchase", await kind(() => b.request("s", U + "/ok")) === "RangeError" && b.status("s") === null);
b = fresh("bad"); check("and it can then be paid", (await b.request("s", U + "/ok")).ok);

let now = Date.now() / 1000; log = []; b = fresh("rel", log, { clock: () => now }); await kind(() => b.request("n", U + "/never")); const vb = b.status("n").validBefore; now += 9e6;
const rel = (used, blockTime) => kind(() => b.release("n", async () => ({ used, blockTime })));
check("clock jump or lagging node can't release a live payment", await rel(false, vb - 5) === "PaymentRefused" && await rel(false, vb + 1) === "PaymentRefused");
check("used, unknown or no block time: not released", await rel(true, vb + 99) === "PaymentRefused" && await rel(undefined, vb + 99) === "PaymentRefused"
  && await rel(false, undefined) === "PaymentRefused" && await rel(false, NaN) === "PaymentRefused" && b.status("n"));
check("release says so if the purchase changed meanwhile", await kind(() => b.release("n", async () => { sql("rel", "UPDATE purchases SET state='PAID'"); return { used: false, blockTime: vb + 99 }; })) === "PaymentRefused" && b.status("n").state === "PAID");
sql("rel", "UPDATE purchases SET state='SENT'");
check("proven unused: one new signature", await rel(false, vb + 10) === null && await kind(() => b.request("n", U + "/never")) === "PaymentUncertain" && log.length === 2 && new Set(S.sent).size === 2);

b = fresh("hdr"); await kind(() => b.request("h", U + "/rebill", { headers: { "X-Account": "alice", Authorization: "t1" } }));
check("same id, different account header refused", await kind(() => b.request("h", U + "/rebill", { headers: { "X-Account": "bob" } })) === "PaymentRefused" && S.sent.length === 1);
check("a refreshed login token still retries the same payment", await kind(() => b.request("h", U + "/rebill", { headers: { "x-account": "alice", Authorization: "t2" } })) === "PaymentUncertain" && S.sent.length === 2 && new Set(S.sent).size === 1);

b = fresh("slowsign", null, { claimSeconds: 0.3 }); const slow = new PayOnce(signer(KEY, null, 1500), { maxPriceUsd: 0.05, store: file("slowsign"), claimSeconds: 0.3 });
const late = kind(() => slow.request("w", U + "/ok")); await sleep(900); r = await b.request("w", U + "/ok");
check("slow signer's late signature is discarded", r.ok && await late === "PaymentInProgress" && S.sent.length === 1);

b = fresh("deadclaim", null, { clock: () => 1e9, sign: async () => { sql("deadclaim", "UPDATE purchases SET claimed_at=2e9, token='dead'"); throw new Error("died"); } }); await kind(() => b.request("k", U + "/ok"));
b = fresh("deadclaim", null, { clock: () => 1e9 }); check("clock moved back: a dead claim doesn't block the purchase", b.status("k").state === "SIGNING" && (await b.request("k", U + "/ok")).ok);

log = []; b = fresh("conc", log); let outs = await Promise.all(Array.from({ length: 20 }, () => kind(() => b.request("c", U + "/ok"))));
check("20 calls at once in one process: one signature, one payment", log.length === 1 && new Set(S.sent).size === 1 && outs.includes(null));
fresh("race");
outs = await Promise.all(Array.from({ length: 8 }, () => new Promise((ok) => {
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), "worker", U, file("race"), KEY]); let o = "";
  c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (o += d)); c.on("close", () => ok(o.trim()));
})));
check(`8 processes, one purchase: one payment [${outs}]`, S.nonces.size === 1 && new Set(S.sent).size === 1 && outs.includes("PAID") && outs.every((o) => o === "PAID" || o === "ALREADY"));
console.log(`${res.filter(Boolean).length}/${res.length}`); process.exit(res.every(Boolean) ? 0 : 1);
