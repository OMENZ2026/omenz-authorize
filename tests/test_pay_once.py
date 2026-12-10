"""PayOnce: real x402 SDK signatures (throwaway unfunded key) against a local seller that settles each nonce once and can drop
the connection after settling. No network, no money. Needs: requests, x402, eth_account."""
import base64, json, os, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "python"))
from eth_account import Account  # noqa: E402
from x402 import x402ClientSync  # noqa: E402
from x402.mechanisms.evm.exact import ExactEvmScheme  # noqa: E402
from omenz_authorize import PayOnce, AlreadyPaid, PaymentInProgress, PaymentRefused, PaymentUncertain, x402_signer  # noqa: E402

USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
SELLER = "0x000000000000000000000000000000000000dEaD"


def acct_signer(key, log=None, delay=0):
    inner = x402_signer(x402ClientSync().register("eip155:8453", ExactEvmScheme(Account.from_key(key))))

    def sign(pr):
        if log is not None:
            log.append(1)
        time.sleep(delay)
        return inner(pr)
    return sign


if len(sys.argv) > 1 and sys.argv[1] == "worker":  # a separate process racing for the same purchase
    _, _, url, store, key = sys.argv
    b = PayOnce(acct_signer(key, delay=0.2), 0.05, store=store)
    for _ in range(40):
        try:
            b.request("race", "POST", url + "/ok", json={"q": 1}); print("PAID"); break
        except AlreadyPaid:
            print("ALREADY"); break
        except (PaymentInProgress, PaymentUncertain):
            time.sleep(0.1)
    sys.exit(0)


class H(BaseHTTPRequestHandler):
    nonces, sent, modes = [], [], {}
    lock = threading.Lock()

    def log_message(self, *a): pass

    def reply(self, code, headers=None, body=b"{}"):
        self.send_response(code)
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)

    def do_GET(self): self.do_POST()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        sig = self.headers.get("payment-signature")
        if self.path == "/free":
            return self.reply(200)
        if not sig:
            amt = "900000" if self.path == "/dear" else "3000"
            net = "eip155:1" if self.path == "/eth" else "eip155:8453"
            pr = {"x402Version": 2, "error": "pay", "resource": {"url": "http://x/", "description": "d", "mimeType": "application/json"},
                  "accepts": [{"scheme": "exact", "network": net, "asset": USDC, "amount": amt, "payTo": SELLER,
                               "maxTimeoutSeconds": 60, "extra": {"name": "USD Coin", "version": "2"}}]}
            return self.reply(402, {"payment-required": base64.b64encode(json.dumps(pr).encode()).decode()})
        nonce = json.loads(base64.b64decode(sig))["payload"]["authorization"]["nonce"]
        with H.lock:
            H.sent.append(nonce)
            if self.path != "/never" and nonce not in H.nonces:
                H.nonces.append(nonce)  # money moves once per nonce
            n = H.modes[self.path] = H.modes.get(self.path, 0) + 1
        if self.path == "/drop" and n == 1:  # settled, then the answer is lost
            self.connection.close(); return
        if self.path in ("/never", "/rebill"):
            return self.reply(402)
        if self.path == "/redir":
            return self.reply(307, {"location": "/ok"})
        self.reply(200, {"payment-response": "cmVjZWlwdA=="})


srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
U = f"http://127.0.0.1:{srv.server_port}"
tmp = tempfile.mkdtemp()
KEY = Account.create().key.hex()
results = []


def check(name, good):
    results.append(bool(good)); print("PASS" if good else "FAIL", name)


def err(fn):
    try:
        return None, fn()
    except Exception as e:
        return type(e).__name__, e


def fresh(name, log=None, **kw):
    H.nonces.clear(); H.sent.clear(); H.modes.clear()
    return PayOnce(acct_signer(KEY, log), kw.pop("max_price_usd", 0.05), store=os.path.join(tmp, name + ".db"), **kw)


