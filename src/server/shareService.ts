import { randomBytes, randomUUID } from 'node:crypto';
import {
  DEFAULT_ENVIRONMENT,
  SHARE_EXPIRY_MS,
  type ChangeDraft,
  type ConversationTurn,
  type CreateRunShareInput,
  type DiagnosticEvent,
  type Project,
  type Report,
  type Run,
  type RunShareSummary,
  type SharedEvidenceItem,
  type SharedRunSnapshot,
  type SharedTurn,
} from '../shared/contracts.js';
import { restoreConversation } from './diagnosis.js';
import { redact } from './redaction.js';
import { runToMarkdown, type ReportLocale } from './reportMarkdown.js';
import type { ShareStore, StoredRunShare } from './shareStore.js';

function redactDraft(draft: ChangeDraft): ChangeDraft {
  if (typeof draft === 'string') return redact(draft);
  return {
    ...draft,
    title: redact(draft.title),
    ...(draft.target ? { target: redact(draft.target) } : {}),
    proposal: redact(draft.proposal),
    impact: redact(draft.impact),
    verification: redact(draft.verification),
    rollback: redact(draft.rollback),
  };
}

function redactReport(report: Report): Report {
  return {
    ...(report.summary !== undefined ? { summary: redact(report.summary) } : {}),
    findings: report.findings.map(finding => ({
      ...finding,
      ...(finding.title ? { title: redact(finding.title) } : {}),
      cause: redact(finding.cause),
      evidenceIds: [...finding.evidenceIds],
    })),
    gaps: report.gaps.map(redact),
    nextSteps: report.nextSteps.map(redact),
    changeDrafts: report.changeDrafts.map(redactDraft),
  };
}

function redactTurn(turn: ConversationTurn): SharedTurn {
  return {
    id: turn.id,
    role: turn.role,
    content: redact(turn.content),
    at: turn.at,
    ...(turn.status ? { status: turn.status } : {}),
    ...(turn.error ? { error: redact(turn.error) } : {}),
    ...(turn.report ? { report: redactReport(turn.report) } : {}),
  };
}

export function isShareActive(record: StoredRunShare, nowMs = Date.now()): boolean {
  if (record.revokedAt) return false;
  if (record.expiresAt && Date.parse(record.expiresAt) <= nowMs) return false;
  return true;
}

export function toShareSummary(record: StoredRunShare): RunShareSummary {
  return {
    id: record.id,
    token: record.token,
    runId: record.runId,
    title: record.title,
    includeEvidence: record.includeEvidence,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
  };
}

/** 创建脱敏后的不可变分享快照并持久化。 */
export async function createRunShare(
  shareStore: ShareStore,
  run: Run,
  project: Project | undefined,
  input: Required<Pick<CreateRunShareInput, 'expiresIn' | 'includeEvidence'>> & { title?: string },
): Promise<RunShareSummary> {
  restoreConversation(run);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = input.expiresIn === 'never' ? null : new Date(now + SHARE_EXPIRY_MS[input.expiresIn]).toISOString();
  const id = randomUUID();
  const token = randomBytes(24).toString('base64url');
  const title = redact((input.title ?? run.symptom).trim()).slice(0, 200);

  const resourceLabels = new Map(
    (project?.resources ?? []).map(resource => [resource.id, `${resource.name} (${resource.kind})`]),
  );

  const evidence: SharedEvidenceItem[] = input.includeEvidence
    ? run.events
      .filter((event): event is Extract<DiagnosticEvent, { type: 'evidence' }> => event.type === 'evidence')
      .map(event => ({
        id: event.evidence.id,
        operation: event.evidence.operation,
        ...(event.evidence.resourceId ? { resourceLabel: resourceLabels.get(event.evidence.resourceId) ?? 'resource' } : {}),
        at: event.evidence.at,
        excerpt: redact(event.evidence.excerpt),
      }))
    : [];

  const snapshot: SharedRunSnapshot = {
    shareId: id,
    title,
    projectName: project?.name ?? 'Ops Project',
    symptom: redact(run.symptom),
    mode: run.mode ?? 'incident',
    environment: run.environment ?? DEFAULT_ENVIRONMENT,
    status: run.status,
    createdAt: run.createdAt,
    sharedAt: createdAt,
    expiresAt,
    includeEvidence: input.includeEvidence,
    turns: (run.turns ?? []).map(redactTurn),
    evidence,
  };

  const record: StoredRunShare = {
    id,
    token,
    runId: run.id,
    projectId: run.projectId,
    createdAt,
    expiresAt,
    includeEvidence: input.includeEvidence,
    title,
    snapshot,
  };
  await shareStore.save(record);
  return toShareSummary(record);
}

export type PublicShareLookup =
  | { status: 'ok'; snapshot: SharedRunSnapshot }
  | { status: 'not_found' }
  | { status: 'expired' };

export function resolvePublicShare(shareStore: ShareStore, token: string): PublicShareLookup {
  const record = shareStore.findByToken(token);
  if (!record) return { status: 'not_found' };
  if (!isShareActive(record)) return { status: 'expired' };
  return { status: 'ok', snapshot: record.snapshot };
}

/** 将脱敏分享快照导出为 Markdown（复用 reportMarkdown，严格遵守 includeEvidence 开关）。 */
export function sharedSnapshotToMarkdown(snapshot: SharedRunSnapshot, locale: ReportLocale = 'zh'): string {
  const syntheticRun: Run = {
    id: snapshot.shareId,
    projectId: snapshot.projectName,
    symptom: snapshot.title || snapshot.symptom,
    engine: 'codeai',
    mode: snapshot.mode,
    environment: snapshot.environment,
    createdAt: snapshot.createdAt,
    status: snapshot.status,
    turns: snapshot.turns,
    events: snapshot.includeEvidence
      ? snapshot.evidence.map((item, idx) => ({
        seq: idx + 1,
        at: item.at,
        type: 'evidence' as const,
        evidence: {
          id: item.id,
          operation: item.operation as Run['events'][number] extends infer _ ? never : never,
          ...(item.resourceLabel ? { resourceId: item.resourceLabel } : {}),
          at: item.at,
          excerpt: item.excerpt,
        },
      })) as DiagnosticEvent[]
      : [],
  };
  return runToMarkdown(syntheticRun, locale);
}
