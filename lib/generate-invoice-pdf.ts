import { PDFDocument, PDFImage, StandardFonts, rgb, PDFFont, PDFPage } from 'pdf-lib'
import { createAdminClient } from '@/lib/supabase/admin'
import { invoiceTotal } from '@/lib/invoice-line-items'

// ── Page constants (Letter) ─────────────────────────────────────────────────
const PW = 612
const PH = 792
const M  = 48          // margin
const CW = PW - M * 2  // 516 content width

// ── Colors ──────────────────────────────────────────────────────────────────
const RED      = rgb(0.545, 0.102, 0.102)
const LIGHT_RED = rgb(0.957, 0.761, 0.761)
const WHITE    = rgb(1, 1, 1)
const DARK     = rgb(0.067, 0.067, 0.067)
const GRAY     = rgb(0.333, 0.333, 0.333)
const BG_GRAY  = rgb(0.973, 0.973, 0.973)
const RULE     = rgb(0.878, 0.878, 0.878)

type RawLineItem = {
  description: string
  quantity?: number | null
  unit_price?: number | null
  amount: number
  is_header?: boolean
  is_subtotal?: boolean
  share_note?: string
}

function sanitize(s: string): string {
  // Strip Unicode box-drawing chars (U+2500-U+257F) — not in WinAnsi font encoding
  return s.replace(/[─-╿]/g, '-')
}

async function fetchLogoImage(pdfDoc: PDFDocument, url: string): Promise<PDFImage | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    const ct = res.headers.get('content-type') || ''
    if (ct.includes('png') || url.toLowerCase().includes('.png')) {
      return await pdfDoc.embedPng(buf)
    }
    return await pdfDoc.embedJpg(buf)
  } catch {
    return null
  }
}

function fmt(n: number): string {
  return (Number(n) < 0 ? '-$' : '$') + Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtDate(d: string | null | undefined): string {
  if (!d) return '—'
  return new Date(String(d).slice(0, 10) + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  })
}

function textWidth(font: PDFFont, text: string, size: number): number {
  return font.widthOfTextAtSize(text, size)
}

function wrapText(font: PDFFont, text: string, size: number, maxWidth: number): string[] {
  const words = text.split(' ')
  const lines: string[] = []
  let cur = ''
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w
    if (textWidth(font, test, size) <= maxWidth) { cur = test }
    else { if (cur) lines.push(cur); cur = w }
  }
  if (cur) lines.push(cur)
  return lines.length ? lines : ['']
}

function rightText(page: PDFPage, font: PDFFont, text: string, size: number, rightEdge: number, y: number, color = DARK) {
  const w = textWidth(font, text, size)
  page.drawText(text, { x: rightEdge - w, y, size, font, color })
}

function centerText(page: PDFPage, font: PDFFont, text: string, size: number, cx: number, cy: number, color = DARK) {
  const w = textWidth(font, text, size)
  page.drawText(text, { x: cx - w / 2, y: cy, size, font, color })
}

// ── Annual report: simple HTML → text PDF ───────────────────────────────────
export async function generatePDF(html: string): Promise<Buffer> {
  const text = html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(p|div|tr|h[1-6]|li)[^>]*>/gi, '\n')
    .replace(/<td[^>]*>|<th[^>]*>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim()

  const lines = text.split('\n').filter(l => l.trim())
  const pdfDoc = await PDFDocument.create()
  const font   = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const LH = 14

  let page = pdfDoc.addPage([PW, PH])
  let y = PH - M

  for (const line of lines) {
    if (y < M + LH) { page = pdfDoc.addPage([PW, PH]); y = PH - M }
    const wrapped = wrapText(font, line.trim(), 10, CW)
    for (const wl of wrapped) {
      if (y < M + LH) { page = pdfDoc.addPage([PW, PH]); y = PH - M }
      page.drawText(sanitize(wl), { x: M, y, size: 10, font, color: DARK })
      y -= LH
    }
  }

  return Buffer.from(await pdfDoc.save())
}

