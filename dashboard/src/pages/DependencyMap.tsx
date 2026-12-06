import { useMemo, useState } from 'react'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import ServiceDrawer from '../components/ServiceDrawer'
import { Badge, Button, EmptyState, Icons, LoadingBlock, PageHeader, StatusPill, type Tone } from '../components/ui'
import {
  HEALTH_COLORS,
  fetchGraph,
  fmtNum,
  normalizeHealth,
  usePolling,
  type GraphResponse,
  type HealthState,
} from '../dashboardData'
import { useStore } from '../store'
import type { ErrorBudget } from '../types'

const COL_W = 260
const ROW_H = 210

export interface ServiceNodeData extends Record<string, unknown> {
  name: string
  health: HealthState
  cpu?: number
  p95?: number
  budget?: ErrorBudget
}

const HEALTH_TONE: Record<HealthState, Tone> = { healthy: 'healthy', degraded: 'warning', down: 'critical', unknown: 'neutral' }
const BUDGET_TONE: Record<ErrorBudget['error_budget_status'], Tone> = { ok: 'healthy', low: 'warning', exhausted: 'critical' }

/** "Error budget 72%" badge label, or null when the backend did not report one. */
export function budgetLabel(b: ErrorBudget | undefined): string | null {
  if (!b || typeof b.error_budget_remaining_pct !== 'number' || !Number.isFinite(b.error_budget_remaining_pct)) return null
  const pct = Math.max(0, Math.min(100, Math.round(b.error_budget_remaining_pct)))
  return b.error_budget_status === 'exhausted' ? 'Error budget used up' : `Error budget ${pct}%`
}

function ServiceNode({ data }: NodeProps<Node<ServiceNodeData>>) {
  const label = budgetLabel(data.budget)
  return (
    <div className={`flow-node status-${data.health}`} data-testid={`node-${data.name}`}>
      <Handle type="target" position={Position.Top} isConnectable={false} />
      <div className="flow-node-name">{data.name}</div>
      <div className="flow-node-health">
        <StatusPill tone={HEALTH_TONE[data.health]} label={data.health} />
      </div>
      <div className="flow-node-badges">
        <span className="badge">CPU {fmtNum(data.cpu, 0, '%')}</span>
        <span className="badge">p95 {fmtNum(data.p95, 0, ' ms')}</span>
      </div>
      {label && data.budget && (
        <div className="flow-node-budget">
          <Badge tone={BUDGET_TONE[data.budget.error_budget_status] ?? 'neutral'} title="How much of the reliability allowance is left. It does not change the status.">
            {label}
          </Badge>
        </div>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} />
    </div>
  )
}

const nodeTypes = { service: ServiceNode }

/** Hierarchical layout: row = depth from the graph API, columns centred per row. */
export function layoutGraph(
  graph: GraphResponse,
  services: { name: string; metrics?: unknown; error_budget?: ErrorBudget }[],
): { nodes: Node<ServiceNodeData>[]; edges: Edge[] } {
  const byName = new Map(services.map((s) => [s.name, s]))
  const health = new Map(graph.nodes.map((n) => [n.id, normalizeHealth(n.health)]))
  const rows = new Map<number, string[]>()
  for (const n of graph.nodes) {
    const l = Number.isFinite(n.depth) ? n.depth : 0
    rows.set(l, [...(rows.get(l) ?? []), n.id])
  }
  const nodes: Node<ServiceNodeData>[] = []
  for (const level of [...rows.keys()].sort((a, b) => a - b)) {
    const ids = rows.get(level) ?? []
    ids.sort()
    ids.forEach((id, i) => {
      const svc = byName.get(id)
      const m = (svc?.metrics && typeof svc.metrics === 'object' ? svc.metrics : {}) as Record<string, number>
      nodes.push({
        id,
        type: 'service',
        position: { x: (i - (ids.length - 1) / 2) * COL_W, y: level * ROW_H },
        // Initial size lets fitView work on the first paint; React Flow replaces it with the measured size.
        initialWidth: 200,
        initialHeight: 140,
        data: { name: id, health: health.get(id) ?? 'unknown', cpu: m.cpu_percent, p95: m.p95_latency_ms, budget: svc?.error_budget },
      })
    })
  }
  const known = new Set(nodes.map((n) => n.id))
  const edges: Edge[] = graph.edges
    .filter((e) => known.has(e.source) && known.has(e.target))
    .map((e) => {
      const failing = ['degraded', 'down'].includes(health.get(e.target) ?? '')
      const color = failing ? HEALTH_COLORS[health.get(e.target) as HealthState] : '#7a8aa8'
      return {
        id: `${e.source}->${e.target}`,
        source: e.source,
        target: e.target,
        animated: failing,
        style: { stroke: color, strokeWidth: failing ? 2.5 : 1.75 },
        markerEnd: { type: MarkerType.ArrowClosed, color },
      }
    })
  return { nodes, edges }
}

export default function DependencyMap() {
  const [selected, setSelected] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const services = useStore((s) => s.services)
  const { data, error, loading } = usePolling(fetchGraph, 3000, [attempt])

  const layout = useMemo(() => (data ? layoutGraph(data, services) : null), [data, services])
  const retry = () => setAttempt((n) => n + 1)

  return (
    <div className="dep-map" data-testid="dependency-map">
      <PageHeader
        icon={Icons.Network}
        title="Dependency map"
        description="Shows which services rely on which. An arrow points from a service to what it needs. If one breaks, the ones that depend on it are affected too."
      />
      <div className="legend" aria-label="Colour key">
        {(Object.keys(HEALTH_COLORS) as HealthState[]).map((h) => (
          <StatusPill key={h} tone={HEALTH_TONE[h]} label={h} />
        ))}
      </div>
      {error && data && (
        <div className="error-banner" role="alert">
          <span>Couldn't refresh the map ({error}). Showing the last data received.</span>
          <Button size="sm" variant="secondary" onClick={retry}>
            Retry
          </Button>
        </div>
      )}
      <div className="flow-wrap card" data-testid="flow-wrap">
        {loading && !data ? (
          <div style={{ padding: 16 }}>
            <LoadingBlock label="Loading dependency graph…" lines={4} />
          </div>
        ) : error && !data ? (
          <EmptyState icon={Icons.AlertCircle} title="Couldn't load the map" description={error} actionLabel="Retry" onAction={retry} />
        ) : !layout || layout.nodes.length === 0 ? (
          <EmptyState
            icon={Icons.Network}
            title="No services to draw yet"
            description="Once services report in, you'll see how they connect here."
            actionLabel="Go to Services"
            actionTo="/overview"
          />
        ) : (
          <ReactFlow
            nodes={layout.nodes}
            edges={layout.edges}
            nodeTypes={nodeTypes}
            fitView
            fitViewOptions={{ padding: 0.2 }}
            minZoom={0.3}
            maxZoom={1.8}
            nodesDraggable={false}
            nodesConnectable={false}
            proOptions={{ hideAttribution: true }}
            onInit={(rf) => void rf.fitView({ padding: 0.2 })}
            onNodeClick={(_, n) => setSelected(n.id)}
            aria-label="Dependency graph of the managed services"
          >
            <Background color="var(--color-border)" gap={20} />
            <Controls showInteractive={false} position="top-right" />
            <MiniMap
              pannable
              zoomable
              ariaLabel="Overview of the graph"
              nodeColor={(n) => HEALTH_COLORS[normalizeHealth((n.data as ServiceNodeData | undefined)?.health)]}
            />
          </ReactFlow>
        )}
      </div>
      {selected && <ServiceDrawer service={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}
