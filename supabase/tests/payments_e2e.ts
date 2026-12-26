// The payment portal, end to end: the real Edge Functions (pay, demo-shop) and the real database, with a stand-in
// for Stripe that keeps state and honours idempotency keys. Nothing leaves the machine.
//
//   deno run --allow-run --allow-env supabase/tests/payments_e2e.ts "postgresql://postgres@127.0.0.1:5432/pay_local"
//
// Use a throwaway database (supabase/local/run_local.sh makes one and runs this too): this writes to it.
// PSQL=<path> when psql is not on the PATH. A clean run ends with "PAYMENTS E2E: ALL CHECKS PASSED".
import { handler as demoShop } from "../functions/demo-shop/handler.ts";
import { handler as pay } from "../functions/pay/handler.ts";
import { PayClient, readUpdate } from "../functions/_shared/pay_client.ts";
import { setHttpRuntime } from "../functions/_shared/http.ts";
import { setEnv } from "../functions/_shared/platform.ts";
import { hmacHex, STRIPE_VERSION } from "../functions/_shared/stripe.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
const dbUrl = Deno.args[0];
if (!dbUrl) throw new Error("Give the address of a throwaway database.");
if (!/127\.0\.0\.1|localhost/.test(dbUrl)) throw new Error("Only a local throwaway database.");

// ---- database: one psql kept open; every query answers with one line of JSON ---------------------------
const psql = new Deno.Command(Deno.env.get("PSQL") ?? "psql", {
  args: ["-X", "-q", "-t", "-A", "-d", dbUrl],
  env: { PGCLIENTENCODING: "UTF8", PGOPTIONS: "-c client_min_messages=warning" },
  stdin: "piped",
  stdout: "piped",
  stderr: "inherit",
}).spawn();
const writer = psql.stdin.getWriter();
const reader = psql.stdout.pipeThrough(new TextDecoderStream()).getReader();
let buffer = "", turn: Promise<unknown> = Promise.resolve(), n = 0;
function raw(sql: string): Promise<string> {
  const run = async () => {
    const mark = `~~${++n}~~`;
    await writer.write(new TextEncoder().encode(`${sql}\n\\echo ${mark}\n`));
    while (!buffer.includes(mark)) {
      const { value, done } = await reader.read();
      if (done) throw new Error("psql stopped");
      buffer += value;
    }
    const i = buffer.indexOf(mark);
    const out = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + mark.length);
    return out;
  };
  return (turn = turn.then(run, run)) as Promise<string>;
}
const lit = (v: unknown) => (v === null || v === undefined ? "null" : `'${String(v).replaceAll("'", "''")}'`);
const sql = async <T = Any>(q: string): Promise<T> => JSON.parse((await raw(`select coalesce(to_jsonb((${q})), 'null'::jsonb);`)) || "null");
const exec = async (q: string) => {
  const out = await raw(`do $x$ begin ${q} end $x$; select 'ok';`);
  if (out !== "ok") throw new Error(`sql failed: ${q}`);
};
await raw(`create function pg_temp.call(f text, j jsonb) returns jsonb language plpgsql as $f$
declare args text; r jsonb;
begin
  select string_agg(format('%I => %s', a.name, case when a.typ = 'jsonb'::regtype then format('nullif($1 -> %L, ''null'')', a.name) else format('($1 ->> %L)::%s', a.name, a.typ::regtype) end), ', ')
    into args from pg_proc p, unnest(p.proargnames, p.proargtypes::oid[]) as a(name, typ) where p.pronamespace = 'public'::regnamespace and p.proname = f and j ? a.name;
  execute format('select to_jsonb(public.%I(%s))', f, coalesce(args, '')) into r using j;
  return jsonb_build_object('ok', true, 'data', r);
exception when others then return jsonb_build_object('ok', false, 'message', sqlerrm, 'code', sqlstate);
end $f$;`);
const call = (f: string, args: unknown): Promise<Any> => sql(`pg_temp.call(${lit(f)}, ${lit(JSON.stringify(args))}::jsonb)`);

