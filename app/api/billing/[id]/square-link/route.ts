export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

type Params = { params: Promise<{ id: string }> }

export async function POST(_req: NextRequest, { params }: Params) {
  const { id } = await params
  const supabase = createAdminClient()

  if (!process.env.SQUARE_ACCESS_TOKEN || !process.env.SQUARE_LOCATION_ID) {
    return NextResponse.json({ error: 'Square not configured' }, { status: 501 })
  }

  const { data: invoice, error } = await supabase
    .from('invoices')
    .select('*, owner:grazing_owners(id, name, company_name, owner_name)')
    .eq('id', id)
    .single()

  if (error || !invoice) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })

  // Credits can bring an invoice to nothing, or below it. There is no card to charge.
  if (Number(invoice.total_amount ?? 0) <= 0) {
    return NextResponse.json({ error: 'Nothing is due on this invoice' }, { status: 400 })
  }

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { SquareClient, SquareEnvironment } = require('square') as {
    SquareClient: new (opts: { token: string; environment: string }) => {
      checkout: {
        paymentLinks: {
          create: (body: unknown) => Promise<{ paymentLink?: { url?: string } }>
        }
      }
    }
    SquareEnvironment: { Production: string; Sandbox: string }
  }

  const client = new SquareClient({
    token:       process.env.SQUARE_ACCESS_TOKEN,
    environment: process.env.SQUARE_ENVIRONMENT === 'production'
      ? SquareEnvironment.Production
      : SquareEnvironment.Sandbox,
  })

  const ownerLabel  = invoice.owner?.company_name || invoice.owner?.owner_name || invoice.owner?.name || 'Owner'
  const base        = Number(invoice.total_amount ?? 0)
  const surcharge   = Math.round(base * 0.03 * 100) / 100
  const totalWithFee = Math.round((base + surcharge) * 100)  // cents for Square

  const result = await client.checkout.paymentLinks.create({
    idempotencyKey: `inv-${id}-${Date.now()}`,
    quickPay: {
      name:        `Invoice ${invoice.invoice_number} — ${ownerLabel} (incl. 3% card fee)`,
      priceMoney:  { amount: BigInt(totalWithFee), currency: 'USD' },
      locationId:  process.env.SQUARE_LOCATION_ID,
    },
  })

  const linkUrl = result.paymentLink?.url
  if (!linkUrl) return NextResponse.json({ error: 'Failed to create Square payment link' }, { status: 500 })

  await supabase.from('invoices').update({ square_payment_link: linkUrl }).eq('id', id)

  return NextResponse.json({ payment_link_url: linkUrl })
}
