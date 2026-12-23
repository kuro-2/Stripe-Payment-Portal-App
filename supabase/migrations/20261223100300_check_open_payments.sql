-- A lost Stripe event must only be a delay. Until now an open payment was looked at again only once its time was up, so a
-- guest who paid and closed the app could wait 15 minutes. Now the minute check also asks Stripe about payments still open.
-- They come in a list of their own ('open'): these are only looked at, never closed.
create or replace function public.pay_due() returns jsonb
language sql stable security definer set search_path = pay as $$
  select jsonb_build_object(
    'expired', (select coalesce(jsonb_agg(ref), '[]'::jsonb) from (select ref from pay.payments where status = 'waiting' and expires_at <= now()
                  and (checked_at is null or checked_at < now() - interval '50 seconds') order by expires_at limit 25) q),
    'open', (select coalesce(jsonb_agg(ref), '[]'::jsonb) from (select ref from pay.payments where status = 'waiting' and expires_at > now()
                  and provider_session_id is not null and created_at < now() - interval '45 seconds'
                  and (checked_at is null or checked_at < now() - interval '50 seconds') order by checked_at nulls first, created_at limit 25) q),
    'auto_refunds', (select coalesce(jsonb_agg(ref), '[]'::jsonb) from (select x.ref from pay.payments x where x.auto_refund is not null and x.status <> 'refunded'
                  and not exists (select 1 from pay.refunds r where r.payment_id = x.id) and x.paid_at > now() - interval '3 days' limit 25) q),
    'refunds', (select coalesce(jsonb_agg(jsonb_build_object('id', q.id, 'ref', q.ref)), '[]'::jsonb) from (select r.id, x.ref from pay.refunds r join pay.payments x on x.id = r.payment_id
                  where r.status = 'pending' and r.updated_at < now() - (case when r.attempts < 5 then interval '1 minute' else interval '1 hour' end) order by r.updated_at limit 25) q));
$$;

create or replace function pay.tick() returns void
language plpgsql security definer set search_path = pay as $$
declare url text; tok text;
begin
  if not exists (select 1 from pay.payments where status = 'waiting' and (expires_at <= now() or (provider_session_id is not null and created_at < now() - interval '45 seconds')))
     and not exists (select 1 from pay.payments where auto_refund is not null and status <> 'refunded')
     and not exists (select 1 from pay.refunds where status = 'pending')
     and not exists (select 1 from pay.updates where delivered_at is null and gave_up_at is null and next_attempt_at <= now()) then return; end if;
  select decrypted_secret into url from vault.decrypted_secrets where name = 'pay:functions_url';
  select decrypted_secret into tok from vault.decrypted_secrets where name = 'pay:internal_token';
  if url is null or tok is null then return; end if;
  perform net.http_post(url := rtrim(url, '/') || '/pay/tick', body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-internal-token', tok), timeout_milliseconds := 25000);
end $$;