// ---- Stripe, standing in -------------------------------------------------------------------------------
const stripe = {
  accounts: {} as Record<string, Any>,
  sessions: {} as Record<string, Any>,
  intents: {} as Record<string, Any>,
  refunds: {} as Record<string, Any>,
  done: {} as Record<string, { body: string; res: Any }>,
  log: [] as { method: string; path: string; account: string | null; form: URLSearchParams }[],
  down: 0, // answer the next N calls with 500 after doing the work (the answer is lost)
  refundStatus: "succeeded",
  seq: 0,
};
const id = (p: string) => `${p}_${(++stripe.seq).toString().padStart(6, "0")}`;
const err = (status: number, message: string) => Response.json({ error: { message, code: "test" } }, { status });
function stripeApi(url: URL, method: string, headers: Headers, body: string): Response {
  const account = headers.get("stripe-account");
  // like the real one: /v2 takes JSON only, /v1 forms only
  const v2 = url.pathname.startsWith("/v2/");
  if (method === "POST" && headers.get("content-type") !== (v2 ? "application/json" : "application/x-www-form-urlencoded")) return err(400, "wrong content type");
  const f = new URLSearchParams(method === "GET" ? url.search : v2 ? "" : body);
  stripe.log.push({ method, path: url.pathname, account, form: f });
  if (headers.get("stripe-version") !== STRIPE_VERSION) return err(400, "wrong version");
  if (!/^Bearer rk_test_/.test(headers.get("authorization") ?? "")) return err(401, "wrong key");
  const key = headers.get("idempotency-key");
  if (method === "POST" && !key) return err(400, "no idempotency key");
  const saved = key ? stripe.done[key] : undefined;
  if (saved && saved.body !== body) return err(400, "Keys for idempotent requests can only be used with the same parameters");
  let res = saved?.res;
  if (!res) {
    res = stripeDo(url.pathname, method, f, account, v2 && body ? JSON.parse(body) : {});
    if (res instanceof Response) return res;
    if (key) stripe.done[key] = { body, res: structuredClone(res) };
  }
  if (stripe.down > 0) {
    stripe.down--;
    return err(500, "lost answer");
  }
  return Response.json(res);
}
function stripeDo(path: string, method: string, f: URLSearchParams, account: string | null, j: Any): Any {
  let m;
  if (path === "/v1/accounts" && method === "POST") return err(400, "Stripe no longer recommends Accounts v1 for new Connect integrations.");
  if (path === "/v2/core/accounts" && method === "POST") {
    const r = j.defaults?.responsibilities;
    if (r?.losses_collector !== "stripe" || r?.fees_collector !== "stripe" || j.dashboard !== "full" || !j.configuration?.merchant?.capabilities?.card_payments?.requested) return err(400, "bad account");
    const a = { id: id("acct"), details_submitted: false, charges_enabled: false, payouts_enabled: false, default_currency: "usd", requirements: { currently_due: ["external_account"], past_due: [] } };
    return stripe.accounts[a.id] = a;
  }
  if ((m = /^\/v1\/accounts\/(\w+)$/.exec(path))) return stripe.accounts[m[1]] ?? err(404, "no account");
  if (path === "/v2/core/account_links") return stripe.accounts[j.account] && j.use_case?.type === "account_onboarding" && /owner\.html#\w{64}$/.test(j.use_case.account_onboarding?.refresh_url) && /owner\.html\?back=1#\w{64}$/.test(j.use_case.account_onboarding?.return_url) ? { url: `https://connect.stripe.test/${j.account}` } : err(400, "bad link");
  if (!account || !stripe.accounts[account]) return err(400, "no such account");
  if (path === "/v1/checkout/sessions" && method === "POST") {
    if (f.has("payment_method_types[0]")) return err(400, "unknown parameter");
    if (!stripe.accounts[account].charges_enabled) return err(400, "account can't charge");
    if (f.get("branding_settings[logo][url]")?.includes("broken")) return err(400, "We could not load the logo.");
    const exp = Number(f.get("expires_at")), now = Date.now() / 1000;
    if (exp < now + 1800 || exp > now + 86400) return err(400, "expires_at out of range");
    const s = { id: id("cs_test"), account, status: "open", payment_status: "unpaid", currency: f.get("line_items[0][price_data][currency]"), amount_total: Number(f.get("line_items[0][price_data][unit_amount]")),
      metadata: { payment_ref: f.get("metadata[payment_ref]") }, payment_intent: null, url: "" };
    s.url = `https://checkout.stripe.test/${s.id}`;
    return stripe.sessions[s.id] = s;
  }
  if ((m = /^\/v1\/checkout\/sessions\/(\w+)(\/expire)?$/.exec(path))) {
    const s = stripe.sessions[m[1]];
    if (!s || s.account !== account) return err(404, "no session");
    if (m[2]) {
      if (s.status !== "open") return err(400, "session is not open");
      s.status = "expired";
    }
    return { ...s, payment_intent: s.payment_intent ? stripe.intents[s.payment_intent] : null };
  }
  if (path === "/v1/refunds" && method === "POST") {
    const pi = stripe.intents[f.get("payment_intent")!];
    const amount = Number(f.get("amount"));
    if (!pi || pi.account !== account) return err(404, "no payment");
    const gone = refundsOf(pi.id).filter((r) => r.status !== "failed").reduce((x, r) => x + r.amount, 0);
    if (gone + amount > pi.amount) return err(400, "Refund amount is greater than unrefunded amount");
    const r = { id: id("re"), payment_intent: pi.id, amount, status: stripe.refundStatus, metadata: { refund_ref: f.get("metadata[refund_ref]") }, failure_reason: null };
    return stripe.refunds[r.id] = r;
  }
  if (path === "/v1/refunds") return { data: refundsOf(f.get("payment_intent")!) };
  return err(404, `unknown ${method} ${path}`);
}
const refundsOf = (pi: string) => Object.values(stripe.refunds).filter((r) => r.payment_intent === pi);
/** The guest pays on Stripe's page. */
function payOnPage(url: string, amount?: number) {
  const s = stripe.sessions[url.split("/").pop()!];
  if (s.status !== "open") return false;
  const pi = { id: id("pi"), account: s.account, amount: amount ?? s.amount_total, latest_charge: { payment_method_details: { card: { brand: "visa", last4: "4242" } } } };
  stripe.intents[pi.id] = pi;
  Object.assign(s, { status: "complete", payment_status: "paid", payment_intent: pi.id, amount_total: pi.amount });
  return s;
}
async function stripeSends(type: string, account: string, object: Any, o: { id?: string; secret?: string; live?: boolean; at?: number } = {}) {
  const body = JSON.stringify({ id: o.id ?? id("evt"), type, livemode: o.live ?? false, account, data: { object } });
  const t = o.at ?? Math.floor(Date.now() / 1000);
  return await pay(new Request("https://db.test/functions/v1/pay/webhook", { method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${await hmacHex(o.secret ?? "whsec_test_e2e", `${t}.${body}`)}` } }));
}
const sessionEvent = (s: Any) => ({ id: s.id, metadata: s.metadata, url: s.url });

// ---- the network -----------------------------------------------------------------------------------------
let appDown = false;
const other: Any[] = []; // updates another app received
globalThis.fetch = (async (input: Any, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? input.href);
  const method = String(init?.method ?? "GET").toUpperCase();
  const headers = new Headers(init?.headers);
  const body = typeof init?.body === "string" ? init.body : "";
  if (url.host === "api.stripe.com") return stripeApi(url, method, headers, body);
  if (url.host === "other-app.test") {
    other.push({ body, sig: headers.get("pay-signature") });
    return new Response(null, { status: appDown ? 503 : 204 });
  }
  if (url.host === "db.test") {
    const p = url.pathname;
    if (p.startsWith("/functions/v1/")) {
      const f = { "pay": pay, "demo-shop": demoShop }[p.split("/")[3]];
      return await f!(new Request(url, { method, headers, body: method === "GET" ? undefined : body }));
    }
    if (p === "/auth/v1/user") return headers.get("authorization") === `Bearer ${STAFF}` ? Response.json({ id: STAFF_ID }) : headers.get("authorization") === `Bearer ${STRANGER}` ? Response.json({ id: STRANGER_ID }) : new Response(null, { status: 401 });
    if (p.startsWith("/rest/v1/rpc/")) {
      const r = await call(p.split("/").pop()!, JSON.parse(body || "{}"));
      return r.ok ? Response.json(r.data) : Response.json({ message: r.message, code: r.code }, { status: 400 });
    }
  }
  throw new Error(`unexpected ${method} ${url}`);
}) as typeof fetch;
setHttpRuntime({ sleep: async () => {}, random: () => 0 });
setEnv({ SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "service", STRIPE_TEST_KEY: "rk_test_x", STRIPE_TEST_WEBHOOK_SECRET: "whsec_test_e2e", STRIPE_LIVE_WEBHOOK_SECRET: "whsec_live_e2e", PAY_PAGES_URL: "https://pages.test/payments" });

/** Run what the database asked pg_net to send (its own calls to our functions). */
let drained = await sql<number>("select coalesce(max(id), 0) from net.http_request_queue");
async function drain() {
  for (;;) {
    const list = await sql<Any[]>(`select coalesce(jsonb_agg(jsonb_build_object('id', id, 'url', url, 'headers', headers, 'body', body) order by id), '[]') from net.http_request_queue where id > ${drained}`);
    if (!list.length) return;
    for (const c of list) {
      drained = c.id;
      if (/\/pay(\/|$)/.test(c.url)) await fetch(c.url, { method: "POST", headers: c.headers, body: JSON.stringify(c.body) }).then((r) => r.body?.cancel());
    }
  }
}
async function minute() {
  await raw("select pay.tick();");
  await drain();
}

// ---- helpers -----------------------------------------------------------------------------------------------
let checks = 0;
function ok(cond: unknown, msg: string) {
  if (!cond) {
    console.error(`CHECK FAILED: ${msg}`);
    Deno.exit(1);
  }
  checks++;
  console.log(`ok  ${msg}`);
}
const STAFF_ID = "a5000000-0000-4000-8000-000000000001", STRANGER_ID = "a5000000-0000-4000-8000-000000000002";
const STAFF = "a.b.staff", STRANGER = "a.b.stranger";
const req = async (f: (r: Request) => Promise<Response>, path: string, body: unknown, auth?: string, method = "POST") => {
  const r = await f(new Request(`https://db.test/functions/v1/${path}`, { method, headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body) }));
  return { status: r.status, ...(await r.json()) } as Any;
};
const admin = (action: string, b: Any = {}, who = STAFF) => req(pay, "pay/admin", { action, live: false, ...b }, who);

// ==== 1. our team sets everything up ==========================================================================
await exec(`insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data, raw_user_meta_data) values
  ('00000000-0000-0000-0000-000000000000', '${STAFF_ID}', 'authenticated', 'authenticated', 'team@pay.test', '', now(), '{}', '{}'),
  ('00000000-0000-0000-0000-000000000000', '${STRANGER_ID}', 'authenticated', 'authenticated', 'stranger@pay.test', '', now(), '{}', '{}');`);
await raw("select pay.add_staff('team@pay.test', 'Team');");
ok((await admin("home", {}, STRANGER)).status === 403, "a login that isn't on the team can't open the admin page");
ok((await admin("home", {}, "nonsense")).status === 403, "no login, no admin page");
const add = await admin("merchant_add", { name: "Prime 29", owner_email: "owner@prime29.test", owner_name: "Pat" });
ok(add.merchant?.state === "WAITING_FOR_OWNER" && add.merchant.slug === "prime-29", "a restaurant is added and gets its Stripe account");
const m1 = add.merchant;
const link = await admin("owner_link", { id: m1.id });
const token = link.url.split("#")[1];
ok((await req(pay, "pay/owner", { token })).need_email && (await req(pay, "pay/owner", { token, email: "wrong@x.test" })).status === 403, "the owner page asks for the owner's email");
ok((await req(pay, "pay/owner", { token, email: "Owner@prime29.test ", action: "open" })).url.startsWith("https://connect.stripe.test/"), "the owner opens Stripe's form");
ok((await admin("merchant_save", { id: m1.id, accepting: true })).status === 400, "payments can't be switched on before the form is finished");
const app = await admin("app_save", { name: "Grill app", update_url: "https://other-app.test/grill", merchants: [m1.id] });
ok(/^pay_test_/.test(app.access_key) && /^paysig_/.test(app.signing_secret), "an app gets its own access key and signing secret");
const take = (b: Any = {}, key = app.access_key) => req(pay, "pay", { restaurant: "prime-29", amount: 2000, reference: `r-${crypto.randomUUID()}`, return_url: "https://app.test/back", ...b }, key);
ok((await take()).code === "restaurant_not_ready", "no payment before the restaurant is ready");
Object.assign(stripe.accounts[m1.provider_account_id], { details_submitted: true, charges_enabled: true, payouts_enabled: true, requirements: { currently_due: [], past_due: [] } });
await stripeSends("account.updated", m1.provider_account_id, { id: m1.provider_account_id });
const ready = (await admin("home")).merchants[0];
ok(ready.state === "READY" && ready.can_charge, "Stripe's update turns the restaurant Ready");
ok((await req(pay, "pay/owner", { token, email: "owner@prime29.test" })).status === 403, "the owner link closes once the form is done");

// ==== 2. another app, straight on the service ===================================================================
const m2 = (await admin("merchant_add", { name: "Corner Books", owner_email: "o@books.test" })).merchant;
Object.assign(stripe.accounts[m2.provider_account_id], { details_submitted: true, charges_enabled: true, payouts_enabled: true, requirements: {} });
await admin("merchant_check", { id: m2.id });
const shop = await admin("app_save", { name: "Books", update_url: "https://other-app.test/hook", merchants: [m2.id] });
ok((await take({}, shop.access_key)).code === "unknown_restaurant", "an app can only use its own restaurants");
ok((await take({}, "pay_test_" + "0".repeat(48))).status === 401, "a wrong access key is refused");
ok((await take({ amount: "20" })).status === 400 && (await take({ amount: 20.5 })).status === 400 && (await take({ return_url: "http://evil.test" })).status === 400, "bad amounts and addresses are refused");
const b1 = { restaurant: "corner-books", amount: 1500, reference: "book-1" };
const p1 = await take(b1, shop.access_key), p1again = await take(b1, shop.access_key);
ok(p1.status === 201 || p1.status === "waiting", "a payment starts");
ok(p1.payment_id === p1again.payment_id && p1.pay_url === p1again.pay_url, "asking twice gives the same payment, not two");
ok((await take({ ...b1, amount: 1600 }, shop.access_key)).code === "reference_used", "the same reference with another amount is refused");
ok((await req(pay, `pay/${p1.payment_id}`, null, app.access_key, "GET")).code === "unknown_payment", "one app can't see another app's payment");
const s1 = stripe.log.filter((l) => l.path === "/v1/checkout/sessions").at(-1)!;
ok(s1.account === m2.provider_account_id && s1.form.get("line_items[0][price_data][unit_amount]") === "1500" && s1.form.get("allowed_payment_method_types[0]") === "card", "the charge is made on the restaurant's own account, for the server's amount");
// each app's own look; one Stripe refuses never stops a payment
const looks = async (look: unknown, reference: string) => {
  await exec(`update pay.apps set look = '${JSON.stringify(look)}' where name = 'Books';`);
  const from = stripe.log.length, p = await take({ ...b1, reference }, shop.access_key);
  await req(pay, `pay/${p.payment_id}/cancel`, {}, shop.access_key);
  return { p, tries: stripe.log.slice(from).filter((l) => l.path === "/v1/checkout/sessions").map((l) => l.form) };
};
ok(s1.form.get("branding_settings[button_color]") === null, "an app without a look keeps the restaurant's own");
const look1 = await looks({ button: "#112233", corners: "pill" }, "look-1");
ok(look1.tries.length === 1 && look1.tries[0].get("branding_settings[button_color]") === "#112233" && look1.tries[0].get("branding_settings[border_style]") === "pill", "the card page gets the app's look");
const look2 = await looks({ logo: "https://x.test/broken.png" }, "look-2");
ok(!!look2.p.pay_url && look2.tries.length === 2 && look2.tries[1].get("branding_settings[logo][url]") === null, "a look Stripe refuses never stops a payment");
await looks({}, "look-3");
other.length = 0;
const paid1 = payOnPage(p1.pay_url);
ok((await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paid1), { secret: "whsec_wrong" })).status === 400, "an unsigned event is refused");
ok((await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paid1), { at: 1 })).status === 400, "an old event is refused");
appDown = true;
ok((await (await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paid1), { id: "evt_same" })).json()).ok, "a signed event is accepted");
ok((await (await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paid1), { id: "evt_same" })).json()).repeat, "the same event twice is handled once");
ok(other.length === 1, "the app is told (and was down)");
appDown = false;
await exec("update pay.updates set next_attempt_at = now() where delivered_at is null;");
await minute();
ok(other.length === 2 && JSON.parse(other[1].body).payment.status === "paid", "the update is sent again until the app answers");
const [t, v1] = [/t=(\d+)/.exec(other[1].sig)![1], /v1=(\w+)/.exec(other[1].sig)![1]];
ok(v1 === await hmacHex(shop.signing_secret, `${t}.${other[1].body}`), "the update is signed with the app's own secret");
const got = await req(pay, `pay/${p1.payment_id}`, null, shop.access_key, "GET");
ok(got.status === "paid" && got.card.last4 === "4242" && !JSON.stringify(got).includes("acct_"), "the app sees paid, the card's last four, and no Stripe ids");

