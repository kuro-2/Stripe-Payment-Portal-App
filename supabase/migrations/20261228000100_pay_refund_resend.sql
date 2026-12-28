-- =============================================================================
-- Payment service: a refund Stripe already has is never made again, and a closed dispute never opens again.
--
--   • pay_refund_result: once a refund has Stripe's id, a later answer can't put a different id on it. An answer
--     about another Stripe refund is left out here; the next sync lists that one on its own.
--   • pay_refund_sync: a Stripe refund is matched to our row by its id first, and by our refund_ref only while
--     our row has no Stripe id yet. A second Stripe refund with the same refund_ref is its own row (PROVIDER),
--     so the money it sent back is counted and never hides the first one.
--   • pay_dispute: Stripe's events can come late and out of order. A dispute that is closed (won, lost,
--     warning_closed, prevented) is not set back to an open status by an older event, and nobody is told twice.
--
-- The handler (functions/pay) only sends a refund to Stripe when Stripe has never had it; these are the same
-- rules kept by the database.
-- =============================================================================

create or replace function public.pay_refund_result(p_refund_id uuid, p_status text, p_provider_refund_id text, p_error text) returns jsonb
language plpgsql security definer set search_path = pay as $$
declare r pay.refunds; x pay.payments;
begin
  select payment_id into r.payment_id from pay.refunds where id = p_refund_id;
  if not found then raise exception 'unknown_refund: Refund not found.'; end if;
  perform 1 from pay.payments where id = r.payment_id for update;
  select * into r from pay.refunds where id = p_refund_id;
  if r.provider_refund_id is not null and p_provider_refund_id is not null and p_provider_refund_id <> r.provider_refund_id then
    -- an answer about another refund at Stripe: this one keeps its own id and state
    select * into x from pay.payments where id = r.payment_id;
    return jsonb_build_object('refund_id', r.ref, 'reference', r.reference, 'amount', r.amount_cents, 'status', r.status, 'error', r.error, 'payment', pay.payment_json(x));
  end if;
  update pay.refunds set status = p_status, provider_refund_id = coalesce(r.provider_refund_id, p_provider_refund_id), error = left(p_error, 300),
    attempts = attempts + 1, updated_at = now()
   where id = p_refund_id returning * into r;
  x := pay.apply_refunds(r.payment_id);
  if p_status = 'failed' then perform pay.notify(x, 'payment.refund_failed'); end if;
  return jsonb_build_object('refund_id', r.ref, 'reference', r.reference, 'amount', r.amount_cents, 'status', r.status, 'error', r.error, 'payment', pay.payment_json(x));
end $$;

-- What the provider lists for a payment is the truth: also picks up refunds made in Stripe itself.
create or replace function public.pay_refund_sync(p_ref text, p_refunds jsonb) returns jsonb
language plpgsql security definer set search_path = pay as $$
declare x pay.payments; e jsonb; r pay.refunds; v_status text; bounced boolean := false;
begin
  select * into x from pay.payments where ref = p_ref for update;
  if not found then raise exception 'unknown_payment: Payment not found.'; end if;
  for e in select value from jsonb_array_elements(coalesce(p_refunds, '[]'::jsonb)) loop
    v_status := e ->> 'status';
    r := null;
    select * into r from pay.refunds where payment_id = x.id and provider_refund_id = e ->> 'id';
    if r.id is null then
      -- our own refund whose answer was lost: only while it has no Stripe id of its own
      select * into r from pay.refunds where payment_id = x.id and ref = e ->> 'refund_ref' and provider_refund_id is null;
    end if;
    if r.id is null then
      insert into pay.refunds (payment_id, reference, amount_cents, status, source, provider_refund_id, reason, error)
      values (x.id, 'provider:' || (e ->> 'id'), (e ->> 'amount')::int, v_status, 'PROVIDER', e ->> 'id', 'Refunded in Stripe', e ->> 'error');
    elsif r.status <> v_status or r.provider_refund_id is null then
      bounced := bounced or (v_status = 'failed' and r.status <> 'failed');
      update pay.refunds set status = v_status, provider_refund_id = e ->> 'id', error = e ->> 'error', updated_at = now() where id = r.id;
    end if;
  end loop;
  x := pay.apply_refunds(x.id);
  if bounced then perform pay.notify(x, 'payment.refund_failed'); end if;
  return pay.payment_json(x);
end $$;

create or replace function public.pay_dispute(p_ref text, p_dispute jsonb) returns jsonb
language plpgsql security definer set search_path = pay as $$
declare x pay.payments; closed text[] := array['won', 'lost', 'warning_closed', 'prevented'];
begin
  update pay.payments set dispute = p_dispute, updated_at = now()
   where ref = p_ref and dispute is distinct from p_dispute
     -- the same dispute, already closed: an open status can only be from an older event
     and not coalesce(dispute ->> 'id' = p_dispute ->> 'id' and dispute ->> 'status' = any(closed)
                      and not coalesce(p_dispute ->> 'status' = any(closed), false), false)
  returning * into x;
  if found then perform pay.notify(x, 'payment.disputed'); end if;
  return jsonb_build_object('ok', true);
end $$;
