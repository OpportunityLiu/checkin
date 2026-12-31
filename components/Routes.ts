export const filters = { all: '全部', active: '已启用', paused: '已暂停', alert: '待处理' }

export type Filter = keyof typeof filters
export type Tab = 'tasks' | 'templates' | 'logs'
export type ListOptions = { query: string; filter: Filter }
export type Route = ReturnType<typeof parseRoute>
type View =
  | { kind: 'list' }
  | { kind: 'history'; taskId: number; runId?: number }
  | { kind: 'login'; taskId: number }
  | { kind: 'form'; taskId?: number; templateId?: number }
  | { kind: 'editor'; templateId?: number; duplicate?: boolean }

function parsePath(path: string): View | undefined {
  if (path === 'tasks' || path === 'templates' || path === 'logs') return { kind: 'list' }
  if (path === 'tasks/new') return { kind: 'form' }
  if (path === 'templates/new') return { kind: 'editor' }
  const match = /^(tasks|templates)\/([1-9]\d*)\/(.+)$/.exec(path)
  if (!match || !Number.isSafeInteger(Number(match[2]))) return
  const [, tab, id, action] = match
  if (tab === 'templates') {
    if (action === 'tasks/new') return { kind: 'form', templateId: Number(id) }
    if (action === 'edit' || action === 'copy')
      return { kind: 'editor', templateId: Number(id), duplicate: action === 'copy' }
  } else {
    if (action === 'edit') return { kind: 'form', taskId: Number(id) }
    if (action === 'login') return { kind: 'login', taskId: Number(id) }
    if (action === 'history') return { kind: 'history', taskId: Number(id) }
    const run = /^history\/([1-9]\d*)$/.exec(action)
    if (run && Number.isSafeInteger(Number(run[1])))
      return { kind: 'history', taskId: Number(id), runId: Number(run[1]) }
  }
}

export function parseRoute(hash: string) {
  const [raw, search] = hash.replace(/^#\/?/, '').split('?')
  const tab: Tab = raw === 'logs' ? 'logs' : raw.split('/')[0] === 'templates' ? 'templates' : 'tasks'
  const view = parsePath(raw || 'tasks')
  const params = new URLSearchParams(search)
  const value = params.get('filter')
  const filter: Filter = tab === 'tasks' && value && Object.hasOwn(filters, value) ? (value as Filter) : 'all'
  return {
    tab,
    path: view && raw ? raw : tab,
    view: view ?? { kind: 'list' as const },
    query: params.get('q') ?? '',
    filter,
  }
}

export function routeHash(path: string, options?: ListOptions) {
  const params = new URLSearchParams()
  if (options?.query) params.set('q', options.query)
  if (options && options.filter !== 'all') params.set('filter', options.filter)
  return '#/' + path + (params.size ? '?' + params : '')
}

export function routeTitle({ tab, view }: Route, ready: boolean) {
  switch (view.kind) {
    case 'history':
      return '运行记录'
    case 'login':
      return '手动操作'
    case 'form':
      return ready && view.taskId ? '编辑任务' : '新建任务'
    case 'editor':
      if (!ready) break
      if (view.duplicate) return '复制模板'
      return view.templateId ? '编辑模板' : '新建模板'
  }
  return tab === 'logs' ? '总日志' : tab === 'tasks' ? '签到任务' : '签到模板'
}
