import type { Explain, FailRow, RunHeader, Summary } from './hooks/useRelay.tsx'
import { fmtMs, fmtMsShort, fmtPct, fmtSecs, fmtThousands } from './charts/scale.ts'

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

export function statsOf(summary: Summary): Stat[] {
    const { metrics, explain } = summary
    const writes = explain?.writes
    const failover = explain?.failover
    const lost = failover?.outages ? `median of ${failover.outages} lost leaders` : undefined
    const ms = (value: number | null | undefined) => value === null || value === undefined ? '–' : fmtMsShort(value)

    // runs saved before the ack rate existed: work it out from the writes that weren't acked
    const failed = writes?.failed.rows.filter(row => !turnedAway(row)).reduce((sum, row) => sum + row.count, 0) ?? 0
    const ackRate = metrics.ack_rate ?? (writes ? writes.throughput.acked / Math.max(1, writes.throughput.acked + failed) : null)

    const stats: (Stat | null)[] = [
        { name: 'availability', value: fmtPct(metrics.availability), about: 'share of the time the cluster was acking writes' },
        { name: 'out of service', value: `${(metrics.oos ?? 0).toFixed(1)}s`, about: 'every gap of over 100ms with no write acked, added up' },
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

export function reportText(header: RunHeader, summary: Summary): string {
    const explain = summary.explain
    const flags = Object.keys(header.flags).sort().join(' ') || 'none'
    const lines = [`ameyaDB chaos test ${header.id}: ${summary.passed ? 'passed' : 'FAILED'}, ${Math.round(header.seconds / 60)} min of faults, flags ${flags}`, '']
    const row = (name: string, value: string, indent = 0) => `${' '.repeat(indent)}${name.padEnd(34 - indent)}  ${value}`

    for (const stat of statsOf(summary)) lines.push(row(stat.name, stat.value))
    if (!summary.passed) {
        lines.push('', 'failed checks')
        for (const check of summary.checks.filter(check => check.ok !== true)) lines.push(row(check.name, check.detail, 2))
    }
    if (!explain) return lines.join('\n') + '\n'

    lines.push('', 'why writes stopped')
    for (const cause of explain.causes.filter(cause => cause.seconds > 0).sort((a, b) => b.seconds - a.seconds)) {
        lines.push(row(cause.label, fmtSecs(cause.seconds), 2))
        for (const [part, seconds] of causeParts(explain, cause.key)) lines.push(row(part, fmtSecs(seconds), 4))
    }

    lines.push('', 'elections')
    for (const kind of explain.elections.classes) lines.push(row(kind.label, `${kind.count} started, ${kind.won} won`, 2))

    const writes = explain.writes
    if (writes) {
        lines.push('', `where the time of a write goes (${PHASES.map(phase => phase.label).join(' + ')})`)
        for (const band of writes.latency.bands) {
            lines.push(row(band.name, `${fmtMsShort(band.total_ms)} = ${PHASES.map(phase => fmtMsShort(band.phases[phase.key] ?? 0)).join(' + ')}`, 2))
        }
        for (const [title, away] of [['writes turned away before entering a log', true], ['writes not acked', false]] as const) {
            const rows = writes.failed.rows.filter(failRow => turnedAway(failRow) === away)
            if (rows.length === 0) continue
            lines.push('', title)
            for (const failRow of rows) lines.push(`${String(failRow.count).padStart(8)}  ${failRow.reason}`)
        }
    }
    return lines.join('\n') + '\n'
}
