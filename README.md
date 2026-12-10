# omenz-authorize

Run **OMENZ Authorize** before every x402 payment your agent makes.

One call ($0.002, paid over x402 with your same wallet) checks the payment before money moves:
- **Endpoint:** up and answering with valid x402 requirements.
- **Price:** within your max, and **fair** compared with similar x402 endpoints.
- **Recipient:** the pay-to address is a **known x402 seller** (catches swapped wallets) or matches the one you expect.
- **Sanctions:** the pay-to address is screened against OFAC's sanctioned crypto addresses (US Treasury SDN list, refreshed weekly). A sanctioned payee is an automatic DECLINE.
- **Your rules:** the owner's spend policy (caps, allowlists) and Permission Passport, if you send them.

You get **APPROVE / REVIEW / DECLINE**, the reasons, and a signed 5-minute authorization for your ledger. Anyone can verify it offline with the OMENZ public key at https://www.omenz.org/api/tollbooth/v1/passport/key.

Your keys stay in your process. OMENZ never holds funds.

Every answer lists what passed, the reasons for any REVIEW or DECLINE, and a `checks` block with the evidence: the live-quote preflight, how many x402 listings the payee runs, the sanctions screening (list date included), TLS and domain age, and price comparables. To see real answers before paying anything, try any route free in AYNE (see "Try it free" below). A step-by-step walkthrough is at https://www.omenz.org/agents/.

## Prices (live OMENZ prices; the source of truth is https://www.omenz.org/api/tollbooth/v1/pricing-policy)

| Call | Over x402 (per call) | On prepaid credits |
|---|---|---|
| Authorize (`authorize`, `AuthorizedPayer`) | $0.002 | 2% of the payment checked, min $0.0003 |
| Guard (`GuardPayer`, `guardFetch`) | $0.003 | 10 bps of the protected value, min $0.003, max $5 |
| Checkout open / close (`CheckoutPayer`) | $0.002 per side | 1% of the purchase per side, min $0.0002 |
| Send Check (`send_check`) | $0.005 | n/a |
| Local checks (0.6.0) | free: no network call | free |

Each route prices credits its own way, as listed above. Sections marked "NEW in x.y" say which version added a feature. All of them are current.

## NEW in 0.8.0: PayOnce for Node (free)

The same protection as PayOnce for Python (next section), for Node 22.13 or newer: **for each `purchaseId`, one signed payment is saved to a local file before it is sent, and every retry resends that one.** No OMENZ call, no fee, no account.

**Every worker that can make the same purchase must use the same `store` file, on one machine.** Two different store files can both pay. Don't share a store between Python and Node.

```bash
npm install github:OMENZ2026/omenz-authorize @x402/core @x402/evm viem
```

```js
import { setTimeout as sleep } from "node:timers/promises";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { PayOnce, x402Signer } from "omenz-authorize/pay-once";

const client = new x402Client().register("eip155:8453", new ExactEvmScheme(privateKeyToAccount(process.env.AGENT_WALLET_KEY)));
const buyer = new PayOnce(x402Signer(client), { maxPriceUsd: 0.05, store: "payments.db" });

let resp = null;
for (let attempt = 0; attempt < 4 && !resp; attempt++) {
  try {
    resp = await buyer.request("order-1042", "https://api.example.com/x402/search", { method: "POST", json: { q: "x" } });
  } catch (e) {
    if (e.name === "PaymentUncertain" || e.name === "PaymentInProgress") await sleep(1000 * 2 ** attempt);   // safe to retry: the SAME payment is resent
    else if (e.name === "AlreadyPaid") { console.log("already done", e.record); break; }
    else throw e;   // PaymentRefused and bad input: this call sent no payment
  }
}
// resp is null: look at buyer.status("order-1042") before doing anything else
```

`request` takes `method`, `headers`, `json` or `body` (string, bytes, URLSearchParams) and `timeoutMs` (default 60000). Anything else is refused. It returns a normal `Response`. A success answer is the seller's word, not proof of settlement.

The errors mean the same as in the Python table below. **To buy the same thing again on purpose, use a new id.** A payment stuck on `PaymentUncertain` can be released for one new signature only after it expired unused, both read from the same Base block:

```js
import { baseChainState } from "omenz-authorize/pay-once";
await buyer.release("order-1042", baseChainState());   // free public Base RPC; pass your own URL for production
```

`buyer.status(id)` returns `null` or `{ state, payer, payTo, amountUsd, nonce, validBefore, sends, paymentResponse }`. An id is tied to its method, URL, body and headers (login and tracing headers may change). Using it for anything else is refused, and so is passing your own payment header.

**Limits:** x402 v2, `exact`, USDC on Base only. The store must be on a local disk. If you delete it, the same id can be paid again. It holds signed payments and is never cleaned up for you, so keep it private and out of git. PayOnce uses Node's global `fetch`: don't replace that with one that pays by itself.

