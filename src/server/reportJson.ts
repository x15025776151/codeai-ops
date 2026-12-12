/** 模型回复 → 报告对象：剥掉 ```json 围栏与前后的说明文字，只取最外层 JSON 对象。 */
export function parseReportJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('报告不是 JSON 对象');
  try { return JSON.parse(trimmed.slice(start, end + 1)); }
  catch { throw new Error('报告不是合法的 JSON'); }
}
