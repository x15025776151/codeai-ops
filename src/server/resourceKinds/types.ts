import type { Project, Resource } from '../../shared/contracts.js';
import type { SecretStore } from '../collectors/connection.js';

export type ResourceValidation = { status: string; detail: string };
export type ResourceOf<K extends Resource['kind']> = Extract<Resource, { kind: K }>;

/**
 * 资源类型模块：新增资源类型只需实现本接口并在 resourceKinds/index.ts 注册。
 * 入参校验（shared/contracts.ts 的 resourceInput）与前端默认值（shared/resourceKinds.ts）
 * 仍各自声明同一种 kind，避免服务端模块反向依赖前端。
 */
export interface ResourceKindModule<K extends Resource['kind'] = Resource['kind']> {
  readonly kind: K;
  /** 对外返回字段（不含 enabled，由 publicResource 统一追加）。 */
  readonly publicKeys: readonly string[];
  /** 该资源配置是否要求必须存在凭据；省略时默认返回 true。 */
  requiresSecret?(resource: ResourceOf<K>): boolean;
  validate(project: Project, resource: ResourceOf<K>, secret: string, secrets: SecretStore, signal: AbortSignal): Promise<ResourceValidation>;
  /** 诊断 inventory 中该资源的摘要（含 id/kind/name/environment 基础字段）。 */
  inventory(resource: ResourceOf<K>): Record<string, unknown>;
  /** 旧数据迁移时补齐的默认字段。 */
  normalize(raw: Record<string, unknown>): Record<string, unknown>;
}
