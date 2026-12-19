import type {Config,QueryExecutor,SessionStore,SessionRecord} from './types.js';
import pg from 'pg';
import {ApiError} from './errors.js';
export function createPool(config:Config,databaseUrl=config.databaseUrl){if(!databaseUrl)throw new Error('A database URL is required.');return new pg.Pool({connectionString:databaseUrl,ssl:config.databaseSsl?{rejectUnauthorized:true}:false,max:5,connectionTimeoutMillis:10000,statement_timeout:10000});}
export function createStore(pool:QueryExecutor):SessionStore{return {
  async get(hash:string){const {rows}=await pool.query<SessionRecord>('select encrypted_data, expires_at from student_sso_private.sessions where token_hash=$1 and expires_at>now()',[hash]);return rows[0]||null;},
  async put(hash:string,data:string,expiresAt:number){await pool.query('insert into student_sso_private.sessions(token_hash,encrypted_data,expires_at) values ($1,$2,$3)',[hash,data,new Date(expiresAt)]);},
  async remove(hash:string){await pool.query('delete from student_sso_private.sessions where token_hash=$1',[hash]);},
  async limit(hash:string,max:number,windowMs:number){
    const {rows}=await pool.query<{attempts:number}>(`insert into student_sso_private.rate_limits as limits(bucket_hash,attempts,expires_at)
      values ($1,1,now()+$2 * interval '1 millisecond')
      on conflict(bucket_hash) do update set
        attempts=case when limits.expires_at<=now() then 1 else limits.attempts+1 end,
        expires_at=case when limits.expires_at<=now() then excluded.expires_at else limits.expires_at end
      returning attempts`,[hash,windowMs]);
    return rows[0].attempts<=max;
  },
  async cleanup(){await pool.query('delete from student_sso_private.sessions where expires_at<=now()');await pool.query('delete from student_sso_private.rate_limits where expires_at<=now()');},
};}
// Used when no school has a databaseUrl. Sessions live in each school's own project, so only the per-IP, PIN
// and cloud limits are kept here. They restart with the process and are per instance; the 5-try lock does not
// depend on them (it is in the school's database).
export function createMemoryStore(now:()=>number=Date.now,maxBuckets=100000):SessionStore{
  const buckets=new Map<string,{attempts:number;expires:number}>();
  const cleanup=async()=>{const time=now();for(const [key,bucket] of buckets)if(bucket.expires<=time)buckets.delete(key);};
  return {
    async get(){return null;},async remove(){},cleanup,
    async put(){throw new ApiError(503,'SERVICE_UNAVAILABLE','Student cloud is temporarily unavailable. Try again.');},
    async limit(hash,max,windowMs){
      let bucket=buckets.get(hash);
      if(!bucket||bucket.expires<=now()){
        if(!bucket&&buckets.size>=maxBuckets){await cleanup();if(buckets.size>=maxBuckets)buckets.delete(buckets.keys().next().value!);}
        bucket={attempts:0,expires:now()+windowMs};buckets.set(hash,bucket);
      }
      return ++bucket.attempts<=max;
    },
  };
}
