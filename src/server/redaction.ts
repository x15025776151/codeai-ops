export function redact(value: string) {
  return value
    .replace(/-----BEGIN [^-]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-]+PRIVATE KEY-----|$)/g, '[REDACTED KEY]')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/=_.-]+/gi, '$1 [REDACTED]')
    .replace(/((?:password|passwd|passphrase|api[_-]?key|secret|token|cookie|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi, '$1[REDACTED]')
    .replace(/:\/\/[^\s/@:]+:[^\s/@]+@/g, '://[REDACTED]@')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]');
}
export function excerpt(value: unknown, maxBytes = 8192) {
  const text = redact(typeof value === 'string' ? value : JSON.stringify(value));
  const buf = Buffer.from(text);
  return buf.length <= maxBytes ? text : `${buf.subarray(0, maxBytes - 24).toString('utf8')}\n[OUTPUT TRUNCATED]`;
}
