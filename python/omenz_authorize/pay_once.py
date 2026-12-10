"""PayOnce: one purchase, one payment sent. Free, runs in your process, no OMENZ call.

An agent that times out and retries through a normal x402 client signs a NEW payment, so the seller can be paid twice.
PayOnce holds the signing step: it signs once per purchase_id, saves that signed payment to a local SQLite file BEFORE
sending it, and every retry (same process, another worker on this machine, or after a crash) resends the same one.
USDC can settle one authorization only once.

    from x402 import x402ClientSync
    from x402.mechanisms.evm.exact import ExactEvmScheme
    from omenz_authorize import PayOnce, x402_signer
    client = x402ClientSync().register("eip155:8453", ExactEvmScheme(account))
    buyer = PayOnce(x402_signer(client), max_price_usd=0.05, store="payments.db")
    resp = buyer.request("order-1042", "POST", "https://api.example.com/x402/search", json={"q": "x"})

Scope: x402 v2, "exact" scheme, EIP-3009 USDC on Base. Workers must share the same store file (one machine, local disk).
It covers payments made through PayOnce with the same purchase_id; a new purchase_id is a new purchase.
A purchase is bound to its method, URL, body and the headers= you pass (except credentials and tracing headers).
The store holds signed payments and never deletes them by itself: keep the file private.
"""
import base64
import hashlib
import json
import os
import sqlite3
import time
import uuid
from contextlib import contextmanager

