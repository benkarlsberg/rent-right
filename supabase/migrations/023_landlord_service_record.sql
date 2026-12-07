-- Anonymous service-record facts. A deleted tenancy keeps its numbers and drops its name.
-- Ending a link is a status change. The row stays, and so do the counts.

alter table public.landlord_links
  add column if not exists ended_at timestamptz;

create table public.landlord_record_repair_archive (
  tenancy_key uuid not null,
  landlord_user_id uuid not null references auth.users (id) on delete cascade,
  repair_key uuid not null,
  response_seconds integer,
  fixed boolean not null,
  archived_at timestamptz not null default now(),
  primary key (tenancy_key, repair_key)
);

create table public.landlord_record_deposit_archive (
  tenancy_key uuid primary key,
  landlord_user_id uuid not null references auth.users (id) on delete cascade,
  on_time boolean not null,
  archived_at timestamptz not null default now()
);

create index landlord_record_repair_archive_owner_idx
  on public.landlord_record_repair_archive (landlord_user_id);
create index landlord_record_deposit_archive_owner_idx
  on public.landlord_record_deposit_archive (landlord_user_id);

-- One row per repair on a consenting active or ended link that still has a home.
create view public.landlord_record_repair_facts as
with consenting as (
  select id as tenancy_key, landlord_user_id, unit_id
  from public.landlord_links
  where status in ('active', 'ended')
    and record_consent is true
    and record_opted_out_at is null
    and unit_id is not null
),
latest as (
  select distinct on (entries.version_group)
    entries.version_group as repair_key,
    entries.unit_id,
    entries.status,
    entries.resolved_by,
    coalesce(entries.flags->>'removed', '') = 'true' as removed
  from public.log_entries as entries
  where entries.type = 'repair'
  order by entries.version_group, entries.version desc, entries.created_at desc
),
requested as (
  select version_group as repair_key, min(created_at) as requested_at
  from public.log_entries
  where type = 'repair'
  group by version_group
),
first_reply as (
  select entries.version_group as repair_key, min(messages.created_at) as replied_at
  from public.log_entries as entries
  join public.messages as messages on messages.log_entry_id = entries.id
  where entries.type = 'repair'
    and messages.direction = 'inbound'
    and messages.delivery_status not in ('draft', 'discarded', 'sending')
  group by entries.version_group
)
select
  consenting.tenancy_key,
  consenting.landlord_user_id,
  consenting.unit_id,
  latest.repair_key,
  case
    when first_reply.replied_at is null then null
    else greatest(0, floor(extract(epoch from (first_reply.replied_at - requested.requested_at))))::integer
  end as response_seconds,
  (latest.status = 'resolved' and latest.resolved_by = 'tenant') as fixed
from consenting
join latest on latest.unit_id = consenting.unit_id and not latest.removed
join requested on requested.repair_key = latest.repair_key
left join first_reply on first_reply.repair_key = latest.repair_key;

create view public.landlord_record_deposit_facts as
with consenting as (
  select id as tenancy_key, landlord_user_id, unit_id
  from public.landlord_links
  where status in ('active', 'ended')
    and record_consent is true
    and record_opted_out_at is null
    and unit_id is not null
),
picked as (
  select distinct on (deadlines.unit_id)
    deadlines.unit_id,
    deadlines.status
  from public.deadlines as deadlines
  where deadlines.kind = 'deposit'
    and deadlines.due_date is not null
    and deadlines.status not in ('deleted', 'dismissed')
  order by deadlines.unit_id, deadlines.created_at desc
)
select
  consenting.tenancy_key,
  consenting.landlord_user_id,
  consenting.unit_id,
  (picked.status = 'done') as on_time
from consenting
join picked on picked.unit_id = consenting.unit_id;

revoke all on public.landlord_record_repair_facts from public;
revoke all on public.landlord_record_deposit_facts from public;

