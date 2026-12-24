-- Phase 92 — Missbrauch begrenzen
--
-- 1. Sammlung: data und public_data je höchstens 3 MB (Textform). Größere Schreibvorgänge
--    beantwortet PostgREST mit HTTP 413 (sqlstate PT413).
-- 2. Ältere Stände: je Sammlung höchstens 40 MB belegter Speicher. Darüber fallen zuerst
--    die ältesten Zwischenstände weg, danach die ältesten Tagesstände. Der jüngste Stand
--    bleibt immer. Sonst gelten die Regeln aus Phase 90 unverändert.
-- 3. Vorschläge: Längengrenzen und Mengengrenzen je Konto. Über der Mengengrenze lautet
--    das Ergebnis 'rate_limited'.
-- 4. Gesperrte Vorschläge bleiben gesperrt ('already_blocked'). Bisher setzte erneutes
--    Einreichen sie auf 'pending' zurück, auch über den Queue-Import.
--
-- Werte und Begründung: docs/security.md, Abschnitt „Grenzen gegen Missbrauch".
-- Die Rechte (EXECUTE) der ersetzten Funktionen bleiben bei create or replace erhalten.
-- Nachmessen:
--   select has_function_privilege('anon', 'public.submit_release_intake_candidate(text,text,integer,text,text,boolean)', 'execute'),
--          has_function_privilege('anon', 'public.submit_manga_catalog_candidate(text,text,integer,text,text,date,text,text,text,jsonb)', 'execute'),
--          has_function_privilege('authenticated', 'public.import_pending_queue_candidate(text,text,text,integer,text,text,date,jsonb)', 'execute');
--   -> alles false

begin;

-- ── 1. Größe der Sammlung ────────────────────────────────────────────────────
create or replace function public.collections_check_size()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  max_bytes constant int := 3 * 1024 * 1024;
begin
  if octet_length(new.data::text) > max_bytes or octet_length(new.public_data::text) > max_bytes then
    raise sqlstate 'PT413' using message = 'collection_too_large';
  end if;
  return new;
end;
$$;

revoke execute on function public.collections_check_size() from public, anon, authenticated, service_role;

create or replace trigger collections_check_size
  before insert or update of data, public_data on public.collections
  for each row
  execute function public.collections_check_size();

-- ── 2. Speicher der älteren Stände ───────────────────────────────────────────
create or replace function public.collections_keep_version()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  max_stored_bytes constant bigint := 40 * 1024 * 1024;
begin
  insert into public.collection_versions (collection_id, saved_at, data)
  values (old.id, old.updated_at, old.data);

  delete from public.collection_versions as v
  using (
    select w.id, w.wanted,
           sum(w.bytes) filter (where w.wanted)
             over (order by w.is_last_of_day desc, w.id desc) as used_bytes
    from (
      select k.id, k.bytes, k.is_last_of_day,
             (k.is_recent and k.recent_rank <= 200)
               or (k.is_last_of_day and k.day_rank <= 90) as wanted
      from (
        select r.id, r.bytes,
               row_number() over (order by r.id desc) as recent_rank,
               r.replaced_at > now() - interval '48 hours' as is_recent,
               r.is_last_of_day,
               count(*) filter (where r.is_last_of_day) over (order by r.id desc) as day_rank
        from (
          select x.id, x.replaced_at,
                 pg_column_size(x.data) as bytes, -- komprimiert, wie gespeichert
                 row_number() over (
                   partition by (x.saved_at at time zone 'Europe/Berlin')::date
                   order by x.id desc
                 ) = 1 as is_last_of_day
          from public.collection_versions as x
          where x.collection_id = old.id
        ) as r
      ) as k
    ) as w
  ) as d
  where v.id = d.id
    and (not d.wanted or d.used_bytes > max_stored_bytes);

  return null;
end;
$$;

