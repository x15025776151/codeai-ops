import { randomBytes, timingSafeEqual } from 'node:crypto';

/** 启动时生成高熵访问令牌（base64url，43 字符）。 */
export function createApiToken(): string {
  return randomBytes(32).toString('base64url');
}

/** 校验 `Authorization: Bearer <token>`；长度不等直接拒绝，比较使用常量时间。 */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header) return false;
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(header);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
