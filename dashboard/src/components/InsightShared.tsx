import { useCallback, useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import Button from './ui/Button'
import { LoadingBlock } from './ui/Skeleton'

export interface FetchState<T> {
  data: T | null
  loading: boolean
  error: string | null
  reload: () => void
}

/** Load data on mount and whenever `deps` change. */
export function useFetch<T>(fn: () => Promise<T>, deps: unknown[]): FetchState<T> {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    let live = true
    setLoading(true)
    fn()
      .then((d) => {
        if (!live) return
        setData(d)
        setError(null)
      })
      .catch((e: unknown) => {
        if (live) setError(e instanceof Error ? e.message : 'Request failed')
      })
      .finally(() => {
        if (live) setLoading(false)
      })
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])

  return { data, loading, error, reload }
}

/** Standard loading / error / empty wrapper. */
export function StateView<T>({
  state,
  isEmpty,
  empty,
  children,
}: {
  state: FetchState<T>
  isEmpty?: (d: T) => boolean
  empty: string
  children: (d: T) => ReactNode
}) {
  if (state.loading && state.data === null) return <LoadingBlock />
  if (state.error && state.data === null)
    return (
      <div className="state-box error-text" role="alert">
        {state.error}{' '}
        <Button variant="secondary" size="sm" onClick={state.reload}>
          Retry
        </Button>
      </div>
    )
  if (state.data === null || (isEmpty ? isEmpty(state.data) : false))
    return <div className="state-box muted">{empty}</div>
  return <>{children(state.data)}</>
}

export function UtilBar({ pct, label }: { pct: number | null | undefined; label: string }) {
  const v = pct == null ? 0 : Math.max(0, Math.min(100, pct))
  const tone = v >= 85 ? 'danger' : v >= 60 ? 'warn' : 'ok'
  return (
    <div className="util" title={`${label}: ${pct == null ? 'n/a' : pct.toFixed(1) + '%'}`}>
      <div className={`util-fill ${tone}`} style={{ width: `${v}%` }} />
    </div>
  )
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'imminent'
  const s = Math.round(seconds)
  const m = Math.floor(s / 60)
  const h = Math.floor(m / 60)
  if (h > 0) return `${h}h ${m % 60}m`
  if (m > 0) return `${m}m ${s % 60}s`
  return `${s}s`
}
