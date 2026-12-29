import { useCallback, useState } from 'react';
import type { ResourceHealthResult } from '../../shared/resourceHealth.js';
import { request } from '../api.js';
import { errorMessage } from '../errorMessage.js';

export type ResourceHealthEntry = {
  checking: boolean;
  result?: ResourceHealthResult;
};

/** 管理「环境管理」页单资源与按资源组复测连通性的局部状态，不阻塞全局操作。 */
export function useResourceHealth(setError: (error: string) => void) {
  const [byResource, setByResource] = useState<Record<string, ResourceHealthEntry>>({});
  const [checkingGroups, setCheckingGroups] = useState<Record<string, boolean>>({});

  const checkOne = useCallback(async (projectId: string, resourceId: string) => {
    setByResource(prev => ({ ...prev, [resourceId]: { ...prev[resourceId], checking: true } }));
    try {
      const result = await request<ResourceHealthResult>(`/api/v1/projects/${projectId}/resources/${resourceId}/check`, { method: 'POST' });
      setByResource(prev => ({ ...prev, [resourceId]: { checking: false, result } }));
    } catch (reason) {
      setError(errorMessage(reason));
      setByResource(prev => ({ ...prev, [resourceId]: { ...prev[resourceId], checking: false } }));
    }
  }, [setError]);

  const checkGroup = useCallback(async (projectId: string, environment: string, enabledResourceIds: string[]) => {
    if (!enabledResourceIds.length) return;
    const groupKey = `${projectId}::${environment}`;
    setCheckingGroups(prev => ({ ...prev, [groupKey]: true }));
    setByResource(prev => {
      const next = { ...prev };
      for (const id of enabledResourceIds) next[id] = { ...next[id], checking: true };
      return next;
    });
    try {
      const results = await request<ResourceHealthResult[]>(`/api/v1/projects/${projectId}/resources/check`, {
        method: 'POST',
        body: JSON.stringify({ environment }),
      });
      setByResource(prev => {
        const next = { ...prev };
        for (const id of enabledResourceIds) next[id] = { ...next[id], checking: false };
        for (const item of results) next[item.resourceId] = { checking: false, result: item };
        return next;
      });
    } catch (reason) {
      setError(errorMessage(reason));
      setByResource(prev => {
        const next = { ...prev };
        for (const id of enabledResourceIds) next[id] = { ...next[id], checking: false };
        return next;
      });
    } finally {
      setCheckingGroups(prev => ({ ...prev, [groupKey]: false }));
    }
  }, [setError]);

  return {
    byResource,
    isGroupChecking: (projectId: string, environment: string) => Boolean(checkingGroups[`${projectId}::${environment}`]),
    checkOne,
    checkGroup,
  };
}
