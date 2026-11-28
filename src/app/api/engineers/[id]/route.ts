import { NextRequest, NextResponse } from 'next/server'
import { getRow, updateRow, deleteRow, listRows, createRow } from '@/lib/sheets-client'
import { apiLimiter, writeLimiter, getClientIp } from '@/lib/rate-limit'

const money = (v: any) => Math.round((Number(v) || 0) * 100) / 100

/**
 * GET /api/engineers/[id] — single engineer with full financial summary + payment history.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const engineer = await getRow<any>('Engineers', id)
    if (!engineer) return NextResponse.json({ error: 'Not found' }, { status: 404 })

    const ip = getClientIp(_req)
    const check = apiLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    const [jobs, servicePayments] = await Promise.all([
      listRows<any>('Jobs').catch(() => []),
      listRows<any>('ServicePayments').catch(() => []),
    ])

    const engId = String(engineer.id || '')
    const engName = String(engineer.name || '').trim().toLowerCase()
    const engJobIds = new Set<string>()
    const engJobs: any[] = []
    for (const j of jobs) {
      const jEngId = String(j?.engineerId || '')
      const jEngName = String(j?.assignedEngineer || '').trim().toLowerCase()
      if (jEngId === engId || (jEngId === '' && jEngName === engName)) {
        const jid = String(j?.jobId || j?.id || '')
        if (!engJobIds.has(jid)) {
          engJobIds.add(jid)
          engJobs.push(j)
        }
      }
    }

    const completedJobs = engJobs.filter((j) => j.status === 'Completed' || j.status === 'Delivered')
    let serviceRevenue = 0, serviceProfit = 0, partsProfit = 0
    for (const j of completedJobs) {
      const svc = money(j?.serviceCharge)
      serviceRevenue += svc
      serviceProfit += money(j?.serviceProfit ?? svc)
      try {
        const parts = JSON.parse(String(j?.partsUsedJson || j?.partsUsed || '[]'))
        if (Array.isArray(parts)) {
          for (const p of parts) {
            const sell = Number((p?.sellPrice ?? p?.price) ?? 0)
            const cost = Number(p?.costPrice || 0)
            partsProfit += sell * Number(p?.qty || 1) - cost * Number(p?.qty || 1)
          }
        }
      } catch {}
    }

    const engPayments = servicePayments
      .filter((p) => engJobIds.has(String(p.jobId || '')))
      .sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime())

    const paymentHistory = engPayments.map((p) => ({
      id: p.id,
      jobId: String(p.jobId || ''),
      customerName: String(p.customerName || ''),
      amount: money(p.amount),
      mode: String(p.mode || 'Cash'),
      type: String(p.type || ''),
      date: String(p.date || ''),
      notes: String(p.notes || ''),
    }))

    const totalCommissionPaid = paymentHistory.filter((p) => p.type === 'Commission').reduce((s, p) => s + p.amount, 0)
    const totalServiceFeePaid = paymentHistory.filter((p) => p.type === 'ServiceFee').reduce((s, p) => s + p.amount, 0)
    const totalSalaryPaid = paymentHistory.filter((p) => p.type === 'Salary').reduce((s, p) => s + p.amount, 0)
    const totalOtherPaid = paymentHistory.filter((p) => p.type !== 'Commission' && p.type !== 'ServiceFee' && p.type !== 'Salary').reduce((s, p) => s + p.amount, 0)

    return NextResponse.json({
      ...engineer,
      name: String(engineer?.name || ''),
      phone: String(engineer?.phone || ''),
      email: String(engineer?.email || ''),
      specialization: String(engineer?.specialization || ''),
      commissionRate: Math.max(0, Math.min(100, Number(engineer?.commissionRate) || 0)),
      serviceFeePerJob: Number(engineer?.serviceFeePerJob) || 0,
      salaryMonthly: Math.max(0, Number(engineer?.salaryMonthly) || 0),
      active: engineer?.active !== false && engineer?.active !== 'false',
      joinedAt: engineer?.joinedAt || engineer?.createdAt || '',
      totalJobsAssigned: engJobs.length,
      totalJobsCompleted: completedJobs.length,
      totalServiceRevenue: money(serviceRevenue),
      totalServiceProfit: money(serviceProfit),
      totalPartsProfit: money(partsProfit),
      grossProfit: money(serviceProfit + partsProfit),
      commissionEarned: money(Math.max(0, (serviceProfit + partsProfit) * (Math.max(0, Math.min(100, Number(engineer?.commissionRate) || 0))) / 100)),
      paymentHistory,
      totalPaymentsReceived: paymentHistory.reduce((s, p) => s + p.amount, 0),
      totalCommissionPaid,
      totalServiceFeePaid,
      totalSalaryPaid,
      totalOtherPaid,
      balanceDue: money(Math.max(0, (serviceProfit + partsProfit) * (Math.max(0, Math.min(100, Number(engineer?.commissionRate) || 0))) / 100 - totalCommissionPaid - totalServiceFeePaid - totalOtherPaid)),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

/**
 * PUT /api/engineers/[id] — update engineer fields.
 */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const ip = getClientIp(req)
    const check = writeLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    const body = await req.json()
    const data: any = { updatedAt: new Date().toISOString() }

    if (typeof body.name === 'string') data.name = body.name.trim()
    if (typeof body.phone === 'string') data.phone = body.phone.trim()
    if (typeof body.email === 'string') data.email = body.email.trim()
    if (typeof body.specialization === 'string') data.specialization = body.specialization.trim()
    if (body.commissionRate !== undefined) data.commissionRate = Math.max(0, Math.min(100, Number(body.commissionRate) || 0))
    if (body.serviceFeePerJob !== undefined) data.serviceFeePerJob = Math.max(0, Number(body.serviceFeePerJob) || 0)
    if (body.salaryMonthly !== undefined) data.salaryMonthly = Math.max(0, Number(body.salaryMonthly) || 0)
    if (body.active !== undefined) data.active = body.active !== false && body.active !== 'false'

    if (Object.keys(data).length === 1) return NextResponse.json({ error: 'No fields to update' }, { status: 400 })

    await updateRow('Engineers', id, data)
    const updated = await getRow<any>('Engineers', id)
    return NextResponse.json(updated)
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