**Tested:** `tests/test_pay_once.mjs`, real SDK signatures against a local seller: lost, cut-off and timed-out answers, restarts, re-billing, altered signatures, and 8 processes racing for one purchase. No funded payment has been run through it yet.

## NEW in 0.7.0: PayOnce (Python, free): retries resend the same payment

Your agent pays, the connection drops, it retries. A normal x402 client signs a **new** payment on the retry, so the seller can be paid twice. `PayOnce` keeps **one signed payment per `purchase_id`**, saves it to a local file before sending it, and resends that same payment on every retry. (If a signer stalls and another worker takes over, the late signature is thrown away unsent.) USDC can settle one signed authorization only once.

It runs in your process. No OMENZ call, no fee, no account.

**Every worker that can make the same purchase must use the same `store` file, on one machine.** Two different store files can both pay.

```bash
pip install "omenz-authorize[payonce] @ git+https://github.com/OMENZ2026/omenz-authorize#subdirectory=python"
```

```python
import os, time
from eth_account import Account
from x402 import x402ClientSync
from x402.mechanisms.evm.exact import ExactEvmScheme
from omenz_authorize import PayOnce, PaymentUncertain, PaymentInProgress, PaymentRefused, AlreadyPaid, x402_signer

client = x402ClientSync().register("eip155:8453", ExactEvmScheme(Account.from_key(os.environ["AGENT_WALLET_KEY"])))
buyer = PayOnce(x402_signer(client), max_price_usd=0.05, store="payments.db")

resp = None
for attempt in range(4):
    try:
        resp = buyer.request("order-1042", "POST", "https://api.example.com/x402/search", json={"q": "x"})
        break
    except (PaymentUncertain, PaymentInProgress):
        time.sleep(2 ** attempt)       # safe to retry: the SAME payment is resent
    except AlreadyPaid as e:
        print("already done", e.record)
        break
    except PaymentRefused as e:
        print("no payment was sent by this call:", e)
        break
# resp is None: look at buyer.status("order-1042") before doing anything else
```

`purchase_id` ("order-1042") is yours: use one stable id per purchase, such as an order, task or job id. **To buy the same thing again on purpose, use a new id.**

| You get | Meaning | Do this |
|---|---|---|
| a response | the seller answered with success after getting the payment, or no payment was needed | check its status and use it. A success answer is the seller's word, not proof of settlement |
| `PaymentUncertain` | the payment was sent, but no success came back | call again with the same id |
| `PaymentInProgress` | another worker is signing this purchase | wait a moment, call again |
| `AlreadyPaid` | the seller already answered this id with success | use the result you saved (PayOnce does not store responses) |
| `PaymentRefused` | this call sent no payment: over your max, wrong network, or the id was used with another method, URL, body or `headers=` (login and tracing headers may change) | read the message |

`buyer.status(purchase_id)` returns `None` if the id is unknown, or a dict: `state` (`SIGNING`, `SENT` = sent or about to be, no success yet, `PAID` = the seller answered with success), `payer`, `pay_to`, `amount_usd`, `nonce`, `valid_before`, `sends`, `payment_response`.

**Stuck on `PaymentUncertain`?** You can sign a new payment only after the old one has expired **and** is still unused, both read from the same Base block. `release` refuses in every other case, and your computer's clock doesn't matter:

```python
from omenz_authorize import base_chain_state
buyer.release("order-1042", base_chain_state())     # free, through a public Base RPC; pass your own rpc_url for production
```

No RPC? `omenz_chain_state(paying_session)` asks OMENZ Settlement Status instead ($0.005).

**Limits**
- x402 v2, `exact` scheme, USDC on Base only.
- The `store` file must be on a local disk, not a network drive. Workers on different machines are not coordinated.
- It uses its own plain `requests` session. Sessions that pay, resend or hook by themselves are refused.
- It only covers payments made through `PayOnce`. A new `purchase_id` is a new payment.
- If you delete the store, it forgets what was paid, and the same id can be paid again.
- The store holds signed payments and is never cleaned up for you. Keep it private and out of git.
- It does not judge the seller. Use Guard (below) for that.

**Tested:** `tests/test_pay_once.py` uses real SDK signatures against a local seller: lost answers, restarts, re-billing, a tampered signature, and 8 processes racing for one purchase. No funded payment has been run through it yet.

## NEW in 0.6.0: free local checks before the paid Guard

`guardFetch` / `GuardPayer` now run five checks **inside your process** before calling OMENZ. They need no network and cost nothing:

| Check | Option (JS / Python) | Stops |
|---|---|---|
| Duplicate | `dedupeSeconds` / `dedupe_seconds` (default 120) | a second attempt at the same method + URL + body (JSON compared by content, not key order) inside the window (retry loops) |
| Block list | `blockHosts` / `block_hosts` | hosts you never pay |
| Allow list | `allowHosts` / `allow_hosts` | any host not on your list |
| Price cap | `maxPriceUsd` / `max_price_usd` | a price over your max. Checked on your quote before Guard, and again on the seller's real price once Guard reports it, before paying |
| Daily cap | `dailyCapUsd` / `daily_cap_usd` | target prices in this process past your daily cap. Checked on your quoted price before Guard, and again on the seller's real price once Guard reports it, before paying (OMENZ fees not counted) |

A local stop throws `GuardStopped` with `source: "local"` and `fee_usd: 0`, and OMENZ is never called. A call that passes all five still goes through the paid Guard. Over x402 that is **$0.003 per call**. On prepaid credits it is priced by value instead: 10 bps of the protected value, min $0.003, max $5. Only the server checks the payee's identity and track record, your on-chain duplicate history, price changes, delivery, and settlement rescue.

Notes:
- A payment attempt that throws (timeout, network error) still counts toward the duplicate window, even if it may not have settled, because a blind retry is exactly what this check is meant to stop.
- A server STOP does not count, so you can fix the problem and retry.
- The daily cap counts every payment attempt, including one that threw. That keeps the cap on the safe side.
- If the seller's real price (reported by Guard) is over your max or would exceed your daily cap, the seller is not paid. That stop has `source: "local_after_guard"`, because the Guard call was already made and charged.
- In JS, only plain objects, arrays, strings and URLSearchParams get a content key. FormData, Blob, streams, buffers and other class instances skip the local duplicate check. The server Guard still checks duplicates.
- The duplicate and daily-cap memory lasts for this process only. For a cap shared across processes, use a Shared Budget (`budgetId`).

```js
const buy = guardFetch(fetchWithPayment, { payer: myWallet, maxPriceUsd: 0.05, dailyCapUsd: 2, allowHosts: ["api.example.com"] });
```

**Building OMENZ into your agent?** Ask hello@omenz.org for $5 of free Guard calls (prepaid credit).

## NEW in 0.4.0: Send Check before your agent sends money

`send_check()` / `sendCheck()` calls OMENZ Send Check ($0.005) before your agent sends USDC or ETH on Base:
- **STOP**: the recipient is OFAC-sanctioned, is the token contract itself (funds lost), is a **lookalike of a payee you used before** (address poisoning: same first and last 4 characters, different address), or the balance can't cover it.
- **CAUTION**: the recipient is a contract or an address that has never sent a transaction.
- **SEND**: none of the above.

```python
from omenz_authorize import send_check, SendStopped
send_check(paying_session, to="0xRecipient", amount=25, asset="USDC", sender="0xYourWallet")  # raises SendStopped on STOP / CAUTION
```

```js
import { sendCheck } from "omenz-authorize/js/index.js";
await sendCheck(fetchWithPayment, { to: "0xRecipient", amount: 25, asset: "USDC", from: "0xYourWallet" });
```

## NEW in 0.3.0: Transaction Guard: the OMENZ commerce control plane in one wrapper

`guardFetch` / `GuardPayer` run every payment your agent makes through **one OMENZ call before money moves** (`POST /v1/guard`, $0.003):
- budget authorized
- counterparty checked
- **duplicate payment** checked (OMENZ records + your on-chain history)
- quoted price unchanged
- settlement economics
- expected delivery recorded

It pays only on **GO**. Then it closes with a verified receipt: settled → delivery verified → signed receipt.

If the paid request **throws** (timeout or network error), it calls **Settlement Rescue** for you. You get SETTLED / NOT_SETTLED / STILL_UNCERTAIN, so your agent never re-pays blind.

Don't know which seller to use? Pass `{ need: "token price" }`. The OMENZ Market job desk picks the working provider and guards it.

Larger purchases on prepaid credits are value-priced at **10 bps of the protected value** (min $0.003, max $5).

```js
import { guardFetch } from "omenz-authorize/js/index.js";
const buy = guardFetch(fetchWithPayment, { payer: myWallet, maxPriceUsd: 0.05, budgetId, budgetKey });
const { data, receipt } = await buy("https://api.example.com/x402/price", { purpose: "BTC price", quotedPriceUsd: 0.003 });
const r2 = await buy({ need: "token price" });
```

```python
from omenz_authorize import GuardPayer, GuardStopped
buyer = GuardPayer(paying_session, payer="0xYourWallet", max_price_usd=0.05, budget_id="bg_...", budget_key="...")
resp, data, guard, receipt = buyer.request("GET", "https://api.example.com/x402/price", purpose="BTC price")
```

## NEW in 0.2.0: OMENZ Checkout (the whole buyer layer, one wrapper)

`checkoutFetch` / `CheckoutPayer` wrap your paying fetch/session so **every purchase** gets:

- **Before paying** (`checkout/open`):
  - the cheapest seller that answers right now, if you only say what you need (`{ q: "token price" }`)
  - Authorize
  - the seller's OMENZ track record
  - a draw from your team's **Shared Budget**

  You get GO / REVIEW / STOP. The library only pays on GO.
- **After paying** (`checkout/close`):
  - settlement verified on Base
  - delivery checked against what the seller advertised
  - a **signed receipt**
  - the money goes back to the budget if the payment never happened
  - the seller's track record is updated

Price: $0.002 per side over x402. High volume: buy prepaid credits once (`POST /v1/credits/buy-1`) and pass `creditId/creditKey` (`credit_id/credit_key`). Each side then costs **1% of the purchase, minimum $0.0002**, with no per-call settlement.

```js
import { checkoutFetch } from "omenz-authorize/js/index.js";
const buy = checkoutFetch(fetchWithPayment, { maxPriceUsd: 0.05, budgetId, budgetKey, agent: "worker-3" });
const { data, receipt } = await buy({ q: "token price" });          // OMENZ picks the seller
const r = await buy("https://api.example.com/x402/search", { method: "POST", body: JSON.stringify({ q: "x" }) });
```

```python
from omenz_authorize import CheckoutPayer, CheckoutStopped
buyer = CheckoutPayer(paying_session, max_price_usd=0.05, budget_id="bg_...", budget_key="...", agent="worker-3")
resp, data, checkout, receipt = buyer.request("GET", q="token price")
```

A team budget is one call: `POST https://www.omenz.org/api/tollbooth/v1/budget/create {"cap_usd": 2, "period": "day"}`. It gives every agent the `spender_key`. OMENZ keeps the count and never holds money.

## Python

```bash
pip install "git+https://github.com/OMENZ2026/omenz-authorize#subdirectory=python"
```

```python
from omenz_authorize import AuthorizedPayer, AuthorizationDeclined

# paying_session = a requests-compatible session that already pays x402 (for example from the x402 Python SDK)
payer = AuthorizedPayer(paying_session, max_price_usd=0.05, policy={"daily_cap_usd": 5})
try:
    resp, auth = payer.request("POST", "https://api.example.com/x402/search", json={"q": "agent payments"})
except AuthorizationDeclined as e:
    print("blocked:", e.result["decline_reasons"])
```

## JavaScript

```bash
npm install github:OMENZ2026/omenz-authorize
```

```js
import { authorizedFetch } from "omenz-authorize/js/index.js";
// fetchWithPayment = the x402-paying fetch you already use
const pay = authorizedFetch(fetchWithPayment, { maxPriceUsd: 0.05, policy: { daily_cap_usd: 5 } });
const { response, authorization } = await pay("https://api.example.com/x402/search", { method: "POST", body: JSON.stringify({ q: "x" }) });
```

## Quickstart

First five minutes (try free, see the 402, pay with the x402 client, buy safely): https://www.omenz.org/agents/

## Try it free

AYNE, the OMENZ playzone, shows a sample authorization without paying:
https://www.omenz.org/api/tollbooth/ayne/v1/authorize

## Prepaid credits and Job Jackets (0.5.0)

**Credits:** pay once, then check many payments with no per-check settlement (Authorize at 2% of the checked payment, min $0.0003).

```python
import requests
from omenz_authorize import Credits
c = Credits.buy(paying_session, dollars=1)          # one $1 x402 payment; keep c.credit_key secret (shown once)
res = c.authorize(requests.Session(), "https://api.example.com/x402/search", max_price_usd=0.05)
print(c.balance(requests.Session()))
```

**Job Jacket:** the minimum working state for one job. A worker checks it out for a shift (with a lease) and checks it back in as a new version. The next worker resumes in one call. $0.002 per call.

```python
from omenz_authorize import Jacket
j = Jacket.create(paying_session, objective="reconcile November invoices", state={"done": []})
work = j.checkout(paying_session, worker="agent-7")
j.checkin(paying_session, worker="agent-7", state_patch={"done": ["inv-1"]}, checkpoint="inv-1 matched")
```

JS: `Credits.buy(payingFetch, 1)`, `credits.authorize(fetch, url)`, `Jacket.create(payingFetch, objective)`, `jacket.checkout(payingFetch, worker)`, `jacket.checkin(payingFetch, worker, { state_patch })`.
Try both free first: pass `base="https://www.omenz.org/api/tollbooth/ayne/v1"` (tests/test_jacket_credits.py, tests/test_jacket.mjs).

## Links

- API and all tools: https://www.omenz.org/openapi.json
- MCP: https://www.omenz.org/mcp
- Pricing policy (errors are not charged): https://www.omenz.org/api/tollbooth/v1/pricing-policy

MIT licensed. By OMENZ (https://omenz.org).
