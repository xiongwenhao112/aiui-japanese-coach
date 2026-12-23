// Read-only audit of saved synthetic runs against the full local dictionary.
// No model calls, no edits to production dictionaries, no audio certification.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { dictionaryBucket, entryCandidates } from '../modules/dictionary.js';
import { alignRomaji, kanaRomaji } from '../modules/pronunciation.js';
import { partOfSpeech } from '../modules/part-of-speech.js';
const root=resolve(import.meta.dirname,'..');
const input=resolve(process.argv[2]||resolve(root,'output/synthetic-evaluation-0.8.0/final/report.json'));
const output=resolve(process.argv[3]||resolve(root,'output/release-0.8.0/field-audit.json'));
const bytes=await readFile(input), report=JSON.parse(bytes);
const manifestBytes=await readFile(resolve(root,'assets/dictionary/manifest.json')),manifest=JSON.parse(manifestBytes);
if(manifest.entries<200000||manifest.partial)throw Error('Full local dictionary required');
const seed=JSON.parse(await readFile(resolve(root,'evaluation/legacy-curated-glossary.json')));
if(seed.edition!==manifest.edition)throw Error('Legacy source edition mismatch');
const identity=(edition,id,sense,reading)=>JSON.stringify([edition,id,sense,reading]);
const legacy=new Map(seed.records.map((row)=>{const [id,,sense]=row.candidateKey.split(':');return[identity(seed.edition,id,Number(sense),row.reading),row];}));
const shards=new Map();
async function entryById(id){const bucket=dictionaryBucket(id,manifest.buckets);if(!shards.has(bucket)){const module=await import(`../assets/dictionary/entries-${String(bucket).padStart(3,'0')}.js`);shards.set(bucket,module.default());}return shards.get(bucket)[id];}
const sameTags=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&JSON.stringify([...new Set(a)].sort())===JSON.stringify([...new Set(b)].sort());
const records=[];
for(const run of report.records){
  for(const [cardIndex,card]of run.cards.entries()){
    const group=card.dictionaryStatus==='matched'?'dictionary-matched':card.dictionaryStatus==='ai'?'ai-supplement':'unconfirmed';
    const result={runId:run.id,sceneId:run.sceneId,cardIndex,group,loadState:card.loadState,japanese:card.japanese,reading:card.reading,romaji:card.romaji,chinese:card.chinese,partOfSpeech:card.partOfSpeech||'',dictionaryCandidate:card.dictionaryCandidate||'',checks:{},issues:[]};
    const check=(field,status,expected,reason)=>{result.checks[field]={status,...(expected!==undefined?{expected}:{}),...(reason?{reason}:{})};if(status==='fail')result.issues.push({field,expected,actual:field==='candidateIdentity'?card.dictionaryCandidate:field==='hiragana'?card.reading:field==='posTags'?card.dictionaryPos:field==='posDisplay'?card.partOfSpeech:card[field],reason});};
    if(group==='dictionary-matched'){
      const match=/^(\d+):(\d+):(\d+)$/.exec(card.dictionaryCandidate||'');
      const entry=match&&await entryById(match[1]);
      const candidates=entry?entryCandidates(entry,match[1],card.japanese):[];
      const candidate=candidates.find((item)=>item.key===card.dictionaryCandidate);
      const keyValid=Boolean(match&&entry&&entry.r[Number(match[2])]&&entry.s[Number(match[3])]);
      const identityValid=keyValid&&card.dictionaryEntryId===match[1]&&card.dictionarySense===Number(match[3])&&card.dictionaryEdition===manifest.edition;
      check('candidateIdentity',identityValid?'pass':'fail',undefined,'entryId/readIndex/sense exist, card metadata and dictionary edition agree');
      check('japanese',candidate?.japanese===card.japanese?'pass':'fail',candidate?.japanese,'exact spelling is legal for the selected reading/sense under local restrictions');
      check('hiragana',candidate&&candidate.reading===card.reading?'pass':'fail',candidate?.reading,'normalized selected dictionary reading');
      check('posTags',candidate&&sameTags(card.dictionaryPos,candidate.pos)?'pass':'fail',candidate?.pos,'raw tags belong to selected sense');
      check('posDisplay',candidate&&card.partOfSpeech===partOfSpeech(candidate.pos)?'pass':'fail',candidate?partOfSpeech(candidate.pos):undefined,'project mapping of selected sense POS, not a contextual POS disambiguation');
      check('englishGloss',candidate?.gloss===card.dictionaryGloss?'pass':'fail',candidate?.gloss,'full selected dictionary gloss');
      const reviewed=legacy.get(identity(card.dictionaryEdition,card.dictionaryEntryId,card.dictionarySense,card.reading));
      if(reviewed&&identityValid&&candidate){check('chinese',card.chinese===reviewed.chinese?'pass':'review-required',reviewed.chinese,card.chinese===reviewed.chinese?'exact match to existing legacy-curated-import Chinese; not a new human review':'differs from existing curated Chinese; synonyms/subtypes require review');result.checks.chinese.source='legacy-curated-import';}
      else check('chinese','pending-human-review',undefined,'no existing curated Chinese at the exact edition/entry/sense/reading');
    }else{
      for(const field of ['candidateIdentity','japanese','hiragana','posTags','posDisplay','englishGloss'])check(field,group==='ai-supplement'?'pending-human-review':'unconfirmed',undefined,group==='ai-supplement'?'AI supplement has no dictionary-certified identity':'word remains unconfirmed; not counted as correct');
      check('chinese','pending-human-review',undefined,'no reviewed dictionary identity');
    }
    if(group==='unconfirmed')check('romaji','unconfirmed',undefined,'no confirmed reading to audit');
    else {const fallback=kanaRomaji(card.reading);const allowed=typeof card.romaji==='string'&&card.romaji.trim()&&card.romaji!=='暂缺'&&fallback&&alignRomaji(card.reading,card.romaji)===card.romaji.trim();check('romaji',allowed?'pass':'fail',fallback,'project conservative Hepburn; existing aligned macron/ou notation allowed; no accent or audio check');}
    records.push(result);
  }
}
const fields=['candidateIdentity','japanese','hiragana','posTags','posDisplay','englishGloss','romaji','chinese'];
const statuses=['pass','fail','review-required','pending-human-review','unconfirmed'];
const summary=Object.fromEntries(fields.map((field)=>{const counts=Object.fromEntries(statuses.map((status)=>[status,records.filter((row)=>row.checks[field].status===status).length]));return[field,{...counts,checked:counts.pass+counts.fail,coverage:(counts.pass+counts.fail)/records.length,passRateAmongChecked:counts.pass+counts.fail?counts.pass/(counts.pass+counts.fail):null}];}));
const mismatch=records.filter((row)=>row.issues.length),ai=records.filter((row)=>row.group==='ai-supplement'),pending=records.filter((row)=>row.group==='unconfirmed');
const modelRules=[
  {code:'context-pos',matches:(row)=>row.group==='dictionary-matched'&&row.partOfSpeech.includes(' / '),note:'词性忠实于词典，但同一词义包含多个用法；实物照片教学可优先展示名词。此项是上下文呈现复核，不是词典一致性错误。'},
  {code:'specific-chinese-generic-japanese',matches:(row)=>(row.japanese==='ランプ'&&['台灯','落地灯'].includes(row.chinese))||(row.japanese==='箱'&&row.chinese==='木箱')||(row.japanese==='スパナ'&&row.chinese==='活动扳手')||(row.japanese==='テーブル'&&row.chinese==='餐桌'),note:'中文含种类/材质等更具体限定，日文及所选英文释义较泛。需人工核对照片与教学粒度；自动词典匹配不能证明这组中文与日文完全等义。'},
  {code:'ai-composed-name',matches:(row)=>row.group==='ai-supplement'&&/化粧水|石鹸|ナイトスタンド/.test(row.japanese),note:'该名称为AI补充，成分/用途的具体判断与日语常用表达尚未由词典或人工确认；罗马字机械一致不构成读音/释义认证。'},
];
const modelReviewNotes=modelRules.map((rule)=>({code:rule.code,source:'model-reviewed',humanReviewed:false,notCountedAsAutomaticFailure:true,note:rule.note,cards:records.filter(rule.matches).map(({runId,cardIndex,japanese,chinese,partOfSpeech})=>({runId,cardIndex,japanese,chinese,partOfSpeech}))})).filter((note)=>note.cards.length);
const result={schema:1,kind:'saved-synthetic-card-field-audit',generatedAt:new Date().toISOString(),input,inputSha256:createHash('sha256').update(bytes).digest('hex'),dictionary:{edition:manifest.edition,entries:manifest.entries,manifestSha256:createHash('sha256').update(manifestBytes).digest('hex')},scope:'Read-only automatic field consistency against full local JMdict and existing 25 legacy curated Chinese meanings. Not physical glasses, human-ground-truth recognition, native-speaker review or pronunciation certification.',humanVerified:false,paidModelCalls:0,modelReviewNotes,runs:report.records.length,total:records.length,groups:{matched:records.length-ai.length-pending.length,ai:ai.length,unconfirmed:pending.length},fieldSummary:summary,automaticMismatchCards:mismatch.length,mismatches:mismatch.map(({runId,cardIndex,japanese,issues})=>({runId,cardIndex,japanese,issues})),aiCards:ai.map(({runId,cardIndex,japanese,reading,chinese})=>({runId,cardIndex,japanese,reading,chinese})),unconfirmedCards:pending.map(({runId,cardIndex,japanese,reading,chinese})=>({runId,cardIndex,japanese,reading,chinese})),records};
await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({output,total:result.total,groups:result.groups,fieldSummary:summary,mismatches:result.mismatches},null,2));