log = []; b = fresh("basic", log)
r = b.request("a", "POST", U + "/ok", json={"q": 1})
check("normal purchase pays once", r.status_code == 200 and len(log) == 1 and len(H.nonces) == 1)
check("paid purchase is not paid again", err(lambda: b.request("a", "POST", U + "/ok", json={"q": 1}))[0] == "AlreadyPaid" and len(H.sent) == 1)
check("same id, different body refused", err(lambda: b.request("a", "POST", U + "/ok", json={"q": 2}))[0] == "PaymentRefused" and len(H.sent) == 1)
check("a new purchase_id is a new purchase", b.request("b", "POST", U + "/ok", json={"q": 1}).status_code == 200 and len(H.nonces) == 2)
check("status never shows the signed payment", b.status("a")["state"] == "PAID" and "header" not in b.status("a"))

log = []; b = fresh("drop", log)
k, e = err(lambda: b.request("d", "POST", U + "/drop", json={"q": 1}))
check("settled then connection lost -> PaymentUncertain", k == "PaymentUncertain" and len(H.nonces) == 1)
b2 = PayOnce(acct_signer(KEY, log), 0.05, store=b.store)  # as after a crash and restart
r = b2.request("d", "POST", U + "/drop", json={"q": 1})
check("retry after restart resends the SAME payment", r.status_code == 200 and len(log) == 1 and len(H.nonces) == 1 and len(H.sent) == 2)

log = []; b = fresh("rebill", log)
for _ in range(3):
    k, e = err(lambda: b.request("r", "GET", U + "/rebill"))
check("seller re-bills 3 times: still one signature", k == "PaymentUncertain" and len(log) == 1 and len(set(H.sent)) == 1 and len(H.sent) == 3)

log = []; b = fresh("caps", log)
check("over max price refused unsigned", err(lambda: b.request("x", "GET", U + "/dear"))[0] == "PaymentRefused" and not log)
check("max price never rounds up", all(err(lambda: fresh(f"cap{m}", max_price_usd=m).request("m", "GET", U + "/ok"))[0] == w for m, w in ((0.003, None), (0.0029995, "PaymentRefused"))))
b = fresh("caps", log)
check("other network refused unsigned", err(lambda: b.request("y", "GET", U + "/eth"))[0] == "PaymentRefused" and not log)
check("free answer returned, nothing recorded", b.request("z", "GET", U + "/free").status_code == 200 and b.status("z") is None)
check("redirect is not followed with a payment", err(lambda: b.request("rd", "GET", U + "/redir"))[0] == "PaymentUncertain" and len(H.sent) == 1)

b = fresh("badsign"); good = b.sign


def tampered(pr):
    d = json.loads(base64.b64decode(good(pr))); d["payload"]["authorization"]["to"] = "0x" + "1" * 40
    return base64.b64encode(json.dumps(d).encode()).decode()


b.sign = tampered
check("signature to another payee refused, unsent", err(lambda: b.request("s", "GET", U + "/ok"))[0] == "PaymentRefused" and not H.sent and b.status("s") is None)


def wrong_net(pr):
    d = json.loads(base64.b64decode(good(pr))); d["accepted"]["network"] = "eip155:1"
    return base64.b64encode(json.dumps(d).encode()).decode()


b.sign = wrong_net
check("signature labelled for another network refused, unsent", err(lambda: b.request("s", "GET", U + "/ok"))[0] == "PaymentRefused" and not H.sent)
check("caller-supplied payment header refused, unsent", all(err(lambda: b.request("s", "GET", U + "/ok", headers={h: "abc"}))[0] == "ValueError" for h in ("payment-signature", "X-PAYMENT")) and not H.sent)
b.sign = lambda pr: 1 / 0
check("signer crash frees the purchase", err(lambda: b.request("s", "GET", U + "/ok"))[0] == "ZeroDivisionError" and b.status("s") is None)
b.sign = good
check("and it can then be paid", b.request("s", "GET", U + "/ok").status_code == 200)

now = [time.time()]; log = []; b = fresh("release", log, clock=lambda: now[0])
err(lambda: b.request("n", "GET", U + "/never")); vb = b.status("n")["valid_before"]
now[0] += 9e6  # PENI's case: the local clock jumps far ahead while the payment is still valid on-chain
check("clock jump can't release a live payment", err(lambda: b.release("n", lambda p, n, v: (False, vb - 5)))[0] == "PaymentRefused")
check("GEE's case: a lagging node can't release it", err(lambda: b.release("n", lambda p, n, v: (False, vb + 1)))[0] == "PaymentRefused")
check("release refused if used on-chain", err(lambda: b.release("n", lambda p, n, v: (True, vb + 999)))[0] == "PaymentRefused")
check("release refused if the check can't tell", err(lambda: b.release("n", lambda p, n, v: (None, vb + 999)))[0] == "PaymentRefused" and b.status("n"))


