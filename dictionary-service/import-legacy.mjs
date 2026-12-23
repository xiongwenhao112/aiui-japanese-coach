import { readFile } from 'node:fs/promises';
import { openGlossary } from './glossary.mjs';
import { openDictionaryStore } from './store.mjs';
const [seedPath,directory=process.env.GLOSSARY_DIR]=process.argv.slice(2);
if(!seedPath||!directory)throw Error('Usage: node dictionary-service/import-legacy.mjs seed.json [glossary-directory]');
const seed=JSON.parse(await readFile(seedPath,'utf8'));
if(seed.schema!==1||seed.source!=='legacy-curated-import'||!Array.isArray(seed.records)||seed.records.length>1000||!/^[a-f0-9]{64}$/.test(seed.wordsSha256))throw Error('Invalid legacy seed');
const dictionary=await openDictionaryStore();
if(seed.edition!==dictionary.info.edition)throw Error('Legacy seed edition mismatch; regenerate and inspect');
const checked=[],seen=new Set();
for(const row of seed.records){
  const candidate=await dictionary.resolveIdentity(row.candidateKey,row.reading);
  if(!candidate||candidate.gloss!==row.gloss||!row.legacyWordId)throw Error('Legacy candidate/reading/gloss mismatch');
  const key=`${candidate.entryId}:${candidate.sense}:${candidate.reading}`;
  if(seen.has(key))throw Error('Duplicate legacy identity');seen.add(key);
  checked.push({...candidate,edition:seed.edition,chinese:row.chinese});
}
const glossary=await openGlossary(directory);
console.log(JSON.stringify(await glossary.importLegacy(checked,seed.wordsSha256)));
