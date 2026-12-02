import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, RotateCcw, Save } from 'lucide-react'
import { ApiError, apiClient } from '@/lib/api/client'
import { useAuth } from '@/features/auth/AuthContext'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { RecoveryDependencySelect } from './RecoveryDependencySelect'
import { recoveryMessage, recoverySource, containerState, readinessLabel } from './recoveryText'

type Readiness = 'auto' | 'docker' | 'http'

interface Rule {
  name: string
  order: number
  after: string[]
  timeout: number
  settle: number
  readiness: Readiness
}

interface RuleEntry {
  name: string
  rule: Rule | null
  inherited_rule: Rule | null
  source: string
  inherited_source: string
  uses_default_order: boolean
  present: boolean
  editable: boolean
  error: string
  docker_healthcheck: boolean
  http_configured: boolean
  http_reason: string
}

interface Settings {
  revision: number
  default_order: number | null
  rules: Rule[]
}

interface RecoveryStatus {
  enabled: boolean
  revision: number
  running: boolean
  checks: Array<{ id: string; title: string; ok: boolean; detail: string }>
  frozen: boolean
  error: string
  configuration?: Settings & { file_default_order: number; entries: RuleEntry[] }
  rows: Array<{
    id: string; name: string; status: string; order: number | null
    after: string[]; wanted: boolean; attempts: number; reason: string; active: boolean
    readiness: Readiness; skipped: boolean
  }>
}

interface DraftEntry extends RuleEntry {
  custom: boolean
  order: string
  after: string[]
  timeout: string
  settle: string
  readiness: Readiness
}

interface Draft {
  revision: number
  defaultOrder: string
  fileDefaultOrder: number
  entries: DraftEntry[]
}

function ruleFields(rule: Rule) {
  return { order: String(rule.order), after: [...rule.after], timeout: String(rule.timeout), settle: String(rule.settle), readiness: rule.readiness ?? 'auto' }
}

function inheritedRule(entry: RuleEntry, defaultOrder: number): Rule {
  const rule = entry.inherited_rule ?? { name: entry.name, order: defaultOrder, after: [], timeout: 300, settle: 3, readiness: 'auto' }
  return entry.uses_default_order ? { ...rule, order: defaultOrder } : rule
}

function startDraft(configuration: NonNullable<RecoveryStatus['configuration']>): Draft {
  const defaultOrder = configuration.default_order ?? configuration.file_default_order
  return {
    revision: configuration.revision,
    defaultOrder: configuration.default_order === null ? '' : String(configuration.default_order),
    fileDefaultOrder: configuration.file_default_order,
    entries: configuration.entries.map(entry => ({
      ...entry,
      custom: entry.source === 'DockMon',
      ...ruleFields(entry.rule ?? inheritedRule(entry, defaultOrder)),
    })),
  }
}

function settingsPayload(draft: Draft): Settings {
  return {
    revision: draft.revision,
    default_order: draft.defaultOrder.trim() === '' ? null : Number(draft.defaultOrder),
    rules: draft.entries.filter(entry => entry.custom).map(entry => ({
      name: entry.name,
      order: Number(entry.order),
      after: [...entry.after],
      timeout: Number(entry.timeout),
      settle: Number(entry.settle),
      readiness: entry.readiness,
    })),
  }
}

function errorMessage(error: Error): string {
  if (error instanceof ApiError && error.data && typeof error.data === 'object' && 'detail' in error.data) {
    const detail = error.data.detail
    if (Array.isArray(detail)) {
      return detail.map((item: { loc?: Array<string | number>; msg?: string }) =>
        `${item.loc?.filter(part => part !== 'body').join('.') ?? '规则'}: ${recoveryMessage(item.msg ?? 'Invalid value')}`
      ).join('; ')
    }
  }
  return recoveryMessage(error.message)
}

export function HostRecoveryTab({ hostId }: { hostId: string }) {
  // A keyed child prevents drafts from being carried over when switching hosts.
  return <RecoveryPanel key={hostId} hostId={hostId} />
}

