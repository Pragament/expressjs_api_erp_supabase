-- Apply after 005 (and after 006, 010 and 012 where they are used). The migration runner supplies the transaction.
-- Safe to run twice. LevelUp quizzes in offline mode, for a classroom without internet:
--   prepare {quiz_id}   before the internet goes off: the student's questions without answers, and a salted hash of
--                       the Start OTP, so the PC can check that code by itself. No time runs yet.
--   submit  {quiz_id, otp, answers, attachments, started_at, finished_at}
--                       with the two times of the PC: a late upload is accepted, and all times are kept for the teacher.
-- Every other call passes through unchanged: ordinary online quizzes, and the older page that starts an offline quiz
-- with the OTP online and has 90 seconds after the deadline.
-- start_hash is sha256(start_salt || ':' || Start OTP) in hex. An OTP is short, so somebody with tools can find it from
-- the hash: this is a classroom gate, not strong security. The Submit OTP and the answer key never leave the server.
do $$
begin
  if to_regprocedure('student_sso_private.levelup_student_action(uuid,uuid,text,jsonb)') is null then
    raise exception 'Apply 005_levelup_quiz.sql before 020.';
  end if;
  if to_regprocedure('student_sso_private.levelup_student_action_v19(uuid,uuid,text,jsonb)') is null then
    alter function student_sso_private.levelup_student_action(uuid,uuid,text,jsonb) rename to levelup_student_action_v19;
  end if;
end $$;

-- Who has an offline quiz on a PC. Not an attempt: nothing here counts as started, expired or submitted.
create table if not exists student_sso_private.levelup_offline (
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  school_id uuid not null,
  student_id uuid not null references public.students(id) on delete cascade,
  question_ids uuid[], -- regular quizzes only; a choice paper is fixed in choice_attempts
  start_salt text not null default replace(gen_random_uuid()::text, '-', ''),
  duration_minutes integer not null,
  prepared_at timestamptz not null default clock_timestamp(),
  primary key (quiz_id, student_id)
);
alter table student_sso_private.levelup_offline enable row level security;
revoke all on student_sso_private.levelup_offline from public, anon, authenticated, technikh_sso_runtime;

-- Filled only by an offline upload. started_at and finished_at are the PC's times (empty when they cannot be right),
-- uploaded_at is the server's. late_minutes: how long after the end of the student's time the answers arrived.
-- Teachers read student_results under its own policies; choice_attempts through choice_offline_times below.
alter table public.student_results add column if not exists started_at timestamptz;
alter table public.student_results add column if not exists finished_at timestamptz;
alter table public.student_results add column if not exists uploaded_at timestamptz;
alter table public.student_results add column if not exists late_minutes integer;
alter table public.choice_attempts add column if not exists started_at timestamptz;
alter table public.choice_attempts add column if not exists finished_at timestamptz;
alter table public.choice_attempts add column if not exists uploaded_at timestamptz;
alter table public.choice_attempts add column if not exists late_minutes integer;

create or replace function student_sso_private.levelup_offline_prepare(p_school uuid, p_student uuid, q public.quizzes)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  st public.students;
  config public.choice_papers;
  a public.choice_attempts;
  saved student_sso_private.levelup_offline;
  otp text := q.start_otp;
  chosen uuid[];
  pool_size integer;
  pick integer;
  questions jsonb;
