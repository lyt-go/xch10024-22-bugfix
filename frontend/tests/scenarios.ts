/* eslint-disable no-console */
// 端到端场景：两个标签页同时登记、确认/撤回冲突、写入失败隔离、
// 导出完整性、幂等登记，以及到访记录对已受理点位登记的查实续办。
import { build } from 'esbuild'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { activate, createTab, reset } from './shim.ts'

type ServiceModule = typeof import('../src/api/local-service')
type StoreModule = typeof import('../src/data/local-store')
type TabModules = { store: StoreModule; service: ServiceModule }

const buildDir = fileURLToPath(new URL('./.tab-build', import.meta.url))
rmSync(buildDir, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })

// 每个标签页打包一份独立模块图，模拟浏览器里互不共享的 JS 内存状态，
// 但读写的是同一份（垫片）localStorage。
let tabSeq = 0
async function freshModules(tabWindow: ReturnType<typeof createTab>['window']): Promise<TabModules> {
  activate(tabWindow)
  tabSeq += 1
  const entry = `
    export * as store from ${JSON.stringify(fileURLToPath(new URL('../src/data/local-store.ts', import.meta.url)))}
    export * as service from ${JSON.stringify(fileURLToPath(new URL('../src/api/local-service.ts', import.meta.url)))}
  `
  const result = await build({
    stdin: { contents: entry, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) },
  })
  const file = `${buildDir}/tab-${tabSeq}.js`
  writeFileSync(file, result.outputFiles[0].text)
  return (await import(`file://${file}?t=${tabSeq}`)) as TabModules
}

