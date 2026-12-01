import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/lib/api/client'

interface RecoveryStatus {
  enabled: boolean
  frozen: boolean
  error: string
  rows: Array<{
    id: string; name: string; status: string; order: number | null
    after: string[]; wanted: boolean; attempts: number; reason: string; active: boolean
  }>
}

export function HostRecoveryTab({ hostId }: { hostId: string }) {
  const { data, error, isLoading } = useQuery({
    queryKey: ['ordered-recovery', hostId],
    queryFn: () => apiClient.get<RecoveryStatus>(`/hosts/${hostId}/ordered-recovery`),
    refetchInterval: 2000,
  })
  if (isLoading) return <p className="p-6">Loading recovery status…</p>
  if (error) return <p className="p-6 text-red-400">{error.message}</p>
  if (!data?.enabled) return <p className="p-6 text-muted-foreground">Ordered recovery is not enabled for this host.</p>
  return <div className="space-y-4 p-6">
    <h2 className="text-lg font-semibold">Ordered recovery · experimental</h2>
    <p className="text-sm text-muted-foreground">
      Automatic starts run one at a time. Manual Docker commands take effect immediately.
      New running containers with restart policy “no” are adopted automatically.
      Rules come from recovery configuration and container labels. HTTP health checks report alerts;
      their automatic restart action is suspended on this host.
      Legacy Auto-Restart switches are unavailable while ordered recovery is enabled.
    </p>
    {data.frozen && <p role="status" className="text-amber-400">Recovery is frozen for host shutdown.</p>}
    {data.error && <p role="alert" className="text-red-400">{data.error}</p>}
    <div className="overflow-x-auto"><table className="w-full text-left text-sm">
      <thead><tr className="border-b">
        {['Order', 'Container', 'State', 'Restore', 'After', 'Attempts', 'Decision'].map(h => <th key={h} className="p-2">{h}</th>)}
      </tr></thead>
      <tbody>{data.rows.map(row => <tr key={row.id} className="border-b">
        <td className="p-2">{row.order ?? '—'}</td><td className="p-2 font-medium">{row.name}</td>
        <td className="p-2">{row.status}</td><td className="p-2">{row.wanted ? 'Yes' : 'No'}</td>
        <td className="p-2">{row.after.join(', ') || '—'}</td><td className="p-2">{row.attempts}</td>
        <td className="p-2">{row.active ? 'Waiting for readiness' : row.reason || 'Ready / queued'}</td>
      </tr>)}</tbody>
    </table></div>
  </div>
}
