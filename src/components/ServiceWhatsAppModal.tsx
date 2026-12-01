'use client'

/**
 * Service WhatsApp Modal - FIXED v3.0.3 for Dark Theme Visibility
 * 
 * BEFORE: Text invisible in dark theme - white text on light pastel bg
 * - bg-blue-50 became rgba(59,130,246,0.15) in dark, text-slate-800 became #f1f5f9 (light)
 * - Result: light text on light bg = invisible
 * 
 * AFTER: Explicit high-contrast colors that work in BOTH light and dark modes
 * - Buttons have solid light backgrounds with dark text always visible
 * - Icons have solid dark backgrounds with white icons
 * - Modal itself has white bg in light, dark slate in dark but with proper text
 */

import { useFetch, apiPut, invalidate } from '@/lib/api'
import { useToast } from '@/hooks/use-toast'
import { buildWhatsAppMessage, buildWhatsAppLink, WHATSAPP_TEMPLATES, type WhatsAppTemplateType } from '@/lib/whatsapp-templates'
import { shareWhatsAppPdf } from '@/lib/whatsapp'
import { X, MessageCircle, CheckCircle2, CreditCard, Heart, Smartphone, Wrench, FileText, Undo2 } from 'lucide-react'
import { useState, useEffect } from 'react'
import { safeJsonParse } from '@/lib/utils'

// Map WhatsApp template type → job status to sync.
// When the user sends a "Device Received" or "In Progress" template, the
// job's status is also updated so the Jobs panel reflects the latest
// communication (per user request).
//
// 'completed' and 'delivered' templates do NOT auto-sync status here because:
//   - "Completed" requires the dedicated Complete Job action (which also
//     deducts stock, computes profit, records payment, etc.)
//   - "Delivered" requires the dedicated Deliver action
//   - 'payment' (Payment Reminder) leaves status unchanged
const TEMPLATE_TO_STATUS: Record<string, string> = {
  received: 'Device Received',
  progress: 'In Progress',
  'not-repaired': 'Not Repaired - Returned',
}

interface Props {
  jobId: string
  onClose: () => void
}

const ICON_MAP: Record<string, any> = {
  'fa-box': Smartphone,
  'fa-tools': Wrench,
  'fa-check': CheckCircle2,
  'fa-credit-card': CreditCard,
  'fa-heart': Heart,
  'fa-file-invoice': FileText,
  'fa-undo': Undo2,
}

const SERVICE_QUICK_ACTIONS: Array<{ type: 'quotation' | 'invoice'; title: string; desc: string; color: string }> = [
  { type: 'quotation', title: 'Send Quotation', desc: 'Share estimate with parts + service fee', color: 'orange' },
  { type: 'invoice', title: 'Share Service Invoice', desc: 'Final bill with item breakdown', color: 'purple' },
]

