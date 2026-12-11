export const RUNTIME_PROVIDER_IDS = ['go-pprof'] as const;
export type RuntimeProviderId = typeof RUNTIME_PROVIDER_IDS[number];

export type RuntimeAction = { name: string; summary: string };

export const RUNTIME_PROVIDERS: Record<RuntimeProviderId, { label: string; actions: readonly RuntimeAction[] }> = {
  'go-pprof': {
    label: 'Go pprof',
    actions: [
      { name: 'heap', summary: 'in-use vs allocated heap grouped by allocation site' },
      { name: 'allocs', summary: 'cumulative allocation profile grouped by site' },
      { name: 'goroutine', summary: 'goroutine total and aggregated stacks' },
      { name: 'block', summary: 'blocking contention summary' },
      { name: 'mutex', summary: 'mutex contention summary' },
    ],
  },
};

export function runtimeActionNames(provider: RuntimeProviderId): string[] {
  return RUNTIME_PROVIDERS[provider].actions.map(action => action.name);
}
