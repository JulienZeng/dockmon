import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { containerState } from './recoveryText'

interface DependencyOption {
  name: string
  present: boolean
  state?: string
}

interface RecoveryDependencySelectProps {
  containerName: string
  selected: string[]
  options: DependencyOption[]
  disabled?: boolean
  onChange: (names: string[]) => void
}

export function RecoveryDependencySelect({ containerName, selected, options, disabled, onChange }: RecoveryDependencySelectProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const panelId = useId()
  const expanded = open && !disabled

  useEffect(() => {
    if (!expanded) return
    searchRef.current?.focus()
    panelRef.current?.scrollIntoView({ block: 'nearest' })
    const closeOutside = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', closeOutside)
    return () => document.removeEventListener('mousedown', closeOutside)
  }, [expanded])

  const byName = new Map(options.map(option => [option.name, option]))
  // Keep unavailable selections visible so users can explicitly remove them.
  selected.forEach(name => {
    if (!byName.has(name)) byName.set(name, { name, present: false })
  })
  const choices = [...byName.values()]
    .filter(option => option.name !== containerName && option.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name))

  return <div ref={rootRef} className="space-y-2" onBlur={event => {
    if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget as Node)) setOpen(false)
  }} onKeyDown={event => {
    if (event.key === 'Escape' && expanded) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
  }}>
    <Button ref={triggerRef} type="button" variant="outline" disabled={disabled}
      aria-label={`${containerName} 依赖容器`} aria-expanded={!!expanded} aria-controls={panelId}
      className="w-full justify-between rounded-lg font-normal"
      onClick={() => { setOpen(!open); setSearch('') }}>
      <span>{selected.length ? `已选 ${selected.length} 个` : '选择容器…'}</span>
      <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
    </Button>
    {selected.length > 0 && <div className="flex flex-wrap gap-1.5" aria-label={`${containerName} 已选依赖容器`}>
      {selected.map(name => <span key={name} className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-surface-2 px-2 py-1 text-xs text-foreground">
        <span className="break-all">{name}{!byName.get(name)?.present && <span className="text-amber-400"> · 不存在</span>}</span>
        <button type="button" disabled={disabled} aria-label={`移除 ${containerName} 对 ${name} 的依赖`}
          className="shrink-0 rounded p-0.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-50"
          onClick={() => onChange(selected.filter(value => value !== name))}>
          <X className="h-3 w-3" />
        </button>
      </span>)}
    </div>}
    {expanded && <div ref={panelRef} id={panelId} role="group" aria-label={`${containerName} 可选依赖容器`}
      className="scroll-mb-24 rounded-lg border border-border bg-surface p-2 shadow-sm">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input ref={searchRef} aria-label={`搜索 ${containerName} 的依赖容器`} placeholder="搜索容器…"
          value={search} onChange={event => setSearch(event.target.value)} className="pl-8"
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} />
      </div>
      <div className="mt-2 max-h-40 space-y-0.5 overflow-y-auto">
        {choices.map((option, index) => <label key={option.name} htmlFor={`${panelId}-${index}`}
          className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 text-sm hover:bg-surface-2">
          <Checkbox id={`${panelId}-${index}`} checked={selected.includes(option.name)}
            onCheckedChange={checked => onChange(checked
              ? [...new Set([...selected, option.name])]
              : selected.filter(name => name !== option.name))} />
          <span className="min-w-0 flex-1 break-all text-foreground">{option.name}</span>
          <span className={`shrink-0 text-xs ${option.present ? 'text-muted-foreground' : 'text-amber-400'}`}>
            {option.present ? containerState(option.state ?? 'unknown') : '不存在'}
          </span>
        </label>)}
        {choices.length === 0 && <p className="px-2 py-3 text-sm text-muted-foreground">没有匹配的容器</p>}
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-border pt-2">
        <Button type="button" variant="ghost" size="sm" disabled={selected.length === 0} onClick={() => onChange([])}>清空选择</Button>
        <Button type="button" variant="ghost" size="sm" onClick={() => { setOpen(false); triggerRef.current?.focus() }}>完成</Button>
      </div>
    </div>}
  </div>
}