begin
  if not coalesce(q.offline_mode, false) then raise exception 'This quiz does not use offline mode.'; end if;
  if q.choice_set_count is null then
    if exists (select 1 from public.student_results x where x.quiz_id = q.id and x.student_id = p_student) then
      return jsonb_build_object('submitted', true);
    end if;
    -- Already started with the OTP online (the older page): that deadline stays.
    if exists (select 1 from student_sso_private.levelup_attempts x where x.quiz_id = q.id and x.student_id = p_student) then
      return jsonb_build_object('online', true);
    end if;
    select count(*) into pool_size from public.quiz_questions qq where qq.quiz_id = q.id;
    if pool_size = 0 then raise exception 'This quiz has no questions yet. Tell your teacher.'; end if;
    pick := case when q.question_count >= 1 then least(q.question_count, pool_size) else pool_size end;
    select array_agg(c.id) into chosen from (select qq.question_bank_id as id from public.quiz_questions qq where qq.quiz_id = q.id
      order by case when pick < pool_size or q.randomize_questions or q.is_random then random() end, qq.id limit pick) c;
  else
    select * into config from public.choice_papers where quiz_id = q.id;
    if not found then raise exception 'Choice quiz not found.'; end if;
    otp := config.start_otp;
    select * into a from public.choice_attempts x where x.quiz_id = q.id and x.student_id = p_student for update;
    if a.submitted_at is not null then return jsonb_build_object('submitted', true); end if;
    if config.released_at is not null then return jsonb_build_object('closed', true, 'review_available', true); end if;
    if a.deadline is not null then return jsonb_build_object('online', true); end if;
  end if;
  if coalesce(btrim(otp), '') = '' then raise exception 'This quiz has no Start OTP yet. Tell your teacher.'; end if;

  if q.choice_set_count is not null and a.id is null then
    select * into st from public.students s where s.school_id = p_school and s.id = p_student;
    -- Without a deadline, as after "Reopen quiz": not started, and "release" does not wait for it. It keeps the paper,
    -- and the teacher cannot change papers that students already have.
    insert into public.choice_attempts (quiz_id, admission, student_name, paper, deadline, school_id, student_id)
      values (q.id, lower(btrim(st.admission_number)), st.name, floor(random() * q.choice_set_count)::integer, null, p_school, p_student)
      on conflict do nothing;
    select * into a from public.choice_attempts x where x.quiz_id = q.id and x.student_id = p_student;
    if a.id is null then raise exception 'Another attempt already uses this admission number.'; end if;
  end if;

  -- Asking again gives the same questions.
  insert into student_sso_private.levelup_offline(quiz_id, school_id, student_id, question_ids, duration_minutes)
    values (q.id, p_school, p_student, chosen, q.duration_minutes)
    on conflict (quiz_id, student_id) do update set duration_minutes = excluded.duration_minutes
    returning * into saved;
  if q.choice_set_count is null then
    select jsonb_agg(to_jsonb(b) - 'correct_option' - 'teacher_id' order by k.ord) into questions
      from unnest(saved.question_ids) with ordinality k(id, ord) join public.question_bank b on b.id = k.id;
  else
    select jsonb_agg(value - 'correct_option' order by n) into questions
      from jsonb_array_elements(config.papers->a.paper) with ordinality as item(value, n);
  end if;
  return jsonb_build_object('mode', case when q.choice_set_count is null then 'regular' else 'choice' end, 'quiz_id', q.id,
      'questions', coalesce(questions, '[]'::jsonb), 'duration_minutes', saved.duration_minutes, 'start_salt', saved.start_salt,
      'start_hash', encode(sha256(convert_to(saved.start_salt || ':' || btrim(otp), 'UTF8')), 'hex'), 'server_now', clock_timestamp())
    || case when q.choice_set_count is null then '{}'::jsonb else jsonb_build_object('paper', a.paper + 1) end;
end $$;