// refunds
const r1 = await req(pay, `pay/${p1.payment_id}/refund`, { reference: "a", amount: 500 }, shop.access_key);
const r1b = await req(pay, `pay/${p1.payment_id}/refund`, { reference: "a", amount: 500 }, shop.access_key);
ok(r1.status === "succeeded" && r1.refund_id === r1b.refund_id && refundsOf(paid1.payment_intent).length === 1, "a repeated refund pays back once");
ok((await req(pay, `pay/${p1.payment_id}/refund`, { reference: "b", amount: 1001 }, shop.access_key)).code === "too_much", "never more than was paid");
stripe.down = 2; // the refund happens but its answer is lost
const r2 = await req(pay, `pay/${p1.payment_id}/refund`, { reference: "c" }, shop.access_key);
ok(r2.status === "pending" && refundsOf(paid1.payment_intent).length === 2, "a lost refund answer stays pending");
await exec("update pay.refunds set updated_at = now() - interval '5 minutes' where status = 'pending';");
await minute();
const full = await req(pay, `pay/${p1.payment_id}`, null, shop.access_key, "GET");
ok(full.status === "refunded" && full.refunded_amount === 1500 && refundsOf(paid1.payment_intent).length === 2, "the minute job finds it at Stripe and does not refund twice");

// Stripe's event never comes and nobody asks: the minute job finds the money itself
const quiet = await take({ ...b1, reference: "book-quiet" }, shop.access_key), still = await take({ ...b1, reference: "book-still" }, shop.access_key);
payOnPage(quiet.pay_url);
other.length = 0;
await exec(`update pay.payments set created_at = now() - interval '2 minutes' where ref in ('${quiet.payment_id}', '${still.payment_id}');`);
const asked = () => stripe.log.filter((l) => l.method === "GET" && l.path.startsWith("/v1/checkout/sessions/")).length;
await minute();
ok(other.some((u) => { const x = JSON.parse(u.body); return x.type === "payment.paid" && x.payment.payment_id === quiet.payment_id; }), "a lost event is found within a minute and the app is told");
const n0 = asked();
await minute();
ok(asked() === n0, "Stripe is not asked again within the same minute");
ok((await sql(`select status from pay.payments where ref = '${still.payment_id}'`)) === "waiting" && !!payOnPage(still.pay_url), "a page that is still open is only looked at, never closed");
await req(pay, `pay/${still.payment_id}`, null, shop.access_key, "GET");

