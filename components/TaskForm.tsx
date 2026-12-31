import { useState, type FormEvent } from 'react'
import { Check, Eraser, LoaderCircle, Plus, X } from 'lucide-react'
import { blankSchedule, type Task, type TaskInput, type Template } from '@/lib/types'
import ScheduleEditor, { scheduleError } from './ScheduleEditor'
import { useLeaveGuard } from './Navigation'
import { errorOf } from './DashboardData'
import { Dialog, ErrorNote } from './Shell'
import s from './Dashboard.module.css'

type Variable = { key: string; value: string }
const reserved = new Set(['__proto__', 'constructor', 'prototype'])

// Let the browser handle selection, scrolling and IME while editing.
// The mask covers only unsaved input. Stored values never reach the form.
function VariableValue({
  index,
  value,
  stored,
  onChange,
}: {
  index: number
  value: string
  stored: boolean
  onChange: (value: string) => void
}) {
  return (
    <div className={s.valueField}>
      <input
        type="text"
        maxLength={16384}
        value={value}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        placeholder={stored ? '已保存，留空保留' : '待填写'}
        aria-label={'变量值 ' + (index + 1)}
        onCopy={(e) => e.preventDefault()}
        onCut={(e) => e.preventDefault()}
        onDragStart={(e) => e.preventDefault()}
        onChange={(e) => onChange(e.currentTarget.value)}
      />
      {value && (
        <span aria-hidden="true" className={s.valueDisplay}>
          {'•'.repeat(value.length)}
        </span>
      )}
    </div>
  )
}

