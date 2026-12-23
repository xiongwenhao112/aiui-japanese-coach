export class ServiceError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    Object.assign(this, { status, code, retryAfter });
  }
}
const busy = () => new ServiceError(429, 'SPEECH_BUSY', '发音服务繁忙，请稍后重试。', 3);

// Identical words share one job. Global bounds apply across all clients.
export function createVerifiedQueue(options = {}) {
  const concurrency = options.concurrency ?? 2;
  const maxQueued = options.maxQueued ?? 32;
  const maxPerOwner = options.maxPerOwner ?? 4;
  const queueTimeoutMs = options.queueTimeoutMs ?? 12000;
  const jobTimeoutMs = options.jobTimeoutMs ?? 30000;
  if (![concurrency, maxPerOwner, queueTimeoutMs, jobTimeoutMs].every((n) => Number.isInteger(n) && n > 0) ||
      !Number.isInteger(maxQueued) || maxQueued < 0) throw new Error('Invalid speech queue limits');
  const jobs = new Map();
  const waiting = [];
  let active = 0;
  let lastOwner;
  let closed = false;
  function pump() {
    while (!closed && active < concurrency && waiting.length) {
      const alternate = waiting.findIndex((job) => job.owner !== lastOwner);
      const [job] = waiting.splice(alternate < 0 ? 0 : alternate, 1);
      clearTimeout(job.queueTimer);
      job.active = true;
      lastOwner = job.owner;
      active++;
      let rejectTimeout;
      const timeout = new Promise((_, reject) => { rejectTimeout = reject; });
      const cancel = () => rejectTimeout(closed
        ? new ServiceError(503, 'SPEECH_STOPPING', '发音服务正在更新，请稍后重试。', 3)
        : new ServiceError(504, 'SPEECH_TIMEOUT', '发音准备超时，请重试。', 2));
      job.controller.signal.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(() => {
        rejectTimeout(new ServiceError(504, 'SPEECH_TIMEOUT', '发音准备超时，请重试。', 2));
        job.controller.abort();
      }, jobTimeoutMs);
      const work = Promise.resolve().then(() => job.work(job.controller.signal));
      Promise.race([work, timeout]).then(job.resolve, job.reject).finally(() => {
        clearTimeout(timer);
        job.controller.signal.removeEventListener('abort', cancel);
        active--;
        jobs.delete(job.key);
        pump();
      });
    }
  }
  return {
    run(key, owner, work) {
      if (closed) return Promise.reject(new ServiceError(503, 'SPEECH_STOPPING', '发音服务正在更新，请稍后重试。', 3));
      if (jobs.has(key)) return jobs.get(key).promise;
      if ((active >= concurrency && waiting.length >= maxQueued) ||
          [...jobs.values()].filter((job) => job.owner === owner).length >= maxPerOwner) return Promise.reject(busy());
      let resolve;
      let reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      const job = { key, owner, work, promise, resolve, reject, active: false, controller: new AbortController() };
      job.queueTimer = setTimeout(() => {
        const index = waiting.indexOf(job);
        if (index < 0) return;
        waiting.splice(index, 1);
        jobs.delete(key);
        reject(new ServiceError(503, 'SPEECH_QUEUE_TIMEOUT', '发音准备排队较久，请稍后重试。', 3));
      }, queueTimeoutMs);
      jobs.set(key, job);
      waiting.push(job);
      pump();
      return promise;
    },
    close() {
      closed = true;
      for (const job of jobs.values()) {
        job.controller.abort();
        if (!job.active) {
          clearTimeout(job.queueTimer);
          job.reject(new ServiceError(503, 'SPEECH_STOPPING', '发音服务正在更新，请稍后重试。', 3));
          jobs.delete(job.key);
        }
      }
      waiting.length = 0;
    },
    has(key) { return jobs.has(key); },
    stats() { return { active, queued: waiting.length, concurrency, maxQueued }; },
  };
}
