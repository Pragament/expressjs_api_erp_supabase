import type pg from 'pg';
import {readConfig} from './config.js';
import {createMemoryStore,createPool,createStore} from './store.js';
import {createSchoolRegistry} from './schools.js';
import {createPinResolver} from './pin.js';
import {createApp} from './app.js';
let startupStage='validating environment configuration';
function startupDiagnostic(error:unknown):string{
  const code=error&&typeof error==='object'&&'code' in error?String(error.code):'';
  const hints:Record<string,string>={
    '42P01':'Required table is missing. Apply the session migrations.',
    '3F000':'Required schema is missing. Apply the database migrations.',
    '42883':'Required database function is missing. Apply the school migrations.',
    '42501':'Database role lacks required permissions. Check runtime-role grants.',
    '28P01':'Database authentication failed. Check DATABASE_URL credentials.',
    '28000':'Database authorization failed. Check the runtime role.',
    PGRST202:'The student sign-in functions are missing. Apply migration 008 to this school.',
    HTTP_401:'The publishable key was not accepted. Check publishableKey for this school.',
    RPC_UNREACHABLE:'The Supabase project could not be reached. Check supabaseUrl and that the project is not paused.',
    ENOTFOUND:'Database hostname could not be resolved.',
    ECONNREFUSED:'Database connection was refused. Check host and port.',
    ETIMEDOUT:'Database connection timed out. Check connectivity and database availability.',
    CERT_HAS_EXPIRED:'Database TLS certificate has expired.',
    SELF_SIGNED_CERT_IN_CHAIN:'Database TLS certificate chain is not trusted.',
    DEPTH_ZERO_SELF_SIGNED_CERT:'Database TLS certificate is self-signed.',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE:'Database TLS certificate could not be verified.',
  };
  // Configuration errors authored by readConfig contain actionable field names.
  // Never print driver messages, stacks, URLs or arbitrary database error details.
  if(startupStage==='validating environment configuration'&&error instanceof Error){
    let message=error.message;
    for(const value of Object.values(process.env))if(value&&value.length>=4)message=message.split(value).join('[redacted]');
    return message.replace(/https?:\/\/\S+|postgres(?:ql)?:\/\/\S+/gi,'[redacted URL]').replace(/[\r\n]/g,' ');
  }
  const safeCode=/^[A-Z0-9_]{2,64}$/.test(code)?code:'';
  return `${safeCode?`[${safeCode}] `:''}${hints[safeCode]||'Check database connectivity, TLS, migrations and runtime-role permissions.'}`;
}
async function start(){
  const config=readConfig();
  // One pool per distinct database URL: the central session database, plus each school's database.
  const pools=new Map<string,pg.Pool>();
  const poolFor=(url:string)=>{let pool=pools.get(url);if(!pool){pool=createPool(config,url);pool.on('error',()=>console.error('A database connection failed.'));pools.set(url,pool);}return pool;};
  // No school uses a database URL: sessions live in each school's project and nothing connects to PostgreSQL.
  let store=createMemoryStore();
  if(config.sessionDatabaseUrl){
    startupStage='connecting to the session database';
    const sessionPool=poolFor(config.sessionDatabaseUrl);store=createStore(sessionPool);
    startupStage='checking student_sso_private.sessions';
    await sessionPool.query('select token_hash from student_sso_private.sessions limit 0');
  }
  const schools=createSchoolRegistry({config,poolFor:school=>poolFor(school.databaseUrl!)});
  // Single school: it must work before the server starts (unchanged behaviour).
  // Multi-school: one unreachable school must not take sign-in down for every other school.
  for(const {school,rpc} of schools.all()){
    startupStage='checking student_sso_private.lookup_login_student';
    try{if(rpc)await rpc.session('');else await poolFor(school.databaseUrl!).query('select * from student_sso_private.lookup_login_student($1::uuid,$2::text)',[school.schoolId,'']);}
    catch(error){if(!config.multiSchool)throw error;console.error(`School "${school.name}" (${school.key}) is not ready: ${startupDiagnostic(error)}`);}
  }
  startupStage='cleaning expired sessions and rate limits';
  await store.cleanup();
  const cleanup=setInterval(()=>store.cleanup().catch(()=>console.error('Session cleanup failed.')),15*60000);cleanup.unref();
  startupStage='creating the HTTP application';
  const server=createApp({config,store,schools,pins:createPinResolver({config,registry:schools})}).listen(config.port,()=>console.log(`Student SSO listening on port ${config.port} for ${config.schools.length} school${config.schools.length===1?'':'s'}${config.multiSchool?' (school PIN sign-in)':''}`));
  server.on('error',()=>{console.error('Student SSO could not listen on its configured port.');process.exit(1);});
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{clearInterval(cleanup);server.close(async()=>{await Promise.all([...pools.values()].map(pool=>pool.end()));process.exit(0);});setTimeout(()=>process.exit(1),10000).unref();});
}
start().catch(error=>{console.error(`Student SSO failed to start while ${startupStage}: ${startupDiagnostic(error)}`);process.exit(1);});
