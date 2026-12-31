import { z } from 'zod';

export const name = z.string().trim().min(1).max(120);
export const host = z.string().regex(/^[a-zA-Z0-9._:-]{1,253}$/);
export const port = z.number().int().min(1).max(65535);
export const DEFAULT_ENVIRONMENT = 'default';
/** 资源组名大小写不敏感：统一去空白并转小写后再存储与比较。 */
export const normalizeEnvironmentName = (value: string) => value.trim().toLowerCase();
export const environmentName = z.string().trim().min(1).max(40).transform(normalizeEnvironmentName);

/** 统一 HTTP(S) 基础地址校验：只允许 http/https 协议，且禁止在 URL 中内嵌凭据。 */
export const httpBaseUrl = (label: string, maxLength = 2000) => z.string().trim().url().max(maxLength)
  .refine(value => /^https?:\/\//i.test(value), `${label}必须是 http 或 https`)
  .refine(value => { try { const url = new URL(value); return !url.username && !url.password; } catch { return false; } }, `${label}不能包含凭据`);

/** RFC 7230 头字段名（token）允许的字符，前后端共用同一规则。 */
export const HTTP_HEADER_NAME_REGEX = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
export const httpHeadersSchema = z.record(z.string(), z.string().max(1000))
  .superRefine((headers, ctx) => {
    for (const key of Object.keys(headers)) {
      if (!HTTP_HEADER_NAME_REGEX.test(key)) {
        ctx.addIssue({ code: 'custom', path: [key], message: `请求头名称 ${key} 不合法（只能包含字母、数字及常见头字段符号）` });
        return;
      }
    }
  });
