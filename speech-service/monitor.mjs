import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

export function evaluateMonitor(health, metrics, previous = null) {
  const alerts = [];
  if (!health?.ok || !health.dictionaryConfigured) alerts.push('service-unhealthy');
  if (!metrics?.speech || !metrics?.queue || !metrics?.dailyBudget) return [...alerts, 'metrics-unavailable'];
  if (!metrics.dailyBudget.available) alerts.push('budget-unreadable');
  else if (metrics.dailyBudget.used / metrics.dailyBudget.limit >= .8) alerts.push('daily-budget-high');
  // Window statistics are bounded recent observations, not billing counters.
  if (metrics.speech.requests >= 10 && metrics.speech.serverErrors / metrics.speech.requests >= .1) alerts.push('speech-error-rate-high');
  if (metrics.speech.successfulLatency.count >= 10 && metrics.speech.successfulLatency.p95Ms > 15000) alerts.push('speech-latency-high');
  if (metrics.speech.rateLimited >= 5) alerts.push('requests-rate-limited');
  if (metrics.queue.queued > 0 && metrics.queue.queued >= Math.max(1, metrics.queue.maxQueued * .75)) alerts.push('queue-near-capacity');
  if (metrics.droppedRecords > 0 && (!previous || metrics.droppedRecords > (previous.droppedRecords || 0))) alerts.push('metrics-window-truncated');
  return alerts;
}
const safeReason = (error) => error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'timeout' : 'unavailable';
export async function sampleMonitor({ baseUrl = 'http://127.0.0.1:18790', token = '', directory = './var/monitor', request = fetch } = {}) {
  const target = new URL(baseUrl);
  if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname) ||
      target.username || target.password || target.search || target.hash || !['', '/'].includes(target.pathname)) throw new Error('Monitor requires a local HTTP origin');
  const root = resolve(directory);
  await mkdir(root, { recursive: true, mode: 0o700 });
  let previous = null;
  try { previous = JSON.parse(await readFile(join(root, 'status.json'), 'utf8')); } catch {}
  const load = async (path) => {
    try {
      const response = await request(new URL(path, target), { headers: token ? { 'X-Monitor-Token': token } : {}, signal: AbortSignal.timeout(5000), redirect: 'error' });
      if (!response.ok) return { error: `http-${response.status}` };
      const text = await response.text();
      if (text.length > 65536) return { error: 'oversized' };
      return JSON.parse(text);
    } catch (error) { return { error: safeReason(error) }; }
  };
  const [health, metrics] = await Promise.all([load('/health'), load('/internal/metrics')]);
  const currentAlerts = evaluateMonitor(health, metrics, previous?.metrics);
  const oldAlerts = new Set(previous?.alerts || []);
  const transitions = [ ...currentAlerts.filter((name) => !oldAlerts.has(name)).map((name) => ({ state: 'firing', name })),
    ...[...oldAlerts].filter((name) => !currentAlerts.includes(name)).map((name) => ({ state: 'resolved', name })) ];
  const checkedAt = new Date().toISOString();
  let history = [];
  try { history = JSON.parse(await readFile(join(root, 'alerts.json'), 'utf8')); if (!Array.isArray(history)) history = []; } catch {}
  history.push(...transitions.map((item) => ({ ...item, checkedAt })));
  const status = { schema: 1, checkedAt, ok: !currentAlerts.length, alerts: currentAlerts, health, metrics };
  for (const [name, value] of [['status.json', status], ['alerts.json', history.slice(-200)]]) {
    const temporary = join(root, `${name}.${randomUUID()}.tmp`);
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await rename(temporary, join(root, name));
  }
  return { checkedAt, ok: status.ok, alerts: currentAlerts, transitions };
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const result = await sampleMonitor({ baseUrl: process.env.SPEECH_MONITOR_ORIGIN || 'http://127.0.0.1:18790',
    token: process.env.SPEECH_MONITOR_TOKEN || '', directory: process.env.SPEECH_MONITOR_DIR || './var/monitor' });
  console.log(JSON.stringify({ event: 'monitor', ...result }));
  process.exitCode = result.ok ? 0 : 1;
}
