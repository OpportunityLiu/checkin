import {
  AlertCircle,
  CheckCircle2,
  CircleDashed,
  CircleX,
  Clock3,
  CodeXml,
  Layers3,
  ListChecks,
  Logs,
  LoaderCircle,
  Moon,
  Sun,
  X,
} from 'lucide-react'
import { useEffect, useRef, type MouseEvent, type ReactNode } from 'react'
import type { Run } from '@/lib/types'
import { statuses } from './DashboardData'
import s from './Dashboard.module.css'

import { NavLink } from './Navigation'
import type { Tab } from './Routes'

export function Header({ tab, online, editing }: { tab: Tab; online?: boolean; editing?: string }) {
  function toggleTheme() {
    const root = document.documentElement
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark'
    root.dataset.theme = next
    try {
      localStorage.setItem('checkin.theme', next)
    } catch {}
  }

  return (
    <header className={s.header}>
      <div className={s.wrap}>
        <div className={s.brand}>
          <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
            <rect x="1" y="1" width="30" height="30" rx="9" fill="#5749e2" />
            <path
              d="m7 14 6 6 12-12"
              fill="none"
              stroke="#fff"
              strokeWidth="3.3"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <path
              d="m14.5 25 10.5-10.5"
              fill="none"
              stroke="#aaa3ff"
              strokeWidth="3.3"
              strokeLinecap="round"
            />
          </svg>
          <span>Checkin</span>
        </div>
        {editing ? (
          <div className={s.breadcrumb}>
            <NavLink to="templates">模板</NavLink>
            <span>/</span>
            {editing}
          </div>
        ) : (
          <nav aria-label="主导航" className={s.nav}>
            <NavLink to="tasks" aria-current={tab === 'tasks' ? 'page' : undefined}>
              <ListChecks size={18} />
              任务
            </NavLink>
            <NavLink to="templates" aria-current={tab === 'templates' ? 'page' : undefined}>
              <Layers3 size={17} />
              模板
            </NavLink>
            <NavLink to="logs" aria-current={tab === 'logs' ? 'page' : undefined}>
              <Logs size={17} />
              总日志
            </NavLink>
          </nav>
        )}
        <div className={s.tools}>
          <span className={s.online} data-online={online} title={online ? '执行器在线' : '执行器未连接'}>
            <i />
            {online === undefined ? '连接中' : online ? '执行器在线' : '执行器离线'}
          </span>
          <button className={s.icon} aria-label="切换明暗主题" title="切换明暗主题" onClick={toggleTheme}>
            <Moon size={18} className={s.moon} />
            <Sun size={18} className={s.sun} />
          </button>
        </div>
      </div>
    </header>
  )
}

export function Status({ run }: { run?: Run }) {
  const value = run?.status
  const label = value ? statuses[value] : '未运行'
  const Icon = !value
    ? CircleDashed
    : value === 'running'
      ? LoaderCircle
      : value === 'queued'
        ? Clock3
        : value === 'already' || value === 'success'
          ? CheckCircle2
          : value === 'failed' || value === 'cancelled'
            ? CircleX
            : AlertCircle
  return (
    <span className={s.status} data-status={value}>
      <Icon aria-hidden size={14} className={value === 'running' ? s.spin : undefined} />
      {run?.trigger === 'login' ? (value === 'success' ? '登录已结束' : '手动登录 · ' + label) : label}
    </span>
  )
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className={s.error}>
      <AlertCircle size={17} />
      {children}
    </div>
  )
}

function onBackdrop(e: MouseEvent<HTMLDialogElement>) {
  if (e.target !== e.currentTarget) return false
  const { left, right, top, bottom } = e.currentTarget.getBoundingClientRect()
  return e.clientX < left || e.clientX >= right || e.clientY < top || e.clientY >= bottom
}

export function Dialog({
  children,
  title,
  onClose,
  wide = false,
}: {
  children: ReactNode
  title: string
  onClose: () => void
  wide?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const startedOnBackdrop = useRef(false)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])

  return (
    <dialog
      ref={ref}
      className={wide ? s.drawer : s.dialog}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onPointerDownCapture={(e) => {
        // A selection dragged out of the dialog can also generate a click on it.
        startedOnBackdrop.current = e.isPrimary && e.button === 0 && onBackdrop(e)
      }}
      onPointerCancel={() => {
        startedOnBackdrop.current = false
      }}
      onClick={(e) => {
        const close = startedOnBackdrop.current && onBackdrop(e)
        startedOnBackdrop.current = false
        if (close) onClose()
      }}
    >
      <div className={s.dialogHeader}>
        <h2>{title}</h2>
        <button className={s.icon} type="button" onClick={onClose} aria-label="关闭">
          <X size={19} />
        </button>
      </div>
      {children}
    </dialog>
  )
}

export function EmptyArt({ template }: { template: boolean }) {
  return (
    <div className={s.art} aria-hidden>
      <svg viewBox="0 0 240 120" fill="none">
        <g stroke="currentColor" strokeWidth="1.3">
          <path
            opacity=".45"
            d="M28 86h27m128-56h19l9 9v10M57 14H41l-7 7v13M175 105h23l8-8"
            strokeDasharray="3 4"
          />
          <circle cx="27" cy="86" r="3" />
          <circle cx="211" cy="49" r="3" />
          <circle cx="34" cy="34" r="2" />
          <path d="M213 71v10m-5-5h10m-183-24v8m-4-4h8" strokeLinecap="round" />
        </g>
        <g transform="rotate(-9 118 60)">
          <rect
            x="55"
            y="16"
            width="118"
            height="82"
            rx="10"
            fill="var(--soft)"
            stroke="currentColor"
            strokeOpacity=".45"
          />
        </g>
        <rect
          x="67"
          y="17"
          width="118"
          height="82"
          rx="10"
          fill="var(--panel)"
          stroke="currentColor"
          strokeOpacity=".6"
          strokeWidth="1.5"
        />
        <path d="M67 36h118" stroke="currentColor" strokeOpacity=".34" />
        {[77, 84, 91].map((x) => (
          <circle key={x} cx={x} cy="27" r="1.8" fill="currentColor" opacity=".5" />
        ))}
        <rect x="79" y="48" width="39" height="39" fill="var(--soft)" rx="7" />
        {template ? <CodeXml x={87} y={55} size={24} /> : <ListChecks x={87} y={55} size={24} />}
        <path
          d="M130 54h39m-39 12h27m-27 12h19"
          stroke="currentColor"
          opacity=".28"
          strokeWidth="5"
          strokeLinecap="round"
        />
        <circle cx="175" cy="88" r="21" fill="var(--btn)" stroke="var(--panel)" strokeWidth="4" />
        <path
          d="m167 88 5.5 5.5 11-11"
          stroke="white"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </div>
  )
}
