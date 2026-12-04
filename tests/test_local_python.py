"""0.4.0 local checks: free STOPs never call OMENZ; passing calls still go through the paid Guard (family council 12-04)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "python"))
from omenz_authorize import GuardPayer, GuardStopped, LocalChecks  # noqa: E402


class Resp:
    def __init__(self, code, data, headers=None):
        self.status_code, self._d, self.headers, self.text = code, data, headers or {}, str(data)

    def json(self):
        return self._d


class Session:
    def __init__(self, decision, boom=False):
        self.decision, self.boom, self.calls = decision, boom, []

    def request(self, method, url, **kw):
        self.calls.append((method, url, kw))
        if url.startswith("https://seller") and self.boom:
            raise TimeoutError("seller timeout")
        if url.endswith("/guard") or url.endswith("/guard/credit"):
            return Resp(200, {"decision": self.decision, "reasons": ["r"], "checkout_id": "ck_1",
                              "pay": {"url": "https://seller.example/api", "pay_to": "0xabc", "amount_usd": 0.003}})
        if url.endswith("/market/job/guarded"):
            return Resp(200, {"pick": {"url": "https://seller.example/api", "method": "GET"},
                              "guard": {"decision": self.decision, "checkout_id": "ck_2", "pay": {"url": "https://seller.example/api"}}})
        if "/checkout/close" in url:
            return Resp(200, {"verdict": "GOOD_BUY", "sent": kw.get("json")})
        if url.endswith("/settlement/rescue"):
            return Resp(200, {"verdict": "STILL_UNCERTAIN", "sent": kw.get("json")})
        return Resp(200, {"price": 1}, {"payment-response": "eyJ0cmFuc2FjdGlvbiI6IjB4MSJ9"})



ok, n = 0, 0


def stopped(fn):
    try:
        fn()
    except GuardStopped as e:
        return e.result
    return None


# 1 duplicate: second identical call within the window is stopped locally, with no OMENZ call
n += 1
s = Session("GO")
gp = GuardPayer(s, payer="0xme")
gp.request("POST", "https://seller.example/api", json={"q": 1})
before = len(s.calls)
r = stopped(lambda: gp.request("POST", "https://seller.example/api", json={"q": 1}))
ok += bool(r and r["source"] == "local" and "duplicate" in r["reasons"][0] and len(s.calls) == before)
# 2 a different body is not a duplicate (and still pays the Guard)
n += 1
gp.request("POST", "https://seller.example/api", json={"q": 2})
ok += bool(s.calls[-3][1].endswith("/guard"))
# 3 block list
n += 1
s = Session("GO")
r = stopped(lambda: GuardPayer(s, block_hosts=["seller.example"]).request("GET", "https://seller.example/api"))
ok += bool(r and "block list" in r["reasons"][0] and not s.calls)
# 4 allow list
n += 1
s = Session("GO")
r = stopped(lambda: GuardPayer(s, allow_hosts=["good.example"]).request("GET", "https://seller.example/api"))
ok += bool(r and "allow list" in r["reasons"][0] and not s.calls)
# 5 local price cap
n += 1
s = Session("GO")
r = stopped(lambda: GuardPayer(s, max_price_usd=0.01).request("GET", "https://seller.example/api", quoted_price_usd=0.05))
ok += bool(r and "over your max" in r["reasons"][0] and not s.calls)
# 6 daily cap (recorded from the guard's pay amount, 0.003 each)
n += 1
s = Session("GO")
gp = GuardPayer(s, daily_cap_usd=0.005, dedupe_seconds=0)
gp.request("GET", "https://seller.example/api", quoted_price_usd=0.003)
r = stopped(lambda: gp.request("GET", "https://seller.example/api", quoted_price_usd=0.003))
ok += bool(r and "daily cap" in r["reasons"][0])
# 7 a server STOP does not poison the dedupe window (retry after fixing is allowed)
n += 1
s = Session("STOP")
gp = GuardPayer(s)
r1 = stopped(lambda: gp.request("GET", "https://seller.example/api"))
r2 = stopped(lambda: gp.request("GET", "https://seller.example/api"))
ok += bool(r1 and r2 and r2.get("source") != "local" and len(s.calls) == 2)
# 8 a thrown payment DOES count (blind re-pay is what dedupe stops)
n += 1
s = Session("GO", boom=True)
gp = GuardPayer(s, payer="0xme")
try:
    gp.request("GET", "https://seller.example/api")
except TimeoutError:
    pass
r = stopped(lambda: gp.request("GET", "https://seller.example/api"))
ok += bool(r and r["source"] == "local")
# 9 dedupe window expires
n += 1
t = [1000.0]
lc = LocalChecks(dedupe_seconds=60, clock=lambda: t[0])
lc.record("GET", "https://a.example/x")
d1 = lc.check("GET", "https://a.example/x")
t[0] += 61
ok += bool(d1 and lc.check("GET", "https://a.example/x") is None)
# 10 seller's real price (from Guard) over the daily cap: stopped before paying the seller
n += 1
s = Session("GO")
r = stopped(lambda: GuardPayer(s, daily_cap_usd=0.002).request("GET", "https://seller.example/api"))
ok += bool(r and r["source"] == "local_after_guard" and "seller's price" in r["reasons"][0] and len(s.calls) == 1)
# 11 nested fields count; key order does not; dedupe_seconds=None disables
n += 1
lc = LocalChecks()
lc.record("POST", "https://a.example/x", {"a": {"b": 1}, "c": 2})
ok += bool(lc.check("POST", "https://a.example/x", {"a": {"b": 2}, "c": 2}) is None and lc.check("POST", "https://a.example/x", {"c": 2, "a": {"b": 1}})
           and LocalChecks(dedupe_seconds=None).check("GET", "https://a.example/x") is None)
# 12 seller's real price over max (no quote sent): stopped before paying the seller; JSON-string bodies keyed by content
n += 1
s = Session("GO")
r = stopped(lambda: GuardPayer(s, max_price_usd=0.001).request("GET", "https://seller.example/api"))
lc = LocalChecks()
lc.record("POST", "https://a.example/x", '{"a": 1, "b": 2}')
ok += bool(r and r["source"] == "local_after_guard" and "over your max" in r["reasons"][0] and len(s.calls) == 1
           and lc.check("POST", "https://a.example/x", '{"b":2,"a":1}'))
# 13 JSON null body is not the same as no body; URL-like objects work
n += 1
lc = LocalChecks()
lc.record("POST", "https://a.example/x", None)


class U:
    def __str__(self):
        return "https://seller.example/api"


s = Session("GO")
GuardPayer(s).request("GET", U())
ok += bool(lc.check("POST", "https://a.example/x", "null") is None and lc.check("POST", "https://a.example/x", None) and s.calls[0][2]["json"]["url"] == "https://seller.example/api")
# 14 a string body is never the same as no body
n += 1
lc = LocalChecks()
lc.record("POST", "https://a.example/y", None)
ok += bool(lc.check("POST", "https://a.example/y", "<no body>") is None and lc.check("POST", "https://a.example/y", "N") is None)
print("Python test_local:", ok, "/", n)
sys.exit(0 if ok == n else 1)
