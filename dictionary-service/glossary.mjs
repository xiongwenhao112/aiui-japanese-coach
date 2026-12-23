import { mkdir, readFile, writeFile, rename, rm, open } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const feedbackCategories = ['object', 'meaning', 'pronunciation'];
export function identityKey(edition, candidate) {
  if (!/^[\w.-]{1,40}$/.test(edition) || !/^\d+$/.test(candidate.entryId) || !Number.isInteger(candidate.sense) || candidate.sense < 0 ||
    !/^[\u3041-\u3096ー・ ]{1,160}$/.test(candidate.reading)) throw Error('Invalid dictionary identity');
  return JSON.stringify([edition, candidate.entryId, candidate.sense, candidate.reading]);
}
const blank = () => ({ schema: 1, revision: 0, reviewed: {}, revoked: {}, feedback: [], audit: [] });
export async function openGlossary(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, 'glossary.json'), lock = join(directory, '.write-lock');
  async function read() {
    try {
      const state = JSON.parse(await readFile(path, 'utf8'));
      if (state.schema !== 1 || !Number.isSafeInteger(state.revision) || !state.reviewed || !Array.isArray(state.feedback) || !Array.isArray(state.audit)) throw Error('Invalid glossary');
      state.revoked ||= {};
      return state;
    } catch (error) { if (error.code === 'ENOENT') return blank(); throw error; }
  }
  async function transaction(action) {
    let handle;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { handle = await open(lock, 'wx', 0o600); break; }
      catch (error) { if (error.code !== 'EEXIST') throw error; await new Promise((resolve) => setTimeout(resolve, 20)); }
    }
    if (!handle) throw Error('Glossary is busy; inspect stale write lock after a crashed writer');
    try {
      await handle.writeFile(String(process.pid));
      const state = await read(), result = await action(state);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try { const output = await open(temporary, 'wx', 0o600); try { await output.writeFile(JSON.stringify(state)); await output.sync(); } finally { await output.close(); } await rename(temporary, path); }
      finally { await rm(temporary, { force: true }); }
      return result;
    } finally { await handle.close(); await rm(lock, { force: true }); }
  }
  return {
    read,
    async decorate(candidates, edition, snapshot) {
      snapshot ||= await read();
      return candidates.map((candidate) => {
        const record = snapshot.reviewed[identityKey(edition, candidate)];
        return { ...candidate, ...(record ? { reviewedChinese: { text: record.chinese, source: record.source || 'reviewed', version: String(snapshot.revision) } } : {}) };
      });
    },
    feedback(identity, category) {
      if (!feedbackCategories.includes(category)) throw Error('Invalid feedback category');
      return transaction((state) => {
        const key = identityKey(identity.edition, identity), previous = state.feedback.find((item) => item.key === key && item.category === category && item.status === 'pending');
        if (previous) { previous.count = Math.min(1000000, previous.count + 1); previous.lastAt = new Date().toISOString(); return { id: previous.id, status: 'pending' }; }
        if (state.feedback.length >= 5000) { const completed = state.feedback.findIndex((item) => item.status !== 'pending'); if (completed < 0) throw Error('Feedback queue full'); state.feedback.splice(completed, 1); }
        const item = { id: randomUUID(), key, candidateKey: identity.candidateKey, category, status: 'pending', count: 1, createdAt: new Date().toISOString() };
        state.feedback.push(item); return { id: item.id, status: 'pending' };
      });
    },
    importLegacy(records, provenance) {
      if (!Array.isArray(records) || records.length > 1000 || !/^[a-f0-9]{64}$/.test(provenance)) throw Error('Invalid legacy import');
      return transaction((state) => {
        let imported = 0;
        for (const record of records) {
          const key = identityKey(record.edition, record);
          if (!/^[^\r\n\t]{1,40}$/.test(record.chinese) || !/[\u3400-\u9fff]/.test(record.chinese)) throw Error('Invalid legacy Chinese');
          if (state.reviewed[key] || state.revoked[key]) continue; // Never overwrite explicit reviews or repeated imports.
          state.reviewed[key] = { chinese: record.chinese, source: 'legacy-curated-import', provenance, importedAt: new Date().toISOString() };
          imported++;
        }
        if (imported) { state.revision++; state.audit.push({ action: 'legacy-import', source: 'legacy-curated-import', provenance, imported, revision: state.revision, at: new Date().toISOString() }); }
        return { revision: state.revision, imported, skipped: records.length - imported };
      });
    },
    review(action, identity, { chinese = '', reviewer, reason, feedbackId } = {}) {
      if (!['approve', 'revoke', 'dismiss'].includes(action) || typeof reviewer !== 'string' || !reviewer.trim() || reviewer.length > 80 ||
        typeof reason !== 'string' || !reason.trim() || reason.length > 400) throw Error('Explicit reviewer and reason required');
      if (action === 'approve' && (!/^[^\r\n\t]{1,40}$/.test(chinese) || !/[\u3400-\u9fff]/.test(chinese))) throw Error('Short Chinese meaning required');
      return transaction((state) => {
        const key = identityKey(identity.edition, identity), feedback = feedbackId && state.feedback.find((item) => item.id === feedbackId);
        if (feedbackId && (!feedback || feedback.key !== key || feedback.status !== 'pending')) throw Error('Pending feedback identity mismatch');
        if (action === 'dismiss' && !feedback) throw Error('Pending feedback required');
        if (action === 'approve') { state.reviewed[key] = { chinese, source: 'reviewed', reviewer, reason, approvedAt: new Date().toISOString() }; delete state.revoked[key]; }
        if (action === 'revoke') { delete state.reviewed[key]; state.revoked[key] = { revision: state.revision + 1, at: new Date().toISOString() }; }
        if (action !== 'dismiss') state.revision++;
        if (feedback) feedback.status = action === 'dismiss' ? 'dismissed' : 'resolved';
        state.audit.push({ action, key, reviewer, reason, revision: state.revision, at: new Date().toISOString() });
        if (state.audit.length > 10000) state.audit.splice(0, state.audit.length - 10000);
        return { revision: state.revision, action, key };
      });
    },
  };
}