-- An upload with the PC's times. Returns null when the student has nothing prepared and nothing submitted.
-- The marking and the Submit OTP check are the ones of 005; a wrong OTP or a closed quiz undoes everything here.
create or replace function student_sso_private.levelup_offline_submit(p_school uuid, p_student uuid, q public.quizzes, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  saved student_sso_private.levelup_offline;
  r public.student_results;
  a public.choice_attempts;
  uploaded timestamptz := clock_timestamp();
  started timestamptz;
  finished timestamptz;
  late integer;
  reply jsonb;
  marks jsonb;
  same boolean;
begin
  -- The same upload sent twice at once: the second one waits here, and then finds the saved result.
  select * into saved from student_sso_private.levelup_offline x where x.quiz_id = q.id and x.student_id = p_student for update;
  select * into r from public.student_results x where x.quiz_id = q.id and x.student_id = p_student;
  select * into a from public.choice_attempts x where x.quiz_id = q.id and x.student_id = p_student for update;

  if r.id is null and a.submitted_at is null then
    if saved.quiz_id is null then return null; end if;
    begin
      started := (p_payload->>'started_at')::timestamptz;
      finished := (p_payload->>'finished_at')::timestamptz;
    exception when others then started := null; finished := null;
    end;
    -- Times that cannot be right are left empty. The answers still count. A PC's clock may be some minutes off.
    if isfinite(started) and isfinite(finished) and started <= finished and started >= saved.prepared_at - interval '5 minutes'
      and finished <= uploaded + interval '5 minutes'
      and finished - started <= make_interval(mins => saved.duration_minutes, secs => 90) then
      finished := least(finished, uploaded);
      started := least(started, finished);
      late := case when uploaded > started + make_interval(mins => saved.duration_minutes, secs => 90)
        then ceil(extract(epoch from uploaded - started) / 60 - saved.duration_minutes) else 0 end;
    else started := null; finished := null;
    end if;
    -- 005 marks an attempt that is within its time.
    if q.choice_set_count is null then
      insert into student_sso_private.levelup_attempts(quiz_id, school_id, student_id, question_ids, deadline)
        values (q.id, p_school, p_student, saved.question_ids, uploaded + interval '1 hour')
        on conflict (quiz_id, student_id) do update set question_ids = excluded.question_ids, deadline = excluded.deadline;
    else
      update public.choice_attempts set deadline = uploaded + interval '1 hour' where id = a.id;
    end if;
  end if;

  reply := student_sso_private.levelup_student_action_v19(p_school, p_student, 'submit', p_payload);

  if reply ? 'first_submit' then
    if q.choice_set_count is null then
      update public.student_results x set started_at = started, finished_at = finished, uploaded_at = uploaded, late_minutes = late
        where x.id = (reply->>'result_id')::uuid;
    else
      update public.choice_attempts x set started_at = started, finished_at = finished, uploaded_at = uploaded, late_minutes = late,
        deadline = coalesce(started + make_interval(mins => saved.duration_minutes), uploaded) where x.id = a.id;
    end if;
    return reply || jsonb_build_object('same_answers', true);
  end if;

  -- Sent again because the reply was lost, or already handed in from another PC: give the marks again, and say whether
  -- the saved answers are these ones.
  if r.id is not null and coalesce(to_jsonb(r)->>'source', 'online') = 'online' then
    select jsonb_agg(jsonb_build_object('id', item.value->>'question_bank_id', 'correct_option', b.correct_option,
        'is_correct', student_sso_private.levelup_is_correct(to_jsonb(b), item.value->>'student_answer')) order by item.n),
      -- the address of an uploaded workbook may differ
      bool_and(regexp_replace(item.value->>'student_answer', '^\[EXCEL_FILE\] \S* ', '') =
        regexp_replace(coalesce(p_payload->'answers'->>(item.value->>'question_bank_id'), ''), '^\[EXCEL_FILE\] \S* ', ''))
      into marks, same
      from jsonb_array_elements(r.response_snapshot) with ordinality item(value, n)
      left join public.question_bank b on b.id = (item.value->>'question_bank_id')::uuid;
    return reply || jsonb_build_object('marks', coalesce(marks, '[]'::jsonb), 'same_answers', coalesce(same, false));
  elsif a.submitted_at is not null then
    select not exists (
      select 1 from (select c.question_id::text as id, c.answer from public.choice_answers c where c.attempt_id = a.id) kept
        full join (select e.key as id, e.value as answer from jsonb_each_text(case when jsonb_typeof(p_payload->'answers') = 'object'
          then p_payload->'answers' else '{}'::jsonb end) e where e.value ~ '[^[:space:]]') sent using (id)
        where kept.answer is distinct from sent.answer) into same;
    return reply || jsonb_build_object('same_answers', same);
  end if;
  return reply || jsonb_build_object('same_answers', false);
end $$;

create or replace function student_sso_private.levelup_student_action(
  p_school uuid, p_student uuid, p_action text, p_payload jsonb default '{}'::jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  q public.quizzes;
  saved student_sso_private.levelup_offline;
  reply jsonb;
begin
  if p_action in ('prepare', 'start') or (p_action = 'submit' and p_payload ? 'finished_at') then
    perform student_sso_private.require_active_student(p_school, p_student);
    if p_payload ? 'access_code' then
      select * into q from public.quizzes z where upper(z.access_code) = upper(btrim(p_payload->>'access_code'));
    else
      begin
        select * into q from public.quizzes z where z.id = (p_payload->>'quiz_id')::uuid;
      exception when invalid_text_representation then q := null;
      end;
    end if;
    if p_action = 'prepare' then
      if q.id is null then raise exception 'No quiz matches that access code. Check it with your teacher.'; end if;
      return student_sso_private.levelup_offline_prepare(p_school, p_student, q);
    elsif p_action = 'submit' then
      -- A quiz that is not offline any more still takes the answers of a student who has it on a PC.
      reply := student_sso_private.levelup_offline_submit(p_school, p_student, q, p_payload);
    elsif q.offline_mode and q.choice_set_count is null and q.start_otp = p_payload->>'otp' then
      -- Started online after all: with the questions this student already has on the PC.
      select * into saved from student_sso_private.levelup_offline x where x.quiz_id = q.id and x.student_id = p_student;
      if found and not exists (select 1 from public.student_results x where x.quiz_id = q.id and x.student_id = p_student) then
        insert into student_sso_private.levelup_attempts(quiz_id, school_id, student_id, question_ids, deadline)
          values (q.id, p_school, p_student, saved.question_ids, clock_timestamp() + make_interval(mins => q.duration_minutes))
          on conflict (quiz_id, student_id) do nothing;
      end if;
    end if;
  end if;
  if reply is null then
    reply := student_sso_private.levelup_student_action_v19(p_school, p_student, p_action, p_payload);
  end if;
  if p_action = 'submit' and reply ? 'first_submit' then
    delete from student_sso_private.levelup_offline x using public.quizzes z where x.quiz_id = z.id and x.student_id = p_student
      and (z.id::text = p_payload->>'quiz_id' or upper(z.access_code) = upper(btrim(p_payload->>'access_code')));
  end if;
  return reply;
end $$;

-- The offline uploads of one choice quiz, for the teacher who owns it.
create or replace function public.choice_offline_times(p_quiz uuid)
returns table(attempt_id uuid, started_at timestamptz, finished_at timestamptz, uploaded_at timestamptz, late_minutes integer)
language sql stable security definer set search_path = '' as $$
  select a.id, a.started_at, a.finished_at, a.uploaded_at, a.late_minutes
    from public.choice_attempts a join public.quizzes q on q.id = a.quiz_id
    where a.quiz_id = p_quiz and q.teacher_id = auth.uid() and a.uploaded_at is not null;
$$;

revoke all on function student_sso_private.levelup_offline_prepare(uuid, uuid, public.quizzes),
  student_sso_private.levelup_offline_submit(uuid, uuid, public.quizzes, jsonb),
  student_sso_private.levelup_student_action_v19(uuid, uuid, text, jsonb)
  from public, anon, authenticated, technikh_sso_runtime;
revoke all on function student_sso_private.levelup_student_action(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function student_sso_private.levelup_student_action(uuid, uuid, text, jsonb) to technikh_sso_runtime;
revoke all on function public.choice_offline_times(uuid) from public, anon, authenticated;
grant execute on function public.choice_offline_times(uuid) to authenticated;
notify pgrst, 'reload schema';
