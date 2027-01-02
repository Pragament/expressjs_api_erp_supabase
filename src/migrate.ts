import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {readConfig} from './config.js';
import {createPool} from './store.js';
// Admin tool: always one database per run (the .env DATABASE_URL), even when the server uses SCHOOLS_FILE.
// Run it once per school database, and once with --sessions-only on the central session database.
const pool=createPool(readConfig({...process.env,SCHOOLS_FILE:''}));
const sessionsOnly=process.argv.includes('--sessions-only');
const client=await pool.connect();
try{
  await client.query('begin');
  await client.query("select pg_advisory_xact_lock(772365401)");
  await client.query('create schema if not exists student_sso_private');
  await client.query('revoke all on schema student_sso_private from public,anon,authenticated');
  await client.query('create table if not exists student_sso_private.schema_migrations(name text primary key,checksum text not null)');
  for(const name of sessionsOnly?['001_sessions.sql']:['001_sessions.sql','002_student_identity.sql','003_slide_studio_uuid_cloud.sql','004_html_studio_uuid_cloud.sql','005_levelup_quiz.sql','006_levelup_omr.sql','007_studio_activities.sql','008_student_rpc_sessions.sql','009_class_pins_passwords.sql','010_levelup_result_report.sql','011_levelup_parent_share.sql','012_question_tags.sql','013_library_books_loans.sql','014_library_find_students.sql','018_studio_question_picker.sql','019_studio_question_upload.sql','020_levelup_offline.sql']){
    const sql=await readFile(new URL(`../sql/${name}`,import.meta.url),'utf8'),checksum=createHash('sha256').update(sql).digest('hex');
    const {rows}=await client.query('select checksum from student_sso_private.schema_migrations where name=$1',[name]);
    if(rows.length){if(rows[0].checksum!==checksum)throw new Error('Migration checksum changed.');continue;}
    if(name==='003_slide_studio_uuid_cloud.sql'&&process.env.CONFIRM_TEST_DATA_RESET!=='true')throw new Error('Set CONFIRM_TEST_DATA_RESET=true for the one-time test cloud/session cutover.');
    await client.query(sql);await client.query('insert into student_sso_private.schema_migrations values($1,$2)',[name,checksum]);
  }
  await client.query('commit');console.log('Student SSO migrations applied.');
}catch{await client.query('rollback');console.error('Migration rolled back. Check prerequisites, admin privileges and CONFIRM_TEST_DATA_RESET=true.');process.exitCode=1;}
finally{client.release();await pool.end();}