BASE_USDC = {"eip155:8453": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"}
FINAL_MARGIN_S = 10
UNBOUND_HEADERS = {"authorization", "cookie", "user-agent", "traceparent", "tracestate", "x-request-id", "date"}  # may change between retries


class PayOnceError(Exception):
    """.record is what the store knows about this purchase (never the signed payment itself)."""

    def __init__(self, msg, record=None, response=None):
        super().__init__(msg)
        self.record, self.response = record, response


class PaymentRefused(PayOnceError):
    """Nothing was sent: the quote or the signature broke a rule (price, network, asset, mismatch)."""


class PaymentInProgress(PayOnceError):
    """Another worker has this purchase. Nothing was sent by this call (a signature it made too late is thrown away)."""


class PaymentUncertain(PayOnceError):
    """The signed payment was sent and no success came back. Call again with the same purchase_id: the SAME payment is resent."""


class AlreadyPaid(PayOnceError):
    """The seller already answered this purchase with success. Nothing was sent."""


def _b64json(s):
    return json.loads(base64.b64decode(s + "=" * (-len(s) % 4)))


def x402_signer(client):
    """Adapter for the x402 Python SDK: x402ClientSync -> the sign function PayOnce needs."""
    def sign(payment_required):
        from x402.http.utils import decode_payment_required_header, encode_payment_signature_header
        raw = base64.b64encode(json.dumps(payment_required).encode()).decode()
        return encode_payment_signature_header(client.create_payment_payload(decode_payment_required_header(raw)))
    return sign


class PayOnce:
    def __init__(self, sign, max_price_usd, store="omenz_payments.db", session=None, claim_seconds=60, clock=time.time):
        """sign(payment_required: dict) -> PAYMENT-SIGNATURE header value. `session` must be a plain requests.Session
        (one that pays by itself would sign again behind our back)."""
        import requests
        self.session = session or requests.Session()
        self._plain_session()
        self.sign, self.store, self.claim_seconds, self.clock = sign, str(store), claim_seconds, clock
        self.max_micros = int(float(max_price_usd) * 1_000_000 + 1e-6)  # never rounds your maximum up
        if not os.path.exists(self.store):
            os.close(os.open(self.store, os.O_CREAT | os.O_RDWR, 0o600))
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, fp TEXT NOT NULL, state TEXT NOT NULL, token TEXT, "
                       "claimed_at REAL, header TEXT, payer TEXT, pay_to TEXT, micros INTEGER, nonce TEXT, valid_before INTEGER, "
                       "sends INTEGER NOT NULL DEFAULT 0, receipt TEXT)")

    def _plain_session(self):
        import requests
        s = self.session
        if (type(s) is not requests.Session or any(type(a) is not requests.adapters.HTTPAdapter for a in s.adapters.values())
                or any(s.hooks.values()) or callable(s.auth)):
            raise ValueError("pass a plain requests.Session (no subclass, custom adapter, hook or auth callback): "
                             "anything that can pay or resend by itself could send a second payment")

    @contextmanager
    def _db(self):
        db = sqlite3.connect(self.store, timeout=30, isolation_level=None)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")  # one writer at a time, across processes
            yield db
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
        finally:
            db.close()

    def _row(self, pid):
        with self._db() as db:
            r = db.execute("SELECT * FROM purchases WHERE id=?", (pid,)).fetchone()
        return dict(r) if r else None

    def status(self, purchase_id):
        """What we know about a purchase: state SIGNING / SENT / PAID, payer, pay_to, amount, nonce, sends. None if unknown."""
        return self._public(self._row(str(purchase_id)))

    @staticmethod
    def _public(r):
        if not r:
            return None
        return {"purchase_id": r["id"], "state": r["state"], "payer": r["payer"], "pay_to": r["pay_to"],
                "amount_usd": None if r["micros"] is None else r["micros"] / 1e6, "nonce": r["nonce"],
                "valid_before": r["valid_before"], "sends": r["sends"], "payment_response": r["receipt"]}

    def _send(self, prepared, timeout):
        self._plain_session()  # it may have been changed since we were built
        s = self.session.merge_environment_settings(prepared.url, {}, False, None, None)
        return self.session.send(prepared, timeout=timeout, allow_redirects=False, **s)  # never carry a payment across a redirect

    def request(self, purchase_id, method, url, timeout=60, **kwargs):
        """Returns the seller's response on success (or any answer that needed no payment)."""
        import requests
        pid = str(purchase_id or "")
        if not pid:
            raise ValueError("purchase_id is required: use your own stable id for this purchase (order, task or job id)")
        if kwargs.get("hooks") or callable(kwargs.get("auth")):
            raise ValueError("hooks and auth callbacks can resend a request by themselves; pass credentials in headers=")
        req = self.session.prepare_request(requests.Request(method.upper(), url, **kwargs))
        if any(h in req.headers for h in ("PAYMENT-SIGNATURE", "X-PAYMENT")):
            raise ValueError("don't pass a payment header: PayOnce signs and records the payment itself")
        body = req.body if req.body is not None else b""
        if not isinstance(body, (bytes, str)):
            raise ValueError("streaming bodies can't be resent safely: pass bytes, a string or json=")
        body = body.encode() if isinstance(body, str) else body
        bound = sorted({(str(k).lower(), str(v)) for k, v in (kwargs.get("headers") or {}).items() if str(k).lower() not in UNBOUND_HEADERS})
        fp = hashlib.sha256(json.dumps([req.method, req.url, bound]).encode() + b"\n" + body).hexdigest()
        row = self._row(pid)
        if row and row["fp"] != fp:
            raise PaymentRefused("this purchase_id was already used for a different request", self._public(row))
        if not row or row["state"] == "SIGNING":
            first = self._send(req, timeout)
            if first.status_code != 402:
                return first
            row = self._sign_once(pid, fp, first)
        if row["state"] == "PAID":
            raise AlreadyPaid("this purchase already succeeded; nothing was sent", self._public(row))
        return self._pay(pid, req, row, timeout)

    def _quote(self, resp):
        try:
            pr = _b64json(resp.headers["payment-required"])
            options = pr["accepts"]
        except Exception:
            raise PaymentRefused("the seller's 402 has no readable x402 v2 PAYMENT-REQUIRED header", response=resp) from None
        usable = []
        for a in options:
            try:
                if (a["scheme"] == "exact" and a["asset"].lower() == BASE_USDC.get(a["network"]) and int(a["amount"]) > 0
                        and (a.get("extra") or {}).get("assetTransferMethod", "eip3009") == "eip3009"):
                    usable.append(a)
            except Exception:
                continue
        if not usable:
            raise PaymentRefused("no 'exact' USDC-on-Base (EIP-3009) option in the seller's quote", response=resp)
        best = min(usable, key=lambda a: int(a["amount"]))
        if int(best["amount"]) > self.max_micros:
            raise PaymentRefused(f"the seller asks ${int(best['amount']) / 1e6}, over your max ${self.max_micros / 1e6}", response=resp)
        return {**pr, "accepts": [best]}, best

    def _sign_once(self, pid, fp, resp):
        quote, want = self._quote(resp)
        token, now = uuid.uuid4().hex, self.clock()
        with self._db() as db:
            r = db.execute("SELECT * FROM purchases WHERE id=?", (pid,)).fetchone()
            r = dict(r) if r else None
            if r and r["fp"] != fp:
                raise PaymentRefused("this purchase_id was already used for a different request", self._public(r))
            if r and r["state"] != "SIGNING":
                return r  # another worker signed while we were asking for the price: use its payment
            if r and 0 <= now - r["claimed_at"] < self.claim_seconds:  # a claim from the future means the clock moved back: take it over
                raise PaymentInProgress("another worker is signing this purchase", self._public(r))
            # an old SIGNING claim was never sent (a payment is saved before it is sent), so taking it over is safe
            db.execute("INSERT OR REPLACE INTO purchases (id, fp, state, token, claimed_at) VALUES (?,?,'SIGNING',?,?)", (pid, fp, token, now))
        try:
            header = str(self.sign(quote))
            a = self._check_signature(header, want)
        except BaseException:
            with self._db() as db:  # never sent: free the claim
                db.execute("DELETE FROM purchases WHERE id=? AND token=? AND state='SIGNING'", (pid, token))
            raise
        with self._db() as db:
            n = db.execute("UPDATE purchases SET state='SENT', header=?, payer=?, pay_to=?, micros=?, nonce=?, valid_before=? "
                           "WHERE id=? AND token=? AND state='SIGNING'",
                           (header, a["from"], a["to"], int(a["value"]), a["nonce"], int(a["validBefore"]), pid, token)).rowcount
        if n != 1:
            raise PaymentInProgress("signing took too long and another worker took over; this signature was discarded unsent", self.status(pid))
        return self._row(pid)

    @staticmethod
    def _check_signature(header, want):
        try:
            d = _b64json(header)
            a, acc = d["payload"]["authorization"], d["accepted"]
            good = (d["x402Version"] == 2 and acc["scheme"] == "exact" and acc["network"] == want["network"]
                    and acc["asset"].lower() == want["asset"].lower() and acc["payTo"].lower() == want["payTo"].lower()
                    and int(acc["amount"]) == int(want["amount"]) and a["to"].lower() == want["payTo"].lower() and int(a["value"]) == int(want["amount"])
                    and len(bytes.fromhex(a["nonce"][2:])) == 32 and int(a["validBefore"]) > 0 and a["from"]
                    and len(bytes.fromhex(d["payload"]["signature"][2:])) >= 65)
        except Exception:
            raise PaymentRefused("the signer did not return an EIP-3009 x402 payment; nothing was sent") from None
        if not good:
            raise PaymentRefused("the signed payment does not match the quote (payee, amount, network or asset); nothing was sent")
        return a

    def _pay(self, pid, req, row, timeout):
        with self._db() as db:
            # re-read under the lock: it may have been paid or released since
            cur = db.execute("SELECT state, header FROM purchases WHERE id=?", (pid,)).fetchone()
            if cur is None or cur["header"] != row["header"]:
                raise PaymentInProgress("this purchase changed while we were about to send; call again", None)
            paid = cur["state"] == "PAID"
            if not paid:
                db.execute("UPDATE purchases SET sends=sends+1 WHERE id=?", (pid,))
        if paid:
            raise AlreadyPaid("this purchase already succeeded; nothing was sent", self.status(pid))
        paid_req = req.copy()
        paid_req.headers["PAYMENT-SIGNATURE"] = row["header"]
        try:
            resp = self._send(paid_req, timeout)
        except Exception as e:
            raise PaymentUncertain(f"no answer after sending the payment ({type(e).__name__}). Call again with the same purchase_id: "
                                   "the same payment is resent, not a new one", self.status(pid)) from e
        if not 200 <= resp.status_code < 300:
            raise PaymentUncertain(f"the seller answered {resp.status_code} to the payment. It may or may not have settled; no new payment "
                                   "will be signed for this purchase_id", self.status(pid), resp)
        with self._db() as db:
            db.execute("UPDATE purchases SET state='PAID', receipt=? WHERE id=? AND header=?", (resp.headers.get("payment-response"), pid, row["header"]))
        return resp

    def release(self, purchase_id, chain_state):
        """Allow a NEW signature for a purchase that never settled. chain_state(payer, nonce, valid_before) must return
        (used, block_time) read at one block (see base_chain_state and omenz_chain_state). Released only if the payment is unused
        at a block whose own time is past its expiry: USDC refuses it from then on. The local clock is never trusted here."""
        row = self._row(str(purchase_id))
        if not row or row["state"] != "SENT":
            raise PaymentRefused("only a sent, unconfirmed payment can be released", self._public(row))
        used, block_time = chain_state(row["payer"], row["nonce"], row["valid_before"])
        if used is not False:
            raise PaymentRefused("the payment was used on-chain, or that could not be ruled out. Ask the seller for the result", self._public(row))
        left = row["valid_before"] + FINAL_MARGIN_S - int(block_time)
        if left > 0:
            raise PaymentRefused(f"the signed payment can still settle; try again in about {left}s", self._public(row))
        with self._db() as db:
            n = db.execute("DELETE FROM purchases WHERE id=? AND header=? AND state='SENT'", (row["id"], row["header"])).rowcount
        if n != 1:
            raise PaymentRefused("this purchase changed while the chain was being checked; nothing was released", self.status(row["id"]))


