import { NextRequest, NextResponse } from 'next/server'
import { getRow, updateRow, deleteRow, listRows, createRow, bulkUpdate, completeJobFull } from '@/lib/sheets-client'
import { safeJsonParse } from '@/lib/utils'
import { sendJobStatusNotification } from '@/lib/notifications'

const VALID_STATUSES = new Set(['Pending', 'Device Received', 'In Progress', 'Completed', 'Delivered', 'Not Repaired - Returned'])

type ServicePart = {
  name: string
  qty: number
  costPrice: number
  sellPrice: number
  itemId?: string
  sku?: string
}

const money = (value: any) => Math.round((Number(value) || 0) * 100) / 100
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function normalizeParts(parts: any): ServicePart[] {
  if (!Array.isArray(parts)) return []
  return parts
    .map((p) => ({
      name: String(p?.name || '').trim(),
      qty: Math.max(1, Number(p?.qty) || 1),
      costPrice: money(p?.costPrice),
      sellPrice: money(p?.sellPrice ?? p?.sellingPrice ?? p?.price),
      itemId: p?.itemId ? String(p.itemId) : '',
      sku: p?.sku ? String(p.sku) : '',
    }))
    .filter((p) => p.name)
}

function getPartsTotals(parts: ServicePart[]) {
  const cost = money(parts.reduce((s, p) => s + p.costPrice * p.qty, 0))
  const sell = money(parts.reduce((s, p) => s + p.sellPrice * p.qty, 0))
  return { cost, sell, profit: money(sell - cost) }
}

function getLedger(job: any, totalOverride?: number) {
  const total = money(totalOverride ?? (Number(job?.finalAmount) || Number(job?.estimatedAmount) || 0))
  const advance = money(job?.advanceAmount)
  const paid = money(job?.paidAmount)
  const paidTotal = money(advance + paid)
  const balanceDue = money(Math.max(0, total - paidTotal))
  return { total, advance, paid, paidTotal, balanceDue }
}

