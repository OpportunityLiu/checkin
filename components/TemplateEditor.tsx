'use client'

import {
  AlertCircle,
  BadgeCheck,
  BookOpen,
  Boxes,
  Check,
  CodeXml,
  Download,
  FileCode2,
  Globe,
  KeyRound,
  LogIn,
  Maximize2,
  Minimize2,
  Plus,
  ScanText,
  UserRoundCheck,
  Upload,
} from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Template, TemplateInput } from '@/lib/types'
import { useLeaveGuard } from './Navigation'
import { insertSnippet, MonacoSource, type CodeInput } from './MonacoSource'
import { outcomes, snippets, starter } from './TemplateScripts'
import s from './TemplateEditor.module.css'

const icons = [Globe, KeyRound, LogIn, UserRoundCheck, BadgeCheck, ScanText]

function Assistant({ onInsert, disabled }: { onInsert: (code: string) => void; disabled: boolean }) {
  const [reference, setReference] = useState(false)
  return (
    <aside className={s.assistant} aria-label="脚本辅助">
      <div className={s.tabs}>
        <button type="button" aria-pressed={!reference} onClick={() => setReference(false)}>
          <Boxes size={16} />
          代码片段
        </button>
        <button type="button" aria-pressed={reference} onClick={() => setReference(true)}>
          <BookOpen size={16} />
          接口说明
        </button>
      </div>
      {reference ? (
        <div className={s.reference}>
          <h3>脚本参数</h3>
          <p>
            <code>page</code> Puppeteer 页面实例，已打开起始地址。仅支持同源、当前标签页。可以直接使用{' '}
            <code>await</code>。
          </p>
          <p>
            <code>fetch(url, init)</code> 在执行器发起 HTTP 请求。相对地址按当前页解析，同源请求自动填写
            Referer，也可以用 <code>headers</code> 覆盖，或用 <code>referrer: ''</code> 关闭。
          </p>
          <p>
            同源请求与 <code>page</code> 共享 Cookie，响应和跳转中的 Set-Cookie 自动写回浏览器。 手写 Cookie
            仅覆盖当前请求。用 <code>credentials: 'omit'</code> 关闭自动收发。
          </p>
          <p>
            首行写 <code>// @checkin fetch-first</code>{' '}
            可跳过初始导航。此时页面为空白，首次导航前以模板入口地址为基准。
          </p>
          <p>
            <code>vars</code> 当前任务的变量，例如 <code>vars.username</code>。
          </p>
          <p>
            <code>log(...args)</code> 和 <code>console.log/info/debug/warn/error</code>{' '}
            同时写入运行记录与容器日志。 捕获异常后可用 <code>console.error(error)</code>{' '}
            查看错误和脚本行号。请勿输出敏感信息。
          </p>
          <h3>返回结果</h3>
          <pre>{"return {\n  status: 'success',\n  message: '签到成功'\n}"}</pre>
          {outcomes.map(([value, label]) => (
            <div className={s.outcome} key={value}>
              <code>{value}</code>
              <span>{label}</span>
            </div>
          ))}
        </div>
      ) : (
        <>
          <p className={s.explain}>点击插入到光标处，按需修改选择器。</p>
          <div className={s.snippets}>
            {snippets.map(({ title, description, code }, i) => {
              const Icon = icons[i]
              return (
                <button
                  type="button"
                  key={title}
                  disabled={disabled}
                  title={code}
                  onClick={() => onInsert(code)}
                >
                  <span className={s.symbol}>
                    <Icon size={17} />
                  </span>
                  <span>
                    <strong>{title}</strong>
                    <small>{description}</small>
                  </span>
                  <Plus size={15} />
                </button>
              )
            })}
          </div>
          <div className={s.tip}>
            <CodeXml size={16} />
            <span>
              这里填写异步函数体，可直接使用 <code>page</code>、<code>fetch</code>、<code>vars</code> 和{' '}
              <code>log</code>
              。密码请放在任务变量中。
            </span>
          </div>
        </>
      )}
    </aside>
  )
}

