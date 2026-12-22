import { skillManifestSchema, type SkillManifest } from '../shared/contracts.js';
import type { ModelConfigService } from './modelConfig.js';
import { parseFrontmatter } from './skills.js';

const DRAFT_PROMPT = `You extract configuration from a SKILL.md procedure. Return ONLY a JSON object, no markdown.
Shape:
{"description":"one line","inputs":{"type":"object","properties":{"key":{"type":"string|number|integer|boolean","title":"label","description":"hint","scope":"environment|query","required":true,"default":"optional"}}},"capabilities":[{"id":"short-id","type":"http-json","auth":"none|cookie|bearer","description":"why"}]}
Rules:
- scope=environment for fixed per-environment values such as appid, cluster, host, orgId, datasource uid.
- scope=query for per-question values such as time range, metric, service.
- The inputs JSON is free-form: you may add custom fields or nested structures beyond the example shape; the operator will edit it before saving.
- Do not include secrets or endpoint URLs as inputs.
- Declare an http-json capability only when the procedure calls an HTTP API; auth is cookie/bearer if the procedure requires a credential header.
- Keep property keys as short lower camel identifiers.`;

export async function draftSkillManifest(instructions: string, modelConfig: ModelConfigService): Promise<{ manifest: SkillManifest; warning?: string }> {
  const frontmatter = parseFrontmatter(instructions);
  const fallback = skillManifestSchema.parse({
    ...(frontmatter.name ? { name: frontmatter.name } : {}),
    description: frontmatter.description ?? '',
    inputs: { type: 'object', properties: {} },
    capabilities: [],
  });
  try {
    const { protocol, baseUrl, model, apiKey } = await modelConfig.resolveModel();
    const base = baseUrl.replace(/\/+$/, '');
    const official = /^https:\/\/api\.anthropic\.com(?:[/:]|$)/i.test(baseUrl);
    const url = protocol === 'openai-chat'
      ? (/\/chat\/completions$/.test(base) ? base : /\/v\d+$/.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`)
      : `${base}/v1/messages`;
    const headers: Record<string, string> = protocol === 'openai-chat'
      ? { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
      : { 'content-type': 'application/json', ...(official ? { 'x-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }), 'anthropic-version': '2023-06-01' };
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, max_tokens: 2000, messages: [{ role: 'user', content: `${DRAFT_PROMPT}\n\nSKILL.md:\n${instructions.slice(0, 24_000)}` }] }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) return { manifest: fallback, warning: `模型提取参数失败（HTTP ${response.status}），请手动补充参数定义` };
    const result = await response.json() as { content?: Array<{ type?: string; text?: string }>; choices?: Array<{ message?: { content?: string } }> };
    const text = protocol === 'openai-chat'
      ? result.choices?.[0]?.message?.content ?? ''
      : result.content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('') ?? '';
    const json = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const parsed = skillManifestSchema.safeParse(JSON.parse(json));
    if (!parsed.success) return { manifest: fallback, warning: '模型返回的参数定义不符合契约，请手动修改' };
    return { manifest: { ...parsed.data, ...(frontmatter.name ? { name: frontmatter.name } : {}) } };
  } catch (error) {
    return { manifest: fallback, warning: `模型提取参数失败，请手动补充：${error instanceof Error ? error.message : '未知错误'}` };
  }
}