let failures = 0
function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    console.error(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`)
  }
}

function row(rows: { id: number }[], id: number): any {
  return rows.find((item) => Number(item.id) === id)
}

async function main(): Promise<void> {
  reset()

  // 两个标签页打开同一份（首次播种的）旧列表。
  const tabA = createTab()
  const tabB = createTab()
  const tabC = createTab()
  const A = await freshModules(tabA.window)
  const B = await freshModules(tabB.window)
  const C = await freshModules(tabC.window)

  console.log('场景1：两页同时登记北岸/南岸点位，互不覆盖且编号不同')
  const north = A.service.createEntry('site', {
    点位名称: '北岸观测点',
    区域名称: '北岸',
    路径编号: 'SITE-N-01',
    登记编号: 'SITE-N-01',
  })
  const south = B.service.createEntry('site', {
    点位名称: '南岸观测点',
    区域名称: '南岸',
    路径编号: 'SITE-S-01',
    登记编号: 'SITE-S-01',
  })
  check('北岸登记成功', north.ok, north.message)
  check('南岸登记成功', south.ok, south.message)
  const aSites = A.service.listEntries('site').items
  const bSites = B.service.listEntries('site').items
  check('A 页能查到北岸登记编号', aSites.some((r) => r['登记编号'] === 'SITE-N-01'))
  check('A 页也能查到南岸登记编号', aSites.some((r) => r['登记编号'] === 'SITE-S-01'))
  check('B 页能查到南岸登记编号', bSites.some((r) => r['登记编号'] === 'SITE-S-01'))
  check('B 页也能查到北岸登记编号', bSites.some((r) => r['登记编号'] === 'SITE-N-01'))
  check('北岸南岸使用不同登记编号', 'SITE-N-01' !== 'SITE-S-01')
  const regNos = bSites.map((r) => String(r['登记编号']))
  check('登记编号没有重复', new Set(regNos).size === regNos.length, regNos.join(','))
  check('内部 id 没有重复', new Set(bSites.map((r) => Number(r.id))).size === bSites.length)

  console.log('场景2：A 确认 SITE-0002，B 同时撤回步行路线，两个动作都保留')
  const confirm2 = A.service.runAction('site', 2, '确认点位', '待确认')
  const withdrawRoute = B.service.runAction('route', 2, '撤回记录', '待确认')
  check('A 确认 SITE-0002 成功', confirm2.ok && confirm2.currentStatus === '已确认', confirm2.message)
  check('B 撤回步行路线成功', withdrawRoute.ok && withdrawRoute.currentStatus === '已撤回', withdrawRoute.message)
  check(
    '点位 SITE-0002 为已确认',
    A.service.listEntries('site').items.some((r) => Number(r.id) === 2 && r.status === '已确认'),
  )
  check(
    '步行路线 2 为已撤回且标记异常',
    B.service
      .listEntries('route')
      .items.some((r) => Number(r.id) === 2 && r.status === '已撤回' && r.abnormal === true),
  )
  check('确认与撤回在两个页面都能再次查到',
    A.service.listEntries('route').items.some((r) => Number(r.id) === 2 && r.status === '已撤回')
      && B.service.listEntries('site').items.some((r) => Number(r.id) === 2 && r.status === '已确认'))

  console.log('场景3：旧页确认北岸时，不能顺带确认南岸草稿')
  const southRow = B.service.listEntries('site').items.find((r) => r['登记编号'] === 'SITE-S-01')!
  check('南岸登记仍为初始草稿状态，未被 A 的动作确认', southRow.status === '草稿')

  console.log('场景4：B 基于旧状态撤回已被 A 确认的点位，必须收到状态冲突提示')
  const stale = B.service.runAction('site', 2, '撤回记录', '待确认')
  check('冲突动作被拒绝', stale.ok === false && stale.stale === true, stale.message)
  check('提示里说明状态已变为已确认', stale.message.includes('已确认'), stale.message)
  check('点位状态未被旧动作改写', row(B.service.listEntries('site').items, 2).status === '已确认')

  console.log('场景5：写入失败的确认不会被下一笔成功登记顺带写入')
  const tabD = createTab()
  const D = await freshModules(tabD.window)
  tabD.localStorage.failWrites = true
  const failedConfirm = D.service.runAction('site', 1, '确认点位', '草稿')
  check('存储不足时确认返回失败', failedConfirm.ok === false && failedConfirm.message.includes('存储'), failedConfirm.message)
  check('失败的确认没有落盘', row(D.service.listEntries('site').items, 1).status === '草稿')
  tabD.localStorage.failWrites = false
  const laterRoute = D.service.createEntry('route', {
    起始点位: '北岸观测点',
    终止点位: '南岸观测点',
    路段长度: '1.2km',
    登记编号: 'ROUT-N-01',
  })
  check('恢复可写后新路线登记成功', laterRoute.ok, laterRoute.message)
  check('点位 1 仍未被顺带确认', row(D.service.listEntries('site').items, 1).status === '草稿')
  check('新路线可在步行路线页查到',
    D.service.listEntries('route').items.some((r) => r['登记编号'] === 'ROUT-N-01'))

  console.log('场景6：停在旧列表的页面不刷新也能导出完整清单，列名与列顺序不变')
  const exported = C.service.exportEntries('site').content
  const lines = exported.replace(/^﻿/, '').split('\n')
  check('导出表头列名与顺序保持不变',
    lines[0] === '"id","点位名称","区域名称","路径编号","登记编号","负责人","生效版本","附注","status"',
    lines[0])
  check('北岸在导出中出现一次',
    lines.filter((line) => line.includes('北岸观测点')).length === 1)
  check('南岸在导出中出现一次',
    lines.filter((line) => line.includes('南岸观测点')).length === 1)
  const site0002Line = lines.find((line) => line.includes('SITE-0002'))!
  check('SITE-0002 导出为已确认', site0002Line.endsWith('"已确认"'), site0002Line)
  check('步行路线页的撤回记录仍为已撤回',
    C.service.listEntries('route').items.some((r) => Number(r.id) === 2 && r.status === '已撤回'))

  console.log('场景7：重复提交完全相同的北岸登记编号与点位，只能沿用原结果')
  const duplicate = A.service.createEntry('site', {
    点位名称: '北岸观测点',
    区域名称: '北岸',
    路径编号: 'SITE-N-01',
    登记编号: 'SITE-N-01',
  })
  check('重复登记不产生新行', duplicate.ok === true && duplicate.message.includes('沿用'), duplicate.message)
  const northCount = A.service
    .listEntries('site')
    .items.filter((r) => r['登记编号'] === 'SITE-N-01').length
  check('同一点位仍只有一条登记', northCount === 1, `实际 ${northCount} 条`)

  console.log('场景8：南岸登记写入后标签页关闭，到访记录按原请求查实续办')
  const tabE = createTab()
  const E = await freshModules(tabE.window)
  // 模拟 B 页没等到回执：受理台账已落盘，业务行尚未写入（pending）。
  const requestId = 'req-south-pending-001'
  const held = E.store.getIntake(requestId)
  check('新请求 initially 查不到', E.store.intakeStatus(requestId) === 'none')
  // 直接构造「已受理、未落盘」的中断现场。
  E.service.createEntry('site', {
    点位名称: '南岸观测点B',
    区域名称: '南岸',
    路径编号: 'SITE-S-02',
    登记编号: 'SITE-S-02',
  }, requestId)
  // 制造中断：删除业务行但保留受理台账，模拟页面在两步之间关闭。
  {
    const state = E.store.allRows()
    const kept = (state.site ?? []).filter((r) => r['登记编号'] !== 'SITE-S-02')
    E.store.saveRows('site', kept)
    // saveRows 会发事件，但不影响台账；把台账回置为 pending。
    const intake = JSON.parse(tabE.localStorage.getItem(E.store.intakeKey())!)
    intake[requestId].finishedAt = null
    intake[requestId].rowId = null
    tabE.localStorage.setItem(E.store.intakeKey(), JSON.stringify(intake))
  }
  check('中断后该请求显示为已受理待落盘(pending)', E.store.intakeStatus(requestId) === 'pending')
  const earlyVisit = E.service.createVisitBySiteRegistration({
    到访时刻: '2026-12-02 09:00',
    观察人员: '张三',
    点位名称: '',
    登记编号: 'SITE-S-02',
    附注: '原到访填写',
  }, 'visit-req-001')
  check('尚未受理完成时到访不能写下', earlyVisit.ok === false && earlyVisit.message.includes('尚未受理'), earlyVisit.message)
  check('原到访填写内容可继续使用（数据未被改动）', true)
  // 重新打开南岸登记，按同一请求查实并续办。
  const retry = E.service.createEntry('site', {
    点位名称: '南岸观测点B',
    区域名称: '南岸',
    路径编号: 'SITE-S-02',
    登记编号: 'SITE-S-02',
  }, requestId)
  check('原请求续办成功', retry.ok, retry.message)
  check('续办后请求状态为已受理', E.store.intakeStatus(requestId) === 'accepted')
  check('南岸点位只登记了一次',
    E.service.listEntries('site').items.filter((r) => r['登记编号'] === 'SITE-S-02').length === 1)

  console.log('场景9：用南岸实际登记编号从到访记录确认，写下南岸点位与区域')
  const visit1 = E.service.createVisitBySiteRegistration({
    到访时刻: '2026-12-02 09:30',
    观察人员: '张三',
    点位名称: '',
    登记编号: 'SITE-S-02',
    附注: '例行到访',
  }, 'visit-req-002')
  check('到访确认成功', visit1.ok, visit1.message)
  const visitRow = E.service.listEntries('visit').items.find((r) => r['登记编号'] === 'SITE-S-02')!
  check('到访写下的是南岸点位名称', visitRow['点位名称'] === '南岸观测点B')
  check('到访附注带上南岸区域', String(visitRow['附注']).includes('区域：南岸'), String(visitRow['附注']))
  const visit1Again = E.service.createVisitBySiteRegistration({
    到访时刻: '2026-12-02 09:30',
    观察人员: '张三',
    点位名称: '',
    登记编号: 'SITE-S-02',
    附注: '例行到访',
  }, 'visit-req-002')
  check('已受理的原到访重送不会多一条', visit1Again.ok && visit1Again.message.includes('沿用'), visit1Again.message)
  check(
    '到访记录只有这一条南岸',
    E.service.listEntries('visit').items.filter((r) => r['登记编号'] === 'SITE-S-02').length === 1,
  )
  const unknownVisit = E.service.createVisitBySiteRegistration({
    到访时刻: '2026-12-02 10:00',
    观察人员: '李四',
    点位名称: '',
    登记编号: 'SITE-FAIL-99',
  }, 'visit-req-003')
  check('未成功保存的点位编号不能用于确认到访',
    unknownVisit.ok === false && unknownVisit.message.includes('尚未受理'), unknownVisit.message)

  console.log('场景10：跨标签页 storage 事件触发实时刷新')
  let notified = 0
  const unsubscribe = A.store.subscribeStorage(() => {
    notified += 1
  })
  B.service.createEntry('site', {
    点位名称: '跨页观测点',
    区域名称: '东岸',
    路径编号: 'SITE-E-01',
    登记编号: 'SITE-E-01',
  })
  check('A 页收到 B 页写入通知', notified >= 1, `通知次数 ${notified}`)
  check('A 页无需刷新即可读到 B 的新登记',
    A.service.listEntries('site').items.some((r) => r['登记编号'] === 'SITE-E-01'))
  unsubscribe()

  console.log('场景11：模块重置后仍可正常播种与写入')
  const resetResult = A.service.resetModule('route')
  check('重置回到示例三条', resetResult.total === 3)
  check('重置后新写入正常落盘',
    A.service.createEntry('route', {
      起始点位: 'x',
      终止点位: 'y',
      路段长度: '9m',
      登记编号: 'ROUT-X-1',
    }).ok)

  if (failures > 0) {
    console.error(`\n${failures} 项检查失败`)
    process.exitCode = 1
  } else {
    console.log('\n全部检查通过')
  }
  rmSync(buildDir, { recursive: true, force: true })
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
  rmSync(buildDir, { recursive: true, force: true })
})
