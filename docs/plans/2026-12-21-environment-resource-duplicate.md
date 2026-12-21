# 环境资源复制 实施计划

> **执行者必读：** 建议逐步骤执行，每个步骤完成后验证再进入下一步。

**目标：** 在环境管理页为每个资源提供「复制」能力：点击复制图标 → 弹出小面板选择目标资源组 → 服务端复制配置与凭据生成新资源（默认关闭、名称加 `-copy`）→ 前端自动把新资源回填进表单进入编辑态，用户改名 / 改 namespace 等后保存。典型场景：K8s 环境只差一个 namespace，复制后改一处即可。

**架构：** 后端新增 `POST /api/v1/projects/:id/resources/:resourceId/duplicate`，领域逻辑（剥离 id/enabled、改组、复制凭据、连接验证）落在 `src/server/resourceService.ts` 新函数 `duplicateResource`，复用现有 `saveResource`；路由只做解析入参 → 调服务 → 响应。前端在 `EnvironmentsPage` 资源行加 Copy 按钮 + 内联选组面板，`useResourceForm` 新增 `duplicateResource` 动作并复用 `editResource` 进入编辑态。

**技术栈：** Express + zod（shared 契约）+ React hooks + react-i18next。无新增依赖。

---

## 1. 需求理解

**核心目标**：让「只差一个 namespace / 少量字段」的环境资源可以快速复制出来再修改，且凭据随复制一并带过去，不必重填。

**功能范围**：
- 资源行新增「复制」按钮（与编辑 / 删除并列）。
- 点击后展示内联面板：下拉选择目标资源组（列出该项目已有组 + 可输入新组名），确认后调用复制接口。
- 服务端复制：复制源资源全部配置（含 `via`、`workloads`、`logFiles`、`caCert` 等）与凭据，生成新 id，`environment` 改为目标组，`enabled: false`，名称 `<原名>-copy`。
- 复制成功后前端把新资源回填进表单进入编辑态（表单标题显示「编辑 xxx-copy」），用户改 namespace / 名称后点保存走现有 PUT 流程。
- 适用全部 7 种 kind（ssh / mysql / postgresql / redis / runtime / kubernetes / docker），无 kind 分支。

**约束条件**：
- ARCHITECTURE.md §1 分层矩阵与 §3 反模式红线：路由不写领域规则；routes / client 不新增 `resource.kind === 'xxx'` 分支；契约只由 `src/shared/contracts.ts` 的 zod 定义。
- `scripts/arch-guard.mjs` R11 行数预算：`src/server/routes/*.ts` ≤ 250（当前 199）、`src/client/components/*.tsx` ≤ 500（当前 468）、`src/client/hooks/*.ts` ≤ 250。
- 新增运行时依赖：无。
- 项目级互斥 `projectLock`、测试项目 403、`via` 跳板同组校验在复制时同样生效。

**隐含需求**：
- 双主题适配：新增面板 / 按钮必须同时写 Light 与 `dark:` 样式（CLAUDE.md §5）。
- i18n：`zh.ts` 为类型真源，`en.ts` 用 `satisfies Dict` 强制对齐，两边必须同步新增 key。
- 带凭据复制：secret 存于 SecretStore（keychain / secrets.json），不在 state.json，必须由服务端 `secrets.get(srcId)` → 作为 `submittedSecret` 传入 `saveResource` 写入新 id。
- 失败回滚：沿用 `saveResource` 的校验失败不落库、persist 失败回滚内存与凭据语义。

**已确认的决策**（来自用户）：
| 决策项 | 选择 |
|---|---|
| 交互形态 | 一键复制 + 复制后进入编辑态 |
| 默认命名 | `<原名>-copy` |
| 目标资源组 | 让用户在面板中选择（含输入新组名） |
| 默认启用状态 | 关闭（`enabled: false`） |

---

## 2. 现状分析

### 可复用资源

| 资源 | 路径 | 复用方式 |
|------|------|---------|
| `saveResource(project, candidate, submittedSecret, secrets, persist, validate?)` | `src/server/resourceService.ts:4` | 直接调用：它已内建 via 同组校验、凭据必填检查、连接验证（12s 超时）、persist 失败回滚。复制时把源资源凭据作为 `submittedSecret` 传入即可写入新 id |
| `publicResource` / `validateResource` | `src/server/resourceKinds/index.ts:26,33` | 路由响应与验证直接引用（已在 `routes/projects.ts:4` 导入） |
| `projectLock.run` / `isBusy` | `src/server/projectLock.ts` | 与 POST/PUT 资源路由完全一致的互斥模式（`routes/projects.ts:143-144`） |
| `resourceInput` zod union | `src/shared/contracts.ts:80` | 复制时对剥离 `id`/`enabled` 后的 config 重新 `parse`，获得默认字段补齐（与 `envTransfer.ts:200-201` 同模式） |
| `editResource(resource)` | `src/client/useResourceForm.ts:113` | 复制成功后直接调用它把新资源回填进表单进入编辑态，零改动复用 |
| `removeResource(projectId, resourceId)` | `src/client/hooks/useProjectsState.ts:42` | 新增 `duplicateResource` 动作照此模式写（`request` → `refresh` → `setError`） |
| `Copy` 图标 | `lucide-react`（已是运行时依赖） | `import { Copy } from 'lucide-react'` |
| `btnSecondary` / `input` / `label` / `hint` / `eyebrow` | `src/client/styles.ts` | 面板样式类 |
| `environmentName` zod | `src/shared/contracts.ts:24` | 复制请求 schema 中 `environment` 字段直接复用 |

