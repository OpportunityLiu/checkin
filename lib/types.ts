export interface TemplateInput {
  name: string
  url: string
  script: string
}
export interface Template extends TemplateInput {
  id: number
  updatedAt: number
}
export const MAX_POINTS = 24 * 60
export const MAX_PASTE_LENGTH = 16_384
export type SchedulePoint = {
  time: string
  sigma: number
  tau: number
  before: number
  after: number
}
export type Schedule = { points: SchedulePoint[] }
export interface TaskInput {
  name: string
  templateId: number
  enabled: boolean
  schedule: Schedule
  variables: Record<string, string>
  screenshot: boolean
}
export interface Task extends Omit<TaskInput, 'variables'> {
  id: number
  variableNames: string[]
  emptyVariableNames: string[]
  nextAt: number | null
  retry: { at: number; attempt: number; runId: number } | null
  unreadFailures: number
  updatedAt: number
}
export type Outcome =
  'success' | 'already' | 'login_required' | 'manual_required' | 'unconfirmed' | 'failed' | 'cancelled'
export type RunState = 'queued' | 'running' | Outcome
export interface Run {
  id: number
  taskId: number
  status: RunState
  trigger: 'manual' | 'schedule' | 'login' | 'retry'
  retryOf: number | null
  retryAttempt: number
  retryAt: number | null
  reviewedAt: number | null
  loginReady?: boolean
  logVersion?: number
  createdAt: number
  startedAt: number | null
  endedAt: number | null
  message: string
  logs: { at: number; message: string }[]
  screenshot: boolean
  cancelRequested: boolean
}
export interface Snapshot {
  timeZone: string
  templates: Template[]
  tasks: Task[]
  runs: Run[]
  workerOnline: boolean
}
export const blankTemplate = (): TemplateInput => ({ name: '', url: '', script: '' })
export const blankSchedule = (): Schedule => ({
  points: [{ time: '08:00', sigma: 20, tau: 20, before: 60, after: 120 }],
})
