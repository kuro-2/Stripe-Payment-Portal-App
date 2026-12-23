// Shared plumbing for the Edge Functions: environment, answers, and calls to the database.
// The database calls back with x-internal-token, a random token it made for itself in Supabase Vault
// ('pay:internal_token'), checked here through pay_internal_ok. Nothing has to be copied into secrets.
export const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "GET, POST, OPTIONS",
};
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...cors } });

// ---- environment (swappable in tests, which run without --allow-env) --------------------------------
let envOverride: Record<string, string> | null = null;
export function setEnv(values: Record<string, string> | null) {
  envOverride = values;
}
export function env(key: string): string | undefined {
  if (envOverride) return envOverride[key];
  try {
    return Deno.env.get(key);
  } catch {
    return undefined;
  }
}

/** Where the website (web/) is hosted. A custom address: set PAY_PAGES_URL in Edge Functions → Secrets. */
export const pages = () => (env("PAY_PAGES_URL") || "https://kuro-2.github.io/Stripe-Payment-Portal-App").replace(/\/+$/, "");
/** Where these functions are reached, e.g. https://<project>.supabase.co/functions/v1 */
export const functionsUrl = () => `${env("SUPABASE_URL") ?? ""}/functions/v1`;

/** A database error, with PostgREST's code. */
export class RpcError extends Error {
  constructor(message: string, readonly code: string | null, readonly status: number) {
    super(message);
    this.name = "RpcError";
  }
}
/** Call a database function with the service role. Throws RpcError with the database's message. */
export async function rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const key = env("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const r = await globalThis.fetch(`${env("SUPABASE_URL") ?? ""}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { apikey: key, authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await r.text();
  if (!r.ok) {
    let msg = text, code: string | null = null;
    try {
      const b = JSON.parse(text);
      msg = b.message ?? text;
      code = b.code ?? null;
    } catch { /* keep text */ }
    throw new RpcError(`${name}: ${msg}`, code, r.status);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** True when the request came from our own database (pg_net). */
export async function isInternal(req: Request): Promise<boolean> {
  const tok = req.headers.get("x-internal-token");
  if (!tok || tok.length < 32) return false;
  try {
    return await rpc<boolean>("pay_internal_ok", { p_token: tok }) === true;
  } catch {
    return false;
  }
}

export const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Client IP for rate limits. Proxies APPEND the address they saw to X-Forwarded-For, so the left-most hop is
 * whatever the caller chose to send and must not be trusted. The right-most hop is the one Supabase's gateway
 * appended (the address that actually connected).
 */
export function clientIp(req: Request): string {
  const hops = (req.headers.get("x-forwarded-for") ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  if (hops.length) return hops[hops.length - 1];
  return req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || "unknown";
}