### 需修改的现有文件

| 文件 | 修改内容 | 影响范围 |
|------|---------|---------|
| `src/shared/contracts.ts` | 新增 `resourceDuplicateInput` zod schema 与导出 | 低 |
| `src/server/resourceService.ts` | 新增 `duplicateResource` 函数 | 低 |
| `src/server/routes/projects.ts` | 新增 duplicate 路由端点（约 20 行） | 中 |
| `src/client/hooks/useProjectsState.ts` | 新增 `duplicateResource` 动作并导出（约 8 行） | 低 |
| `src/client/useOpsApp.ts` | 透传 `duplicateResource`（1 行） | 低 |
| `src/client/components/EnvironmentsPage.tsx` | 资源行加 Copy 按钮 + 内联选组面板（约 45 行，需从 `lucide-react` 导入 `Copy`、`useState`） | 中 |
| `src/client/locales/zh.ts` / `en.ts` | 新增 `ops.environments.duplicate*` 文案 key | 低 |
| `src/server/resourceService.test.ts` | 新增复制相关单测 | 低 |
| `src/server/api.test.ts` | 新增复制端点集成测试 | 低 |

### 参考实现

- **资源新增路由** `src/server/routes/projects.ts:139-151`：404 → 测试项目 403 → isBusy 409 → `projectLock.run` → `saveResource` → 201。复制路由完全照此结构。
- **资源复制（剥离 id 重新 parse）** `src/server/envTransfer.ts:198-207`：`const { id, enabled, ...config } = rawResource; resourceInput.safeParse(config)`。
- **SSH 跳板下拉（按资源组过滤）** `src/client/components/EnvironmentsPage.tsx:400-402`：`item.resources.filter(resource => resource.kind === 'ssh' && (resource.environment ?? 'default') === selectedGroup)`——复制带 `via` 的资源时，目标组必须有跳板，面板需给出提示。
- **仓库编辑内联状态** `src/client/hooks/useProjectsState.ts:15`（`repoEditor` / `knowledgeEditor` 的 `{ projectId, ... }` 形态）——复制面板的「哪个资源正在选组」状态照此设计。

---

## 3. 方案设计

### 架构图

```plantuml
@startuml
rectangle "EnvironmentsPage\n资源行 Copy 按钮" as UI
rectangle "useProjectsState\nduplicateResource()" as HOOK
rectangle "useResourceForm\neditResource()" as FORM
rectangle "routes/projects.ts\nPOST .../resources/:id/duplicate" as ROUTE
rectangle "resourceService.ts\nduplicateResource() → saveResource()" as SVC
rectangle "SecretStore\n(keychain / secrets.json)" as SEC
rectangle "store.ts\nstate.json" as STORE

UI --> HOOK : 选组确认
HOOK --> ROUTE : POST { environment }
ROUTE --> SVC : project, source, environment
SVC --> SEC : get(sourceId) → set(newId)
SVC --> STORE : persist()
SVC --> ROUTE : 新资源 (enabled:false)
ROUTE --> HOOK : 201 { data }
HOOK --> FORM : editResource(newResource)
FORM --> UI : 表单预填 → 编辑态
@enduml
```

### 复制语义（服务端 `duplicateResource`）

```
输入: project, source: Resource, environment: string, secrets, persist, validate?
1. const { id, enabled, ...config } = source          // 剥离身份与开关
2. config = { ...config, name: `${source.name}-copy`, environment }
3. candidate = { ...resourceInput.parse(config), id: randomUUID(), enabled: false }
   - parse 失败 → throw Error('源资源配置无效，无法复制')
   - name 超 120 字（zod name.max(120)）→ 由 parse 抛出，路由转 422
4. secret = await secrets.get(source.id).catch(() => undefined)
5. return saveResource(project, candidate, secret, secrets, persist, validate)
   - via 跨组 → saveResource 抛 'SSH 跳板机必须与资源属于同一资源组'
   - 无凭据的 runtime(auth=none) / docker → saveResource 不要求 secret，正常通过
   - 连接验证失败 → 抛错，不落库（saveResource 已保证）
```

**为什么复制后仍做连接验证**：复制出的资源与源指向同一 host:port（k8s 仅 namespace 不同，连接层相同），验证会通过；但若用户已把目标组选成无跳板的组（via 跨组），`saveResource` 会提前拦截。保留验证与新增 / 编辑资源的行为一致，不引入「未验证即入库」的特例。

**为什么 `enabled: false`**：复制出的资源尚未改 namespace，启用会导致诊断采集到与源相同的数据；关闭由用户改好后再开启。

### 文件结构

- 修改：`src/shared/contracts.ts` — 在 `resourceUpdateRequest` 之后新增 `resourceDuplicateInput`
- 修改：`src/server/resourceService.ts` — 新增 `duplicateResource`
- 修改：`src/server/routes/projects.ts` — 新增 duplicate 端点，置于 PUT 与 PATCH 之间
- 修改：`src/client/hooks/useProjectsState.ts` — 新增 `duplicateResource` 与 `duplicatingResource` 状态
- 修改：`src/client/useOpsApp.ts` — 透传 `duplicateResource` / `duplicatingResource` / `setDuplicatingResource`
- 修改：`src/client/components/EnvironmentsPage.tsx` — Copy 按钮 + 内联面板
- 修改：`src/client/locales/zh.ts` / `en.ts` — 新增 9 个 key
- 修改：`src/server/resourceService.test.ts` / `api.test.ts` — 新增测试