-- ── 3. und 4. Vorschläge ─────────────────────────────────────────────────────
create index if not exists release_intake_candidates_submitter_idx
  on public.release_intake_candidates (submitted_by_hash);
create index if not exists manga_catalog_candidates_submitter_idx
  on public.manga_catalog_candidates (submitted_by_hash);

create or replace function public.submit_release_intake_candidate(
  p_series_title text, p_publisher text, p_volume_number integer,
  p_source_url text default null, p_notes text default null, p_enabled boolean default true)
returns text
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid             uuid;
  v_owner_valid     boolean := false;
  v_candidate_key   text;
  v_existing_status text;
  v_norm_title      text;
  v_norm_pub        text;
  v_submitted_hash  text;
  max_new_per_day   constant int := 50;
  max_open          constant int := 200;
begin
  if p_series_title is null or trim(p_series_title) = '' then return 'blocked'; end if;
  if p_publisher    is null or trim(p_publisher)    = '' then return 'blocked'; end if;
  if p_volume_number is null or p_volume_number < 1      then return 'blocked'; end if;
  if p_source_url is not null and p_source_url !~ '^https://' then return 'blocked'; end if;
  if length(p_series_title) > 200 or length(p_publisher) > 100 or p_volume_number > 1000
    or length(p_source_url) > 500 or length(p_notes) > 500 then return 'blocked'; end if;

  -- Owner identity via the Supabase session (auth.uid() = collections.user_id).
  v_uid := auth.uid();
  if v_uid is null then return 'blocked'; end if;
  select exists(select 1 from public.collections c where c.user_id = v_uid limit 1) into v_owner_valid;
  if not v_owner_valid then return 'blocked'; end if;

  v_norm_title := lower(p_series_title);
  v_norm_title := replace(replace(replace(replace(v_norm_title,'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss');
  v_norm_title := regexp_replace(v_norm_title, '[^a-z0-9[:space:]]', ' ', 'g');
  v_norm_title := trim(regexp_replace(v_norm_title, '[[:space:]]+', ' ', 'g'));

  v_norm_pub := lower(p_publisher);
  v_norm_pub := replace(replace(replace(replace(v_norm_pub,'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss');
  v_norm_pub := replace(replace(replace(v_norm_pub,'!',''),'.',''),',','');
  v_norm_pub := trim(regexp_replace(v_norm_pub, '[[:space:]]+', ' ', 'g'));

  v_candidate_key := v_norm_title || '|' || v_norm_pub || '|' || p_volume_number::text;
  v_submitted_hash := md5(v_uid::text);

  select status into v_existing_status
  from public.release_intake_candidates where candidate_key = v_candidate_key limit 1;

  if v_existing_status in ('adopted','blocked','duplicate') then return 'already_' || v_existing_status; end if;

  if v_existing_status is null then
    -- Gleichzeitige Aufrufe desselben Kontos nacheinander zählen.
    perform pg_advisory_xact_lock(hashtextextended(v_submitted_hash, 92));
    if (select count(*) filter (where c.first_seen_at > now() - interval '24 hours') >= max_new_per_day
            or count(*) filter (where c.status in ('pending')) >= max_open
        from public.release_intake_candidates as c
        where c.submitted_by_hash = v_submitted_hash) then
      return 'rate_limited';
    end if;

    insert into public.release_intake_candidates (
      candidate_key, series_title, publisher, volume_number,
      source_url, notes, enabled, status, submitted_by_hash,
      first_seen_at, last_seen_at, seen_count
    ) values (
      v_candidate_key, p_series_title, p_publisher, p_volume_number,
      p_source_url, p_notes, coalesce(p_enabled, true), 'pending',
      v_submitted_hash, now(), now(), 1
    );
    return 'submitted';
  else
    update public.release_intake_candidates
    set last_seen_at = now(), seen_count = seen_count + 1, updated_at = now(),
        source_url = coalesce(source_url, p_source_url),
        notes = coalesce(notes, p_notes)
    where candidate_key = v_candidate_key;
    return 'updated';
  end if;
end;
$function$;

create or replace function public.submit_manga_catalog_candidate(
  p_series_title text, p_publisher text, p_volume_number integer,
  p_source_url text default null, p_source_key text default null, p_release_date date default null,
  p_isbn13 text default null, p_cover_url text default null, p_origin text default 'browser',
  p_metadata jsonb default '{}'::jsonb)
returns text
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_uid            uuid;
  v_owner_valid    boolean := false;
  v_candidate_key  text;
  v_norm_title     text;
  v_norm_pub       text;
  v_submitted_hash text;
  v_source_id      uuid := null;
  v_existing_id    uuid;
  v_existing_stat  text;
  max_new_per_day  constant int := 500;
  max_open         constant int := 2000;
begin
  if p_series_title  is null or trim(p_series_title)  = '' then return 'blocked'; end if;
  if p_publisher     is null or trim(p_publisher)     = '' then return 'blocked'; end if;
  if p_volume_number is null or p_volume_number < 0       then return 'blocked'; end if;
  if p_source_url is not null and p_source_url !~ '^https://' then return 'blocked'; end if;
  if p_cover_url  is not null and p_cover_url  !~ '^https://' then return 'blocked'; end if;
  if p_isbn13     is not null and p_isbn13     !~ '^[0-9Xx]{10,13}$' then return 'blocked'; end if;
  if length(p_series_title) > 200 or length(p_publisher) > 100 or p_volume_number > 1000
    or length(p_source_url) > 500 or length(p_cover_url) > 500
    or octet_length(p_metadata::text) > 2000 then return 'blocked'; end if;
  if p_origin not in ('browser','pending-queue','coverage-gap','watchlist','provider','manual','intake')
    then return 'blocked'; end if;

  v_uid := auth.uid();
  if v_uid is null then return 'blocked'; end if;
  select exists(select 1 from public.collections c where c.user_id = v_uid limit 1) into v_owner_valid;
  if not v_owner_valid then return 'blocked'; end if;

  v_norm_title := lower(p_series_title);
  v_norm_title := replace(replace(replace(replace(v_norm_title,'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss');
  v_norm_title := regexp_replace(v_norm_title, '[^a-z0-9[:space:]]', ' ', 'g');
  v_norm_title := trim(regexp_replace(v_norm_title, '[[:space:]]+', ' ', 'g'));

  v_norm_pub := lower(p_publisher);
  v_norm_pub := replace(replace(replace(replace(v_norm_pub,'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss');
  v_norm_pub := replace(replace(replace(v_norm_pub,'!',''),'.',''),',','');
  v_norm_pub := trim(regexp_replace(v_norm_pub, '[[:space:]]+', ' ', 'g'));

  v_candidate_key := v_norm_title || '|' || v_norm_pub || '|' || p_volume_number::text;

  if p_source_key is not null then
    select id into v_source_id from public.manga_catalog_sources
    where source_key = p_source_key and enabled = true limit 1;
    if v_source_id is null then return 'blocked'; end if;
  end if;

  v_submitted_hash := md5(v_uid::text);

  if exists(
    select 1 from public.manga_catalog_entries e
    where e.normalized_series_title = v_norm_title
      and coalesce(e.normalized_publisher,'') = v_norm_pub
      and e.volume_number = p_volume_number and e.verified = true
  ) then return 'already_verified'; end if;

  select id, status into v_existing_id, v_existing_stat
  from public.manga_catalog_candidates where candidate_key = v_candidate_key limit 1;

  if v_existing_id is null then
    -- Gleichzeitige Aufrufe desselben Kontos nacheinander zählen.
    perform pg_advisory_xact_lock(hashtextextended(v_submitted_hash, 92));
    if (select count(*) filter (where c.first_seen_at > now() - interval '24 hours') >= max_new_per_day
            or count(*) filter (where c.status in ('pending','reviewing')) >= max_open
        from public.manga_catalog_candidates as c
        where c.submitted_by_hash = v_submitted_hash) then
      return 'rate_limited';
    end if;

    insert into public.manga_catalog_candidates (
      candidate_key, source_id, origin, series_title, normalized_series_title,
      publisher, normalized_publisher, volume_number, release_date, isbn13, cover_url, source_url,
      status, submitted_by_hash, metadata, first_seen_at, last_seen_at, seen_count
    ) values (
      v_candidate_key, v_source_id, p_origin, p_series_title, v_norm_title,
      p_publisher, v_norm_pub, p_volume_number, p_release_date, p_isbn13, p_cover_url, p_source_url,
      'pending', v_submitted_hash, coalesce(p_metadata, '{}'::jsonb), now(), now(), 1
    );
    insert into public.manga_catalog_audit_log (actor_role, actor_hash, action, entity_table, reason, diff)
    values ('intake', v_submitted_hash, 'create-candidate', 'manga_catalog_candidates', 'browser-intake',
      jsonb_build_object('candidate_key', v_candidate_key, 'origin', p_origin, 'source_key', p_source_key));
    return 'submitted';
  else
    if v_existing_stat in ('verified','rejected','blocked') then return 'already_' || v_existing_stat; end if;
    -- Protokolliert wird nur, wenn Angaben dazukommen. Sonst könnte wiederholtes
    -- Senden desselben Vorschlags das Protokoll unbegrenzt füllen.
    update public.manga_catalog_candidates
       set source_url = coalesce(source_url, p_source_url), cover_url = coalesce(cover_url, p_cover_url),
           release_date = coalesce(release_date, p_release_date), isbn13 = coalesce(isbn13, p_isbn13)
     where id = v_existing_id
       and ((source_url is null and p_source_url is not null) or (cover_url is null and p_cover_url is not null)
         or (release_date is null and p_release_date is not null) or (isbn13 is null and p_isbn13 is not null));
    if found then
      insert into public.manga_catalog_audit_log (actor_role, actor_hash, action, entity_table, entity_id, reason, diff)
      values ('intake', v_submitted_hash, 'touch-candidate', 'manga_catalog_candidates', v_existing_id, 'browser-intake-revisit',
        jsonb_build_object('candidate_key', v_candidate_key, 'prev_status', v_existing_stat));
    end if;
    update public.manga_catalog_candidates
       set last_seen_at = now(), seen_count = seen_count + 1
     where id = v_existing_id;
    return 'updated';
  end if;
end;
$function$;

create or replace function public.import_pending_queue_candidate(
  p_queue_key     text,
  p_series_title  text,
  p_publisher     text,
  p_volume_number integer,
  p_source_url    text  default null,
  p_source_key    text  default null,
  p_release_date  date  default null,
  p_metadata      jsonb default '{}'::jsonb
)
returns text
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_candidate_key  text;
  v_norm_title     text;
  v_norm_pub       text;
  v_source_id      uuid := null;
  v_existing_id    uuid;
  v_existing_stat  text;
  v_meta           jsonb;
begin
  -- 1. Input validation -----------------------------------------------------
  if p_queue_key     is null or trim(p_queue_key)     = '' then return 'blocked'; end if;
  if p_series_title  is null or trim(p_series_title)  = '' then return 'blocked'; end if;
  if p_publisher     is null or trim(p_publisher)     = '' then return 'blocked'; end if;
  if p_volume_number is null or p_volume_number < 0       then return 'blocked'; end if;
  if p_source_url is not null and p_source_url !~ '^https://' then return 'blocked'; end if;

  -- 2. Normalisierung (identisch zu Phase 39b) ------------------------------
  v_norm_title := lower(p_series_title);
  v_norm_title := replace(replace(replace(replace(
    v_norm_title, 'ä','ae'), 'ö','oe'), 'ü','ue'), 'ß','ss');
  v_norm_title := regexp_replace(v_norm_title, '[^a-z0-9[:space:]]', ' ', 'g');
  v_norm_title := trim(regexp_replace(v_norm_title, '[[:space:]]+', ' ', 'g'));

  v_norm_pub := lower(p_publisher);
  v_norm_pub := replace(replace(replace(replace(
    v_norm_pub, 'ä','ae'), 'ö','oe'), 'ü','ue'), 'ß','ss');
  v_norm_pub := replace(replace(replace(v_norm_pub, '!',''), '.',''), ',','');
  v_norm_pub := trim(regexp_replace(v_norm_pub, '[[:space:]]+', ' ', 'g'));

  v_candidate_key := v_norm_title || '|' || v_norm_pub || '|' || p_volume_number::text;

  -- 3. Source-Key -> source_id (nur enabled) --------------------------------
  if p_source_key is not null then
    select id into v_source_id
    from public.manga_catalog_sources
    where source_key = p_source_key and enabled = true
    limit 1;
    -- ungueltige source wird tolerant ignoriert (queue-Import laeuft trotzdem)
  end if;

  v_meta := coalesce(p_metadata, '{}'::jsonb)
            || jsonb_build_object(
                 'queue_key',     p_queue_key,
                 'imported_from', 'release-source-review-queue.json'
               );

  -- 4. Bereits in entries verifiziert? --------------------------------------
  if exists(
    select 1 from public.manga_catalog_entries e
    where e.normalized_series_title = v_norm_title
      and coalesce(e.normalized_publisher,'') = v_norm_pub
      and e.volume_number = p_volume_number
      and e.verified = true
  ) then
    return 'already_verified';
  end if;

  -- 5. Upsert in candidates ------------------------------------------------
  select id, status into v_existing_id, v_existing_stat
  from public.manga_catalog_candidates
  where candidate_key = v_candidate_key
  limit 1;

  if v_existing_id is null then
    insert into public.manga_catalog_candidates (
      candidate_key, source_id, origin,
      series_title, normalized_series_title,
      publisher,    normalized_publisher,
      volume_number, release_date, source_url,
      status, submitted_by_hash, metadata,
      first_seen_at, last_seen_at, seen_count
    ) values (
      v_candidate_key, v_source_id, 'pending-queue',
      p_series_title, v_norm_title,
      p_publisher,    v_norm_pub,
      p_volume_number, p_release_date, p_source_url,
      'pending', 'queue-import', v_meta,
      now(), now(), 1
    );

    insert into public.manga_catalog_audit_log
      (actor_role, actor_hash, action, entity_table, reason, diff)
    values
      ('system', 'queue-import', 'import-pending-queue',
       'manga_catalog_candidates', 'phase39e-sync',
       jsonb_build_object(
         'candidate_key', v_candidate_key,
         'queue_key',     p_queue_key,
         'source_key',    p_source_key
       ));

    return 'submitted';
  else
    if v_existing_stat in ('verified','rejected','blocked') then
      return 'already_' || v_existing_stat;
    end if;

    update public.manga_catalog_candidates
       set last_seen_at = now(),
           seen_count   = seen_count + 1,
           source_url   = coalesce(source_url,   p_source_url),
           release_date = coalesce(release_date, p_release_date),
           metadata     = metadata || v_meta
     where id = v_existing_id;

    insert into public.manga_catalog_audit_log
      (actor_role, actor_hash, action, entity_table, entity_id, reason, diff)
    values
      ('system', 'queue-import', 'touch-pending-queue',
       'manga_catalog_candidates', v_existing_id, 'phase39e-sync-revisit',
       jsonb_build_object(
         'candidate_key', v_candidate_key,
         'queue_key',     p_queue_key,
         'prev_status',   v_existing_stat
       ));

    return 'updated';
  end if;
end;
$function$;

commit;
