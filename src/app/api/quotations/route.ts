import { NextRequest, NextResponse } from 'next/server'
import { listRows, createQuotationUltra, getRow } from '@/lib/sheets-client'
import { computeInvoice, normalizeQuotationRow, type LineItem } from '@/lib/calc'
import { apiLimiter, writeLimiter, getClientIp } from '@/lib/rate-limit'

export async function GET(req: NextRequest) {
  try {
    const ip = getClientIp(req)
    const check = apiLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    const url = new URL(req.url)
    const customerId = url.searchParams.get('customerId')
    const status = url.searchParams.get('status')
    const search = url.searchParams.get('search')
    const jobId = url.searchParams.get('jobId')
    const limit = parseInt(url.searchParams.get('limit') || '200')

    const [quotationRows, customerRows] = await Promise.all([
      listRows<any>('Quotations'),
      // v13.7: parallel cached read — supplies the customer's gender for the
      // respectful WhatsApp share greeting ("Respected Sir/Madam").
      listRows<any>('Customers', { useCache: true }).catch(() => [] as any[]),
    ])
    const genderMap = new Map<string, string>()
    for (const c of customerRows || []) genderMap.set(String(c.id), String(c.gender || ''))
    let quotations = quotationRows
    if (customerId) quotations = quotations.filter((q) => q.customerId === customerId)
    if (status) quotations = quotations.filter((q) => q.status === status)
    if (jobId) quotations = quotations.filter((q) => q.jobId === jobId)
    if (search) {
      const s = search.toLowerCase()
      quotations = quotations.filter(
        (q) =>
          String(q.number || '').toLowerCase().includes(s) ||
          String(q.customerName || '').toLowerCase().includes(s) ||
          String(q.customerPhone || '').toLowerCase().includes(s),
      )
    }

    quotations.sort((a, b) => new Date(b.date || b.createdAt).getTime() - new Date(a.date || a.createdAt).getTime())
    quotations = quotations.slice(0, limit)

    const result = quotations.map((q) => {
      const nq = normalizeQuotationRow(q)
      return {
        ...nq,
        customer: {
          id: nq.customerId,
          name: nq.customerName,
          phone: nq.customerPhone,
          gstNumber: nq.customerGstin,
          gender: genderMap.get(String(nq.customerId)) || '',
        },
        subtotal: Number(nq.subtotal) || 0,
        gstAmount: Number(nq.gstAmount) || 0,
        courierCharges: Number(nq.courierCharges) || 0,
        otherCharges: Number(nq.otherCharges) || 0,
        discount: Number(nq.discount) || 0,
        grandTotal: Number(nq.grandTotal) || 0,
      }
    })

    return NextResponse.json(result, {
      headers: {
        'X-Ultra-Fast': 'true',
        'X-Version': '10.0',
        'X-RateLimit-Remaining': check.remaining.toString(),
      },
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const startTime = Date.now()
  try {
    const ip = getClientIp(req)
    const check = writeLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    const body = await req.json()
    const { customerId, items, courierCharges = 0, otherCharges = 0, discount = 0, notes = '', validTill, status = 'draft', date, template = 'tally-classic', gstMode = 'gst', roundOff = false } = body

    if (!customerId) return NextResponse.json({ error: 'Customer required' }, { status: 400 })
    if (!Array.isArray(items) || items.length === 0) return NextResponse.json({ error: 'Items required' }, { status: 400 })

    // Validate items have required fields
    for (const item of items) {
      if (!item.name) return NextResponse.json({ error: 'Item name required' }, { status: 400 })
      if (item.quantity <= 0) return NextResponse.json({ error: 'Item quantity must be positive' }, { status: 400 })
    }

    const calc = computeInvoice(items as LineItem[], { courierCharges, otherCharges, discount, roundOff: roundOff === true })

    // Fetch customer info so the quotation row has the customer's name, phone,
    // and GSTIN. Without this, createQuotationFull receives undefined for these
    // fields — Firestore throws "Cannot use 'undefined' as a Firestore value"
    // and the POST fails with 500, causing the optimistic temp item to be
    // wiped on the next refetch (the "auto-delete" bug).
    const customer = await getRow<any>('Customers', String(customerId))
    const customerName = customer?.name || customer?.customerName || ''
    const customerPhone = customer?.phone || customer?.customerPhone || ''
    const customerGstin = customer?.gstNumber || customer?.customerGstin || ''

    // ULTRA-ULTRA FAST v6.0: Single call - server fetches customer + generates number
    const result = await createQuotationUltra({
      customerId,
      customerName,
      customerPhone,
      customerGstin,
      itemsJson: JSON.stringify(calc.items),
      subtotal: calc.subtotal,
      gstAmount: calc.gstAmount,
      courierCharges: calc.courierCharges,
      otherCharges: calc.otherCharges,
      discount: calc.discount,
      grandTotal: calc.grandTotal,
      notes: notes || '',
      date: date || new Date().toISOString(),
      validTill: validTill || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      template: template || 'tally-classic',
      gstMode: gstMode === 'non-gst' ? 'non-gst' : 'gst',
      status,
    })

    const elapsed = Date.now() - startTime

    return NextResponse.json({
      ...result.data,
      ultraFast: true,
      ultraUltraFast: true,
      version: '6.0',
      elapsedMs: elapsed,
    }, {
      headers: {
        'X-Ultra-Fast': 'true',
        'X-Ultra-Ultra-Fast': 'true',
        'X-Elapsed-Ms': elapsed.toString(),
        'X-Version': '6.0',
      }
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Failed' }, { status: 500 })
  }
}
