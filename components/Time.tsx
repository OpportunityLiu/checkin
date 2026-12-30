import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

function formatters(timeZone: string) {
  const options: Intl.DateTimeFormatOptions = {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }
  return {
    timeZone,
    day: new Intl.DateTimeFormat('sv-SE', { timeZone }).format,
    date: new Intl.DateTimeFormat('zh-CN', { ...options, month: '2-digit', day: '2-digit' }).format,
    clock: new Intl.DateTimeFormat('zh-CN', options).format,
  }
}

const Time = createContext<ReturnType<typeof formatters> | null>(null)

export function TimeProvider({ timeZone, children }: { timeZone?: string; children: ReactNode }) {
  const value = useMemo(() => (timeZone ? formatters(timeZone) : null), [timeZone])
  return <Time.Provider value={value}>{children}</Time.Provider>
}

export function useTime() {
  const value = useContext(Time)
  if (!value) throw new Error('缺少服务端时区')
  return value
}

export function useToday() {
  const { day } = useTime()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return day(now)
}