// Suggestions only. Templates can read variables by more than one JS syntax.
function hints(script: string, variables: Variable[]) {
  const matches = script.matchAll(/\bvars(?:\??\.|\[["'])([a-zA-Z_$][\w$]*)/g)
  const keys = [...new Set(Array.from(matches, (m) => m[1]))]
  return keys.filter((key) => key.length <= 64 && !reserved.has(key) && !variables.some((v) => v.key === key))
}

type Props = {
  task?: Task
  templateId?: number
  templates: Template[]
  busy: boolean
  onSave: (input: TaskInput, run: boolean) => Promise<void>
  onClose: () => void
  onClearProfile: (task: Task) => Promise<void>
  onDelete: (task: Task) => Promise<void>
}

export default function TaskForm({
  task,
  templateId,
  templates,
  busy,
  onSave,
  onClose,
  onClearProfile,
  onDelete,
}: Props) {
  const [name, setName] = useState(task?.name ?? '')
  const [tplId, setTplId] = useState(task?.templateId ?? templateId ?? templates[0]?.id)
  const [schedule, setSchedule] = useState(task?.schedule ?? blankSchedule())
  const [enabled, setEnabled] = useState(task?.enabled ?? false)
  const [screenshot, setScreenshot] = useState(task?.screenshot ?? false)
  const [variables, setVariables] = useState<Variable[]>(
    () => task?.variableNames.map((key) => ({ key, value: '' })) ?? [],
  )
  const [dirty, setDirty] = useState(false)
  const [pending, setPending] = useState<'save' | 'clear' | 'delete' | null>(null)
  const [cleared, setCleared] = useState(false)
  const saving = pending !== null
  const [error, setError] = useState('')
  const template = templates.find((t) => t.id === tplId)
  const suggestions = hints(template?.script ?? '', variables)

  const addVar = (key: string) => {
    setVariables((rows) => [...rows, { key, value: '' }])
    setDirty(true)
  }
  const changeVar = (index: number, patch?: Partial<Variable>) => {
    setVariables((rows) =>
      patch
        ? rows.map((row, i) => (i === index ? { ...row, ...patch } : row))
        : rows.filter((_, i) => i !== index),
    )
    setDirty(true)
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || !template) return
    if (!name.trim()) return setError('请输入任务名称。')
    const keys = variables.map((v) => v.key)
    if (keys.some((k) => !/^[A-Za-z_$][\w$]*$/.test(k) || reserved.has(k)))
      return setError('变量名须为有效的英文标识符，请检查空行和保留字。')
    if (new Set(keys).size !== variables.length) return setError('变量名不能重复。')
    const invalid = scheduleError(schedule)
    if (invalid) return setError(invalid)
    const run = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'run'
    setPending('save')
    setError('')
    try {
      await onSave(
        {
          templateId: tplId,
          name: name.trim(),
          schedule,
          screenshot,
          enabled,
          variables: Object.fromEntries(variables.map((v) => [v.key, v.value])),
        },
        run,
      )
    } catch (e) {
      setError(errorOf(e))
    } finally {
      setPending(null)
    }
  }

  async function clearProfile() {
    if (!task || busy || saving) return
    if (
      !window.confirm(
        '清除任务「' +
          task.name +
          '」的浏览器存储？\n\n' +
          '将永久删除此任务所有账号的 Cookie、本地存储、缓存和登录状态，可能需要重新登录。\n\n' +
          '任务变量、调度、运行记录和截图会保留。下次运行时，脚本仍可使用变量中保存的 Cookie。',
      )
    )
      return
    setPending('clear')
    setError('')
    try {
      await onClearProfile(task)
      setCleared(true)
    } catch (e) {
      setError(errorOf(e))
    } finally {
      setPending(null)
    }
  }

  async function remove() {
    if (
      !task ||
      !window.confirm('删除任务「' + task.name + '」？该任务的独立浏览器数据、运行记录和截图也会被永久删除。')
    )
      return
    setPending('delete')
    try {
      await onDelete(task)
    } catch (e) {
      setError(errorOf(e))
      setPending(null)
    }
  }
  useLeaveGuard(dirty, saving, '放弃未保存的任务设置？')

  return (
    <Dialog title={task ? '编辑任务' : '新建任务'} onClose={onClose}>
      <form className={s.form} onSubmit={submit} onChange={() => setDirty(true)} autoComplete="off">
        <fieldset className={s.formBody} disabled={saving}>
          <div className={s.columns}>
            <label>
              任务名称
              <input
                required
                maxLength={80}
                value={name}
                placeholder="输入任务名称"
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label>
              关联模板
              <select disabled={!!task} value={tplId} onChange={(e) => setTplId(Number(e.target.value))}>
                {templates.map((t) => (
                  <option value={t.id} key={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div>
            <div className={s.labelRow}>
              <span>任务变量</span>
              <button
                className={s.link}
                type="button"
                disabled={variables.length >= 50}
                onClick={() => addVar('')}
              >
                <Plus size={15} />
                添加变量
              </button>
            </div>
            <p className={s.hint}>
              脚本通过 vars 读取变量。可以先保存变量名，稍后填值。{task && '已保存的值留空即保留。'}
            </p>
            {!!suggestions.length && (
              <div className={s.suggestions}>
                <span>脚本中发现</span>
                {suggestions.map((key) => (
                  <button
                    className={s.chip}
                    key={key}
                    type="button"
                    disabled={variables.length >= 50}
                    onClick={() => addVar(key)}
                  >
                    <Plus size={13} />
                    {key}
                  </button>
                ))}
              </div>
            )}
            {variables.map(({ key, value }, i) => {
              const stored = task?.variableNames.includes(key) && !task.emptyVariableNames.includes(key)
              return (
                <div key={i} className={s.variable}>
                  <input
                    required
                    maxLength={64}
                    aria-label={'变量名 ' + (i + 1)}
                    placeholder="变量名"
                    spellCheck={false}
                    value={key}
                    onChange={(e) => changeVar(i, { key: e.target.value })}
                  />
                  <VariableValue
                    index={i}
                    value={value}
                    stored={!!stored}
                    onChange={(value) => changeVar(i, { value })}
                  />
                  <button type="button" className={s.icon} aria-label="移除变量" onClick={() => changeVar(i)}>
                    <X size={17} />
                  </button>
                </div>
              )
            })}
          </div>
          <ScheduleEditor
            schedule={schedule}
            onChange={(next) => {
              setSchedule(next)
              setError('')
              setDirty(true)
            }}
          />
          <div className={s.options}>
            <label>
              <input
                type="checkbox"
                aria-label="启用调度"
                checked={enabled}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              启用调度
            </label>
            <label>
              <input type="checkbox" checked={screenshot} onChange={(e) => setScreenshot(e.target.checked)} />
              保存失败截图
            </label>
            {task && (
              <div className={s.storageAction}>
                {cleared ? (
                  <span role="status">
                    <Check size={15} />
                    已清除浏览器存储
                  </span>
                ) : (
                  <button type="button" className={s.link} disabled={busy || saving} onClick={clearProfile}>
                    {pending === 'clear' ? (
                      <LoaderCircle size={15} className={s.spin} />
                    ) : (
                      <Eraser size={15} />
                    )}
                    {pending === 'clear' ? '正在清除…' : '清除浏览器存储'}
                  </button>
                )}
              </div>
            )}
          </div>
          {screenshot && <p className={s.hint}>截图可能包含页面上的个人信息，请谨慎启用。</p>}
        </fieldset>
        {busy && <ErrorNote>任务正在运行或排队，结束后即可保存设置或清除浏览器存储。</ErrorNote>}
        {error && <ErrorNote>{error}</ErrorNote>}
        <div className={s.footer}>
          {task && (
            <button type="button" className={s.remove} disabled={saving || busy} onClick={remove}>
              删除任务
            </button>
          )}
          <button type="button" className={s.secondary} disabled={saving} onClick={onClose}>
            取消
          </button>
          <button className={s.primary} disabled={saving || busy || !template} type="submit">
            {pending === 'save' && <LoaderCircle size={15} className={s.spin} />}保存
          </button>
          <button className={s.secondary} type="submit" disabled={saving || busy || !template} value="run">
            保存并运行
          </button>
        </div>
      </form>
    </Dialog>
  )
}
