// Migrate only existing curated WORDS, never AI-generated translations.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { WORDS } from '../modules/words.js';
import { reviewedMeanings } from '../modules/dictionary-learning.js';
import { openDictionaryStore } from '../dictionary-service/store.mjs';
const root=resolve(import.meta.dirname,'..'), dictionary=await openDictionaryStore();
const records=new Map(), skipped=[], conflicts=new Set();
for(const word of WORDS){
  const pattern=reviewedMeanings[word.id];
  const candidates=(await dictionary.lookup(word.japanese,word.reading,64)).filter((item)=>item.reading===word.reading && pattern?.test(item.gloss));
  const identities=new Map(candidates.map((item)=>[`${item.entryId}:${item.sense}:${item.reading}`,item]));
  if(identities.size!==1){skipped.push({id:word.id,reason:identities.size?'ambiguous':'not-exactly-matched'});continue;}
  const [key,candidate]=[...identities][0];
  const record={candidateKey:candidate.key,japanese:candidate.japanese,reading:candidate.reading,chinese:word.chinese,gloss:candidate.gloss,legacyWordId:word.id};
  if(records.has(key)&&records.get(key).chinese!==word.chinese){conflicts.add(key);skipped.push({id:word.id,reason:'conflicting-existing-meanings'});}
  else records.set(key,record);
}
for(const key of conflicts)records.delete(key);
const seed={schema:1,source:'legacy-curated-import',edition:dictionary.info.edition,
  wordsSha256:createHash('sha256').update(await readFile(resolve(root,'modules/words.js'))).digest('hex'),
  records:[...records.values()],skipped};
const destination=resolve(process.argv[2]||resolve(root,'evaluation/legacy-curated-glossary.json'));
await mkdir(dirname(destination),{recursive:true}); await writeFile(destination,JSON.stringify(seed,null,2)+'\n');
console.log(JSON.stringify({output:destination,records:seed.records.length,skipped:skipped.length,source:seed.source}));
