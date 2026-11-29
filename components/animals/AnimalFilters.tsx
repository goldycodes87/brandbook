'use client'

import { useRouter, usePathname, useSearchParams } from 'next/navigation'
import { useTransition } from 'react'
import { SearchField, Select } from '@/components/ui/Field'

export function AnimalFilters() {
  const router      = useRouter()
  const pathname    = usePathname()
  const searchParams = useSearchParams()
  const [, startTransition] = useTransition()
  const onCullList = searchParams.get('cull') === 'true'

  function update(key: string, value: string) {
    const params = new URLSearchParams(searchParams.toString())
    if (value) params.set(key, value)
    else params.delete(key)
    params.delete('page')
    startTransition(() => router.push(`${pathname}?${params.toString()}`))
  }

  return (
    <div className="flex flex-wrap gap-2">
      <div className="flex-1 min-w-[180px]">
        <SearchField
          placeholder="Search tag or name…"
          defaultValue={searchParams.get('search') ?? ''}
          onChange={e => update('search', e.target.value)}
        />
      </div>
      <Select
        value={searchParams.get('status') ?? ''}
        onChange={e => update('status', e.target.value)}
        style={{ minWidth: 130 }}
      >
        {/* The default is the herd, not everything. "Archived" is every status
            that is not active — sold, harvested, died, moved on — which is
            what somebody means by the ones that have gone. Harvested was
            missing from this list entirely, so an animal in the freezer could
            not be filtered for at all. */}
        <option value="">In the herd</option>
        <option value="archived">Archived — sold, harvested, died, moved</option>
        <option value="sold">Sold</option>
        <option value="harvested">Harvested</option>
        <option value="deceased">Deceased</option>
        <option value="transferred">Transferred</option>
        <option value="active">Active</option>
      </Select>
      <Select
        value={searchParams.get('sex') ?? ''}
        onChange={e => update('sex', e.target.value)}
        style={{ minWidth: 120 }}
      >
        <option value="">All sexes</option>
        <option value="bull">Bull</option>
        <option value="cow">Cow</option>
        <option value="heifer">Heifer</option>
        <option value="steer">Steer</option>
        <option value="calf">Calf</option>
      </Select>
      {/* The cull list is a view of the herd, not a status — she is still
          active until Disposition records the sale. */}
      <button
        type="button"
        onClick={() => update('cull', onCullList ? '' : 'true')}
        className="px-3 py-2 rounded-lg text-sm font-semibold whitespace-nowrap"
        style={{
          border:     `1px solid ${onCullList ? 'var(--danger-fg)' : 'var(--border)'}`,
          background: onCullList ? 'var(--danger-bg)' : 'var(--surface-1)',
          color:      onCullList ? 'var(--danger-fg)' : 'var(--text-muted)',
        }}
      >
        CULL LIST
      </button>
    </div>
  )
}
