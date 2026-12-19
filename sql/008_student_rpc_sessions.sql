-- Student sign-in with only the project URL and publishable (anon) key: no database URL on the server.
-- Follows 007. Additive: no data is discarded, and schools that use databaseUrl keep working unchanged.
--
-- The anon key is public, so anyone can call these functions directly. Every rule therefore lives in
-- here, not in the Express server: credentials, the attempt lock, session expiry and ownership.

-- One row per admission number that was tried, whether or not it exists. Only its hash is stored.
create table if not exists student_sso_private.rpc_login_attempts (
  admission_hash text primary key,
  failures integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);
create index if not exists rpc_login_attempts_updated on student_sso_private.rpc_login_attempts(updated_at);

-- Only the SHA-256 of the token is stored. The token is 244 random bits, so a plain hash is enough.
create table if not exists student_sso_private.rpc_sessions (
  token_hash text primary key,
  school_id uuid not null,
  student_id uuid not null,
  credential_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  foreign key(school_id,student_id) references public.students(school_id,id) on delete cascade
);
create index if not exists rpc_sessions_expiry on student_sso_private.rpc_sessions(expires_at);
create index if not exists rpc_sessions_student on student_sso_private.rpc_sessions(school_id,student_id);
alter table student_sso_private.rpc_login_attempts enable row level security;
alter table student_sso_private.rpc_sessions enable row level security;
revoke all on student_sso_private.rpc_login_attempts,student_sso_private.rpc_sessions from public,anon,authenticated,technikh_sso_runtime;

create or replace function student_sso_private.rpc_hash(p_value text) returns text
language sql immutable set search_path='' as $$ select encode(sha256(convert_to(p_value,'UTF8')),'hex') $$;

-- p_phone is a full international number (+country, national digits). The canonical phone_e164 wins when
-- present. Otherwise the registered phone must contain the same complete number, written with "+country",
-- with the country digits, or as the national number (one optional leading 0). Never a last-digits match.
create or replace function student_sso_private.rpc_phone_matches(p_e164 text,p_registered text,p_phone text)
returns boolean language plpgsql immutable set search_path='' as $$
declare stored text;typed text;
begin
  if p_phone is null or p_phone !~ '^\+[1-9][0-9]{7,14}$' then return false;end if;
  if p_e164 is not null then return p_e164=p_phone;end if;
  -- Two numbers, extensions or text in the phone field never match.
  if p_registered is null or btrim(p_registered) !~ '^\+?[0-9 ()-]+$' then return false;end if;
  stored:=regexp_replace(p_registered,'[ ()-]','','g');typed:=substr(p_phone,2);
  if left(stored,1)='+' then return stored=p_phone;end if;
  if stored=typed then return true;end if;
  stored:=regexp_replace(stored,'^0','');
  return length(stored)>=8 and length(typed)-length(stored) between 1 and 3 and right(typed,length(stored))=stored;
end $$;

-- Changes whenever the admission number or registered phone changes, which ends the student's sessions.
create or replace function student_sso_private.rpc_credential_hash(p_student public.students)
returns text language sql stable set search_path='' as $$
  select student_sso_private.rpc_hash(jsonb_build_array(p_student.admission_number,p_student.phone,p_student.phone_e164)::text)
$$;

-- Students who have not been through normalize:phones have only the registered phone. They can reach
-- the app functions after a token sign-in; databaseUrl sign-in still requires phone_e164 as before.
create or replace function student_sso_private.require_active_student(p_school uuid,p_student uuid)
returns void language plpgsql security definer set search_path='' as $$ begin
  perform 1 from public.students s where s.school_id=p_school and s.id=p_student and s.status='active'
    and coalesce(s.phone_e164,nullif(btrim(s.phone),'')) is not null for share;
  if not found then raise exception 'Student session is unavailable.' using errcode='42501';end if;
end $$;

