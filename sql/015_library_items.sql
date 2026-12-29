-- Library Tracker kits and materials with stock (cardboard, scissors, glue, ...) on the school's own project. Apply
-- after 013 (014 is independent: this file neither needs nor changes it). The migration runner supplies the
-- transaction. Safe to run twice. Additive: no existing table, function, policy or row changes.
--
-- Tables (both in public, both with school_id = the Ledger school):
--   library_items        one kind of thing the library keeps, kind 'kit' | 'material'. on_hand is how many are in the
--                        library now; 0 = out of stock. Names are unique per school and kind, ignoring capitals and
--                        spaces at the ends. status active | archived; an archived item keeps its stock and history.
--   library_item_moves   the history of on_hand, one row per change: delta, on_hand_after, reason, note, who and when.
--                        Rows are only ever added. loan_id and student_id are for lending (a later migration).
--
-- Who can do what:
--   Librarians and admins (the people public.has_library_access() of 013 lets in: an active app_access row for this
--     school with app 'library' and role librarian/admin/super_admin, or app 'ledger' and role admin/super_admin):
--       read both tables through RLS;
--       add items, and change kind, name, unit, class_level, subject, contents, returnable and status;
--       change stock only with public.library_change_item_stock().
--     Column-level grants keep on_hand, id, school_id (after insert) and the dates out of reach, also through
--     "insert ... on conflict do update". A new item always starts with 0. Nobody has a delete grant: archive instead.
--     An upsert through the REST API writes every column it was sent, school_id too, so it is refused: the app must
--     use insert for a new item and update for an existing one.
--   service_role: reads both tables, changes nothing. (Supabase would otherwise give it every right.)
--   Everyone else (anon, technikh_sso_runtime, other signed-in users, inactive app_access rows): nothing.
--
-- Functions, all SECURITY DEFINER with search_path '' (like 013 and 014). Execute: revoked from public, anon,
-- technikh_sso_runtime and service_role; granted to authenticated.
--
-- public.library_is_admin() returns boolean
--   True for an active app_access row for this school with app 'library' or 'ledger' and role 'admin' or
--   'super_admin'. False for everyone else, librarians included. Never null.
--
-- public.library_change_item_stock(p_item uuid, p_mode text, p_qty int, p_note text default null) returns jsonb
--   Caller: anyone with public.has_library_access(). Everyone else gets 42501.
--   p_mode  'add'     p_qty more came in             (1 to 100000, history reason stock_in)
--           'remove'  p_qty broken, lost or used up  (1 to 100000, history reason damaged)
--           'set'     p_qty were counted             (0 to 100000, history reason correction)
--   p_note: optional, at most 300 characters; empty counts as no note.
--   Returns {id, on_hand}. Each change writes one history row; 'set' to the present number writes none.
--   Bad mode, number or note: 22023. An unknown item (or another school's: the same message), an archived item, and
--   stock below 0 or above 100000: a message for the librarian (P0001). Nothing changes after a refusal.
--   Two people at once: the item row is locked first, so the second change waits and starts from the first one's result.

do $$
begin
  if to_regprocedure('public.has_library_access(uuid)') is null
     or to_regprocedure('student_sso_private.library_touch()') is null then
    raise exception 'Apply 013_library_books_loans.sql before 015.';
  end if;
  if to_regprocedure('public.ledger_school_id()') is null or to_regclass('public.app_access') is null then
    raise exception '015 needs public.ledger_school_id() and public.app_access (Ledger migrations).';
  end if;
end $$;

create table if not exists public.library_items (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools(id) on delete cascade,
  kind text not null check (kind in ('kit','material')),
  name text not null check (btrim(name)<>'' and length(name)<=200),
  unit text not null default 'piece' check (btrim(unit)<>'' and length(unit)<=30),
  class_level text,
  subject text,
  contents text check (contents is null or length(contents)<=2000),
  returnable boolean not null default true,
  on_hand integer not null default 0 check (on_hand between 0 and 100000),
  status text not null default 'active' check (status in ('active','archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (school_id,id)
);
create unique index if not exists library_items_name on public.library_items(school_id,kind,lower(btrim(name)));

-- An item with history cannot be deleted. created_at is the clock, not the start of the transaction: a change that
-- waited for another one on the same item must come after it in the history.
create table if not exists public.library_item_moves (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  item_id uuid not null,
  delta integer not null check (delta<>0),
  on_hand_after integer not null check (on_hand_after>=0),
  reason text not null check (reason in ('stock_in','correction','damaged','issue','return')),
  note text check (note is null or length(note)<=300),
  loan_id uuid,
  actor_id uuid,
  student_id uuid,
  created_at timestamptz not null default clock_timestamp(),
  foreign key (school_id,item_id) references public.library_items(school_id,id) on delete restrict
);
create index if not exists library_item_moves_item on public.library_item_moves(school_id,item_id,created_at desc);

drop trigger if exists library_items_touch on public.library_items;
create trigger library_items_touch before update on public.library_items
  for each row execute function student_sso_private.library_touch();

-- Revoking a table right also takes back the same right on its columns, so a second run starts clean.
do $$ declare t text;begin
  foreach t in array array['library_items','library_item_moves'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated,technikh_sso_runtime',t);
    execute format('grant select on public.%I to authenticated',t);
    if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
      execute format('revoke all on public.%I from service_role',t);
      execute format('grant select on public.%I to service_role',t);
    end if;
  end loop;
end $$;
grant insert (school_id,kind,name,unit,class_level,subject,contents,returnable,status) on public.library_items to authenticated;
grant update (kind,name,unit,class_level,subject,contents,returnable,status) on public.library_items to authenticated;
drop policy if exists library_manage on public.library_items;
create policy library_manage on public.library_items for all to authenticated
  using (public.has_library_access(school_id)) with check (public.has_library_access(school_id));
drop policy if exists library_read on public.library_item_moves;
create policy library_read on public.library_item_moves for select to authenticated
  using (public.has_library_access(school_id));

create or replace function public.library_is_admin()
returns boolean language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null then return false;end if;
  return exists(select 1 from public.app_access a
    where a.user_id=auth.uid() and a.is_active=true and a.school_id=public.ledger_school_id()
      and a.app_name in ('library','ledger') and a.app_role in ('admin','super_admin'));
end $$;

create or replace function public.library_change_item_stock(p_item uuid,p_mode text,p_qty int,p_note text default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_school uuid:=public.ledger_school_id();v_note text:=nullif(btrim(p_note),'');
  v_item public.library_items;v_new integer;v_reason text;
begin
  if not public.has_library_access(v_school) then raise exception 'Library access required.' using errcode='42501';end if;
  if p_mode is null or p_mode not in ('add','remove','set') then
    raise exception 'Choose add, remove or set.' using errcode='22023';
  end if;
  if p_qty is null then raise exception 'Enter a number.' using errcode='22023';end if;
  if p_mode='set' and p_qty<0 then raise exception 'Enter 0 or more.' using errcode='22023';end if;
  if p_mode<>'set' and p_qty<1 then raise exception 'Enter 1 or more.' using errcode='22023';end if;
  -- Also keeps the sum below far away from the integer limit.
  if p_qty>100000 then raise exception 'Enter 100000 or less.' using errcode='22023';end if;
  if length(v_note)>300 then raise exception 'Keep the note to 300 characters or less.' using errcode='22023';end if;

  -- The lock comes before on_hand is used: a second change waits here, then reads the new number.
  select * into v_item from public.library_items x where x.id=p_item and x.school_id=v_school for update;
  if not found then raise exception 'Item not found.';end if;
  if v_item.status<>'active' then raise exception 'This item is archived. Make it active again to change its stock.';end if;
  if p_mode='add' then v_new:=v_item.on_hand+p_qty;v_reason:='stock_in';
  elsif p_mode='remove' then v_new:=v_item.on_hand-p_qty;v_reason:='damaged';
  else v_new:=p_qty;v_reason:='correction';
  end if;
  if v_new<0 then raise exception 'Only % in stock. You cannot remove %.',v_item.on_hand,p_qty;end if;
  if v_new>100000 then raise exception 'There are % in stock and the most is 100000. You cannot add %.',v_item.on_hand,p_qty;end if;
  if v_new<>v_item.on_hand then
    update public.library_items x set on_hand=v_new where x.id=v_item.id;
    insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason,note,actor_id)
      values(v_school,v_item.id,v_new-v_item.on_hand,v_new,v_reason,v_note,auth.uid());
  end if;
  return jsonb_build_object('id',v_item.id,'on_hand',v_new);
end $$;

do $$
declare f text;
begin
  foreach f in array array['public.library_is_admin()','public.library_change_item_stock(uuid,text,int,text)'] loop
    execute format('revoke all on function %s from public,anon,technikh_sso_runtime',f);
    if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
      execute format('revoke all on function %s from service_role',f);
    end if;
    execute format('grant execute on function %s to authenticated',f);
  end loop;
end $$;
notify pgrst,'reload schema';
