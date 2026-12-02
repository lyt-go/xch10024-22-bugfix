import { MODULE_BY_KEY } from '@/data/modules'
import {
  acceptedSiteRefs,
  allRows,
  commitCreate,
  findAcceptedSiteRef,
  getIntake,
  intakeStatus,
  listRows,
  resetRows,
  saveRows,
} from '@/data/local-store'
import type {
  ActionResult,
  EntryRow,
  IntakeRequest,
  ModuleMeta,
  OverviewResult,
  PageResult,
  SiteRef,
} from '@/data/types'
import { domainFor } from '@/domain'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function describeStorageError(error: unknown): string {
  if (error instanceof DOMException && (error.name === 'QuotaExceededError' || error.code === 22)) {
    return '本机存储空间不足，这次写入没有落盘'
  }
  if (error instanceof Error) return error.message
  return String(error)
}

function nextId(rows: EntryRow[]): number {
  return Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(
  key: string,
  values: Record<string, string>,
  requestId: string = newRequestId(),
): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  try {
    const { row, created } = commitCreate(
      key,
      values,
      requestId,
      nextId,
      (id, trimmed) => ({
        id,
        ...Object.fromEntries(meta.fields.map((field) => [field, trimmed[field] ?? ''])),
        status: meta.statuses[0],
        pending: true,
        abnormal: false,
      }),
    )
    if (!created) {
      const regNo = String(row['登记编号'] ?? '')
      return {
        ok: true,
        message: regNo
          ? `${meta.entity}登记编号 ${regNo} 已存在，沿用原登记结果，未重复登记`
          : `${meta.entity}已按原登记请求受理，沿用原登记结果`,
      }
    }
    return { ok: true, message: `${meta.entity}已登记` }
  } catch (error) {
    return { ok: false, message: `登记未能保存：${describeStorageError(error)}` }
  }
}

/**
 * 执行状态动作。
 * expectedStatus 是本页打开时看到的状态：与存储里的当前状态不一致时，
 * 说明已被其它页面改动，本次不写入，返回 stale 让操作者核对后再主动决定。
 */
export function runAction(
  key: string,
  id: number,
  action: string,
  expectedStatus?: string,
): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const current = rows[index]
  if (expectedStatus !== undefined && String(current.status) !== String(expectedStatus)) {
    return {
      ok: false,
      stale: true,
      previousStatus: String(current.status),
      currentStatus: String(current.status),
      message: `该${meta.entity}的状态已从「${expectedStatus}」变为「${current.status}」，请先核对当前状态，再主动决定是否${action}`,
    }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = current[hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...current,
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  const next = [...rows]
  next[index] = updated
  try {
    saveRows(key, next)
  } catch (error) {
    // 落盘失败：状态没有任何改动，返回失败，下一笔成功登记不会顺带把它写进去。
    return { ok: false, message: `${action}未能保存：${describeStorageError(error)}` }
  }
  return {
    ok: true,
    previousStatus: String(current.status),
    currentStatus: target,
    message: `${meta.entity}已${action}，当前状态「${target}」`,
  }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

/** 登记请求的查实结果：none 未见过 / pending 已受理待落盘 / accepted 已受理可续办。 */
export function lookupRegistrationRequest(
  requestId: string,
): { status: 'none' | 'pending' | 'accepted'; request?: IntakeRequest } {
  const request = getIntake(requestId)
  if (!request) return { status: 'none' }
  return { status: intakeStatus(requestId), request }
}

/** 已受理点位登记清单：到访记录只能引用这里查得到的点位。 */
export function listAcceptedSiteRefs(): SiteRef[] {
  return acceptedSiteRefs()
}

function withRegion(note: string | undefined, region: string): string {
  const tag = `区域：${region}`
  const rest = (note ?? '').trim()
  if (!rest) return tag
  if (rest.startsWith('区域：')) return rest
  return `${tag}；${rest}`
}

export type VisitResult = ActionResult & { siteRef?: SiteRef }

/**
 * 从到访记录凭点位登记编号发起到访确认：
 * 只有点位登记已受理（成功落盘）才写入，写入的是该点位实际的点位名称与区域；
 * 未受理时不动任何数据，原到访填写可继续，稍后按同一请求查实续办。
 * 同一请求重送幂等，不会多一条到访。
 */
export function createVisitBySiteRegistration(
  values: Record<string, string>,
  requestId: string = newRequestId(),
): VisitResult {
  const regNo = (values['登记编号'] ?? '').trim()
  if (!regNo) {
    return { ok: false, message: '请填写点位实际收到的登记编号' }
  }
  const ref = findAcceptedSiteRef(regNo)
  if (!ref) {
    return {
      ok: false,
      message: `登记编号 ${regNo} 的点位登记尚未受理，暂不能登记到访；原到访填写已保留，可按原登记请求查实后续办`,
    }
  }
  const visitValues: Record<string, string> = {
    ...values,
    登记编号: ref.regNo,
    点位名称: ref.siteName,
    附注: withRegion(values['附注'], ref.region),
  }
  const missing = domainFor('visit').validate(visitValues)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}`, siteRef: ref }
  }
  try {
    const { created } = commitCreate(
      'visit',
      visitValues,
      requestId,
      nextId,
      (id, trimmed) => ({
        id,
        ...Object.fromEntries(
          moduleMeta('visit').fields.map((field) => [field, trimmed[field] ?? '']),
        ),
        status: moduleMeta('visit').statuses[0],
        pending: true,
        abnormal: false,
      }),
      // 到访按请求编号幂等；同一台设备可能对同一点位多次到访，不按登记编号去重。
      false,
    )
    if (!created) {
      return { ok: true, message: '该到访登记已受理，沿用原登记结果，未重复登记', siteRef: ref }
    }
    return {
      ok: true,
      message: `到访已按点位登记 ${ref.regNo} 确认，写入点位「${ref.siteName}」、区域「${ref.region}」`,
      siteRef: ref,
    }
  } catch (error) {
    return { ok: false, message: `到访未能保存：${describeStorageError(error)}`, siteRef: ref }
  }
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
