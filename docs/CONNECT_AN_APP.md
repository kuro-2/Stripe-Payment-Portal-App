# Connect an app

Your app needs a **server** that makes a few calls. It never deals with cards, Stripe or bank accounts.

## 1. Get the app's keys

On the [portal](https://kuro-2.github.io/Stripe-Payment-Portal-App/): **Apps → Add an app**.

- **Name**, and the **address for updates**: an `https://` address on your server (step 3). It can be added later.
- Tick the **restaurants** it may use. One that is already Ready needs nothing more from its owner.

You get three things, shown once: the **portal address**, the **access key** and the **signing secret**.
Keep them on your server. **Never put them in a phone app or a web page.**

Then press **Look** to set the colours, icon and picture its guests see.

## 2. Take a payment

In TypeScript, copy [`pay_client.ts`](../supabase/functions/_shared/pay_client.ts) into your server. It imports nothing.

```ts
const pay = new PayClient(PORTAL_ADDRESS, ACCESS_KEY);

const p = await pay.take({
  restaurant: "prime29-steakhouse",  // its short name on the portal
  amount: 2500,                      // cents, worked out by your server
  reference: "order-1001",           // your own order number
  description: "Order #1001",
});
// save p.payment_id with the order, then open p.pay_url on the guest's phone
```

Any other language:

```bash
curl -X POST "$PORTAL_ADDRESS" \
  -H "Authorization: Bearer $ACCESS_KEY" -H "Content-Type: application/json" \
  -d '{"restaurant":"prime29-steakhouse","amount":2500,"reference":"order-1001"}'
```

## 3. Hear how it went

Every change is posted to your address for updates, and repeated for up to three days until you answer 2xx.

```ts
const update = await readUpdate(rawBody, request.headers.get("pay-signature"), SIGNING_SECRET);
if (!update) return new Response("no", { status: 401 });     // not from the portal
const { reference, status } = update.payment;                // "order-1001", "paid"
```

- Check the signature on the body **exactly as it arrived**, before parsing it.
- An update can come twice or out of order. Act on the `payment` inside it, not on how many came.
- When the guest comes back to your app, also ask `pay.status(payment_id)`. Then a late update doesn't matter.
- **A guest coming back is not proof of payment.** Only `status: "paid"` is.

Other languages: `pay-signature` is `t=<seconds>,v1=<hex>`. The hex is HMAC-SHA256 of `<t>.<raw body>` with the
signing secret. Refuse it when `t` is more than 5 minutes off.

## 4. Try it

Test keys start with `pay_test_`. Pay with `4242 4242 4242 4242`, any later date and any CVC.
`4000 0000 0000 0002` is declined. When all is well, switch the portal to **Live**, add the app again there, and
put its `pay_live_…` key on your server. Nothing else changes.

## All the calls

Each carries `Authorization: Bearer <access key>`. Amounts are whole cents.

| Call | Does |
|---|---|
| `POST /pay` | Takes a payment |
| `GET /pay/{payment_id}` | The payment now |
| `POST /pay/{payment_id}/cancel` | Closes the page if it isn't paid yet |
| `POST /pay/{payment_id}/refund` | `reference`, and `amount` for part of it (left out: all that is left) |

What `POST /pay` takes:

| Field | |
|---|---|
| `restaurant`, `amount`, `reference` | Needed. The amount is 50 to 5,000,000 cents |
| `return_url`, `cancel_url` | Where the guest lands. Left out: the portal's thank-you page, in your look |
| `description`, `email` | Shown on, and filled in on, the card page |
| `expires_at` | When the page closes: 1 minute to 23 hours from now, normally 30 minutes |
| `currency` | Must be the restaurant's own; normally left out |
| `metadata` | Anything of yours, up to 2,000 characters; comes back with every update |

`status` is `waiting`, `paid`, `failed`, `expired` or `refunded`. A payment refunded in part stays `paid`, with
`refunded_amount` above 0. The same `reference` again gives the same payment.

Errors are `{ "error": "for people", "code": "for code" }`:

| Code | Means |
|---|---|
| `unknown_app` | Wrong, old or missing access key, or the app is turned off |
| `unknown_restaurant` | This app may not use that restaurant, or the name is wrong |
| `restaurant_not_ready` | Stripe's form isn't finished, or payments are turned off there |
| `reference_used` | Same reference, different amount or restaurant |
| `bad_request` | A field is missing or wrong; the text says which |
| `unknown_payment` | No such payment for this app |
| `not_paid`, `already_refunded`, `too_much` | The refund can't be made |
| `not_set_up` | The portal has no Stripe key for this mode |
| `page_refused` | Stripe refused to open the page |
| `try_again` | A passing problem. Send the same request again, with the same reference |
