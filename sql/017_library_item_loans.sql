-- Library Tracker: librarians lend kits and materials to students and take them back. Apply after 013, 014 and 015
-- (016 is independent: this file neither needs nor changes it). The migration runner supplies the transaction. Safe to
-- run twice. Additive: no existing function, policy or row changes; public.library_item_moves of 015 gets one foreign key.
--
-- Table (public, school_id = the Ledger school):
--   library_item_loans   qty pieces of one item for one student. returned_qty came back, lost_qty never will; what is
--                        still out is qty - returned_qty - lost_qty. Open while closed_at is null. An item that is not
--                        returnable (glue, paper) is handed out: due_at is null and the loan is closed from the start.
--                        lost_note collects the notes written when pieces were lost or broken.
--                        request_id is the page's own id for one press of the button, unique per school.
--   library_item_moves.loan_id (015) now has to be a loan of the same school.
--
-- Who can do what:
--   Librarians and admins (public.has_library_access() of 013): read the table through RLS; lend and take back only
--     with the two functions below. Nobody writes the table directly.
--   service_role: reads the table, changes nothing. Everyone else: nothing.
--
-- Functions, SECURITY DEFINER with search_path '' (like 015). Execute: revoked from public, anon, technikh_sso_runtime
-- and service_role; granted to authenticated. Without public.has_library_access(): 42501.
--   Bad number, date or note: 22023. Everything else is a message for the librarian (P0001). An unknown id and another
--   school's id give the same message. Nothing changes after a refusal.
--   Locks: always the item row first, then the loan row. So two people at once wait for each other, never deadlock.
--
-- public.library_issue_item(p_item uuid, p_student uuid, p_qty int, p_due_at timestamptz default null,
--                           p_note text default null, p_request uuid default null) returns jsonb
--   Lends p_qty (1 to 1000, never more than on_hand) of an active item to an active student. on_hand goes down and one
--   history row is written (reason issue).
--   p_due_at: must be in the future; empty means 14 days from now. Ignored for an item that is not returnable.
--   p_note: optional, at most 300 characters; empty counts as no note. Saved on the loan and in the history.
--   p_request: the same id again with the same item, student and quantity gives the first answer, with on_hand as it is
--     now, and changes nothing, also when the item, the student or the loan has changed since. With another item, student
--     or quantity it is refused.
--   Returns {loan_id, item_id, on_hand, qty, due_at, closed}.
--
-- public.library_return_item(p_loan uuid, p_left int, p_returned int, p_lost int default 0,
--                            p_note text default null) returns jsonb
--   p_left is how many the screen showed as still out. If that is no longer true the call is refused, so the same
--   return sent twice counts once.
--   p_returned and p_lost: 0 or more, together 1 to p_left. Only the returned ones go back into on_hand, with one
--   history row (reason return). Lost ones only count on the loan. When nothing is out any more the loan is closed.
--   p_note: as above. Saved in the history row when something came back, and added to the loan's lost_note when
--   something was lost.
--   Also works for an archived item and for a student who has left. on_hand may not go above 100000.
--   Returns {loan_id, item_id, on_hand, left, closed}.

do $$
begin
  if to_regprocedure('public.has_library_access(uuid)') is null
     or to_regprocedure('student_sso_private.library_touch()') is null then
    raise exception 'Apply 013_library_books_loans.sql before 017.';
  end if;
  if to_regprocedure('public.library_find_students(text,int)') is null
     or to_regprocedure('public.library_get_students(uuid[])') is null then
    raise exception 'Apply 014_library_find_students.sql before 017.';
  end if;
  if to_regclass('public.library_items') is null or to_regclass('public.library_item_moves') is null then
    raise exception 'Apply 015_library_items.sql before 017.';
  end if;
end $$;

-- Loans keep their history, so an item or a student with loans cannot be deleted.
create table if not exists public.library_item_loans (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null,
  item_id uuid not null,
  student_id uuid not null,
  qty integer not null check (qty between 1 and 1000),
  returned_qty integer not null default 0 check (returned_qty>=0),
  lost_qty integer not null default 0 check (lost_qty>=0),
  issued_at timestamptz not null default now(),
  due_at timestamptz,
  closed_at timestamptz,
  note text check (note is null or length(note)<=300),
  lost_note text check (lost_note is null or length(lost_note)<=2000),
  request_id uuid,
  issued_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (returned_qty+lost_qty<=qty),
  unique (school_id,id),
  foreign key (school_id,item_id) references public.library_items(school_id,id) on delete restrict,
  foreign key (school_id,student_id) references public.students(school_id,id) on delete restrict
);
create unique index if not exists library_item_loans_request on public.library_item_loans(school_id,request_id) where request_id is not null;
create index if not exists library_item_loans_open on public.library_item_loans(school_id,due_at) where closed_at is null;
create index if not exists library_item_loans_item on public.library_item_loans(school_id,item_id,issued_at desc);
create index if not exists library_item_loans_student on public.library_item_loans(school_id,student_id,issued_at desc);

