-- =====================================================================
-- MKD-WiFi dashboard subscription — ₦5,000/month, due 1st 00:00 WAT
-- ---------------------------------------------------------------------
-- Starts on 1 February 2027 00:00 WAT (2027-01-31 23:00 UTC).
-- No grace period: access is active only while status='active' and
-- paid_until > now(). A confirmed payment extends paid_until to 00:00 WAT
-- on the 1st of the next month. Every confirmed payment is applied once.
-- All objects are MKD-only (public.mkd_*).
-- =====================================================================

create table if not exists public.mkd_subscription (
  id smallint primary key default 1 check (id = 1),
  status text not null default 'active' check (status in ('active', 'expired', 'locked')),
  paid_until timestamptz not null,
  monthly_amount integer not null default 500000 check (monthly_amount > 0), -- kobo: N5,000
  email text,
  squad_token_id text,
  last_reference text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.mkd_subscription_payments (
  id bigserial primary key,
  reference text not null unique,
  amount integer not null check (amount > 0), -- kobo
  status text not null default 'pending' check (status in ('pending', 'success', 'failed', 'abandoned')),
  kind text not null default 'checkout',
  paid_until timestamptz,
  email text,
  token_id text,
  raw jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_mkd_sub_payments_status
  on public.mkd_subscription_payments(status, created_at desc);

alter table public.mkd_subscription enable row level security;
alter table public.mkd_subscription_payments enable row level security;

revoke all on table public.mkd_subscription, public.mkd_subscription_payments from anon, authenticated;
grant select, insert, update, delete on table public.mkd_subscription, public.mkd_subscription_payments to service_role;
grant usage, select on sequence public.mkd_subscription_payments_id_seq to service_role;

-- Active from now until 1 February 2027 00:00 WAT. First payment is due then.
insert into public.mkd_subscription (id, status, paid_until, monthly_amount)
values (1, 'active', '2027-01-31T23:00:00Z', 500000)
on conflict (id) do nothing;

-- Atomically apply a confirmed Squad payment once. The payment row must
-- already exist (created by /api/subscription/initiate), the paid amount
-- must cover the recorded amount, and the row is locked so a webhook and
-- callback racing each other can never double-extend the subscription.
create or replace function public.mkd_apply_subscription_payment(
  p_reference text,
  p_paid_amount integer,
  p_token_id text default null,
  p_email text default null,
  p_raw jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_pay public.mkd_subscription_payments%rowtype;
  v_sub public.mkd_subscription%rowtype;
  v_now timestamptz := now();
  v_base timestamptz;
  v_until timestamptz;
  v_year integer;
  v_month integer;
  v_email text;
  v_amt integer := coalesce(p_paid_amount, 0);
begin
  if coalesce(trim(p_reference), '') = '' then
    raise exception 'missing_reference';
  end if;

  select * into v_pay
    from public.mkd_subscription_payments
   where reference = p_reference
   for update;
  if not found then
    raise exception 'unknown_reference';
  end if;
  if v_pay.status = 'success' then
    return jsonb_build_object(
      'applied', false,
      'already_paid', true,
      'reference', v_pay.reference,
      'paid_until', v_pay.paid_until,
      'amount', v_pay.amount
    );
  end if;
  if v_amt < v_pay.amount then
    raise exception 'amount_mismatch';
  end if;

  select * into v_sub
    from public.mkd_subscription
   where id = 1
   for update;
  if not found then
    raise exception 'subscription_not_configured';
  end if;

  -- Early payment extends from the existing expiry; a late payment extends
  -- from now. Either way the new expiry is 00:00 WAT on the next 1st.
  v_base := greatest(v_now, v_sub.paid_until);
  v_year := extract(year from (v_base at time zone 'Africa/Lagos'))::int;
  v_month := extract(month from (v_base at time zone 'Africa/Lagos'))::int;
  if v_month = 12 then
    v_year := v_year + 1;
    v_month := 1;
  else
    v_month := v_month + 1;
  end if;
  v_until := make_timestamptz(v_year, v_month, 1, 0, 0, 0, 'Africa/Lagos');

  v_email := coalesce(nullif(trim(coalesce(p_email, '')), ''), v_pay.email, v_sub.email);

  update public.mkd_subscription_payments
     set status = 'success',
         paid_until = v_until,
         token_id = coalesce(nullif(trim(coalesce(p_token_id, '')), ''), token_id),
         email = v_email,
         raw = coalesce(p_raw, raw),
         updated_at = v_now
   where id = v_pay.id;

  update public.mkd_subscription
     set status = 'active',
         paid_until = v_until,
         last_reference = v_pay.reference,
         email = coalesce(v_email, email),
         squad_token_id = coalesce(nullif(trim(coalesce(p_token_id, '')), ''), squad_token_id),
         updated_at = v_now
   where id = 1;

  insert into public.mkd_activity_log (network_id, level, message, ref)
  values (
    null,
    'subscription',
    'Subscription paid - NGN ' || (v_pay.amount / 100)::text || ', valid to ' || v_until::text,
    v_pay.reference
  );

  return jsonb_build_object(
    'applied', true,
    'already_paid', false,
    'reference', v_pay.reference,
    'paid_until', v_until,
    'amount', v_pay.amount
  );
end;
$$;

revoke all on function public.mkd_apply_subscription_payment(text, integer, text, text, jsonb) from public, anon, authenticated;
grant execute on function public.mkd_apply_subscription_payment(text, integer, text, text, jsonb) to service_role;