-- Returns {"success":true,"token":"..."}, {"success":false} or {"success":false,"locked":true}.
-- A wrong admission number, wrong phone and inactive student look the same, and unknown admission
-- numbers lock too, so neither the answer nor the lock says whether a student exists.
-- It must not raise on a failed try: that would roll back the failure count.
create or replace function public.verify_student_login(admission_no text,phone text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  v_admission text:=btrim(admission_no);
  v_key text;
  v_attempt student_sso_private.rpc_login_attempts;
  v_matches public.students[];
  v_student public.students;
  v_token text;
begin
  if v_admission is null or v_admission='' or length(v_admission)>128 then return jsonb_build_object('success',false);end if;
  v_key:=student_sso_private.rpc_hash(v_admission);
  delete from student_sso_private.rpc_login_attempts x where x.admission_hash in (
    select y.admission_hash from student_sso_private.rpc_login_attempts y
    where y.updated_at<clock_timestamp()-interval '1 hour' and y.admission_hash<>v_key limit 100 for update skip locked);
  delete from student_sso_private.rpc_sessions x where x.token_hash in (
    select y.token_hash from student_sso_private.rpc_sessions y where y.expires_at<=clock_timestamp() limit 100 for update skip locked);

  -- The row lock makes simultaneous tries for one admission number wait, so none escapes the count.
  insert into student_sso_private.rpc_login_attempts(admission_hash) values(v_key) on conflict do nothing;
  select * into strict v_attempt from student_sso_private.rpc_login_attempts x where x.admission_hash=v_key for update;
  if v_attempt.locked_until>clock_timestamp() then return jsonb_build_object('success',false,'locked',true);end if;
  -- Old failures stop counting 15 minutes after the last one, or when a lock ends.
  if v_attempt.locked_until is not null or v_attempt.updated_at<clock_timestamp()-interval '15 minutes' then v_attempt.failures:=0;end if;

  -- Without a school in the request, the admission number and phone must identify exactly one student.
  select array_agg(s) into v_matches from public.students s
    where s.admission_number=v_admission and s.status='active'
      and student_sso_private.rpc_phone_matches(s.phone_e164,s.phone,$2);
  if coalesce(cardinality(v_matches),0)<>1 then
    update student_sso_private.rpc_login_attempts x set failures=v_attempt.failures+1,updated_at=clock_timestamp(),
      locked_until=case when v_attempt.failures+1>=5 then clock_timestamp()+interval '15 minutes' end
      where x.admission_hash=v_key;
    return jsonb_build_object('success',false);
  end if;

  v_student:=v_matches[1];
  delete from student_sso_private.rpc_login_attempts x where x.admission_hash=v_key;
  v_token:=replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','');
  insert into student_sso_private.rpc_sessions(token_hash,school_id,student_id,credential_hash,expires_at)
    values(student_sso_private.rpc_hash(v_token),v_student.school_id,v_student.id,
      student_sso_private.rpc_credential_hash(v_student),clock_timestamp()+interval '8 hours');
  return jsonb_build_object('success',true,'token',v_token);
end $$;

-- The only way from a token to a student: live session, active student, unchanged credentials.
-- Every field is null when the session is missing, expired or no longer valid.
create or replace function student_sso_private.rpc_live_session(p_token text) returns student_sso_private.rpc_sessions
language sql stable security definer set search_path='' as $$
  select x.* from student_sso_private.rpc_sessions x
    join public.students s on s.school_id=x.school_id and s.id=x.student_id
    where p_token ~ '^[0-9a-f]{64}$' and x.token_hash=student_sso_private.rpc_hash(p_token)
      and x.expires_at>clock_timestamp() and s.status='active'
      and x.credential_hash=student_sso_private.rpc_credential_hash(s)
$$;

-- Null when the session is missing, expired or no longer valid.
create or replace function public.student_session(session_token text)
returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('name',s.name,'student_id',s.id,'school_id',s.school_id,'expires_at',v.expires_at)
  from student_sso_private.rpc_live_session(session_token) v join public.students s on s.school_id=v.school_id and s.id=v.student_id
$$;

create or replace function public.student_sign_out(session_token text)
returns void language sql volatile security definer set search_path='' as $$
  delete from student_sso_private.rpc_sessions x where x.token_hash=student_sso_private.rpc_hash(session_token);
$$;

-- Runs the same private functions as databaseUrl mode, with the school and student taken from the token.
-- 40001 becomes PT409 (HTTP 409) because PostgREST retries 40001 as a serialization failure.
-- Supabase gives anon 3 seconds per statement; large presentations need longer.
create or replace function public.student_app_action(session_token text,app text,action text,payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' set statement_timeout='30s' as $$
declare v_school uuid;v_student uuid;
begin
  select v.school_id,v.student_id into v_school,v_student from student_sso_private.rpc_live_session(session_token) v;
  if v_student is null then raise exception 'Student session is unavailable.' using errcode='42501';end if;
  if app='slidestudio' then return student_sso_private.slide_studio_student_action(v_school,v_student,action,payload);
  elsif app='htmlstudio' then return student_sso_private.html_studio_student_action(v_school,v_student,action,payload);
  elsif app='levelup' and action in ('activities','activity_template','activity_submit') then
    return student_sso_private.studio_activity_action(v_school,v_student,action,payload);
  elsif app='levelup' then return student_sso_private.levelup_student_action(v_school,v_student,action,payload);
  end if;
  raise exception 'Cloud storage for this app is not configured.' using errcode='42883';
exception when serialization_failure then raise exception '%',sqlerrm using errcode='PT409';
end $$;

create or replace function public.student_share_action(session_token text,action text,presentation_id uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_school uuid;v_student uuid;
begin
  select v.school_id,v.student_id into v_school,v_student from student_sso_private.rpc_live_session(session_token) v;
  if v_student is null then raise exception 'Student session is unavailable.' using errcode='42501';end if;
  return student_sso_private.slide_studio_share_action(v_school,v_student,action,presentation_id);
end $$;

-- Share links are opened by viewers who are not signed in: the random share token is the permission.
create or replace function public.student_shared_presentation(presentation_id uuid,share_token uuid)
returns jsonb language sql stable security definer set search_path='' set statement_timeout='30s' as $$
  select student_sso_private.slide_studio_read_shared(presentation_id,share_token);
$$;

-- Supabase grants new public functions to every API role by default; keep only anon.
revoke all on function student_sso_private.rpc_hash(text),student_sso_private.rpc_phone_matches(text,text,text),
  student_sso_private.rpc_credential_hash(public.students),student_sso_private.rpc_live_session(text)
  from public,anon,authenticated,technikh_sso_runtime;
revoke all on function public.verify_student_login(text,text),public.student_session(text),public.student_sign_out(text),
  public.student_app_action(text,text,text,jsonb),public.student_share_action(text,text,uuid),
  public.student_shared_presentation(uuid,uuid) from public,anon,authenticated,technikh_sso_runtime;
do $$ begin
  if exists(select 1 from pg_roles where rolname='service_role') then
    revoke all on function public.verify_student_login(text,text),public.student_session(text),public.student_sign_out(text),
      public.student_app_action(text,text,text,jsonb),public.student_share_action(text,text,uuid),
      public.student_shared_presentation(uuid,uuid) from service_role;
  end if;
end $$;
grant execute on function public.verify_student_login(text,text),public.student_session(text),public.student_sign_out(text),
  public.student_app_action(text,text,text,jsonb),public.student_share_action(text,text,uuid),
  public.student_shared_presentation(uuid,uuid) to anon;

-- Close the student tables to anon. Ledger staff and LevelUp teachers use these tables as
-- "authenticated" under row-level security, so they keep read/write there; only the table-wide rights
-- that row-level security does not cover are removed. Tables with student work have no staff access.
do $$ declare t text;begin
  foreach t in array array['students','student_fee_assignments','student_section_enrollments','student_results','student_responses'] loop
    if to_regclass('public.'||t) is not null then
      execute format('alter table public.%I enable row level security',t);
      execute format('revoke all on public.%I from public,anon',t);
      execute format('revoke truncate,references,trigger on public.%I from authenticated',t);
    end if;
  end loop;
  foreach t in array array['slide_studio_presentations','html_studio_projects','choice_attempts','choice_answers','choice_votes'] loop
    if to_regclass('public.'||t) is not null then
      execute format('alter table public.%I enable row level security',t);
      execute format('revoke all on public.%I from public,anon,authenticated',t);
    end if;
  end loop;
end $$;
notify pgrst,'reload schema';
