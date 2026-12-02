<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button
          v-if="meta.key === 'visit'"
          class="btn"
          data-testid="open-visit-by-site"
          type="button"
          @click="openVisitBySite"
        >
          按点位登记确认到访
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <p v-if="requestHint" class="form-hint" data-testid="create-hint">{{ requestHint }}</p>
        <div class="page-actions">
          <button class="btn" type="button" @click="closeCreate">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <div v-if="showVisitBySite" class="modal-backdrop" data-testid="visit-by-site-modal">
      <form class="modal" @submit.prevent="submitVisitBySite">
        <h3>按点位登记确认到访</h3>
        <p class="form-hint">
          填写点位实际收到的登记编号；只有该笔点位登记已受理，才会按其点位名称与区域写下到访。
        </p>
        <label class="create-field">
          <span>点位登记编号</span>
          <input v-model="visitRegNo" data-testid="visit-site-regno" required />
        </label>
        <label v-for="field in visitFields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="visitValues[field]" :data-testid="`visit-create-${field}`" :required="visitRequired.includes(field)" />
        </label>
        <p v-if="siteResolved" class="form-hint" data-testid="visit-site-resolved">
          已查实受理点位：{{ siteResolved.siteName }}（{{ siteResolved.region }}）
        </p>
        <div class="page-actions">
          <button class="btn" type="button" @click="showVisitBySite = false">取消</button>
          <button class="btn primary" data-testid="submit-visit-by-site" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认到访' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text" data-testid="error-message">{{ errorMessage }}</span>
      <span v-if="staleMessage" class="error-text warn" data-testid="stale-message">{{ staleMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import {
  createEntry,
  createVisitBySiteRegistration,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
} from '@/api/local-service'
import { subscribeStorage } from '@/data/local-store'
import type { EntryRow, SiteRef } from '@/data/types'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const staleMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
// 每次打开登记表单生成一个请求编号；提交失败后重试仍用同一编号，按请求幂等续办。
let createRequestId = ''
const requestHint = ref('')

const visitMeta = moduleMeta('visit')
const visitFields = visitMeta.fields.filter((field) => field !== '登记编号' && field !== '点位名称')
const visitRequired = ['到访时刻', '观察人员', '点位名称'].filter((field) => field !== '点位名称')
const showVisitBySite = ref(false)
const visitRegNo = ref('')
const visitValues = ref<Record<string, string>>({})
let visitRequestId = ''
const siteResolved = ref<SiteRef | null>(null)

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function newRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `req-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  // 导出前强制读取最新落盘内容：停在旧列表的标签页也能拿到完整清单，无需刷新页面。
  await reload()
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  createRequestId = newRequestId()
  requestHint.value = ''
  errorMessage.value = ''
  staleMessage.value = ''
  showCreate.value = true
}

function closeCreate() {
  showCreate.value = false
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value, createRequestId)
    if (!result.ok) {
      // 落盘失败时保留表单与同一请求编号：恢复可写后可直接重试续办。
      requestHint.value = result.message
      errorMessage.value = result.message
      return
    }
    requestHint.value = ''
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

function openVisitBySite() {
  visitRegNo.value = ''
  visitValues.value = Object.fromEntries(visitFields.map((field) => [field, '']))
  visitRequestId = newRequestId()
  siteResolved.value = null
  errorMessage.value = ''
  staleMessage.value = ''
  showVisitBySite.value = true
}

async function submitVisitBySite() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createVisitBySiteRegistration(
      { ...visitValues.value, 登记编号: visitRegNo.value },
      visitRequestId,
    )
    if (!result.ok) {
      // 点位登记尚未受理或写入失败：原到访填写全部保留，可稍后按同一请求查实续办。
      errorMessage.value = result.message
      return
    }
    siteResolved.value = result.siteRef ?? null
    showVisitBySite.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '到访确认失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  staleMessage.value = ''
  try {
    // 带上本页看到的状态：其它标签页若已改动，服务层会拒绝并提示冲突。
    const result = await applyAction(meta.key, Number(row.id), action, String(row.status))
    if (!result.ok) {
      if (result.stale) {
        staleMessage.value = result.message
        // 重新拉取当前状态，操作者看到新状态后再主动决定是否继续。
        await reload()
      } else {
        errorMessage.value = result.message
      }
      return
    }
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

// 其它标签页完成登记、确认或撤回后，本页自动看到最新数据（含导出前的完整性保证）。
const unsubscribe = subscribeStorage(() => {
  void reload()
})

onMounted(reload)
onBeforeUnmount(unsubscribe)
</script>