function RecoveryPanel({ hostId }: { hostId: string }) {
  const { hasCapability } = useAuth()
  const canManage = hasCapability('hosts.manage')
  const queryClient = useQueryClient()
  const queryKey = ['ordered-recovery', hostId]
  const [draft, setDraft] = useState<Draft | null>(null)
  const [notice, setNotice] = useState('')
  const { data, error, isLoading } = useQuery({
    queryKey,
    queryFn: () => apiClient.get<RecoveryStatus>(`/hosts/${hostId}/ordered-recovery`),
    refetchInterval: 2000,
  })
  const save = useMutation({
    mutationFn: (settings: Settings) => apiClient.put<RecoveryStatus>(`/hosts/${hostId}/ordered-recovery`, settings),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, result)
      setDraft(null)
      setNotice('规则已保存，将用于后续的自动启动。')
    },
  })
  const activation = useMutation({
    mutationFn: (enabled: boolean) => apiClient.put<RecoveryStatus>(`/hosts/${hostId}/ordered-recovery/enabled`, {
      enabled, revision: data?.revision,
    }),
    onSuccess: async (result) => {
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData(queryKey, result)
      setNotice(result.enabled ? '顺序恢复已启用，正在运行的业务容器将纳入管理。' : '顺序恢复已关闭，规则已保留，容器当前状态不变。')
    },
    onError: () => { void queryClient.invalidateQueries({ queryKey }) },
  })

  if (isLoading) return <p className="p-6">正在加载恢复状态…</p>
  if (!data && error) return <p role="alert" className="p-6 text-red-400">{recoveryMessage(error.message)}</p>
  if (!data) return <p className="p-6">暂时无法读取恢复状态。</p>

  const configuration = data.configuration
  const active = data.rows.some(row => row.active)
  const stale = draft !== null && draft.revision !== configuration?.revision
  const defaultOrder = configuration?.default_order ?? configuration?.file_default_order ?? 500
  const ready = data.checks.length > 0 && data.checks.every(check => check.ok)
  const edit = () => {
    if (configuration) setDraft(startDraft(configuration))
    save.reset()
    setNotice('')
  }
  const changeEntry = (name: string, changes: Partial<Pick<DraftEntry, 'order' | 'after' | 'timeout' | 'settle' | 'readiness'>>) => {
    setDraft(previous => previous && {
      ...previous,
      entries: previous.entries.map(entry => entry.name === name ? { ...entry, custom: true, ...changes } : entry),
    })
    save.reset()
  }
  const resetEntry = (name: string) => {
    setDraft(previous => previous && {
      ...previous,
      entries: previous.entries.map(entry => entry.name === name ? {
        ...entry, custom: false,
        ...ruleFields(inheritedRule(entry, previous.defaultOrder === '' ? previous.fileDefaultOrder : Number(previous.defaultOrder))),
      } : entry),
    })
    save.reset()
  }
  const changeDefault = (value: string) => {
    setDraft(previous => previous && {
      ...previous,
      defaultOrder: value,
      entries: previous.entries.map(entry => !entry.custom && entry.uses_default_order
        ? { ...entry, order: value === '' ? String(previous.fileDefaultOrder) : value } : entry),
    })
    save.reset()
  }
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (draft && !stale && !active && !data.frozen && !error) save.mutate(settingsPayload(draft))
  }

  return <div className="space-y-5 p-4 md:p-6">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold">顺序启动与恢复</h2>
          <Badge variant="outline">实验性功能</Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          自动启动时逐个拉起容器，等待就绪；超时或启动重试耗尽后继续处理后续容器。顺序值越小越先启动，相同值按容器名称排序。新容器的默认顺序值为 {defaultOrder}。
        </p>
      </div>
      {!draft && canManage && configuration && <Button onClick={edit} disabled={data.frozen || activation.isPending}>
        <Pencil className="h-4 w-4" /> 编辑规则
      </Button>}
    </div>
    <div className="space-y-3 rounded-xl border border-border bg-surface-2 p-4">
      <div className="flex items-center justify-between gap-4">
        <div>
          <label htmlFor="ordered-recovery-enabled" className="font-medium">启用顺序恢复</label>
          <p className="mt-1 text-sm text-muted-foreground">
            {data.enabled
              ? data.running ? '已启用：开机恢复和异常退出由 DockMon 按规则调度。' : '已启用，但恢复已暂停。请检查下方状态。'
              : '已关闭：可先编辑规则，准备好后再启用。'}
          </p>
        </div>
        <Switch id="ordered-recovery-enabled" checked={data.enabled}
          onCheckedChange={enabled => activation.mutate(enabled)}
          disabled={!canManage || activation.isPending || save.isPending || draft !== null || !!error || (!data.enabled && !ready)} />
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        开启时接纳当前运行中且重启策略为“no”的业务容器；已经停止的容器保持停止。关闭后规则保留，现有容器继续保持当前状态。
        {draft && ' 请先保存或取消规则编辑，再切换开关。'}
      </p>
      {activation.isPending && <p role="status" className="text-sm">正在切换，请等待当前操作完成…</p>}
      {activation.error && <p role="alert" className="text-sm text-red-400">{errorMessage(activation.error)}</p>}
      <details open={!ready} className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">运行条件 · {ready ? '已满足' : '需要处理'}</summary>
        <ul className="mt-2 space-y-2">
          {data.checks.map(check => <li key={check.id} className={check.ok ? 'text-green-400' : 'text-amber-400'}>
            {check.ok ? '✓' : '○'} {check.title}
            {!check.ok && <p className="mt-1 text-xs">{recoveryMessage(check.detail)}</p>}
          </li>)}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">复用原项目的宿主机只读挂载。设置与恢复状态保存在 DockMon 数据目录，无需额外的宿主机服务。</p>
      </details>
    </div>
    {notice && <p role="status" className="rounded-lg border border-green-500/30 bg-green-500/10 p-3 text-sm text-green-400">{notice}</p>}
    {error && <p role="alert" className="text-sm text-red-400">无法刷新恢复状态： {recoveryMessage(error.message)}</p>}
    {data.frozen && <p role="status" className="text-amber-400">主机正在关闭，自动恢复已冻结。</p>}
    {data.error && <p role="alert" className="text-red-400">{recoveryMessage(data.error)}</p>}

    {draft ? <form onSubmit={submit} className="space-y-4">
      <div className="rounded-xl border border-border bg-surface-2 p-4">
        <label className="block max-w-xs space-y-2 text-sm">
          <span className="font-medium">新容器的默认顺序</span>
          <Input type="number" min={0} max={100000} step={1} value={draft.defaultOrder}
            placeholder={String(draft.fileDefaultOrder)} onChange={event => changeDefault(event.target.value)} disabled={save.isPending} />
        </label>
        <p className="mt-2 text-xs text-muted-foreground">留空时使用内置默认值 {draft.fileDefaultOrder}。</p>
        <p className="mt-3 text-sm text-muted-foreground">
          此处保存的规则优先于容器标签和默认值。“恢复继承”会移除此处的自定义规则。保存后立即用于后续自动启动，手动停止的容器仍保持停止。
        </p>
      </div>
      {stale && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 p-3 text-sm text-amber-400">
        规则已在其他会话中更改，请重新加载后编辑。
        <Button type="button" variant="outline" size="sm" onClick={edit} disabled={save.isPending}>重新加载规则</Button>
      </div>}
      {draft.entries.map(entry => <fieldset key={entry.name} disabled={save.isPending || !entry.editable}
        className="space-y-3 rounded-xl border border-border p-4">
        <legend className="px-2 text-sm font-semibold">{entry.name}</legend>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={entry.custom ? 'secondary' : 'outline'}>{entry.custom ? 'DockMon' : recoverySource(entry.inherited_source)}</Badge>
            {!entry.present && <span className="text-xs text-muted-foreground">容器不存在 · 规则已保留</span>}
            {!entry.editable && <span className="text-xs text-muted-foreground">未纳入顺序恢复</span>}
          </div>
          {entry.custom && <Button type="button" variant="ghost" size="sm" onClick={() => resetEntry(entry.name)}>
            <RotateCcw className="h-3.5 w-3.5" /> 恢复继承
          </Button>}
        </div>
        {entry.error && <p className="text-xs text-amber-400">{recoveryMessage(entry.error)}</p>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
          <label className="space-y-1 text-xs text-muted-foreground">启动顺序
            <Input aria-label={`${entry.name} 启动顺序`} type="number" min={0} max={100000} step={1} required
              value={entry.order} onChange={event => changeEntry(entry.name, { order: event.target.value })} />
          </label>
          <div className="col-span-2 space-y-1 text-xs text-muted-foreground lg:col-span-3">
            <span>等待这些容器就绪</span>
            <RecoveryDependencySelect containerName={entry.name} selected={entry.after}
              options={(configuration?.entries ?? []).map(option => ({
                name: option.name, present: option.present, state: data.rows.find(row => row.name === option.name)?.status ?? 'unknown',
              }))}
              disabled={save.isPending || !entry.editable}
              onChange={after => changeEntry(entry.name, { after })} />
          </div>
          <label className="space-y-1 text-xs text-muted-foreground">就绪超时（秒）
            <Input aria-label={`${entry.name} 就绪超时`} type="number" min={1} max={300} step="any" required
              value={entry.timeout} onChange={event => changeEntry(entry.name, { timeout: event.target.value })} />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">最短运行时长（秒）
            <Input aria-label={`${entry.name} 最短运行时长`} type="number" min={0} max={300} step="any" required
              value={entry.settle} onChange={event => changeEntry(entry.name, { settle: event.target.value })} />
          </label>
        </div>
        <div className="space-y-2 border-t border-border pt-3">
          <label className="block max-w-sm space-y-1 text-xs text-muted-foreground">
            <span>就绪检查方式</span>
            <select aria-label={`${entry.name} 就绪检查方式`} value={entry.readiness}
              onChange={event => changeEntry(entry.name, { readiness: event.target.value as Readiness })}
              className="h-9 w-full rounded-lg border border-border bg-surface-2 px-3 text-sm text-foreground focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-50">
              <option value="docker">Docker 原生健康检查</option>
              <option value="http">DockMon HTTP 健康检查</option>
              <option value="auto">兼容模式（保留原有判定）</option>
            </select>
          </label>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {entry.readiness === 'http'
              ? '使用此容器“健康检查”中已启用、由 DockMon 执行的 HTTP 检查，沿用地址、间隔和连续成功次数。本次启动后检查通过，且达到最短运行时长，即可继续；未通过则等待至就绪超时。'
              : entry.readiness === 'docker'
                ? '需要配置 Docker HEALTHCHECK；状态达到 healthy，且满足最短运行时长，即可继续；未通过则等待至就绪超时。'
                : '保留已有规则：有 Docker 健康检查时等待 healthy，没有时仅等待最短运行时长。超时后可继续启动无依赖的容器。'}
          </p>
          {entry.present && entry.readiness === 'docker' && !entry.docker_healthcheck && <p className="text-xs text-amber-400">
            此容器尚未配置 Docker HEALTHCHECK，启动后会等待至就绪超时再跳过。请先在容器配置中添加，或改用 HTTP 检查。
          </p>}
          {entry.present && entry.readiness === 'http' && !entry.http_configured && <p className="text-xs text-amber-400">
            {recoveryMessage(entry.http_reason || 'HTTP check missing or disabled')} 请到此容器的“健康检查”页面配置并启用，检查位置选择 DockMon。
          </p>}
          {entry.readiness !== 'auto' && <p className="text-xs text-muted-foreground">
            就绪等待默认及最长为 300 秒，可设置更短时间。超时后跳过当前容器，继续后续队列，不会重启运行中的容器。启动重试耗尽后也会跳过；显式依赖该容器的服务仍需等待其就绪。
          </p>}
        </div>
      </fieldset>)}
      {draft.entries.length === 0 && <p className="text-sm text-muted-foreground">尚未发现容器，仍可保存默认启动顺序。</p>}
      <div className="sticky bottom-0 space-y-3 border-t border-border bg-surface py-4">
        <p className="text-xs text-muted-foreground">检查通过后继续启动；超时或重试耗尽后跳过。依赖容器仍须按它自身选择的检查方式达到就绪。</p>
        {active && <p role="status" className="text-sm text-amber-400">有容器正在启动，请等待就绪检查结束后再保存。</p>}
        {save.error && <p role="alert" className="text-sm text-red-400">{errorMessage(save.error)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={save.isPending || stale || active || data.frozen || !!error || !canManage}>
            <Save className="h-4 w-4" /> {save.isPending ? '正在保存…' : '保存规则'}
          </Button>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => { setDraft(null); save.reset() }}>取消</Button>
        </div>
      </div>
    </form> : <>
      {!canManage && <p className="text-sm text-muted-foreground">编辑恢复规则需要主机管理权限。</p>}
      <div className="overflow-x-auto rounded-xl border border-border"><table className="w-full text-left text-sm">
        <thead className="bg-surface-2"><tr className="border-b border-border">
          {['顺序', '容器', '状态', '自动恢复', '就绪检查', '等待容器', '规则来源', '重试次数', '当前处理'].map(heading =>
            <th key={heading} className="whitespace-nowrap px-3 py-3 font-medium">{heading}</th>)}
        </tr></thead>
        <tbody>{data.rows.map(row => <tr key={row.id} className="border-b border-border last:border-0">
          <td className="px-3 py-3 font-mono">{row.order ?? '—'}</td>
          <td className="px-3 py-3 font-medium">{row.name}</td>
          <td className="px-3 py-3">{containerState(row.status)}</td>
          <td className="px-3 py-3">{data.enabled ? row.wanted ? '是' : '否' : '未启用'}</td>
          <td className="whitespace-nowrap px-3 py-3">{readinessLabel(row.readiness)}</td>
          <td className="px-3 py-3">{row.after.join(', ') || '—'}</td>
          <td className="px-3 py-3"><Badge variant="outline">{recoverySource(configuration?.entries.find(entry => entry.name === row.name)?.source ?? '—')}</Badge></td>
          <td className="px-3 py-3">{row.attempts}</td>
          <td className={`px-3 py-3 ${row.skipped ? 'text-amber-400' : 'text-muted-foreground'}`}>{recoveryMessage(row.reason || (row.active ? 'Waiting for running container' : 'Queued for recovery'))}</td>
        </tr>)}</tbody>
      </table></div>
      {data.rows.length === 0 && <p className="text-sm text-muted-foreground">正在等待发现容器。</p>}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {data.enabled
          ? '手动 Docker 命令立即生效。运行中且重启策略为“no”的容器会自动纳入管理。HTTP 健康检查继续报告告警；此主机上的健康检查自动重启和原有“自动重启”功能暂停，由顺序恢复统一调度。'
          : '顺序恢复关闭时，本页不会自动启停容器。其他自动重启功能及 Docker 原生重启策略按各自设置执行。'}
      </p>
    </>}
  </div>
}
