// Small, fast checks of the payment service's own rules (no database). The whole flow, with the real database,
// is supabase/tests/payments_e2e.ts.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { PayClient, PayError, readUpdate } from "../_shared/pay_client.ts";
import { compact, formEncode, hasKey, hmacHex, stripe, STRIPE_VERSION, StripeError, verifySignature } from "../_shared/stripe.ts";
import { DB, installFetch, INTERNAL_TOKEN, internalOk, jsonRes, on, post, rpcRoute } from "../_shared/test_utils.ts";
import { setEnv } from "../_shared/platform.ts";
import { accountRequest, branding, cleanLook, goodUrl, handler, readAccount, readSession } from "./handler.ts";

Deno.test("form encoding nests like Stripe expects and leaves empty values out", () => {
  assertEquals(formEncode({ a: 1, b: { c: ["x y"], d: undefined, e: null, f: "" }, g: [{ h: true }] }), "a=1&b%5Bc%5D%5B0%5D=x%20y&g%5B0%5D%5Bh%5D=true");
});

Deno.test("/v2 calls are JSON without the empty values", async () => {
  assertEquals(compact({ a: 1, b: { c: undefined, d: "" }, e: [{ f: false, g: null }] }), { a: 1, e: [{ f: false }] });
  const f = installFetch([on("POST", /api\.stripe\.com/, () => jsonRes(200, { id: "x" }))]);
  setEnv({ STRIPE_TEST_KEY: "rk_test_x" });
  try {
    await stripe("POST", "/v2/core/accounts", { a: { b: true }, c: undefined }, { live: false, idempotencyKey: "k" });
    assertEquals([f.calls[0].headers.get("content-type"), f.calls[0].body], ["application/json", { a: { b: true } }]);
  } finally {
    f.restore();
    setEnv(null);
  }
});

Deno.test("the look of the card page: known values only, in Stripe's words", () => {
  assertEquals(cleanLook({ background: "#171717", button: "red", corners: "pill", font: "comic", logo: "http://x.test/a.png", extra: 1 }), { background: "#171717", corners: "pill" });
  assertEquals(cleanLook({ corners: "constructor" }), {});
  assertEquals([branding({}), branding({ photo: "https://x.test/p.jpg" }), branding("x")], [undefined, undefined, undefined]);
  assertEquals((branding({ button: "#F70206", corners: "square", logo: "https://x.test/a.png", icon: "https://x.test/i.png" })), { button_color: "#F70206", border_style: "rectangular", logo: { type: "url", url: "https://x.test/a.png" }, icon: { type: "url", url: "https://x.test/i.png" } });
});

Deno.test("signatures: right secret, right body, not old", async () => {
  const now = 1_800_000_000_000, t = now / 1000, body = '{"a":1}';
  const v1 = await hmacHex("whsec_a", `${t}.${body}`);
  assert(await verifySignature(`t=${t},v0=zz,v1=bad,v1=${v1}`, body, "whsec_a", now));
  assert(!await verifySignature(`t=${t},v1=${v1}`, body + " ", "whsec_a", now));
  assert(!await verifySignature(`t=${t},v1=${v1}`, body, "whsec_b", now));
  assert(!await verifySignature(`t=${t},v1=${v1}`, body, "", now));
  assert(!await verifySignature(`t=${t},v1=${v1}`, body, "whsec_a", now + 301_000));
  assert(!await verifySignature(null, body, "whsec_a", now));
});

Deno.test("a test key never works for live, and the other way round", () => {
  setEnv({ STRIPE_TEST_KEY: "rk_live_x", STRIPE_LIVE_KEY: "rk_test_x" });
  assertEquals([hasKey(false), hasKey(true)], [false, false]);
  setEnv({ STRIPE_TEST_KEY: " rk_test_x\n", STRIPE_LIVE_KEY: "sk_live_x" });
  assertEquals([hasKey(false), hasKey(true)], [true, true]);
  setEnv(null);
});

Deno.test("a Stripe write carries the version, the account and an idempotency key; 4xx is final, 5xx is not", async () => {
  let answer = () => jsonRes(200, { id: "x" });
  const f = installFetch([on("POST", /api\.stripe\.com/, () => answer())]);
  setEnv({ STRIPE_TEST_KEY: "rk_test_x" });
  try {
    await stripe("POST", "/v1/refunds", { amount: 5 }, { live: false, account: "acct_1", idempotencyKey: "k" });
    const h = f.calls[0].headers;
    assertEquals([h.get("stripe-version"), h.get("stripe-account"), h.get("idempotency-key")], [STRIPE_VERSION, "acct_1", "k"]);
    await assertRejects(() => stripe("POST", "/v1/refunds", {}, { live: false }), Error, "idempotency");
    answer = () => jsonRes(400, { error: { message: "no", code: "c" } });
    await assertRejects(() => stripe("POST", "/v1/refunds", {}, { live: false, idempotencyKey: "k" }), StripeError, "no");
    answer = () => jsonRes(500, {});
    const e = await assertRejects(() => stripe("POST", "/v1/refunds", {}, { live: false, idempotencyKey: "k" }), Error);
    assert(!(e instanceof StripeError));
  } finally {
    f.restore();
  }
});

