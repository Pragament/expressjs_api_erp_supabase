-- Library Tracker catalogue import: a school admin adds a list of books, kits and materials in one go. Apply after
-- 015 (which needs 013). The migration runner supplies the transaction. Safe to run twice. Additive: no existing
-- table, function, policy or row changes.
--
-- Everything arrives out of stock. A book becomes a library_books row without a copy; a kit or material becomes a
-- library_items row with on_hand 0 and no history row. Librarians add the stock later. Rows that are already in the
-- library, and their stock and status, are never changed. Students, copies and loans are never touched.
--
-- public.library_import_catalog(payload jsonb, dry_run boolean default true) returns jsonb
--   Caller: public.library_is_admin() of 015. Everyone else, librarians included, gets 42501.
--   SECURITY DEFINER with search_path ''. Execute: revoked from public, anon, technikh_sso_runtime and service_role;
--   granted to authenticated.
--   payload {"rows":[{"row":2,"type":"book|kit|material","name":"...","author":"","isbn":"","tags":["..."],
--                     "unit":"","class":"","subject":"","contents":"","returnable":true}]}
--     At most 5000 rows. A payload of another shape: 22023. Unknown keys (also stock, on_hand, quantity) are ignored.
--     Books use name (the title), author, isbn and tags. Kits and materials use name, unit (empty = piece), class,
--     subject, contents and returnable (empty = yes). The other keys of a row are ignored.
--     row is the line in the file. Without a usable number it is the place in the list plus 1 (line 1 = headings).
--     tags may also be one text with , or ; between the tags. returnable may also be the text true/yes or false/no.
--   Same name = equal after trimming, joining repeated spaces (tabs, line ends and non-breaking spaces count as
--   spaces) and ignoring capitals. Names and authors are saved trimmed, with single spaces.
--     Kits and materials: same kind and name, archived ones too.
--     Books with an ISBN (public.library_isbn_key of 013 is not empty): the book with that ISBN; if there is none, a
--       book with the same title and author that has no ISBN. So two ISBNs of one title are two books.
--     Books without an ISBN: any book with the same title and author. An empty author only matches an empty author.
--     An ISBN without any digit or X (such as "-") counts as no ISBN and is saved as empty.
--   Rows are handled in the order of the list. Each new row counts for the rows after it, so importing the same list
--   twice makes nothing new.
--   Bad rows (not an object, unknown type, no name, wrong kind of value, text too long) are skipped and reported, one
--   message for each row. Nothing is cut short.
--   Returns {dry_run, books_new, books_existing, kits_new, kits_existing, materials_new, materials_existing,
--     duplicates:[{row,type,name,where:"file"|"library",same_as_row}], errors:[{row,message}], errors_total}.
--     Every duplicate is counted in *_existing. same_as_row (only for "file") is the row that was new. Both lists stop
--     at 1000 entries; errors_total is the full number of bad rows.
--   dry_run=true (also when null) gives the same answer and writes nothing.
--   One import at a time per school. During a real run nobody else can add or change books and items (reading goes on),
--   so nobody adds the same book between the check and the insert.
--   Speed: Supabase stops a request after 8 seconds and a SET on the function does not change that. So the names in the
--   library are cleaned once and grouped with the rows by sorting; no row is compared with every book.

do $$
begin
  if to_regprocedure('public.library_is_admin()') is null or to_regclass('public.library_items') is null then
    raise exception 'Apply 015_library_items.sql before 016.';
  end if;
end $$;

-- One line of text: trimmed, single spaces, never null. No SET here, so that PostgreSQL can inline it.
create or replace function student_sso_private.library_clean_text(p_text text) returns text
language sql immutable as $$ select pg_catalog.btrim(pg_catalog.regexp_replace(coalesce(p_text,''),'[\s\u00a0]+',' ','g')) $$;

create or replace function public.library_import_catalog(payload jsonb,dry_run boolean default true)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_school uuid:=public.ledger_school_id();v_dry boolean:=coalesce(dry_run,true);v_rows integer;
  n jsonb:=jsonb_build_object('books_new',0,'books_existing',0,'kits_new',0,'kits_existing',0,'materials_new',0,'materials_existing',0);
  duplicates jsonb[]:='{}';errors jsonb[]:='{}';added jsonb[]:='{}';v_errors integer:=0;
  -- The row that was new, by group (see the query): any with this name, one with this name and no ISBN, this ISBN.
  new_name integer[];new_plain integer[];new_isbn integer[];
  r record;v_library boolean;v_same integer;v_count text;
