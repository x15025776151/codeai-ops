import { z } from 'zod';

export type DirectoryEntry = { name: string; path: string };
export type DirectoryListing = { path: string; parent: string | null; directories: DirectoryEntry[]; roots: string[] };
export const directoryQueryInput = z.object({ path: z.string().trim().max(4096).optional() }).strict();
