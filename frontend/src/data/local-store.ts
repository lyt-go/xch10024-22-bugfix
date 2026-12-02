import { SEED_ROWS } from './seed'
import type { EntryRow, IntakeRequest, SiteRef } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
const STORAGE_KEY = 'field-notebook:entries'
// 登记请求受理台账：按请求编号幂等续办，关闭页面后也能查实。
const INTAKE_KEY = 'field-notebook:intake'
// 挂在业务行上的内部请求编号，不参与界面字段与导出。
const REQUEST_ID_FIELD = '__requestId'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

type StorageShape = Record<string, EntryRow[]>
type IntakeShape = Record<string, IntakeRequest>

function hasStorage(): boolean {
  return typeof window !== 'undefined' && !!window.localStorage
}

function readRaw(key: string): string | null {
  if (!hasStorage()) return null
  return window.localStorage.getItem(key)
}

function writeRaw(key: string, value: string): void {
  if (!hasStorage()) return
  // 配额不足等写入失败要抛给上层：落不了盘就不能当作成功。
  window.localStorage.setItem(key, value)
}

function readStorage(): StorageShape {
  const fallback = clone(SEED_ROWS)
  const raw = readRaw(STORAGE_KEY)
  if (!raw) {
    writeRaw(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as StorageShape
    return { ...fallback, ...parsed }
  } catch {
    writeRaw(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
}

function readIntake(): IntakeShape {
  const raw = readRaw(INTAKE_KEY)
  if (!raw) return {}
  try {
    return JSON.parse(raw) as IntakeShape
  } catch {
    return {}
  }
}

function writeIntake(intake: IntakeShape): void {
  writeRaw(INTAKE_KEY, JSON.stringify(intake))
}

// 每次落盘都自增版本号并通知本页订阅者；其它标签页由 storage 事件通知。
let version = 0
const listeners = new Set<() => void>()

function emitChange(): void {
  version += 1
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // 单个订阅者出错不影响其它页面刷新。
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY || event.key === INTAKE_KEY || event.key === null) {
      emitChange()
    }
  })
}