def base_chain_state(rpc_url="https://mainnet.base.org"):
    """Free check against a Base RPC: USDC.authorizationState(payer, nonce) and the time of that same block."""
    def rpc(method, params):
        import requests
        r = requests.post(rpc_url, timeout=20, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        r.raise_for_status()
        out = r.json().get("result")
        if not out:
            raise RuntimeError(f"the Base RPC gave no result for {method}; try again")
        return out

    def check(payer, nonce, valid_before):
        data = "0xe94a0102" + payer[2:].lower().rjust(64, "0") + nonce[2:].lower().rjust(64, "0")
        block = rpc("eth_getBlockByNumber", ["latest", False])
        out = rpc("eth_call", [{"to": BASE_USDC["eip155:8453"], "data": data}, block["number"]])
        if len(out) != 66:
            raise RuntimeError("unexpected RPC answer")
        return int(out, 16) != 0, int(block["timestamp"], 16)
    return check


def omenz_chain_state(paying_session, url="https://www.omenz.org/api/tollbooth/v1/settlement/status"):
    """Same check through OMENZ Settlement Status ($0.005 over x402, paid by paying_session), for agents without an RPC."""
    def check(payer, nonce, valid_before):
        r = paying_session.request("POST", url, json={"authorization": {"from": payer, "nonce": nonce, "validBefore": valid_before}}, timeout=60)
        if r.status_code != 200:
            raise RuntimeError(f"OMENZ Settlement Status answered {r.status_code}")
        d = r.json()
        if d.get("verdict") not in ("USED", "PENDING", "EXPIRED_UNUSED") or not d.get("chain_time"):
            raise RuntimeError(f"OMENZ Settlement Status could not tell: {d.get('verdict')}")
        return d["verdict"] == "USED", int(d["chain_time"])
    return check
