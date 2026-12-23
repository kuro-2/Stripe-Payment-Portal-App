-- What the portal needs around it: the minute job (pg_cron), calls to its own functions (pg_net), and a
-- random token that proves such a call came from this database. It has its own project, so nothing else lives here.
create extension if not exists pgcrypto with schema extensions;
create extension if not exists pg_net;
create extension if not exists pg_cron;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'pay:internal_token') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'pay:internal_token', 'Payment portal: database → Edge Function');
  end if;
end $$;

create or replace function public.pay_internal_ok(p_token text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_token is not null and exists (select 1 from vault.decrypted_secrets where name = 'pay:internal_token' and decrypted_secret = p_token);
$$;

-- The functions write down their own address, so moving to another project needs no step here.
create or replace function public.pay_functions_url(p_url text) returns void
language plpgsql security definer set search_path = '' as $$
declare sid uuid; v text;
begin
  if p_url !~ '^https://[^\s/]+/functions/v1$' then return; end if;
  select id, decrypted_secret into sid, v from vault.decrypted_secrets where name = 'pay:functions_url';
  if sid is null then perform vault.create_secret(p_url, 'pay:functions_url', 'Payment portal: Edge Functions address');
  elsif v <> p_url then perform vault.update_secret(sid, p_url); end if;
end $$;

revoke execute on function public.pay_internal_ok(text), public.pay_functions_url(text) from public, anon, authenticated;
grant execute on function public.pay_internal_ok(text), public.pay_functions_url(text) to service_role;
