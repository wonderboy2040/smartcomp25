'use client'

import { useState, useEffect, useMemo, useCallback } from 'react'
import { useFetch, apiPost, apiPut, apiDelete, invalidate, asArray } from '@/lib/api'
import { safeJsonParse } from '@/lib/utils'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import { useIsDesktop } from '@/hooks/use-media-query'
import { useDebouncedValue } from '@/hooks/use-debounced-value'
import { formatCurrency } from '@/lib/calc'
import { usePdfPreview } from '@/lib/preview-context'
import { ServiceWhatsAppModal } from '@/components/ServiceWhatsAppModal'
import { uploadJobPhoto, deleteJobPhoto, getSignedDownloadUrl, compressImage } from '@/lib/firebase-storage'
import { Wrench, Plus, Search, Laptop, Printer, Monitor, Battery, ScanLine, Smartphone, ClipboardList, CheckCircle2, Clock, Package, IndianRupee, Trash2, RefreshCw, Send, Eye, ExternalLink, Copy, FileText, MessageSquare, ShoppingCart, AlertTriangle, Boxes, Undo2, Image, X, Pencil } from 'lucide-react'

const DEVICE_ICONS: Record<string, any> = {
  Laptop: Laptop,
  Desktop: Monitor,
  Printer: Printer,
  Monitor: Monitor,
  UPS: Battery,
  Scanner: ScanLine,
  Other: Smartphone,
}

const STATUS_COLORS: Record<string, string> = {
  Pending: 'bg-amber-50 text-amber-700 border-amber-200',
  'Device Received': 'bg-cyan-50 text-cyan-700 border-cyan-200',
  'In Progress': 'bg-blue-50 text-blue-700 border-blue-200',
  Completed: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  Delivered: 'bg-purple-50 text-purple-700 border-purple-200',
  'Not Repaired - Returned': 'bg-red-50 text-red-700 border-red-200',
}

// ────────────────────────────────────────────────────────────────────────
// v4.0 STATUS WORKFLOW — clear, linear, no confusion.
//   1. Pending           → Job created; awaiting device drop-off.
//   2. Device Received    → Device physically at the shop.
//   3. In Progress        → Technician is diagnosing / repairing.
//   4. Completed         → Repair done; awaiting customer payment + pickup.
//   5. Delivered          → Device handed back to customer; job closed.
// ────────────────────────────────────────────────────────────────────────
const STATUS_STEPS = ['Pending', 'Device Received', 'In Progress', 'Completed', 'Delivered'] as const
type JobStatus = (typeof STATUS_STEPS)[number]

const STATUS_STEP_INDEX: Record<JobStatus, number> = {
  'Pending': 0,
  'Device Received': 1,
  'In Progress': 2,
  'Completed': 3,
  'Delivered': 4,
}

const STATUS_STEP_ICON: Record<JobStatus, any> = {
  'Pending': Clock,
  'Device Received': Package,
  'In Progress': RefreshCw,
  'Completed': CheckCircle2,
  'Delivered': Package,
}

const STATUS_NEXT_LABEL: Record<JobStatus, string> = {
  'Pending': 'Mark Device Received',
  'Device Received': 'Start Repair',
  'In Progress': 'Complete Repair',
  'Completed': 'Mark Delivered',
  'Delivered': '',
}

const STATUS_NEXT_ACTION: Record<JobStatus, 'updateStatus' | 'complete' | 'deliver' | 'none'> = {
  'Pending': 'updateStatus',
  'Device Received': 'updateStatus',
  'In Progress': 'complete',
  'Completed': 'deliver',
  'Delivered': 'none',
}

const STATUS_NEXT_TARGET: Record<JobStatus, JobStatus> = {
  'Pending': 'Device Received',
  'Device Received': 'In Progress',
  'In Progress': 'Completed',
  'Completed': 'Delivered',
  'Delivered': 'Delivered',
}

function statusProgress(status: string): number {
  const idx = STATUS_STEP_INDEX[status as JobStatus]
  return idx === undefined ? 0 : Math.round(((idx + 1) / STATUS_STEPS.length) * 100)
}

const PRIORITY_BORDER: Record<string, string> = {
  High: 'border-l-4 border-l-red-500',
  Medium: 'border-l-4 border-l-amber-500',
  Low: 'border-l-4 border-l-green-500',
}

const PRIORITY_BADGE: Record<string, string> = {
  High: 'bg-red-50 text-red-700 border-red-200',
  Medium: 'bg-amber-50 text-amber-700 border-amber-200',
  Low: 'bg-green-50 text-green-700 border-green-200',
}