// ── Invoice PDF ──────────────────────────────────────────────────────────────
export async function generateInvoicePdfBuffer(invoiceId: string): Promise<Buffer> {
  const supabase = createAdminClient()

  const { data: invoice, error } = await supabase
    .from('invoices')
    .select('*, owner:grazing_owners(*)')
    .eq('id', invoiceId)
    .single()

  if (error || !invoice) throw new Error('Invoice not found')

  const { data: ranch } = await supabase.from('ranch_settings').select('*').limit(1).maybeSingle()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = ranch as any
  const ranchName  = r?.ranch_name || 'Legacy Land & Cattle, LLC'
  const ranchAddr  = [r?.address, r?.city, r?.state, r?.zip].filter(Boolean).join(', ')
  const ranchPhone = r?.phone  || ''
  const ranchEmail = r?.email  || ''

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const owner        = invoice.owner as any
  const ownerDisplay = owner?.company_name || owner?.owner_name || owner?.name || 'Unknown Owner'
  const ownerEmail   = owner?.email || ''

  const lineItems = (invoice.line_items as RawLineItem[]) || []
  // Not a raw reduce: section subtotals repeat money already in the lines
  // above them, so summing every row bills the invoice twice.
  const subtotal  = invoiceTotal(lineItems)

  const pdfDoc  = await PDFDocument.create()
  const font    = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)

  const logoImg = r?.logo_url ? await fetchLogoImage(pdfDoc, r.logo_url) : null

  let page = pdfDoc.addPage([PW, PH])
  let y = PH - M

  // ── Header ─────────────────────────────────────────────────────────────────
  if (logoImg) {
    const dims = logoImg.scaleToFit(200, 50)
    page.drawImage(logoImg, { x: M, y: PH - M - dims.height, width: dims.width, height: dims.height })
    // Contact info right-aligned below INVOICE word
    let ry = PH - M - 44
    if (ranchAddr) { rightText(page, font, ranchAddr, 8, PW - M, ry, GRAY); ry -= 12 }
    if (ranchPhone || ranchEmail) {
      rightText(page, font, [ranchPhone, ranchEmail].filter(Boolean).join(' · '), 8, PW - M, ry, GRAY)
    }
  } else {
    page.drawText(ranchName, { x: M, y, size: 18, font: fontBold, color: DARK })
    if (ranchAddr) {
      y -= 16
      page.drawText(ranchAddr, { x: M, y, size: 9, font, color: GRAY })
    }
    if (ranchPhone || ranchEmail) {
      y -= 12
      page.drawText([ranchPhone, ranchEmail].filter(Boolean).join(' · '), { x: M, y, size: 9, font, color: GRAY })
    }
  }

  // INVOICE top-right
  page.drawText('INVOICE', { x: PW - M - textWidth(fontBold, 'INVOICE', 36), y: PH - M, size: 36, font: fontBold, color: RED })

  // Red rule
  const ruleY = PH - M - 58
  page.drawLine({ start: { x: M, y: ruleY }, end: { x: PW - M, y: ruleY }, thickness: 3, color: RED })

  // ── Info strip ─────────────────────────────────────────────────────────────
  const STRIP_H = 54
  const STRIP_Y = ruleY - STRIP_H - 2
  page.drawRectangle({ x: M, y: STRIP_Y, width: CW, height: STRIP_H, color: RED })

  const cellW = CW / 3
  const stripCells = [
    {
      label: 'DATE',
      value: fmtDate((invoice.created_at as string)?.slice(0, 10)),
      sub:   invoice.due_date ? `Due: ${fmtDate(invoice.due_date as string)}` : '',
    },
    { label: 'TO',             value: ownerDisplay,                        sub: ownerEmail },
    {
      label: 'GRAZING PERIOD',
      value: invoice.period_start
        ? `${fmtDate(invoice.period_start as string)} – ${fmtDate(invoice.period_end as string)}`
        : '—',
      sub: invoice.invoice_number ? `Inv # ${invoice.invoice_number}` : '',
    },
  ]

  stripCells.forEach((cell, i) => {
    const cx = M + i * cellW + 10
    const top = STRIP_Y + STRIP_H - 10
    page.drawText(cell.label, { x: cx, y: top - 8,  size: 7,  font: fontBold, color: LIGHT_RED })
    // Truncate value if too wide
    let val = cell.value
    while (val.length > 3 && textWidth(fontBold, val, 11) > cellW - 20) val = val.slice(0, -4) + '…'
    page.drawText(val,       { x: cx, y: top - 21, size: 11, font: fontBold, color: WHITE })
    if (cell.sub) {
      let sub = cell.sub
      while (sub.length > 3 && textWidth(font, sub, 9) > cellW - 20) sub = sub.slice(0, -4) + '…'
      page.drawText(sub, { x: cx, y: top - 34, size: 9, font, color: LIGHT_RED })
    }
  })

  y = STRIP_Y - 14

  // ── Line items ─────────────────────────────────────────────────────────────
  const COL_QTY  = 36
  const COL_UP   = 90
  const COL_AMT  = 90
  const COL_DESC = CW - COL_QTY - COL_UP - COL_AMT

  const xQty  = M
  const xDesc = M + COL_QTY
  const xUp   = xDesc + COL_DESC
  const xAmt  = xUp + COL_UP

  // Table header row, repeated at the top of every page the lines run onto.
  const HDR_H = 22
  const tableHeader = () => {
    page.drawRectangle({ x: M, y: y - HDR_H, width: CW, height: HDR_H, color: RED })
    centerText(page, fontBold, 'QTY',        8, xQty  + COL_QTY  / 2, y - 14, WHITE)
    page.drawText('DESCRIPTION', { x: xDesc + 4, y: y - 14, size: 8, font: fontBold, color: WHITE })
    rightText(page, fontBold, 'UNIT PRICE', 8, xUp  + COL_UP  - 4, y - 14, WHITE)
    rightText(page, fontBold, 'TOTAL',      8, xAmt + COL_AMT - 4, y - 14, WHITE)
    y -= HDR_H
  }
  tableHeader()

  // One page used to be all there was, and a long bill lost its TOTAL DUE off
  // the bottom of it.
  const FOOT = 40
  const room = (needed: number, lines = true) => {
    if (y - needed >= FOOT) return
    page = pdfDoc.addPage([PW, PH])
    y = PH - M
    rightText(page, font, `Inv # ${invoice.invoice_number ?? ''}, continued`, 8, PW - M, y, GRAY)
    y -= 12
    if (lines) tableHeader()
  }

  for (const li of lineItems) {
    if (li.is_header) {
      // With its first line, so a title is never left alone at a page's foot.
      room(24 + 50)
      y -= 2
      page.drawRectangle({ x: M, y: y - 20, width: CW, height: 20, color: BG_GRAY })
      page.drawText(sanitize(li.description), { x: xDesc + 4, y: y - 14, size: 9, font: fontBold, color: RED })
      y -= 22
      continue
    }

    // A section subtotal: right-aligned against the description column and
    // ruled off, so the eye reads it as closing the section rather than as one
    // more charge in it.
    if (li.is_subtotal) {
      room(24)
      const sy = y - 14
      page.drawLine({ start: { x: xDesc + COL_DESC / 2, y: y + 1 }, end: { x: PW - M, y: y + 1 }, thickness: 0.5, color: RULE })
      rightText(page, fontBold, sanitize(li.description), 10, xUp + COL_UP - 4, sy, GRAY)
      rightText(page, fontBold, fmt(li.amount), 10, xAmt + COL_AMT - 4, sy)
      y -= 24
      continue
    }

    const descLines = wrapText(font, sanitize(li.description), 10, COL_DESC - 8)
    const rowH = Math.max(22, descLines.length * 13 + 10)
    room(rowH)

    page.drawLine({ start: { x: M, y: y + 1 }, end: { x: PW - M, y: y + 1 }, thickness: 0.5, color: RULE })

    const ty = y - 13

    if (li.quantity != null) {
      centerText(page, font, String(li.quantity), 10, xQty + COL_QTY / 2, ty, GRAY)
    }

    descLines.forEach((dl, idx) => {
      page.drawText(dl, { x: xDesc + 4, y: ty - idx * 13, size: 10, font, color: DARK })
    })

    if (li.unit_price != null) {
      rightText(page, font, fmt(Number(li.unit_price)), 10, xUp + COL_UP - 4, ty, GRAY)
    }
    // A credit is negative and has to print; only a zero is left blank.
    if (Number(li.amount) !== 0) {
      rightText(page, fontBold, fmt(li.amount), 10, xAmt + COL_AMT - 4, ty)
    }

    y -= rowH
  }

  // ── Totals ──────────────────────────────────────────────────────────────────
  // Kept whole: rule, subtotal, tax and the total due box.
  room(10 + 22 + 22 + 14 + 36, false)
  y -= 10
  page.drawLine({ start: { x: M, y }, end: { x: PW - M, y }, thickness: 0.5, color: RULE })

  const TOT_X = PW - M - 240

  y -= 22
  page.drawText('Subtotal', { x: TOT_X, y, size: 10, font, color: GRAY })
  rightText(page, font, fmt(subtotal), 10, PW - M, y, GRAY)

  y -= 22
  page.drawText('Sales Tax', { x: TOT_X, y, size: 10, font, color: GRAY })
  rightText(page, font, '$0.00', 10, PW - M, y, GRAY)

  // Total due box
  y -= 14
  const totBoxH = 36
  page.drawRectangle({ x: TOT_X - 8, y: y - totBoxH + 8, width: PW - M - TOT_X + 8, height: totBoxH - 8, color: BG_GRAY })
  page.drawLine({ start: { x: TOT_X - 8, y }, end: { x: PW - M, y }, thickness: 2, color: RED })
  y -= 20
  page.drawText('TOTAL DUE', { x: TOT_X, y, size: 13, font: fontBold, color: DARK })
  rightText(page, fontBold, fmt(invoice.total_amount as number), 15, PW - M, y, RED)

  // ── Thank you ───────────────────────────────────────────────────────────────
  const noteLines = invoice.notes ? wrapText(font, sanitize(`Notes: ${invoice.notes}`), 10, CW) : []
  // A courtesy line is not worth a page of its own. The notes are.
  const NOTES_H = noteLines.length ? 28 + noteLines.length * 13 : 0
  if (y - 52 - NOTES_H < FOOT) {
    if (noteLines.length && y - NOTES_H < FOOT) room(PH, false)
  } else {
    y -= 52
    page.drawLine({ start: { x: M, y: y + 24 }, end: { x: PW - M, y: y + 24 }, thickness: 0.5, color: RULE })
    const tyText = 'Thank you for your business!'
    centerText(page, font, tyText, 12, PW / 2, y, RED)
  }

  if (noteLines.length) y -= 28
  for (const nl of noteLines) {
    page.drawText(nl, { x: M, y, size: 10, font, color: GRAY })
    y -= 13
  }

  return Buffer.from(await pdfDoc.save())
}

