-- =====================================================================
-- MKD-WiFi dashboard — isolated schema
-- ---------------------------------------------------------------------
-- MKD owns every table, admin login, session, network, client and payment
-- row it reads or writes. Nothing here touches any other network's data.
-- =====================================================================

-- ---------- admin login (MKD-only accounts) ----------
create table if not exists public.mkd_admin_users (
  id bigserial primary key,
  username text not null unique,
  password_hash text not null,
  role text not null default 'owner' check (role in ('owner', 'viewer')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.mkd_admin_sessions (
  id bigserial primary key,
  session_id text not null unique,
  username text not null,
  role text not null,
  ip text,
  user_agent text,
  created_at timestamptz not null default now(),
  last_activity timestamptz not null default now(),
  revoked boolean not null default false
);

-- ---------- network / router identity ----------
create table if not exists public.mkd_networks (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  api_key_hash text not null unique,
  plan_prices jsonb not null default '{"24hr":300,"3d":900,"5d":1500,"7d":2000,"30d":5000}'::jsonb,
  timezone text not null default 'Africa/Lagos',
  status text not null default 'active' check (status in ('active', 'disabled')),
  last_sync timestamptz,
  pos_enabled boolean not null default true,
  pos_price integer not null default 1000 check (pos_price >= 0),
  pos_last_sync timestamptz,
  created_at timestamptz not null default now()
);

-- ---------- hotspot voucher mirror (mkd-sync.rsc) ----------
create table if not exists public.mkd_mikrotik_users (
  id bigserial primary key,
  network_id uuid not null references public.mkd_networks(id) on delete cascade,
  username text not null,
  password text,
  profile text,
  plan text,
  mac_address text,
  expires_at timestamptz,
  status text not null default 'active' check (status in ('active', 'expired')),
  first_login_at timestamptz,
  last_seen timestamptz,
  disabled boolean not null default false,
  comment text,
  used boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (network_id, username)
);

-- ---------- POS clients (saved forever) ----------
create table if not exists public.mkd_pos_clients (
  id bigserial primary key,
  network_id uuid not null references public.mkd_networks(id) on delete cascade,
  mac_address text not null,
  ip_address text,
  hostname text,
  display_name text,
  first_seen timestamptz not null default now(),
  last_seen timestamptz,
  expires_at timestamptz,
  stopped_at timestamptz,
  stop_reason text,
  last_activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (network_id, mac_address)
);

-- Append-only POS payments. amount is NAIRA (whole naira), not kobo.
create table if not exists public.mkd_pos_payments (
  id bigserial primary key,
  network_id uuid not null references public.mkd_networks(id) on delete cascade,
  client_id bigint references public.mkd_pos_clients(id) on delete set null,
  mac_address text not null,
  amount integer not null check (amount >= 0),
  days integer not null default 30 check (days > 0),
  kind text not null default 'activation' check (kind in ('activation', 'renewal')),
  base_expires_at timestamptz,
  new_expires_at timestamptz not null,
  paid_at timestamptz not null default now(),
  recorded_by text,
  note text,
  created_at timestamptz not null default now()
);

create table if not exists public.mkd_activity_log (
  id bigserial primary key,
  network_id uuid references public.mkd_networks(id) on delete cascade,
  level text,
  message text not null,
  ref text,
  username text,
  mac text,
  created_at timestamptz not null default now()
);

create index if not exists idx_mkd_mikrotik_users_network
  on public.mkd_mikrotik_users(network_id, used, status);
create index if not exists idx_mkd_pos_clients_seen
  on public.mkd_pos_clients(network_id, last_seen desc nulls last);
create index if not exists idx_mkd_pos_clients_expiry
  on public.mkd_pos_clients(network_id, expires_at);
create index if not exists idx_mkd_pos_payments_paid
  on public.mkd_pos_payments(network_id, paid_at desc);
create index if not exists idx_mkd_pos_payments_client
  on public.mkd_pos_payments(client_id);
create index if not exists idx_mkd_activity_network
  on public.mkd_activity_log(network_id, created_at desc);

-- ---------- grants / RLS: only the edge function (service role) ----------
alter table public.mkd_admin_users enable row level security;
alter table public.mkd_admin_sessions enable row level security;
alter table public.mkd_networks enable row level security;
alter table public.mkd_mikrotik_users enable row level security;
alter table public.mkd_pos_clients enable row level security;
alter table public.mkd_pos_payments enable row level security;
alter table public.mkd_activity_log enable row level security;

revoke all on table public.mkd_admin_users, public.mkd_admin_sessions,
  public.mkd_networks, public.mkd_mikrotik_users, public.mkd_pos_clients,
  public.mkd_pos_payments, public.mkd_activity_log from anon, authenticated;

grant select, insert, update, delete on table public.mkd_admin_users, public.mkd_admin_sessions,
  public.mkd_networks, public.mkd_mikrotik_users, public.mkd_pos_clients,
  public.mkd_pos_payments, public.mkd_activity_log to service_role;

grant usage, select on sequence public.mkd_admin_users_id_seq,
  public.mkd_admin_sessions_id_seq,
  public.mkd_mikrotik_users_id_seq, public.mkd_pos_clients_id_seq,
  public.mkd_pos_payments_id_seq, public.mkd_activity_log_id_seq to service_role;

-- =====================================================================
-- Voucher + POS stats (calculated on MKD's own rows)
-- =====================================================================
create or replace function public.mkd_network_stats()
returns table (
  network_id uuid,
  online bigint,
  expired bigint,
  active bigint,
  total bigint,
  unused bigint,
  revenue_today bigint,
  revenue_week bigint,
  revenue_month bigint,
  revenue_lifetime bigint
)
language sql stable as $$
  with base as (
    select n.id as network_id,
           n.plan_prices,
           u.id as user_id,
           u.plan,
           u.status,
           u.expires_at,
           u.last_seen,
           u.first_login_at,
           u.used
    from public.mkd_networks n
    left join public.mkd_mikrotik_users u on u.network_id = n.id
    where n.status = 'active'
  ),
  d as (select (now() at time zone 'Africa/Lagos')::date as today)
  select
    b.network_id,
    count(b.user_id) filter (
      where b.used
        and b.last_seen > now() - interval '3 minutes'
        and b.status = 'active'
        and (b.expires_at is null or b.expires_at > now())
    ) as online,
    count(b.user_id) filter (
      where b.used
        and (b.status = 'expired' or (b.expires_at is not null and b.expires_at <= now()))
    ) as expired,
    count(b.user_id) filter (
      where b.used
        and b.status = 'active'
        and (b.expires_at is null or b.expires_at > now())
    ) as active,
    count(b.user_id) as total,
    count(b.user_id) filter (where not b.used) as unused,
    coalesce(sum((b.plan_prices->>b.plan)::int) filter (
      where b.used and (b.first_login_at at time zone 'Africa/Lagos')::date = (select today from d)
    ), 0)::bigint as revenue_today,
    coalesce(sum((b.plan_prices->>b.plan)::int) filter (
      where b.used and (b.first_login_at at time zone 'Africa/Lagos')::date >= (select today - 6 from d)
    ), 0)::bigint as revenue_week,
    coalesce(sum((b.plan_prices->>b.plan)::int) filter (
      where b.used and (b.first_login_at at time zone 'Africa/Lagos')::date >= date_trunc('month', (select today from d))::date
    ), 0)::bigint as revenue_month,
    coalesce(sum((b.plan_prices->>b.plan)::int) filter (where b.used), 0)::bigint as revenue_lifetime
  from base b
  group by b.network_id, b.plan_prices;
$$;

create or replace function public.mkd_pos_stats(p_network uuid)
returns table (
  total bigint,
  online bigint,
  active bigint,
  pending bigint,
  expired bigint,
  stopped bigint,
  revenue_today bigint,
  revenue_week bigint,
  revenue_month bigint,
  revenue_lifetime bigint
)
language sql stable as $$
  with d as (select (now() at time zone 'Africa/Lagos')::date as today)
  select
    (select count(*) from public.mkd_pos_clients pc where pc.network_id = p_network)::bigint as total,
    (select count(*) from public.mkd_pos_clients pc
      where pc.network_id = p_network
        and pc.last_seen is not null
        and pc.last_seen > now() - interval '3 minutes')::bigint as online,
    (select count(*) from public.mkd_pos_clients pc
      where pc.network_id = p_network
        and pc.stopped_at is null
        and pc.expires_at > now())::bigint as active,
    (select count(*) from public.mkd_pos_clients pc
      where pc.network_id = p_network
        and pc.stopped_at is null
        and pc.expires_at is null)::bigint as pending,
    (select count(*) from public.mkd_pos_clients pc
      where pc.network_id = p_network
        and pc.stopped_at is null
        and pc.expires_at is not null
        and pc.expires_at <= now())::bigint as expired,
    (select count(*) from public.mkd_pos_clients pc
      where pc.network_id = p_network
        and pc.stopped_at is not null)::bigint as stopped,
    (select coalesce(sum(pp.amount), 0)::bigint from public.mkd_pos_payments pp
      where pp.network_id = p_network
        and (pp.paid_at at time zone 'Africa/Lagos')::date = (select today from d)) as revenue_today,
    (select coalesce(sum(pp.amount), 0)::bigint from public.mkd_pos_payments pp
      where pp.network_id = p_network
        and (pp.paid_at at time zone 'Africa/Lagos')::date >= (select today - 6 from d)) as revenue_week,
    (select coalesce(sum(pp.amount), 0)::bigint from public.mkd_pos_payments pp
      where pp.network_id = p_network
        and (pp.paid_at at time zone 'Africa/Lagos')::date >= date_trunc('month', (select today from d))::date) as revenue_month,
    (select coalesce(sum(pp.amount), 0)::bigint from public.mkd_pos_payments pp
      where pp.network_id = p_network) as revenue_lifetime;
$$;

create or replace function public.mkd_pos_overview()
returns table (
  network_id uuid,
  pos_total bigint,
  pos_online bigint,
  pos_active bigint,
  pos_pending bigint,
  pos_stopped bigint,
  pos_expired bigint,
  pos_revenue_today bigint,
  pos_revenue_month bigint,
  pos_revenue_lifetime bigint
)
language sql stable as $$
  with clients as (
    select pc.network_id,
      count(*)::bigint as pos_total,
      count(*) filter (where pc.last_seen is not null
                         and pc.last_seen > now() - interval '3 minutes')::bigint as pos_online,
      count(*) filter (where pc.stopped_at is null and pc.expires_at > now())::bigint as pos_active,
      count(*) filter (where pc.stopped_at is null and pc.expires_at is null)::bigint as pos_pending,
      count(*) filter (where pc.stopped_at is not null)::bigint as pos_stopped,
      count(*) filter (where pc.stopped_at is null and pc.expires_at is not null
                         and pc.expires_at <= now())::bigint as pos_expired
    from public.mkd_pos_clients pc
    group by pc.network_id
  ),
  pays as (
    select pp.network_id,
      coalesce(sum(pp.amount) filter (
        where (pp.paid_at at time zone 'Africa/Lagos')::date = (now() at time zone 'Africa/Lagos')::date
      ), 0)::bigint as pos_revenue_today,
      coalesce(sum(pp.amount) filter (
        where (pp.paid_at at time zone 'Africa/Lagos')::date >= date_trunc('month', (now() at time zone 'Africa/Lagos')::date)::date
      ), 0)::bigint as pos_revenue_month,
      coalesce(sum(pp.amount), 0)::bigint as pos_revenue_lifetime
    from public.mkd_pos_payments pp
    group by pp.network_id
  )
  select
    n.id as network_id,
    coalesce(c.pos_total, 0)::bigint,
    coalesce(c.pos_online, 0)::bigint,
    coalesce(c.pos_active, 0)::bigint,
    coalesce(c.pos_pending, 0)::bigint,
    coalesce(c.pos_stopped, 0)::bigint,
    coalesce(c.pos_expired, 0)::bigint,
    coalesce(p.pos_revenue_today, 0)::bigint,
    coalesce(p.pos_revenue_month, 0)::bigint,
    coalesce(p.pos_revenue_lifetime, 0)::bigint
  from public.mkd_networks n
  left join clients c on c.network_id = n.id
  left join pays p on p.network_id = n.id;
$$;

create or replace function public.mkd_pos_clients(
  p_network uuid,
  p_search text default '',
  p_status text default 'all',
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id bigint,
  mac_address text,
  ip_address text,
  hostname text,
  display_name text,
  first_seen timestamptz,
  last_seen timestamptz,
  expires_at timestamptz,
  stopped_at timestamptz,
  last_activated_at timestamptz,
  status text,
  online boolean,
  total_count bigint
)
language sql stable as $$
  with filtered as (
    select pc.*,
           case
             when pc.stopped_at is not null then 'stopped'
             when pc.expires_at is null then 'pending'
             when pc.expires_at > now() then 'active'
             else 'expired'
           end as derived_status,
           (pc.last_seen is not null and pc.last_seen > now() - interval '3 minutes') as is_online
    from public.mkd_pos_clients pc
    where pc.network_id = p_network
      and (
        coalesce(p_search, '') = ''
        or coalesce(pc.display_name, '') ilike '%' || p_search || '%'
        or coalesce(pc.hostname, '') ilike '%' || p_search || '%'
        or pc.mac_address ilike '%' || upper(p_search) || '%'
        or coalesce(pc.ip_address, '') ilike '%' || p_search || '%'
      )
  ),
  chosen as (
    select f.*
    from filtered f
    where p_status = 'all'
       or (p_status = 'active' and f.derived_status = 'active')
       or (p_status = 'pending' and f.derived_status = 'pending')
       or (p_status = 'expired' and f.derived_status = 'expired')
       or (p_status = 'stopped' and f.derived_status = 'stopped')
       or (p_status = 'online' and f.is_online)
  ),
  counted as (
    select c.*, count(*) over() as total_count from chosen c
  )
  select
    c.id, c.mac_address, c.ip_address, c.hostname, c.display_name,
    c.first_seen, c.last_seen, c.expires_at, c.stopped_at, c.last_activated_at,
    c.derived_status as status, c.is_online as online, c.total_count
  from counted c
  order by
    case c.derived_status when 'active' then 0 when 'pending' then 1 when 'stopped' then 2 else 3 end,
    (c.last_seen is null), c.last_seen desc, c.first_seen desc, c.mac_address asc
  limit greatest(coalesce(p_limit, 50), 1)
  offset greatest(coalesce(p_offset, 0), 0);
$$;

create or replace function public.mkd_pos_activate(
  p_network uuid,
  p_mac text,
  p_by text default 'dashboard'
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_net public.mkd_networks%rowtype;
  v_client public.mkd_pos_clients%rowtype;
  v_mac text := upper(trim(coalesce(p_mac, '')));
  v_now timestamptz := now();
  v_base timestamptz;
  v_new timestamptz;
  v_kind text;
  v_actor text := coalesce(nullif(left(trim(coalesce(p_by, '')), 80), ''), 'dashboard');
  v_payment_id bigint;
begin
  if v_mac !~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$' then
    raise exception 'invalid_mac';
  end if;

  select * into v_net
    from public.mkd_networks
   where id = p_network and status = 'active'
   for share;
  if not found then
    raise exception 'network_not_found';
  end if;
  if not v_net.pos_enabled then
    raise exception 'pos_not_enabled';
  end if;

  select * into v_client
    from public.mkd_pos_clients
   where network_id = p_network and mac_address = v_mac
   for update;
  if not found then
    raise exception 'client_not_found';
  end if;

  -- Early renewal stacks on remaining time; a stopped client starts fresh
  -- because Stop ends the current paid period.
  if v_client.stopped_at is not null then
    v_base := v_now;
  else
    v_base := greatest(v_now, coalesce(v_client.expires_at, v_now));
  end if;
  v_new := v_base + interval '30 days';
  v_kind := case
    when v_client.stopped_at is null
     and v_client.expires_at is not null
     and v_client.expires_at > v_now then 'renewal'
    else 'activation'
  end;

  update public.mkd_pos_clients
     set expires_at = v_new,
         stopped_at = null,
         stop_reason = null,
         last_activated_at = v_now,
         updated_at = v_now
   where id = v_client.id;

  insert into public.mkd_pos_payments (
    network_id, client_id, mac_address, amount, days, kind,
    base_expires_at, new_expires_at, paid_at, recorded_by
  ) values (
    p_network, v_client.id, v_mac, v_net.pos_price, 30, v_kind,
    v_base, v_new, v_now, v_actor
  ) returning id into v_payment_id;

  return jsonb_build_object(
    'success', true,
    'mac', v_mac,
    'name', coalesce(nullif(v_client.display_name, ''), nullif(v_client.hostname, ''), v_mac),
    'expires_at', v_new,
    'base_expires_at', v_base,
    'amount', v_net.pos_price,
    'days', 30,
    'kind', v_kind,
    'was_stopped', v_client.stopped_at is not null,
    'payment_id', v_payment_id,
    'server_time', v_now
  );
end;
$$;

create or replace function public.mkd_pos_stop(
  p_network uuid,
  p_mac text,
  p_by text default 'dashboard',
  p_reason text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_client public.mkd_pos_clients%rowtype;
  v_mac text := upper(trim(coalesce(p_mac, '')));
  v_now timestamptz := now();
  v_already boolean;
  v_reason text := coalesce(nullif(left(trim(coalesce(p_reason, '')), 200), ''), 'Stopped from dashboard');
  v_actor text := coalesce(nullif(left(trim(coalesce(p_by, '')), 80), ''), 'dashboard');
begin
  if v_mac !~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$' then
    raise exception 'invalid_mac';
  end if;

  select * into v_client
    from public.mkd_pos_clients
   where network_id = p_network and mac_address = v_mac
   for update;
  if not found then
    raise exception 'client_not_found';
  end if;

  v_already := v_client.stopped_at is not null;
  if not v_already then
    update public.mkd_pos_clients
       set stopped_at = v_now,
           stop_reason = v_reason || ' by ' || v_actor,
           updated_at = v_now
     where id = v_client.id;
  end if;

  return jsonb_build_object(
    'success', true,
    'mac', v_mac,
    'name', coalesce(nullif(v_client.display_name, ''), nullif(v_client.hostname, ''), v_mac),
    'stopped_at', coalesce(v_client.stopped_at, v_now),
    'already_stopped', v_already,
    'server_time', v_now
  );
end;
$$;

create or replace function public.mkd_pos_rename(
  p_network uuid,
  p_mac text,
  p_name text,
  p_by text default 'dashboard'
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_mac text := upper(trim(coalesce(p_mac, '')));
  v_name text := nullif(left(trim(regexp_replace(coalesce(p_name, ''), '[[:cntrl:]]', '', 'g')), 60), '');
  v_client public.mkd_pos_clients%rowtype;
begin
  if v_mac !~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$' then
    raise exception 'invalid_mac';
  end if;

  update public.mkd_pos_clients
     set display_name = v_name,
         updated_at = now()
   where network_id = p_network and mac_address = v_mac
   returning * into v_client;
  if not found then
    raise exception 'client_not_found';
  end if;

  return jsonb_build_object(
    'success', true,
    'mac', v_mac,
    'display_name', v_client.display_name,
    'server_time', v_client.updated_at
  );
end;
$$;

create or replace function public.mkd_expire_users()
returns integer
language plpgsql
as $$
declare
  n integer;
begin
  update public.mkd_mikrotik_users
     set status = 'expired', updated_at = now()
   where status = 'active'
     and used = true
     and expires_at is not null
     and expires_at <= now();
  get diagnostics n = row_count;
  return n;
end;
$$;

create or replace function public.mkd_users(
  p_network uuid,
  p_search text default '',
  p_status text default 'all',
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  username text,
  plan text,
  profile text,
  mac_address text,
  status text,
  expires_at timestamptz,
  first_login_at timestamptz,
  last_seen timestamptz,
  used boolean,
  online boolean,
  total_count bigint
)
language sql stable as $$
  with filtered as (
    select u.*,
           (u.last_seen > now() - interval '3 minutes') as is_online
    from public.mkd_mikrotik_users u
    where u.network_id = p_network
      and (
        coalesce(p_search, '') = ''
        or u.username ilike '%' || p_search || '%'
        or coalesce(u.mac_address, '') ilike '%' || p_search || '%'
      )
      and (
        p_status = 'all'
        or (p_status = 'online' and u.used and u.status = 'active'
            and (u.expires_at is null or u.expires_at > now())
            and u.last_seen > now() - interval '3 minutes')
        or (p_status = 'active' and u.used and u.status = 'active'
            and (u.expires_at is null or u.expires_at > now()))
        or (p_status = 'expired' and u.used and (u.status = 'expired'
            or (u.expires_at is not null and u.expires_at <= now())))
        or (p_status = 'unused' and not u.used)
      )
  )
  select f.username, f.plan, f.profile, f.mac_address, f.status,
         f.expires_at, f.first_login_at, f.last_seen, f.used, f.is_online,
         count(*) over() as total_count
  from filtered f
  order by
    case
      when f.used and f.status = 'active' and (f.expires_at is null or f.expires_at > now()) then 0
      when f.used and (f.status = 'expired' or (f.expires_at is not null and f.expires_at <= now())) then 1
      else 2
    end,
    (f.last_seen is null), f.last_seen desc, f.username asc
  limit greatest(p_limit, 1) offset greatest(p_offset, 0);
$$;

revoke all on function public.mkd_network_stats() from public, anon, authenticated;
revoke all on function public.mkd_pos_stats(uuid) from public, anon, authenticated;
revoke all on function public.mkd_pos_overview() from public, anon, authenticated;
revoke all on function public.mkd_pos_clients(uuid, text, text, int, int) from public, anon, authenticated;
revoke all on function public.mkd_pos_activate(uuid, text, text) from public, anon, authenticated;
revoke all on function public.mkd_pos_stop(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.mkd_pos_rename(uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.mkd_expire_users() from public, anon, authenticated;
revoke all on function public.mkd_users(uuid, text, text, int, int) from public, anon, authenticated;

grant execute on function public.mkd_network_stats() to service_role;
grant execute on function public.mkd_pos_stats(uuid) to service_role;
grant execute on function public.mkd_pos_overview() to service_role;
grant execute on function public.mkd_pos_clients(uuid, text, text, int, int) to service_role;
grant execute on function public.mkd_pos_activate(uuid, text, text) to service_role;
grant execute on function public.mkd_pos_stop(uuid, text, text, text) to service_role;
grant execute on function public.mkd_pos_rename(uuid, text, text, text) to service_role;
grant execute on function public.mkd_expire_users() to service_role;
grant execute on function public.mkd_users(uuid, text, text, int, int) to service_role;
