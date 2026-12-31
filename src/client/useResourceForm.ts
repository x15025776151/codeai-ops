import { useState } from 'react';
import type { Project, Resource } from '../shared/contracts.js';
import { errorMessage } from './errorMessage.js';
import {
  buildResourceConfig,
  draftFromResource,
  initialResourceFormDraft,
  type ResourceFormDraft,
} from './resourceFormCodec.js';

export type ApiRequest = <T>(url: string, init?: RequestInit) => Promise<T>;
export type ResourceValidationKey = 'validating' | 'validating-edit' | 'testing' | 'test-passed' | 'fingerprint-progress' | 'fingerprint-done';
export type ResourceValidationStatus = { kind: 'status'; key: ResourceValidationKey } | { kind: 'error'; message: string } | null;

/** 环境管理表单的局部状态与动作；配置编解码由 resourceFormCodec 承担，保持本 Hook 精简。 */
export function useResourceForm({ projects, request, refresh, setBusy, setError }: {
  projects: Project[];
  request: ApiRequest;
  refresh: () => Promise<void>;
  setBusy: (busy: boolean) => void;
  setError: (error: string) => void;
}) {
  const [draft, setDraft] = useState<ResourceFormDraft>(initialResourceFormDraft);
  const [resourceSecret, setResourceSecret] = useState('');
  const [dockerSshSecret, setDockerSshSecret] = useState('');
  const [resourceValidation, setResourceValidation] = useState<ResourceValidationStatus>(null);
  const [environmentFormProject, setEnvironmentFormProject] = useState('');
  const [editingResource, setEditingResource] = useState<Resource>();

  const field = <K extends keyof ResourceFormDraft>(key: K) =>
    (value: ResourceFormDraft[K] | ((prev: ResourceFormDraft[K]) => ResourceFormDraft[K])) => {
      setDraft(prev => ({
        ...prev,
        [key]: typeof value === 'function' ? (value as (p: ResourceFormDraft[K]) => ResourceFormDraft[K])(prev[key]) : value,
      }));
    };

  function submittedSecret() {
    if (draft.resourceKind === 'docker') return dockerSshSecret;
    return resourceSecret;
  }

  function resetResourceForm() {
    setDraft(initialResourceFormDraft());
    setEditingResource(undefined);
    setResourceSecret('');
    setDockerSshSecret('');
    setResourceValidation(null);
  }

  function editResource(resource: Resource) {
    setDraft(draftFromResource(resource));
    setEditingResource(resource);
    setResourceSecret('');
    setDockerSshSecret('');
    setResourceValidation(null);
  }

  async function addResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError('');
    try {
      const config = buildResourceConfig(draft);
      const secret = submittedSecret();
      setResourceValidation({ kind: 'status', key: 'validating' });
      await request(`/api/v1/projects/${targetProject.id}/resources`, {
        method: 'POST',
        body: JSON.stringify({ config, ...(secret ? { secret } : {}) }),
      });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) {
      const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg });
    } finally { setBusy(false); }
  }

  async function updateResource(event: React.FormEvent) {
    event.preventDefault();
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject || !editingResource) return;
    setBusy(true); setResourceValidation({ kind: 'status', key: 'validating-edit' }); setError('');
    try {
      const config = buildResourceConfig(draft);
      const secret = submittedSecret();
      await request(`/api/v1/projects/${targetProject.id}/resources/${editingResource.id}`, {
        method: 'PUT',
        body: JSON.stringify({ config, ...(secret ? { secret } : {}) }),
      });
      await refresh(); resetResourceForm(); setEnvironmentFormProject('');
    } catch (reason) {
      const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg });
    } finally { setBusy(false); }
  }

  async function testResourceConnection() {
    const targetProject = projects.find(item => item.id === environmentFormProject);
    if (!targetProject) return;
    setBusy(true); setError(''); setResourceValidation({ kind: 'status', key: 'testing' });
    try {
      const config = buildResourceConfig(draft);
      const secret = submittedSecret();
      await request(`/api/v1/projects/${targetProject.id}/resources/validate`, {
        method: 'POST',
        body: JSON.stringify({ config, ...(secret ? { secret } : {}), ...(editingResource ? { resourceId: editingResource.id } : {}) }),
      });
      setResourceValidation({ kind: 'status', key: 'test-passed' });
    } catch (reason) {
      const msg = errorMessage(reason); setError(msg); setResourceValidation({ kind: 'error', message: msg });
    } finally { setBusy(false); }
  }

  async function fetchSshFingerprint() {
    setResourceValidation({ kind: 'status', key: 'fingerprint-progress' });
    const host = draft.resourceKind === 'docker' ? draft.dockerSshHost : draft.resourceHost;
    const port = draft.resourceKind === 'docker' ? draft.dockerSshPort : draft.resourcePort;
    try {
      const result = await request<{ fingerprint: string }>('/api/v1/ssh/fingerprint', { method: 'POST', body: JSON.stringify({ host, port }) });
      if (draft.resourceKind === 'docker') field('dockerSshFingerprint')(result.fingerprint);
      else field('fingerprint')(result.fingerprint);
      setResourceValidation({ kind: 'status', key: 'fingerprint-done' });
    } catch (reason) {
      setResourceValidation({ kind: 'error', message: errorMessage(reason) });
    }
  }

  return {
    ...draft,
    setResourceKind: field('resourceKind'),
    setResourceProvider: field('resourceProvider'),
    setResourceScheme: field('resourceScheme'),
    setResourceBasePath: field('resourceBasePath'),
    setResourceAuth: field('resourceAuth'),
    setResourceNamespace: field('resourceNamespace'),
    setResourceWorkloads: field('resourceWorkloads'),
    setResourceApi: field('resourceApi'),
    setResourceLogFiles: field('resourceLogFiles'),
    setResourceDockerTransport: field('resourceDockerTransport'),
    setResourceSocketPath: field('resourceSocketPath'),
    setResourceContainers: field('resourceContainers'),
    setDockerSshEnabled: field('dockerSshEnabled'),
    setDockerSshHost: field('dockerSshHost'),
    setDockerSshPort: field('dockerSshPort'),
    setDockerSshUser: field('dockerSshUser'),
    dockerSshSecret, setDockerSshSecret,
    setDockerSshFingerprint: field('dockerSshFingerprint'),
    setResourceTlsServerName: field('resourceTlsServerName'),
    setResourceCaCert: field('resourceCaCert'),
    setResourceName: field('resourceName'),
    setResourceGroup: field('resourceGroup'),
    setResourceHost: field('resourceHost'),
    setResourcePort: field('resourcePort'),
    setResourceUser: field('resourceUser'),
    resourceSecret, setResourceSecret,
    setFingerprint: field('fingerprint'),
    setLogs: field('logs'),
    setUnits: field('units'),
    setVia: field('via'),
    setDatabase: field('database'),
    setResourceSchema: field('resourceSchema'),
    setResourceDb: field('resourceDb'),
    setResourceRedisMode: field('resourceRedisMode'),
    setResourceRedisSeeds: field('resourceRedisSeeds'),
    setHttpBaseUrl: field('httpBaseUrl'),
    setHttpAuth: field('httpAuth'),
    setHttpHeaders: field('httpHeaders'),
    setHttpAllowedMethods: field('httpAllowedMethods'),
    setHttpAllowedPaths: field('httpAllowedPaths'),
    setHttpDocs: field('httpDocs'),
    setHttpInsecureTls: field('httpInsecureTls'),
    setHttpCaCert: field('httpCaCert'),
    setGrafanaBaseUrl: field('grafanaBaseUrl'),
    setGrafanaAuth: field('grafanaAuth'),
    setGrafanaOrgId: field('grafanaOrgId'),
    setGrafanaAllowedDashboards: field('grafanaAllowedDashboards'),
    setGrafanaAllowedDatasources: field('grafanaAllowedDatasources'),
    setGrafanaInsecureTls: field('grafanaInsecureTls'),
    setGrafanaCaCert: field('grafanaCaCert'),
    setSkywalkingBaseUrl: field('skywalkingBaseUrl'),
    setSkywalkingAuth: field('skywalkingAuth'),
    setSkywalkingInsecureTls: field('skywalkingInsecureTls'),
    setSkywalkingCaCert: field('skywalkingCaCert'),
    setPrometheusBaseUrl: field('prometheusBaseUrl'),
    setPrometheusAuth: field('prometheusAuth'),
    setPrometheusHeaders: field('prometheusHeaders'),
    setPrometheusInsecureTls: field('prometheusInsecureTls'),
    setPrometheusCaCert: field('prometheusCaCert'),
    setKafkaBrokers: field('kafkaBrokers'),
    setKafkaAuth: field('kafkaAuth'),
    setKafkaTls: field('kafkaTls'),
    setKafkaInsecureTls: field('kafkaInsecureTls'),
    setKafkaCaCert: field('kafkaCaCert'),
    setKafkaAllowPeek: field('kafkaAllowPeek'),
    setNginxStubPort: field('nginxStubPort'),
    setNginxStubPath: field('nginxStubPath'),
    setNginxLogFiles: field('nginxLogFiles'),
    setNginxBinary: field('nginxBinary'),
    resourceValidation, setResourceValidation,
    environmentFormProject, setEnvironmentFormProject,
    editingResource,
    addResource, resetResourceForm, editResource, updateResource, testResourceConnection, fetchSshFingerprint,
  };
}

export type ResourceFormState = ReturnType<typeof useResourceForm>;
