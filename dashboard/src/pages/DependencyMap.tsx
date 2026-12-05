import { useMemo, useState } from 'react'
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import ServiceDrawer from '../components/ServiceDrawer'
import { EmptyState, Icons, LoadingBlock, PageHeader, StatusPill } from '../components/ui'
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

const COL_W = 240
const ROW_H = 130

interface ServiceNodeData extends Record<string, unknown> {
  name: string
  health: HealthState
  cpu?: number
  p95?: number
}

function ServiceNode({ data }: NodeProps<Node<ServiceNodeData>>) {
  const color = HEALTH_COLORS[data.health]
  return (
    <div className={`flow-node status-${data.health}`} style={{ borderColor: color, boxShadow: `0 0 14px ${color}55` }}>
      <Handle type="target" position={Position.Top} />
      <div className="flow-node-name">
        <span className="status-dot" style={{ background: color }} />
        {data.name}
      </div>
      <div className="flow-node-health" style={{ color }}>
        {data.health}
      </div>
      <div className="flow-node-badges">
        <span className="badge">CPU {fmtNum(data.cpu, 0, '%')}</span>
        <span className="badge">p95 {fmtNum(data.p95, 0, ' ms')}</span>
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  )
}

const nodeTypes = { service: ServiceNode }

/** Hierarchical layout: row = depth from the graph API, columns centred per row. */
export function layoutGraph(
  graph: GraphResponse,
  metrics: Record<string, Record<string, number>>,
): { nodes: Node<ServiceNodeData>[]; edges: Edge[] } {
  const health = new Map(graph.nodes.map((n) => [n.id, normalizeHealth(n.health)]))
  const levelOf = (d: number) => d
  const rows = new Map<number, string[]>()
  for (const n of graph.nodes) {
    const l = levelOf(n.depth ?? 0)
    rows.set(l, [...(rows.get(l) ?? []), n.id])
  }
  const nodes: Node<ServiceNodeData>[] = []
  for (const [level, ids] of rows) {
    ids.sort()
    ids.forEach((id, i) => {
      nodes.push({
        id,
        type: 'service',
        position: { x: (i - (ids.length - 1) / 2) * COL_W, y: level * ROW_H },
        data: {
          name: id,
          health: health.get(id) ?? 'unknown',
          cpu: metrics[id]?.cpu_percent,
          p95: metrics[id]?.p95_latency_ms,
        },
      })
    })
  }
  const edges: Edge[] = graph.edges.map((e) => {
    const failing = ['degraded', 'down'].includes(health.get(e.target) ?? '')
    const color = failing ? HEALTH_COLORS[health.get(e.target) as HealthState] : '#7a8aa8'
    return {
      id: `${e.source}->${e.target}`,
      source: e.source,
      target: e.target,
      animated: failing,
      style: { stroke: color, strokeWidth: failing ? 2.5 : 1.5 },
      markerEnd: { type: MarkerType.ArrowClosed, color },
    }
  })
  return { nodes, edges }
}

export default function DependencyMap() {
  const [selected, setSelected] = useState<string | null>(null)
  const services = useStore((s) => s.services)
  const { data, error, loading } = usePolling(fetchGraph, 3000)

  const metrics = useMemo(() => {
    const out: Record<string, Record<string, number>> = {}
    for (const s of services) {
      const m = (s as { metrics?: unknown }).metrics
      if (m && typeof m === 'object') out[s.name] = m as Record<string, number>
    }
    return out
  }, [services])

  const layout = useMemo(() => (data ? layoutGraph(data, metrics) : null), [data, metrics])

  return (
    <div className="dep-map">
      <PageHeader
        icon={Icons.Network}
        title="Dependency map"
        description="Shows which services rely on which. If one breaks, the ones that depend on it are affected too."
      />
      <div className="legend" aria-label="Colour key">
        {(Object.keys(HEALTH_COLORS) as HealthState[]).map((h) => (
          <StatusPill key={h} tone={h === 'healthy' ? 'healthy' : h === 'degraded' ? 'warning' : h === 'down' ? 'critical' : 'neutral'} label={h} />
        ))}
      </div>
      <div className="flow-wrap card">
        {loading && !data ? (
          <div style={{ padding: 16 }}><LoadingBlock label="Loading dependency graph…" lines={4} /></div>
        ) : error && !data ? (
          <EmptyState icon={Icons.AlertCircle} title="Couldn't load the map" description={error} />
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
            nodesDraggable={false}
            nodesConnectable={false}
            proOptions={{ hideAttribution: true }}
            onNodeClick={(_, n) => setSelected(n.id)}
          >
            <Background color="var(--color-border)" gap={20} />
            <Controls showInteractive={false} />
          </ReactFlow>
        )}
      </div>
      {selected && <ServiceDrawer service={selected} onClose={() => setSelected(null)} />}
    </div>
  )
}