### 前端设计

**状态**（放在 `useProjectsState`，与 `repoEditor` 同层）：
```ts
const [duplicatingResource, setDuplicatingResource] = useState<{ projectId: string; resource: Resource; environment: string }>();
```
- 点击 Copy：`setDuplicatingResource({ projectId, resource, environment: resource.environment ?? 'default' })`
- 面板内改组：`setDuplicatingResource({ ...duplicatingResource, environment: value })`
- 取消 / 复制成功：`setDuplicatingResource(undefined)`

**动作** `duplicateResource()`：
```ts
async function duplicateResource(projectId: string, resourceId: string, environment: string) {
  setBusy(true); setError('');
  try {
    const resource = await request<Resource>(`/api/v1/projects/${projectId}/resources/${resourceId}/duplicate`, { method: 'POST', body: JSON.stringify({ environment }) });
    await refresh(); setDuplicatingResource(undefined);
    return resource;
  } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
}
```
返回新资源（公开字段），供页面调用 `ops.editResource(resource)` 进入编辑态。

**面板位置**：紧跟在被复制资源行下方（同组内），避免遮挡；含一个 `<select>`（已有组 + 「新建资源组…」选项）或 `<input list>`（复用页面已有的 `env-${item.id}` datalist，与新增表单的「资源组」输入一致）。**采用 `<input list>`**：与现有表单交互一致、可输入新组、无需「新建」选项分支。

**面板内容**：
- 标题：「复制 {{name}}」
- 输入框：目标资源组（默认源组），datalist 为该项目已有组
- 若源资源带 `via`（`'via' in resource && resource.via`）：显示提示「该资源通过 SSH 跳板机连接，目标资源组中需有同组跳板机，否则复制失败」（结构判断 `'via' in resource`，与 `saveResource` 一致，不写 kind 枚举）
- 按钮：确认复制（`btnPrimary`）/ 取消（`btnSecondary`）

**Copy 按钮**：放在 Pencil 之前，样式与编辑按钮一致（hover 色 `text-slate-600 dark:text-slate-300`），`disabled={ops.busy}`。

### 后端设计

**契约** `src/shared/contracts.ts`：
```ts
export const resourceDuplicateInput = z.object({ environment: environmentName }).strict();
```

**服务** `src/server/resourceService.ts`：
```ts
export async function duplicateResource(
  project: Project,
  source: Resource,
  environment: string,
  secrets: SecretStore,
  persist: () => Promise<void>,
  validate = validateResource,
) {
  const { id: _id, enabled: _enabled, ...config } = source;
  const parsed = resourceInput.safeParse({ ...config, name: `${source.name}-copy`, environment });
  if (!parsed.success) throw new Error('源资源配置无效，无法复制');
  const candidate = { ...parsed.data, id: randomUUID(), enabled: false } as Resource;
  const secret = await secrets.get(source.id).catch(() => undefined);
  return saveResource(project, candidate, secret, secrets, persist, validate);
}
```
需要新增 import：`randomUUID`（`node:crypto`）、`resourceInput`（`../shared/contracts.js`）。

**路由** `src/server/routes/projects.ts`（置于 PUT 之后、PATCH 之前）：
```ts
app.post('/api/v1/projects/:id/resources/:resourceId/duplicate', async (req, res) => {
  const project = projects.get(req.params.id);
  if (!project) { res.status(404).json({ error: 'Project not found' }); return; }
  const source = project.resources.find(resource => resource.id === req.params.resourceId);
  if (!source) { res.status(404).json({ error: 'Resource not found' }); return; }
  if (deps.environment().isTestProject(project.id)) { res.status(403).json({ error: '测试环境请通过验证工具管理' }); return; }
  if (projectIsBusy(project.id)) { res.status(409).json({ error: '项目正在诊断或修改环境，请完成后重试' }); return; }
  let input: ReturnType<typeof resourceDuplicateInput.parse>;
  try { input = resourceDuplicateInput.parse(req.body); }
  catch { res.status(400).json({ error: '请提供有效的目标资源组' }); return; }
  await projectLock.run(project.id, async () => {
    try {
      const resource = await duplicateResource(project, source, input.environment, secrets, persist);
      res.status(201).json({ data: resource });
    } catch (error) { res.status(422).json({ error: error instanceof Error ? error.message : '复制后的连接验证或保存失败' }); }
  });
});
```
路由仅做：查项目 / 查资源 → 测试项目 403 → 互斥 → 解析入参 → 调服务 → 响应。领域规则全在 `duplicateResource` / `saveResource`。

### 数据流

1. 用户在资源行点 Copy → `setDuplicatingResource({ projectId, resource, environment: 源组 })` → 面板展开。
2. 用户改目标组（可选）→ 点「确认复制」→ `ops.duplicateResource(projectId, resourceId, environment)`。
3. 前端 `POST /api/v1/projects/:id/resources/:resourceId/duplicate` `{ environment }`。
4. 路由校验 → `projectLock.run` → `duplicateResource` → `saveResource`：剥离 id → 改名改组 → `resourceInput.parse` 补默认 → 取源凭据 → 连接验证 → 写新凭据 → `persist()`。
5. 返回 201 `{ data: 新资源 }`（注意：POST 返回的是 `resource` 而非 `publicResource`，与现有 POST 一致；密码不在 Resource 对象上，安全）。
6. 前端 `refresh()` 刷新项目列表 → `setDuplicatingResource(undefined)` 关面板 → 返回新资源。
7. 页面拿到返回值 → `ops.setEnvironmentFormProject(projectId)` + `ops.editResource(newResource)` → 表单展开进入编辑态，名称显示 `xxx-copy`、资源组为目标组、k8s 的 namespace 为源值待改。
8. 用户改 namespace / 名称 → 点「保存修改」→ 现有 PUT 流程（`saveResource` 编辑分支，保留 id 与 enabled）。

