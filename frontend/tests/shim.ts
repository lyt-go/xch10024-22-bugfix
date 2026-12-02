// 测试用浏览器环境垫片：多个「标签页」共享同一份 localStorage，
// 支持跨页 storage 事件，以及按页面注入写入失败（模拟本机存储不足）。

type StorageListener = (event: StorageEvent) => void

// 所有标签页共享同一份底层数据，模拟浏览器同源 localStorage。
const sharedStore = new Map<string, string>()

class MemoryStorage implements Storage {
  // 为 true 时，本页所有 setItem 都抛配额错误，模拟本机存储不足。
  failWrites = false

  get length(): number {
    return sharedStore.size
  }

  getItem(key: string): string | null {
    return sharedStore.has(key) ? sharedStore.get(key)! : null
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) {
      throw new DOMException('本机存储空间不足', 'QuotaExceededError')
    }
    const oldValue = sharedStore.has(key) ? sharedStore.get(key)! : null
    sharedStore.set(key, String(value))
    dispatchToOtherTabs(key, oldValue, String(value))
  }

  removeItem(key: string): void {
    const oldValue = sharedStore.has(key) ? sharedStore.get(key)! : null
    sharedStore.delete(key)
    dispatchToOtherTabs(key, oldValue, null)
  }

  clear(): void {
    sharedStore.clear()
  }

  key(index: number): string | null {
    return [...sharedStore.keys()][index] ?? null
  }
}

type TabWindow = {
  localStorage: MemoryStorage
  addEventListener(type: string, listener: StorageListener): void
  __dispatch(event: StorageEvent): void
}

const tabs: TabWindow[] = []
let activeTab: TabWindow | null = null

function dispatchToOtherTabs(key: string, oldValue: string | null, newValue: string | null): void {
  for (const tab of tabs) {
    if (tab === activeTab) continue
    tab.__dispatch({ key, oldValue, newValue } as StorageEvent)
  }
}

export function createTab(): { window: TabWindow; localStorage: MemoryStorage } {
  const listeners: StorageListener[] = []
  const storage = new MemoryStorage()
  const tab: TabWindow = {
    localStorage: storage,
    addEventListener: (_type: string, listener: StorageListener) => listeners.push(listener),
    __dispatch: (event: StorageEvent) => listeners.forEach((listener) => listener(event)),
  }
  tabs.push(tab)
  return { window: tab, localStorage: storage }
}

export function activate(tab: TabWindow): void {
  activeTab = tab
  ;(globalThis as { window?: unknown }).window = tab
  ;(globalThis as { localStorage?: unknown }).localStorage = tab.localStorage
}

export function reset(): void {
  tabs.length = 0
  sharedStore.clear()
  activeTab = null
  delete (globalThis as { window?: unknown }).window
  delete (globalThis as { localStorage?: unknown }).localStorage
}
