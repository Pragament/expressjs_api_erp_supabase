-- Class PINs, student passwords, the must-reset flag and login history. Follows 008. Additive.
-- Student functions are for anon and check everything themselves; staff use student_access_admin.
create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;

-- Class PINs have only 6 digits, so their hash is keyed with a random secret that stays in this schema.
create table if not exists student_sso_private.signin_secret (
  only_row boolean primary key default true check(only_row),
  secret text not null
);
insert into student_sso_private.signin_secret(secret) values(encode(extensions.gen_random_bytes(32),'hex')) on conflict do nothing;

create table if not exists student_sso_private.class_pins (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools(id) on delete cascade,
  academic_year text not null default '',
  class text not null,
  section text not null default '',
  pin_hash text not null,
  created_by uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid
);
create unique index if not exists class_pins_unrevoked_hash on student_sso_private.class_pins(pin_hash) where revoked_at is null;
create index if not exists class_pins_section on student_sso_private.class_pins(school_id,academic_year,class,section);

-- No row means no password yet, which counts as "must reset". New, imported and existing students
-- therefore all start flagged, without changing how the Ledger writes students.
create table if not exists student_sso_private.student_credentials (
  school_id uuid not null,
  student_id uuid not null,
  password_hash text,
  must_reset boolean not null default true,
  changed_at timestamptz,
  flagged_at timestamptz,
  flagged_by uuid,
  primary key(school_id,student_id),
  foreign key(school_id,student_id) references public.students(school_id,id) on delete cascade
);

create table if not exists student_sso_private.login_events (
  id bigint generated always as identity primary key,
  school_id uuid not null,
  student_id uuid not null,
  at timestamptz not null default clock_timestamp(),
  event text not null check(event in ('sign_in','password_change')),
  method text not null check(method in ('class_pin','password')),
  academic_year text not null default '',
  class text not null default '',
  section text not null default '',
  foreign key(school_id,student_id) references public.students(school_id,id) on delete cascade
);
create index if not exists login_events_student on student_sso_private.login_events(school_id,student_id,id desc);

alter table student_sso_private.rpc_sessions add column if not exists class_pin_id uuid references student_sso_private.class_pins(id) on delete set null;
create index if not exists rpc_sessions_class_pin on student_sso_private.rpc_sessions(class_pin_id) where class_pin_id is not null;
-- Start of the 15-minute window that failures are counted in.
alter table student_sso_private.rpc_login_attempts add column if not exists window_started timestamptz not null default now();

alter table student_sso_private.signin_secret enable row level security;
alter table student_sso_private.class_pins enable row level security;
alter table student_sso_private.student_credentials enable row level security;
alter table student_sso_private.login_events enable row level security;
revoke all on student_sso_private.signin_secret,student_sso_private.class_pins,student_sso_private.student_credentials,
  student_sso_private.login_events from public,anon,authenticated,technikh_sso_runtime;

-- Admission number + phone alone would go around the class PIN and the password.
drop function if exists public.verify_student_login(text,text);

-- Attempt counters ------------------------------------------------------------------------------
-- Keys: 'class_pin:<admission>' and 'password:<admission>' (5 tries), 'pin:<class pin id>' (100 tries).

-- Locks the admission number's row, so simultaneous tries wait and none escapes the count. False: locked.
create or replace function student_sso_private.attempts_open(p_key text) returns boolean
language plpgsql security definer set search_path='' as $$
declare v_hash text:=student_sso_private.rpc_hash(p_key);v_locked timestamptz;
begin
  delete from student_sso_private.rpc_login_attempts x where x.admission_hash in (
    select y.admission_hash from student_sso_private.rpc_login_attempts y
    where y.updated_at<clock_timestamp()-interval '1 hour' and y.admission_hash<>v_hash limit 100 for update skip locked);
  insert into student_sso_private.rpc_login_attempts(admission_hash) values(v_hash) on conflict do nothing;
  select x.locked_until into v_locked from student_sso_private.rpc_login_attempts x where x.admission_hash=v_hash for update;
  return v_locked is null or v_locked<=clock_timestamp();
