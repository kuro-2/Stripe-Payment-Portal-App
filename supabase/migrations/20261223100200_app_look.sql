-- Each app has its own look on Stripe's card page (colours, corners, font, icon, logo) and on our thank-you page
-- (also a picture and a link back). An app without one gets the restaurant's own Stripe branding and a plain
-- thank-you page. Checked in supabase/functions/pay (cleanLook).
alter table pay.apps add column if not exists look jsonb not null default '{}'::jsonb check (jsonb_typeof(look) = 'object');

create or replace function public.pay_app_look(p_app_id uuid) returns jsonb
language sql stable security definer set search_path = pay as $$ select look from pay.apps where id = p_app_id $$;

create or replace function public.pay_admin_app_looks(p_live boolean) returns jsonb
language sql stable security definer set search_path = pay as $$
  select coalesce(jsonb_object_agg(id, look), '{}'::jsonb) from pay.apps where live = p_live;
$$;

create or replace function public.pay_admin_app_look(p_actor text, p_live boolean, p_id uuid, p_look jsonb) returns jsonb
language plpgsql security definer set search_path = pay as $$
declare a pay.apps;
begin
  update pay.apps set look = coalesce(p_look, '{}'::jsonb), updated_at = now() where id = p_id and live = p_live returning * into a;
  if not found then raise exception 'bad_request: App not found.'; end if;
  perform pay.log(p_actor, 'app.look', a.name, a.look);
  return a.look;
end $$;

-- For the thank-you page: whose payment this is. The payment number is 128 random bits and only the guest has it.
create or replace function public.pay_page_info(p_ref text) returns jsonb
language sql stable security definer set search_path = pay as $$
  select jsonb_build_object('app', a.name, 'restaurant', m.name, 'look', a.look)
    from pay.payments x join pay.apps a on a.id = x.app_id join pay.merchants m on m.id = x.merchant_id where x.ref = p_ref;
$$;

do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname in ('pay_app_look', 'pay_admin_app_looks', 'pay_admin_app_look', 'pay_page_info') loop
    execute format('revoke execute on function %s from public, anon, authenticated', f);
    execute format('grant execute on function %s to service_role', f);
  end loop;
end $$;
