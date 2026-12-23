export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { billingFigures } from '@/lib/ranch-reports'

// The figures live in lib/ranch-reports so every copy of this report agrees.
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const year = parseInt(searchParams.get('year') ?? String(new Date().getFullYear()), 10)

  try {
    return NextResponse.json(await billingFigures(createAdminClient(), year))
  } catch (err) {
    const message = (err as Error).message
    return NextResponse.json({ error: message }, { status: message === 'Owner not found' ? 404 : 500 })
  }
}
