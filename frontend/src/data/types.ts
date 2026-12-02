/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  [field: string]: string | number | boolean
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: { action: string; source: string; match_field: string; source_status: string; message: string } | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
  /** 动作执行前记录的旧状态，供调用方提示状态已被其他页面改变。 */
  previousStatus?: string
  /** 动作执行后的当前状态。 */
  currentStatus?: string
  /** 状态冲突标记：本页看到的状态与存储里的当前状态不一致。 */
  stale?: boolean
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}

/** 一次登记请求的完整要素，用于按请求幂等续办（见 local-store 的 intake 区）。 */
export type IntakeRequest = {
  requestId: string
  module: string
  values: Record<string, string>
  createdAt: string
  finishedAt: string | null
  rowId: number | null
  regNo: string | null
}

/** 到访登记引用的点位来源：必须是已受理（成功落盘）的点位登记。 */
export type SiteRef = {
  regNo: string
  siteName: string
  region: string
}
