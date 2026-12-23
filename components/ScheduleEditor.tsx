import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { distribution } from '@/lib/distribution'
import { MAX_POINTS, type Schedule, type SchedulePoint } from '@/lib/types'
import { useTime } from './Time'
import s from './ScheduleEditor.module.css'

const fields = [
  ['sigma', '正态标准差'],
  ['tau', '指数平均延迟'],
  ['before', '最多提前'],
  ['after', '最多延后'],
] as const

const toMinute = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
const pad = (n: number) => String(n).padStart(2, '0')
const hhmm = (minutes: number) => pad(Math.floor(minutes / 60)) + ':' + pad(minutes % 60)
function tick(seconds: number) {
  return hhmm(Math.floor(seconds / 60)) + (seconds % 60 ? ':' + pad(seconds % 60) : '')
}

function valid(p: SchedulePoint) {
  return (
    /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(p.time) &&
    fields.every(([key]) => Number.isInteger(p[key]) && p[key] >= 0 && p[key] <= 1439)
  )
}

export function scheduleError({ points }: Schedule) {
  const invalid = points.findIndex((p) => !valid(p))
  if (invalid >= 0) return '请检查第 ' + (invalid + 1) + ' 个时间点，参数须为 0 到 1439 之间的整数分钟。'
  if (new Set(points.map((p) => p.time)).size !== points.length) return '每天的基准时间不能重复。'
  return ''
}

// Keep the peak when even the entire distribution fits in a few screen pixels.
function curve(point: SchedulePoint) {
  const { start, weights } = distribution(point)
  const end = start + weights.length - 1
  const base = toMinute(point.time) * 60
  if (start === end) return { start, end, marker: 50, path: 'M50 100 V8' }
  const width = Math.min(480, end - start)
  const bins = new Float64Array(width + 1)
  let peak = 0
  for (let i = 0; i < weights.length; i++) {
    const bin = Math.round((i * width) / (end - start))
    bins[bin] = Math.max(bins[bin], weights[i])
    peak = Math.max(peak, weights[i])
  }
  const path = Array.from(
    bins,
    (value, i) => ((i / width) * 100).toFixed(2) + ' ' + (100 - (value / peak) * 92).toFixed(2),
  )
  return { start, end, marker: ((base - start) / (end - start)) * 100, path: 'M' + path.join(' L') }
}

function Preview({ point }: { point: SchedulePoint }) {
  const { start, end, marker, path } = useMemo(() => curve(point), [point])
  const fixed = start === end
  return (
    <figure className={s.chart}>
      <figcaption>
        触发概率分布
        <span>{fixed ? '固定触发' : '基准 ' + point.time}</span>
      </figcaption>
      <svg aria-label="触发概率分布" role="img" viewBox="0 0 100 100" preserveAspectRatio="none">
        <title>{fixed ? '固定在 ' + point.time : tick(start) + ' 至 ' + tick(end) + ' 的相对触发概率'}</title>
        {!fixed && (
          <>
            <path d={path + ' V100 H0 Z'} fill="currentColor" opacity="0.13" />
            <path className={s.marker} d={'M' + marker + ' 0 V100'} vectorEffect="non-scaling-stroke" />
          </>
        )}
        <path d={path} stroke="currentColor" fill="none" strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className={s.axis}>
        {fixed ? (
          <b>{point.time}</b>
        ) : (
          <>
            <span>{tick(start)}</span>
            {marker > 25 && marker < 75 && <b style={{ left: marker + '%' }}>{point.time}</b>}
            <span>{tick(end)}</span>
          </>
        )}
      </div>
    </figure>
  )
}

type Props = {
  schedule: Schedule
  onChange: (value: Schedule) => void
}

export default function ScheduleEditor({ schedule, onChange }: Props) {
  const { timeZone } = useTime()
  const { points } = schedule
  const [index, setIndex] = useState(0)
  const point = points[index]
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const list = selected.current?.parentElement
    if (list && list.scrollHeight > list.clientHeight) selected.current?.scrollIntoView({ block: 'nearest' })
  }, [index, points.length])
  const error = scheduleError(schedule)
  function change(patch: Partial<SchedulePoint>) {
    onChange({ points: points.map((p, i) => (i === index ? { ...p, ...patch } : p)) })
  }
  function add() {
    const taken = new Set(points.map((p) => p.time))
    let minutes = (toMinute(point.time) + 240) % MAX_POINTS
    while (taken.has(hhmm(minutes))) minutes = (minutes + 1) % MAX_POINTS
    setIndex(points.length)
    onChange({ points: [...points, { ...point, time: hhmm(minutes) }] })
  }
  function remove() {
    setIndex(Math.max(index - 1, 0))
    onChange({ points: points.filter((_, i) => i !== index) })
  }

  return (
    <section className={s.editor} aria-label="每日时间点">
      <div className={s.head}>
        <strong>每日时间点</strong>
        <small>{timeZone}</small>
        <button
          type="button"
          onClick={add}
          aria-label="添加时间点"
          title="沿用当前参数添加时间点"
          disabled={!!error || points.length >= MAX_POINTS}
        >
          <Plus size={15} />
          添加时间点
        </button>
      </div>
      <div className={s.row}>
        <div className={s.points}>
          {points.map((p, i) => (
            <button
              type="button"
              key={i}
              ref={i === index ? selected : null}
              onClick={() => setIndex(i)}
              aria-label={'选择 ' + (p.time || '第 ' + (i + 1) + ' 个时间点')}
              aria-pressed={i === index}
              data-invalid={!valid(p)}
            >
              {p.time || '--:--'}
            </button>
          ))}
        </div>
        <button
          type="button"
          aria-label="移除时间点"
          title="移除当前时间点"
          disabled={points.length === 1}
          onClick={remove}
        >
          <Trash2 size={16} />
        </button>
      </div>
      <div className={s.parameters}>
        <label>
          基准时间
          <input
            aria-label="基准时间"
            type="time"
            required
            value={point.time}
            onChange={(e) => change({ time: e.target.value })}
          />
        </label>
        {fields.map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              aria-label={label}
              type="number"
              inputMode="numeric"
              min={0}
              max={1439}
              step={1}
              required
              value={Number.isFinite(point[key]) ? point[key] : ''}
              onChange={(e) => change({ [key]: e.target.valueAsNumber })}
            />
          </label>
        ))}
      </div>
      <p>参数单位为分钟。标准差和平均延迟都填 0 时按基准时间触发，范围不跨日。</p>
      {error ? <p role="alert">{error}</p> : <Preview point={point} />}
    </section>
  )
}