do $$
begin
  if not exists(select 1 from pg_catalog.pg_constraint
      where conrelid='public.library_item_moves'::regclass and conname='library_item_moves_loan') then
    alter table public.library_item_moves add constraint library_item_moves_loan
      foreign key (school_id,loan_id) references public.library_item_loans(school_id,id) on delete restrict;
  end if;
end $$;

drop trigger if exists library_item_loans_touch on public.library_item_loans;
create trigger library_item_loans_touch before update on public.library_item_loans
  for each row execute function student_sso_private.library_touch();

-- Revoking a table right also takes back the same right on its columns, so a second run starts clean.
alter table public.library_item_loans enable row level security;
revoke all on public.library_item_loans from public,anon,authenticated,technikh_sso_runtime;
grant select on public.library_item_loans to authenticated;
do $$
begin
  if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
    revoke all on public.library_item_loans from service_role;
    grant select on public.library_item_loans to service_role;
  end if;
end $$;
drop policy if exists library_read on public.library_item_loans;
create policy library_read on public.library_item_loans for select to authenticated
  using (public.has_library_access(school_id));

create or replace function public.library_issue_item(p_item uuid,p_student uuid,p_qty int,p_due_at timestamptz default null,
  p_note text default null,p_request uuid default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_school uuid:=public.ledger_school_id();v_note text:=nullif(btrim(p_note),'');
  v_item public.library_items;v_loan public.library_item_loans;v_status text;v_due timestamptz;v_new integer;
  used constant text:='This request was already used for another loan. Look at the loans and try again.';
begin
  if not public.has_library_access(v_school) then raise exception 'Library access required.' using errcode='42501';end if;
  if p_qty is null then raise exception 'Enter a number.' using errcode='22023';end if;
  if p_qty<1 then raise exception 'Enter 1 or more.' using errcode='22023';end if;
  if p_qty>1000 then raise exception 'Enter 1000 or less.' using errcode='22023';end if;
  if length(v_note)>300 then raise exception 'Keep the note to 300 characters or less.' using errcode='22023';end if;

  -- The lock comes first: a second call for this item waits here, then sees the new stock and the first call's loan.
  select * into v_item from public.library_items x where x.id=p_item and x.school_id=v_school for update;
  if not found then raise exception 'Item not found.';end if;

  -- Before every check that can change with time, so that a repeated request still gets its answer.
  if p_request is not null then
    select * into v_loan from public.library_item_loans l where l.school_id=v_school and l.request_id=p_request;
    if found then
      if v_loan.item_id<>v_item.id or v_loan.student_id is distinct from p_student or v_loan.qty<>p_qty then
        raise exception '%',used;
      end if;
      -- Only a loan without a due date was closed from the start.
      return jsonb_build_object('loan_id',v_loan.id,'item_id',v_item.id,'on_hand',v_item.on_hand,'qty',v_loan.qty,
        'due_at',v_loan.due_at,'closed',v_loan.due_at is null);
    end if;
  end if;

  if v_item.status<>'active' then raise exception 'This item is archived. Make it active again to lend it.';end if;
  select s.status into v_status from public.students s where s.id=p_student and s.school_id=v_school;
  if not found then raise exception 'Student not found.';end if;
  if v_status is distinct from 'active' then raise exception 'This student is not active. You cannot lend to them.';end if;
  if v_item.returnable then
    v_due:=coalesce(p_due_at,now()+interval '14 days');
    if v_due<=now() or not isfinite(v_due) then
      raise exception 'Choose a return date in the future.' using errcode='22023';
    end if;
  end if;
  v_new:=v_item.on_hand-p_qty;
  if v_new<0 then raise exception 'Only % in stock. You cannot lend %.',v_item.on_hand,p_qty;end if;

  -- The same request for another item does not wait at the lock above. It waits here and then finds the id taken.
  insert into public.library_item_loans(school_id,item_id,student_id,qty,due_at,closed_at,note,request_id,issued_by)
    values(v_school,v_item.id,p_student,p_qty,v_due,case when v_item.returnable then null else now() end,v_note,p_request,auth.uid())
    on conflict (school_id,request_id) where request_id is not null do nothing returning * into v_loan;
  if not found then raise exception '%',used;end if;
  update public.library_items x set on_hand=v_new where x.id=v_item.id;
  insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason,note,loan_id,student_id,actor_id)
    values(v_school,v_item.id,-p_qty,v_new,'issue',v_note,v_loan.id,p_student,auth.uid());
  return jsonb_build_object('loan_id',v_loan.id,'item_id',v_item.id,'on_hand',v_new,'qty',v_loan.qty,
    'due_at',v_loan.due_at,'closed',v_loan.closed_at is not null);
