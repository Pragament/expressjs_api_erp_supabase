import type {Config,QueryExecutor,StudentRow,Identity,School} from './types.js';
import type {CountryCode} from 'libphonenumber-js';
import {parsePhoneNumberWithError,isSupportedCountry} from 'libphonenumber-js/max';
import {createHmac,hkdfSync} from 'node:crypto';
import {ApiError} from './errors.js';
export const MISMATCH='Unable to verify these details. Check your admission number and registered phone number, or contact the school.';
export const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function normalizePhone(value:unknown,country:CountryCode):string{
  if(typeof value!=='string'||value.length>64||!/^\+?[\d ()-]+$/.test(value.trim()))throw new ApiError(400,'INVALID_PHONE','Enter one valid registered phone number without an extension.');
  try{const phone=parsePhoneNumberWithError(value.trim(),{defaultCountry:country,extract:false});if(!phone.isValid()||phone.ext)throw new Error();return phone.number;}
  catch{throw new ApiError(400,'INVALID_PHONE','Enter one valid registered phone number.');}
}
export function validateAdmission(value:unknown):string{
  if(typeof value!=='string'||value.length>128||!value.trim()||Array.from(value).some(char=>{const code=char.codePointAt(0)!;return code<32||(code>=127&&code<=159);}))throw new ApiError(400,'INVALID_LOGIN','Enter a valid admission number.');
  return value.trim();
}
export function identityTag(config:Config,purpose:string,values:unknown):string{
  const key=hkdfSync('sha256',config.encryptionKey,Buffer.alloc(0),`technikh-sso-${purpose}-v2`,32);
  return createHmac('sha256',Buffer.from(key)).update(JSON.stringify(values)).digest('base64url');
}
// Opaque account ID shown to the apps. Both modes use it, so switching a school keeps students' local associations.
export const accountKey=(config:Config,project:string,schoolId:string,id:string)=>identityTag(config,'account',[project,schoolId,id]);
export function createIdentity({pool,config,school=config.schools[0]}:{pool:QueryExecutor;config:Config;school?:School}):Identity{
  if(!isSupportedCountry(school.phoneCountry))throw new Error('Invalid school phone country.');
  // Tags include the project and school, so the same student UUID in two schools never shares an account key.
  const fingerprint=(row:StudentRow)=>identityTag(config,'credentials',[school.project,school.schoolId,row.id,row.admission_number,row.phone_e164]);
  return {
    fingerprint,
    accountKey:(row:StudentRow)=>accountKey(config,school.project,school.schoolId,row.id),
    async verify(admission:unknown,phone:unknown){
      const canonicalAdmission=validateAdmission(admission),canonicalPhone=normalizePhone(phone,school.phoneCountry);
      const {rows}=await pool.query<StudentRow>('select * from student_sso_private.lookup_login_student($1::uuid,$2::text)',[school.schoolId,canonicalAdmission]);
      if(rows.length!==1||!rows[0].phone_e164||rows[0].phone_e164!==canonicalPhone)return null;
      return rows[0];
    },
    async current(id:string){
      if(!UUID.test(id||''))return null;
      const {rows}=await pool.query<StudentRow>('select * from student_sso_private.lookup_session_student($1::uuid,$2::uuid)',[school.schoolId,id]);
      return rows.length===1&&rows[0].phone_e164?rows[0]:null;
    },
  };
}