const money = (value: any) => Math.round((Number(value) || 0) * 100) / 100
const jobTotal = (job: any) => money(Number(job?.finalAmount) || Number(job?.estimatedAmount) || 0)
const jobPaidTotal = (job: any) => money((Number(job?.advanceAmount) || 0) + (Number(job?.paidAmount) || 0))
const jobBalance = (job: any) => money(Math.max(0, jobTotal(job) - jobPaidTotal(job)))
const isActiveJob = (job: any) => job?.status === 'Pending' || job?.status === 'Device Received' || job?.status === 'In Progress'
const isClosedJob = (job: any) => job?.status === 'Delivered' || job?.status === 'Not Repaired - Returned'
const jobAgeDays = (job: any) => {
  const ts = job?.createdAt ? new Date(job.createdAt).getTime() : 0
  return ts && !Number.isNaN(ts) ? Math.max(0, Math.floor((Date.now() - ts) / 86400000)) : 0
}
const formatDateTime = (value: any) => {
  if (!value) return '-'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return '-'
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

export function JobsPanel() {
  const { toast } = useToast()
  // v13.7 PERF: render only the layout this viewport uses
  const isDesktop = useIsDesktop()
  const { openPreview } = usePdfPreview()
  const [search, setSearch] = useState('')
  // v13.8 PERF: debounce the search term — the jobs list is the largest
  // collection in the app; filtering + re-rendering it on every keystroke
  // was the single biggest source of typing lag in this panel.
  const debouncedSearch = useDebouncedValue(search, 250)
  const [statusFilter, setStatusFilter] = useState('all')
  const [priorityFilter, setPriorityFilter] = useState('all')
  const [dialogOpen, setDialogOpen] = useState(false)
  const [detailJob, setDetailJob] = useState<any | null>(null)
  const [editing, setEditing] = useState<any | null>(null)
  const [invoiceJobId, setInvoiceJobId] = useState<string | null>(null)
  const [whatsappJobId, setWhatsappJobId] = useState<string | null>(null)

  const { data: jobs, loading, refetch } = useFetch<any[]>('/api/jobs')

  const filtered = useMemo(() => {
    return (jobs || []).filter((j) => {
      if (statusFilter !== 'all' && j.status !== statusFilter) return false
      if (priorityFilter !== 'all' && j.priority !== priorityFilter) return false
      if (debouncedSearch) {
        const q = debouncedSearch.toLowerCase()
        return String(j?.jobId || '').toLowerCase().includes(q) ||
               String(j?.customerName || '').toLowerCase().includes(q) ||
               String(j?.customerMobile || '').includes(q) ||
               String(j?.brandModel || '').toLowerCase().includes(q)
      }
      return true
    })
  }, [jobs, statusFilter, priorityFilter, debouncedSearch])

  // v13.8 PERF: row render cap — jobs lists can run into the thousands;
  // cap the rendered rows (newest first) and load more on demand.
  const [rowCap, setRowCap] = useState(60)
  useEffect(() => { setRowCap(60) }, [debouncedSearch, statusFilter, priorityFilter])
  const visibleRows = useMemo(() => filtered.slice(0, rowCap), [filtered, rowCap])
  const hiddenCount = filtered.length - visibleRows.length

  // Open service invoice preview when invoiceJobId changes
  useEffect(() => {
    if (invoiceJobId) {
      openPreview(invoiceJobId, 'service', 'Service Invoice')
      setInvoiceJobId(null)
    }
  }, [invoiceJobId, openPreview])

  const stats = useMemo(() => {
    const list = jobs || []
    return {
      total: list.length,
      pending: list.filter((j) => j.status === 'Pending').length,
      received: list.filter((j) => j.status === 'Device Received').length,
      progress: list.filter((j) => j.status === 'In Progress').length,
      completed: list.filter((j) => j.status === 'Completed').length,
      delivered: list.filter((j) => j.status === 'Delivered').length,
      highPriority: list.filter((j) => j.priority === 'High' && isActiveJob(j)).length,
      overdue: list.filter((j) => isActiveJob(j) && jobAgeDays(j) >= 3).length,
      notRepaired: list.filter((j) => j.status === 'Not Repaired - Returned').length,
    }
  }, [jobs])

  const handleDelete = useCallback(async (id: string) => {
    if (!confirm('Delete this job? Job record will be soft-deleted (data safe in Sheets).')) return
    try {
      await apiDelete(`/api/jobs/${id}`)
      toast({ title: 'Job deleted' })
      // apiDelete already optimistically removes item from cache — no need for refetch()
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    }
  }, [toast])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Wrench className="w-5 h-5 sm:w-6 sm:h-6 text-blue-600 flex-shrink-0" />
            <span className="truncate">Service Jobs</span>
            <span className="text-[10px] px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-full">v4.0 Workflow</span>
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">Linear repair workflow: Pending → Received → Progress → Completed → Delivered</p>
        </div>
        <Button onClick={() => { setEditing(null); setDialogOpen(true) }} className="bg-blue-600 hover:bg-blue-700 h-11">
          <Plus className="w-4 h-4 mr-1.5" /> <span className="hidden sm:inline">New Job</span><span className="sm:hidden">New</span>
        </Button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-6 gap-2 sm:gap-3">
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">Total</span><ClipboardList className="w-4 h-4 text-slate-500" /></div><p className="text-lg sm:text-2xl font-bold text-slate-900">{stats.total}</p></CardContent></Card>
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">Pending</span><Clock className="w-4 h-4 text-amber-500" /></div><p className="text-lg sm:text-2xl font-bold text-amber-600">{stats.pending}</p></CardContent></Card>
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">In Progress</span><RefreshCw className="w-4 h-4 text-blue-500" /></div><p className="text-lg sm:text-2xl font-bold text-blue-600">{stats.progress}</p></CardContent></Card>
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">Completed</span><CheckCircle2 className="w-4 h-4 text-emerald-500" /></div><p className="text-lg sm:text-2xl font-bold text-emerald-600">{stats.completed}</p></CardContent></Card>
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">Delivered</span><Package className="w-4 h-4 text-purple-500" /></div><p className="text-lg sm:text-2xl font-bold text-purple-600">{stats.delivered}</p></CardContent></Card>
        <Card><CardContent className="p-3"><div className="flex items-center justify-between mb-1"><span className="text-[10px] font-medium text-slate-600 uppercase">Not Repaired</span><Undo2 className="w-4 h-4 text-red-500" /></div><p className="text-lg sm:text-2xl font-bold text-red-600">{stats.notRepaired}</p></CardContent></Card>
      </div>

      <div className="flex flex-wrap gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-4 h-4 absolute left-2.5 top-3 text-slate-400" />
          <Input placeholder="Search job ID, customer, mobile, model..." value={search} onChange={(e) => setSearch(e.target.value)} className="pl-9 h-11 bg-white" />
        </div>
        <Select value={statusFilter} onValueChange={setStatusFilter}>
          <SelectTrigger className="w-full sm:w-44 h-11 bg-white"><SelectValue placeholder="All Status" /></SelectTrigger>
          <SelectContent><SelectItem value="all">All Status</SelectItem><SelectItem value="Pending">Pending</SelectItem><SelectItem value="Device Received">Device Received</SelectItem><SelectItem value="In Progress">In Progress</SelectItem><SelectItem value="Completed">Completed</SelectItem><SelectItem value="Delivered">Delivered</SelectItem><SelectItem value="Not Repaired - Returned">Not Repaired - Returned</SelectItem></SelectContent>
        </Select>
        <Select value={priorityFilter} onValueChange={setPriorityFilter}>
          <SelectTrigger className="w-full sm:w-40 h-11 bg-white"><SelectValue placeholder="All Priority" /></SelectTrigger>
          <SelectContent><SelectItem value="all">All Priority</SelectItem><SelectItem value="High">🔴 High</SelectItem><SelectItem value="Medium">🟡 Medium</SelectItem><SelectItem value="Low">🟢 Low</SelectItem></SelectContent>
        </Select>
        {stats.highPriority > 0 && (
          <Badge variant="outline" className="bg-red-50 text-red-700 border-red-200 px-3 h-11 flex items-center gap-1.5 font-semibold">
            <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse"></span>
            {stats.highPriority} High Priority
          </Badge>
        )}
        {stats.overdue > 0 && (
          <Badge variant="outline" className="bg-orange-50 text-orange-700 border-orange-200 px-3 h-11 flex items-center gap-1.5 font-semibold">
            <AlertTriangle className="w-3.5 h-3.5" />
            {stats.overdue} Overdue
          </Badge>
        )}
      </div>

      {!isDesktop && (
      <>
      <div className="sm:hidden space-y-3">
        {loading ? <Card><CardContent className="text-center py-8 text-slate-600">Loading...</CardContent></Card> : filtered.length === 0 ? <Card><CardContent className="text-center py-8 text-slate-600"><Wrench className="w-12 h-12 mx-auto mb-2 text-slate-300" />No jobs yet.</CardContent></Card> : visibleRows.map((j) => {
          const Icon = DEVICE_ICONS[j.deviceType] || Smartphone
          return (
            <Card key={j.id} className={`${PRIORITY_BORDER[j.priority] || ''}`}>
              <CardContent className="p-3">
                <div className="flex items-start justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <div className="w-9 h-9 rounded-lg bg-blue-50 flex items-center justify-center flex-shrink-0 border border-blue-100"><Icon className="w-4 h-4 text-blue-600" /></div>
                    <div className="min-w-0"><p className="font-semibold text-slate-900 text-sm truncate">{j.customerName || 'Unknown'}</p><p className="text-[10px] text-slate-500 font-mono">{j.jobId}</p></div>
                  </div>
                  <div className="flex flex-col items-end gap-1 flex-shrink-0"><Badge variant="outline" className={`${STATUS_COLORS[j.status] || ''} text-[9px] font-semibold`}>{j.status}</Badge>{j.priority && <Badge variant="outline" className={`${PRIORITY_BADGE[j.priority] || ''} text-[8px] px-1.5 py-0 font-semibold`}>{j.priority}</Badge>}</div>
                </div>
                <div className="text-xs space-y-0.5 text-slate-700"><p className="truncate"><span className="font-semibold">{j.deviceType}</span>{j.brandModel ? ` · ${j.brandModel}` : ''}</p><p className="truncate text-slate-500 text-[11px]">{j.problemDesc}</p></div>
                <div className="flex items-center justify-between mt-2 pt-2 border-t border-slate-100"><div><p className="text-sm font-bold text-slate-900">{formatCurrency(jobTotal(j))}</p>{jobBalance(j) > 0 && <p className="text-[10px] text-orange-600 font-semibold">Due {formatCurrency(jobBalance(j))}</p>}{isActiveJob(j) && jobAgeDays(j) >= 3 && <p className="text-[10px] text-red-600 font-semibold">Overdue {jobAgeDays(j)}d</p>}</div><div className="flex gap-1"><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white" onClick={() => setWhatsappJobId(j.id)}><MessageSquare className="w-3.5 h-3.5 text-green-600" /></Button><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white" onClick={() => setInvoiceJobId(j.id)}><FileText className="w-3.5 h-3.5 text-purple-600" /></Button><Button size="sm" variant="outline" className="h-8 px-2 bg-white" onClick={() => setDetailJob(j)}><Eye className="w-3.5 h-3.5" /></Button></div></div>
              </CardContent>
            </Card>
          )
        })}
      </div>
      {hiddenCount > 0 && (
        <button onClick={() => setRowCap((c) => c + 100)} className="w-full py-3 rounded-xl bg-white border-2 border-dashed border-slate-300 text-slate-600 text-sm font-semibold hover:bg-slate-50">
          Show {hiddenCount} more job{hiddenCount > 1 ? 's' : ''}
        </button>
      )}
      </>
      )}
      {isDesktop && (
      <Card className="hidden sm:block"><CardContent className="p-0"><div className="overflow-x-auto"><Table><TableHeader><TableRow className="bg-slate-50"><TableHead>Job ID</TableHead><TableHead>Customer</TableHead><TableHead>Device</TableHead><TableHead>Problem</TableHead><TableHead className="text-center">Priority</TableHead><TableHead className="text-center">Status</TableHead><TableHead className="text-right">Amount</TableHead><TableHead className="text-right">Actions</TableHead></TableRow></TableHeader><TableBody>{loading ? <TableRow><TableCell colSpan={8} className="text-center py-8 text-slate-600">Loading...</TableCell></TableRow> : filtered.length === 0 ? <TableRow><TableCell colSpan={8} className="text-center py-8 text-slate-600">No jobs found</TableCell></TableRow> : visibleRows.map((j) => { const Icon = DEVICE_ICONS[j.deviceType] || Smartphone; return (<TableRow key={j.id} className={`hover:bg-slate-50 cursor-pointer ${PRIORITY_BORDER[j.priority] || ''}`} onClick={() => setDetailJob(j)}><TableCell className="font-mono text-xs font-semibold text-slate-900">{j.jobId}</TableCell><TableCell><div className="font-semibold text-slate-900">{j.customerName || 'Unknown'}</div><div className="text-[10px] text-slate-500">{j.customerMobile}</div></TableCell><TableCell><div className="flex items-center gap-1.5"><Icon className="w-3.5 h-3.5 text-slate-500" /><span className="text-sm font-medium text-slate-800">{j.deviceType}</span></div><div className="text-[10px] text-slate-500">{j.brandModel}</div></TableCell><TableCell className="text-xs text-slate-700 max-w-[200px] truncate">{j.problemDesc}</TableCell><TableCell className="text-center">{j.priority ? <Badge variant="outline" className={`${PRIORITY_BADGE[j.priority] || ''} text-[9px] font-semibold`}>{j.priority}</Badge> : '-'}</TableCell><TableCell className="text-center"><Badge variant="outline" className={`${STATUS_COLORS[j.status] || ''} text-[10px] font-semibold`}>{j.status}</Badge></TableCell><TableCell className="text-right"><div className="font-bold text-slate-900">{formatCurrency(jobTotal(j))}</div>{jobBalance(j) > 0 && <div className="text-[10px] text-orange-600 font-semibold">Due {formatCurrency(jobBalance(j))}</div>}{isActiveJob(j) && jobAgeDays(j) >= 3 && <div className="text-[10px] text-red-600 font-semibold">{jobAgeDays(j)}d overdue</div>}</TableCell><TableCell className="text-right" onClick={(e) => e.stopPropagation()}><div className="flex justify-end gap-1"><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white" onClick={() => setWhatsappJobId(j.id)}><MessageSquare className="w-3.5 h-3.5 text-green-600" /></Button><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white" onClick={() => setInvoiceJobId(j.id)}><FileText className="w-3.5 h-3.5 text-purple-600" /></Button><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white" onClick={() => setDetailJob(j)}><Eye className="w-3.5 h-3.5" /></Button><Button size="sm" variant="outline" className="h-8 w-8 p-0 bg-white text-red-500" onClick={() => handleDelete(j.id)}><Trash2 className="w-3.5 h-3.5" /></Button></div></TableCell></TableRow>) })}{hiddenCount > 0 && (<TableRow><TableCell colSpan={8} className="text-center py-3"><button onClick={() => setRowCap((c) => c + 100)} className="text-sm font-semibold text-indigo-600 hover:text-indigo-800">Show {hiddenCount} more job{hiddenCount > 1 ? 's' : ''}</button></TableCell></TableRow>)}</TableBody></Table></div></CardContent></Card>

      )}
      {dialogOpen && <NewJobDialog key={editing?.id || 'new'} open={dialogOpen} onOpenChange={setDialogOpen} editing={editing} onSaved={() => { setDialogOpen(false); refetch() }} />}
      {detailJob && <JobDetailDialog key={detailJob.id} job={detailJob} onClose={() => setDetailJob(null)} onUpdated={() => { refetch(); setDetailJob(null) }} onOpenInvoice={(id) => { setDetailJob(null); setInvoiceJobId(id) }} onOpenWhatsApp={(id) => { setDetailJob(null); setWhatsappJobId(id) }} onEditInfo={(j) => { setDetailJob(null); setEditing(j); setDialogOpen(true) }} openPreview={openPreview} />}

      {whatsappJobId && <ServiceWhatsAppModal jobId={whatsappJobId} onClose={() => setWhatsappJobId(null)} />}
    </div>
  )
}

function NewJobDialog({ open, onOpenChange, editing, onSaved }: { open: boolean, onOpenChange: (v: boolean) => void, editing: any | null, onSaved: () => void }) {
  const { toast } = useToast()
  // v3.0.5 FIX: Use Number() with nullish coalescing to preserve 0 values
  // (previously `|| 0` would treat existing 0 as falsy and overwrite)
  const [form, setForm] = useState({
    customerName: editing?.customerName || '',
    customerMobile: editing?.customerMobile || '',
    deviceType: editing?.deviceType || 'Laptop',
    brandModel: editing?.brandModel || '',
    serialNumber: editing?.serialNumber || '',
    problemDesc: editing?.problemDesc || '',
    accessories: editing?.accessories || '',
    serviceType: editing?.serviceType || 'InShop',
    priority: editing?.priority || 'Low',
    estimatedAmount: Number(editing?.estimatedAmount ?? 0),
    advanceAmount: Number(editing?.advanceAmount ?? 0),
    advanceMode: editing?.advanceMode || 'Cash',
    // v4.0: structured engineerId (linked to Engineers sheet) for financial
    // tracking. Keep `assignedEngineer` for backward compat (free-text name).
    engineerId: editing?.engineerId || '',
    assignedEngineer: editing?.assignedEngineer || '',
    notes: editing?.notes || '',
  })
  const [saving, setSaving] = useState(false)

  // v4.0: Load engineers list so the New Job dialog can offer a structured
  // engineer picker. Falls back to the free-text field if no engineers yet.
  const { data: engineers } = useFetch<any[]>('/api/engineers', undefined)
  const activeEngineers = useMemo(() => (engineers || []).filter((e) => e.active !== false && e.active !== 'false'), [engineers])

  const submit = async () => {
    if (!form.customerName || !form.customerMobile || !form.problemDesc) {
      toast({ title: 'Customer name, mobile, and problem required', variant: 'destructive' })
      return
    }
    setSaving(true)
    try {
      if (editing) {
        await apiPut(`/api/jobs/${editing.id}`, { action: 'update', ...form })
        toast({ title: 'Job updated ✓' })
      } else {
        await apiPost('/api/jobs', form)
        toast({ title: 'Job created ✓' })
      }
      // Invalidate jobs list to force fresh fetch from server
      invalidate('/api/jobs')
      onSaved()
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto bg-white">
        <DialogHeader><DialogTitle className="flex items-center gap-2 text-slate-900"><Wrench className="w-5 h-5 text-blue-600" />{editing ? 'Edit Job' : 'New Service Job'}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <div><Label className="text-xs font-semibold text-slate-700">Customer Name *</Label><Input value={form.customerName} onChange={(e) => setForm({ ...form, customerName: e.target.value })} placeholder="Enter name" className="h-10 bg-white mt-1" /></div>
            <div><Label className="text-xs font-semibold text-slate-700">Mobile *</Label><Input value={form.customerMobile} onChange={(e) => setForm({ ...form, customerMobile: e.target.value })} placeholder="10-digit" className="h-10 bg-white mt-1" inputMode="tel" /></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label className="text-xs font-semibold text-slate-700">Device Type *</Label><Select value={form.deviceType} onValueChange={(v) => setForm({ ...form, deviceType: v })}><SelectTrigger className="h-10 bg-white mt-1"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="Laptop">💻 Laptop</SelectItem><SelectItem value="Desktop">🖥️ Desktop</SelectItem><SelectItem value="Printer">🖨️ Printer</SelectItem><SelectItem value="Monitor">🖵 Monitor</SelectItem><SelectItem value="UPS">🔋 UPS</SelectItem><SelectItem value="Scanner">📠 Scanner</SelectItem><SelectItem value="Other">📱 Other</SelectItem></SelectContent></Select></div>
            <div><Label className="text-xs font-semibold text-slate-700">Brand / Model</Label><Input value={form.brandModel} onChange={(e) => setForm({ ...form, brandModel: e.target.value })} placeholder="e.g., HP Pavilion" className="h-10 bg-white mt-1" /></div>
          </div>
          <div><Label className="text-xs font-semibold text-slate-700">Serial Number</Label><Input value={form.serialNumber} onChange={(e) => setForm({ ...form, serialNumber: e.target.value })} placeholder="Device serial" className="h-10 bg-white mt-1" /></div>
          <div><Label className="text-xs font-semibold text-slate-700">Service Type</Label><div className="flex gap-2 mt-1"><button type="button" onClick={() => setForm({ ...form, serviceType: 'InShop' })} className={`flex-1 p-2.5 border-2 rounded-xl text-sm font-semibold transition ${form.serviceType === 'InShop' ? 'border-blue-500 bg-blue-50 text-blue-700' : 'border-slate-200 bg-white text-slate-600 hover:border-blue-300'}`}>🏪 In-Shop</button><button type="button" onClick={() => setForm({ ...form, serviceType: 'Onsite' })} className={`flex-1 p-2.5 border-2 rounded-xl text-sm font-semibold transition ${form.serviceType === 'Onsite' ? 'border-green-500 bg-green-50 text-green-700' : 'border-slate-200 bg-white text-slate-600 hover:border-green-300'}`}>🚗 Onsite</button></div></div>
          <div><Label className="text-xs font-semibold text-slate-700">Priority</Label><div className="flex gap-2 mt-1">{(['Low', 'Medium', 'High'] as const).map((p) => { const colors: any = { Low: 'border-green-500 bg-green-50 text-green-700', Medium: 'border-amber-500 bg-amber-50 text-amber-700', High: 'border-red-500 bg-red-50 text-red-700' }; const isSel = form.priority === p; return <button key={p} type="button" onClick={() => setForm({ ...form, priority: p })} className={`flex-1 p-2.5 border-2 rounded-xl text-sm font-semibold transition ${isSel ? colors[p] : 'border-slate-200 bg-white text-slate-600'}`}>{p === 'Low' ? '🟢' : p === 'Medium' ? '🟡' : '🔴'} {p}</button> })}</div></div>
          <div><Label className="text-xs font-semibold text-slate-700">Problem Description *</Label><Textarea value={form.problemDesc} onChange={(e) => setForm({ ...form, problemDesc: e.target.value })} placeholder="Describe the issue..." rows={3} className="bg-white mt-1" /></div>
          <div><Label className="text-xs font-semibold text-slate-700">Accessories Received</Label><Input value={form.accessories} onChange={(e) => setForm({ ...form, accessories: e.target.value })} placeholder="Charger, Battery, Mouse" className="h-10 bg-white mt-1" /></div>
          <div className="grid grid-cols-3 gap-3">
            <div><Label className="text-xs font-semibold text-slate-700">Estimated</Label><Input type="number" placeholder="0" value={form.estimatedAmount || ''} onChange={(e) => setForm({ ...form, estimatedAmount: Number(e.target.value) })} className="h-10 bg-white mt-1" /></div>
            <div><Label className="text-xs font-semibold text-slate-700">Advance</Label><Input type="number" placeholder="0" value={form.advanceAmount || ''} onChange={(e) => setForm({ ...form, advanceAmount: Number(e.target.value) })} className="h-10 bg-white mt-1" /></div>
            <div><Label className="text-xs font-semibold text-slate-700">Mode</Label><Select value={form.advanceMode} onValueChange={(v) => setForm({ ...form, advanceMode: v })}><SelectTrigger className="h-10 bg-white mt-1"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="Cash">Cash</SelectItem><SelectItem value="UPI">UPI</SelectItem></SelectContent></Select></div>
          </div>
          <div>
            <Label className="text-xs font-semibold text-slate-700">Assigned Engineer</Label>
            {activeEngineers.length > 0 ? (
              <Select
                value={form.engineerId || 'none'}
                onValueChange={(v) => {
                  const engineerId = v === 'none' ? '' : v
                  const picked = activeEngineers.find((e) => e.id === engineerId)
                  setForm({
                    ...form,
                    engineerId,
                    // Also set the legacy assignedEngineer name field so existing
                    // reports / lists that use it keep working.
                    assignedEngineer: picked?.name || form.assignedEngineer,
                  })
                }}
              >
                <SelectTrigger className="h-10 bg-white mt-1">
                  <SelectValue placeholder="Select engineer..." />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">— Unassigned —</SelectItem>
                  {activeEngineers.map((e) => (
                    <SelectItem key={e.id} value={e.id}>
                      {e.name}{e.specialization ? ` · ${e.specialization}` : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                value={form.assignedEngineer}
                onChange={(e) => setForm({ ...form, assignedEngineer: e.target.value, engineerId: '' })}
                placeholder="Engineer name (add engineers in the Engineers tab for tracking)"
                className="h-10 bg-white mt-1"
              />
            )}
          </div>
        </div>
        <DialogFooter className="mt-4"><Button variant="outline" onClick={() => onOpenChange(false)} className="bg-white">Cancel</Button><Button onClick={submit} disabled={saving} className="bg-blue-600 hover:bg-blue-700 text-white">{saving ? <><RefreshCw className="w-4 h-4 mr-1 animate-spin" /> Saving...</> : editing ? 'Update Job' : 'Create Job'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function JobDetailDialog({ job, onClose, onUpdated, onOpenInvoice, onOpenWhatsApp, onEditInfo, openPreview }: { job: any, onClose: () => void, onUpdated: () => void, onOpenInvoice: (id: string) => void, onOpenWhatsApp: (id: string) => void, onEditInfo: (j: any) => void, openPreview: (id: string, docType?: 'invoice' | 'quotation' | 'service', title?: string) => void }) {
  const { toast } = useToast()
  const [partsUsed, setPartsUsed] = useState<any[]>(safeJsonParse<any[]>(job?.partsUsedJson || job?.partsUsed, []))
  const [finalAmount, setFinalAmount] = useState(Number(job?.finalAmount) || 0)
  const [serviceCharge, setServiceCharge] = useState(Number(job?.serviceCharge) || 0)
  const [paymentMode, setPaymentMode] = useState(job?.paymentMode || 'Cash')
  const [stockSearch, setStockSearch] = useState('')
  const [debouncedStockSearch, setDebouncedStockSearch] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setDebouncedStockSearch(stockSearch), 250)
    return () => clearTimeout(t)
  }, [stockSearch])
  const [showStock, setShowStock] = useState(false)
  const [newPart, setNewPart] = useState({ name: '', costPrice: 0, sellPrice: 0, qty: 1, itemId: '', sku: '', warranty: 'No Warranty' })
  const [quickPayAmount, setQuickPayAmount] = useState('')
  const [quickPayMode, setQuickPayMode] = useState<'Cash' | 'UPI'>('Cash')
  const [saving, setSaving] = useState(false)
  const [deductStock, setDeductStock] = useState(true)
  const [showReturnDialog, setShowReturnDialog] = useState(false)
  const [returnReason, setReturnReason] = useState('')
  const [jobPhotos, setJobPhotos] = useState<any[]>(() => safeJsonParse<any[]>(job?.photosJson, []))
  const [uploadingPhotos, setUploadingPhotos] = useState(false)
  const [editingPartIndex, setEditingPartIndex] = useState<number | null>(null)
  const [editPartForm, setEditPartForm] = useState({ name: '', qty: 1, costPrice: 0, sellPrice: 0 })
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null)
  const [editPaymentForm, setEditPaymentForm] = useState({ amount: '', mode: 'Cash' })
  const [jobPayments, setJobPayments] = useState<any[]>([])

  // Fetch payments for this job from service-payments
  useEffect(() => {
    if (!job?.id) return
    fetch('/api/service-payments?limit=200')
      .then(r => r.ok ? r.json() : { payments: [] })
      .then(data => {
        const pays = (data.payments || []).filter((p: any) => String(p.jobId) === String(job.jobId || job.id))
        setJobPayments(pays)
      })
      .catch(() => setJobPayments([]))
  }, [job?.id, job?.jobId])

  const refreshPhotos = useCallback(async () => {
    try {
      const res = await fetch(`/api/job-photos?jobId=${encodeURIComponent(job.id)}`)
      const data = await res.json().catch(() => ({ photos: [] }))
      if (res.ok) setJobPhotos(data.photos || [])
    } catch {
      // ignore
    }
  }, [job.id])

  useEffect(() => {
    setJobPhotos(safeJsonParse<any[]>(job?.photosJson, []))
  }, [job.id, job.photosJson])

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files
    if (!files || files.length === 0) return
    setUploadingPhotos(true)
    try {
      const uploaded: any[] = []
      for (const file of Array.from(files)) {
        const compressed = await compressImage(file)
        const blob = await (await fetch(compressed)).blob()
        const fileObj = new File([blob], file.name, { type: 'image/jpeg' })
        const result = await uploadJobPhoto(fileObj, job.id, 'other')
        uploaded.push({
          id: result.path,
          url: result.downloadURL,
          type: 'other',
          caption: '',
          uploadedAt: new Date().toISOString(),
        })
      }
      const updated = [...jobPhotos, ...uploaded]
      setJobPhotos(updated)
      await fetch('/api/job-photos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, photos: updated }),
      })
      toast({ title: `${uploaded.length} photo(s) uploaded` })
    } catch (err: any) {
      toast({ title: 'Upload failed', description: err?.message, variant: 'destructive' })
    } finally {
      setUploadingPhotos(false)
      e.target.value = ''
    }
  }

  const handleDeletePhoto = async (photo: any) => {
    try {
      // `photo.id` is the Storage object path returned by the upload route.
      // Download URLs percent-encode the slashes (`jobs%2F...`), so extracting
      // the path from the URL never matched before — use the stored id first.
      let path = typeof photo.id === 'string' && photo.id.startsWith('jobs/') ? photo.id : ''
      if (!path && photo.url?.startsWith('http')) {
        try {
          const decoded = decodeURIComponent(new URL(photo.url).pathname)
          const match = decoded.match(/\/o\/(jobs\/.+)$/)
          if (match) path = match[1]
        } catch {
          // ignore malformed URLs
        }
      }
      if (path) await deleteJobPhoto(path)
      const updated = jobPhotos.filter((p) => p.id !== photo.id)
      setJobPhotos(updated)
      await fetch('/api/job-photos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: job.id, photos: updated }),
      })
      toast({ title: 'Photo removed' })
    } catch (err: any) {
      toast({ title: 'Delete failed', description: err?.message, variant: 'destructive' })
    }
  }

  // Full catalogue, fetched once from the same URL every other panel uses so
  // it comes straight from cache. Filtering is local and shows EVERY match —
  // this list used to be capped at 10 rows (15 when searching), which made
  // most of the stock look missing when picking parts for a job.
  const { data: stockItemsRaw } = useFetch<any[]>('/api/items', undefined)
  const stockItems = useMemo(() => asArray<any>(stockItemsRaw), [stockItemsRaw])

  const filteredStock = useMemo(() => {
    const q = debouncedStockSearch.trim().toLowerCase()
    if (!q) return stockItems
    return stockItems.filter((it: any) =>
      String(it.name || '').toLowerCase().includes(q) ||
      String(it.sku || '').toLowerCase().includes(q) ||
      String(it.category || '').toLowerCase().includes(q) ||
      String(it.brand || '').toLowerCase().includes(q) ||
      String(it.hsnCode || '').toLowerCase().includes(q)
    )
  }, [stockItems, debouncedStockSearch])

  const partsTotalCost = partsUsed.reduce((s, p) => s + (Number(p.costPrice) || 0) * (Number(p.qty) || 1), 0)
  const partsTotalSell = partsUsed.reduce((s, p) => s + (Number(p.sellPrice) || 0) * (Number(p.qty) || 1), 0)
  const partsProfit = partsTotalSell - partsTotalCost

  const handleSaveJobChanges = async () => {
    setSaving(true)
    try {
      const calculatedFinal = serviceCharge > 0 ? (serviceCharge + partsTotalSell) : (finalAmount > 0 ? finalAmount : partsTotalSell)
      await apiPut(`/api/jobs/${job.id}`, {
        action: 'update',
        partsUsed,
        serviceCharge,
        finalAmount: calculatedFinal,
      })
      toast({ title: 'Job saved ✓', description: `Parts & charges saved for ${job.jobId}` })
      invalidate('/api/jobs')
      onUpdated()
    } catch (e: any) {
      toast({ title: 'Error saving job', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const handleAddPart = () => {
    if (!newPart.name) {
      toast({ title: 'Enter part name', variant: 'destructive' })
      return
    }
    setPartsUsed([...partsUsed, { ...newPart }])
    setNewPart({ name: '', costPrice: 0, sellPrice: 0, qty: 1, itemId: '', sku: '', warranty: 'No Warranty' })
    setStockSearch('')
    setShowStock(false)
    toast({ title: 'Part added', description: `${newPart.name} x${newPart.qty} (${newPart.warranty})` })
  }

  const handleSelectStock = (item: any) => {
    const itemWarranty = item.warrantyDays ? `${item.warrantyDays} Days` : (item.warranty || 'Testing Warranty')
    setNewPart({
      name: String(item.name || ''),
      costPrice: Number(item.costPrice) || 0,
      sellPrice: Number(item.sellingPrice) || 0,
      qty: 1,
      itemId: String(item.id || ''),
      sku: String(item.sku || ''),
      warranty: itemWarranty,
    })
    setShowStock(false)
    setStockSearch('')
    toast({ title: `Selected from stock: ${item.name}`, description: `Stock: ${item.quantity} ${item.unit || 'pcs'} | Warranty: ${itemWarranty}` })
  }

  const handleRemovePart = (i: number) => {
    setPartsUsed(partsUsed.filter((_, idx) => idx !== i))
  }

  const handleEditPart = (i: number) => {
    const p = partsUsed[i]
    setEditingPartIndex(i)
    setEditPartForm({
      name: p?.name || '',
      qty: Number(p?.qty) || 1,
      costPrice: Number(p?.costPrice) || 0,
      sellPrice: Number(p?.sellPrice) || 0,
    })
  }

  const handleSavePartEdit = async () => {
    if (editingPartIndex === null) return
    if (!editPartForm.name.trim()) { toast({ title: 'Part name required', variant: 'destructive' }); return }
    setSaving(true)
    try {
      const res: any = await apiPut(`/api/jobs/${job.id}`, {
        action: 'updatePart',
        index: editingPartIndex,
        name: editPartForm.name,
        qty: editPartForm.qty,
        costPrice: editPartForm.costPrice,
        sellPrice: editPartForm.sellPrice,
      })
      toast({ title: 'Part updated ✓' })
      setEditingPartIndex(null)
      // Sync local parts from the server and refresh the list in the
      // background — but do NOT call onUpdated() here: that closes this
      // dialog, silently dropping any locally-added parts not yet saved
      // via "Save Parts & Charges".
      if (Array.isArray(res?.partsUsed)) setPartsUsed(res.partsUsed)
      invalidate('/api/jobs')
    } catch (e: any) {
      toast({ title: 'Error updating part', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const handleDeletePayment = async (paymentId: string) => {
    if (!confirm('Delete this payment record? This will recalculate the balance.')) return
    setSaving(true)
    try {
      const res: any = await apiPut(`/api/jobs/${job.id}`, { action: 'deletePayment', paymentId })
      toast({ title: 'Payment deleted ✓', description: res?.balanceDue ? `Balance: Rs.${res.balanceDue}` : undefined })
      setEditingPaymentId(null)
      // Refresh the payment list in place — onUpdated() would close this
      // dialog and silently drop unsaved local parts.
      fetch('/api/service-payments?limit=200')
        .then(r => r.ok ? r.json() : { payments: [] })
        .then(data => setJobPayments((data.payments || []).filter((p: any) => String(p.jobId) === String(job.jobId || job.id))))
        .catch(() => {})
      invalidate('/api/jobs')
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const handleEditPayment = async (paymentId: string) => {
    if (!editPaymentForm.amount || Number(editPaymentForm.amount) <= 0) {
      toast({ title: 'Enter valid amount', variant: 'destructive' })
      return
    }
    setSaving(true)
    try {
      const res: any = await apiPut(`/api/jobs/${job.id}`, {
        action: 'editPayment',
        paymentId,
        amount: Number(editPaymentForm.amount),
        mode: editPaymentForm.mode,
      })
      toast({ title: 'Payment updated ✓', description: `New balance: Rs.${res?.balanceDue ?? ''}` })
      setEditingPaymentId(null)
      // Refresh in place — onUpdated() would close this dialog and drop
      // unsaved local parts.
      fetch('/api/service-payments?limit=200')
        .then(r => r.ok ? r.json() : { payments: [] })
        .then(data => setJobPayments((data.payments || []).filter((p: any) => String(p.jobId) === String(job.jobId || job.id))))
        .catch(() => {})
      invalidate('/api/jobs')
    } catch (e: any) {
      toast({ title: 'Error updating payment', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const handleQuickPayment = async () => {
    const amt = Number(quickPayAmount) || 0
    if (!amt || amt <= 0) {
      toast({ title: 'Enter valid amount', variant: 'destructive' })
      return
    }
    setSaving(true)
    try {
      await apiPut(`/api/jobs/${job.id}`, { action: 'recordPayment', amount: amt, mode: quickPayMode })
      toast({ title: 'Payment recorded ✓', description: `Rs.${amt} via ${quickPayMode}` })
      setQuickPayAmount('')
      // Refresh the payment list in place instead of onUpdated(): the dialog
      // must stay open so locally-added (unsaved) parts are not dropped.
      fetch('/api/service-payments?limit=200')
        .then(r => r.ok ? r.json() : { payments: [] })
        .then(data => setJobPayments((data.payments || []).filter((p: any) => String(p.jobId) === String(job.jobId || job.id))))
        .catch(() => {})
      invalidate('/api/jobs')
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  // v4.0 UNIFIED ADVANCE BUTTON — one click moves the job to its next logical
  // state. Picks the correct API action based on where in the workflow the
  // job currently sits:
  //   Pending          → updateStatus → Device Received
  //   Device Received   → updateStatus → In Progress
  //   In Progress       → complete     → Completed  (needs parts + service charge)
  //   Completed         → deliver      → Delivered  (needs balance cleared)
  //   Delivered         → no-op (button hidden)
  //
  // This removes the previous confusion where the user had to use three
  // separate buttons (Update Status, Complete Job, Delivered) that all
  // changed the same status field, and the "Update Status" dropdown let
  // them jump to ANY status out of order.
  const handleAdvanceStatus = async () => {
    const currentStatus = String(job?.status || 'Pending') as JobStatus
    const nextStatus = STATUS_NEXT_TARGET[currentStatus]
    const action = STATUS_NEXT_ACTION[currentStatus]
    if (!nextStatus || action === 'none') return

    // Pre-flight checks for the "complete" transition.
    if (action === 'complete') {
      const calculatedTotal = serviceCharge > 0 ? (serviceCharge + partsTotalSell) : (finalAmount > 0 ? finalAmount : partsTotalSell)
      if (calculatedTotal <= 0) {
        toast({
          title: 'Cannot complete job yet',
          description: 'Set a service charge or add parts with sell price first.',
          variant: 'destructive',
        })
        return
      }
    }

    // Pre-flight check for the "deliver" transition.
    if (action === 'deliver') {
      if (jobBalance(job) > 0) {
        const ok = confirm(`Balance due is Rs.${jobBalance(job)}. Mark as Delivered anyway? (Customer will still owe this amount.)`)
        if (!ok) return
      } else {
        if (!confirm('Mark as Delivered?')) return
      }
    }

    setSaving(true)
    try {
      if (action === 'complete') {
        const calculatedTotal = serviceCharge > 0 ? (serviceCharge + partsTotalSell) : (finalAmount > 0 ? finalAmount : partsTotalSell)
        await apiPut(`/api/jobs/${job.id}`, {
          action: 'complete',
          partsUsed,
          finalAmount: calculatedTotal,
          serviceCharge,
          paymentMode,
          deductStock,
        })
        toast({ title: 'Repair completed ✓', description: 'Status → Completed. Profit calculated & stock updated.' })
      } else if (action === 'deliver') {
        await apiPut(`/api/jobs/${job.id}`, { action: 'deliver' })
        toast({ title: 'Job delivered ✓', description: 'Device handed to customer. Job is now closed.' })
      } else {
        // updateStatus — for Pending → Device Received and Device Received → In Progress
        await apiPut(`/api/jobs/${job.id}`, { action: 'updateStatus', status: nextStatus })
        toast({ title: 'Status updated ✓', description: `${job.jobId}: ${currentStatus} → ${nextStatus}` })
      }
      invalidate('/api/jobs')
      onUpdated()
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const handleReturnUnrepaired = async () => {
    if (!returnReason.trim()) {
      toast({ title: 'Please enter a reason', description: 'E.g., Customer refused due to high cost, Customer changed mind, etc.', variant: 'destructive' })
      return
    }
    setSaving(true)
    try {
      await apiPut(`/api/jobs/${job.id}`, {
        action: 'returnUnrepaired',
        reason: returnReason.trim(),
      })
      toast({ title: 'Device returned ✓', description: 'Service not done — device returned to customer.' })
      invalidate('/api/jobs')
      setShowReturnDialog(false)
      onUpdated()
    } catch (e: any) {
      toast({ title: 'Error', description: e.message, variant: 'destructive' })
    } finally { setSaving(false) }
  }

  const Icon = DEVICE_ICONS[job.deviceType] || Smartphone

  return (
    <Dialog open={!!job} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="sm:max-w-3xl max-h-[90vh] overflow-y-auto bg-white">
        <DialogHeader><DialogTitle className="flex items-center gap-2 flex-wrap text-slate-900"><Icon className="w-5 h-5 text-blue-600" /><span className="font-mono text-sm">{job.jobId}</span><Badge variant="outline" className={`${STATUS_COLORS[job.status] || ''} text-[10px] font-semibold`}>{job.status}</Badge>{job.priority && <Badge variant="outline" className={`${PRIORITY_BADGE[job.priority] || ''} text-[9px] font-semibold`}>{job.priority}</Badge>}<span className="text-[10px] px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200 rounded-full">v4.0 Workflow</span></DialogTitle></DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div className="bg-slate-50 p-3 rounded-xl border"><p className="text-xs font-semibold text-slate-500 mb-1">Customer</p><p className="font-semibold text-slate-900">{job.customerName}</p><p className="text-xs text-slate-600">{job.customerMobile}</p></div>
            <div className="bg-slate-50 p-3 rounded-xl border"><p className="text-xs font-semibold text-slate-500 mb-1">Device</p><p className="font-semibold text-slate-900">{job.deviceType}</p><p className="text-xs text-slate-600">{job.brandModel}</p>{job.serialNumber && <p className="text-[10px] text-slate-500">S/N: {job.serialNumber}</p>}</div>
          </div>

          <div className="bg-amber-50 border border-amber-200 p-3 rounded-xl"><p className="text-xs font-bold text-amber-800 mb-1">Problem</p><p className="text-sm font-medium text-slate-900">{job.problemDesc}</p>{job.accessories && <p className="text-xs text-slate-600 mt-1">Accessories: {job.accessories}</p>}</div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <div className="bg-slate-50 border rounded-xl p-3"><p className="text-[10px] uppercase font-bold text-slate-500">Total</p><p className="text-sm font-black text-slate-900">{formatCurrency(jobTotal(job))}</p></div>
            <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3"><p className="text-[10px] uppercase font-bold text-emerald-700">Paid</p><p className="text-sm font-black text-emerald-700">{formatCurrency(jobPaidTotal(job))}</p></div>
            <div className="bg-orange-50 border border-orange-200 rounded-xl p-3"><p className="text-[10px] uppercase font-bold text-orange-700">Balance</p><p className="text-sm font-black text-orange-700">{formatCurrency(jobBalance(job))}</p></div>
            <div className="bg-blue-50 border border-blue-200 rounded-xl p-3"><p className="text-[10px] uppercase font-bold text-blue-700">Opened</p><p className="text-sm font-black text-blue-700">{formatDateTime(job.createdAt)}</p></div>
          </div>

          {job.trackUrl && (
            <div className="bg-blue-50 border border-blue-200 p-3 rounded-xl">
              <p className="text-xs font-bold text-blue-800 mb-1 flex items-center gap-1"><ExternalLink className="w-3 h-3" /> Customer Tracking Link</p>
              <div className="flex items-center gap-2 mt-2">
                <code className="flex-1 text-xs bg-white px-2 py-2 rounded-lg border truncate font-mono">{typeof window !== 'undefined' ? window.location.origin + job.trackUrl : job.trackUrl}</code>
                <Button size="sm" variant="outline" className="h-9 px-3 bg-white flex-shrink-0" onClick={() => { const url = (typeof window !== 'undefined' ? window.location.origin : '') + job.trackUrl; navigator.clipboard.writeText(url); toast({ title: 'Link copied ✓' }) }}><Copy className="w-3.5 h-3.5" /></Button>
                <a href={`https://wa.me/${String(job.customerMobile || '').replace(/\D/g, '').length === 10 ? '91' : ''}${String(job.customerMobile || '').replace(/\D/g, '')}?text=${encodeURIComponent(`Track repair: ${(typeof window !== 'undefined' ? window.location.origin : '') + job.trackUrl}`)}`} target="_blank" rel="noreferrer" className="flex items-center gap-1 px-3 py-2 bg-green-600 hover:bg-green-700 text-white rounded-lg text-xs font-semibold flex-shrink-0"><Send className="w-3 h-3" /> WhatsApp</a>
              </div>
            </div>
          )}

          {/* v4.0 — STATUS WORKFLOW STEPPER.
              One visual progress bar showing all 5 stages, with the current
              stage highlighted. Below it: ONE primary "advance to next state"
              button (or a "Job closed" badge if Delivered). The old UI had a
              free-form dropdown that let users jump statuses out of order, plus
              a separate "Delivered" button — both caused confusion. */}
          <div className="border-2 border-slate-200 rounded-xl p-3 bg-gradient-to-br from-slate-50 to-white">
            <div className="flex items-center justify-between mb-3">
              <Label className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <ClipboardList className="w-4 h-4 text-blue-600" />
                Repair Workflow
              </Label>
              <Badge variant="outline" className={`${STATUS_COLORS[job.status] || ''} text-[10px] font-semibold`}>
                {job.status}
              </Badge>
            </div>

            {/* Stepper — 5 nodes connected by a progress line */}
            <div className="flex items-center justify-between mb-3 px-1">
              {STATUS_STEPS.map((step, idx) => {
                const StepIcon = STATUS_STEP_ICON[step]
                const currentIdx = STATUS_STEP_INDEX[(job.status as JobStatus) || 'Pending'] ?? 0
                const isDone = idx < currentIdx
                const isActive = idx === currentIdx
                const isFuture = idx > currentIdx
                return (
                  <div key={step} className="flex-1 flex flex-col items-center relative">
                    {/* connecting line — except before the first step */}
                    {idx > 0 && (
                      <div
                        className={`absolute top-3.5 right-1/2 h-0.5 w-full ${isDone ? 'bg-emerald-400' : 'bg-slate-200'}`}
                        aria-hidden
                      />
                    )}
                    <div
                      className={`relative z-10 w-7 h-7 rounded-full flex items-center justify-center border-2 mb-1 ${
                        isDone
                          ? 'bg-emerald-500 border-emerald-500 text-white'
                          : isActive
                            ? 'bg-blue-500 border-blue-500 text-white animate-pulse'
                            : 'bg-white border-slate-200 text-slate-300'
                      }`}
                    >
                      {isDone ? <CheckCircle2 className="w-4 h-4" /> : <StepIcon className="w-3.5 h-3.5" />}
                    </div>
                    <p className={`text-[9px] sm:text-[10px] text-center leading-tight font-semibold ${
                      isDone ? 'text-emerald-700' : isActive ? 'text-blue-700' : 'text-slate-400'
                    }`}>
                      {step === 'Device Received' ? 'Received' : step === 'In Progress' ? 'Progress' : step}
                    </p>
                  </div>
                )
              })}
            </div>

            {/* Primary action button — moves to next state with one click */}
            {!isClosedJob(job) ? (
              <div className="space-y-2">
                <Button
                  onClick={handleAdvanceStatus}
                  disabled={saving}
                  className="w-full h-11 font-bold text-sm"
                  style={{
                    backgroundColor: job.status === 'In Progress' ? '#10b981' : job.status === 'Completed' ? '#7c3aed' : '#2563eb',
                  }}
                >
                  {saving ? (
                    <><RefreshCw className="w-4 h-4 mr-2 animate-spin" /> Processing...</>
                  ) : (
                    <>
                      {job.status === 'Pending' && <><Package className="w-4 h-4 mr-2" /> {STATUS_NEXT_LABEL[job.status as JobStatus]}</>}
                      {job.status === 'Device Received' && <><RefreshCw className="w-4 h-4 mr-2" /> {STATUS_NEXT_LABEL[job.status as JobStatus]}</>}
                      {job.status === 'In Progress' && <><CheckCircle2 className="w-4 h-4 mr-2" /> {STATUS_NEXT_LABEL[job.status as JobStatus]}</>}
                      {job.status === 'Completed' && <><Package className="w-4 h-4 mr-2" /> {STATUS_NEXT_LABEL[job.status as JobStatus]}</>}
                    </>
                  )}
                </Button>

                {/* Not Repaired — Return to Customer button */}
                {!showReturnDialog ? (
                  <Button
                    variant="outline"
                    onClick={() => setShowReturnDialog(true)}
                    disabled={saving}
                    className="w-full h-10 font-semibold text-sm bg-red-50 hover:bg-red-100 text-red-700 border-2 border-red-200 hover:border-red-300"
                  >
                    <Undo2 className="w-4 h-4 mr-2" /> Service Not Done — Return to Customer
                  </Button>
                ) : (
                  <div className="bg-red-50 border-2 border-red-200 rounded-xl p-3 space-y-2 animate-in fade-in">
                    <div className="flex items-center gap-2 mb-1">
                      <Undo2 className="w-4 h-4 text-red-600" />
                      <Label className="text-sm font-bold text-red-800">Return Without Repair</Label>
                    </div>
                    <p className="text-[11px] text-red-700">Customer ne service refuse ki hai. Device bina repair ke wapas hoga.</p>
                    <Label className="text-[11px] font-semibold text-red-800">Reason *</Label>
                    <Select value={returnReason} onValueChange={setReturnReason}>
                      <SelectTrigger className="h-10 bg-white text-sm border-red-200">
                        <SelectValue placeholder="Select reason..." />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Customer refused - cost too high">Customer refused — Cost too high</SelectItem>
                        <SelectItem value="Customer refused - not needed">Customer refused — Not needed anymore</SelectItem>
                        <SelectItem value="Customer refused - will get it done later">Customer refused — Will get it done later</SelectItem>
                        <SelectItem value="Part not available">Part not available</SelectItem>
                        <SelectItem value="Device beyond repair">Device beyond repair</SelectItem>
                        <SelectItem value="Customer purchased new device">Customer purchased new device</SelectItem>
                        <SelectItem value="Customer not reachable">Customer not reachable</SelectItem>
                        <SelectItem value="Other reason">Other reason</SelectItem>
                      </SelectContent>
                    </Select>
                    {returnReason === 'Other reason' && (
                      <Input
                        placeholder="Enter custom reason..."
                        value=""
                        onChange={(e) => setReturnReason(e.target.value)}
                        className="h-9 text-sm bg-white border-red-200"
                      />
                    )}
                    <div className="flex gap-2 mt-2">
                      <Button
                        onClick={handleReturnUnrepaired}
                        disabled={saving || !returnReason}
                        className="flex-1 h-10 bg-red-600 hover:bg-red-700 text-white font-bold text-sm"
                      >
                        {saving ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" /> Processing...</> : <><Undo2 className="w-4 h-4 mr-2" /> Confirm Return</>}
                      </Button>
                      <Button variant="outline" onClick={() => { setShowReturnDialog(false); setReturnReason('') }} className="h-10 bg-white" disabled={saving}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            ) : job.status === 'Not Repaired - Returned' ? (
              <div className="w-full h-11 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center gap-2 text-red-700 font-bold text-sm">
                <Undo2 className="w-4 h-4" /> Service Not Done — Device Returned to Customer
              </div>
            ) : (
              <div className="w-full h-11 rounded-lg bg-purple-50 border border-purple-200 flex items-center justify-center gap-2 text-purple-700 font-bold text-sm">
                <CheckCircle2 className="w-4 h-4" /> Job Closed — Delivered to customer
              </div>
            )}

            {/* Helper text — what happens next */}
            {!isClosedJob(job) && (
              <p className="text-[10px] text-slate-500 mt-2 text-center">
                {job.status === 'Pending' && 'Device not yet received from customer.'}
                {job.status === 'Device Received' && 'Device at the shop — start the repair when ready.'}
                {job.status === 'In Progress' && 'Marks repair as done. Set service charge + parts below first.'}
                {job.status === 'Completed' && 'Repair complete — hand device to customer to close the job.'}
              </p>
            )}
          </div>

          {/* Parts Used - UPGRADED v3.0.3 with Stock */}
          <div className="border-2 border-slate-200 rounded-xl p-3 bg-white">
            <div className="flex items-center justify-between mb-3">
              <Label className="text-sm font-bold text-slate-900 flex items-center gap-2"><Boxes className="w-4 h-4 text-blue-600" />Parts Used - Stock Linked <span className="text-[10px] bg-blue-50 text-blue-700 border border-blue-200 px-2 py-0.5 rounded-full">NEW v3.0.3</span></Label>
              <div className="text-xs text-slate-600 bg-slate-50 px-2.5 py-1 rounded-full border">
                Cost: <span className="font-bold text-slate-900">Rs.{partsTotalCost}</span> · Sell: <span className="font-bold text-blue-700">Rs.{partsTotalSell}</span> · Profit: <span className="font-bold text-emerald-600">Rs.{partsProfit}</span>
              </div>
            </div>

            {partsUsed.length > 0 && (
              <div className="space-y-2 mb-3 max-h-40 overflow-y-auto">
                {partsUsed.map((p, i) => (
                  <div key={i} className="flex items-center gap-2 text-xs bg-slate-50 p-2.5 rounded-xl border hover:bg-slate-100 transition-colors">
                    <div className="w-8 h-8 rounded-lg bg-blue-100 flex items-center justify-center flex-shrink-0 border border-blue-200"><ShoppingCart className="w-4 h-4 text-blue-600" /></div>
                    <div className="flex-1 min-w-0">
                      {editingPartIndex === i ? (
                        <div className="grid grid-cols-12 gap-1">
                          <Input value={editPartForm.name} onChange={(e) => setEditPartForm({ ...editPartForm, name: e.target.value })} className="h-8 text-[11px] col-span-4 bg-white" placeholder="Part name" />
                          <Input type="number" value={editPartForm.qty} onChange={(e) => setEditPartForm({ ...editPartForm, qty: Number(e.target.value) || 1 })} className="h-8 text-[11px] col-span-1 bg-white px-1 text-center" />
                          <Input type="number" value={editPartForm.costPrice || ''} onChange={(e) => setEditPartForm({ ...editPartForm, costPrice: Number(e.target.value) || 0 })} className="h-8 text-[11px] col-span-2 bg-white" placeholder="Cost" />
                          <Input type="number" value={editPartForm.sellPrice || ''} onChange={(e) => setEditPartForm({ ...editPartForm, sellPrice: Number(e.target.value) || 0 })} className="h-8 text-[11px] col-span-2 bg-white" placeholder="Sell" />
                          <div className="col-span-3 flex gap-1">
                            <Button size="sm" onClick={handleSavePartEdit} disabled={saving} className="h-8 flex-1 bg-emerald-600 text-white p-0 text-[10px]"><CheckCircle2 className="w-3.5 h-3.5" /></Button>
                            <Button size="sm" variant="outline" onClick={() => setEditingPartIndex(null)} className="h-8 w-8 p-0 bg-white"><X className="w-3.5 h-3.5" /></Button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <p className="font-semibold text-slate-900 truncate">{p.name} {p.sku ? `(${p.sku})` : ''}</p>
                          <p className="text-[10px] text-slate-500">Qty: {p.qty} | Cost: Rs.{p.costPrice} | Sell: Rs.{p.sellPrice} {p.warranty && p.warranty !== 'No Warranty' ? <span className="font-semibold text-emerald-700">| 🛡️ {p.warranty}</span> : ''} {p.itemId ? `| Stock ID: ${String(p.itemId).slice(0,6)}` : ''}</p>
                        </>
                      )}
                    </div>
                    {editingPartIndex !== i && (
                      <>
                        <div className="text-right flex-shrink-0"><p className="font-bold text-slate-900">Rs.{Number(p.sellPrice || 0) * Number(p.qty || 1)}</p><p className="text-[10px] text-emerald-600 font-semibold">+Rs.{(Number(p.sellPrice||0)-Number(p.costPrice||0))*Number(p.qty||1)} profit</p></div>
                        <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-blue-500 hover:bg-blue-50 flex-shrink-0" onClick={() => handleEditPart(i)}><Pencil className="w-3.5 h-3.5" /></Button>
                        <Button size="sm" variant="ghost" className="h-8 w-8 p-0 text-red-500 hover:bg-red-50 flex-shrink-0" onClick={() => handleRemovePart(i)}><Trash2 className="w-4 h-4" /></Button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Stock Search */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search className="w-4 h-4 absolute left-2.5 top-2.5 text-slate-400" />
                  <Input placeholder="Search stock to add (name, SKU, category)..." value={stockSearch} onChange={(e) => { setStockSearch(e.target.value); setShowStock(true) }} onFocus={() => setShowStock(true)} className="pl-9 h-10 bg-white text-sm" />
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowStock(!showStock)} className="h-10 bg-white text-xs"><Boxes className="w-4 h-4 mr-1" />{showStock ? 'Hide' : 'Stock'}</Button>
              </div>

              {showStock && (
                <div className="border border-slate-200 rounded-xl max-h-72 overflow-y-auto bg-white shadow-sm">
                  {filteredStock.length === 0 ? (
                    <div className="p-3 text-center text-xs text-slate-500">
                      {stockSearch ? `No stock matches "${stockSearch}"` : 'No stock items yet — add them in the Stock panel'}
                    </div>
                  ) : filteredStock.map((item: any) => (
                    <div key={item.id} className="flex items-center gap-2 p-2.5 hover:bg-blue-50 cursor-pointer border-b last:border-0 transition-colors" onClick={() => handleSelectStock(item)}>
                      <div className="w-10 h-10 rounded-lg bg-white border flex items-center justify-center flex-shrink-0"><Package className="w-5 h-5 text-slate-400" /></div>
                      <div className="flex-1 min-w-0">
                        <p className="text-xs font-semibold text-slate-900 truncate">{item.name}</p>
                        <p className="text-[10px] text-slate-500 truncate">{item.sku} | {item.category} | Stock: {item.quantity} {item.unit || 'pcs'} {Number(item.quantity) <= Number(item.minQuantity) ? '⚠️ LOW' : ''}</p>
                      </div>
                      <div className="text-right flex-shrink-0"><p className="text-xs font-bold text-slate-900">Rs.{item.sellingPrice}</p><p className="text-[10px] text-slate-500">Cost Rs.{item.costPrice}</p></div>
                      <Plus className="w-4 h-4 text-blue-600 flex-shrink-0" />
                    </div>
                  ))}
                  <div className="p-2 bg-slate-50 text-center sticky bottom-0"><p className="text-[10px] text-slate-500">Showing all {filteredStock.length} of {stockItems.length} stock items - Click to select</p></div>
                </div>
              )}

              <div className="grid grid-cols-12 gap-1.5 bg-slate-50 p-2.5 rounded-xl border">
                <div className="col-span-4"><Label className="text-[10px] font-semibold text-slate-600">Part Name *</Label><Input placeholder="e.g., 8GB RAM" value={newPart.name} onChange={(e) => setNewPart({ ...newPart, name: e.target.value })} className="h-9 text-xs bg-white mt-1" /></div>
                <div className="col-span-1"><Label className="text-[10px] font-semibold text-slate-600">Qty</Label><Input type="number" min={1} value={newPart.qty} onChange={(e) => setNewPart({ ...newPart, qty: Number(e.target.value) || 1 })} className="h-9 text-xs bg-white mt-1 px-1 text-center" /></div>
                <div className="col-span-2"><Label className="text-[10px] font-semibold text-slate-600">Cost</Label><Input type="number" placeholder="Cost" value={newPart.costPrice || ''} onChange={(e) => setNewPart({ ...newPart, costPrice: Number(e.target.value) })} className="h-9 text-xs bg-white mt-1" /></div>
                <div className="col-span-2"><Label className="text-[10px] font-semibold text-slate-600">Sell</Label><Input type="number" placeholder="Sell" value={newPart.sellPrice || ''} onChange={(e) => setNewPart({ ...newPart, sellPrice: Number(e.target.value) })} className="h-9 text-xs bg-white mt-1" /></div>
                <div className="col-span-2"><Label className="text-[10px] font-semibold text-slate-600">Warranty</Label><Input placeholder="No Warranty" value={newPart.warranty} onChange={(e) => setNewPart({ ...newPart, warranty: e.target.value })} className="h-9 text-xs bg-white mt-1" /></div>
                <div className="col-span-1 flex items-end"><Button size="sm" onClick={handleAddPart} className="h-9 w-full bg-blue-600 hover:bg-blue-700 text-white p-0"><Plus className="w-4 h-4" /></Button></div>
              </div>
              {newPart.itemId && <div className="text-[11px] text-blue-700 bg-blue-50 border border-blue-200 rounded-lg p-2 flex items-center gap-2"><CheckCircle2 className="w-3.5 h-3.5" />Selected from stock: <strong>{newPart.name}</strong> ({newPart.sku}) - Will deduct from stock if enabled</div>}
              <div className="flex items-center gap-2 text-[11px]"><input type="checkbox" id="deductStock" checked={deductStock} onChange={(e) => setDeductStock(e.target.checked)} className="rounded" /><label htmlFor="deductStock" className="text-slate-700">Auto-deduct from stock when job completed (recommended)</label></div>
            </div>

            <Button onClick={handleSaveJobChanges} disabled={saving} className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold h-10 mt-3 shadow-sm">
              {saving ? <><RefreshCw className="w-4 h-4 mr-2 animate-spin" /> Saving Changes...</> : <><CheckCircle2 className="w-4 h-4 mr-2" /> Save Job Parts & Charges</>}
            </Button>
          </div>

          <div className="border border-emerald-200 rounded-xl p-3 bg-emerald-50">
            <Label className="text-sm font-bold text-emerald-900 mb-2 block">Record Payment (partial)</Label>
            <div className="grid grid-cols-4 gap-2">
              <Input type="number" placeholder="Amount" value={quickPayAmount} onChange={(e) => setQuickPayAmount(e.target.value)} className="h-10 text-sm bg-white col-span-2" />
              <Select value={quickPayMode} onValueChange={(v) => setQuickPayMode(v as 'Cash' | 'UPI')}><SelectTrigger className="h-10 text-sm bg-white"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="Cash">Cash</SelectItem><SelectItem value="UPI">UPI</SelectItem></SelectContent></Select>
              <Button onClick={handleQuickPayment} disabled={saving} size="sm" className="h-10 bg-emerald-600 hover:bg-emerald-700 text-white"><IndianRupee className="w-4 h-4 mr-1" /> Pay</Button>
            </div>

            {/* Payment History with Edit/Delete */}
            {jobPayments.length > 0 && (
              <div className="mt-3 space-y-1.5">
                <p className="text-[10px] font-bold text-slate-600 uppercase">Payment History</p>
                {[...jobPayments].sort((a: any, b: any) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime()).map((p: any, idx: number) => (
                  <div key={p.id || idx} className="bg-white border border-emerald-100 rounded-lg p-2">
                    {editingPaymentId === p.id ? (
                      <div className="flex items-center gap-1.5">
                        <Input type="number" value={editPaymentForm.amount} onChange={(e) => setEditPaymentForm({ ...editPaymentForm, amount: e.target.value })} className="h-8 text-xs w-20 bg-white" />
                        <Select value={editPaymentForm.mode} onValueChange={(v) => setEditPaymentForm({ ...editPaymentForm, mode: v })}>
                          <SelectTrigger className="h-8 text-[11px] bg-white w-24"><SelectValue /></SelectTrigger>
                          <SelectContent><SelectItem value="Cash">Cash</SelectItem><SelectItem value="UPI">UPI</SelectItem><SelectItem value="Card">Card</SelectItem><SelectItem value="Bank Transfer">Bank</SelectItem></SelectContent>
                        </Select>
                        <Button size="sm" onClick={() => handleEditPayment(p.id)} disabled={saving} className="h-8 bg-emerald-600 text-white p-0 w-8"><CheckCircle2 className="w-3.5 h-3.5" /></Button>
                        <Button size="sm" variant="outline" onClick={() => setEditingPaymentId(null)} className="h-8 w-8 p-0 bg-white"><X className="w-3.5 h-3.5" /></Button>
                      </div>
                    ) : (
                      <div className="flex items-center justify-between">
                        <div>
                          <span className="font-bold text-emerald-700 text-xs">Rs.{Number(p.amount) || 0}</span>
                          <span className="text-[10px] text-slate-500 ml-1.5">{p.mode || 'Cash'} {p.type ? `· ${p.type}` : ''}</span>
                          {p.notes && <span className="text-[10px] text-slate-400 ml-1">({p.notes})</span>}
                        </div>
                        <div className="flex items-center gap-1">
                          <span className="text-[10px] text-slate-400 mr-1">{p.date ? new Date(p.date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : ''}</span>
                          <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-blue-500 hover:bg-blue-50" onClick={() => { setEditingPaymentId(p.id); setEditPaymentForm({ amount: String(p.amount || ''), mode: p.mode || 'Cash' }) }}><Pencil className="w-3 h-3" /></Button>
                          <Button size="sm" variant="ghost" className="h-7 w-7 p-0 text-red-500 hover:bg-red-50" onClick={() => handleDeletePayment(p.id)}><Trash2 className="w-3 h-3" /></Button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            <p className="text-[10px] text-emerald-700 mt-2 font-medium">Paid: {formatCurrency(Number(job.paidAmount) || 0)} · Advance: {formatCurrency(Number(job.advanceAmount) || 0)} · Balance: {formatCurrency(jobBalance(job))}</p>
          </div>

          {/* Service charge + final amount editor.
              Shown for jobs that are NOT yet Completed/Delivered so the user
              can prepare the final billing before clicking "Complete Repair".
              When the job is already Completed/Delivered the same fields are
              read-only (displayed in the totals card above). */}
          {job.status !== 'Completed' && job.status !== 'Delivered' && (
            <div className="border-2 border-blue-200 rounded-xl p-3 bg-blue-50">
              <Label className="text-sm font-bold text-blue-900 mb-2 block flex items-center gap-2">
                <IndianRupee className="w-4 h-4" />
                Service Charge & Final Amount
              </Label>
              <div className="grid grid-cols-2 gap-2">
                <div><Label className="text-[11px] font-semibold text-blue-800">Service Charge (Rs.)</Label><Input type="number" placeholder="0" value={serviceCharge || ''} onChange={(e) => setServiceCharge(Number(e.target.value))} className="h-10 text-sm bg-white mt-1" /></div>
                <div><Label className="text-[11px] font-semibold text-blue-800">Final Amount = Service + Parts (Rs.)</Label><Input type="number" placeholder="0" value={finalAmount || ''} onChange={(e) => setFinalAmount(Number(e.target.value))} className="h-10 text-sm bg-white mt-1 font-bold" /></div>
              </div>
              <div className="bg-white p-2.5 rounded-xl border text-xs space-y-1 mt-2">
                <div className="flex justify-between"><span>Parts Sell Total:</span><span className="font-bold">Rs.{partsTotalSell}</span></div>
                <div className="flex justify-between"><span>Service Charge:</span><span className="font-bold">Rs.{serviceCharge}</span></div>
                <div className="flex justify-between border-t pt-1 mt-1"><span className="font-bold">Suggested Final:</span><span className="font-bold text-blue-700">Rs.{partsTotalSell + serviceCharge}</span></div>
                <Button variant="outline" size="sm" className="w-full mt-2 h-8 text-xs bg-white" onClick={() => setFinalAmount(partsTotalSell + serviceCharge)}>Use Suggested Total</Button>
              </div>
              <div className="grid grid-cols-2 gap-2 mt-2">
                <div><Label className="text-[11px] font-semibold text-blue-800">Payment Mode</Label><Select value={paymentMode} onValueChange={setPaymentMode}><SelectTrigger className="h-10 text-sm bg-white mt-1"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="Cash">Cash</SelectItem><SelectItem value="UPI">UPI</SelectItem><SelectItem value="Card">Card</SelectItem><SelectItem value="Bank Transfer">Bank Transfer</SelectItem></SelectContent></Select></div>
                <div className="flex items-end">
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-2.5 text-[11px] text-amber-800 w-full flex items-center gap-1.5 h-10"><AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" /><span>{deductStock ? 'Stock auto-deducted on complete' : 'Stock NOT deducted'}</span></div>
                </div>
              </div>
              <p className="text-[10px] text-blue-700 mt-2 font-medium flex items-center gap-1">
                <AlertTriangle className="w-3 h-3" />
                Tip: Set these values BEFORE clicking "Complete Repair" above. The advance button will use them automatically.
              </p>
            </div>
          )}

          {(job.status === 'Completed' || job.status === 'Delivered') && Number(job.serviceProfit || job.partsProfit) > 0 && (
            <div className="grid grid-cols-2 gap-2">
              <div className="bg-emerald-50 border border-emerald-200 p-3 rounded-xl text-center"><p className="text-[10px] font-semibold text-slate-600 uppercase">Service Profit</p><p className="font-bold text-emerald-700 text-lg">Rs.{job.serviceProfit || 0}</p></div>
              <div className="bg-blue-50 border border-blue-200 p-3 rounded-xl text-center"><p className="text-[10px] font-semibold text-slate-600 uppercase">Parts Profit</p><p className="font-bold text-blue-700 text-lg">Rs.{job.partsProfit || 0}</p></div>
            </div>
          )}
        </div>

        <DialogFooter className="flex gap-2 flex-wrap mt-4 items-center">
          <Button onClick={handleSaveJobChanges} disabled={saving} className="bg-blue-600 hover:bg-blue-700 text-white font-bold h-10">
            {saving ? <RefreshCw className="w-4 h-4 mr-2 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-2" />}
            Save Parts & Charges
          </Button>
          <Button variant="outline" onClick={() => onEditInfo(job)} className="bg-amber-50 hover:bg-amber-100 text-amber-700 border-amber-200 font-semibold h-10"><ClipboardList className="w-4 h-4 mr-2" /> ✏️ Edit Info</Button>
          <Button variant="outline" onClick={() => onOpenWhatsApp(job.id)} className="bg-green-50 hover:bg-green-100 text-green-700 border-green-200 font-semibold h-10"><MessageSquare className="w-4 h-4 mr-2" /> WhatsApp</Button>
          <Button variant="outline" onClick={() => onOpenInvoice(job.id)} className="bg-purple-50 hover:bg-purple-100 text-purple-700 border-purple-200 font-semibold h-10"><FileText className="w-4 h-4 mr-2" /> Professional Invoice</Button>
          <Button variant="outline" onClick={async () => {
            try {
              setSaving(true)
              const res = await apiPut(`/api/jobs/${job.id}`, { action: 'createQuotation', serviceCharge: Number(serviceCharge) || 0, estimatedAmount: Number(finalAmount) || 0, partsUsed })
              toast({ title: 'Quotation created ✓', description: res.quotationId ? 'Opening preview...' : 'Check Quotations panel' })
              if (res.quotationId) {
                // Small delay so the sheet syncs, then open quotation preview
                setTimeout(() => openPreview(res.quotationId, 'quotation', `Service Quotation ${job.jobId}`), 500)
              }
              onUpdated()
            } catch (e: any) {
              toast({ title: 'Error', description: e.message, variant: 'destructive' })
            } finally { setSaving(false) }
          }} className="bg-orange-50 hover:bg-orange-100 text-orange-700 border-orange-200 font-semibold h-10"><FileText className="w-4 h-4 mr-2" /> Service Quotation</Button>
          <Button variant="outline" onClick={onClose} className="ml-auto bg-white h-10">Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