export type ReportSection = {
  heading: string
  rows: { label: string; value: string }[]
  table?: {
    columns: string[]
    rows: string[][]
    /**
     * Per-column alignment. Defaults to the old behaviour — first column left,
     * everything else right — which is correct for a two-column figure table
     * and wrong the moment a table has words in the middle of it: right-aligned
     * "Sex" and "Breed" columns read as a mistake.
     */
    align?: Array<'left' | 'right'>
  }
  /** Small print under the section, wrapped to the page. */
  notes?: string[]
}

export async function generateReportPdfBuffer(
  title: string,
  sections: ReportSection[],
): Promise<Buffer> {
  const pdfDoc   = await PDFDocument.create()
  const font     = await pdfDoc.embedFont(StandardFonts.Helvetica)
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold)

  let page = pdfDoc.addPage([PW, PH])
  let y = PH - M

  // Title header
  const HDR_H = 40
  page.drawRectangle({ x: M, y: y - HDR_H, width: CW, height: HDR_H, color: RED })
  page.drawText(sanitize(title), { x: M + 12, y: y - HDR_H + 14, size: 16, font: fontBold, color: WHITE })
  const dateStr = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  rightText(page, font, dateStr, 9, PW - M - 4, y - HDR_H + 16, LIGHT_RED)
  y -= HDR_H + 20

  const maybeNewPage = (neededH: number) => {
    if (y - neededH < M + 20) {
      page = pdfDoc.addPage([PW, PH])
      y = PH - M
    }
  }

  for (const section of sections) {
    maybeNewPage(32)

    // Section heading bar
    page.drawRectangle({ x: M, y: y - 20, width: CW, height: 20, color: BG_GRAY })
    page.drawText(sanitize(section.heading), { x: M + 6, y: y - 14, size: 10, font: fontBold, color: RED })
    y -= 28

    // Key-value rows
    for (const row of section.rows) {
      maybeNewPage(18)
      page.drawText(sanitize(row.label), { x: M + 8, y: y - 4, size: 10, font, color: GRAY })
      rightText(page, fontBold, sanitize(row.value), 10, PW - M - 4, y - 4)
      page.drawLine({ start: { x: M, y: y - 9 }, end: { x: PW - M, y: y - 9 }, thickness: 0.3, color: RULE })
      y -= 16
    }

    // Optional table
    if (section.table && section.table.rows.length > 0) {
      y -= 8
      const { columns, rows: tRows, align } = section.table
      const colCount = columns.length
      const colW = CW / colCount
      const alignOf = (i: number) => align?.[i] ?? (i === 0 ? 'left' : 'right')

      maybeNewPage(22 + Math.min(tRows.length, 5) * 16)

      const drawTableHead = () => {
        page.drawRectangle({ x: M, y: y - 18, width: CW, height: 18, color: RED })
        columns.forEach((col, i) => {
          if (alignOf(i) === 'left') {
            page.drawText(sanitize(col), { x: M + i * colW + 4, y: y - 13, size: 8, font: fontBold, color: WHITE })
          } else {
            rightText(page, fontBold, sanitize(col), 8, M + (i + 1) * colW - 4, y - 13, WHITE)
          }
        })
        y -= 18
      }

      drawTableHead()

      for (const tr of tRows) {
        const pageBefore = page
        maybeNewPage(18)
        // A long table carries its column headings onto the next page. Without
        // this a herd list or a year of expenses continues as a grid of
        // unlabelled figures, and a total that lands alone at the top of a page
        // reads as belonging to whatever heading follows it.
        if (page !== pageBefore) drawTableHead()
        page.drawLine({ start: { x: M, y: y + 1 }, end: { x: PW - M, y: y + 1 }, thickness: 0.3, color: RULE })
        tr.forEach((cell, i) => {
          if (alignOf(i) === 'left') {
            // Cut to its column, or a long breed name prints over the next one.
            let text = sanitize(cell)
            if (textWidth(font, text, 9) > colW - 8) {
              while (text && textWidth(font, `${text}…`, 9) > colW - 8) text = text.slice(0, -1)
              text = `${text.trimEnd()}…`
            }
            page.drawText(text, { x: M + i * colW + 4, y: y - 12, size: 9, font, color: DARK })
          } else {
            rightText(page, font, sanitize(cell), 9, M + (i + 1) * colW - 4, y - 12)
          }
        })
        y -= 16
      }
    }

    for (const note of section.notes ?? []) {
      y -= 4
      for (const line of wrapText(font, sanitize(note), 8.5, CW - 16)) {
        maybeNewPage(12)
        page.drawText(line, { x: M + 8, y: y - 8, size: 8.5, font, color: GRAY })
        y -= 11
      }
    }

    y -= 16
  }

  return Buffer.from(await pdfDoc.save())
}
