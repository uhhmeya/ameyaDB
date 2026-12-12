import type { Explain, FailRow, Summary } from './hooks/useRelay.tsx'
import { fmtMs, fmtMsShort, fmtPct, fmtThousands } from './charts/scale.ts'

export const PHASES: { key: string, label: string }[] = [
    { key: 'lock', label: 'LOCK' },
    { key: 'replication', label: 'QUORUM' },
    { key: 'outside', label: 'LEADER → CLIENT' },
]

// the causes too vague on their own: split them by what was going on (which gray failure, snapshot or log)
const SPLIT_CAUSES = ['slow_commits', 'catching_up']

export type Stat = { name: string, value: string, about?: string }

export function turnedAway(row: FailRow): boolean {
    return row.turned_away ?? row.outcome === 'redirect'
}

export function causeParts(explain: Explain, key: string): [string, number][] {
    if (!SPLIT_CAUSES.includes(key)) return []
    const parts: Record<string, number> = {}
    for (const [t0, t1, cause, tag] of explain.segments) {
        if (cause === key && tag) parts[tag] = (parts[tag] ?? 0) + (t1 - t0)
    }
    return Object.entries(parts).sort((a, b) => b[1] - a[1]).map(([tag, seconds]) => [tag.split('+').join(' + '), seconds])
}

export function ackRateOf(summary: Summary): number | null {
    const writes = summary.explain?.writes
    // runs saved before the ack rate existed: work it out from the writes that weren't acked
    const failed = writes?.failed.rows.filter(row => !turnedAway(row)).reduce((sum, row) => sum + row.count, 0) ?? 0
    return summary.metrics.ack_rate ?? (writes ? writes.throughput.acked / Math.max(1, writes.throughput.acked + failed) : null)
}

export function statsOf(summary: Summary): Stat[] {
    const { metrics, explain } = summary
    const failover = explain?.failover
    const lost = failover?.outages ? `median of ${failover.outages} lost leaders` : undefined
    const ms = (value: number | null | undefined) => value === null || value === undefined ? '–' : fmtMsShort(value)
    const ackRate = ackRateOf(summary)

    const stats: (Stat | null)[] = [
        { name: 'availability', value: fmtPct(metrics.availability), about: 'share of the time a leader was possible that the cluster was acking writes' },
        { name: 'downtime', value: metrics.oos == null ? '–' : `${metrics.oos.toFixed(1)}s`,
          about: 'every gap of over 100ms with no write acked while a leader was possible, added up' },
        metrics.no_leader != null ? { name: 'no leader possible', value: `${metrics.no_leader.toFixed(1)}s`,
                                      about: 'time the faults left no node up and linked both ways to 2 others: not downtime, and left out of availability' } : null,
        { name: 'ack rate', value: fmtPct(ackRate), about: 'acked client writes out of the ones that went into a log or got no answer' },
        { name: 'acks per second', value: String(Math.round(metrics.writes_per_sec ?? 0)) },
        { name: 'p50 latency', value: ms(metrics.p50) },
        { name: 'p99 latency', value: ms(metrics.p99) },
        { name: 'max latency', value: ms(metrics.max) },
        { name: 'elections', value: String(metrics.elections ?? 0) },
        failover?.detect_ms != null ? { name: 'failure detection latency', value: fmtMs(failover.detect_ms),
                                        about: `the time between a leader dying and at least one node noticing, ${lost}` } : null,
        failover?.delay_ms != null ? { name: 'election delay', value: fmtMs(failover.delay_ms),
                                       about: `the time between at least one node noticing the death of a leader and a viable node starting an election, ${lost}` } : null,
        failover?.election_ms != null ? { name: 'election latency', value: fmtMs(failover.election_ms),
                                          about: `the time between a viable node starting an election and winning one, ${lost}` } : null,
        failover?.outages ? { name: 'failover', value: fmtMs(failover.back_ms), about: `leader lost until writes were acked again, ${lost}` } : null,
        summary.verdict === 'AGREE' ? { name: 'writes processed', value: fmtThousands(Math.min(...summary.nodes.map(node => node?.applied ?? 0))),
                                        about: "log entries applied on all 5 nodes, incl. each new leader's no-op" } : null,
    ]
    return stats.filter((stat): stat is Stat => stat !== null)
}
