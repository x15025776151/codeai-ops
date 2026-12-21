import { useEffect, useRef, useState } from 'react';
import { Link2, Pencil, Plus, Trash2, Upload } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { projectEnvironmentNames, type Skill, type SkillBinding, type SkillInputField, type SkillParamValue } from '../../shared/contracts.js';
import { request, uploadSkillArchive } from '../api.js';
import { btnPrimary, btnSecondary, card, eyebrow, hint, input, label, textarea } from '../styles.js';
import type { OpsState } from '../useOpsApp.js';

type UploadResponse = Skill | { requiresConfirmation: true; draft: unknown; skillName: string; warning?: string };
type BindingEditor = {
  projectId: string; bindingId?: string; environment: string; skillId: string; enabled: boolean;
  params: Record<string, string>; capabilityId: string; url: string; headers: string; insecureTls: boolean; caCert: string; secret: string;
};

function toggle(enabled: boolean) {
  return `relative h-4 w-7 shrink-0 rounded-full transition-colors ${enabled ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'}`;
}

export function SkillsPanel({ ops }: { ops: OpsState }) {
  const { t } = useTranslation();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [file, setFile] = useState<File>();
  const [draft, setDraft] = useState<{ text: string; warning?: string }>();
  const [editor, setEditor] = useState<BindingEditor>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => { void request<Skill[]>('/api/v1/skills').then(setSkills).catch(reason => setMessage(String(reason))); }, []);

  async function upload(selected = file, confirmed = false) {
    if (!selected) return;
    setBusy(true); setMessage('');
    try {
      let manifest: unknown;
      if (confirmed && draft) {
        try { manifest = JSON.parse(draft.text); }
        catch { setMessage(t('ops.environments.skillManifestInvalid')); return; }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) { setMessage(t('ops.environments.skillManifestInvalid')); return; }
      }
      const result = await uploadSkillArchive<UploadResponse>(selected, manifest);
      if ('requiresConfirmation' in result) {
        setDraft({ text: JSON.stringify(result.draft, null, 2), ...(result.warning ? { warning: result.warning } : {}) });
        return;
      }
      setSkills(previous => [...previous.filter(item => item.id !== result.id), result]);
      setFile(undefined); setDraft(undefined);
      if (fileInput.current) fileInput.current.value = '';
      setMessage(`已保存技能 ${result.name}`);
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  async function removeSkill(skill: Skill) {
    setBusy(true); setMessage('');
    try {
      await request(`/api/v1/skills/${skill.id}`, { method: 'DELETE' });
      setSkills(previous => previous.filter(item => item.id !== skill.id));
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  function openEditor(projectId: string, binding?: SkillBinding) {
    const skill = binding ? skills.find(item => item.id === binding.skillId) : skills[0];
    setEditor({
      projectId, ...(binding ? { bindingId: binding.id } : {}),
      environment: binding?.environment ?? 'default', skillId: skill?.id ?? '', enabled: binding?.enabled !== false,
      params: Object.fromEntries(Object.entries(binding?.params ?? {}).map(([key, value]) => [key, String(value)])),
      capabilityId: binding?.http?.capabilityId ?? skill?.capabilities[0]?.id ?? '',
      url: binding?.http?.url ?? '', headers: binding?.http?.headers ? JSON.stringify(binding.http.headers, null, 2) : '',
      insecureTls: binding?.http?.insecureTls === true, caCert: binding?.http?.caCert ?? '', secret: '',
    });
  }

  function selectSkill(skillId: string) {
    if (!editor) return;
    const skill = skills.find(item => item.id === skillId);
    setEditor({ ...editor, skillId, params: {}, capabilityId: skill?.capabilities[0]?.id ?? '', url: '', headers: '', insecureTls: false, caCert: '', secret: '' });
  }

  async function saveBinding(event: React.FormEvent) {
    event.preventDefault();
    if (!editor) return;
    const skill = skills.find(item => item.id === editor.skillId);
    if (!skill) { setMessage(t('ops.environments.skillSelect')); return; }
    setBusy(true); setMessage('');
    try {
      const params: Record<string, SkillParamValue> = {};
      for (const [key, field] of Object.entries(skill.inputs.properties)) {
        if (field.scope !== 'environment') continue;
        const raw = editor.params[key];
        if (raw === undefined || raw === '') continue;
        params[key] = parseField(field, raw);
      }
      let http: Record<string, unknown> | undefined;
      if (editor.url.trim()) {
        if (!editor.capabilityId) throw new Error('技能未声明能力');
        let headers: Record<string, string> | undefined;
        if (editor.headers.trim()) {
          const parsed = JSON.parse(editor.headers) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.values(parsed).some(value => typeof value !== 'string')) throw new Error('请求头必须是字符串 JSON 对象');
          headers = parsed as Record<string, string>;
        }
        http = {
          capabilityId: editor.capabilityId, url: editor.url.trim(),
          ...(headers ? { headers } : {}),
          ...(editor.insecureTls ? { insecureTls: true } : {}),
          ...(editor.caCert.trim() ? { caCert: editor.caCert.trim() } : {}),
        };
      }
      const body = { params, enabled: editor.enabled, ...(http ? { http } : {}), ...(editor.secret ? { secret: editor.secret } : {}) };
      if (editor.bindingId) {
        await request(`/api/v1/projects/${editor.projectId}/skill-bindings/${editor.bindingId}`, { method: 'PUT', body: JSON.stringify(body) });
      } else {
        await request(`/api/v1/projects/${editor.projectId}/skill-bindings`, { method: 'POST', body: JSON.stringify({ ...body, environment: editor.environment, skillId: editor.skillId }) });
      }
      await ops.refresh();
      setEditor(undefined);
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  async function toggleBinding(projectId: string, binding: SkillBinding) {
    setBusy(true); setMessage('');
    try {
      await request(`/api/v1/projects/${projectId}/skill-bindings/${binding.id}`, {
        method: 'PUT',
        body: JSON.stringify({ params: binding.params, ...(binding.http ? { http: binding.http } : {}), enabled: binding.enabled === false }),
      });
      await ops.refresh();
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  async function removeBinding(projectId: string, binding: SkillBinding) {
    setBusy(true); setMessage('');
    try {
      await request(`/api/v1/projects/${projectId}/skill-bindings/${binding.id}`, { method: 'DELETE' });
      await ops.refresh();
    } catch (reason) { setMessage(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  }

  const editorSkill = editor ? skills.find(item => item.id === editor.skillId) : undefined;
  const editorProject = editor ? ops.projects.find(item => item.id === editor.projectId) : undefined;

  return (
    <section className={`${card} space-y-4 p-4`}>
      <div>
        <span className={eyebrow}>{t('ops.environments.skillsTitle')}</span>
        <p className={`${hint} mt-1 max-w-3xl`}>{t('ops.environments.skillsIntro')}</p>
      </div>

      <div className="space-y-2 rounded-lg border border-slate-100 p-3 dark:border-slate-700/40">
        <div className="flex flex-wrap items-center gap-2">
          <input
            ref={fileInput}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            onChange={event => {
              const next = event.target.files?.[0];
              setDraft(undefined);
              setFile(next);
              if (next) void upload(next, false);
            }}
          />
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => fileInput.current?.click()}>
            <Upload size={12} />{t('ops.environments.skillUpload')}
          </button>
          {file && <span className="truncate font-mono text-[10px] text-slate-500 dark:text-slate-400">{file.name}</span>}
          {draft && (
            <button type="button" className={btnSecondary} disabled={busy} onClick={() => void upload(file, true)}>
              {t('ops.environments.skillConfirm')}
            </button>
          )}
        </div>
        {draft && (
          <div className="space-y-1.5">
            <p className={hint}>{draft.warning ? `${t('ops.environments.skillDraftHelp')} ${draft.warning}` : t('ops.environments.skillDraftHelp')}</p>
            <textarea className={`${textarea} min-h-40 font-mono`} value={draft.text} onChange={event => setDraft({ ...draft, text: event.target.value })} />
          </div>
        )}
        {!skills.length && <p className={hint}>{t('ops.environments.skillNoSkills')}</p>}
        {skills.map(skill => (
          <div key={skill.id} className="flex items-start justify-between gap-2 rounded-md border border-slate-100 px-2.5 py-2 dark:border-slate-700/40">
            <div className="min-w-0">
              <b className="font-mono text-xs text-slate-700 dark:text-slate-200">{skill.name}</b>
              <p className="mt-0.5 text-[10px] leading-relaxed text-slate-500 dark:text-slate-400">{skill.description}</p>
              {!!skill.capabilities.length && <p className="mt-0.5 font-mono text-[9px] text-blue-600 dark:text-blue-400">{skill.capabilities.map(item => `${item.id}:${item.type}:${item.auth}`).join(' · ')}</p>}
            </div>
            <button type="button" title={t('ops.environments.skillDelete')} className="shrink-0 rounded-md p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-500/10" disabled={busy} onClick={() => void removeSkill(skill)}>
              <Trash2 size={12} />
            </button>
          </div>
        ))}
      </div>

      {ops.projects.map(project => {
        const bindings = project.skillBindings ?? [];
        return (
          <div key={project.id} className="space-y-2">
            <div className="flex items-center justify-between">
              <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{project.name}</b>
              <button type="button" className={`${btnSecondary} px-2 py-1`} disabled={!skills.length || busy} onClick={() => openEditor(project.id)}>
                <Link2 size={11} />{t('ops.environments.skillAddBinding')}
              </button>
            </div>
            {bindings.map(binding => {
              const skill = skills.find(item => item.id === binding.skillId);
              const enabled = binding.enabled !== false;
              return (
                <div key={binding.id} className={`flex items-center gap-2 rounded-md border border-slate-100 px-2.5 py-2 dark:border-slate-700/40 ${enabled ? '' : 'opacity-60'}`}>
                  <span className="rounded bg-blue-50 px-1.5 py-0.5 font-mono text-[9px] text-blue-600 dark:bg-blue-500/10 dark:text-blue-400">{binding.environment}</span>
                  <div className="min-w-0 flex-1">
                    <b className="block truncate text-xs text-slate-700 dark:text-slate-200">{skill?.name ?? binding.skillId}</b>
                    <small className="block truncate font-mono text-[9px] text-slate-400 dark:text-slate-500">{JSON.stringify(binding.params)}{binding.http ? ` · ${binding.http.url}` : ''}</small>
                  </div>
                  <button type="button" role="switch" aria-checked={enabled} disabled={busy} className={toggle(enabled)} onClick={() => void toggleBinding(project.id, binding)}>
                    <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-all ${enabled ? 'left-3.5' : 'left-0.5'}`} />
                  </button>
                  <button type="button" title={t('ops.environments.skillEditBinding')} className="rounded-md p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300" disabled={busy} onClick={() => openEditor(project.id, binding)}>
                    <Pencil size={12} />
                  </button>
                  <button type="button" title={t('ops.environments.skillDeleteBinding')} className="rounded-md p-1.5 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400" disabled={busy} onClick={() => void removeBinding(project.id, binding)}>
                    <Trash2 size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        );
      })}

      {editor && editorSkill && editorProject && (
        <form className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-700/40 dark:bg-obsidian-900" onSubmit={saveBinding}>
          <div className="flex items-center justify-between">
            <b className="text-xs font-semibold text-slate-700 dark:text-slate-200">{editor.bindingId ? t('ops.environments.skillEditBinding') : t('ops.environments.skillAddBinding')}</b>
            <button type="button" className="text-[11px] text-slate-400" onClick={() => setEditor(undefined)}>×</button>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
            <label className={`${label} space-y-1`}>
              <span>{t('ops.environments.skillEnv')}</span>
              <input className={input} list={`skill-env-${editorProject.id}`} disabled={!!editor.bindingId} required value={editor.environment} onChange={event => setEditor({ ...editor, environment: event.target.value })} />
              <datalist id={`skill-env-${editorProject.id}`}>{projectEnvironmentNames(editorProject).map(group => <option key={group} value={group} />)}</datalist>
            </label>
            <label className={`${label} space-y-1`}>
              <span>{t('ops.environments.skillSelect')}</span>
              <select className={input} disabled={!!editor.bindingId} value={editor.skillId} onChange={event => selectSkill(event.target.value)}>
                {skills.map(skill => <option key={skill.id} value={skill.id}>{skill.name}</option>)}
              </select>
            </label>
          </div>

          {Object.entries(editorSkill.inputs.properties).filter(([, field]) => field.scope === 'environment').map(([key, field]) => (
            <label key={key} className={`${label} block space-y-1`}>
              <span>{field.title ?? key}{field.required ? ' *' : ''}</span>
              <ParamsInput field={field} value={editor.params[key] ?? ''} onChange={value => setEditor({ ...editor, params: { ...editor.params, [key]: value } })} />
              {field.description && <small className={hint}>{field.description}</small>}
            </label>
          ))}

          {!!editorSkill.capabilities.length && (
            <div className="space-y-2 rounded-lg border border-slate-200 p-2.5 dark:border-slate-700/50">
              {editorSkill.capabilities.length > 1 && (
                <select className={input} value={editor.capabilityId} onChange={event => setEditor({ ...editor, capabilityId: event.target.value })}>
                  {editorSkill.capabilities.map(item => <option key={item.id} value={item.id}>{item.id}</option>)}
                </select>
              )}
              <input className={`${input} font-mono`} placeholder={t('ops.environments.skillQueryInput')} value={editor.url} onChange={event => setEditor({ ...editor, url: event.target.value })} />
              <textarea className={`${textarea} min-h-16 font-mono`} placeholder={t('ops.environments.skillHeaders')} value={editor.headers} onChange={event => setEditor({ ...editor, headers: event.target.value })} />
              {editorSkill.capabilities.find(item => item.id === editor.capabilityId)?.auth !== 'none' && (
                <input type="password" autoComplete="new-password" className={input} placeholder={editorSkill.capabilities.find(item => item.id === editor.capabilityId)?.auth === 'cookie' ? `${t('ops.environments.skillSecret')} (Cookie)` : `${t('ops.environments.skillSecret')} (Bearer)`} value={editor.secret} onChange={event => setEditor({ ...editor, secret: event.target.value })} />
              )}
              <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={editor.insecureTls} onChange={event => setEditor({ ...editor, insecureTls: event.target.checked })} />
                {t('ops.environments.skillInsecure')}
              </label>
              <textarea className={`${textarea} min-h-16 font-mono`} placeholder={t('ops.environments.skillCaCert')} value={editor.caCert} onChange={event => setEditor({ ...editor, caCert: event.target.value })} />
              {editor.bindingId && <p className={hint}>{t('ops.environments.skillSecretKeep')}</p>}
            </div>
          )}

          <label className="flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
            <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={editor.enabled} onChange={event => setEditor({ ...editor, enabled: event.target.checked })} />
            {t('ops.environments.skillEnabled')}
          </label>
          <button className={btnPrimary} disabled={busy}><Plus size={12} />{t('ops.environments.skillSave')}</button>
        </form>
      )}

      {message && <p className="text-[11px] text-amber-600 dark:text-amber-400">{message}</p>}
    </section>
  );
}

function parseField(field: SkillInputField, raw: string): SkillParamValue {
  if (field.type === 'boolean') return raw === 'true';
  if (field.type === 'number' || field.type === 'integer') return Number(raw);
  return raw;
}

function ParamsInput({ field, value, onChange }: { field: SkillInputField; value: string; onChange: (value: string) => void }) {
  if (field.enum) {
    return (
      <select className={input} value={value} onChange={event => onChange(event.target.value)}>
        <option value="">—</option>
        {field.enum.map(item => <option key={String(item)} value={String(item)}>{String(item)}</option>)}
      </select>
    );
  }
  if (field.type === 'boolean') {
    return <input type="checkbox" className="h-3.5 w-3.5 accent-blue-600" checked={value === 'true'} onChange={event => onChange(event.target.checked ? 'true' : 'false')} />;
  }
  return <input className={input} type={field.type === 'string' ? 'text' : 'number'} step={field.type === 'integer' ? 1 : undefined} value={value} onChange={event => onChange(event.target.value)} />;
}