// time runs out, and money that lands anyway
const late = await take({ ...b1, reference: "book-late" }, shop.access_key);
await exec(`update pay.payments set expires_at = now() - interval '1 second' where ref = '${late.payment_id}';`);
await minute();
ok((await req(pay, `pay/${late.payment_id}`, null, shop.access_key, "GET")).status === "expired" && !payOnPage(late.pay_url), "when time is up Stripe's page is closed too");
const late2 = await take({ ...b1, reference: "book-late-2" }, shop.access_key);
await exec(`update pay.payments set status = 'expired' where ref = '${late2.payment_id}';`); // closed here while the page was still open
const paidLate = payOnPage(late2.pay_url);
await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paidLate));
const l2 = await req(pay, `pay/${late2.payment_id}`, null, shop.access_key, "GET");
ok(l2.late && l2.refunded_amount === 1500 && refundsOf(paidLate.payment_intent).length === 1, "money that lands after closing goes straight back");
const odd = await take({ ...b1, reference: "book-odd" }, shop.access_key);
const paidOdd = payOnPage(odd.pay_url, 900);
await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(paidOdd));
ok((await req(pay, `pay/${odd.payment_id}`, null, shop.access_key, "GET")).refunded_amount === 900 && refundsOf(paidOdd.payment_intent)[0].amount === 900, "a wrong amount is never accepted and goes back in full");
stripe.down = 2;
const lost = await take({ ...b1, reference: "book-lost" }, shop.access_key);
const lost2 = await take({ ...b1, reference: "book-lost" }, shop.access_key);
ok(lost.code === "try_again" && lost2.pay_url && Object.values(stripe.sessions).filter((s) => s.metadata.payment_ref === lost2.payment_id).length === 1, "a lost answer while opening the page gives the same page, not a second one");
ok((await req(pay, `pay/${lost2.payment_id}/cancel`, {}, shop.access_key)).status === "expired" && !payOnPage(lost2.pay_url), "cancel closes the page");
const dash = await take({ ...b1, reference: "book-dash" }, shop.access_key);
const paidDash = payOnPage(dash.pay_url);
await req(pay, `pay/${dash.payment_id}`, null, shop.access_key, "GET");
const reD = { id: id("re"), payment_intent: paidDash.payment_intent, amount: 400, status: "succeeded", metadata: {} };
stripe.refunds[reD.id] = reD;
await stripeSends("refund.updated", m2.provider_account_id, reD);
ok((await req(pay, `pay/${dash.payment_id}`, null, shop.access_key, "GET")).refunded_amount === 400, "a refund made in Stripe's own dashboard is noticed");
await stripeSends("charge.dispute.created", m2.provider_account_id, { id: "dp_1", payment_intent: paidDash.payment_intent, status: "needs_response", reason: "fraudulent", amount: 1500, evidence_details: { due_by: 1800000000 } });
ok((await admin("home")).attention.disputes.length === 1, "a dispute shows on the admin page");
await stripeSends("charge.dispute.closed", m2.provider_account_id, { id: "dp_1", payment_intent: paidDash.payment_intent, status: "won", reason: "fraudulent", amount: 1500 });
ok((await admin("home")).attention.disputes.length === 0, "a dispute that is won no longer asks for an answer");
ok((await admin("refund", { payment_id: dash.payment_id, amount: 100, request_id: "x1" })).status === "succeeded", "the team can refund from the admin page");
ok((await admin("payments", { search: "book-dash" })).payments[0].refunded_amount === 500, "the payment list shows it");

