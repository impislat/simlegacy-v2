create table if not exists public.payment_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  provider text not null default 'yookassa' check (provider = 'yookassa'),
  plan text not null default 'pro' check (plan = 'pro'),
  period_key text not null check (period_key in ('month','half','year')),
  period_months smallint not null check (period_months in (1,6,12)),
  amount_rub integer not null check (amount_rub in (199,999,1799)),
  currency text not null default 'RUB' check (currency = 'RUB'),
  status text not null default 'pending' check (status in ('pending','paid','canceled')),
  provider_payment_id text unique,
  confirmation_url text,
  idempotence_key text not null unique,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);
create index if not exists payment_orders_user_created_idx
  on public.payment_orders(user_id, created_at desc);
alter table public.payment_orders enable row level security;
revoke all on public.payment_orders from public, anon, authenticated;
grant all on public.payment_orders to service_role;

create or replace function public.simlegacy_activate_yookassa_order(
  p_order_id uuid,
  p_payment_id text
) returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.payment_orders%rowtype;
  v_sub public.subscriptions%rowtype;
  v_start timestamptz;
begin
  select * into v_order from public.payment_orders where id = p_order_id for update;
  if not found or v_order.provider_payment_id is distinct from p_payment_id then return false; end if;
  if v_order.status = 'paid' then return true; end if;
  if v_order.status <> 'pending' then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_order.user_id::text, 0));
  select * into v_sub from public.subscriptions where user_id = v_order.user_id for update;
  v_start := now();
  if found and v_sub.plan = 'pro' and v_sub.expires_at > now() then v_start := v_sub.expires_at; end if;
  insert into public.subscriptions (user_id,plan,starts_at,expires_at,source,updated_at)
  values (v_order.user_id,'pro',v_start,v_start + make_interval(months => v_order.period_months),'yookassa',now())
  on conflict (user_id) do update set plan='pro',starts_at=excluded.starts_at,expires_at=excluded.expires_at,source='yookassa',updated_at=now();
  update public.payment_orders set status='paid',paid_at=now() where id=p_order_id;
  return true;
end;
$$;
revoke all on function public.simlegacy_activate_yookassa_order(uuid,text) from public,anon,authenticated;
grant execute on function public.simlegacy_activate_yookassa_order(uuid,text) to service_role;