Deno.test("only complete + paid is paid", () => {
  const pi = { id: "pi_1", latest_charge: { payment_method_details: { card: { brand: "visa", last4: "4242" } } } };
  assertEquals(readSession({ status: "complete", payment_status: "paid", amount_total: 10, currency: "usd", payment_intent: pi }),
    { state: "paid", amount: 10, currency: "usd", payment_id: "pi_1", card: { brand: "Visa", last4: "4242", label: "Visa ···· 4242" } });
  assertEquals(readSession({ status: "complete", payment_status: "unpaid" }).state, "open");
  assertEquals(readSession({ status: "open", payment_status: "unpaid" }).state, "open");
  assertEquals(readSession({ status: "expired", payment_status: "unpaid" }).state, "expired");
});

Deno.test("accounts: the restaurant pays Stripe's fee and Stripe carries the losses", () => {
  const a = accountRequest({ id: "m", slug: "x", name: "X", owner_email: "o@x.test" }, { business_type: "company", legal_name: "X LLC", tax_id: "12-3456789", phone: "(313) 555-0100", statement_name: "PRIME*29" });
  assertEquals(a, {
    display_name: "X", contact_email: "o@x.test", contact_phone: "+13135550100", dashboard: "full",
    identity: { country: "US", entity_type: "company", business_details: { registered_name: "X LLC", id_numbers: [{ type: "us_ein", value: "123456789" }] } },
    configuration: { merchant: { capabilities: { card_payments: { requested: true } }, mcc: "5812", support: { phone: "+13135550100" }, statement_descriptor: { descriptor: "PRIME29" } } },
    defaults: { currency: "usd", responsibilities: { fees_collector: "stripe", losses_collector: "stripe" }, profile: { doing_business_as: "X" } },
    metadata: { restaurant: "x", merchant_id: "m" },
  });
  // nothing known but the name: the owner's form asks for the rest
  assertEquals(accountRequest({ id: "m", slug: "x", name: "X", owner_email: "o@x.test" }, {}).identity, { country: "US" });
  assertEquals(accountRequest({ id: "m", slug: "x", name: "X", owner_email: "o@x.test" }, { business_type: "individual", tax_id: "1" }).identity, { country: "US", entity_type: "individual" });
  assertEquals(readAccount({ charges_enabled: true, requirements: { currently_due: ["a", "b"], past_due: ["a"] } }).requirements, ["a", "b"]);
});

Deno.test("return addresses: https, or localhost while developing", () => {
  assertEquals(["https://a.test/x?y=1", "http://localhost:3000", "http://a.test", "javascript:alert(1)", "https://u:p@a.test", "", null].map(goodUrl), [true, true, false, false, false, false, false]);
});

Deno.test("no access key, wrong shape of key, unsigned webhook, foreign tick: refused before any work", async () => {
  const f = installFetch([rpcRoute("pay_app_by_key", () => null), rpcRoute("pay_internal_ok", () => false)]);
  try {
    assertEquals((await handler(post(`${DB}/functions/v1/pay`, {}))).status, 401);
    assertEquals((await handler(post(`${DB}/functions/v1/pay`, {}, { authorization: "Bearer hello" }))).status, 401);
    assertEquals(f.calls.length, 0);
    assertEquals((await handler(post(`${DB}/functions/v1/pay/webhook`, { id: "evt" }))).status, 400);
    assertEquals((await handler(post(`${DB}/functions/v1/pay/tick`, {}, { "x-internal-token": "y".repeat(40) }))).status, 401);
    assertEquals((await handler(post(`${DB}/functions/v1/pay/admin`, { action: "home" }))).status, 403);
  } finally {
    f.restore();
  }
});

Deno.test("the plug: errors keep their code, and updates need the right signature", async () => {
  const f = installFetch([on("POST", /\/pay$/, () => jsonRes(409, { error: "Not yet.", code: "restaurant_not_ready" }))]);
  try {
    const e = await assertRejects(() => new PayClient("https://x.test/pay/", "k").take({ restaurant: "a", amount: 1, reference: "r", return_url: "https://a.test" }), PayError, "Not yet.");
    assertEquals(e.code, "restaurant_not_ready");
  } finally {
    f.restore();
  }
  const raw = '{"type":"payment.paid","payment":{}}', t = Math.floor(Date.now() / 1000);
  assertEquals((await readUpdate(raw, `t=${t},v1=${await hmacHex("s", `${t}.${raw}`)}`, "s"))?.type, "payment.paid");
  assertEquals(await readUpdate(raw, `t=${t},v1=${await hmacHex("x", `${t}.${raw}`)}`, "s"), null);
});

// ---- refunds Stripe already has are only read back, never made again ----------------------------------
const PAY = "pay_" + "1".repeat(32);
const payRow = { id: "p1", ref: PAY, app_id: "app1", live: false, reference: "o-1", amount_cents: 1000, currency: "usd", fee_cents: 0, status: "paid", provider_account_id: "acct_test", provider_payment_id: "pi_test" };
const refundRow = (reference: string, source: string, provider_refund_id: string | null) =>
  ({ id: `id-${reference}`, ref: `ref_${reference.replace(/\W/g, "")}`, reference, amount_cents: 100, status: "pending", source, provider_refund_id, error: null, attempts: 6 });
