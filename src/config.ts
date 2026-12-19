import type {Config,School} from './types.js';
import type {CountryCode} from 'libphonenumber-js';
import {readFileSync} from 'node:fs';
import {isSupportedCountry} from 'libphonenumber-js/max';
import {UUID} from './studentIdentity.js';
const defaults=['https://slidestudio.technikh.com','https://htmlstudio.technikh.com','https://sheetstudio.technikh.com','https://levelup.technikh.com'];
const PIN_SERVICE='https://expressjs-api-intranet-nameserver.onrender.com/api/config/get';
const validOrigin=(url:URL)=>!url.hostname.includes('*')&&url.origin===url.href.replace(/\/$/,'')&&!url.username&&!url.password;
function checkDatabaseUrl(value:unknown,name:string):string{
  if(typeof value!=='string'||!value)throw new Error(`${name} is required.`);
  let database;try{database=new URL(value);}catch{throw new Error(`${name} must be a PostgreSQL URL.`);}
  if(!['postgres:','postgresql:'].includes(database.protocol)||[...database.searchParams.keys()].some(key=>key.toLowerCase().startsWith('ssl')))throw new Error(`Use a PostgreSQL ${name} without SSL query parameters; configure DATABASE_SSL instead.`);
  return value;
}
// Only the public browser key belongs here. A secret or service_role key would bypass every database rule.
function checkPublishableKey(value:unknown,name:string):string{
  const key=typeof value==='string'?value.trim():'';
  if(/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))return key;
  let role;try{if(/^[\w-]+\.[\w-]+\.[\w-]+$/.test(key))role=JSON.parse(Buffer.from(key.split('.')[1],'base64url').toString('utf8')).role;}catch{/* Rejected below. */}
  if(role!=='anon')throw new Error(`${name} must be the project’s publishable (anon) key, never a secret or service_role key. Or set databaseUrl.`);
  return key;
}
// Never include a database URL in these messages: they can reach logs.
function checkSchool(raw:Record<string,unknown>,label:string,allowRpc=false):School{
  let supabase;try{supabase=new URL(String(raw.supabaseUrl||''));}catch{throw new Error(`${label}: supabaseUrl must be an HTTPS origin.`);}
  if(!validOrigin(supabase)||supabase.protocol!=='https:')throw new Error(`${label}: supabaseUrl must be an HTTPS origin.`);
  // Without databaseUrl only supabaseUrl and publishableKey are required. The database finds the student's
  // school, and phoneCountry (used for numbers typed without +country) defaults to IN.
  const rpcMode=allowRpc&&(raw.databaseUrl===undefined||raw.databaseUrl===null||raw.databaseUrl==='');
  const schoolId=raw.schoolId??(rpcMode?'':undefined),phoneCountry=raw.phoneCountry??(rpcMode?'IN':undefined);
  if(!(rpcMode&&schoolId==='')&&(typeof schoolId!=='string'||!UUID.test(schoolId)))throw new Error(`${label}: schoolId must be the school UUID.`);
  if(typeof phoneCountry!=='string'||!isSupportedCountry(phoneCountry))throw new Error(`${label}: set phoneCountry to the school’s confirmed country code.`);
  const name=typeof raw.name==='string'&&raw.name.trim()?raw.name.trim().slice(0,100):supabase.hostname;
  return {key:supabase.hostname,name,project:supabase.origin,schoolId:schoolId.toLowerCase(),phoneCountry:phoneCountry as CountryCode,...(rpcMode?{publishableKey:checkPublishableKey(raw.publishableKey??raw.anonKey,`${label}: publishableKey`)}:{databaseUrl:checkDatabaseUrl(raw.databaseUrl,`${label}: databaseUrl`)})};
}
function readSchoolsFile(path:string):School[]{
  let parsed:unknown;try{parsed=JSON.parse(readFileSync(path,'utf8'));}catch{throw new Error('SCHOOLS_FILE must point to a readable JSON file.');}
  const list=(parsed as {schools?:unknown})?.schools;
  if(!Array.isArray(list)||!list.length)throw new Error('SCHOOLS_FILE must contain a non-empty "schools" array.');
  const schools=list.map((raw,index)=>{if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error(`School ${index+1} must be an object.`);return checkSchool(raw as Record<string,unknown>,`School ${index+1}`,true);});
  // A PIN resolves to a project, so each project may appear once.
  if(new Set(schools.map(school=>school.project)).size!==schools.length)throw new Error('Each Supabase project may appear only once in SCHOOLS_FILE.');
  return schools;
}
export function readConfig(env:NodeJS.ProcessEnv=process.env):Config{
  const production=env.NODE_ENV==='production';
  const publicUrl=new URL(env.SSO_PUBLIC_URL||'http://localhost:3001');
  if(!validOrigin(publicUrl)||(production&&(publicUrl.protocol!=='https:'||!publicUrl.hostname.endsWith('.technikh.com'))))throw new Error('Set SSO_PUBLIC_URL to a dedicated HTTPS *.technikh.com origin in production.');
  const origins=(env.ALLOWED_ORIGINS||defaults.join(',')).split(',').map(s=>s.trim());
  for(const origin of origins){const url=new URL(origin);if(!validOrigin(url)||url.origin!==origin||(production&&(url.protocol!=='https:'||!url.hostname.endsWith('.technikh.com'))))throw new Error('ALLOWED_ORIGINS must contain exact allowed origins, without paths or wildcards.');}
  const encryptionKey=Buffer.from(env.SESSION_ENCRYPTION_KEY||'','base64');
  if(encryptionKey.length!==32)throw new Error('SESSION_ENCRYPTION_KEY must decode to 32 random bytes.');
  const hours=Number(env.SESSION_HOURS||8),trustProxy=Number(env.TRUST_PROXY_HOPS||0),port=Number(env.PORT||3001);
  if(!Number.isFinite(hours)||hours<.1||hours>24||!Number.isInteger(trustProxy)||trustProxy<0||trustProxy>10||!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid session, port or proxy configuration.');
  const multiSchool=Boolean(env.SCHOOLS_FILE);
  // Multi-school: schools come from a private server-side file, each with a databaseUrl or only a publishable key.
  // Single school: the original SUPABASE_URL/SCHOOL_ID/PHONE_DEFAULT_COUNTRY/DATABASE_URL settings, unchanged.
  const schools=multiSchool?readSchoolsFile(env.SCHOOLS_FILE!):[checkSchool({supabaseUrl:env.SUPABASE_URL,schoolId:env.SCHOOL_ID,phoneCountry:env.PHONE_DEFAULT_COUNTRY,databaseUrl:env.DATABASE_URL,name:'School'},'This school')];
  // The central session database is needed only while some school still uses databaseUrl.
  const usesDatabase=schools.some(school=>school.databaseUrl);
  const sessionDatabaseUrl=!usesDatabase?undefined:multiSchool?checkDatabaseUrl(env.SESSION_DATABASE_URL,'SESSION_DATABASE_URL'):schools[0].databaseUrl;
  if(production&&usesDatabase&&env.DATABASE_SSL!=='true')throw new Error('Production requires DATABASE_SSL=true with certificate verification.');
  const pinService=new URL(env.PIN_SERVICE_URL||PIN_SERVICE);
  if(pinService.username||pinService.password||pinService.hash||(pinService.protocol!=='https:'&&!(!production&&['localhost','127.0.0.1'].includes(pinService.hostname))))throw new Error('PIN_SERVICE_URL must be an HTTPS URL.');
  const apps={slidestudio:env.SLIDESTUDIO_RPC??'slide_studio_student_action',htmlstudio:env.HTMLSTUDIO_RPC||'',sheetstudio:env.SHEETSTUDIO_RPC||'',levelup:env.LEVELUP_RPC||''};
  for(const rpc of Object.values(apps))if(rpc&&!/^[a-z][a-z0-9_]{0,62}$/.test(rpc))throw new Error('Invalid configured RPC name.');
  const first=schools[0];
  return {production,publicUrl:publicUrl.origin,origins,project:first.project,schoolId:first.schoolId,phoneCountry:first.phoneCountry,encryptionKey,sessionMs:hours*3600000,trustProxy,port,databaseUrl:first.databaseUrl,databaseSsl:env.DATABASE_SSL==='true',apps,multiSchool,schools,sessionDatabaseUrl,pinServiceUrl:pinService.href};
}