end $$;

create or replace function public.library_return_item(p_loan uuid,p_left int,p_returned int,p_lost int default 0,p_note text default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_school uuid:=public.ledger_school_id();v_note text:=nullif(btrim(p_note),'');
  v_item public.library_items;v_loan public.library_item_loans;v_item_id uuid;v_left integer;v_new integer;
begin
  if not public.has_library_access(v_school) then raise exception 'Library access required.' using errcode='42501';end if;
  if p_left is null or p_returned is null or p_lost is null then raise exception 'Enter a number.' using errcode='22023';end if;
  if p_left<0 or p_returned<0 or p_lost<0 then raise exception 'Enter 0 or more.' using errcode='22023';end if;
  -- Also keeps the sums below far away from the integer limit.
  if p_left>1000 or p_returned>1000 or p_lost>1000 then raise exception 'Enter 1000 or less.' using errcode='22023';end if;
  if p_returned+p_lost<1 then raise exception 'Enter how many came back or are lost.' using errcode='22023';end if;
  if length(v_note)>300 then raise exception 'Keep the note to 300 characters or less.' using errcode='22023';end if;

  -- The item of a loan never changes, so it can be read before the locks: first the item row, then the loan row.
  select l.item_id into v_item_id from public.library_item_loans l where l.id=p_loan and l.school_id=v_school;
  if not found then raise exception 'Loan not found.';end if;
  select * into strict v_item from public.library_items x where x.id=v_item_id and x.school_id=v_school for update;
  select * into strict v_loan from public.library_item_loans l where l.id=p_loan and l.school_id=v_school for update;

  if v_loan.due_at is null then raise exception 'This was handed out to keep. There is nothing to bring back.';end if;
  v_left:=v_loan.qty-v_loan.returned_qty-v_loan.lost_qty;
  if v_loan.closed_at is not null or v_left<>p_left then
    raise exception 'This loan was changed meanwhile. Look at it again.';
  end if;
  if p_returned+p_lost>v_left then raise exception 'Only % still out. You cannot take back %.',v_left,p_returned+p_lost;end if;
  v_new:=v_item.on_hand+p_returned;
  if p_returned>0 and v_new>100000 then
    raise exception 'There are % in stock and the most is 100000. You cannot take back %.',v_item.on_hand,p_returned;
  end if;

  v_left:=v_left-p_returned-p_lost;
  update public.library_item_loans l set returned_qty=l.returned_qty+p_returned,lost_qty=l.lost_qty+p_lost,
    lost_note=case when p_lost>0 and v_note is not null then left(concat_ws('; ',l.lost_note,v_note),2000) else l.lost_note end,
    closed_at=case when v_left=0 then now() end where l.id=v_loan.id;
  if p_returned>0 then
    update public.library_items x set on_hand=v_new where x.id=v_item.id;
    insert into public.library_item_moves(school_id,item_id,delta,on_hand_after,reason,note,loan_id,student_id,actor_id)
      values(v_school,v_item.id,p_returned,v_new,'return',v_note,v_loan.id,v_loan.student_id,auth.uid());
  end if;
  return jsonb_build_object('loan_id',v_loan.id,'item_id',v_item.id,'on_hand',v_new,'left',v_left,'closed',v_left=0);
end $$;

do $$
declare f text;
begin
  foreach f in array array['public.library_issue_item(uuid,uuid,int,timestamptz,text,uuid)',
                           'public.library_return_item(uuid,int,int,int,text)'] loop
    execute format('revoke all on function %s from public,anon,technikh_sso_runtime',f);
    if exists(select 1 from pg_catalog.pg_roles where rolname='service_role') then
      execute format('revoke all on function %s from service_role',f);
    end if;
    execute format('grant execute on function %s to authenticated',f);
  end loop;
end $$;
notify pgrst,'reload schema';
