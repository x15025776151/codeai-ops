const MAX_ANCHOR_STARTS = 64;
const VALID_JSON_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);

/** 模型回复 → 报告对象：支持纯 JSON、```json 围栏、剥离 <think> 块、说明文字夹杂 JSON 与保守语法修复，取最后一个可解析的对象。 */
export function parseReportJson(text: string): unknown {
  const trimmed = text.trim();
  const exact = parseObject(trimmed);
  if (exact !== undefined) return exact;

  const cleaned = stripThinkBlocks(trimmed);
  const exactCleaned = cleaned !== trimmed ? parseObject(cleaned) : undefined;
  if (exactCleaned !== undefined) return exactCleaned;

  const candidates = collectCandidates(cleaned);
  for (const candidate of candidates) {
    const parsed = parseObject(candidate);
    if (parsed !== undefined) return parsed;
  }
  for (const candidate of [cleaned, ...candidates]) {
    const parsed = parseObject(repairJson(candidate));
    if (parsed !== undefined) return parsed;
  }
  if (!cleaned.includes('{')) throw new Error('报告不是 JSON 对象');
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

/** 剥离推理模型内嵌在正文中的 <think>...</think>（含末尾未闭合的截断思考块）。 */
function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/gi, '')
    .trim();
}

function collectCandidates(text: string): string[] {
  const fenced: string[] = [];
  const fence = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (let match = fence.exec(text); match; match = fence.exec(text)) fenced.push(match[1].trim());
  const balanced = balancedObjects(text);
  const anchored = anchoredObjects(text);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const item of [...fenced.reverse(), ...balanced.reverse(), ...anchored.reverse()]) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    ordered.push(item);
  }
  return ordered;
}

/** 用开括号栈扫描文本中花括号配平的片段：仅在栈非空时跟踪字符串，避免外部说明里的孤立引号或未闭合花括号污染真正的 JSON。 */
function balancedObjects(text: string): string[] {
  const objects: string[] = [];
  const starts: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '{') {
      starts.push(i);
    } else if (ch === '}' && starts.length > 0) {
      const start = starts.pop()!;
      objects.push(text.slice(start, i + 1));
    } else if (ch === '"' && starts.length > 0) {
      inString = true;
    }
  }
  return objects;
}

/** 锚点兜底扫描：针对前置说明同时出现孤立 `{` 与孤立 `"` 的场景，从每个像 JSON 对象起点的 `{`（后接空白与 `"` 或 `}`）独立向后配平。 */
function anchoredObjects(text: string): string[] {
  const starts: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let j = i + 1;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === '"' || text[j] === '}') starts.push(i);
  }
  const found: Array<{ end: number; slice: string }> = [];
  for (const start of starts.slice(-MAX_ANCHOR_STARTS)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          found.push({ end: i + 1, slice: text.slice(start, i + 1) });
          break;
        }
      }
    }
  }
  found.sort((a, b) => a.end - b.end || a.slice.length - b.slice.length);
  return found.map(item => item.slice);
}

/** 保守 JSON 语法修复（仅在严格 JSON.parse 失败时调用）：修补字符串内未转义换行/控制字符/非法反斜杠转义，剥离字符串外注释与尾逗号。 */
function repairJson(text: string): string {
  const step1: string[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === undefined) {
          step1.push('\\\\');
        } else if (VALID_JSON_ESCAPES.has(next)) {
          step1.push('\\', next);
          i++;
        } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
          step1.push(text.slice(i, i + 6));
          i += 5;
        } else {
          step1.push('\\\\');
        }
      } else if (ch === '"') {
        inString = false;
        step1.push(ch);
      } else if (ch === '\n') {
        step1.push('\\n');
      } else if (ch === '\r') {
        step1.push('\\r');
      } else if (ch === '\t') {
        step1.push('\\t');
      } else if (ch.charCodeAt(0) < 0x20) {
        step1.push(`\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
      } else {
        step1.push(ch);
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      step1.push(ch);
    } else if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i++;
      if (i < text.length) step1.push('\n');
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      step1.push(ch);
    }
  }
  const normalized = step1.join('');
  const step2: string[] = [];
  inString = false;
  let escaped = false;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inString) {
      step2.push(ch);
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      step2.push(ch);
    } else if (ch === ',') {
      let j = i + 1;
      while (j < normalized.length && /\s/.test(normalized[j])) j++;
      if (normalized[j] === '}' || normalized[j] === ']') continue;
      step2.push(ch);
    } else {
      step2.push(ch);
    }
  }
  return step2.join('');
}
