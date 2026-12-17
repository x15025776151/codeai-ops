/** 模型回复 → 报告对象：支持纯 JSON、```json 围栏与夹在说明文字中的 JSON，取最后一个可解析的对象。 */
export function parseReportJson(text: string): unknown {
  const trimmed = text.trim();
  const exact = parseObject(trimmed);
  if (exact !== undefined) return exact;
  const fenced: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (let match = fence.exec(trimmed); match; match = fence.exec(trimmed)) fenced.push(match[1]);
  for (const candidate of [...fenced.reverse(), ...balancedObjects(trimmed).reverse()]) {
    const parsed = parseObject(candidate);
    if (parsed !== undefined) return parsed;
  }
  if (!trimmed.includes('{')) throw new Error('报告不是 JSON 对象');
  throw new Error('报告不是合法的 JSON');
}

function parseObject(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 扫描文本中花括号配平的片段（跳过字符串字面量内的括号）。 */
function balancedObjects(text: string): string[] {
  const objects: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}
