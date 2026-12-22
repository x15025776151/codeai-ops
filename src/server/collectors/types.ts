import type { Project, Resource, ToolInput } from '../../shared/contracts.js';
import type { SecretStore } from './connection.js';

/** 只读采集器：注册后由工具分发层按资源类型与操作名选择。 */
export interface Collector {
  readonly id: string;
  readonly operations: readonly ToolInput['operation'][];
  supports(resource: Resource): boolean;
  /** prompt 指南：采集与安全纪律。 */
  describe(): string;
  /** 工具说明片段：操作清单与参数约束。 */
  describeTool(): string;
  /** 证据字节预算：声明后诊断层按此裁剪返回给模型的 evidence.excerpt，缺省为 8192。 */
  readonly evidenceMaxBytes?: number;
  collect(project: Project, input: ToolInput, secrets: SecretStore, signal: AbortSignal, environment?: string): Promise<string>;
}
