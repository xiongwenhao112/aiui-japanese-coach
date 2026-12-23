// Bind the record to its originating run before sending. Failed/timed-out
// requests are attempts too; store only safe status and elapsed time.
export async function recordModelAttempt(records, operation, clock = () => performance.now()) {
  const started = clock();
  const record = { status: 'pending', elapsedMs: null };
  records.push(record);
  try {
    const result = await operation(record);
    record.status = 'success';
    return result;
  } catch (error) {
    record.status = 'error';
    record.error = ['AbortError', 'TimeoutError'].includes(error?.name) ? 'TIMEOUT_OR_CANCELLED'
      : /^VISION_HTTP_\d{3}$/.test(error?.message || '') || error?.message === 'VISION_RESPONSE_FORMAT'
        ? error.message : 'MODEL_REQUEST_FAILED';
    throw error;
  } finally { record.elapsedMs = Math.max(0, Math.round(clock() - started)); }
}
