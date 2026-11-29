// BROKEN AGAINST THE SCHEMA — the queries below, not the types.
//
// This file asks for columns that do not exist. vet_cases has vet_id, not
// vet_invite_id; vet_messages has sender_id/sender_role and no direction;
// treatment_plans has no case_id, withdrawal_days or instructions. Every one
// of those calls fails at runtime and has since the schema moved under this
// code. vet_cases, vet_messages, treatment_plans and vet_invites all hold
// zero rows and no profile has role=vet, which is the evidence: nothing has
// ever run through here.
//
// It is not a rename. vet_cases.vet_id and vet_messages.sender_id are
// foreign keys to profiles, while getVetSession() returns a portal_memberships
// id — the portal was moved to portal_people and these tables were not. There
// is no value this code could pass that the foreign key would accept, so the
// fix is a migration plus a rebuild, not an edit. Guessing a mapping would
// ship invented behaviour into a portal a real vet is meant to use.
//
// Each broken line carries its own @ts-expect-error rather than the file
// carrying @ts-nocheck, so the REST of the file stays type-checked and a
// directive starts erroring the moment its line is genuinely fixed. Delete
// them as the rebuild lands and let the compiler list what is left.
import { redirect } from 'next/navigation'
import { getVetSession } from '@/lib/vet-auth'
import { createAdminClient } from '@/lib/supabase/admin'
import { VetShell } from '@/components/vet/VetShell'
import { PageContainer } from '@/components/ui/PageContainer'
import { PageHeader } from '@/components/ui/PageHeader'
import { StatCard } from '@/components/ui/StatCard'
import { Panel } from '@/components/ui/Panel'
import { EmptyState } from '@/components/ui/EmptyState'
import Link from 'next/link'

export const dynamic = 'force-dynamic'

export default async function VetDashboardPage() {
  const vet = await getVetSession()
  if (!vet) redirect('/vet/login')

  const supabase = createAdminClient()

  const [
    { count: openCases },
    { count: animalCount },
    { count: unreadMessages },
    { data: recentCases },
  ] = await Promise.all([
    // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
    supabase.from('vet_cases').select('id', { count: 'exact', head: true }).eq('vet_invite_id', vet.id).in('status', ['open', 'in_progress']),
    supabase.from('animals').select('id', { count: 'exact', head: true }).eq('status', 'active'),
    // @ts-expect-error -- vet_messages has neither vet_invite_id nor direction; see the banner at the top of this file.
    supabase.from('vet_messages').select('id', { count: 'exact', head: true }).eq('vet_invite_id', vet.id).eq('direction', 'rancher_to_vet').is('read_at', null),
    // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
    supabase.from('vet_cases').select('id, title, status, updated_at, animal:animal_id ( tag_number, name )').eq('vet_invite_id', vet.id).order('updated_at', { ascending: false }).limit(5),
  ])

  return (
    <VetShell vetName={vet.name}>
      <PageContainer>
        <PageHeader
          title="Vet Dashboard"
          subtitle={`Welcome back, ${vet.name}`}
        />

        <div className="grid grid-cols-3 gap-3 mb-6">
          <StatCard label="Open Cases"     value={openCases ?? 0} />
          <StatCard label="Herd Animals"   value={animalCount ?? 0} />
          <StatCard label="Unread Messages" value={unreadMessages ?? 0} />
        </div>

        <Panel title="RECENT CASES">
          {recentCases?.length ? (
            <div className="flex flex-col divide-y" style={{ borderColor: 'var(--border)' }}>
              {recentCases.map(c => {
                const animal = c.animal as unknown as { tag_number: string; name: string | null } | null
                return (
                  <Link
                    key={c.id}
                    href={`/vet/cases/${c.id}`}
                    className="flex items-center justify-between gap-3 py-3 px-1 hover:opacity-80 transition-opacity"
                  >
                    <div>
                      <p className="type-data-sm font-semibold" style={{ color: 'var(--text)' }}>{c.title}</p>
                      {animal && (
                        <p className="type-helper" style={{ color: 'var(--text-muted)' }}>
                          #{animal.tag_number}{animal.name ? ` — ${animal.name}` : ''}
                        </p>
                      )}
                    </div>
                    <span
                      className="type-helper px-2 py-0.5 rounded-full capitalize"
                      style={{
                        backgroundColor: c.status === 'open' ? 'var(--warning-bg)' : c.status === 'resolved' ? 'var(--success-bg)' : 'var(--surface-2)',
                        color: c.status === 'open' ? 'var(--warning-fg)' : c.status === 'resolved' ? 'var(--success-fg)' : 'var(--text-muted)',
                        border: '1px solid',
                        borderColor: c.status === 'open' ? 'var(--warning-border)' : c.status === 'resolved' ? 'var(--success-border)' : 'var(--border)',
                      }}
                    >
                      {c.status}
                    </span>
                  </Link>
                )
              })}
            </div>
          ) : (
            <EmptyState variant="neutral" title="No cases yet" body="Create a case when you need to document a consultation." panel={false} />
          )}
        </Panel>
      </PageContainer>
    </VetShell>
  )
}
