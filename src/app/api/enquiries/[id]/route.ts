import { NextRequest, NextResponse } from 'next/server'
import { getRow, updateRow, deleteRow, listRows, createRow } from '@/lib/sheets-client'
import { parseRateResponseAdvanced, buildEnquiryMessage, generateWhatsAppLink } from '@/lib/whatsapp'
import { safeJsonParse } from '@/lib/utils'
import { isCloudApiConfigured, sendTemplateMessage, sendTextMessage, normalizePhone } from '@/lib/whatsapp-cloud'
import { apiLimiter, writeLimiter, getClientIp } from '@/lib/rate-limit'

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const e = await getRow('Enquiries', id)
    if (!e) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json(e)
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await req.json()
    const { response, action } = body

    if (action === 'respond') {
      const enquiry = await getRow<any>('Enquiries', id)
      if (!enquiry) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      const items = safeJsonParse<any[]>(enquiry.itemsJson, [])
      // Use advanced parser — handles @ patterns, ₹, INR, OOS, MOQ, confidence scoring
      const parsedRates = parseRateResponseAdvanced(String(response || ''), items)

      const updated = await updateRow('Enquiries', id, {
        response: String(response || ''),
        status: 'responded',
        respondedAt: new Date().toISOString(),
        ratesJson: JSON.stringify(parsedRates),
      })

      return NextResponse.json({ success: true, enquiry: updated, parsedRates })
    }

    if (action === 'applyRates') {
      const enquiry = await getRow<any>('Enquiries', id)
      if (!enquiry) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      const rates = safeJsonParse<any[]>(enquiry.ratesJson, [])
      const items = safeJsonParse<any[]>(enquiry.itemsJson, [])
      let appliedCount = 0

      for (const rate of rates) {
        const isOOS = rate.rate === 0 || (rate.notes && String(rate.notes).includes('OUT OF STOCK'))
        if (isOOS) continue

        const matchedItem = items.find(
          (i: any) => {
            const iName = String(i?.name || '').toLowerCase()
            const rName = String(rate?.itemName || '').toLowerCase()
            return iName === rName || iName.includes(rName) || rName.includes(iName)
          }
        )
        if (matchedItem?.id) {
          const effectiveCost = rate.totalCost ?? rate.rate
          if (!effectiveCost || effectiveCost <= 0) continue
          const updateData: any = { costPrice: effectiveCost }
          if (rate.gstApplicable !== null && rate.gstApplicable !== undefined) updateData.gstApplicable = rate.gstApplicable
          if (rate.gstRate !== undefined) updateData.gstRate = rate.gstRate
          await updateRow('Items', String(matchedItem.id), updateData)
          appliedCount++
        }
      }

      await updateRow('Enquiries', id, { status: 'rate_updated', appliedToItems: true })

      return NextResponse.json({ success: true, appliedCount })
    }

    if (action === 'retry') {
      const enquiry = await getRow<any>('Enquiries', id)
      if (!enquiry) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const ip = getClientIp(req)
      const check = writeLimiter(ip)
      if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

      const phone = String(enquiry.supplierPhone || enquiry.supplier?.phone || '')
      const supplierName = String(enquiry.supplierName || enquiry.supplier?.name || 'Supplier')
      const items = safeJsonParse<any[]>(enquiry.itemsJson, [])
      const message = enquiry.message || buildEnquiryMessage('Smart Computers', items.map((i: any) => ({ name: String(i?.name || ''), sku: String(i?.sku || '') })))
      const cloudApiOn = isCloudApiConfigured()
      let sendStatus: 'sent' | 'failed' | 'skipped' = 'skipped'
      let sendError: string | undefined

      if (cloudApiOn) {
        const normalized = normalizePhone(phone)
        if (!normalized) {
          sendStatus = 'failed'
          sendError = 'Invalid phone'
        } else {
          const itemsListText = items.map((i, idx) => `${idx + 1}. ${String(i?.name || '')}${i?.sku ? ` (SKU: ${i.sku})` : ''}`).join('\n')
          const tmpl = await sendTemplateMessage(normalized, supplierName, itemsListText)
          if (tmpl.success) {
            sendStatus = 'sent'
          } else {
            const txt = await sendTextMessage(normalized, message)
            sendStatus = txt.success ? 'sent' : 'failed'
            sendError = tmpl.error || txt.error || 'Send failed'
          }
        }
      }

      await updateRow('Enquiries', id, {
        status: sendStatus === 'sent' ? 'sent' : 'failed',
        sentAt: new Date().toISOString(),
        retryCount: (Number(enquiry.retryCount) || 0) + 1,
        lastSendError: sendError || '',
      })

      return NextResponse.json({ success: true, sendStatus, sendError, whatsappLink: generateWhatsAppLink(phone, message) })
    }

    if (action === 'markNotResponded') {
      const enquiry = await getRow<any>('Enquiries', id)
      if (!enquiry) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      await updateRow('Enquiries', id, { status: 'sent', respondedAt: '', response: '', ratesJson: '[]' })
      return NextResponse.json({ success: true })
    }

    if (action === 'analytics') {
      const allEnquiries = await listRows<any>('Enquiries')
      const total = allEnquiries.length
      const sent = allEnquiries.filter((e) => e.status === 'sent').length
      const responded = allEnquiries.filter((e) => e.status === 'responded' || e.status === 'rate_updated').length
      const failed = allEnquiries.filter((e) => e.status === 'failed').length
      const rateUpdated = allEnquiries.filter((e) => e.status === 'rate_updated').length
      const responseRate = total > 0 ? Math.round((responded / total) * 100) : 0
      const avgResponseTime = allEnquiries
        .filter((e) => e.respondedAt && e.sentAt)
        .map((e) => new Date(e.respondedAt).getTime() - new Date(e.sentAt).getTime())
      const avgHours = avgResponseTime.length > 0 ? Math.round(avgResponseTime.reduce((a, b) => a + b, 0) / avgResponseTime.length / (1000 * 60 * 60)) : 0

      return NextResponse.json({
        total, sent, responded, failed, rateUpdated,
        responseRate, avgResponseTimeHours: avgHours,
        conversionRate: total > 0 ? Math.round((rateUpdated / total) * 100) : 0,
      })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    await deleteRow('Enquiries', id)
    return NextResponse.json({ success: true })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}