begin
  if not public.library_is_admin() then raise exception 'Library admin access required.' using errcode='42501';end if;
  if jsonb_typeof(payload) is distinct from 'object' then raise exception 'The import must be a JSON object.' using errcode='22023';end if;
  if jsonb_typeof(payload->'rows') is distinct from 'array' then raise exception 'The import needs a list of rows.' using errcode='22023';end if;
  v_rows:=jsonb_array_length(payload->'rows');
  if v_rows>5000 then raise exception 'Import at most 5000 rows at a time.' using errcode='22023';end if;
  new_name:=array_fill(null::integer,array[v_rows]);new_plain:=new_name;new_isbn:=new_name;

  -- The locks come before the library is read: a second import waits here, then sees what the first one added.
  perform pg_advisory_xact_lock(hashtextextended('library-import:'||v_school::text,0));
  if not v_dry then lock table public.library_books,public.library_items in share row exclusive mode;end if;

  for r in
    with file as materialized (
      select x.ord::integer ord,x.e,x.e->>'type' kind,
        case when x.e->>'row'~'^[1-9][0-9]{0,8}$' then (x.e->>'row')::integer else x.ord::integer+1 end line,
        student_sso_private.library_clean_text(x.e->>'name') name,
        student_sso_private.library_clean_text(x.e->>'author') author,
        student_sso_private.library_clean_text(x.e->>'isbn') isbn,
        student_sso_private.library_clean_text(x.e->>'unit') unit,
        btrim(x.e->>'contents',E' \t\r\n') contents,
        case when lower(student_sso_private.library_clean_text(x.e->>'returnable')) in ('','true','yes') then true
             when lower(student_sso_private.library_clean_text(x.e->>'returnable')) in ('false','no') then false end returnable
      from jsonb_array_elements(payload->'rows') with ordinality x(e,ord)
    ), checked as materialized (
      select f.*,case
        when jsonb_typeof(f.e)<>'object' then 'This row could not be read.'
        when f.kind is null or f.kind not in ('book','kit','material') then 'Unknown type. Use book, kit or material.'
        when jsonb_typeof(f.e->'name') in ('object','array') then 'The name must be text.'
        when f.name='' then 'The name is missing.'
        when f.kind='book' then case
          when length(f.name)>500 then 'The name is too long. Use at most 500 characters.'
          when jsonb_typeof(f.e->'author') in ('object','array') then 'The author must be text.'
          when length(f.author)>300 then 'The author is too long. Use at most 300 characters.'
          when jsonb_typeof(f.e->'isbn') in ('object','array') then 'The ISBN must be text.'
          when length(f.isbn)>40 then 'The ISBN is too long. Use at most 40 characters.'
          when jsonb_typeof(f.e->'tags') not in ('array','string','null')
            or jsonb_path_exists(f.e->'tags','strict $[*] ? (@.type()=="object" || @.type()=="array")',silent=>true) then 'The tags must be a list of words.'
          end
        when length(f.name)>200 then 'The name is too long. Use at most 200 characters.'
        when jsonb_typeof(f.e->'unit') in ('object','array') then 'The unit must be text.'
        when length(f.unit)>30 then 'The unit is too long. Use at most 30 characters.'
        when jsonb_typeof(f.e->'class') in ('object','array') then 'The class must be text.'
        when jsonb_typeof(f.e->'subject') in ('object','array') then 'The subject must be text.'
        when jsonb_typeof(f.e->'contents') in ('object','array') then 'The contents must be text.'
        when length(f.contents)>2000 then 'The contents are too long. Use at most 2000 characters.'
        when f.returnable is null then 'Returnable must be yes or no.'
        end message
      from file f
    ), keys as (
      -- ord is null for what is in the library. md5 keeps long names short; a cleaned name has no line end in it.
      select null::integer ord,md5(lower('book'||E'\n'||student_sso_private.library_clean_text(b.title)||E'\n'||student_sso_private.library_clean_text(b.author))) name_key,
        public.library_isbn_key(b.isbn) isbn_key
      from public.library_books b where b.school_id=v_school
      union all
      select null,md5(lower(i.kind||E'\n'||student_sso_private.library_clean_text(i.name)||E'\n')),''
      from public.library_items i where i.school_id=v_school
      union all
      select c.ord,md5(lower(c.kind||E'\n'||c.name||E'\n'||case when c.kind='book' then c.author else '' end)),
        case when c.kind='book' then public.library_isbn_key(c.isbn) else '' end
      from checked c where c.message is null
    ), grouped as (
      -- A group is known by its first row in the file.
      select k.ord,k.isbn_key,
        min(k.ord) over same_name name_group,
        bool_or(k.ord is null) over same_name library_name,
        bool_or(k.ord is null and k.isbn_key='') over same_name library_plain,
        min(k.ord) over same_isbn isbn_group,
        bool_or(k.ord is null) over same_isbn library_isbn
      from keys k window same_name as (partition by k.name_key),same_isbn as (partition by k.isbn_key)
    )
    select c.*,g.isbn_key,g.name_group,g.library_name,g.library_plain,g.isbn_group,g.library_isbn
    from checked c left join (select * from grouped where ord is not null) g on g.ord=c.ord
    order by c.ord
  loop
    if r.message is not null then
      v_errors:=v_errors+1;
      if v_errors<=1000 then errors:=errors||jsonb_build_object('row',r.line,'message',r.message);end if;
      continue;
    end if;

    v_library:=false;v_same:=null;
    if r.isbn_key='' then
      v_library:=r.library_name;v_same:=new_name[r.name_group];
    elsif r.library_isbn then v_library:=true;
    elsif new_isbn[r.isbn_group] is not null then v_same:=new_isbn[r.isbn_group];
    else
      v_library:=r.library_plain;v_same:=new_plain[r.name_group];
    end if;

    v_count:=r.kind||'s'||case when v_library or v_same is not null then '_existing' else '_new' end;
    n:=jsonb_set(n,array[v_count],to_jsonb((n->>v_count)::integer+1));
    if v_library or v_same is not null then
      if cardinality(duplicates)<1000 then
        duplicates:=duplicates||(jsonb_build_object('row',r.line,'type',r.kind,'name',r.name,'where',case when v_library then 'library' else 'file' end)
          ||case when v_library then '{}'::jsonb else jsonb_build_object('same_as_row',v_same) end);
      end if;
      continue;
    end if;

    if new_name[r.name_group] is null then new_name[r.name_group]:=r.line;end if;
    if r.isbn_key='' then new_plain[r.name_group]:=r.line;else new_isbn[r.isbn_group]:=r.line;end if;
    if not v_dry then added:=added||to_jsonb(r);end if;
  end loop;

  -- One insert for each table: 5000 single inserts take several times as long.
  insert into public.library_books(school_id,title,author,isbn,tags)
    select v_school,a.x->>'name',nullif(a.x->>'author',''),case when a.x->>'isbn_key'<>'' then a.x->>'isbn' end,
      case jsonb_typeof(a.x->'e'->'tags')
        when 'array' then array(select student_sso_private.library_clean_text(t) from jsonb_array_elements_text(a.x->'e'->'tags') t where student_sso_private.library_clean_text(t)<>'')
        when 'string' then array(select student_sso_private.library_clean_text(t) from regexp_split_to_table(a.x->'e'->>'tags','[;,]') t where student_sso_private.library_clean_text(t)<>'')
        else '{}' end
    from unnest(added) with ordinality a(x,ord) where a.x->>'kind'='book' order by a.ord;
  insert into public.library_items(school_id,kind,name,unit,class_level,subject,contents,returnable)
    select v_school,a.x->>'kind',a.x->>'name',coalesce(nullif(a.x->>'unit',''),'piece'),nullif(student_sso_private.library_clean_text(a.x->'e'->>'class'),''),
      nullif(student_sso_private.library_clean_text(a.x->'e'->>'subject'),''),nullif(a.x->>'contents',''),(a.x->>'returnable')::boolean
    from unnest(added) with ordinality a(x,ord) where a.x->>'kind'<>'book' order by a.ord;
  return n||jsonb_build_object('dry_run',v_dry,'duplicates',to_jsonb(duplicates),'errors',to_jsonb(errors),'errors_total',v_errors);
end $$;

revoke all on function student_sso_private.library_clean_text(text) from public,anon,authenticated;
revoke all on function public.library_import_catalog(jsonb,boolean) from public,anon,technikh_sso_runtime;
do $$ begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
    revoke all on function public.library_import_catalog(jsonb,boolean) from service_role;
  end if;
end $$;
grant execute on function public.library_import_catalog(jsonb,boolean) to authenticated;
notify pgrst,'reload schema';
