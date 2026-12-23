export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { uploadToR2 } from '@/lib/r2'
import { generateReportPdfBuffer } from '@/lib/generate-invoice-pdf'
import { buildReport, OWNER_REPORTS, REPORT_KINDS, type ReportKind } from '@/lib/ranch-reports'

// The figures live in lib/ranch-reports, shared with the owner portal and the
// assistant. This route only turns them into a PDF.
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { type, owner_id, year: yearInput } = body as { type: ReportKind; owner_id?: string; year?: number }
  const year = yearInput ?? new Date().getFullYear()

  if (!REPORT_KINDS.includes(type)) {
    return NextResponse.json({ error: 'Invalid report type' }, { status: 400 })
  }
  const scoped = OWNER_REPORTS.includes(type)
  if (scoped && !owner_id) {
    return NextResponse.json({ error: 'owner_id required for this report type' }, { status: 400 })
  }

  try {
    const { title, sections } = await buildReport(createAdminClient(), type, { ownerId: scoped ? owner_id : undefined, year })
    const pdfBuffer = await generateReportPdfBuffer(title, sections)
    const pdfUrl = await uploadToR2(`reports/${type}/${scoped ? owner_id : 'ranch'}-${year}.pdf`, pdfBuffer, 'application/pdf')
    return NextResponse.json({ pdf_url: pdfUrl })
  } catch (err) {
    console.error('[reports/generate]', err)
    return NextResponse.json({ error: (err as Error).message ?? 'Generation failed' }, { status: 500 })
  }
}