export default function TemplateEditor({
  initial,
  title,
  onSave,
  onCancel,
}: {
  initial?: Template
  title?: string
  onSave: (data: TemplateInput) => Promise<void>
  onCancel: () => void
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [url, setUrl] = useState(initial?.url ?? '')
  const [script, setScript] = useState(initial?.script ?? starter)
  const [error, setError] = useState('')
  const [imported, setImported] = useState(false)
  const [saving, setSaving] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const input = useRef<CodeInput | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const dirty =
    name !== (initial?.name ?? '') || url !== (initial?.url ?? '') || script !== (initial?.script ?? starter)

  useLeaveGuard(dirty, saving, '放弃这次未保存的修改？')

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        if (!saving && !event.repeat) form.current?.requestSubmit()
      }
      if (event.key === 'Escape' && !event.defaultPrevented) setExpanded(false)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [saving])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (saving) return
    if (!name.trim()) return setError('请填写模板名称。')
    try {
      const parsed = new URL(url.trim())
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error()
      }
    } catch {
      return setError('请输入有效的 HTTP 或 HTTPS 起始地址，地址中不能包含账号或密码。')
    }
    if (!script.trim()) return setError('请填写签到脚本。')
    if (script.length > 100000) return setError('脚本不能超过 100,000 个字符。')
    if (
      imported &&
      !window.confirm('请确认已审查导入的脚本，并信任其来源。关联任务将在下次运行时执行该脚本。继续保存？')
    )
      return
    setError('')
    setSaving(true)
    try {
      await onSave({ name: name.trim(), url: url.trim(), script })
    } catch (e) {
      setError(e instanceof Error ? e.message : '模板保存失败，请重试。')
    } finally {
      setSaving(false)
    }
  }

  async function importFile(file: File) {
    setError('')
    if (!/\.js$/i.test(file.name)) return setError('请选择 .js 文件，仅包含异步函数体。')
    if (file.size > 400000) return setError('脚本文件过大。')
    try {
      const source = await file.text()
      if (!source.trim() || source.includes('\0')) return setError('请选择非空的 JavaScript 文本文件。')
      if (source.length > 100000) return setError('脚本不能超过 100,000 个字符。')
      if (script !== starter && script && !window.confirm('用文件内容替换当前脚本？')) return
      setScript(source)
      setImported(true)
    } catch {
      setError('无法读取文件，请使用 UTF-8 编码的 .js 文件。')
    }
  }

  function exportFile() {
    const link = document.createElement('a')
    const base = name.trim().replace(/[\\/:*?"<>|]/g, '_')
    link.href = URL.createObjectURL(new Blob([script], { type: 'text/javascript;charset=utf-8' }))
    link.download = (base || 'checkin') + '.js'
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }

  function insert(code: string) {
    if (input.current) insertSnippet(input.current, code)
    else setScript((current) => code + '\n\n' + current)
  }

  return (
    <form className={s.root} ref={form} onSubmit={save} data-expanded={expanded} noValidate>
      <div className={s.heading}>
        <h1>{title ?? (initial ? '编辑模板' : '新建模板')}</h1>
        {dirty && <span className={s.dirty}>未保存</span>}
        <div className={s.actions}>
          <button type="button" className={s.button} onClick={onCancel} disabled={saving}>
            取消
          </button>
          <button className={s.primary} type="submit" disabled={saving} title="Ctrl / ⌘ + S">
            <Check size={16} />
            {saving ? '保存中…' : '保存模板'}
          </button>
        </div>
      </div>

      <div className={s.meta}>
        <label>
          模板名称
          <input
            placeholder="例如：每日积分"
            autoComplete="off"
            maxLength={80}
            value={name}
            required
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          起始地址
          <span className={s.url}>
            <Globe size={16} />
            <input
              type="url"
              placeholder="https://example.com/"
              spellCheck={false}
              autoComplete="off"
              required
              maxLength={2048}
              value={url}
              disabled={saving}
              onChange={(e) => setUrl(e.target.value)}
            />
          </span>
        </label>
      </div>

      {error && (
        <div className={s.warning} role="alert">
          <AlertCircle size={17} />
          {error}
        </div>
      )}
      {imported && (
        <div className={s.notice} role="status">
          <FileCode2 size={16} />
          脚本已导入，尚未执行。请先审查代码并移除明文凭据。
        </div>
      )}

      <div className={s.workspace}>
        <section className={s.code} aria-label="脚本编辑器">
          <div className={s.toolbar}>
            <span className={s.js}>JS</span>
            <h2>签到脚本</h2>
            <input
              type="file"
              hidden
              ref={fileInput}
              accept=".js"
              aria-label="导入 JavaScript 文件"
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void importFile(file)
              }}
            />
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              disabled={saving}
              title="导入 .js 函数体"
            >
              <Upload size={15} />
              导入
            </button>
            <button type="button" onClick={exportFile} disabled={!script} title="导出 .js 函数体">
              <Download size={15} />
              导出
            </button>
            <span className={s.divider} />
            <button
              type="button"
              onClick={() => setExpanded(!expanded)}
              title={expanded ? '还原 (Esc)' : '展开编辑器'}
              aria-label={expanded ? '还原编辑器' : '展开编辑器'}
            >
              {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
            </button>
          </div>
          <MonacoSource input={input} value={script} onChange={setScript} disabled={saving} />
        </section>
        <Assistant onInsert={insert} disabled={saving} />
      </div>
    </form>
  )
}
