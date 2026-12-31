import { memo, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronRight, CodeXml, FileInput, LoaderCircle, Play, RotateCcw, Trash2 } from 'lucide-react'
import type { ConsoleLine, Operation } from './useOperation'
import { MonacoSource, type CodeInput } from './MonacoSource'
import shared from './Dashboard.module.css'
import styles from './DebugConsole.module.css'

const symbols: Record<ConsoleLine['level'], string> = {
  INPUT: '›',
  RESULT: '‹',
  FETCH: '→',
  ERROR: '×',
  WARN: '!',
  DEBUG: '·',
  INFO: '·',
}
const Output = memo(function Output({ lines, visible }: { lines: ConsoleLine[]; visible: boolean }) {
  const output = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  useEffect(() => {
    const box = output.current!
    if (visible && (pinned.current || lines.at(-1)?.level === 'INPUT')) box.scrollTop = box.scrollHeight
  }, [lines, visible])
  return (
    <div
      ref={output}
      role="log"
      aria-label="调试输出"
      className={styles.output}
      onScroll={(e) => {
        const box = e.currentTarget
        pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24
      }}
    >
      {!lines.length && (
        <div className={styles.empty}>
          在当前网页执行，支持 <code>await</code>、<code>page</code>、<code>fetch</code> 和 <code>vars</code>
          。输出仅在本次会话可见。
        </div>
      )}
      {lines.map(({ message, level }, i) => (
        <div key={i} data-level={level} className={styles.line}>
          <span aria-hidden>{symbols[level]}</span>
          <pre>{message}</pre>
        </div>
      ))}
    </div>
  )
})

function currentStep(input: CodeInput | null) {
  if (!input) return ''
  if (input instanceof HTMLTextAreaElement) {
    const { value, selectionStart: start, selectionEnd: end } = input
    if (start !== end) return value.slice(start, end)
    const next = value.indexOf('\n', end)
    return value.slice(value.slice(0, start).lastIndexOf('\n') + 1, next < 0 ? value.length : next)
  }
  const selection = input.getSelection()
  const model = input.getModel()
  if (!selection || !model) return ''
  return selection.isEmpty()
    ? model.getLineContent(selection.startLineNumber)
    : model.getValueInRange(selection)
}