const ROWS: Record<string, ReturnType<typeof refundRow>> = {
  "provider:re_dash": refundRow("provider:re_dash", "PROVIDER", "re_dash"), // made in Stripe's own dashboard
  "old": refundRow("old", "APP", "re_old"), // ours, Stripe answered pending more than a day ago
  "lost": refundRow("lost", "APP", null), // ours, never reached Stripe
};
const payFound = () => ({ payment_id: PAY, status: "paid", refunds: Object.values(ROWS).map((r) => ({ refund_id: r.ref, reference: r.reference, amount: 100, status: "pending" })), _row: payRow });
const STRIPE_ENV = { SUPABASE_URL: DB, SUPABASE_SERVICE_ROLE_KEY: "service-key", STRIPE_TEST_KEY: "rk_test_x" };

Deno.test("the minute job sends a refund to Stripe only when Stripe has never had it", async () => {
  const results: Record<string, unknown>[] = [];
  const f = installFetch([
    internalOk,
    rpcRoute("pay_due", () => ({ expired: [], auto_refunds: [], refunds: Object.values(ROWS).map((r) => ({ id: r.id, ref: PAY })) })),
    rpcRoute("pay_find", () => payFound()),
    rpcRoute("pay_refund_sync", () => ({})),
    rpcRoute("pay_refund_start", (a) => ({ refund: ROWS[String(a.p_reference)], payment: payRow })),
    rpcRoute("pay_refund_result", (a) => (results.push(a), { status: a.p_status })),
    rpcRoute("pay_updates_claim", () => []),
    on("GET", /api\.stripe\.com\/v1\/refunds\?/, () => jsonRes(200, { data: [] })),
    on("GET", /api\.stripe\.com\/v1\/refunds\/re_/, (c) => jsonRes(200, { id: c.url.split("/").pop(), status: "succeeded" })),
    on("POST", /api\.stripe\.com\/v1\/refunds$/, () => jsonRes(200, { id: "re_new", status: "succeeded" })),
  ]);
  setEnv(STRIPE_ENV);
  try {
    const res = await handler(post(`${DB}/functions/v1/pay/tick`, {}, { "x-internal-token": INTERNAL_TOKEN }));
    assertEquals([res.status, (await res.json()).problems], [200, 0]);
    // three pending refunds of one payment, looked at once: only the one Stripe never had is made
    const made = f.calls.filter((c) => c.method === "POST" && /\/v1\/refunds$/.test(c.url));
    assertEquals(made.map((c) => c.headers.get("idempotency-key")), ["refund:ref_lost"]);
    assertEquals(f.count(/\/v1\/refunds\?/, "GET"), 1);
    const read = f.calls.filter((c) => c.method === "GET" && /\/v1\/refunds\/re_/.test(c.url));
    assert(read.every((c) => c.headers.get("stripe-account") === "acct_test"), "read back on the restaurant's account");
    assertEquals(read.map((c) => c.url.split("/").pop()).sort(), ["re_dash", "re_old"]);
    assertEquals(results.length, 3);
    // each answer is written to its own row with its own Stripe id
    for (const r of results) {
      const want = { "id-provider:re_dash": "re_dash", "id-old": "re_old", "id-lost": "re_new" }[String(r.p_refund_id)];
      assertEquals(r.p_provider_refund_id, want);
    }
  } finally {
    f.restore();
  }
});

Deno.test("an app asking again about a refund Stripe has: read back, never made again, even if Stripe can't answer", async () => {
  const KEY = "pay_test_" + "0".repeat(48);
  const f = installFetch([
    rpcRoute("pay_app_by_key", () => ({ id: "app1", live: false })),
    rpcRoute("pay_find", () => payFound()),
    rpcRoute("pay_refund_start", (a) => ({ refund: ROWS[String(a.p_reference)], payment: payRow })),
    rpcRoute("pay_refund_result", () => { throw new Error("nothing to write"); }),
    rpcRoute("pay_updates_claim", () => []),
    on("GET", /api\.stripe\.com\/v1\/refunds\/re_/, () => jsonRes(404, { error: { message: "No such refund", code: "resource_missing" } })),
    on("POST", /api\.stripe\.com\/v1\/refunds$/, () => jsonRes(200, { id: "re_twice", status: "succeeded" })),
  ]);
  setEnv(STRIPE_ENV);
  try {
    const res = await handler(post(`${DB}/functions/v1/pay/${PAY}/refund`, { reference: "old" }, { authorization: `Bearer ${KEY}` }));
    assertEquals([res.status, (await res.json()).status], [200, "pending"]);
    assertEquals([f.count(/\/v1\/refunds\/re_old$/, "GET"), f.count(/\/v1\/refunds$/, "POST")], [1, 0]);
  } finally {
    f.restore();
  }
});
