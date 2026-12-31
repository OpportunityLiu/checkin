import { useEffect, useState } from 'react'
import { Clock3 } from 'lucide-react'
import { useTime } from './Time'
import type { OperationClock } from './useOperation'
import styles from './LoginDialog.module.css'

const preferenceKey = 'checkin.operationLayout'
const compact = '(max-width: 850px), (max-height: 560px)'
const defaults = { devtools: false, console: false, width: 60, height: 70 }
const clamp = (percent: number) => Math.max(25, Math.min(75, Math.round(percent)))

function loadLayout() {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) || 'null')
    if (saved)
      return {
        devtools: saved.devtools === true,
        console: saved.console === true,
        width: Number.isFinite(saved.width) ? clamp(saved.width) : defaults.width,
        height: Number.isFinite(saved.height) ? clamp(saved.height) : defaults.height,
      }
  } catch {}
  return defaults
}

export function useOperationLayout() {
  const [layout, setLayout] = useState(loadLayout)
  const [mobile, setMobile] = useState(() => matchMedia(compact).matches)
  const [tab, setTab] = useState<'web' | 'devtools' | 'console'>('web')
  const web = !mobile || tab === 'web'
  const devtools = mobile ? tab === 'devtools' : layout.devtools
  const console = mobile ? tab === 'console' : layout.console
  const [mounted, setMounted] = useState(devtools)
  useEffect(() => {
    if (devtools) setMounted(true)
  }, [devtools])
  useEffect(() => {
    const size = matchMedia(compact)
    const update = () => setMobile(size.matches)
    size.addEventListener('change', update)
    return () => size.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    try {
      localStorage.setItem(preferenceKey, JSON.stringify(layout))
    } catch {}
  }, [layout])
  function choose(panel: typeof tab) {
    if (mobile) setTab(panel)
    else if (panel !== 'web') setLayout((prev) => ({ ...prev, [panel]: !prev[panel] }))
  }
  return {
    web,
    devtools,
    console,
    mobile,
    choose,
    mounted,
    width: layout.width,
    height: layout.height,
    resize: (axis: 'width' | 'height', value: number) =>
      setLayout((prev) => ({ ...prev, [axis]: clamp(value) })),
  }
}

export function Divider({
  axis,
  layout,
}: {
  axis: 'width' | 'height'
  layout: ReturnType<typeof useOperationLayout>
}) {
  const vertical = axis === 'width'
  const orientation = vertical ? 'vertical' : 'horizontal'
  const reset = () => layout.resize(axis, defaults[axis])
  return (
    <div
      className={styles.divider}
      role="separator"
      tabIndex={0}
      aria-label={vertical ? '调整网页和 DevTools 宽度' : '调整控制台高度'}
      aria-orientation={orientation}
      aria-valuemin={25}
      aria-valuemax={75}
      aria-valuenow={layout[axis]}
      title="拖动调整尺寸，双击恢复默认"
      onDoubleClick={reset}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.preventDefault()
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
        const rect = e.currentTarget.parentElement!.getBoundingClientRect()
        const offset = vertical ? e.clientX - rect.left : e.clientY - rect.top
        layout.resize(axis, (offset / rect[axis]) * 100)
      }}
      onKeyDown={(e) => {
        const prev = vertical ? 'ArrowLeft' : 'ArrowUp'
        const next = vertical ? 'ArrowRight' : 'ArrowDown'
        if (e.key === 'Enter') return reset()
        if (e.key !== prev && e.key !== next) return
        e.preventDefault()
        layout.resize(axis, layout[axis] + (e.key === next ? 2 : -2))
      }}
    />
  )
}

export function Deadline({ timer }: { timer: OperationClock }) {
  const { clock, timeZone } = useTime()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(interval)
  }, [])
  const idle = timer.idleAt < timer.deadline
  const seconds = Math.max(0, Math.ceil((Math.min(timer.idleAt, timer.deadline) - now - timer.offset) / 1000))
  const remaining =
    String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
  const warn = seconds <= 60
  return (
    <>
      <span className={styles.deadline} data-expiring={warn} title="无操作 15 分钟自动结束，最长 60 分钟">
        <Clock3 size={14} />
        {idle ? '空闲剩余' : '剩余'} {remaining}
        <span>
          最晚 {timeZone} {clock(timer.deadline)} 结束
        </span>
      </span>
      {warn && (
        <strong className={styles.warning} role="alert">
          {idle ? '即将因空闲结束，点击或输入可继续操作。' : '即将达到 60 分钟上限，请及时保存并退出。'}
        </strong>
      )}
    </>
  )
}