// demo shop
await admin("demo_setup");
const ds = await req(demoShop, "demo-shop", { action: "shop" });
ok(ds.ready && ds.restaurants.length === 2, "the demo shop is set up from the admin page");
const dp = await req(demoShop, "demo-shop", { action: "buy", restaurant: "corner-books", item: "mug", price: 1 });
payOnPage(dp.pay_url);
ok(dp.amount === 1200 && (await req(demoShop, "demo-shop", { action: "status", payment_id: dp.payment_id })).status === "paid", "the demo shop sells a mug at its own price");
ok((await admin("home", { live: true })).merchants.length === 0 && (await admin("merchant_add", { live: true, name: "Real one", owner_email: "a@b.test" })).status === 503, "test and live are apart, and live waits for its key");

// ==== 3. the thank-you page =====================================================================================
const page = (payment_id: unknown) => req(pay, "pay/page", { payment_id });
await exec(`update pay.apps set look = '{"background":"#112233","photo":"https://x.test/p.jpg","home":"https://books.test"}' where name = 'Books';`);
const g1 = await take({ restaurant: "corner-books", amount: 700, reference: "book-guest", return_url: undefined }, shop.access_key);
const back = stripe.log.filter((l) => l.path === "/v1/checkout/sessions").at(-1)!.form;
ok(back.get("success_url") === `https://pages.test/payments/return.html?payment_id=${g1.payment_id}&payment=done`, "an app without its own page gets the portal's thank-you page");
const w1 = await page(g1.payment_id);
ok(w1.status === "waiting" && w1.restaurant === "Corner Books" && w1.app === "Books" && w1.look.photo && w1.amount === 700, "the page knows the restaurant, the amount and the app's look");
payOnPage(g1.pay_url);
await exec(`update pay.payments set checked_at = now() - interval '1 minute' where ref = '${g1.payment_id}';`);
const w2 = await page(g1.payment_id);
ok(w2.status === "paid" && !/4242|acct_|pi_|reference|merchant/.test(JSON.stringify(w2)), "it says paid once Stripe does, and shows nothing private");
ok((await page("pay_" + "0".repeat(32))).status === 404 && (await page("x' or 1=1")).status === 404 && (await page(undefined)).status === 404, "a made-up number shows nothing");