def meanwhile_paid(p, n, v):  # another worker succeeds during the chain check
    import sqlite3
    c = sqlite3.connect(b.store); c.execute("UPDATE purchases SET state='PAID'"); c.commit(); c.close()
    return False, vb + 999


r = err(lambda: b.release("n", meanwhile_paid))[0]
check("release says so if the purchase changed meanwhile", r == "PaymentRefused" and b.status("n")["state"] == "PAID")
import sqlite3  # noqa: E402
c = sqlite3.connect(b.store); c.execute("UPDATE purchases SET state='SENT'"); c.commit(); c.close()
b.release("n", lambda p, n, v: (False, vb + 10))
err(lambda: b.request("n", "GET", U + "/never"))
check("after a proven-unused release, one new signature", len(log) == 2 and len(set(H.sent)) == 2)

now = [1e9]; b = fresh("clockback", clock=lambda: now[0])
with b._db() as db:  # a worker died while signing, then the clock moved back
    import hashlib
    db.execute("INSERT INTO purchases (id, fp, state, token, claimed_at) VALUES ('k', ?, 'SIGNING', 'dead', 2e9)",
               (hashlib.sha256(json.dumps(["GET", U + "/ok", []]).encode() + bytes([10])).hexdigest(),))
check("clock moved back: a dead claim doesn't block the purchase", b.request("k", "GET", U + "/ok").status_code == 200 and len(H.sent) == 1)
b.session.hooks["response"].append(lambda r, *a, **k: r)
check("session changed later is refused before sending", err(lambda: b.request("k2", "GET", U + "/ok"))[0] == "ValueError" and len(H.sent) == 1)

b = fresh("headers")
err(lambda: b.request("h", "GET", U + "/rebill", headers={"X-Account": "alice", "Authorization": "t1"}))
check("same id, different account header refused", err(lambda: b.request("h", "GET", U + "/rebill", headers={"X-Account": "bob"}))[0] == "PaymentRefused" and len(H.sent) == 1)
check("a refreshed login token still retries", err(lambda: b.request("h", "GET", U + "/rebill", headers={"x-account": "alice", "Authorization": "t2"}))[0] == "PaymentUncertain" and len(H.sent) == 2 and len(set(H.sent)) == 1)

# slow signer loses its claim: its signature must be discarded unsent
b = fresh("slow", claim_seconds=0.3); slow = PayOnce(acct_signer(KEY, delay=1.5), 0.05, store=b.store, claim_seconds=0.3)
out = []; t = threading.Thread(target=lambda: out.append(err(lambda: slow.request("w", "GET", U + "/ok"))[0])); t.start()
time.sleep(0.9); r = b.request("w", "GET", U + "/ok"); t.join()
check("slow signer's late signature is discarded", r.status_code == 200 and out == ["PaymentInProgress"] and len(H.sent) == 1)

fresh("race")
ps = [subprocess.Popen([sys.executable, __file__, "worker", U, os.path.join(tmp, "race.db"), KEY], stdout=subprocess.PIPE, text=True) for _ in range(8)]
outs = [p.communicate(timeout=120)[0].strip() for p in ps]
check(f"8 processes, one purchase: one payment {outs}", len(H.nonces) == 1 and len(set(H.sent)) == 1 and all(outs) and "PAID" in outs)

from x402.http.clients.requests import x402_requests  # noqa: E402
import requests  # noqa: E402


class PayingSession(requests.Session): pass


hooked = requests.Session(); hooked.hooks["response"].append(lambda r, *a, **k: r)
check("session subclass and hooks rejected", all(err(lambda: PayOnce(good, 0.05, store=os.path.join(tmp, "z.db"), session=s))[0] == "ValueError" for s in (PayingSession(), hooked)))
check("self-paying session rejected", err(lambda: PayOnce(good, 0.05, store=os.path.join(tmp, "z.db"), session=x402_requests(x402ClientSync())))[0] == "ValueError")
print(f"{sum(results)}/{len(results)}"); sys.exit(0 if all(results) else 1)