export function ServiceWhatsAppModal({ jobId, onClose }: Props) {
  const { toast } = useToast()
  const { data: job } = useFetch<any>(`/api/jobs/${jobId}`, undefined)
  const { data: shop } = useFetch<any>('/api/shop', undefined)
  const [mounted, setMounted] = useState(false)

  useEffect(() => { setMounted(true) }, [])

  if (!job) {
    return (
      <div className="fixed inset-0 flex items-center justify-center z-[60] p-4 bg-black/60">
        <div className="bg-white rounded-2xl p-8 shadow-xl border">
          <p className="text-slate-900 font-medium">Loading job...</p>
        </div>
      </div>
    )
  }

  const bn = shop?.name || 'Smart Computers Sales & Service'

  const sendTemplate = async (type: typeof WHATSAPP_TEMPLATES[number]['type']) => {
    if (!mounted) return

    const jobParts = safeJsonParse<any[]>(job?.partsUsedJson || job?.partsUsed, [])
    const jobServiceCharge = Number(job?.serviceCharge || 0)
    const jobPartsTotalSell = jobParts.reduce((s, p) => s + (Number(p?.sellPrice || p?.sellingPrice || p?.price || 0)) * (Number(p?.qty || 1)), 0)

    // v13.7: 'Share Invoice' and 'Send Quotation' use the SAME unified share flow:
    //   1. PDF auto-downloads (doc-html engine, matches the preview)
    //   2. WhatsApp opens in the customer's chat with the respectful message
    //      pre-filled (Sir/Madam) + clipboard backup
    //   3. User attaches the just-downloaded PDF — the pre-filled text rides
    //      along as the document caption → customer gets PDF + text together.
    // (If the WhatsApp Cloud API IS configured, it's fully automatic.)
    if (type === 'quotation') {
      // Text-only quotation details (parts + service + total) — the job itself
      // is not a Quotations row, so no PDF document exists to attach.
      const qNo = `QT-${String(job.jobId || '').replace(/^SC/, '')}`
      const partsLines = jobParts
        .filter((p: any) => p?.name)
        .map((p: any, i: number) => {
          const qty = Number(p.qty || 1)
          const price = Number(p.sellPrice || p.sellingPrice || p.price || 0)
          return `${i + 1}. ${p.name} × ${qty} = ₹${(price * qty).toLocaleString('en-IN')}`
        }).join('\n')
      const grand = jobServiceCharge + jobPartsTotalSell
      const msg = `*${bn}*\n\n📋 *SERVICE QUOTATION ${qNo}*\n\nRespected ${job.customerName ? String(job.customerName).split(/\s+/)[0] : 'Customer'},\n\n📱 *Device:* ${job.deviceType}${job.brandModel ? ' - ' + job.brandModel : ''}\n🔍 *Issue:* ${job.problemDesc || ''}\n\n🧾 *Parts:*\n${partsLines || '• (none)'}\n${jobServiceCharge > 0 ? `🔧 *Service Charge: ₹${jobServiceCharge.toLocaleString('en-IN')}*\n` : ''}━━━━━━━━━━━━━━\n*Total Estimate: ₹${grand.toLocaleString('en-IN')}*\n\nValid for 7 days.\n\n📞 ${shop?.phone || ''}\n📍 ${shop?.address || ''}\n\nThank you! 🙏`
      window.open(buildWhatsAppLink(job.customerMobile, msg), '_blank')
      toast({ title: 'Quotation opened in WhatsApp ✓', description: 'Parts + service details pre-filled — tap Send' })
      onClose()
      return
    }

    if (type === 'invoice') {
      const jobTotal = Number(job.finalAmount) || Number(job.estimatedAmount) || 0
      const paid = (Number(job.paidAmount) || 0) + (Number(job.advanceAmount) || 0)
      await shareWhatsAppPdf({
        docId: job.id,
        docType: 'service',
        docNumber: String(job.jobId || ''),
        customerName: String(job.customerName || 'Walk-in Customer'),
        customerPhone: String(job.customerMobile || ''),
        customerGender: String(job.customerGender || '') || undefined,
        grandTotal: jobTotal,
        amountDue: Math.max(0, jobTotal - paid),
        notes: String(job.diagnosisNotes || job.notes || ''),
        toast,
        gstMode: 'non-gst',
      })
      onClose()
      return
    }

    // For other templates, just send the message
    const msg = buildWhatsAppMessage(type, {
      id: job.jobId,
      customerName: job.customerName,
      customerGender: job.customerGender,
      customerMobile: job.customerMobile,
      deviceType: job.deviceType,
      brandModel: job.brandModel,
      problemDesc: job.problemDesc,
      accessories: job.accessories,
      date: job.date,
      estimatedAmount: Number(job.estimatedAmount) || 0,
      advanceAmount: Number(job.advanceAmount) || 0,
      paidAmount: Number(job.paidAmount) || 0,
      finalAmount: Number(job.finalAmount) || 0,
      serviceCharge: Number(job.serviceCharge) || 0,
      spareParts: (job.partsUsed || []).map((p: any) => ({
        name: p.name,
        qty: Number(p.qty) || 1,
        total: (Number(p.sellPrice || p.price || 0)) * (Number(p.qty) || 1),
      })),
    }, {
      businessName: bn,
      businessMobile: shop?.phone || '',
      businessAddress: shop?.address || '',
      whatsappNumber: shop?.whatsappNumber || '',
      upiId: shop?.upiId || '',
    })
    window.open(buildWhatsAppLink(job.customerMobile, msg), '_blank')
    toast({ title: 'WhatsApp opened ✓', description: `Template: ${type}` })

    // Sync job status — when the user sends a "Device Received" / "In Progress"
    // / "Completed" / "Delivered" WhatsApp template, also update the job's
    // status in the backend so the Jobs panel reflects the latest state.
    // 'payment' template leaves status unchanged.
    const newStatus = TEMPLATE_TO_STATUS[type]
    if (newStatus && newStatus !== job.status) {
      apiPut(`/api/jobs/${job.id}`, { action: 'updateStatus', status: newStatus })
        .then(() => {
          // Invalidate the jobs list cache so the panel refetches with the new status
          invalidate('/api/jobs')
          invalidate('/api/dashboard')
          toast({ title: 'Job status synced ✓', description: `Status updated to: ${newStatus}` })
        })
        .catch((e: any) => {
          // Don't block the WhatsApp send — just log
          console.warn('[ServiceWhatsAppModal] Failed to sync job status:', e?.message)
        })
    }
    onClose()
  }

  // Fixed color classes with explicit visible text
  const templateStyles: Record<string, { bg: string; border: string; iconBg: string; titleColor: string; descColor: string; hover: string }> = {
    blue:   { 
      bg: 'bg-blue-50', 
      border: 'border-blue-200',
      iconBg: 'bg-blue-600',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-blue-100 hover:border-blue-300'
    },
    amber:  { 
      bg: 'bg-amber-50', 
      border: 'border-amber-200',
      iconBg: 'bg-amber-500',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-amber-100 hover:border-amber-300'
    },
    green:  { 
      bg: 'bg-emerald-50', 
      border: 'border-emerald-200',
      iconBg: 'bg-emerald-600',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-emerald-100 hover:border-emerald-300'
    },
    purple: { 
      bg: 'bg-purple-50', 
      border: 'border-purple-200',
      iconBg: 'bg-purple-600',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-purple-100 hover:border-purple-300'
    },
    gray:   { 
      bg: 'bg-slate-50', 
      border: 'border-slate-200',
      iconBg: 'bg-slate-600',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-slate-100 hover:border-slate-300'
    },
    red:    { 
      bg: 'bg-red-50', 
      border: 'border-red-200',
      iconBg: 'bg-red-600',
      titleColor: 'text-slate-900',
      descColor: 'text-slate-600',
      hover: 'hover:bg-red-100 hover:border-red-300'
    },
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-[60] p-4 bg-black/70"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="bg-white rounded-2xl max-w-md w-full p-0 shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in duration-200">
        {/* Header - Fixed visibility */}
        <div className="bg-gradient-to-r from-slate-900 to-slate-800 p-5 text-white">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-white/10 backdrop-blur flex items-center justify-center">
                <MessageCircle className="w-5 h-5 text-white" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Send WhatsApp</h3>
                <p className="text-xs text-slate-300">Choose a template to send</p>
              </div>
            </div>
            <button onClick={onClose} className="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition-colors">
              <X className="w-4 h-4 text-white" />
            </button>
          </div>
          <div className="mt-3 bg-white/10 rounded-lg p-2.5 backdrop-blur">
            <p className="text-sm font-semibold text-white truncate">{job.customerName}</p>
            <p className="text-xs text-slate-300 font-mono">{job.customerMobile} • {job.jobId}</p>
          </div>
        </div>

        <div className="p-4 space-y-2.5 max-h-[60vh] overflow-y-auto">
          <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Quick Actions</p>
          {SERVICE_QUICK_ACTIONS.map((action) => {
            const iconMap: Record<string, any> = { orange: FileText, purple: FileText }
            const IconComponent = iconMap[action.color] || FileText
            const styleMap: Record<string, { bg: string; border: string; iconBg: string; hover: string; titleColor: string; descColor: string }> = {
              orange: { bg: 'bg-orange-50', border: 'border-orange-200', iconBg: 'bg-orange-600', hover: 'hover:bg-orange-100 hover:border-orange-300', titleColor: 'text-slate-900', descColor: 'text-slate-600' },
              purple: { bg: 'bg-purple-50', border: 'border-purple-200', iconBg: 'bg-purple-600', hover: 'hover:bg-purple-100 hover:border-purple-300', titleColor: 'text-slate-900', descColor: 'text-slate-600' },
            }
            const s = styleMap[action.color] || styleMap.orange
            return (
              <button
                key={action.type}
                onClick={() => sendTemplate(action.type)}
                className={`w-full p-3.5 ${s.bg} border-2 ${s.border} ${s.hover} rounded-xl text-left flex items-center gap-3 transition-all duration-200 hover:shadow-md hover:scale-[1.02] active:scale-[0.98] group`}
              >
                <div className={`w-12 h-12 ${s.iconBg} rounded-xl flex items-center justify-center flex-shrink-0 shadow-sm group-hover:shadow-md transition-shadow`}>
                  <IconComponent className="w-5 h-5 text-white" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className={`font-bold text-sm ${s.titleColor} truncate`}>{action.title}</p>
                  <p className={`text-xs ${s.descColor} mt-0.5 line-clamp-1`}>{action.desc}</p>
                </div>
                <div className="w-6 h-6 rounded-full bg-white border border-slate-200 flex items-center justify-center flex-shrink-0 group-hover:bg-slate-900 group-hover:border-slate-900 transition-colors">
                  <span className="text-[10px] font-bold text-slate-600 group-hover:text-white">→</span>
                </div>
              </button>
            )
          })}
          <div className="h-px bg-slate-200 my-1" />
          <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Messages</p>
          {WHATSAPP_TEMPLATES.map((t) => {
            const style = templateStyles[t.color] || templateStyles.blue
            const IconComponent = ICON_MAP[t.icon] || MessageCircle
            return (
              <button
                key={t.type}
                onClick={() => sendTemplate(t.type)}
                className={`w-full p-3.5 ${style.bg} border-2 ${style.border} ${style.hover} rounded-xl text-left flex items-center gap-3 transition-all duration-200 hover:shadow-md hover:scale-[1.02] active:scale-[0.98] group`}
              >
                <div className={`w-12 h-12 ${style.iconBg} rounded-xl flex items-center justify-center flex-shrink-0 shadow-sm group-hover:shadow-md transition-shadow`}>
                  <IconComponent className="w-5 h-5 text-white" />
                </div>
                <div className="flex-1 min-w-0">
                  <p className={`font-bold text-sm ${style.titleColor} truncate`}>{t.title}</p>
                  <p className={`text-xs ${style.descColor} mt-0.5 line-clamp-1`}>{t.desc}</p>
                </div>
                <div className="w-6 h-6 rounded-full bg-white border border-slate-200 flex items-center justify-center flex-shrink-0 group-hover:bg-slate-900 group-hover:border-slate-900 transition-colors">
                  <span className="text-[10px] font-bold text-slate-600 group-hover:text-white">→</span>
                </div>
              </button>
            )
          })}
        </div>

        <div className="p-4 bg-slate-50 border-t border-slate-200">
          <button onClick={onClose} className="w-full py-3 bg-white hover:bg-slate-50 border-2 border-slate-200 hover:border-slate-300 rounded-xl font-semibold text-slate-700 hover:text-slate-900 transition-all text-sm">
            Cancel
          </button>
          <p className="text-[10px] text-center text-slate-500 mt-2">
            Opens WhatsApp with pre-filled message • Customer: {job.customerName}
          </p>
        </div>
      </div>
    </div>
  )
}
