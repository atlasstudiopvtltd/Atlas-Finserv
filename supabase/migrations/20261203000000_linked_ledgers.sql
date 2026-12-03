-- Linked ledgers: two Atlas accounts share lent/borrowed entries.
-- Each entry is made by ONE account (the author). The other account confirms or
-- refuses it; the entry always stays, carrying that status.
-- Run once in the Supabase SQL Editor. Safe to re-run.

create table if not exists public.ledger_links (
  id         uuid primary key default gen_random_uuid(),
  token      uuid not null unique default gen_random_uuid(),   -- secret in the invite link
  a_user     uuid not null references auth.users(id) on delete cascade,  -- inviter
  b_user     uuid references auth.users(id) on delete set null,          -- who accepted
  a_name     text,
  b_name     text,
  status     text not null default 'pending' check (status in ('pending','active','unlinked')),
  created_at timestamptz not null default now()
);
create table if not exists public.ledger_entries (
  id         uuid primary key,                                  -- chosen by the author's app
  link_id    uuid not null references public.ledger_links(id) on delete cascade,
  author     uuid not null references auth.users(id) on delete cascade,
  dir        text not null check (dir in ('gave','got')),       -- from the AUTHOR's point of view
  amount     numeric not null check (amount > 0),
  cur        text not null default 'INR',
  entry_date date not null default current_date,
  note       text,
  mode       text,
  status     text not null default 'pending' check (status in ('pending','confirmed','refused')),
  decided_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists ledger_entries_link on public.ledger_entries(link_id);

alter table public.ledger_links   enable row level security;
alter table public.ledger_entries enable row level security;
revoke all on public.ledger_links, public.ledger_entries from anon;

-- members only
drop policy if exists "links: members read" on public.ledger_links;
create policy "links: members read" on public.ledger_links for select to authenticated
  using (a_user = (select auth.uid()) or b_user = (select auth.uid()));
drop policy if exists "links: inviter creates" on public.ledger_links;
create policy "links: inviter creates" on public.ledger_links for insert to authenticated
  with check (a_user = (select auth.uid()) and status = 'pending' and b_user is null);
-- no direct update/delete on links: accepting and unlinking go through the functions below

create or replace function public.ledger_member(l uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.ledger_links k where k.id = l and k.status = 'active'
                 and (select auth.uid()) in (k.a_user, k.b_user))
$$;
revoke execute on function public.ledger_member(uuid) from anon;

drop policy if exists "entries: members read" on public.ledger_entries;
create policy "entries: members read" on public.ledger_entries for select to authenticated
  using (exists (select 1 from public.ledger_links k where k.id = link_id
                 and (select auth.uid()) in (k.a_user, k.b_user)));
drop policy if exists "entries: author adds" on public.ledger_entries;
create policy "entries: author adds" on public.ledger_entries for insert to authenticated
  with check (author = (select auth.uid()) and status = 'pending' and (select public.ledger_member(link_id)));
-- the author may withdraw an entry only while it is still waiting
drop policy if exists "entries: author withdraws pending" on public.ledger_entries;
create policy "entries: author withdraws pending" on public.ledger_entries for delete to authenticated
  using (author = (select auth.uid()) and status = 'pending');
-- no update policy: only ledger_decide() can change an entry's status
revoke update on public.ledger_entries from authenticated;

-- only approved accounts (same rule as the rest of the app)
drop policy if exists "links: approved only" on public.ledger_links;
create policy "links: approved only" on public.ledger_links as restrictive for all to authenticated
  using ((select public.is_approved()));
drop policy if exists "entries: approved only" on public.ledger_entries;
create policy "entries: approved only" on public.ledger_entries as restrictive for all to authenticated
  using ((select public.is_approved()));

-- what the invitee sees before accepting
create or replace function public.ledger_preview(p_token uuid)
returns table(id uuid, a_name text, status text, own boolean, mine boolean)
language sql stable security definer set search_path = '' as $$
  select k.id, k.a_name, k.status, k.a_user = (select auth.uid()), k.b_user = (select auth.uid())
  from public.ledger_links k where k.token = p_token and (select auth.uid()) is not null
$$;
revoke execute on function public.ledger_preview(uuid) from anon;

create or replace function public.ledger_accept(p_token uuid, p_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare k public.ledger_links; me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  select * into k from public.ledger_links where token = p_token for update;
  if not found or k.status = 'unlinked' then raise exception 'This invite is no longer valid'; end if;
  if k.a_user = me then raise exception 'You cannot accept your own invite'; end if;
  if k.b_user = me then return k.id; end if;
  if k.b_user is not null then raise exception 'This invite was already used'; end if;
  update public.ledger_links set b_user = me, b_name = left(p_name, 60), status = 'active' where id = k.id;
  return k.id;
end $$;
revoke execute on function public.ledger_accept(uuid, text) from anon;

-- the OTHER account confirms or refuses; nobody can change their own entry
create or replace function public.ledger_decide(p_entry uuid, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare e public.ledger_entries; me uuid := (select auth.uid());
begin
  if me is null then raise exception 'Sign in first'; end if;
  if p_status not in ('confirmed','refused') then raise exception 'bad status'; end if;
  select * into e from public.ledger_entries where id = p_entry for update;
  if not found or e.author = me or not public.ledger_member(e.link_id) then raise exception 'Not allowed'; end if;
  if e.status <> 'pending' then raise exception 'Already decided'; end if;
  update public.ledger_entries set status = p_status, decided_at = now() where id = p_entry;
end $$;
revoke execute on function public.ledger_decide(uuid, text) from anon;

create or replace function public.ledger_unlink(p_link uuid) returns void
language sql security definer set search_path = '' as $$
  update public.ledger_links set status = 'unlinked'
  where id = p_link and (select auth.uid()) in (a_user, b_user)
$$;
revoke execute on function public.ledger_unlink(uuid) from anon;

-- push reminders + server-only settings (applied 2026-12-03)
create table if not exists public.push_subs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  sub jsonb not null,
  created_at timestamptz not null default now()
);
alter table public.push_subs enable row level security;
drop policy if exists "push_subs: own" on public.push_subs;
create policy "push_subs: own" on public.push_subs for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create table if not exists public.app_secrets (name text primary key, value text not null);
alter table public.app_secrets enable row level security;   -- no policies: service role only
revoke all on public.app_secrets from anon, authenticated;
-- cron (daily 09:00 IST) calls push-dues with the secret stored in app_secrets:
-- select cron.schedule('atlas-push-dues','30 3 * * *', $$select net.http_post(url:='https://<project>.supabase.co/functions/v1/push-dues', headers:=jsonb_build_object('x-cron-secret',(select value from public.app_secrets where name='cron_secret')))$$);