create or replace function public.archive_landlord_record(target_unit uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.landlord_record_repair_archive (tenancy_key, landlord_user_id, repair_key, response_seconds, fixed)
  select tenancy_key, landlord_user_id, repair_key, response_seconds, fixed
  from public.landlord_record_repair_facts
  where unit_id = target_unit
  on conflict (tenancy_key, repair_key) do nothing;

  insert into public.landlord_record_deposit_archive (tenancy_key, landlord_user_id, on_time)
  select tenancy_key, landlord_user_id, on_time
  from public.landlord_record_deposit_facts
  where unit_id = target_unit
  on conflict (tenancy_key) do nothing;
end;
$$;

create or replace function public.landlord_service_record(landlord uuid)
returns table (
  repair_count integer,
  tenancy_count integer,
  response_count integer,
  response_avg_seconds integer,
  response_median_seconds integer,
  repairs_fixed integer,
  deposit_total integer,
  deposit_on_time integer
)
language sql
stable
security definer
set search_path = public
as $$
  with repairs as (
    select tenancy_key, repair_key, response_seconds, fixed
    from public.landlord_record_repair_facts
    where landlord_user_id = landlord
      and not exists (
        select 1 from public.landlord_record_repair_archive as archived
        where archived.tenancy_key = landlord_record_repair_facts.tenancy_key
          and archived.repair_key = landlord_record_repair_facts.repair_key
      )
    union all
    select tenancy_key, repair_key, response_seconds, fixed
    from public.landlord_record_repair_archive
    where landlord_user_id = landlord
  ),
  deposits as (
    select tenancy_key, on_time
    from public.landlord_record_deposit_facts
    where landlord_user_id = landlord
      and not exists (
        select 1 from public.landlord_record_deposit_archive as archived
        where archived.tenancy_key = landlord_record_deposit_facts.tenancy_key
      )
    union all
    select tenancy_key, on_time
    from public.landlord_record_deposit_archive
    where landlord_user_id = landlord
  )
  select
    coalesce((select count(*) from repairs), 0)::integer,
    coalesce((select count(distinct tenancy_key) from repairs), 0)::integer,
    coalesce((select count(response_seconds) from repairs), 0)::integer,
    (select round(avg(response_seconds))::integer from repairs),
    (select round(percentile_cont(0.5) within group (order by response_seconds))::integer from repairs),
    coalesce((select count(*) from repairs where fixed), 0)::integer,
    coalesce((select count(*) from deposits), 0)::integer,
    coalesce((select count(*) from deposits where on_time), 0)::integer;
$$;

create or replace function public.landlord_service_record_public(landlord uuid)
returns table (
  public_ready boolean,
  repair_count integer,
  tenancy_count integer,
  response_count integer,
  response_avg_seconds integer,
  response_median_seconds integer,
  repairs_fixed integer,
  deposit_total integer,
  deposit_on_time integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  ready boolean;
begin
  if not exists (select 1 from public.landlord_accounts where user_id = landlord) then
    return;
  end if;
  select
    rec.repair_count,
    rec.tenancy_count,
    rec.response_count,
    rec.response_avg_seconds,
    rec.response_median_seconds,
    rec.repairs_fixed,
    rec.deposit_total,
    rec.deposit_on_time
  into
    repair_count,
    tenancy_count,
    response_count,
    response_avg_seconds,
    response_median_seconds,
    repairs_fixed,
    deposit_total,
    deposit_on_time
  from public.landlord_service_record(landlord) as rec;
  ready := coalesce(repair_count, 0) >= 3 and coalesce(tenancy_count, 0) >= 2;
  public_ready := ready;
  if not ready then
    repair_count := null;
    tenancy_count := null;
    response_count := null;
    response_avg_seconds := null;
    response_median_seconds := null;
    repairs_fixed := null;
    deposit_total := null;
    deposit_on_time := null;
  end if;
  return next;
end;
$$;

create or replace function public.guard_landlord_link()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  actor uuid := auth.uid();
  actor_email text;
  landlord_email text;
begin
  if actor is null then
    return new;
  end if;

  if new.landlord_user_id is distinct from old.landlord_user_id
     or new.landlord_unit_id is distinct from old.landlord_unit_id
     or lower(new.invited_email) is distinct from lower(old.invited_email)
     or new.token_hash is distinct from old.token_hash
     or new.initiated_by is distinct from old.initiated_by
     or new.id is distinct from old.id
  then
    raise exception 'This invite cannot change who it belongs to.';
  end if;

  select lower(email) into actor_email from public.profiles where id = actor;
  select lower(email) into landlord_email from public.profiles where id = old.landlord_user_id;

  if actor = old.landlord_user_id then
    if new.unit_id is distinct from old.unit_id then
      raise exception 'Only the invited tenant can attach a home to this invite.';
    end if;
    if new.status is distinct from old.status and new.status in ('active', 'declined') then
      raise exception 'Only the invited tenant can accept or decline this invite.';
    end if;
    if new.status = 'ended' and old.status is distinct from 'ended' and old.status <> 'active' then
      raise exception 'Only an active link can be ended. This link is %.', old.status;
    end if;
    if new.status = 'ended' and new.ended_at is null then
      new.ended_at := now();
    end if;
    if new.record_consent is distinct from old.record_consent
       or new.record_opted_out_at is distinct from old.record_opted_out_at
    then
      raise exception 'Only the invited tenant can opt out of the service record.';
    end if;
    if new.status = 'revoked' and new.revoked_at is null then
      new.revoked_at := now();
    end if;
    new.updated_at := now();
    return new;
  end if;

  if actor_email is null or actor_email is distinct from lower(old.invited_email) then
    raise exception 'Only the invited tenant can change this invite.';
  end if;
  if landlord_email is not null and actor_email = landlord_email then
    raise exception 'You cannot accept your own landlord invite.';
  end if;

  if old.status = 'pending' and new.status = 'active' then
    if old.expires_at <= now() then
      raise exception 'This invite has expired.';
    end if;
    if new.unit_id is null then
      raise exception 'Accepting an invite needs one of your homes.';
    end if;
    if not exists (
      select 1 from public.unit_members as members
      where members.unit_id = new.unit_id and members.user_id = actor
    ) then
      raise exception 'That home is not one of yours.';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if old.status = 'pending' and new.status = 'declined' then
    if old.expires_at <= now() then
      raise exception 'This invite has expired.';
    end if;
    if new.unit_id is not null then
      raise exception 'A declined invite cannot attach a home.';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if old.status = 'pending' and new.status = 'expired' then
    if new.unit_id is not null then
      raise exception 'An expired invite cannot attach a home.';
    end if;
    new.updated_at := now();
    return new;
  end if;

  if old.status = 'active' and new.status = 'active' then
    if new.unit_id is distinct from old.unit_id then
      raise exception 'This home link cannot be moved.';
    end if;
    if new.record_consent is true and old.record_consent is false then
      raise exception 'Opting back in is not available.';
    end if;
    if new.record_consent is false and old.record_consent is true and new.record_opted_out_at is null then
      new.record_opted_out_at := now();
    end if;
    new.updated_at := now();
    return new;
  end if;

  if old.status = 'ended' and new.status = 'ended' then
    new.updated_at := now();
    return new;
  end if;

  raise exception 'This invite can no longer be changed from % to %.', old.status, new.status;
end;
$$;

alter table public.landlord_record_repair_archive enable row level security;
alter table public.landlord_record_deposit_archive enable row level security;
alter table public.landlord_record_repair_archive force row level security;
alter table public.landlord_record_deposit_archive force row level security;

create policy landlord_record_repair_archive_none on public.landlord_record_repair_archive
  for select to authenticated
  using (landlord_user_id = auth.uid() and landlord_user_id is null);

create policy landlord_record_deposit_archive_none on public.landlord_record_deposit_archive
  for select to authenticated
  using (landlord_user_id = auth.uid() and landlord_user_id is null);

create or replace function public.landlord_service_record_own()
returns table (
  repair_count integer,
  tenancy_count integer,
  response_count integer,
  response_avg_seconds integer,
  response_median_seconds integer,
  repairs_fixed integer,
  deposit_total integer,
  deposit_on_time integer
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or not exists (select 1 from public.landlord_accounts where user_id = auth.uid()) then
    raise exception 'This sign-in does not have a landlord account.';
  end if;
  return query select * from public.landlord_service_record(auth.uid());
end;
$$;

revoke all on function public.landlord_service_record(uuid) from public;
revoke all on function public.archive_landlord_record(uuid) from public;
grant execute on function public.archive_landlord_record(uuid) to authenticated, service_role;
grant execute on function public.landlord_service_record(uuid) to service_role;
grant execute on function public.landlord_service_record_own() to authenticated, service_role;
grant execute on function public.landlord_service_record_public(uuid) to anon, authenticated, service_role;
