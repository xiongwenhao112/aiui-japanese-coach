import { openDictionaryStore } from './store.mjs';
import { openGlossary } from './glossary.mjs';

const [action, ...args] = process.argv.slice(2);
const values = {};
for (let i = 0; i < args.length; i += 2) {
  if (!/^--[a-z-]+$/.test(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(values, args[i].slice(2))) throw Error('Expected unique --option value pairs');
  values[args[i].slice(2)] = args[i + 1];
}
if (Object.keys(values).some((key) => !['directory', 'key', 'reading', 'edition', 'chinese', 'reviewed-by', 'reason', 'feedback-id'].includes(key))) throw Error('Unknown option');
const directory = values.directory || process.env.GLOSSARY_DIR;
if (!directory) throw Error('Set GLOSSARY_DIR or --directory');
const glossary = await openGlossary(directory);
if (action === 'list') console.log(JSON.stringify(await glossary.read(), null, 2));
else {
  let identity;
  if (action === 'approve') {
    const dictionary = await openDictionaryStore();
    if (values.edition !== dictionary.info.edition) throw Error('Explicit current --edition required');
    const candidate = await dictionary.resolveIdentity(values.key || '', values.reading);
    if (!candidate) throw Error('Exact candidate key/reading not found in this dictionary edition');
    identity = { ...candidate, candidateKey: candidate.key, edition: values.edition };
  } else {
    // Old-edition reports must remain dismissible after dictionary updates.
    if (!/^\d+:\d+:\d+$/.test(values.key || '')) throw Error('Exact --key required');
    const [entryId, , sense] = values.key.split(':');
    identity = { entryId, sense: Number(sense), reading: values.reading, edition: values.edition, candidateKey: values.key };
    const state = await glossary.read(), key = JSON.stringify([identity.edition, identity.entryId, identity.sense, identity.reading]);
    if (action === 'revoke' && !state.reviewed[key]) throw Error('No published meaning at this identity');
  }
  const result = await glossary.review(action, identity, {
    chinese: values.chinese, reviewer: values['reviewed-by'], reason: values.reason, feedbackId: values['feedback-id'],
  });
  console.log(JSON.stringify(result));
}
