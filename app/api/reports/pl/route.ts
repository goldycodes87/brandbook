export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { profitLossFigures } from '@/lib/ranch-reports'

// The figures live in lib/ranch-reports so every copy of this report agrees.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const owner_id = searchParams.get('owner_id') ?? ''
  if (!owner_id) return NextResponse.json({ error: 'owner_id required' }, { status: 400 })
  const year = parseInt(searchParams.get('year') ?? String(new Date().getFullYear()), 10)

  try {
    return NextResponse.json(await profitLossFigures(createAdminClient(), owner_id, year))
  } catch (err) {
    const message = (err as Error).message
    return NextResponse.json({ error: message }, { status: message === 'Owner not found' ? 404 : 500 })
  }
}
