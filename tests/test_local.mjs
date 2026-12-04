// 0.4.0 local checks: free STOPs never call OMENZ; passing calls still go through the paid Guard (family council 12-04).
import { guardFetch, GuardStopped, LocalChecks } from "../js/index.js";

const mk = (decision, { throwOnSeller = false } = {}) => {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push([url, init]);
    if (url.startsWith("https://seller") && throwOnSeller) throw new Error("timeout");
    let body;
    if (/\/v1\/guard(\/credit)?$/.test(url)) body = { decision, reasons: ["r"], checkout_id: "ck_1", pay: { url: "https://seller.example/api", pay_to: "0xabc", amount_usd: 0.003 } };
    else if (url.includes("/checkout/close")) body = { verdict: "GOOD_BUY" };
    else if (url.endsWith("/settlement/rescue")) body = { verdict: "STILL_UNCERTAIN" };
    else body = { price: 1 };
    const headers = { get: () => null };
    return { status: 200, headers, json: async () => body, text: async () => JSON.stringify(body), clone() { return this; } };
  };
  return { f, calls };
};
const stopped = async (p) => { try { await p; } catch (e) { if (e instanceof GuardStopped) return e.result; throw e; } return null; };

let ok = 0, n = 0;
{ n++; const { f, calls } = mk("GO"); const buy = guardFetch(f, { payer: "0xme" });
  await buy("https://seller.example/api", { method: "POST", body: '{"q":1}' }); const before = calls.length;
  const r = await stopped(buy("https://seller.example/api", { method: "POST", body: '{"q":1}' }));
  ok += r && r.source === "local" && r.reasons[0].includes("duplicate") && calls.length === before ? 1 : 0;
  n++; await buy("https://seller.example/api", { method: "POST", body: '{"q":2}' }); ok += calls[calls.length - 3][0].endsWith("/guard") ? 1 : 0; }
{ n++; const { f, calls } = mk("GO");
  const r = await stopped(guardFetch(f, { blockHosts: ["seller.example"] })("https://seller.example/api"));
  ok += r && r.reasons[0].includes("block list") && calls.length === 0 ? 1 : 0; }
{ n++; const { f, calls } = mk("GO");
  const r = await stopped(guardFetch(f, { allowHosts: ["good.example"] })("https://seller.example/api"));
  ok += r && r.reasons[0].includes("allow list") && calls.length === 0 ? 1 : 0; }
{ n++; const { f, calls } = mk("GO");
  const r = await stopped(guardFetch(f, { maxPriceUsd: 0.01 })("https://seller.example/api", { quotedPriceUsd: 0.05 }));
  ok += r && r.reasons[0].includes("over your max") && calls.length === 0 ? 1 : 0; }
{ n++; const { f } = mk("GO"); const buy = guardFetch(f, { dailyCapUsd: 0.005, dedupeSeconds: 0 });
  await buy("https://seller.example/api", { quotedPriceUsd: 0.003 });
  const r = await stopped(buy("https://seller.example/api", { quotedPriceUsd: 0.003 }));
  ok += r && r.reasons[0].includes("daily cap") ? 1 : 0; }
{ n++; const { f, calls } = mk("STOP"); const buy = guardFetch(f);
  const r1 = await stopped(buy("https://seller.example/api")); const r2 = await stopped(buy("https://seller.example/api"));
  ok += r1 && r2 && r2.source !== "local" && calls.length === 2 ? 1 : 0; }
{ n++; const { f } = mk("GO", { throwOnSeller: true }); const buy = guardFetch(f, { payer: "0xme" });
  try { await buy("https://seller.example/api"); } catch {}
  const r = await stopped(buy("https://seller.example/api")); ok += r && r.source === "local" ? 1 : 0; }
{ n++; let t = 1000; const lc = new LocalChecks({ dedupeSeconds: 60, clock: () => t });
  lc.record("GET", "https://a.example/x"); const d1 = lc.check("GET", "https://a.example/x"); t += 61;
  ok += d1 && lc.check("GET", "https://a.example/x") === null ? 1 : 0; }
{ n++; const { f, calls } = mk("GO");
  const r = await stopped(guardFetch(f, { dailyCapUsd: 0.002 })(new URL("https://seller.example/api")));
  ok += r && r.source === "local_after_guard" && r.reasons[0].includes("seller's price") && calls.length === 1 ? 1 : 0; }
{ n++; const lc = new LocalChecks();   // nested fields count; key order does not
  lc.record("POST", "https://a.example/x", { a: { b: 1 }, c: 2 });
  ok += lc.check("POST", "https://a.example/x", { a: { b: 2 }, c: 2 }) === null && lc.check("POST", "https://a.example/x", { c: 2, a: { b: 1 } }) !== null
        && new LocalChecks({ dedupeSeconds: null }).check("GET", "https://a.example/x") === null ? 1 : 0; }
{ n++; const { f, calls } = mk("GO");
  const r = await stopped(guardFetch(f, { maxPriceUsd: 0.001 })("https://seller.example/api"));
  const lc = new LocalChecks(); lc.record("POST", "https://a.example/x", '{"a": 1, "b": 2}');
  ok += r && r.source === "local_after_guard" && r.reasons[0].includes("over your max") && calls.length === 1
        && lc.check("POST", "https://a.example/x", '{"b":2,"a":1}') !== null ? 1 : 0; }
{ n++; const lc = new LocalChecks(); lc.record("POST", "https://a.example/x");
  ok += lc.check("POST", "https://a.example/x", "null") === null && lc.check("POST", "https://a.example/x") !== null ? 1 : 0; }
{ n++; const lc = new LocalChecks();   // form bodies keyed by content; a string "N" body is not "no body"
  lc.record("POST", "https://a.example/x", new URLSearchParams({ a: "1" })); lc.record("POST", "https://a.example/y");
  ok += lc.check("POST", "https://a.example/x", new URLSearchParams({ a: "2" })) === null && lc.check("POST", "https://a.example/x", new URLSearchParams({ a: "1" })) !== null
        && lc.check("POST", "https://a.example/y", "N") === null && lc.check("POST", "https://a.example/y", "<no body>") === null ? 1 : 0; }
console.log("JS test_local:", ok, "/", n);
process.exit(ok === n ? 0 : 1);