async function validateStockAvailability(stockUpdates: { id: string; deductQty: number }[]) {
  if (stockUpdates.length === 0) return null
  const dbItems = await Promise.all(stockUpdates.map((s) => getRow<any>('Items', s.id).catch(() => null)))
  const problems: string[] = []

  for (const upd of stockUpdates) {
    const item = dbItems.find((d: any) => d && String(d.id) === String(upd.id))
    if (!item) {
      problems.push(`Stock item ${upd.id} not found`)
      continue
    }
    const available = Number(item.quantity) || 0
    if (available < upd.deductQty) {
      problems.push(`${item.name || upd.id}: available ${available}, required ${upd.deductQty}`)
    }
  }

  return problems.length > 0 ? problems : null
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const job = await getRow<any>('Jobs', id)
    if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    const partsUsed = safeJsonParse<any[]>(job.partsUsedJson, [])
    const ledger = getLedger(job)
    return NextResponse.json({
      ...job,
      ...ledger,
      partsUsed,
      statusHistory: safeJsonParse<any[]>(job.statusHistoryJson, []),
      feedbackRating: Number(job.feedbackRating) || 0,
      feedbackComment: String(job.feedbackComment || ''),
      feedbackAt: String(job.feedbackAt || ''),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const body = await req.json()
    const { action } = body

    async function appendStatusAndNotify(jobId: string, job: any, newStatus: string, note: string, updatedJob: any) {
      try {
        const history = safeJsonParse<any[]>(job?.statusHistoryJson, [])
        const last = history[history.length - 1]
        if (!last || String(last.status) !== newStatus || String(last.note || '') !== note) {
          history.push({ status: newStatus, timestamp: new Date().toISOString(), note })
          await updateRow('Jobs', jobId, { statusHistoryJson: JSON.stringify(history) }).catch(() => {})
        }

        const shopRows = await listRows<any>('Shop', { useCache: true })
        const shopName = String(shopRows[0]?.name || 'Smart Computers')
        const baseUrl = String(process.env.NEXT_PUBLIC_BASE_URL || '').replace(/\/$/, '')
        const trackUrl = job?.trackToken ? `${baseUrl}/track/${job.jobId}-${job.trackToken}` : undefined
        const notif = await sendJobStatusNotification(
          { ...job, ...updatedJob },
          newStatus,
          shopName,
          trackUrl
        )
        return notif
      } catch {
        return null
      }
    }

    if (action === 'updateStatus') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      const newStatus = String(body?.status || 'Pending')
      if (!VALID_STATUSES.has(newStatus)) {
        return NextResponse.json({ error: 'Invalid status' }, { status: 400 })
      }

      // Completion is a financial transaction. Force the dedicated action so
      // parts, warranty, stock, payment, and profit share stay consistent.
      if (newStatus === 'Completed' && String(existing.status) !== 'Completed' && String(existing.status) !== 'Delivered') {
        return NextResponse.json({ error: 'Use Complete Job action to mark a job completed.' }, { status: 400 })
      }

      const data: any = { status: newStatus, updatedAt: new Date().toISOString() }
      if (body.notes !== undefined) data.notes = String(body.notes || '')
      if (body.assignedEngineer !== undefined) data.assignedEngineer = String(body.assignedEngineer || '')
      if (newStatus === 'Delivered' && !existing.deliveredAt) data.deliveredAt = new Date().toISOString()

      const updated = await updateRow('Jobs', id, data)

      let notifResult: any = null
      if (String(existing.status) !== newStatus) {
        notifResult = await appendStatusAndNotify(id, existing, newStatus, `Status changed to ${newStatus}`, updated)
      }

      return NextResponse.json({ success: true, job: updated, notification: notifResult })
    }

    if (action === 'complete') {
      const startTime = Date.now()
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })

      if (String(existing.status) === 'Delivered') {
        return NextResponse.json({ error: 'Delivered job cannot be completed again' }, { status: 400 })
      }

      const partsUsed = normalizeParts(body?.partsUsed)
      const finalAmount = money(body?.finalAmount)
      if (finalAmount <= 0) {
        return NextResponse.json({ error: 'Final amount must be greater than 0' }, { status: 400 })
      }

      const paymentMode = String(body?.paymentMode || 'Cash')
      const warrantyDays = clamp(Number(body?.warrantyDays) || Number(existing?.warrantyDays) || 30, 0, 3650)
      const deductStock = body?.deductStock !== false

      const totals = getPartsTotals(partsUsed)
      const svcCharge = money(body?.serviceCharge)
      const actualServiceProfit = svcCharge
      const grossProfit = money(actualServiceProfit + totals.profit)
      const warrantyExpiry = warrantyDays > 0
        ? new Date(Date.now() + warrantyDays * 24 * 60 * 60 * 1000).toISOString()
        : ''

      // Prepare stock updates for ultra-fast transaction.
      const stockUpdates: { id: string; deductQty: number }[] = []
      if (deductStock && partsUsed.length > 0) {
        const qtyMap = new Map<string, number>()
        for (const p of partsUsed) {
          if (p.itemId) qtyMap.set(p.itemId, (qtyMap.get(p.itemId) || 0) + p.qty)
        }
        for (const [itemId, qty] of qtyMap.entries()) stockUpdates.push({ id: itemId, deductQty: qty })

        const stockProblems = await validateStockAvailability(stockUpdates)
        if (stockProblems) {
          return NextResponse.json({
            error: 'Insufficient stock for selected parts',
            details: stockProblems,
          }, { status: 400 })
        }
      }

      const advance = money(existing.advanceAmount)
      const alreadyPaid = money(existing.paidAmount)
      const outstandingBeforePayment = money(Math.max(0, finalAmount - advance - alreadyPaid))
      const requestedPayment = body?.paymentReceivedNow !== undefined
        ? money(body?.paymentReceivedNow)
        : 0
      const paymentReceivedNow = money(clamp(requestedPayment, 0, outstandingBeforePayment))
      const newPaidAmount = money(alreadyPaid + paymentReceivedNow)
      const balanceDueAfter = money(Math.max(0, finalAmount - advance - newPaidAmount))

      const payment = paymentReceivedNow > 0 ? {
        jobId: String(existing.jobId || ''),
        customerName: String(existing.customerName || ''),
        amount: paymentReceivedNow,
        mode: paymentMode,
        type: balanceDueAfter <= 0 ? 'Final' : 'Partial',
        date: new Date().toISOString(),
        notes: balanceDueAfter <= 0 ? 'Final payment at job completion' : 'Partial payment at job completion',
      } : null

      const completedPayload = {
        id,
        status: 'Completed',
        partsUsedJson: JSON.stringify(partsUsed),
        finalAmount,
        serviceCharge: svcCharge,
        paidAmount: newPaidAmount,
        paymentMode,
        // v11.2: record the payment type on the job for reporting/ledger view
        paymentType: paymentReceivedNow > 0 ? (balanceDueAfter <= 0 ? 'Final' : 'Partial') : 'Unpaid',
        partsProfit: totals.profit,
        serviceProfit: actualServiceProfit,
        grossProfit,
        warrantyDays,
        warrantyExpiry,
        completedDate: new Date().toISOString(),
        diagnosisNotes: String(body?.diagnosisNotes || existing?.diagnosisNotes || ''),
        notes: String(body?.notes || existing?.notes || ''),
        stockUpdates: stockUpdates.length > 0 ? stockUpdates : undefined,
        payment: payment || undefined,
      }

      // ULTRA FAST: Single Apps Script call does job update + stock deduction + payment.
      try {
        const result = await completeJobFull(completedPayload)

        const notifResult = await appendStatusAndNotify(id, existing, 'Completed', 'Job completed', result.data)
        const elapsed = Date.now() - startTime

        return NextResponse.json({
          success: true,
          job: result.data,
          grossProfit,
          partsProfit: totals.profit,
          serviceProfit: actualServiceProfit,
          warrantyExpiry,
          paymentReceivedNow,
          paidAmount: newPaidAmount,
          balanceDue: balanceDueAfter,
          stockDeducted: deductStock && stockUpdates.length > 0,
          notification: notifResult,
          ultraFast: true,
          elapsedMs: elapsed,
        }, {
          headers: {
            'X-Ultra-Fast': 'true',
            'X-Elapsed-Ms': elapsed.toString(),
          }
        })
      } catch (err: any) {
        // Fallback to old multi-call method if ultra fast fails.
        console.error('Ultra fast complete failed, falling back:', err)
        const updated = await updateRow('Jobs', id, {
          status: 'Completed',
          partsUsedJson: JSON.stringify(partsUsed),
          finalAmount,
          serviceCharge: svcCharge,
          paidAmount: newPaidAmount,
          paymentMode,
          partsProfit: totals.profit,
          serviceProfit: actualServiceProfit,
          grossProfit,
          warrantyDays,
          warrantyExpiry,
          completedDate: new Date().toISOString(),
          diagnosisNotes: String(body?.diagnosisNotes || existing?.diagnosisNotes || ''),
          notes: String(body?.notes || existing?.notes || ''),
        })

        if (deductStock && stockUpdates.length > 0) {
          try {
            const itemIds = stockUpdates.map(s => s.id)
            const dbItems = await Promise.all(itemIds.map((itemId: string) => getRow<any>('Items', itemId).catch(() => null)))
            const finalUpdates: { id: string; data: any }[] = []
            for (const upd of stockUpdates) {
              const dbItem = dbItems.find((d: any) => d && String(d.id) === String(upd.id))
              if (dbItem) {
                finalUpdates.push({
                  id: upd.id,
                  data: { quantity: Math.max(0, (Number(dbItem.quantity) || 0) - upd.deductQty) }
                })
              }
            }
            if (finalUpdates.length > 0) await bulkUpdate('Items', finalUpdates).catch(() => {})
          } catch {}
        }

        if (payment) await createRow('ServicePayments', payment).catch(() => {})

        const notifResult = await appendStatusAndNotify(id, existing, 'Completed', 'Job completed', updated)
        return NextResponse.json({
          success: true,
          job: updated,
          grossProfit,
          partsProfit: totals.profit,
          serviceProfit: actualServiceProfit,
          warrantyExpiry,
          paymentReceivedNow,
          paidAmount: newPaidAmount,
          balanceDue: balanceDueAfter,
          stockDeducted: deductStock && stockUpdates.length > 0,
          notification: notifResult,
          ultraFast: false,
          fallback: true,
        })
      }
    }

    if (action === 'deliver') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      if (String(existing.status) !== 'Completed') {
        return NextResponse.json({ error: 'Only completed jobs can be marked delivered' }, { status: 400 })
      }

      const updated = await updateRow('Jobs', id, {
        status: 'Delivered',
        deliveredAt: new Date().toISOString(),
      })

      const notifResult = await appendStatusAndNotify(id, existing, 'Delivered', 'Job delivered to customer', updated)
      return NextResponse.json({ success: true, job: updated, notification: notifResult })
    }

    if (action === 'returnUnrepaired') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      if (String(existing.status) === 'Delivered' || String(existing.status) === 'Not Repaired - Returned') {
        return NextResponse.json({ error: 'Job is already closed' }, { status: 400 })
      }

      const reason = String(body?.reason || 'Customer refused service')
      const updated = await updateRow('Jobs', id, {
        status: 'Not Repaired - Returned',
        completedDate: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
        diagnosisNotes: String(body?.diagnosisNotes || existing?.diagnosisNotes || ''),
        notes: `${String(existing?.notes || '')}${existing?.notes ? '\n' : ''}[NOT REPAIRED] ${reason}`.trim(),
        updatedAt: new Date().toISOString(),
      })

      const notifResult = await appendStatusAndNotify(id, existing, 'Not Repaired - Returned', `Service not done - ${reason}`, updated)
      return NextResponse.json({ success: true, job: updated, notification: notifResult })
    }

    if (action === 'addPart') {
      const job = await getRow<any>('Jobs', id)
      if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const existing = normalizeParts(safeJsonParse<any[]>(job.partsUsedJson, []))
      existing.push(...normalizeParts([body?.part]))
      await updateRow('Jobs', id, { partsUsedJson: JSON.stringify(existing) })
      return NextResponse.json({ success: true, partsUsed: existing })
    }

    if (action === 'updatePart') {
      const job = await getRow<any>('Jobs', id)
      if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const idx = Number(body?.index)
      const parts = normalizeParts(safeJsonParse<any[]>(job.partsUsedJson, []))
      if (idx < 0 || idx >= parts.length) return NextResponse.json({ error: 'Invalid part index' }, { status: 400 })
      const updated = { ...parts[idx] }
      if (body.name !== undefined) updated.name = String(body.name || '').trim()
      if (body.qty !== undefined) updated.qty = Math.max(1, Number(body.qty) || 1)
      if (body.costPrice !== undefined) updated.costPrice = money(body.costPrice)
      if (body.sellPrice !== undefined) updated.sellPrice = money(body.sellPrice)
      if (body.itemId !== undefined) updated.itemId = String(body.itemId || '')
      if (body.sku !== undefined) updated.sku = String(body.sku || '')
      if (!updated.name) return NextResponse.json({ error: 'Part name is required' }, { status: 400 })
      parts[idx] = updated
      // Keep profit + final amount consistent — the same recomputation the
      // generic 'update' action does when parts change.
      const totals = getPartsTotals(parts)
      const svcCharge = money(job?.serviceCharge)
      await updateRow('Jobs', id, {
        partsUsedJson: JSON.stringify(parts),
        partsProfit: totals.profit,
        finalAmount: money(svcCharge + totals.sell),
      })
      return NextResponse.json({ success: true, partsUsed: parts })
    }

    if (action === 'deletePart') {
      const job = await getRow<any>('Jobs', id)
      if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const idx = Number(body?.index)
      const parts = normalizeParts(safeJsonParse<any[]>(job.partsUsedJson, []))
      if (idx < 0 || idx >= parts.length) return NextResponse.json({ error: 'Invalid part index' }, { status: 400 })
      parts.splice(idx, 1)
      const totals = getPartsTotals(parts)
      const svcCharge = money(job?.serviceCharge)
      await updateRow('Jobs', id, {
        partsUsedJson: JSON.stringify(parts),
        partsProfit: totals.profit,
        finalAmount: money(svcCharge + totals.sell),
      })
      return NextResponse.json({ success: true, partsUsed: parts })
    }

    if (action === 'editPayment') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const paymentId = String(body?.paymentId || '')
      if (!paymentId) return NextResponse.json({ error: 'paymentId required' }, { status: 400 })
      const allPayments = await listRows<any>('ServicePayments')
      const payment = allPayments.find((p) => String(p.id) === paymentId && String(p.jobId) === String(existing.jobId || existing.id))
      if (!payment) return NextResponse.json({ error: 'Payment not found' }, { status: 404 })
      const newAmount = body.amount !== undefined ? money(body.amount) : Number(payment.amount) || 0
      const newMode = body.mode !== undefined ? String(body.mode || payment.mode || 'Cash') : String(payment.mode || 'Cash')
      const newDate = body.date !== undefined ? String(body.date) : String(payment.date || new Date().toISOString())
      const newNotes = body.notes !== undefined ? String(body.notes || '') : String(payment.notes || '')
      if (newAmount <= 0) return NextResponse.json({ error: 'Amount must be > 0' }, { status: 400 })
      await updateRow('ServicePayments', paymentId, {
        amount: newAmount,
        mode: newMode,
        date: newDate,
        notes: newNotes,
      })
      const ledger = getLedger(existing)
      // Exclude the 'Advance' row: job.paidAmount by design EXCLUDES the
      // advance (tracked separately in ledger.advance). Summing it here would
      // add the advance into paidAmount and understate the balance.
      const allJobPayments = allPayments.filter((p) =>
        String(p.jobId) === String(existing.jobId || existing.id) &&
        String(p.id) !== paymentId &&
        String(p.type || '').toLowerCase() !== 'advance'
      )
      const recalculatedPaid = money(allJobPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0) + newAmount)
      const balanceAfter = money(Math.max(0, ledger.total - ledger.advance - recalculatedPaid))
      await updateRow('Jobs', id, {
        paidAmount: recalculatedPaid,
        paymentType: balanceAfter <= 0 ? 'Final' : 'Partial',
        updatedAt: new Date().toISOString(),
      })
      return NextResponse.json({ success: true, payment: { ...payment, amount: newAmount, mode: newMode, date: newDate, notes: newNotes }, paidAmount: recalculatedPaid, balanceDue: balanceAfter })
    }

    if (action === 'deletePayment') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const paymentId = String(body?.paymentId || '')
      if (!paymentId) return NextResponse.json({ error: 'paymentId required' }, { status: 400 })
      const allPayments = await listRows<any>('ServicePayments')
      const payment = allPayments.find((p) => String(p.id) === paymentId && String(p.jobId) === String(existing.jobId || existing.id))
      if (!payment) return NextResponse.json({ error: 'Payment not found' }, { status: 404 })
      await deleteRow('ServicePayments', paymentId)
      const ledger = getLedger(existing)
      // Same invariant as editPayment: exclude the 'Advance' row from the
      // paidAmount recalculation.
      const remainingPayments = allPayments.filter((p) =>
        String(p.jobId) === String(existing.jobId || existing.id) &&
        String(p.id) !== paymentId &&
        String(p.type || '').toLowerCase() !== 'advance'
      )
      const recalculatedPaid = money(remainingPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0))
      const balanceAfter = money(Math.max(0, ledger.total - ledger.advance - recalculatedPaid))
      await updateRow('Jobs', id, {
        paidAmount: recalculatedPaid,
        paymentType: balanceAfter <= 0 ? 'Final' : 'Partial',
        updatedAt: new Date().toISOString(),
      })
      return NextResponse.json({ success: true, deletedPayment: payment, paidAmount: recalculatedPaid, balanceDue: balanceAfter })
    }

    if (action === 'createQuotation') {
      const job = await getRow<any>('Jobs', id)
      if (!job) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      // Use body.partsUsed if provided (unsaved edits from the UI, already a parsed
      // array), else fall back to stored JSON string on the job row.
      const rawParts: any = body?.partsUsed ?? job.partsUsedJson
      const parts = normalizeParts(Array.isArray(rawParts) ? rawParts : safeJsonParse<any[]>(rawParts, []))
      const partsTotal = getPartsTotals(parts)
      const svcCharge = money(body?.serviceCharge ?? job?.serviceCharge ?? 0)
      const estimated = money(body?.estimatedAmount ?? job?.estimatedAmount ?? 0)
      const grandTotal = estimated > 0 ? estimated : money(svcCharge + partsTotal.sell)
      const nowIso = new Date().toISOString()
      const validDays = Number(body?.validDays) || 7
      const validTill = new Date(Date.now() + validDays * 24 * 60 * 60 * 1000).toISOString()

      // Build itemsJson so the Quotations panel preview/PDF shows each line:
      //   - one row per part (name, qty, sellPrice)
      //   - optional service labor row when serviceCharge > 0
      const itemsJson = JSON.stringify([
        ...parts.map((p) => ({
          itemId: p.itemId,
          name: p.name,
          sku: p.sku || '',
          quantity: p.qty,
          rate: p.sellPrice,
          gstApplicable: false,
          gstRate: 0,
        })),
        ...(svcCharge > 0 ? [{
          itemId: '',
          name: `Service Labor: ${job.deviceType || 'Repair'} (${job.problemDesc || 'Service'})`,
          sku: '',
          quantity: 1,
          rate: svcCharge,
          gstApplicable: false,
          gstRate: 0,
        }] : []),
      ])

      const quotation = {
        // `number` is the field the Quotations panel + doc-data/pdf/html routes
        // actually read for the visible quotation number. Set it here so the
        // print / PDF / preview all render a correct number.
        number: `QT-${String(job.jobId || '').replace(/^SC/, '')}`,
        jobId: String(job.jobId || id),
        customerName: String(job.customerName || ''),
        customerPhone: String(job.customerMobile || ''),
        deviceType: String(job.deviceType || ''),
        brandModel: String(job.brandModel || ''),
        serialNumber: String(job.serialNumber || ''),
        problemDesc: String(job.problemDesc || ''),
        accessories: String(job.accessories || ''),
        serviceType: String(job.serviceType || 'InShop'),
        partsUsed: parts,
        partsCostTotal: partsTotal.cost,
        partsSellTotal: partsTotal.sell,
        serviceCharge: svcCharge,
        estimatedAmount: grandTotal,
        subtotal: partsTotal.sell,
        discount: 0,
        gstAmount: 0,
        courierCharges: 0,
        otherCharges: 0,
        grandTotal,
        status: 'draft',
        date: nowIso,
        validTill,
        createdAt: nowIso,
        validDays,
        notes: `Service Job ${job.jobId || ''} — ${job.deviceType || 'Device'} repair quotation`,
        // Preserve the full parts breakdown for service-specific consumers.
        quotationJson: JSON.stringify({ parts, serviceCharge: svcCharge, partsCostTotal: partsTotal.cost, partsSellTotal: partsTotal.sell, estimatedAmount: grandTotal }),
        // The field the Quotations panel actually renders + PDF/print routes
        // actually read. Must be present and populated.
        itemsJson,
      }

      const saved = await createRow('Quotations', quotation)
      return NextResponse.json({ success: true, quotation: { ...quotation, id: saved.id }, quotationId: saved.id })
    }

    if (action === 'update') {
      const data: any = { updatedAt: new Date().toISOString() }
      // String fields - safe to copy directly
      const stringFields = [
        'customerName', 'customerMobile', 'deviceType', 'brandModel', 'serialNumber',
        'problemDesc', 'accessories', 'serviceType', 'priority',
        'advanceMode', 'assignedEngineer', 'engineerId', 'notes', 'diagnosisNotes',
      ]
      for (const f of stringFields) {
        if (body[f] !== undefined) data[f] = String(body[f] ?? '')
      }
      // Number fields - must coerce to avoid string values in sheet
      const numberFields = [
        'estimatedAmount', 'advanceAmount', 'warrantyDays',
        'serviceCharge', 'finalAmount',
      ]
      for (const f of numberFields) {
        if (body[f] !== undefined) data[f] = money(body[f])
      }
      if (body.warrantyDays !== undefined) data.warrantyDays = Math.max(0, Number(body.warrantyDays) || 0)
      if (body.partsUsed !== undefined || body.partsUsedJson !== undefined) {
        const parts = normalizeParts(body.partsUsed || safeJsonParse(body.partsUsedJson, []))
        data.partsUsedJson = JSON.stringify(parts)
        const totals = getPartsTotals(parts)
        data.partsProfit = totals.profit
        const svcCharge = body.serviceCharge !== undefined ? money(body.serviceCharge) : undefined
        if (svcCharge !== undefined) {
          data.serviceCharge = svcCharge
          data.serviceProfit = svcCharge
          // Honor an explicit final amount from the caller (user-typed total
          // in the job dialog); only fall back to the computed total when
          // none was supplied.
          data.finalAmount = body.finalAmount !== undefined && Number(body.finalAmount) > 0
            ? money(body.finalAmount)
            : money(svcCharge + totals.sell)
        } else {
          const existing = await getRow<any>('Jobs', id)
          const existingSvc = money(existing?.serviceCharge)
          data.finalAmount = money(existingSvc + totals.sell)
        }
      } else if (body.serviceCharge !== undefined) {
        // Service charge changed without a parts payload: recompute final
        // amount from the SAVED parts so the total stays consistent
        // (previously finalAmount went stale when only serviceCharge was
        // edited, e.g. from the New Job "Edit Info" dialog).
        const existing = await getRow<any>('Jobs', id)
        const parts = normalizeParts(safeJsonParse<any[]>(existing?.partsUsedJson, []))
        const totals = getPartsTotals(parts)
        const svc = money(body.serviceCharge)
        data.serviceCharge = svc
        data.serviceProfit = svc
        data.finalAmount = money(svc + totals.sell)
      }
      const updated = await updateRow('Jobs', id, data)
      return NextResponse.json({ success: true, job: updated })
    }

    if (action === 'recordPayment') {
      const existing = await getRow<any>('Jobs', id)
      if (!existing) return NextResponse.json({ error: 'Not found' }, { status: 404 })
      const amount = money(body?.amount)
      const mode = String(body?.mode || 'Cash')
      if (amount <= 0) return NextResponse.json({ error: 'Invalid amount' }, { status: 400 })

      const ledger = getLedger(existing)
      if (ledger.total > 0 && amount > ledger.balanceDue) {
        return NextResponse.json({
          error: `Payment exceeds balance due (${ledger.balanceDue})`,
          balanceDue: ledger.balanceDue,
        }, { status: 400 })
      }

      const newPaid = money((Number(existing.paidAmount) || 0) + amount)
      const balanceAfter = money(Math.max(0, ledger.total - ledger.advance - newPaid))
      const updated = await updateRow('Jobs', id, {
        paidAmount: newPaid,
        paymentMode: mode,
        // v11.2: reflect whether the job is now fully settled
        paymentType: balanceAfter <= 0 ? 'Final' : 'Partial',
        updatedAt: new Date().toISOString(),
      })

      await createRow('ServicePayments', {
        jobId: String(existing.jobId || ''),
        customerName: String(existing.customerName || ''),
        amount,
        mode,
        type: balanceAfter <= 0 ? 'Final' : 'Partial',
        date: String(body?.date || new Date().toISOString()),
        notes: String(body?.notes || (balanceAfter <= 0 ? 'Final service payment recorded' : 'Partial service payment recorded')),
      }).catch(() => {})

      return NextResponse.json({ success: true, job: updated, paidAmount: newPaid, balanceDue: balanceAfter })
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    // Before soft-deleting the job, restore any stock that was deducted when
    // the job was completed. Without this, deleting a completed job silently
    // loses the parts forever in the Items sheet.
    const job = await getRow<any>('Jobs', id).catch(() => null)
    if (job && String(job.status) === 'Completed') {
      try {
        const parts = normalizeParts(safeJsonParse<any[]>(job.partsUsedJson, []))
        const stockReturns: { id: string; deductQty: number }[] = []
        if (parts.length > 0) {
          const qtyMap = new Map<string, number>()
          for (const p of parts) {
            if (p.itemId) qtyMap.set(p.itemId, (qtyMap.get(p.itemId) || 0) + p.qty)
          }
          for (const [itemId, qty] of qtyMap.entries()) {
            // negative deductQty = add back to stock
            stockReturns.push({ id: itemId, deductQty: -qty })
          }
          const dbItems = await Promise.all(
            stockReturns.map((s) => getRow<any>('Items', s.id).catch(() => null))
          )
          const finalUpdates: { id: string; data: any }[] = []
          for (const upd of stockReturns) {
            const dbItem = dbItems.find((d: any) => d && String(d.id) === String(upd.id))
            if (dbItem) {
              finalUpdates.push({
                id: upd.id,
                data: { quantity: (Number(dbItem.quantity) || 0) + Math.abs(upd.deductQty) },
              })
            }
          }
          if (finalUpdates.length > 0) {
            await bulkUpdate('Items', finalUpdates).catch(() => {})
          }
        }
      } catch (stockErr: any) {
        // Log but don't block the delete — stock restore is best-effort.
        console.error('[Jobs DELETE] Stock restore failed:', stockErr?.message)
      }
    }
    // v11.2: soft-delete the job's service payments too (keeps ledger clean)
    try {
      const allPays = await listRows<any>('ServicePayments')
      const jobPays = allPays.filter((p) => String(p.jobId) === String(job?.jobId || job?.id))
      await Promise.all(jobPays.map((p) => deleteRow('ServicePayments', String(p.id)).catch(() => {})))
    } catch {}
    await deleteRow('Jobs', id)
    return NextResponse.json({ success: true })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}