---

## 4. 实施步骤

### 步骤 1：新增复制请求契约

- **目标**：定义复制接口的入参 schema。
- **文件**：
  - 修改：`src/shared/contracts.ts`
- **产出**：在 `resourceUpdateRequest`（L93）之后新增一行：
  ```ts
  export const resourceDuplicateInput = z.object({ environment: environmentName }).strict();
  ```
- **技能**：无需激活
- **验证**：`node --import tsx --test --test-force-exit src/server/architecture.test.ts` 通过（契约文件改动会被注册表契约测试覆盖）；`pnpm arch:guard` 通过（shared 仅依赖 zod）。

### 步骤 2：实现 `duplicateResource` 服务函数

- **目标**：把「剥离身份 → 改名改组 → 重新 parse → 取凭据 → 走 saveResource」的领域逻辑落在服务层。
- **文件**：
  - 修改：`src/server/resourceService.ts`
- **产出**：
  1. 文件顶部 import 调整为：
     ```ts
     import { randomUUID } from 'node:crypto';
     import { resourceInput, type Project, type Resource } from '../shared/contracts.js';
     import { validateResource, type SecretStore } from './connectors.js';
     ```
  2. 在 `saveResource` 函数之后追加：
     ```ts
     /** 复制资源：剥离 id 与启用状态、改名改组并带上源凭据，复用 saveResource 的校验与回滚。 */
     export async function duplicateResource(
       project: Project,
       source: Resource,
       environment: string,
       secrets: SecretStore,
       persist: () => Promise<void>,
       validate = validateResource,
     ) {
       const { id: _id, enabled: _enabled, ...config } = source;
       const parsed = resourceInput.safeParse({ ...config, name: `${source.name}-copy`, environment });
       if (!parsed.success) throw new Error('源资源配置无效，无法复制');
       const candidate = { ...parsed.data, id: randomUUID(), enabled: false } as Resource;
       const secret = await secrets.get(source.id).catch(() => undefined);
       return saveResource(project, candidate, secret, secrets, persist, validate);
     }
     ```
- **技能**：无需激活
- **验证**：`pnpm typecheck` 通过（`_id` / `_enabled` 以 `_` 前缀绕过 `noUnusedLocals`）。

### 步骤 3：为 `duplicateResource` 编写单测

- **目标**：验证复制语义——凭据随复制、新 id、enabled=false、via 跨组被拒、无凭据资源可复制、连接验证失败不落库。
- **文件**：
  - 修改：`src/server/resourceService.test.ts`
- **产出**：
  1. import 改为 `import { duplicateResource, saveResource } from './resourceService.js';`
  2. 在文件末尾追加：
     ```ts
     test('duplicate copies credentials under a new id, disabled, with -copy suffix', async () => {
       const { database, project, secrets, credentials } = fixture();
       let validatedSecret: string | undefined;
       const created = await duplicateResource(project, database, 'staging', secrets, async () => undefined, async (_project, candidate, secret) => {
         validatedSecret = secret;
         return { status: 'available', detail: 'connected' };
       });
       assert.equal(project.resources.length, 3);
       assert.notEqual(created.id, database.id);
       assert.equal(created.name, 'orders-copy');
       assert.equal(created.environment, 'staging');
       assert.equal(created.enabled, false);
       assert.equal(validatedSecret, 'db-password');
       assert.equal(credentials.get(created.id), 'db-password');
       assert.equal(credentials.get(database.id), 'db-password');
     });

     test('duplicate without a credential still works for resources that do not require one', async () => {
       const { project, secrets, credentials } = fixture();
       const docker: Resource = { id: 'docker', kind: 'docker', name: 'engine', containers: [], logFiles: [], transport: 'socket', socketPath: '/var/run/docker.sock', environment: 'default' };
       project.resources.push(docker);
       const created = await duplicateResource(project, docker, 'default', secrets, async () => undefined, available);
       assert.equal(created.kind, 'docker');
       assert.equal(created.enabled, false);
       assert.equal(credentials.has(created.id), false);
     });

     test('duplicate into a group without the SSH jump host is rejected', async () => {
       const { database, project, secrets, credentials } = fixture();
       await assert.rejects(duplicateResource(project, database, 'prod', secrets, async () => assert.fail('must not persist'), available), /同一资源组/);
       assert.equal(project.resources.length, 2);
       assert.equal(credentials.size, 2);
     });

     test('duplicate keeps the source resource untouched when validation fails', async () => {
       const { database, project, secrets, credentials } = fixture();
       const before = project.resources.map(resource => ({ ...resource }));
       await assert.rejects(duplicateResource(project, database, 'default', secrets, async () => assert.fail('must not persist'), async () => { throw new Error('unreachable'); }), /unreachable/);
       assert.deepEqual(project.resources, before);
       assert.equal(credentials.size, 2);
     });
     ```
     注意：第 3 个用例里 `database` 带 `via: ssh.id`（ssh 在 default 组），复制到 `prod` 组会触发 `saveResource` 的「SSH 跳板机必须与资源属于同一资源组」；此时 `secrets.get(created.id)` 不会被写入，`credentials.size` 仍为 2。
