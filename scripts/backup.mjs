// Shared by export-backup.mjs (run on the VM) and restore-encrypted-backup.mjs (the rehearsal).

import {DatabaseSync,backup} from 'node:sqlite';
import {chmod,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';

export async function verifyDatabase(path){
 const db=new DatabaseSync(path,{readOnly:true,timeout:2000});
 try{
  const integrity=db.prepare('PRAGMA integrity_check').all();
  if(integrity.length!==1||integrity[0].integrity_check!=='ok')throw new Error('SQLite integrity check failed');
  if(db.prepare('PRAGMA foreign_key_check').all().length)throw new Error('SQLite foreign-key check failed');
  return {schemaVersion:db.prepare('PRAGMA user_version').get().user_version,
   users:db.prepare('SELECT COUNT(*) n FROM user_config').get().n};
 }finally{db.close();}
}
export async function createConsistentBackup(source,destination){
 const db=new DatabaseSync(source,{readOnly:true,timeout:2000});
 try{await backup(db,destination);}finally{db.close();}
 await chmod(destination,0o600);
 const verification=await verifyDatabase(destination);
 const digest=createHash('sha256').update(await readFile(destination)).digest('hex');
 return {...verification,sha256:digest,createdAt:new Date().toISOString()};
}
