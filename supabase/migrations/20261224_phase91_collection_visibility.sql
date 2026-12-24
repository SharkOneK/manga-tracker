-- Phase 91 — Eigene Sammlung privat stellen
--
-- Die Lese-Policy collections_select_public_projection und die View
-- collection_public_projection filtern bereits auf visibility = 'public'.
-- Es fehlte nur ein Weg, den Wert zu ändern. Die Policy collections_update_owner
-- (user_id = auth.uid()) begrenzt das Update auf die eigene Zeile; anon bekommt
-- bewusst kein Recht auf die Spalte.
-- Bestehende Werte bleiben unverändert.

alter table public.collections
  drop constraint if exists collections_visibility_check;
alter table public.collections
  add constraint collections_visibility_check check (visibility in ('public', 'private'));

grant update (visibility) on public.collections to authenticated;

-- Nachmessen:
--   select has_column_privilege('anon', 'public.collections', 'visibility', 'UPDATE');          -- false
--   select has_column_privilege('authenticated', 'public.collections', 'visibility', 'UPDATE'); -- true