- **技能**：无需激活
- **验证**：`node --import tsx --test --test-force-exit src/server/resourceService.test.ts` 全部通过（原有 9 个 + 新增 4 个）。

### 步骤 4：新增复制路由

- **目标**：暴露 `POST /api/v1/projects/:id/resources/:resourceId/duplicate`。
- **文件**：
  - 修改：`src/server/routes/projects.ts`
- **产出**：
  1. L3 的 shared import 列表中加入 `resourceDuplicateInput`。
  2. L6 的 import 改为 `import { duplicateResource, saveResource } from '../resourceService.js';`
  3. 在 PUT 路由（L152-166）之后、PATCH 路由之前插入步骤 3「后端设计」中的路由代码。
- **技能**：无需激活
- **验证**：`pnpm arch:guard` 通过（routes 文件约 220 行 < 250 预算；仅 import `resourceService`、`connectors`、`shared`，未触碰红线）；`pnpm typecheck` 通过。

### 步骤 5：为复制端点编写集成测试

- **目标**：端到端验证 201 / 400 / 404 / 凭据复制 / enabled=false。
- **文件**：
  - 修改：`src/server/api.test.ts`
- **产出**：在 `runs bind the selected resource group...` 测试（L461）之后追加。沿用该测试的本地 pprof server 起法（`auth: 'none'` 的 runtime 资源无需凭据，连接验证走本地 HTTP）：
  ```ts
  test('duplicating a resource copies config under a new id in the chosen group, disabled', async () => {
    const headers = { 'Content-Type': 'application/json' };
    const pprof = createServer((req, res) => {
      if (req.url === '/debug/pprof/') { res.end('<html><title>/debug/pprof/</title> heap allocs goroutine</html>'); return; }
      res.statusCode = 404; res.end('not found');
    });
    await new Promise<void>(resolve => pprof.listen(0, '127.0.0.1', resolve));
    const port = (pprof.address() as { port: number }).port;
    try {
      const projects = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data;
      const project = projects[0];
      const config = { kind: 'runtime', name: 'go-api', host: '127.0.0.1', port, provider: 'go-pprof', scheme: 'http', basePath: '/debug/pprof', auth: 'none', environment: 'prod' };
      const created = await fetch(`${url}/api/v1/projects/${project.id}/resources`, { method: 'POST', headers, body: JSON.stringify({ config }) });
      assert.equal(created.status, 201);
      const source = (await created.json() as { data: Record<string, unknown> }).data;

      const badBody = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(source.id)}/duplicate`, { method: 'POST', headers, body: JSON.stringify({}) });
      assert.equal(badBody.status, 400);
      const missing = await fetch(`${url}/api/v1/projects/${project.id}/resources/not-a-resource/duplicate`, { method: 'POST', headers, body: JSON.stringify({ environment: 'staging' }) });
      assert.equal(missing.status, 404);

      const duplicated = await fetch(`${url}/api/v1/projects/${project.id}/resources/${String(source.id)}/duplicate`, { method: 'POST', headers, body: JSON.stringify({ environment: 'staging' }) });
      assert.equal(duplicated.status, 201);
      const copy = (await duplicated.json() as { data: Record<string, unknown> }).data;
      assert.equal(copy.name, 'go-api-copy');
      assert.equal(copy.environment, 'staging');
      assert.equal(copy.enabled, false);
      assert.notEqual(copy.id, source.id);

      const listed = (await (await fetch(`${url}/api/v1/projects`, { headers })).json() as { data: Project[] }).data.find(item => item.id === project.id)!;
      assert.equal(listed.resources.length, 2);
      assert.equal(listed.resources.find(item => item.id === copy.id)?.environment, 'staging');
      assert.equal(listed.resources.find(item => item.id === source.id)?.environment, 'prod');
    } finally { await new Promise<void>(resolve => pprof.close(() => resolve())); }
  });
  ```
- **技能**：无需激活
- **验证**：`node --import tsx --test --test-force-exit src/server/api.test.ts` 全部通过。

### 步骤 6：前端新增 `duplicateResource` 动作

- **目标**：提供调用复制接口的 hook 动作与「正在复制的资源」状态。
- **文件**：
  - 修改：`src/client/hooks/useProjectsState.ts`
- **产出**：
  1. import 改为 `import type { Project, Resource } from '../../shared/contracts.js';`
  2. 在 `knowledgeEditor` 的 useState（L16）之后新增：
     ```ts
     const [duplicatingResource, setDuplicatingResource] = useState<{ projectId: string; resource: Resource; environment: string }>();
     ```
  3. 在 `removeResource`（L42-45）之后新增：
     ```ts
     async function duplicateResource(projectId: string, resourceId: string, environment: string) {
       setBusy(true); setError('');
       try {
         const resource = await request<Resource>(`/api/v1/projects/${projectId}/resources/${resourceId}/duplicate`, { method: 'POST', body: JSON.stringify({ environment }) });
         await refresh(); setDuplicatingResource(undefined);
         return resource;
       } catch (reason) { setError(String(reason)); } finally { setBusy(false); }
     }
     ```
  4. return 对象中加入 `duplicatingResource, setDuplicatingResource, duplicateResource`（放在 `removeResource` 旁边）。
- **技能**：无需激活
- **验证**：`pnpm typecheck` 通过（文件约 105 行 < 250 预算）。

### 步骤 7：在 `useOpsApp` 透传

- **目标**：让页面组件能通过 `ops.*` 访问新动作与状态。
- **文件**：
  - 修改：`src/client/useOpsApp.ts`
- **产出**：L68 的 `removeResource: proj.removeResource,` 之后追加 `duplicatingResource: proj.duplicatingResource, setDuplicatingResource: proj.setDuplicatingResource, duplicateResource: proj.duplicateResource,`
- **技能**：无需激活
- **验证**：`pnpm typecheck` 通过（文件约 75 行 < 200 预算）。

### 步骤 8：新增 i18n 文案

- **目标**：中英文同步新增复制相关文案。
- **文件**：
  - 修改：`src/client/locales/zh.ts`
  - 修改：`src/client/locales/en.ts`
- **产出**：在两个文件的 `environments` 段 `deleteResource` 行（zh.ts L281 / en.ts L281）之后插入：
  - zh.ts：
    ```ts
    duplicateResource: '复制资源',
    duplicateTitle: '复制 {{name}}',
    duplicateTargetGroup: '目标资源组',
    duplicateViaHint: '该资源通过 SSH 跳板机连接，目标资源组中需有同组跳板机，否则复制会失败。',
    duplicateConfirm: '确认复制',
    ```
  - en.ts：
    ```ts
    duplicateResource: 'Duplicate resource',
    duplicateTitle: 'Duplicate {{name}}',
    duplicateTargetGroup: 'Target resource group',
    duplicateViaHint: 'This resource connects through an SSH jump host. The target group must contain a jump host in the same group, or the copy will fail.',
    duplicateConfirm: 'Duplicate',
    ```
  `ops.common.cancel` 已存在，直接复用。
- **技能**：无需激活
- **验证**：`pnpm typecheck` 通过（`en.ts` 的 `satisfies Dict` 保证 key 对齐；漏加任一侧编译失败）。

### 步骤 9：EnvironmentsPage 加 Copy 按钮与内联选组面板

- **目标**：资源行新增复制入口，点击展开选组面板，确认后复制并进入编辑态。
- **文件**：
  - 修改：`src/client/components/EnvironmentsPage.tsx`
- **产出**：
  1. L1 import 改为 `import { Copy, Fingerprint, Pencil, Plus, Trash2 } from 'lucide-react';`，并新增 `import { useState } from 'react';`（若复制成功提示需要本地状态；否则不加）。
  2. 资源行操作区（L85 `<div className="flex shrink-0 items-center gap-1">`）中，在 Pencil 编辑按钮（L98）**之前**插入：
     ```tsx
     <button
       type="button"
       title={t('ops.environments.duplicateResource')}
       aria-label={t('ops.environments.duplicateResource')}
       disabled={ops.busy}
       className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-600 dark:text-slate-500 dark:hover:bg-slate-700/50 dark:hover:text-slate-300"
       onClick={() => ops.setDuplicatingResource({ projectId: item.id, resource, environment: resource.environment ?? 'default' })}
     >
       <Copy size={12} />
     </button>
     ```
  3. 资源行 `</div>`（L119）之后、`)})` 之前，即每个资源行渲染完后，插入面板：
     ```tsx
     {ops.duplicatingResource?.projectId === item.id && ops.duplicatingResource.resource.id === resource.id && (
       <div className="ml-[72px] rounded-lg border border-blue-200 bg-blue-50 p-2.5 dark:border-blue-500/30 dark:bg-blue-500/10">
         <p className="text-[11px] font-medium text-slate-700 dark:text-slate-200">{t('ops.environments.duplicateTitle', { name: resource.name })}</p>
         <input
           aria-label={t('ops.environments.duplicateTargetGroup')}
           className={`${input} mt-2`}
           list={`env-${item.id}`}
           placeholder={t('ops.environments.environmentPlaceholder')}
           value={ops.duplicatingResource.environment}
           onChange={event => ops.setDuplicatingResource({ ...ops.duplicatingResource, environment: event.target.value })}
         />
         {'via' in resource && resource.via && (
           <p className={`${hint} mt-1.5`}>{t('ops.environments.duplicateViaHint')}</p>
         )}
         <div className="mt-2 flex gap-2">
           <button
             type="button"
             className={`${btnPrimary} h-8`}
             disabled={ops.busy || !ops.duplicatingResource.environment.trim()}
             onClick={async () => {
               const copy = await ops.duplicateResource(item.id, resource.id, ops.duplicatingResource.environment.trim());
               if (copy) { ops.setEnvironmentFormProject(item.id); ops.editResource(copy); }
             }}
           >
             {t('ops.environments.duplicateConfirm')}
           </button>
           <button type="button" className={`${btnSecondary} h-8`} disabled={ops.busy} onClick={() => ops.setDuplicatingResource(undefined)}>
             {t('ops.common.cancel')}
           </button>
         </div>
       </div>
     )}
     ```
     样式说明：`ml-[72px]` 对齐资源名（badge 宽 `w-16` = 64px + gap `gap-2.5` = 10px ≈ 74px），浅色 `bg-blue-50 border-blue-200`、深色 `dark:bg-blue-500/10 dark:border-blue-500/30`，符合 CLAUDE.md §5 双主题要求。
  4. 注意：步骤 6 的 `duplicateResource` 在 `refresh()` 后已 `setDuplicatingResource(undefined)`，但闭包里的 `ops.duplicatingResource.environment` 是渲染时快照，`trim()` 调用在闭包内取值，不受影响。
- **技能**：`tailwind-styling`（双主题类名参考）
- **验证**：`pnpm typecheck` 通过；`pnpm arch:guard` 通过（文件约 510 行——**超出 500 预算**，见步骤 10 拆分）。

### 步骤 10：拆分 EnvironmentsPage 以满足行数预算

- **目标**：`src/client/components/*.tsx` 预算 500 行，步骤 9 后约 510 行，把新增的面板抽成独立组件，让两个文件都在预算内。
- **文件**：
  - 创建：`src/client/components/DuplicateResourcePanel.tsx`
  - 修改：`src/client/components/EnvironmentsPage.tsx`
- **产出**：
  1. 新建 `src/client/components/DuplicateResourcePanel.tsx`：
     ```tsx
     import { useTranslation } from 'react-i18next';
     import type { Resource } from '../../shared/contracts.js';
     type Duplicating = { projectId: string; resource: Resource; environment: string };
     /** 资源复制的内联选组面板：确认后由父组件调复制接口并进入编辑态。 */
     export function DuplicateResourcePanel({ duplicating, onChange, onConfirm, onCancel, datalistId, busy }: {
       duplicating: Duplicating;
       onChange: (next: Duplicating) => void;
       onConfirm: () => void;
       onCancel: () => void;
       datalistId: string;
       busy: boolean;
     }) {
       const { t } = useTranslation();
       return (
         <div className="ml-[72px] rounded-lg border border-blue-200 bg-blue-50 p-2.5 dark:border-blue-500/30 dark:bg-blue-500/10">
           <p className="text-[11px] font-medium text-slate-700 dark:text-slate-200">{t('ops.environments.duplicateTitle', { name: duplicating.resource.name })}</p>
           <input
             aria-label={t('ops.environments.duplicateTargetGroup')}
             className={`${input} mt-2`}
             list={datalistId}
             placeholder={t('ops.environments.environmentPlaceholder')}
             value={duplicating.environment}
             onChange={event => onChange({ ...duplicating, environment: event.target.value })}
           />
           {'via' in duplicating.resource && duplicating.resource.via && (
             <p className={`${hint} mt-1.5`}>{t('ops.environments.duplicateViaHint')}</p>
           )}
           <div className="mt-2 flex gap-2">
             <button type="button" className={`${btnPrimary} h-8`} disabled={busy || !duplicating.environment.trim()} onClick={onConfirm}>
               {t('ops.environments.duplicateConfirm')}
             </button>
             <button type="button" className={`${btnSecondary} h-8`} disabled={busy} onClick={onCancel}>
               {t('ops.common.cancel')}
             </button>
           </div>
         </div>
       );
     }
     ```
     需 `import { btnPrimary, btnSecondary, hint, input } from '../styles.js';`
  2. `EnvironmentsPage.tsx` 中步骤 9.3 的内联 JSX 替换为：
     ```tsx
     {ops.duplicatingResource?.projectId === item.id && ops.duplicatingResource.resource.id === resource.id && (
       <DuplicateResourcePanel
         duplicating={ops.duplicatingResource}
         datalistId={`env-${item.id}`}
         busy={ops.busy}
         onChange={ops.setDuplicatingResource}
         onCancel={() => ops.setDuplicatingResource(undefined)}
         onConfirm={async () => {
           const copy = await ops.duplicateResource(item.id, resource.id, ops.duplicatingResource.environment.trim());
           if (copy) { ops.setEnvironmentFormProject(item.id); ops.editResource(copy); }
         }}
       />
     )}
     ```
     并在文件顶部 `import { DuplicateResourcePanel } from './DuplicateResourcePanel.js';`
- **技能**：`react-component`
- **验证**：`pnpm arch:guard` 通过（EnvironmentsPage ≈ 485 行、DuplicateResourcePanel ≈ 45 行，均 < 500）；`pnpm typecheck` 通过。

### 步骤 11：手动联调验证

- **目标**：确认端到端体验与双主题显示。
- **文件**：无代码改动
- **产出**：按以下清单在运行中的开发服务器上逐项确认（`pnpm dev`）：
  1. 环境管理页任一资源行出现 Copy 图标，hover 显示「复制资源」；Light / Dark 主题下均可见、不刺眼。
  2. 点击 Copy → 行下方展开「复制 xxx」面板，目标资源组默认为源组，datalist 下拉含该项目已有组。
  3. 输入新组名 `staging` → 点「确认复制」→ 按钮进入 busy → 列表刷新，新资源 `xxx-copy` 出现在 `staging` 组且标记「已关闭」，面板收起，该项目的新增表单展开为编辑态（标题「编辑 xxx-copy」）。
  4. 在编辑态改 k8s 的 namespace → 点「保存修改」→ 成功，资源仍为关闭状态。
  5. 对带 SSH 跳板的资源点 Copy → 面板显示跳板提示；选一个没有跳板的组 → 确认后报错「SSH 跳板机必须与资源属于同一资源组」，面板保持打开。
  6. 复制名称接近 120 字上限的资源 → 报错（zod name 校验），不落库。
  7. 切换语言到 English → 面板文案为英文。
- **技能**：`verify`
- **验证**：以上 7 项全部通过。

### 步骤 12：运行完整校验并提交

- **目标**：确保全部门禁通过后提交。
- **文件**：无代码改动
- **产出**：
  1. `pnpm verify:quick`（typecheck + arch:guard）
  2. `node --import tsx --test --test-force-exit src/server/resourceService.test.ts src/server/api.test.ts src/server/architecture.test.ts`
  3. 通过后提交：
     ```bash
     git add src/shared/contracts.ts src/server/resourceService.ts src/server/resourceService.test.ts \
             src/server/routes/projects.ts src/server/api.test.ts src/client/hooks/useProjectsState.ts \
             src/client/useOpsApp.ts src/client/components/EnvironmentsPage.tsx \
             src/client/components/DuplicateResourcePanel.tsx src/client/locales/zh.ts src/client/locales/en.ts
     git commit -m "feat(ops): 支持复制环境资源"
     ```
     注意：`src/client/useResourceForm.ts` 有一处**未提交的既有改动**（`resourceGroup` 初始值 `DEFAULT_ENVIRONMENT` → `''`），不属于本特性，**不要**一起 add。
- **技能**：`git-workflow`
- **验证**：`git status` 仅剩 `useResourceForm.ts` 的既有改动；`git log -1` 显示新提交。

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对策略 |
|------|--------|------|---------|
| 带凭据复制把生产密码带到新资源，用户误启用后重复采集 | 低 | 中 | 新资源默认 `enabled: false`，复制后自动进入编辑态引导用户先改再开；与源资源同凭据是用户明确诉求（避免重填） |
| `via` 跨组复制失败，用户不理解原因 | 中 | 低 | 面板对带 via 的资源预先显示提示；`saveResource` 抛出的中文错误直接展示 |
| `-copy` 后缀导致名称超 120 字上限 | 低 | 低 | 由 zod `name.max(120)` 拦截，路由转 422 并显示错误；不做自动截断（极简） |
| 同一资源多次点击复制产生多个 `-copy` 同名资源 | 中 | 低 | 名称不唯一是现有设计（无唯一约束）；用户在编辑态可改名；不自动编号（用户已选 `-copy` 后缀方案） |
| `EnvironmentsPage.tsx` 超出 500 行预算触发 R11 | 高（若不拆分） | 中 | 步骤 10 强制抽成 `DuplicateResourcePanel.tsx`；执行时先拆再跑 arch:guard |
| `projects.ts` 路由接近 250 行预算（现 199 + ~22） | 低 | 低 | 新增约 22 行后 ≈ 221，仍在预算内；不再往该文件加其他端点 |
| 复制后立即进入编辑态，用户误点「取消」丢失复制结果 | 低 | 低 | 资源已落库，列表仍显示 `xxx-copy`（关闭状态），可再次点编辑；取消只是关表单 |
| `useResourceForm.ts` 既有未提交改动与本特性混淆 | 中 | 中 | 步骤 12 明确只 add 本特性文件，不碰 `useResourceForm.ts` |
| 并发：复制的连接验证与诊断同时进行 | 低 | 低 | 路由走 `projectLock.run`，与 POST/PUT 资源一致 |

---

## 6. 预估工作量

| 步骤 | 工作量 |
|------|--------|
| 1. 新增复制请求契约 | 小 |
| 2. 实现 `duplicateResource` | 小 |
| 3. 服务单测 | 中 |
| 4. 新增路由 | 小 |
| 5. 端点集成测试 | 中 |
| 6. 前端 `duplicateResource` 动作 | 小 |
| 7. `useOpsApp` 透传 | 小 |
| 8. i18n 文案 | 小 |
| 9. Copy 按钮 + 面板 | 中 |
| 10. 拆分面板组件 | 小 |
| 11. 手动联调 | 中 |
| 12. 完整校验 + 提交 | 小 |
| **总计** | **中（约 1.5–2 小时，含联调）** |

---

## 自检清单

**需求覆盖**：
- 「环境可以复制」→ 步骤 2/4（服务端复制含凭据）✓
- 「k8s 环境可能只是 namespace 不同」→ 步骤 9（复制后进入编辑态，namespace 为源值待改）✓
- 「需要复制后再更改」→ 步骤 9（`editResource(copy)` 进入编辑态）+ 步骤 11.4（改 namespace 保存）✓
- 用户决策：一键复制 + 编辑态 ✓ / `-copy` 后缀 ✓ / 弹窗选组 ✓ / 默认关闭 ✓

**占位符扫描**：无 TBD / TODO；每个步骤均有具体代码或具体验证命令。

**类型一致性**：
- `resourceDuplicateInput` 在步骤 1 定义，步骤 4 路由中 `resourceDuplicateInput.parse` 使用 ✓
- `duplicateResource` 服务签名（步骤 2）与路由调用（步骤 4）、单测调用（步骤 3）一致：`(project, source, environment, secrets, persist, validate?)` ✓
- `duplicateResource` 前端签名（步骤 6）`(projectId, resourceId, environment) → Promise<Resource | undefined>` 与步骤 9/10 调用一致 ✓
- `duplicatingResource` 状态形状 `{ projectId, resource, environment }` 在步骤 6 定义，步骤 10 `DuplicateResourcePanel` 的 `Duplicating` 类型一致 ✓
- i18n key `duplicateResource / duplicateTitle / duplicateTargetGroup / duplicateViaHint / duplicateConfirm` 在步骤 8 定义，步骤 9（按钮）与步骤 10（面板）全部使用，无孤儿 key ✓
- 复制成功的反馈不靠额外提示：列表刷新后 `xxx-copy` 出现在目标组并标「已关闭」、表单同时展开为「编辑 xxx-copy」编辑态，这两处可见变化已足够，不另加 toast（极简）。