function commandId() {
  // randomUUID is not available on plain HTTP installations.
  return (
    globalThis.crypto.randomUUID?.() ??
    [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('')
  )
}

export default function DebugConsole({
  op,
  template,
  visible,
}: {
  op: Operation
  template?: string
  visible: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [script, setScript] = useState('')
  const [text, setText] = useState('')
  const [trace, setTrace] = useState(true)
  const source = useRef<CodeInput | null>(null)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const history = useRef<string[]>([])
  const cursor = useRef(0)
  const saved = useRef('')
  const locked = !op.online || op.busy

  function run(code: string, mode: 'repl' | 'script' = 'repl') {
    if (locked || !code.trim()) return false
    return op.issue({ type: 'eval', id: commandId(), code, mode, trace })
  }
  function submit() {
    if (!run(text)) return
    if (history.current.at(-1) !== text) history.current.push(text)
    cursor.current = history.current.length
    setText('')
    prompt.current?.focus()
  }
  function promptKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing || locked) return
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      if (!e.repeat) submit()
      return
    }
    const { value, selectionStart, selectionEnd } = e.currentTarget
    if (selectionStart !== selectionEnd || e.shiftKey || e.altKey || e.metaKey || e.ctrlKey) return
    const prev = e.key === 'ArrowUp' && !value.slice(0, selectionStart).includes('\n')
    const next = e.key === 'ArrowDown' && !value.slice(selectionEnd).includes('\n')
    if (!prev && !next) return
    const entries = history.current
    const index = cursor.current + (prev ? -1 : 1)
    if (index < 0 || index > entries.length) return
    e.preventDefault()
    if (cursor.current === entries.length) saved.current = value
    cursor.current = index
    setText(entries[index] ?? saved.current)
  }
  function load() {
    if (template === undefined) return
    if (script && script !== template && !window.confirm('载入模板会替换调试区里的代码，继续吗？')) return
    setScript(template)
    setEditing(true)
  }
  function step() {
    run(currentStep(source.current))
  }
  return (
    <section className={styles.console} aria-label="脚本控制台" hidden={!visible}>
      <div className={styles.tools}>
        <button
          aria-label="脚本编辑器"
          aria-pressed={editing}
          onClick={() => setEditing(!editing)}
          title="展开或收起临时编辑区"
        >
          <CodeXml size={15} /> 脚本编辑器
        </button>
        <button
          aria-label="载入模板"
          onClick={load}
          disabled={template === undefined}
          title="复制当前模板到调试区，不会修改原模板"
        >
          <FileInput size={15} /> 载入模板
        </button>
        {editing && (
          <>
            <button
              aria-label="执行选区"
              title="执行选区或当前行 (Ctrl + Enter)"
              disabled={locked || !script.trim()}
              onClick={step}
            >
              执行选区
            </button>
            <button
              aria-label="运行整段"
              title="在当前网页运行整个脚本 (Ctrl + Shift + Enter)"
              disabled={locked || !script.trim() || script.length > 100000}
              className={styles.run}
              onClick={() => run(script, 'script')}
            >
              <Play size={14} /> 运行整段
            </button>
          </>
        )}
        <span className={styles.space} />
        <label title="显示 Worker 发出的 fetch 请求摘要">
          <input
            type="checkbox"
            aria-label="请求摘要"
            checked={trace}
            onChange={(e) => setTrace(e.target.checked)}
          />
          请求摘要
        </label>
        <button
          aria-label="重置环境"
          title="清除 REPL 变量和计时器，保留网页"
          disabled={locked}
          onClick={() => op.issue({ type: 'reset' })}
        >
          <RotateCcw size={14} /> 重置环境
        </button>
        <button aria-label="清空输出" title="清空输出，保留变量" onClick={op.clear}>
          <Trash2 size={14} />
          <span className={styles.label}>清空输出</span>
        </button>
      </div>
      <div className={styles.body}>
        {editing && (
          <div
            className={styles.editor}
            onKeyDownCapture={(e) => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.stopPropagation()
                e.preventDefault()
                if (!e.repeat) e.shiftKey ? run(script, 'script') : step()
              }
            }}
          >
            {visible && (
              <MonacoSource debug input={source} value={script} onChange={setScript} disabled={false} />
            )}
            <div className={styles.tip} data-invalid={script.length > 100000}>
              {script.length > 100000
                ? '代码超过 100,000 字符'
                : '临时编辑，不写回模板 · Ctrl ↵ 选区或当前行 · Ctrl Shift ↵ 整段'}
            </div>
          </div>
        )}
        <div className={styles.repl}>
          <Output visible={visible} lines={op.lines} />
          <div className={styles.prompt}>
            {op.busy ? <LoaderCircle className={shared.spin} size={16} /> : <ChevronRight size={17} />}
            <textarea
              ref={prompt}
              aria-label="REPL输入"
              spellCheck={false}
              autoComplete="off"
              autoCapitalize="off"
              rows={Math.min(text.split('\n').length, 6)}
              readOnly={locked}
              placeholder={
                !op.online ? '正在连接脚本环境…' : op.busy ? '正在执行…' : 'Enter 执行，Shift + Enter 换行'
              }
              value={text}
              onChange={(e) => {
                setText(e.target.value)
                cursor.current = history.current.length
              }}
              onKeyDown={promptKey}
            />
            <button
              aria-label="执行命令"
              title="执行命令 (Enter)"
              disabled={locked || !text.trim()}
              onClick={submit}
            >
              <Play size={13} />
              执行
            </button>
          </div>
        </div>
      </div>
    </section>
  )
}
