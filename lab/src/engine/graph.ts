import { SERVICES, type ServiceName } from './types'

/**
 * Dependency graph of the managed services: same shape as config/services.yaml in the real
 * project. Edge A -> B means "A depends on B".
 */
export interface NodeInfo {
  name: ServiceName
  criticality: number
  scalable: boolean
  dependsOn: ServiceName[]
  /** A hard dependency stops its dependents when it fails; a soft one only slows them. */
  hard: ServiceName[]
}

export const NODES: Record<ServiceName, NodeInfo> = {
  gateway: { name: 'gateway', criticality: 1.0, scalable: false, dependsOn: ['orders-api'], hard: ['orders-api'] },
  'orders-api': {
    name: 'orders-api',
    criticality: 0.8,
    scalable: true,
    dependsOn: ['postgres', 'redis'],
    hard: ['postgres'],
  },
  postgres: { name: 'postgres', criticality: 0.9, scalable: false, dependsOn: [], hard: [] },
  redis: { name: 'redis', criticality: 0.5, scalable: false, dependsOn: [], hard: [] },
}

export const EDGES: ReadonlyArray<readonly [ServiceName, ServiceName]> = SERVICES.flatMap((a) =>
  NODES[a].dependsOn.map((b) => [a, b] as const),
)

export class DependencyGraph {
  get nodes(): ServiceName[] {
    return [...SERVICES]
  }

  node(name: ServiceName): NodeInfo {
    return NODES[name]
  }

  /** Services that transitively depend on `s`. */
  ancestors(s: ServiceName): Set<ServiceName> {
    const out = new Set<ServiceName>()
    const stack: ServiceName[] = SERVICES.filter((x) => NODES[x].dependsOn.includes(s))
    while (stack.length) {
      const n = stack.pop() as ServiceName
      if (out.has(n)) continue
      out.add(n)
      stack.push(...SERVICES.filter((x) => NODES[x].dependsOn.includes(n)))
    }
    return out
  }

  /** Services `s` transitively depends on. */
  descendants(s: ServiceName): Set<ServiceName> {
    const out = new Set<ServiceName>()
    const stack: ServiceName[] = [...NODES[s].dependsOn]
    while (stack.length) {
      const n = stack.pop() as ServiceName
      if (out.has(n)) continue
      out.add(n)
      stack.push(...NODES[n].dependsOn)
    }
    return out
  }

  related(a: ServiceName, b: ServiceName): boolean {
    return a === b || this.ancestors(a).has(b) || this.descendants(a).has(b)
  }

  /** Longest path length from a service with no dependents down to `s`. */
  depth(s: ServiceName): number {
    const dependents = SERVICES.filter((x) => NODES[x].dependsOn.includes(s))
    if (dependents.length === 0) return 0
    return 1 + Math.max(...dependents.map((d) => this.depth(d)))
  }

  /** Services with maximal depth among the given ones (sorted, deduplicated). */
  deepest(services: Iterable<ServiceName>): ServiceName[] {
    const names = [...new Set(services)].sort()
    if (names.length === 0) return []
    const depths = names.map((n) => this.depth(n))
    const top = Math.max(...depths)
    return names.filter((_, i) => depths[i] === top)
  }
}

export const graph = new DependencyGraph()