end $$;

-- p_rolling: failures are forgotten 15 minutes after the last one. Otherwise 15 minutes after the first,
-- so a class that shares a PIN does not build up a lock from ordinary typing mistakes during a day.
create or replace function student_sso_private.attempts_fail(p_key text,p_max integer,p_rolling boolean) returns void
language plpgsql security definer set search_path='' as $$
declare v_hash text:=student_sso_private.rpc_hash(p_key);v_now timestamptz;v_row student_sso_private.rpc_login_attempts;
begin
  insert into student_sso_private.rpc_login_attempts(admission_hash) values(v_hash) on conflict do nothing;
  select * into v_row from student_sso_private.rpc_login_attempts x where x.admission_hash=v_hash for update;
  v_now:=clock_timestamp();
  if v_row.locked_until>v_now then return;end if;
  if v_row.locked_until is not null or (case when p_rolling then v_row.updated_at else v_row.window_started end)<v_now-interval '15 minutes' then
    v_row.failures:=0;
  end if;
  update student_sso_private.rpc_login_attempts x set failures=v_row.failures+1,updated_at=v_now,
    window_started=case when v_row.failures=0 then v_now else v_row.window_started end,
    locked_until=case when v_row.failures+1>=p_max then v_now+interval '15 minutes' end
    where x.admission_hash=v_hash;
end $$;

create or replace function student_sso_private.attempts_clear(p_key text) returns void
language sql security definer set search_path='' as $$
  delete from student_sso_private.rpc_login_attempts x where x.admission_hash=student_sso_private.rpc_hash(p_key);
$$;

-- Sections --------------------------------------------------------------------------------------
create or replace function student_sso_private.class_pin_hash(p_pin text) returns text
language sql stable security definer set search_path='' as $$
  select encode(extensions.hmac(p_pin,s.secret,'sha256'),'hex') from student_sso_private.signin_secret s
$$;

-- Active section rows (Ledger 14). A student without any uses the class and section on the student record,
-- because the simple Ledger CSV import does not create section rows; academic_year is '' for those.
create or replace function student_sso_private.student_sections(p_student public.students)
returns table(academic_year text,class text,section text) language sql stable security definer set search_path='' as $$
  with rows as (
    select e.academic_year,btrim(e.class) class,btrim(coalesce(e.section,'')) section from public.student_section_enrollments e
    where e.school_id=p_student.school_id and e.student_id=p_student.id and e.status='active')
  select * from rows
  union all
  select '',btrim(to_jsonb(p_student)->>'class'),btrim(coalesce(to_jsonb(p_student)->>'section',''))
  where not exists(select 1 from rows) and btrim(coalesce(to_jsonb(p_student)->>'class',''))<>''
$$;

create or replace function student_sso_private.in_class_pin_section(p_student public.students,p_pin student_sso_private.class_pins)
returns boolean language sql stable security definer set search_path='' as $$
  select p_student.school_id=p_pin.school_id and exists(select 1 from student_sso_private.student_sections(p_student) x
    where lower(x.class)=lower(p_pin.class) and lower(x.section)=lower(p_pin.section) and x.academic_year in ('',p_pin.academic_year))
$$;

-- Sign-in ---------------------------------------------------------------------------------------
-- p_pin_id is null for a password sign-in; its history row shows the student's latest section.
create or replace function student_sso_private.record_login(p_student public.students,p_event text,p_method text,p_pin_id uuid) returns void
language plpgsql security definer set search_path='' as $$
declare v_year text;v_class text;v_section text;
begin
  if p_pin_id is not null then
    select x.academic_year,x.class,x.section into v_year,v_class,v_section from student_sso_private.class_pins x where x.id=p_pin_id;
  else
    select x.academic_year,x.class,x.section into v_year,v_class,v_section
      from student_sso_private.student_sections(p_student) x order by x.academic_year desc,x.class,x.section limit 1;
  end if;
  insert into student_sso_private.login_events(school_id,student_id,event,method,academic_year,class,section)
    values(p_student.school_id,p_student.id,p_event,p_method,coalesce(v_year,''),coalesce(v_class,''),coalesce(v_section,''));