/** 订阅本机数据变化（含其它标签页的写入），返回退订函数。 */
export function subscribeStorage(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function storageVersion(): number {
  return version
}

/** 始终读取最新落盘内容：不保留任何标签页私有缓存，避免互相覆盖。 */
export function allRows(): StorageShape {
  return readStorage()
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

/** 整份数据一次性落盘；写入失败会抛出，调用方不得把失败当成功。 */
export function saveRows(key: string, rows: EntryRow[]): void {
  const next = { ...readStorage(), [key]: rows }
  writeRaw(STORAGE_KEY, JSON.stringify(next))
  emitChange()
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}

export function intakeKey(): string {
  return INTAKE_KEY
}

export function getIntake(requestId: string): IntakeRequest | undefined {
  return readIntake()[requestId]
}

/** 登记请求的受理状态：none 未见过 / pending 已受理未落盘完成 / accepted 已落盘可查实。 */
export function intakeStatus(requestId: string): 'none' | 'pending' | 'accepted' {
  const intake = getIntake(requestId)
  if (!intake) return 'none'
  return intake.finishedAt ? 'accepted' : 'pending'
}

/**
 * 两阶段登记：先写受理台账，再写业务数据，最后回写完成标记。
 * 任一步失败都抛出，绝不把没写进去的行当成功；同一请求重送时按台账幂等续办。
 * 返回值说明本次是否真正新写入（false 表示复用了原登记结果）。
 */
export function commitCreate(
  module: string,
  values: Record<string, string>,
  requestId: string,
  allocateId: (rows: EntryRow[]) => number,
  buildRow: (id: number, trimmed: Record<string, string>) => EntryRow,
  dedupeByRegNo = true,
): { row: EntryRow; created: boolean } {
  const trimmed: Record<string, string> = Object.fromEntries(
    Object.entries(values).map(([field, value]) => [field, value?.trim() ?? '']),
  )
  const regNo = trimmed['登记编号'] ?? ''

  // 同一登记编号已存在：只能继续使用原登记结果，不能重复登记同一个点位。
  if (dedupeByRegNo && regNo) {
    const existing = listRows(module).find((row) => String(row['登记编号'] ?? '') === regNo)
    if (existing) {
      return { row: clone(existing), created: false }
    }
  }

  const intake = readIntake()
  const held = intake[requestId]

  if (held) {
    const state = readStorage()
    const rows = state[module] ?? []
    const done = rows.find((row) => String(row[REQUEST_ID_FIELD] ?? '') === requestId)
    if (held.finishedAt && held.rowId !== null) {
      const finished = rows.find((row) => Number(row.id) === held.rowId) ?? done
      if (finished) {
        return { row: clone(finished), created: false }
      }
    }
    if (done) {
      // 业务数据已写入，只差完成标记：补齐台账后复用原结果。
      intake[requestId] = {
        ...held,
        finishedAt: new Date().toISOString(),
        rowId: Number(done.id),
        regNo: String(done['登记编号'] ?? '') || held.regNo,
      }
      writeIntake(intake)
      emitChange()
      return { row: clone(done), created: false }
    }
    // 台账已受理但业务行不存在：按同一请求继续办理。
    return finishCreate(held, trimmed, allocateId, buildRow)
  }

  const request: IntakeRequest = {
    requestId,
    module,
    values: trimmed,
    createdAt: new Date().toISOString(),
    finishedAt: null,
    rowId: null,
    regNo: regNo || null,
  }
  // 第一步：受理落盘。这一步失败则整体失败，没有任何部分写入。
  intake[requestId] = request
  writeIntake(intake)
  try {
    return finishCreate(request, trimmed, allocateId, buildRow)
  } catch (error) {
    // 业务数据没写成：保留 pending 台账，允许原请求稍后查实续办。
    emitChange()
    throw error
  }
}

function finishCreate(
  request: IntakeRequest,
  trimmed: Record<string, string>,
  allocateId: (rows: EntryRow[]) => number,
  buildRow: (id: number, trimmed: Record<string, string>) => EntryRow,
): { row: EntryRow; created: boolean } {
  const state = readStorage()
  const rows = state[request.module] ?? []
  // 编号基于最新落盘数据分配，避免两个标签页重复占用内部编号。
  const id = allocateId(rows)
  const row: EntryRow = { ...buildRow(id, trimmed), [REQUEST_ID_FIELD]: request.requestId }
  const nextRows = [...rows, row]
  // 第二步：业务数据整体落盘，失败则抛出且不改动任何内存状态。
  writeRaw(STORAGE_KEY, JSON.stringify({ ...state, [request.module]: nextRows }))

  // 第三步：回写受理完成标记。即便这一步失败，重送时也能凭请求编号补齐。
  const intake = readIntake()
  intake[request.requestId] = {
    ...request,
    values: trimmed,
    finishedAt: new Date().toISOString(),
    rowId: id,
    regNo: String(row['登记编号'] ?? '') || request.regNo,
  }
  writeIntake(intake)
  emitChange()
  return { row, created: true }
}

/** 已受理（成功落盘）的点位登记，供到访记录按登记编号核对点位与区域。 */
export function acceptedSiteRefs(): SiteRef[] {
  const intake = readIntake()
  const state = readStorage()
  const siteRows = state['site'] ?? []
  const refs: SiteRef[] = []
  for (const request of Object.values(intake)) {
    if (request.module !== 'site' || !request.finishedAt || request.rowId === null) continue
    const row = siteRows.find((item) => Number(item.id) === request.rowId)
    if (!row) continue
    const regNo = String(row['登记编号'] ?? '')
    if (!regNo) continue
    refs.push({
      regNo,
      siteName: String(row['点位名称'] ?? ''),
      region: String(row['区域名称'] ?? ''),
    })
  }
  return refs
}

export function findAcceptedSiteRef(regNo: string): SiteRef | undefined {
  const keyword = regNo.trim()
  if (!keyword) return undefined
  return acceptedSiteRefs().find((ref) => ref.regNo === keyword)
}

export { REQUEST_ID_FIELD }
