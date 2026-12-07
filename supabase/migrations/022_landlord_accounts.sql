-- Landlord portal. A landlord account is not household membership.
-- Links never insert unit_members, so is_unit_member() stays false for the landlord.
-- The tenant accepts before unit_id is set. Pending invites expire; active links do not.

create table public.landlord_accounts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.landlord_properties (
  id uuid primary key default gen_random_uuid(),
  landlord_user_id uuid not null references auth.users (id) on delete cascade,
  name text not null default '',
  street text not null,
  city text not null,
  region text not null default '',
  postal_code text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.landlord_units (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.landlord_properties (id) on delete cascade,
  landlord_user_id uuid not null references auth.users (id) on delete cascade,
  unit_number text not null default '',
  street text not null,
  city text not null,
  region text not null default '',
  postal_code text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.landlord_links (
  id uuid primary key default gen_random_uuid(),
  landlord_user_id uuid not null references auth.users (id) on delete cascade,
  landlord_unit_id uuid not null references public.landlord_units (id) on delete cascade,
  unit_id uuid references public.units (id) on delete set null,
  invited_email text not null,
  token_hash text not null,
  source_message_id uuid references public.messages (id) on delete set null,
  status text not null default 'pending' check (status in ('pending', 'active', 'declined', 'expired', 'revoked', 'ended')),
  initiated_by text not null default 'landlord' check (initiated_by = 'landlord'),
  record_consent boolean not null default true,
  record_opted_out_at timestamptz,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index landlord_properties_owner_idx on public.landlord_properties (landlord_user_id);
create index landlord_units_owner_idx on public.landlord_units (landlord_user_id);
create index landlord_units_property_idx on public.landlord_units (property_id);
create index landlord_links_owner_idx on public.landlord_links (landlord_user_id);
create index landlord_links_unit_idx on public.landlord_links (landlord_unit_id);
create index landlord_links_home_idx on public.landlord_links (unit_id);
create unique index landlord_links_token_hash_idx on public.landlord_links (token_hash);
create unique index landlord_links_one_active_idx on public.landlord_links (landlord_unit_id) where status = 'active';
create unique index landlord_links_one_pending_email_idx on public.landlord_links (landlord_unit_id, invited_email) where status = 'pending';

create or replace function public.email_matches_invite(invited text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select lower(invited) = (select lower(email) from public.profiles where id = auth.uid());
$$;

create or replace function public.is_unit_landlord(unit uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  target uuid := unit;
begin
  return exists (
    select 1
    from public.landlord_links as links
    where links.unit_id = target
      and links.landlord_user_id = auth.uid()
      and links.status = 'active'
      and links.revoked_at is null
      and exists (
        select 1
        from public.landlord_accounts as accounts
        where accounts.user_id = links.landlord_user_id
      )
      and case
        when links.status = 'pending' then links.expires_at is null or links.expires_at > now()
        else true
      end
  );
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

  raise exception 'This invite can no longer be changed from % to %.', old.status, new.status;
end;
$$;

drop trigger if exists landlord_links_guard on public.landlord_links;
create trigger landlord_links_guard
  before update on public.landlord_links
  for each row execute function public.guard_landlord_link();

alter table public.landlord_accounts enable row level security;
alter table public.landlord_properties enable row level security;
alter table public.landlord_units enable row level security;
alter table public.landlord_links enable row level security;
alter table public.landlord_accounts force row level security;
alter table public.landlord_properties force row level security;
alter table public.landlord_units force row level security;
alter table public.landlord_links force row level security;

create policy landlord_accounts_select on public.landlord_accounts
  for select to authenticated
  using (user_id = auth.uid());

create policy landlord_accounts_insert on public.landlord_accounts
  for insert to authenticated
  with check (user_id = auth.uid());

create policy landlord_properties_select on public.landlord_properties
  for select to authenticated
  using (landlord_user_id = auth.uid());

create policy landlord_properties_insert on public.landlord_properties
  for insert to authenticated
  with check (landlord_user_id = auth.uid());

create policy landlord_properties_update on public.landlord_properties
  for update to authenticated
  using (landlord_user_id = auth.uid())
  with check (landlord_user_id = auth.uid());

create policy landlord_units_select on public.landlord_units
  for select to authenticated
  using (landlord_user_id = auth.uid());

create policy landlord_units_insert on public.landlord_units
  for insert to authenticated
  with check (
    landlord_user_id = auth.uid()
    and exists (
      select 1 from public.landlord_properties as properties
      where properties.id = property_id and properties.landlord_user_id = auth.uid()
    )
  );

create policy landlord_units_update on public.landlord_units
  for update to authenticated
  using (landlord_user_id = auth.uid())
  with check (
    landlord_user_id = auth.uid()
    and exists (
      select 1 from public.landlord_properties as properties
      where properties.id = property_id and properties.landlord_user_id = auth.uid()
    )
  );

create policy landlord_links_select on public.landlord_links
  for select to authenticated
  using (landlord_user_id = auth.uid() or public.email_matches_invite(invited_email));

create policy landlord_links_insert on public.landlord_links
  for insert to authenticated
  with check (
    landlord_user_id = auth.uid()
    and status = 'pending'
    and unit_id is null
    and initiated_by = 'landlord'
    and exists (
      select 1 from public.landlord_units as units
      where units.id = landlord_unit_id and units.landlord_user_id = auth.uid()
    )
  );

create policy landlord_links_update on public.landlord_links
  for update to authenticated
  using (landlord_user_id = auth.uid() or public.email_matches_invite(invited_email))
  with check (landlord_user_id = auth.uid() or public.email_matches_invite(invited_email));

grant select, insert, update on public.landlord_accounts to authenticated, service_role;
grant select, insert, update on public.landlord_properties to authenticated, service_role;
grant select, insert, update on public.landlord_units to authenticated, service_role;
grant select, insert, update on public.landlord_links to authenticated, service_role;
grant execute on function public.is_unit_landlord(uuid) to anon, authenticated, service_role;
grant execute on function public.email_matches_invite(text) to authenticated, service_role;
grant execute on function public.guard_landlord_link() to authenticated, service_role;
