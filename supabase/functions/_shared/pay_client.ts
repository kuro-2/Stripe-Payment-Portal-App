// The plug: everything an app's server needs to use the payment portal. Copy this one file into your app; it
// imports nothing and runs on Deno, Node 20+, Bun and Cloudflare Workers.
//
//   const pay = new PayClient("https://<project>.supabase.co/functions/v1/pay", ACCESS_KEY);
//   const p = await pay.take({ restaurant: "prime-29", amount: 2500, reference: "order-1001" });   // cents
//   → send the guest to p.pay_url, then go by the signed update (readUpdate) or pay.status(p.payment_id)
//
// Keep the access key and the signing secret on a server, never in a phone app or a web page.
// The full guide: docs/CONNECT_AN_APP.md

export type PayStatus = "waiting" | "paid" | "failed" | "expired" | "refunded";
export type PayRefund = { refund_id: string; reference: string; amount: number; status: "pending" | "succeeded" | "failed"; source: string; error?: string | null };
export type Payment = {
  payment_id: string;
  status: PayStatus;
  pay_url: string | null;
  restaurant: string;
  amount: number;
  currency: string;
  reference: string;
  mode: "test" | "live";
  reason?: string | null;
  paid_amount?: number | null;
  refunded_amount: number;
  late?: boolean;
  card?: { brand?: string; last4?: string; label?: string } | null;
  metadata?: Record<string, unknown>;
  refunds?: PayRefund[];
  /** set once the guest has disputed the payment; status ends as won, lost, warning_closed or prevented */
  dispute?: { status?: string; reason?: string; amount?: number; due_by?: string | null } | null;
};
export type PaymentRequest = {
  /** The restaurant's name at the portal, e.g. "prime-29". */
  restaurant: string;
  /** Whole cents. */
  amount: number;
  /** Your own order number. The same reference again gives the same payment, so a repeat can't charge twice. */
  reference: string;
  currency?: string;
  /** Where the guest lands afterwards. Left out: the portal's own thank-you page, in your app's look. */
  return_url?: string;
  cancel_url?: string;
  description?: string;
  email?: string;
  expires_at?: string;
  metadata?: Record<string, unknown>;
};

/** The portal answered with an error; `code` is one of the codes in docs/CONNECT_AN_APP.md. */
export class PayError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = "PayError";
    this.code = code;
    this.status = status;
  }
}

export class PayClient {
  private readonly url: string;
  private readonly accessKey: string;
  constructor(url: string, accessKey: string) {
    this.url = url.replace(/\/+$/, "");
    this.accessKey = accessKey;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    // every write carries your reference, so the portal gives the same answer to a repeat and trying again is safe
    for (let attempt = 1;; attempt++) {
      let r: Response;
      try {
        r = await fetch(this.url + path, {
          method,
          headers: { authorization: `Bearer ${this.accessKey}`, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(25000),
        });
      } catch (e) {
        if (attempt < 2) continue;
        throw e;
      }
      if (attempt < 2 && (r.status >= 500 || r.status === 429)) {
        await r.body?.cancel();
        await new Promise((ok) => setTimeout(ok, 400));
        continue;
      }
      const d = await r.json().catch(() => ({})) as Record<string, unknown>;
      if (!r.ok) throw new PayError(String(d.error ?? `The payment portal answered ${r.status}.`), String(d.code ?? "error"), r.status);
      return d as T;
    }
  }

  take = (p: PaymentRequest) => this.call<Payment>("POST", "", p);
  status = (id: string) => this.call<Payment>("GET", `/${encodeURIComponent(id)}`);
  cancel = (id: string) => this.call<Payment>("POST", `/${encodeURIComponent(id)}/cancel`, {});
  /** Leave amount out to refund everything that is left. */
  refund = (id: string, p: { reference: string; amount?: number; reason?: string }) =>
    this.call<PayRefund & { payment: Payment }>("POST", `/${encodeURIComponent(id)}/refund`, p);
}

export type PayUpdate = { id: string; type: string; created_at: string; payment: Payment };

/**
 * Checks the `pay-signature` header ("t=…,v1=…") against the raw body, at most 5 minutes old. Null = don't trust it.
 * Use the body exactly as it arrived, before any JSON parsing.
 */
export async function readUpdate(rawBody: string, signature: string | null, signingSecret: string): Promise<PayUpdate | null> {
  if (!signature || !signingSecret) return null;
  const part = (k: string) => signature.split(",").map((p) => p.trim()).find((p) => p.startsWith(`${k}=`))?.slice(k.length + 1) ?? "";
  const t = Number(part("t") || NaN), given = part("v1");
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return null;
  const bytes = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", bytes.encode(signingSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!/^[0-9a-f]{64}$/.test(given)) return null;
  const sig = Uint8Array.from(given.match(/../g)!, (x) => parseInt(x, 16));
  if (!(await crypto.subtle.verify("HMAC", key, sig, bytes.encode(`${t}.${rawBody}`)))) return null;
  try {
    return JSON.parse(rawBody) as PayUpdate;
  } catch {
    return null;
  }
}
