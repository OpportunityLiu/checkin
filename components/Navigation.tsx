import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { parseRoute, routeHash, type ListOptions } from './Routes'

// Store only traversal metadata. Drafts and login sessions never enter browser history.
type Entry = { index: number; scroll: number; parent?: 'list' | 'history'; logDay?: string }

function useRouter() {
  const [route, setRoute] = useState(() => parseRoute(''))
  const current = useRef<Entry>({ index: 0, scroll: 0 })
  const guard = useRef<(() => boolean) | undefined>(undefined)
  const pendingBack = useRef<boolean | string>(false)
  const restore = useRef<number | undefined>(undefined)

  useEffect(() => {
    const previous = history.scrollRestoration
    history.scrollRestoration = 'manual'
    // Every view is a fragment on the same Next.js page. Preserve its router
    // state even when a user types a fragment, which creates an empty entry.
    const pageState = history.state
    const stored: Entry | undefined = pageState?.checkin
    if (stored) current.current = stored
    else history.replaceState({ ...history.state, checkin: current.current }, '')
    setRoute(parseRoute(location.hash))

    function pop() {
      const from = current.current
      let next: Entry | undefined = history.state?.checkin
      // A typed fragment or a native same-document link has no app metadata.
      if (!next) {
        next = { index: from.index + 1, scroll: 0 }
        history.replaceState({ ...pageState, checkin: next }, '')
      }
      if (next.index === from.index) return
      if (!pendingBack.current && guard.current && !guard.current()) {
        // popstate cannot be cancelled. Stay mounted and undo the traversal.
        history.go(from.index - next.index)
        return
      }
      if (typeof pendingBack.current === 'string') {
        const hash = pendingBack.current
        if (parseRoute(hash).view.kind === 'list') next = { ...next, parent: undefined }
        history.replaceState({ ...history.state, checkin: next }, '', hash)
      }
      pendingBack.current = false
      current.current = next
      restore.current = next.scroll
      setRoute(parseRoute(location.hash))
    }
    window.addEventListener('popstate', pop)
    return () => {
      history.scrollRestoration = previous
      window.removeEventListener('popstate', pop)
    }
  }, [])

  useLayoutEffect(() => {
    if (restore.current !== undefined) {
      window.scrollTo(0, restore.current)
      restore.current = undefined
    }
  }, [route])

  function href(path: string) {
    return routeHash(path, path.split('/')[0] === route.tab ? route : undefined)
  }

  function write(hash: string, replace: boolean) {
    const next = parseRoute(hash)
    if (next.path === route.path && next.query === route.query && next.filter === route.filter) return
    const entry = current.current
    const scroll = next.tab === route.tab && next.view.kind !== 'editor' ? window.scrollY : 0
    if (!replace) {
      history.replaceState({ ...history.state, checkin: { ...entry, scroll: window.scrollY } }, '')
    }
    const parent = replace ? entry.parent : route.view.kind === 'history' ? 'history' : 'list'
    current.current = {
      index: replace ? entry.index : entry.index + 1,
      scroll,
      parent: next.view.kind === 'list' ? undefined : parent,
    }
    history[replace ? 'replaceState' : 'pushState']({ ...history.state, checkin: current.current }, '', hash)
    restore.current = scroll
    setRoute(next)
  }

  function navigate(path: string) {
    if (!guard.current || guard.current()) write(href(path), false)
  }

  function replace(path: string) {
    write(href(path), true)
  }

  function updateList(change: Partial<ListOptions>) {
    write(routeHash(route.path, { ...route, ...change }), true)
  }

  // Direct links have no known parent. Closing one must stay inside Checkin.
  function close(saved = false) {
    if (pendingBack.current || (!saved && guard.current && !guard.current())) return
    if (!current.current.parent) return replace(route.tab)
    pendingBack.current = true
    history.back()
  }

  // An edit opened from a run already has that drawer one step behind it.
  // Return to that entry instead of stacking two copies after save-and-run.
  function finishTask(path: string) {
    if (current.current.parent !== 'history') return replace(path)
    pendingBack.current = href(path)
    history.back()
  }

  // The timeline has its own scrolling pane. A date survives changing row heights.
  function rememberLogDay(day: string) {
    current.current.logDay = day
  }

  return {
    route,
    href,
    navigate,
    replace,
    updateList,
    close,
    finishTask,
    guard,
    rememberLogDay,
    logDay: current.current.logDay,
  }
}

const Navigation = createContext<ReturnType<typeof useRouter> | null>(null)

export function NavigationProvider({ children }: { children: ReactNode }) {
  return <Navigation.Provider value={useRouter()}>{children}</Navigation.Provider>
}

export function useNavigation() {
  const value = useContext(Navigation)
  if (!value) throw new Error('缺少导航上下文')
  return value
}

export function NavLink({ to, ...props }: Omit<ComponentProps<'a'>, 'href' | 'onClick'> & { to: string }) {
  const { navigate, href } = useNavigation()
  return (
    <a
      {...props}
      href={href(to)}
      onClick={(event) => {
        if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        navigate(to)
      }}
    />
  )
}

export function useLeaveGuard(dirty: boolean, saving: boolean, message: string) {
  const { guard } = useNavigation()
  useLayoutEffect(() => {
    if (!dirty && !saving) return
    guard.current = () => !saving && window.confirm(message)
    function leave(event: BeforeUnloadEvent) {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', leave)
    return () => {
      guard.current = undefined
      window.removeEventListener('beforeunload', leave)
    }
  }, [dirty, saving, message, guard])
}