// ==== 4. the copy-in client, as another app's server would use it ================================================
const client = new PayClient("https://db.test/functions/v1/pay/", shop.access_key);
const k1 = await client.take({ restaurant: "corner-books", amount: 900, reference: "client-1" });
other.length = 0;
await stripeSends("checkout.session.completed", m2.provider_account_id, sessionEvent(payOnPage(k1.pay_url!)));
const told = await readUpdate(other[0].body, other[0].sig, shop.signing_secret);
ok(told?.type === "payment.paid" && told.payment.payment_id === k1.payment_id && (await client.status(k1.payment_id)).status === "paid", "the client takes a payment and reads the signed update");
ok(await readUpdate(other[0].body + " ", other[0].sig, shop.signing_secret) === null && await readUpdate(other[0].body, other[0].sig, "paysig_wrong") === null && await readUpdate(other[0].body, null, shop.signing_secret) === null, "a changed or forged update is thrown away");
const kr = await client.refund(k1.payment_id, { reference: "client-r" });
ok(kr.status === "succeeded" && kr.payment.status === "refunded", "the client refunds");
ok(await client.take({ restaurant: "prime-29", amount: 900, reference: "client-2" }).then(() => null, (e) => e.code) === "unknown_restaurant", "errors keep their code");

// ==== 5. switched off ===========================================================================================
await admin("app_save", { id: shop.id, active: false });
ok((await take({ ...b1, reference: "book-off" }, shop.access_key)).status === 401, "an app that is turned off can't do anything");
await admin("app_save", { id: shop.id, active: true });
const fresh = await admin("app_save", { id: shop.id, new_key: true });
ok((await take({ ...b1, reference: "book-old-key" }, shop.access_key)).status === 401 && !!(await take({ ...b1, reference: "book-new-key" }, fresh.access_key)).pay_url, "a new access key ends the old one at once");
ok((await req(pay, "pay/tick", {})).status === 401, "only the database can run the minute job");

console.log(`\n${checks} checks`);
console.log("PAYMENTS E2E: ALL CHECKS PASSED");
await writer.close();
await psql.status;
