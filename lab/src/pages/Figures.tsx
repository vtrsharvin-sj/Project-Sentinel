import { Download, ImageOff } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { publicUrl } from '../lib/download'

export interface FigureEntry {
  id: string
  title: string
  caption: string
  provenance: 'real' | 'simulated' | 'mixed'
  /** Where the numbers come from, in plain words. */
  source: string
  png: string
  svg: string
  group?: string
}

export interface Manifest {
  generated: string
  figures: FigureEntry[]
}

const PROV: Record<FigureEntry['provenance'], { text: string; cls: string }> = {
  real: { text: 'Real measurements', cls: 'ok' },
  mixed: { text: 'Real + simulated', cls: 'info' },
  simulated: { text: 'Simulated data', cls: 'warn' },
}

/** Accept only a manifest of the expected shape; the file is static but never assumed correct. */
export function parseManifest(raw: unknown): Manifest | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as { generated?: unknown; figures?: unknown }
  if (!Array.isArray(m.figures)) return null
  const figures: FigureEntry[] = []
  for (const f of m.figures) {
    if (typeof f !== 'object' || f === null) continue
    const x = f as Record<string, unknown>
    const ok = ['id', 'title', 'caption', 'source', 'png', 'svg'].every((k) => typeof x[k] === 'string')
    const prov = x.provenance === 'real' || x.provenance === 'mixed' || x.provenance === 'simulated' ? x.provenance : null
    if (!ok || !prov || /^[a-z]+:|\.\./i.test(String(x.png)) || /^[a-z]+:|\.\./i.test(String(x.svg))) continue
    figures.push({ id: String(x.id), title: String(x.title), caption: String(x.caption), source: String(x.source), png: String(x.png), svg: String(x.svg), provenance: prov, group: typeof x.group === 'string' ? x.group : undefined })
  }
  return { generated: typeof m.generated === 'string' ? m.generated : '', figures }
}

export function FiguresPage() {
  const [manifest, setManifest] = useState<Manifest | null>(null)
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading')

  useEffect(() => {
    document.title = 'Figures · Sentinel Lab'
    let alive = true
    fetch(publicUrl('figures/manifest.json'), { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j) => {
        if (!alive) return
        const m = parseManifest(j)
        setManifest(m)
        setState(m ? 'ready' : 'error')
      })
      .catch(() => alive && setState('error'))
    return () => {
      alive = false
    }
  }, [])

  const groups = manifest ? [...new Set(manifest.figures.map((f) => f.group ?? 'Figures'))] : []

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Matplotlib view</h1>
          <p>
            Pre-rendered figures made with Matplotlib by <code>lab/scripts/make_figures.py</code>. Each one says whether its numbers are real measurements from the Sentinel project or come from the Lab's own engine (generated, not measured), in which case they are labelled simulated.
          </p>
        </div>
        <Link className="btn" to="/playground">
          Export your own run as a script
        </Link>
      </div>
      {state === 'loading' && <div className="card empty">Loading figures…</div>}
      {state === 'error' && (
        <div className="card empty">
          <ImageOff size={36} aria-hidden />
          <h3>Figures are not available</h3>
          <p>
            The figure files were not found. They are generated with <code>python lab/scripts/make_figures.py</code> and stored in <code>lab/public/figures/</code>.
          </p>
        </div>
      )}
      {state === 'ready' &&
        manifest &&
        groups.map((g) => (
          <section key={g} aria-label={g} style={{ marginBottom: 'var(--space-5)' }}>
            {groups.length > 1 && <h2 style={{ margin: 'var(--space-4) 0 var(--space-3)' }}>{g}</h2>}
            <div className="fig-grid">
              {manifest.figures
                .filter((f) => (f.group ?? 'Figures') === g)
                .map((f) => (
                  <figure key={f.id} className="card fig-card" style={{ margin: 0 }}>
                    <div className="card-head">
                      <h3>{f.title}</h3>
                      <span className={`badge ${PROV[f.provenance].cls}`}>{PROV[f.provenance].text}</span>
                    </div>
                    <a href={publicUrl(f.png)} target="_blank" rel="noreferrer" aria-label={`Open ${f.title} at full size`}>
                      <img src={publicUrl(f.png)} alt={`${f.title}. ${f.caption}`} loading="lazy" width={1100} height={620} />
                    </a>
                    <figcaption>
                      <p className="small">{f.caption}</p>
                      <p className="small muted">Data: {f.source}</p>
                      <div className="row">
                        <a className="btn sm" href={publicUrl(f.png)} download>
                          <Download size={14} aria-hidden /> PNG
                        </a>
                        <a className="btn sm" href={publicUrl(f.svg)} download>
                          <Download size={14} aria-hidden /> SVG
                        </a>
                      </div>
                    </figcaption>
                  </figure>
                ))}
            </div>
          </section>
        ))}
      {state === 'ready' && manifest?.generated && <p className="small muted">Generated {manifest.generated}.</p>}
    </div>
  )
}
