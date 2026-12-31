'use client'

import type { EditorProps } from '@monaco-editor/react'
import type { editor } from 'monaco-editor'
import { useEffect, useState, type ComponentType, type RefObject } from 'react'
import { editorTypes } from './TemplateScripts'
import s from './TemplateEditor.module.css'

export type CodeInput = editor.IStandaloneCodeEditor | HTMLTextAreaElement
type Declaration = { filePath: string; content: string }

async function loadDeclarations(): Promise<Declaration[]> {
  const response = await fetch('/monaco/puppeteer.json')
  if (!response.ok) throw new Error('Puppeteer 类型声明加载失败')
  return response.json()
}

export function insertSnippet(input: CodeInput, code: string) {
  input.focus()
  if (input instanceof HTMLTextAreaElement) {
    const start = input.selectionStart
    const prefix = start > 0 && input.value[start - 1] !== '\n' ? '\n' : ''
    input.setRangeText(prefix + code + '\n', start, input.selectionEnd, 'end')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    return
  }
  const range = input.getSelection()
  if (!range) return
  const prefix = range.startColumn === 1 ? '' : '\n'
  input.pushUndoStop()
  input.executeEdits('snippet', [{ range, text: prefix + code + '\n', forceMoveMarkers: true }])
  input.pushUndoStop()
  input.revealPositionInCenterIfOutsideViewport(input.getPosition()!)
}

const options: editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  tabSize: 2,
  detectIndentation: false,
  insertSpaces: true,
  fontSize: 14,
  lineHeight: 24,
  fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace',
  lineNumbersMinChars: 3,
  minimap: { enabled: false },
  padding: { top: 15, bottom: 20 },
  scrollBeyondLastLine: false,
  wordWrap: 'on',
  renderLineHighlight: 'line',
  folding: true,
  stickyScroll: { enabled: false },
  scrollbar: { verticalScrollbarSize: 9 },
  links: false,
  unicodeHighlight: { ambiguousCharacters: false, nonBasicASCII: false },
}

export function MonacoSource({
  input,
  value,
  onChange,
  disabled,
  debug = false,
}: {
  input: RefObject<CodeInput | null>
  value: string
  onChange: (value: string) => void
  disabled: boolean
  debug?: boolean
}) {
  const ariaLabel = debug ? '调试脚本' : '签到脚本'
  const [Editor, setEditor] = useState<ComponentType<EditorProps>>()
  const [fallback, setFallback] = useState(false)
  const [missingTypes, setMissingTypes] = useState(false)
  const [dark, setDark] = useState(false)
  const [position, setPosition] = useState({ lineNumber: 1, column: 1 })

  useEffect(() => {
    const root = document.documentElement
    const update = () => setDark(root.dataset.theme === 'dark')
    update()
    const observer = new MutationObserver(update)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let disposed = false
    const hints: { dispose(): void }[] = []
    const load = async () => {
      const { loader, default: Source } = await import('@monaco-editor/react')
      if (disposed) return
      loader.config({
        // Monaco's AMD workers run from blob URLs and cannot resolve a root-relative base.
        paths: { vs: new URL('/monaco/vs', window.location.origin).href },
        'vs/nls': { availableLanguages: { '*': 'zh-cn' } },
      })
      const [monaco, declarations] = await Promise.all([loader.init(), loadDeclarations().catch(() => [])])
      if (disposed) return
      setMissingTypes(!declarations.length)
      // The AMD bundle includes TypeScript services beyond loader's editor.api types.
      const { typescript } = monaco.languages as typeof import('monaco-editor').languages
      const defaults = typescript.javascriptDefaults
      defaults.setCompilerOptions({
        ...defaults.getCompilerOptions(),
        module: typescript.ModuleKind.ESNext,
        moduleResolution: typescript.ModuleResolutionKind.NodeJs,
        skipLibCheck: true,
      })
      defaults.setEagerModelSync(true)
      // A template is an async function body. Top-level return and await are valid here.
      defaults.setDiagnosticsOptions({
        noSemanticValidation: true,
        diagnosticCodesToIgnore: [1108, 1375, 1378],
      })
      for (const { content, filePath } of declarations) {
        hints.push(defaults.addExtraLib(content, filePath))
      }
      hints.push(defaults.addExtraLib(editorTypes, 'file:///checkin-api.d.ts'))
      monaco.editor.defineTheme('checkin-light', {
        base: 'vs',
        inherit: true,
        rules: [
          { token: 'comment', foreground: '718096' },
          { token: 'keyword', foreground: '6545CA' },
          { token: 'string', foreground: '087765' },
        ],
        colors: { 'editor.lineHighlightBackground': '#F6F7FC', 'editorLineNumber.foreground': '#9199AE' },
      })
      monaco.editor.defineTheme('checkin-dark', {
        base: 'vs-dark',
        inherit: true,
        rules: [],
        colors: {
          'editor.background': '#1C1F2D',
          'editor.lineHighlightBackground': '#262A3C',
        },
      })
      setEditor(() => Source)
    }
    const timeout = window.setTimeout(() => setFallback(true), 15000)
    load()
      .catch(() => {
        if (!disposed) setFallback(true)
      })
      .finally(() => clearTimeout(timeout))
    return () => {
      disposed = true
      clearTimeout(timeout)
      for (const hint of hints) hint.dispose()
      input.current = null
    }
  }, [input])

  const loading = <div className={s.loading}>正在加载本地编辑器…</div>
  return (
    <>
      <div className={s.source} style={debug ? { minHeight: 0 } : undefined}>
        {fallback ? (
          <textarea
            ref={(el) => {
              input.current = el
            }}
            aria-label={ariaLabel}
            spellCheck={false}
            disabled={disabled}
            value={value}
            onChange={(e) => onChange(e.target.value)}
          />
        ) : Editor ? (
          <Editor
            path={debug ? 'file:///operation.js' : 'file:///checkin.js'}
            language="javascript"
            loading={loading}
            theme={dark ? 'checkin-dark' : 'checkin-light'}
            saveViewState={false}
            options={{ ...options, ariaLabel, readOnly: disabled }}
            value={value}
            onChange={(text) => onChange(text ?? '')}
            onMount={(instance) => {
              input.current = instance
              instance.onDidChangeCursorPosition((e) => setPosition(e.position))
            }}
          />
        ) : (
          loading
        )}
      </div>
      {(!debug || fallback || missingTypes) && (
        <div className={s.status}>
          <span>
            {fallback
              ? '本地编辑器加载失败，已切换为纯文本'
              : missingTypes
                ? 'Puppeteer 类型提示加载失败，请刷新页面'
                : `第 ${position.lineNumber} 行，第 ${position.column} 列`}
          </span>
          <span data-invalid={value.length > 100000}>
            {value.length.toLocaleString('zh-CN')} / 100,000 字符
          </span>
        </div>
      )}
    </>
  )
}
