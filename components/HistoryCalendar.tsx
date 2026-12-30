import { CalendarDays, ChevronRight } from 'lucide-react'
import type { HistoryDay } from '@/lib/history'
import { statuses } from './DashboardData'
import s from './History.module.css'
import shared from './Dashboard.module.css'

export const tones = {
  success: '完成',
  failed: '失败',
  attention: '待处理',
  active: '进行中',
  cancelled: '已取消',
}

export function Legend({ label }: { label: string }) {
  return (
    <div className={s.legend} aria-label={label}>
      {Object.entries(tones).map(([tone, name]) => (
        <span key={tone} data-tone={tone}>
          <i />
          {name}
        </span>
      ))}
    </div>
  )
}

export function shortDate(key: string) {
  return Number(key.slice(5, 7)) + ' 月 ' + Number(key.slice(8)) + ' 日'
}

export function HistoryCalendar({
  days,
  today,
  selected,
  onSelect,
  onUnread,
}: {
  days: HistoryDay[]
  today: string
  selected?: string
  onSelect: (id: number) => void
  onUnread: () => void
}) {
  const unread = days.reduce((count, day) => count + day.unread, 0)
  return (
    <section className={s.calendar} aria-label="运行日历">
      <div className={s.range}>
        <CalendarDays size={15} aria-hidden />
        <span>
          {shortDate(days[0].key)} – {shortDate(days.at(-1)!.key)}
        </span>
        {unread > 0 && (
          <button className={s.pending} onClick={onUnread} title="定位最近一条未查看的失败记录">
            <i className={shared.unread} aria-hidden />
            {unread} 条失败待查看 <ChevronRight size={14} aria-hidden />
          </button>
        )}
      </div>
      <div className={s.days}>
        {Array.from('一二三四五六日', (label) => (
          <span key={label} aria-hidden>
            {label}
          </span>
        ))}
        {days.map(({ key, column, records, unread, tone }) => {
          const last = records[0]
          const result = last ? `${records.length} 次运行，最近一次${statuses[last.status]}` : '无记录'
          const label = key + '，' + result + (unread ? `，${unread} 条失败待查看` : '')
          return (
            <button
              key={key}
              data-day={key}
              data-tone={tone}
              disabled={!last}
              style={{ gridColumn: column }}
              aria-current={today === key ? 'date' : undefined}
              aria-pressed={selected === key}
              aria-label={label}
              title={label}
              onClick={() => onSelect(last.id)}
            >
              {key.endsWith('-01') ? Number(key.slice(5, 7)) + '/1' : Number(key.slice(8))}
              {unread > 0 && <i className={shared.unread} data-unread aria-hidden />}
            </button>
          )
        })}
      </div>
      <Legend label="每天最后一次运行的状态" />
    </section>
  )
}
