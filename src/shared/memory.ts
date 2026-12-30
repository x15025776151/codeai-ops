import { z } from 'zod';
import { RUN_MODES } from './reportContract.js';

export const MEMORY_CATEGORIES = ['pitfall', 'shortcut', 'fact', 'preference'] as const;
export type MemoryCategory = typeof MEMORY_CATEGORIES[number];

export const MEMORY_STATUSES = ['active', 'pending', 'archived'] as const;
export type MemoryStatus = typeof MEMORY_STATUSES[number];

export const MEMORY_POLICIES = ['smart', 'review', 'off'] as const;
export type MemoryPolicy = typeof MEMORY_POLICIES[number];

export const MEMORY_PROPOSAL_KINDS = ['add', 'update', 'supersede', 'confirm'] as const;
export type MemoryProposalKind = typeof MEMORY_PROPOSAL_KINDS[number];

export const MEMORY_CONFIDENCES = ['high', 'medium'] as const;
export type MemoryConfidence = typeof MEMORY_CONFIDENCES[number];

export const PROJECT_MEMORIES_MAX = 80;
export const PENDING_MEMORIES_MAX = 20;
export const MEMORY_TITLE_MAX = 80;
export const MEMORY_CONTENT_MAX = 500;
export const MEMORY_REASON_MAX = 160;
export const MEMORY_TAGS_MAX = 6;
export const MEMORY_TAG_MAX = 32;

const memoryTag = z.string().trim().min(1).max(MEMORY_TAG_MAX);
const memoryEnvironment = z.string().trim().min(1).max(40).transform(value => value === '*' ? '*' : value.toLowerCase());
const memoryResourceKind = z.string().trim().min(1).max(40).transform(value => value.toLowerCase());

export const projectMemorySchema = z.object({
  id: z.string().min(1).max(120),
  category: z.enum(MEMORY_CATEGORIES),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX),
  content: z.string().trim().max(MEMORY_CONTENT_MAX),
  status: z.enum(MEMORY_STATUSES).default('active'),
  source: z.enum(['auto', 'manual']).default('manual'),
  reviewed: z.boolean().default(true),
  pinned: z.boolean().default(false),
  environment: memoryEnvironment.optional(),
  modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
  resourceKinds: z.array(memoryResourceKind).max(12).optional(),
  tags: z.array(memoryTag).max(MEMORY_TAGS_MAX).default([]),
  confidence: z.enum(MEMORY_CONFIDENCES).optional(),
  reason: z.string().trim().max(MEMORY_REASON_MAX).optional(),
  proposalKind: z.enum(MEMORY_PROPOSAL_KINDS).optional(),
  targetMemoryId: z.string().min(1).max(120).optional(),
  sourceRunId: z.string().min(1).max(120).optional(),
  sourceResourceIds: z.array(z.string().min(1).max(120)).max(20).optional(),
  sourceRepoCommits: z.record(z.string().min(1).max(120), z.string().min(1).max(40)).optional(),
  hitCount: z.number().int().min(0).default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  verifiedAt: z.string().optional(),
  lastUsedAt: z.string().optional(),
}).strict();

export type ProjectMemory = z.infer<typeof projectMemorySchema>;

export const projectMemoryInput = z.object({
  category: z.enum(MEMORY_CATEGORIES),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX),
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX),
  pinned: z.boolean().optional(),
  environment: z.union([memoryEnvironment, z.literal('')]).optional(),
  modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
  resourceKinds: z.array(memoryResourceKind).max(12).optional(),
  sourceResourceIds: z.array(z.string().min(1).max(120)).max(20).optional(),
  tags: z.array(memoryTag).max(MEMORY_TAGS_MAX).optional(),
}).strict();

export type ProjectMemoryInput = z.infer<typeof projectMemoryInput>;

export const projectMemoryPatchInput = z.object({
  category: z.enum(MEMORY_CATEGORIES).optional(),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX).optional(),
  content: z.string().trim().min(1).max(MEMORY_CONTENT_MAX).optional(),
  status: z.enum(['active', 'archived']).optional(),
  pinned: z.boolean().optional(),
  reviewed: z.boolean().optional(),
  environment: z.union([memoryEnvironment, z.literal('')]).optional(),
  modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
  resourceKinds: z.array(memoryResourceKind).max(12).optional(),
  tags: z.array(memoryTag).max(MEMORY_TAGS_MAX).optional(),
}).strict().refine(value => Object.keys(value).length > 0, { message: '至少修改一项记忆字段' });

export type ProjectMemoryPatchInput = z.infer<typeof projectMemoryPatchInput>;

export const projectMemoryPolicyInput = z.object({
  memoryPolicy: z.enum(MEMORY_POLICIES),
}).strict();

export const memoryApproveInput = z.object({
  category: z.enum(MEMORY_CATEGORIES).optional(),
  title: z.string().trim().min(1).max(MEMORY_TITLE_MAX).optional(),
  content: z.string().trim().max(MEMORY_CONTENT_MAX).optional(),
  pinned: z.boolean().optional(),
  environment: z.union([memoryEnvironment, z.literal('')]).optional(),
  modes: z.array(z.enum(RUN_MODES)).max(RUN_MODES.length).optional(),
  resourceKinds: z.array(memoryResourceKind).max(12).optional(),
  tags: z.array(memoryTag).max(MEMORY_TAGS_MAX).optional(),
}).strict();

export type MemoryApproveInput = z.infer<typeof memoryApproveInput>;

export type InjectedMemoryRef = {
  id: string;
  title: string;
  category: MemoryCategory;
};

export type MemoryRecommendation = {
  recommended: boolean;
  signals: string[];
  reasons: string[];
};

export type ApprovedMemoryRecord = {
  memoryId: string;
  proposalKind: MemoryProposalKind;
  category: MemoryCategory;
  title: string;
  content: string;
  approvedAt: string;
  archivedId?: string;
};

export type RunMemoryExtractionSummary = {
  status: 'completed' | 'skipped' | 'failed';
  turnCount: number;
  at: string;
  pendingIds: string[];
  approved?: ApprovedMemoryRecord[];
  reason?: string;
};

export type RunMemoryExtractionView = {
  recommendation: MemoryRecommendation;
  extraction?: RunMemoryExtractionSummary;
  pending: ProjectMemory[];
  approved: ApprovedMemoryRecord[];
  targets: Record<string, ProjectMemory>;
};

export function effectiveMemoryPolicy(policy?: MemoryPolicy): MemoryPolicy {
  return policy ?? 'smart';
}
