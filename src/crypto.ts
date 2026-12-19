import type {StudentSession} from './types.js';
import {randomBytes,createHash,createCipheriv,createDecipheriv,timingSafeEqual} from 'node:crypto';
export const randomToken=()=>randomBytes(32).toString('base64url');
export const digest=(value:string)=>createHash('sha256').update(value).digest('hex');
export function equalToken(a:unknown,b:unknown){return typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));}
// Separate purposes: a session record copied out of the session database is never a valid cookie.
const DATABASE_SESSION='technikh-student-session-v1';export const COOKIE_SESSION='technikh-student-cookie-v1';
export function seal(value:unknown,key:Buffer,purpose=DATABASE_SESSION){
  const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(Buffer.from(purpose));
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');
}
export function unseal(value:string,key:Buffer,purpose=DATABASE_SESSION):StudentSession{
  const buffer=Buffer.from(value,'base64'),decipher=createDecipheriv('aes-256-gcm',key,buffer.subarray(0,12));
  decipher.setAAD(Buffer.from(purpose));decipher.setAuthTag(buffer.subarray(12,28));
  const decoded:unknown=JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)),decipher.final()]).toString('utf8'));
  if(!decoded||typeof decoded!=='object')throw new Error('Invalid session.');
  const session=decoded as Partial<StudentSession>;
  if(session.format!==2||typeof session.project!=='string'||typeof session.schoolId!=='string'||typeof session.studentId!=='string'||typeof session.fingerprint!=='string'||typeof session.csrf!=='string'||typeof session.expiresAt!=='number'||!['undefined','string'].includes(typeof session.rpcToken))throw new Error('Invalid session.');
  return session as StudentSession;
}
