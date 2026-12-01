import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Pencil, RotateCcw, Save } from 'lucide-react'
import { ApiError, apiClient } from '@/lib/api/client'
import { useAuth } from '@/features/auth/AuthContext'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { RecoveryDependencySelect } from './RecoveryDependencySelect'

interface Rule {
  name: string
  order: number
  after: string[]
  timeout: number
  settle: number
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
}

interface Settings {
  revision: number
  default_order: number | null
  rules: Rule[]
}

interface RecoveryStatus {
  enabled: boolean
  frozen: boolean
  error: string
  configuration?: Settings & { file_default_order: number; entries: RuleEntry[] }
  rows: Array<{
    id: string; name: string; status: string; order: number | null
    after: string[]; wanted: boolean; attempts: number; reason: string; active: boolean
  }>
}

interface DraftEntry extends RuleEntry {
  custom: boolean
  order: string
  after: string[]
  timeout: string
  settle: string
}

interface Draft {
  revision: number
  defaultOrder: string
  fileDefaultOrder: number
  entries: DraftEntry[]
}

function ruleFields(rule: Rule) {
  return { order: String(rule.order), after: [...rule.after], timeout: String(rule.timeout), settle: String(rule.settle) }
}

function inheritedRule(entry: RuleEntry, defaultOrder: number): Rule {
  const rule = entry.inherited_rule ?? { name: entry.name, order: defaultOrder, after: [], timeout: 120, settle: 3 }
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
    })),
  }
}