/**
 * DELETE /api/engineers/[id] — remove engineer.
 */
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const ip = getClientIp(_req)
    const check = writeLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    await deleteRow('Engineers', id)
    return NextResponse.json({ success: true })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}

/**
 * POST /api/engineers/[id] — record a direct payment to engineer.
 * Body: { amount, mode?, type?, date?, notes? }
 * type: 'Commission' | 'ServiceFee' | 'Salary' | 'Other'
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params
    const ip = getClientIp(req)
    const check = writeLimiter(ip)
    if (!check.allowed) return NextResponse.json({ error: 'Rate limited' }, { status: 429 })

    const body = await req.json()
    const amount = money(body?.amount)
    if (amount <= 0) return NextResponse.json({ error: 'Amount must be > 0' }, { status: 400 })

    const engineer = await getRow<any>('Engineers', id)
    if (!engineer) return NextResponse.json({ error: 'Engineer not found' }, { status: 404 })

    const paymentType = String(body?.type || body?.paymentType || 'Commission')

    // Find a representative job for this engineer for the payment record
    const allJobs = await listRows<any>('Jobs').catch(() => [])
    const engJobs = allJobs.filter((j) => String(j.engineerId || j.assignedEngineer || '') === String(engineer.id || engineer.name || ''))
    const representativeJob = engJobs[0]
    const jobId = representativeJob ? String(representativeJob.jobId || `ENG-${id}`) : `ENG-${id}`

    const payment = await createRow('ServicePayments', {
      jobId,
      engineerId: String(engineer.id || ''),
      engineerName: String(engineer.name || ''),
      customerName: String(engineer.name || ''),
      amount,
      mode: String(body?.mode || 'Cash'),
      type: paymentType,
      date: String(body?.date || new Date().toISOString()),
      notes: String(body?.notes || `Direct ${paymentType} payment to ${engineer.name}`),
    })

    return NextResponse.json(payment)
  } catch (e: any) {
    return NextResponse.json({ error: e?.message }, { status: 500 })
  }
}
