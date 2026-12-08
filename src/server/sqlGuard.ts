/** SQL guard supplementary to read-only DB accounts and database-side limits. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)?$/;
export function guardSelect(source: string, views: string[]): string {
  if (source.length > 1000 || /[\u0000-\u001f]/.test(source) || source.includes(';') || /(--|\/\*|\*\/|#)/.test(source)) throw new Error('Only one bounded SELECT statement is allowed');
  const match = /^\s*SELECT\s+([A-Za-z_*][A-Za-z_0-9]*(?:\s*,\s*[A-Za-z_][A-Za-z_0-9]*){0,7}|COUNT\s*\(\s*\*\s*\))\s+FROM\s+([A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)?)(?:\s+LIMIT\s+(\d{1,3}))?\s*$/i.exec(source);
  if (!match || !IDENTIFIER.test(match[2]) || !views.includes(match[2])) throw new Error('SELECT must specify columns from a configured diagnostic view');
  const columns = match[1].toUpperCase().replace(/\s+/g, '') === 'COUNT(*)' ? 'COUNT(*)' : match[1].split(',').map(item => item.trim()).join(', ');
  const limit = Math.max(1, Math.min(Number(match[3] || 20), 20));
  return `SELECT ${columns} FROM ${match[2]} LIMIT ${limit}`;
}