function errorMessage(error: Error): string {
  if (error instanceof ApiError && error.data && typeof error.data === 'object' && 'detail' in error.data) {
    const detail = error.data.detail
    if (Array.isArray(detail)) {
      return detail.map((item: { loc?: Array<string | number>; msg?: string }) =>
        `${item.loc?.filter(part => part !== 'body').join('.') ?? 'Rule'}: ${item.msg ?? 'Invalid value'}`
      ).join('; ')
    }
  }
  return error.message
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
      setNotice('Rules saved. The new settings apply to subsequent automatic starts.')
    },
  })

  if (isLoading) return <p className="p-6">Loading recovery status…</p>
  if (!data && error) return <p role="alert" className="p-6 text-red-400">{error.message}</p>
  if (!data?.enabled) return <p className="p-6 text-muted-foreground">Ordered recovery is not enabled for this host.</p>

  const configuration = data.configuration
  const active = data.rows.some(row => row.active)
  const stale = draft !== null && draft.revision !== configuration?.revision
  const defaultOrder = configuration?.default_order ?? configuration?.file_default_order ?? 500
  const edit = () => {
    if (configuration) setDraft(startDraft(configuration))
    save.reset()
    setNotice('')
  }
  const changeEntry = (name: string, changes: Partial<Pick<DraftEntry, 'order' | 'after' | 'timeout' | 'settle'>>) => {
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
          <h2 className="text-lg font-semibold">Ordered recovery</h2>
          <Badge variant="outline">Experimental</Badge>
        </div>
        <p className="max-w-3xl text-sm text-muted-foreground">
          Automatic starts run one at a time, waiting for container readiness. Lower order numbers start first;
          containers with the same order are sorted by name. New containers use order {defaultOrder}.
        </p>
      </div>
      {!draft && canManage && configuration && <Button onClick={edit} disabled={data.frozen}>
        <Pencil className="h-4 w-4" /> Edit rules
      </Button>}
    </div>
    {notice && <p role="status" className="rounded-lg border border-green-500/30 bg-green-500/10 p-3 text-sm text-green-400">{notice}</p>}
    {error && <p role="alert" className="text-sm text-red-400">Unable to refresh recovery status: {error.message}</p>}
    {data.frozen && <p role="status" className="text-amber-400">Recovery is frozen for host shutdown.</p>}
    {data.error && <p role="alert" className="text-red-400">{data.error}</p>}

    {draft ? <form onSubmit={submit} className="space-y-4">
      <div className="rounded-xl border border-border bg-surface-2 p-4">
        <label className="block max-w-xs space-y-2 text-sm">
          <span className="font-medium">Default order for new containers</span>
          <Input type="number" min={0} max={100000} step={1} value={draft.defaultOrder}
            placeholder={String(draft.fileDefaultOrder)} onChange={event => changeDefault(event.target.value)} disabled={save.isPending} />
        </label>
        <p className="mt-2 text-xs text-muted-foreground">Leave blank to inherit {draft.fileDefaultOrder} from the configuration file.</p>
        <p className="mt-3 text-sm text-muted-foreground">
          Rules saved here take priority over container labels and the configuration file. Restore inherited removes
          a saved override. Saving takes effect immediately and preserves manually stopped containers.
        </p>
      </div>
      {stale && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 p-3 text-sm text-amber-400">
        Rules changed in another session. Reload to edit the latest settings.
        <Button type="button" variant="outline" size="sm" onClick={edit} disabled={save.isPending}>Reload rules</Button>
      </div>}
      {draft.entries.map(entry => <fieldset key={entry.name} disabled={save.isPending || !entry.editable}
        className="space-y-3 rounded-xl border border-border p-4">
        <legend className="px-2 text-sm font-semibold">{entry.name}</legend>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={entry.custom ? 'secondary' : 'outline'}>{entry.custom ? 'DockMon' : entry.inherited_source}</Badge>
            {!entry.present && <span className="text-xs text-muted-foreground">Container absent · rule retained</span>}
            {!entry.editable && <span className="text-xs text-muted-foreground">Outside ordered recovery</span>}
          </div>
          {entry.custom && <Button type="button" variant="ghost" size="sm" onClick={() => resetEntry(entry.name)}>
            <RotateCcw className="h-3.5 w-3.5" /> Restore inherited
          </Button>}
        </div>
        {entry.error && <p className="text-xs text-amber-400">{entry.error}</p>}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
          <label className="space-y-1 text-xs text-muted-foreground">Order
            <Input aria-label={`${entry.name} order`} type="number" min={0} max={100000} step={1} required
              value={entry.order} onChange={event => changeEntry(entry.name, { order: event.target.value })} />
          </label>
          <div className="col-span-2 space-y-1 text-xs text-muted-foreground lg:col-span-3">
            <span>Wait for containers</span>
            <RecoveryDependencySelect containerName={entry.name} selected={entry.after}
              options={(configuration?.entries ?? []).map(option => ({
                name: option.name, present: option.present, state: data.rows.find(row => row.name === option.name)?.status ?? 'unknown',
              }))}
              disabled={save.isPending || !entry.editable}
              onChange={after => changeEntry(entry.name, { after })} />
          </div>
          <label className="space-y-1 text-xs text-muted-foreground">Ready timeout (s)
            <Input aria-label={`${entry.name} readiness timeout`} type="number" min={1} max={3600} step="any" required
              value={entry.timeout} onChange={event => changeEntry(entry.name, { timeout: event.target.value })} />
          </label>
          <label className="space-y-1 text-xs text-muted-foreground">Minimum uptime (s)
            <Input aria-label={`${entry.name} minimum uptime`} type="number" min={0} max={300} step="any" required
              value={entry.settle} onChange={event => changeEntry(entry.name, { settle: event.target.value })} />
          </label>
        </div>
      </fieldset>)}
      {draft.entries.length === 0 && <p className="text-sm text-muted-foreground">No containers discovered yet. You can still save a default order.</p>}
      <div className="sticky bottom-0 space-y-3 border-t border-border bg-surface py-4">
        <p className="text-xs text-muted-foreground">Readiness requires the minimum uptime and a passing Docker health check, when one is configured.</p>
        {active && <p role="status" className="text-sm text-amber-400">A container is starting. Saving will be available after its readiness check.</p>}
        {save.error && <p role="alert" className="text-sm text-red-400">{errorMessage(save.error)}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={save.isPending || stale || active || data.frozen || !!error || !canManage}>
            <Save className="h-4 w-4" /> {save.isPending ? 'Saving…' : 'Save rules'}
          </Button>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={() => { setDraft(null); save.reset() }}>Cancel</Button>
        </div>
      </div>
    </form> : <>
      {!canManage && <p className="text-sm text-muted-foreground">Host management permission is required to edit recovery rules.</p>}
      <div className="overflow-x-auto rounded-xl border border-border"><table className="w-full text-left text-sm">
        <thead className="bg-surface-2"><tr className="border-b border-border">
          {['Order', 'Container', 'State', 'Restore', 'Wait for', 'Source', 'Attempts', 'Decision'].map(heading =>
            <th key={heading} className="whitespace-nowrap px-3 py-3 font-medium">{heading}</th>)}
        </tr></thead>
        <tbody>{data.rows.map(row => <tr key={row.id} className="border-b border-border last:border-0">
          <td className="px-3 py-3 font-mono">{row.order ?? '—'}</td>
          <td className="px-3 py-3 font-medium">{row.name}</td>
          <td className="px-3 py-3">{row.status}</td>
          <td className="px-3 py-3">{row.wanted ? 'Yes' : 'No'}</td>
          <td className="px-3 py-3">{row.after.join(', ') || '—'}</td>
          <td className="px-3 py-3"><Badge variant="outline">{configuration?.entries.find(entry => entry.name === row.name)?.source ?? '—'}</Badge></td>
          <td className="px-3 py-3">{row.attempts}</td>
          <td className="px-3 py-3 text-muted-foreground">{row.active ? 'Waiting for readiness' : row.reason || 'Queued for recovery'}</td>
        </tr>)}</tbody>
      </table></div>
      {data.rows.length === 0 && <p className="text-sm text-muted-foreground">Waiting for containers to be discovered.</p>}
      <p className="text-xs leading-relaxed text-muted-foreground">
        Manual Docker commands take effect immediately. Running containers with restart policy “no” are adopted automatically.
        HTTP health checks continue to report alerts; their automatic restart action and legacy Auto-Restart switches are suspended on this host.
      </p>
    </>}
  </div>
}