end $$;

create or replace function student_sso_private.open_session(p_student public.students,p_method text,p_pin_id uuid) returns text
language plpgsql security definer set search_path='' as $$
declare v_token text:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
begin
  delete from student_sso_private.rpc_sessions x where x.token_hash in (
    select y.token_hash from student_sso_private.rpc_sessions y where y.expires_at<=clock_timestamp() limit 100 for update skip locked);
  insert into student_sso_private.rpc_sessions(token_hash,school_id,student_id,credential_hash,class_pin_id,expires_at)
    values(student_sso_private.rpc_hash(v_token),p_student.school_id,p_student.id,
      student_sso_private.rpc_credential_hash(p_student),p_pin_id,clock_timestamp()+interval '8 hours');
  perform student_sso_private.record_login(p_student,'sign_in',p_method,p_pin_id);
  return v_token;
end $$;

-- Checks class PIN + admission number + phone and counts failures. status: ok, failed or locked.
-- Like every check here it returns instead of raising: raising would roll back the failure count.
create or replace function student_sso_private.check_class_pin(p_admission text,p_phone text,p_class_pin text,
  out status text,out student public.students,out pin_id uuid)
language plpgsql security definer set search_path='' as $$
declare
  v_admission text:=btrim(p_admission);
  v_key text:='class_pin:'||btrim(p_admission);
  v_pin student_sso_private.class_pins;
  v_matches public.students[];
begin
  status:='failed';
  if coalesce(v_admission,'')='' or length(v_admission)>128 then return;end if;
  if not student_sso_private.attempts_open(v_key) then status:='locked';return;end if;
  if btrim(p_class_pin) ~ '^[0-9]{6}$' then
    -- The share lock makes a PIN revoked at this moment either block this sign-in or also end its session.
    select * into v_pin from student_sso_private.class_pins x
      where x.pin_hash=student_sso_private.class_pin_hash(btrim(p_class_pin)) and x.revoked_at is null and x.expires_at>clock_timestamp()
      for share;
  end if;
  if v_pin.id is not null then
    if exists(select 1 from student_sso_private.rpc_login_attempts x
        where x.admission_hash=student_sso_private.rpc_hash('pin:'||v_pin.id) and x.locked_until>clock_timestamp()) then
      status:='locked';return;
    end if;
    select array_agg(s) into v_matches from public.students s
      where s.admission_number=v_admission and s.status='active'
        and student_sso_private.rpc_phone_matches(s.phone_e164,s.phone,p_phone)
        and student_sso_private.in_class_pin_section(s,v_pin);
  end if;
  if coalesce(cardinality(v_matches),0)<>1 then
    perform student_sso_private.attempts_fail(v_key,5,true);
    if v_pin.id is not null then perform student_sso_private.attempts_fail('pin:'||v_pin.id,100,false);end if;
    return;
  end if;
  perform student_sso_private.attempts_clear(v_key);
  status:='ok';student:=v_matches[1];pin_id:=v_pin.id;
end $$;

