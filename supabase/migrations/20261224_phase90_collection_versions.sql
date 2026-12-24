-- Phase 90 — Ältere Stände der Sammlung aufheben
--
-- Bei jeder inhaltlichen Änderung an public.collections.data hebt ein Trigger den
-- vorherigen Stand auf. Behalten werden je Sammlung:
--   * alle Stände, die in den letzten 48 Stunden abgelöst wurden (höchstens 200),
--   * dazu der letzte Stand jedes Tages, für die 90 jüngsten Tage mit Änderungen.
-- Die Tagesstände zählen getrennt, damit viele Änderungen in kurzer Zeit sie nicht
-- verdrängen können.
--
-- Die Stände enthalten private Felder (Notizen usw.). Die Tabelle hat deshalb keine
-- Rechte für anon/authenticated; gelesen wird nur über die zwei RPCs unten, die an
-- auth.uid() hängen. Es gibt bewusst keinen RPC zum Ändern oder Löschen: das
-- Wiederherstellen ist ein normales Schreiben der App auf collections.
--
-- Nachmessen nach dem Anwenden:
--   select has_table_privilege('anon', 'public.collection_versions', 'select'),
--          has_table_privilege('authenticated', 'public.collection_versions', 'select'),
--          has_function_privilege('anon', 'public.list_my_collection_versions()', 'execute'),
--          has_function_privilege('anon', 'public.get_my_collection_version(bigint)', 'execute');
--   -> alles false

begin;

create table public.collection_versions (
  id            bigint generated always as identity primary key,
  collection_id uuid        not null references public.collections (id) on delete cascade,
  saved_at      timestamptz not null,               -- seit wann der Stand galt
  replaced_at   timestamptz not null default now(), -- wann er abgelöst wurde
  data          jsonb       not null,
  series_count  int generated always as (
    case when jsonb_typeof(data -> 'm') = 'array' then jsonb_array_length(data -> 'm') else 0 end
  ) stored
);

create index collection_versions_collection_idx
  on public.collection_versions (collection_id, id desc);

alter table public.collection_versions enable row level security;
revoke all on table public.collection_versions from public, anon, authenticated;

create or replace function public.collections_keep_version()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.collection_versions (collection_id, saved_at, data)
  values (old.id, old.updated_at, old.data);

  delete from public.collection_versions as v
  using (
    select r.id,
           row_number() over (order by r.id desc) as recent_rank,
           r.replaced_at > now() - interval '48 hours' as is_recent,
           r.is_last_of_day,
           count(*) filter (where r.is_last_of_day) over (order by r.id desc) as day_rank
    from (
      select x.id, x.replaced_at,
             row_number() over (
               partition by (x.saved_at at time zone 'Europe/Berlin')::date
               order by x.id desc
             ) = 1 as is_last_of_day
      from public.collection_versions as x
      where x.collection_id = old.id
    ) as r
  ) as k
  where v.id = k.id
    and not (k.is_recent and k.recent_rank <= 200)
    and not (k.is_last_of_day and k.day_rank <= 90);

  return null;
end;
$$;

revoke execute on function public.collections_keep_version() from public, anon, authenticated, service_role;

create trigger collections_keep_version
  after update on public.collections
  for each row
  when (old.data is distinct from new.data)
  execute function public.collections_keep_version();

create or replace function public.list_my_collection_versions()
returns table (id bigint, saved_at timestamptz, series_count int)
language sql
stable
security definer
set search_path = ''
as $$
  select v.id, v.saved_at, v.series_count
  from public.collection_versions as v
  join public.collections as c on c.id = v.collection_id
  where c.user_id = auth.uid()
  order by v.id desc
$$;

create or replace function public.get_my_collection_version(version_id bigint)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select v.data
  from public.collection_versions as v
  join public.collections as c on c.id = v.collection_id
  where v.id = version_id
    and c.user_id = auth.uid()
$$;

revoke execute on function public.list_my_collection_versions() from public, anon, service_role;
revoke execute on function public.get_my_collection_version(bigint) from public, anon, service_role;
grant execute on function public.list_my_collection_versions() to authenticated;
grant execute on function public.get_my_collection_version(bigint) to authenticated;

commit;
