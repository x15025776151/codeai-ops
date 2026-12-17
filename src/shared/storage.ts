import { z } from 'zod';

export type StorageSource = 'env' | 'pointer' | 'default';
export type StorageInfo = { dataDir: string; defaultDir: string; source: StorageSource; envLocked: boolean };
export type StorageMigrationResult = { dataDir: string; previousDir: string; keptOldCopy: true; migratedFiles: number };
export const storageMigrateInput = z.object({ targetDir: z.string().trim().min(1).max(4096) }).strict();