-- Answers: {"success":true,"token"}, {"success":false} or {"success":false,"locked":true}. The same failure
-- for a wrong, expired or revoked PIN, another section's PIN, a wrong admission number and a wrong phone.
create or replace function public.verify_student_class_pin(admission_no text,phone text,class_pin text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v record;
begin
  select * into v from student_sso_private.check_class_pin(admission_no,phone,class_pin);
  if v.status='locked' then return jsonb_build_object('success',false,'locked',true);end if;
  if v.status<>'ok' then return jsonb_build_object('success',false);end if;
  return jsonb_build_object('success',true,'token',student_sso_private.open_session(v.student,'class_pin',v.pin_id));
end $$;

-- A missing, flagged or wrong password and an unknown student give the same answer after the same work.
create or replace function public.verify_student_password(admission_no text,password text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_admission text:=btrim(admission_no);
  v_key text:='password:'||btrim(admission_no);
  v_candidate record;v_student public.students;v_found integer:=0;v_checked boolean:=false;v_ok boolean;
begin
  if coalesce(v_admission,'')='' or length(v_admission)>128 or coalesce($2,'')='' or octet_length($2)>72 then return jsonb_build_object('success',false);end if;
  if not student_sso_private.attempts_open(v_key) then return jsonb_build_object('success',false,'locked',true);end if;
  -- One school per project is usual. With several, exactly one student may match.
  for v_candidate in select s as student,c.password_hash,c.must_reset from public.students s
      join student_sso_private.student_credentials c on c.school_id=s.school_id and c.student_id=s.id
      where s.admission_number=v_admission and s.status='active' and c.password_hash is not null for share of c loop
    v_checked:=true;v_ok:=extensions.crypt($2,v_candidate.password_hash)=v_candidate.password_hash;
    if v_ok and not v_candidate.must_reset then v_found:=v_found+1;v_student:=v_candidate.student;end if;
  end loop;
  if not v_checked then perform extensions.crypt($2,'$2a$10$abcdefghijklmnopqrstuu');end if;
  if v_found<>1 then
    perform student_sso_private.attempts_fail(v_key,5,true);
    return jsonb_build_object('success',false);
  end if;
  perform student_sso_private.attempts_clear(v_key);
  return jsonb_build_object('success',true,'token',student_sso_private.open_session(v_student,'password',null));
end $$;

-- First password, reset after a flag, or a change. Needs a valid class PIN every time, clears the flag,
-- ends the student's other sessions and signs the student in. "weak_password" depends only on what was
-- typed, so it says nothing about the student.
create or replace function public.set_student_password(admission_no text,phone text,class_pin text,new_password text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v record;v_digits text:=regexp_replace(coalesce(new_password,''),'[^0-9]','','g');
begin
  if length(coalesce(new_password,''))<8 or octet_length(new_password)>72 or btrim(new_password)=''
      or lower(btrim(new_password))=lower(btrim(admission_no))
      or (new_password ~ '^[0-9 ()+-]+$' and length(v_digits)>=8 and right(regexp_replace(coalesce(phone,''),'[^0-9]','','g'),8)=right(v_digits,8)) then
    return jsonb_build_object('success',false,'weak_password',true);
  end if;
  select * into v from student_sso_private.check_class_pin(admission_no,phone,class_pin);
  if v.status='locked' then return jsonb_build_object('success',false,'locked',true);end if;
  if v.status<>'ok' then return jsonb_build_object('success',false);end if;
  insert into student_sso_private.student_credentials as c(school_id,student_id,password_hash,must_reset,changed_at)
    values((v.student).school_id,(v.student).id,extensions.crypt(new_password,extensions.gen_salt('bf',10)),false,clock_timestamp())
    on conflict(school_id,student_id) do update set password_hash=excluded.password_hash,must_reset=false,changed_at=excluded.changed_at;
  delete from student_sso_private.rpc_sessions x where x.school_id=(v.student).school_id and x.student_id=(v.student).id;
  perform student_sso_private.attempts_clear('password:'||btrim(admission_no));
  perform student_sso_private.record_login(v.student,'password_change','class_pin',v.pin_id);
  return jsonb_build_object('success',true,'token',student_sso_private.open_session(v.student,'class_pin',v.pin_id));
end $$;

-- 008's function plus must_set_password, so the apps can offer the password form.
create or replace function public.student_session(session_token text)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('name',s.name,'student_id',s.id,'school_id',s.school_id,'expires_at',v.expires_at,
    'must_set_password',coalesce(c.must_reset or c.password_hash is null,true))
  from student_sso_private.rpc_live_session(session_token) v join public.students s on s.school_id=v.school_id and s.id=v.student_id
  left join student_sso_private.student_credentials c on c.school_id=s.school_id and c.student_id=s.id
$$;

create or replace function public.student_login_history(session_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_school uuid;v_student uuid;
begin
  select v.school_id,v.student_id into v_school,v_student from student_sso_private.rpc_live_session(session_token) v;
  if v_student is null then raise exception 'Student session is unavailable.' using errcode='42501';end if;
  return coalesce((select jsonb_agg(jsonb_build_object('at',e.at,'event',e.event,'method',e.method,'class',e.class,'section',e.section) order by e.id desc)
    from (select * from student_sso_private.login_events x where x.school_id=v_school and x.student_id=v_student order by x.id desc limit 100) e),'[]'::jsonb);
end $$;

-- Ledger admin ----------------------------------------------------------------------------------
-- sections | pins | create_pin {academic_year,class,section,expires_at} | revoke_pin {id}
-- students | flag {student_ids:[...]} | history {before?,admission?}
create or replace function public.student_access_admin(p_action text,p jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_school uuid:=public.ledger_school_id();
  v_year text:=btrim(coalesce(p->>'academic_year',''));
  v_class text:=btrim(coalesce(p->>'class',''));
  v_section text:=btrim(coalesce(p->>'section',''));
  v_expires timestamptz;v_pin text;v_id uuid;v_count integer;
begin
  if auth.uid() is null or not public.has_ledger_access() or not public.is_ledger_admin() then
    raise exception 'Only a Ledger admin can manage student sign-in.' using errcode='42501';
  end if;

  if p_action='sections' then
    -- A class known only from student records is listed without a year, unless it also has section rows.
    return coalesce((with found as (
        select min(x.academic_year) academic_year,min(x.class) class,min(x.section) section,count(distinct s.id) students
        from public.students s cross join lateral student_sso_private.student_sections(s) x
        where s.school_id=v_school and s.status='active' group by x.academic_year,lower(x.class),lower(x.section))
      select jsonb_agg(to_jsonb(f) order by f.academic_year desc,f.class,f.section) from found f
      where f.academic_year<>'' or not exists(select 1 from found g where g.academic_year<>'' and lower(g.class)=lower(f.class) and lower(g.section)=lower(f.section))),'[]'::jsonb);

  elsif p_action='pins' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',x.id,'academic_year',x.academic_year,'class',x.class,'section',x.section,
        'created_at',x.created_at,'expires_at',x.expires_at,'revoked_at',x.revoked_at,
        'status',case when x.revoked_at is not null then 'revoked' when x.expires_at<=clock_timestamp() then 'expired' else 'active' end) order by x.created_at desc)
      from (select * from student_sso_private.class_pins y where y.school_id=v_school order by y.created_at desc limit 200) x),'[]'::jsonb);

  elsif p_action='create_pin' then
    begin v_expires:=(p->>'expires_at')::timestamptz;exception when others then v_expires:=null;end;
    if v_expires is null or v_expires<=clock_timestamp() or v_expires>clock_timestamp()+interval '30 days 1 hour' then
      raise exception 'Choose an expiry within the next 30 days.';end if;
    if not exists(select 1 from public.students s cross join lateral student_sso_private.student_sections(s) x
        where s.school_id=v_school and s.status='active' and x.academic_year in ('',v_year) and lower(x.class)=lower(v_class) and lower(x.section)=lower(v_section)) then
      raise exception 'No active students in this section.';end if;
    -- One live PIN per section. Replacing it stops the old PIN but, unlike revoking, does not sign anyone out.
    perform pg_advisory_xact_lock(hashtextextended('student-class-pin:'||v_school,0));
    update student_sso_private.class_pins x set revoked_at=clock_timestamp(),revoked_by=auth.uid()
      where x.school_id=v_school and x.academic_year=v_year and lower(x.class)=lower(v_class) and lower(x.section)=lower(v_section) and x.revoked_at is null;
    loop
      v_pin:=lpad((('x'||encode(extensions.gen_random_bytes(4),'hex'))::bit(32)::bigint%1000000)::text,6,'0');
      insert into student_sso_private.class_pins(school_id,academic_year,class,section,pin_hash,created_by,expires_at)
        values(v_school,v_year,v_class,v_section,student_sso_private.class_pin_hash(v_pin),auth.uid(),v_expires)
        on conflict do nothing returning id into v_id;
      exit when v_id is not null;
    end loop;
    return jsonb_build_object('id',v_id,'pin',v_pin,'expires_at',v_expires);

  elsif p_action='revoke_pin' then
    update student_sso_private.class_pins x set revoked_at=clock_timestamp(),revoked_by=auth.uid()
      where x.id=(p->>'id')::uuid and x.school_id=v_school and x.revoked_at is null returning x.id into v_id;
    if v_id is null then raise exception 'This class PIN is already revoked or replaced.';end if;
    delete from student_sso_private.rpc_sessions x where x.class_pin_id=v_id;
    get diagnostics v_count=row_count;
    return jsonb_build_object('signed_out',v_count);

  elsif p_action='students' then
    return coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'admission_number',s.admission_number,'name',s.name,
        'class',sec.class,'section',sec.section,'has_password',c.password_hash is not null,
        'must_reset',coalesce(c.must_reset or c.password_hash is null,true),'changed_at',c.changed_at) order by s.name,s.id)
      from public.students s left join student_sso_private.student_credentials c on c.school_id=s.school_id and c.student_id=s.id
      left join lateral (select x.class,x.section from student_sso_private.student_sections(s) x order by x.academic_year desc,x.class,x.section limit 1) sec on true
      where s.school_id=v_school and s.status='active'),'[]'::jsonb);

  elsif p_action='flag' then
    if jsonb_typeof(p->'student_ids') is distinct from 'array' then raise exception 'Choose at least one student.';end if;
    insert into student_sso_private.student_credentials as c(school_id,student_id,must_reset,flagged_at,flagged_by)
      select s.school_id,s.id,true,clock_timestamp(),auth.uid() from public.students s
      where s.school_id=v_school and s.id in (select value::uuid from jsonb_array_elements_text(p->'student_ids'))
      on conflict(school_id,student_id) do update set must_reset=true,flagged_at=excluded.flagged_at,flagged_by=excluded.flagged_by;
    get diagnostics v_count=row_count;
    if v_count=0 then raise exception 'Choose at least one student.';end if;
    delete from student_sso_private.rpc_sessions x where x.school_id=v_school
      and x.student_id in (select value::uuid from jsonb_array_elements_text(p->'student_ids'));
    return jsonb_build_object('flagged',v_count);

  elsif p_action='history' then
    return coalesce((select jsonb_agg(to_jsonb(h) order by h.id desc) from (
      select e.id,e.at,e.event,e.method,e.academic_year,e.class,e.section,s.admission_number,s.name
      from student_sso_private.login_events e join public.students s on s.school_id=e.school_id and s.id=e.student_id
      where e.school_id=v_school and (p->>'before' is null or e.id<(p->>'before')::bigint)
        and (coalesce(btrim(p->>'admission'),'')='' or s.admission_number=btrim(p->>'admission'))
      order by e.id desc limit 100) h),'[]'::jsonb);
  end if;
  raise exception 'Unknown student sign-in action.';
end $$;

-- Grants ----------------------------------------------------------------------------------------
do $$ declare f regprocedure;r text;begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='student_sso_private'::regnamespace and p.proname in
      ('attempts_open','attempts_fail','attempts_clear','class_pin_hash','student_sections','in_class_pin_section','record_login','open_session','check_class_pin') loop
    execute format('revoke all on function %s from public,anon,authenticated,technikh_sso_runtime',f);
  end loop;
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace='public'::regnamespace and p.proname in
      ('verify_student_class_pin','verify_student_password','set_student_password','student_session','student_login_history','student_access_admin') loop
    execute format('revoke all on function %s from public,anon,authenticated,technikh_sso_runtime',f);
    if exists(select 1 from pg_roles where rolname='service_role') then execute format('revoke all on function %s from service_role',f);end if;
  end loop;
end $$;
grant execute on function public.verify_student_class_pin(text,text,text),public.verify_student_password(text,text),
  public.set_student_password(text,text,text,text),public.student_session(text),public.student_login_history(text) to anon;
grant execute on function public.student_access_admin(text,jsonb) to authenticated;
notify pgrst,'reload schema';
