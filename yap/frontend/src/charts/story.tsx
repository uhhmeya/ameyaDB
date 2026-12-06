import { Fragment } from 'react'
import type { Explain, FailRow, SlowPart, WriteStory } from '../hooks/useRelay.tsx'
import { causeParts, PHASES, turnedAway } from '../report.ts'
import { fmtMsShort, fmtNum, fmtPct, fmtSecs, fmtThousands } from './scale.ts'

const BAND_NAMES: Record<string, string> = {
    'p50': 'typical (p50)', 'p90': 'p90', 'p99': 'p99', 'p99.9': 'p99.9', 'max': 'slowest write',
}

export function causeInfo(explain: Explain | undefined, key: string) {
    return explain?.causes.find(cause => cause.key === key)
}

function orList(items: string[]): string {
    return items.length > 1 ? `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}` : items.join('')
}

export function CausesTable({ explain }: { explain: Explain }) {
    const rows = explain.causes.filter(cause => cause.seconds > 0).sort((a, b) => b.seconds - a.seconds)
    if (rows.length === 0) return <p className="quiet">no downtime: acks never stopped for over 100ms while a leader was possible</p>
    // slow commits comes in too many combinations to list: name what it is made of under the table instead
    const slowMadeOf = Array.from(new Set(causeParts(explain, 'slow_commits').flatMap(([part]) => part.split(' + '))))

    return (
        <>
            <div className="table-scroll">
                <table className="grid-table story">
                    <thead>
                        <tr><th>cause</th><th className="num">time</th><th className="num">share</th><th className="num">outages</th><th className="num">longest</th></tr>
                    </thead>
                    <tbody>
                        {rows.map(row => (
                            <Fragment key={row.key}>
                                <tr>
                                    <td title={row.fix}>{row.label}{row.key === 'slow_commits' && slowMadeOf.length > 0 && <sup>*</sup>}</td>
                                    <td className="num">{fmtSecs(row.seconds)}</td>
                                    <td className="num">{fmtPct(row.seconds / explain.oos)}</td>
                                    <td className="num">{fmtNum(row.outages)}</td>
                                    <td className="num">{fmtSecs(row.longest)}</td>
                                </tr>
                                {row.key !== 'slow_commits' && causeParts(explain, row.key).map(([part, seconds]) => (
                                    <tr key={row.key + part} className="part">
                                        <td>{part}</td>
                                        <td className="num">{fmtSecs(seconds)}</td>
                                        <td className="num">{fmtPct(seconds / explain.oos)}</td>
                                        <td></td><td></td>
                                    </tr>
                                ))}
                            </Fragment>
                        ))}
                    </tbody>
                    <tfoot>
                        <tr><td>all of it</td><td className="num">{fmtSecs(explain.oos)}</td><td className="num">{fmtPct(1)}</td><td className="num">{fmtNum(explain.outages.length)}</td><td></td></tr>
                    </tfoot>
                </table>
            </div>
            {slowMadeOf.length > 0 && <p className="footnote">* slow commits = {orList(slowMadeOf)}, alone or together</p>}
        </>
    )
}

export function ElectionsTable({ explain }: { explain: Explain }) {
    const total = explain.elections.classes.reduce((sum, row) => sum + row.count, 0)
    const refused = Object.entries(explain.votes).filter(([reason]) => reason !== 'ok').sort((a, b) => b[1] - a[1])
    const granted = explain.votes.ok ?? 0
    const REASONS: Record<string, string> = { log_behind: "candidate's log behind", old_term: "candidate's term old", voted_other: 'already voted for another' }

    return (
        <>
            <div className="table-scroll">
                <table className="grid-table story">
                    <thead><tr><th>kind</th><th className="num">started</th><th className="num">won</th></tr></thead>
                    <tbody>
                        {explain.elections.classes.map(row => (
                            <tr key={row.key}>
                                <td title={row.about}>{row.label}</td>
                                <td className={row.key === 'removed_leader' && row.count > 0 ? 'num bad' : 'num'}>{fmtNum(row.count)}</td>
                                <td className="num">{fmtNum(row.won)}</td>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot><tr><td>all of them</td><td className="num">{fmtNum(total)}</td><td className="num">{fmtNum(explain.elections.classes.reduce((sum, row) => sum + row.won, 0))}</td></tr></tfoot>
                </table>
            </div>
            {(granted > 0 || refused.length > 0) && (
                <p className="legend votes">
                    <span><b>{fmtNum(granted)}</b> votes granted</span>
                    {refused.map(([reason, count]) => <span key={reason}><b>{fmtNum(count)}</b> refused, {REASONS[reason] ?? reason}</span>)}
                </p>
            )}
        </>
    )
}

function topDuring(during: Record<string, number>, explain: Explain): string {
    const total = Object.values(during).reduce((sum, value) => sum + value, 0)
    return Object.entries(during).sort((a, b) => b[1] - a[1]).slice(0, 2)
        .map(([key, count]) => `${causeInfo(explain, key)?.label ?? key} ${fmtPct(count / total)}`).join(', ')
}

export function FailedWrites({ writes, explain }: { writes: WriteStory, explain: Explain }) {
    const ANSWERS: Record<string, string> = { idk: '“I don’t know”', timeout: 'no answer in 2.5 s' }
    // a redirect, or a node that knew no leader, turned the write away before any leader had it: only the rest count here
    const groups: { outcome: string, rows: FailRow[], total: number }[] = []
    for (const row of writes.failed.rows.filter(row => !turnedAway(row))) {
        let group = groups.find(found => found.outcome === row.outcome)
        if (!group) groups.push(group = { outcome: row.outcome, rows: [], total: 0 })
        group.rows.push(row)
        group.total += row.count
    }
    groups.sort((a, b) => b.total - a.total)
    if (groups.length === 0) return <p className="quiet">every write sent to a leader was acked</p>

    return (
        <div className="table-scroll">
            <table className="grid-table wide story">
                <thead><tr><th>answer</th><th>why, from the node's own record</th><th className="num">writes</th><th>mostly while</th></tr></thead>
                {groups.map(group => (
                    <tbody key={group.outcome}>
                        {group.rows.map((row, i) => (
                            <tr key={row.reason}>
                                {i === 0 && <td rowSpan={group.rows.length}>{ANSWERS[row.outcome] ?? row.outcome}</td>}
                                <td className="wrap">{row.reason}</td>
                                <td className="num">{fmtNum(row.count)}</td>
                                <td className="wrap">{topDuring(row.during, explain)}</td>
                            </tr>
                        ))}
                    </tbody>
                ))}
            </table>
        </div>
    )
}

function plural(count: number, word: string): string {
    return `${fmtThousands(count)} ${word}${count === 1 ? '' : 's'}`
}

export function LatencyBars({ writes }: { writes: WriteStory }) {
    const { bands, slowest } = writes.latency
    const tenth = writes.latency.slowest_tenth
    if (bands.length === 0) return <p className="quiet">no acked writes with a record from the leader</p>
    const tags = Array.from(new Set([...(tenth?.during ?? []), ...slowest.during].map(row => row.tag)))
    const share = (part: SlowPart | undefined, tag: string, key: 'slow' | 'all') => part?.during.find(row => row.tag === tag)?.[key] ?? 0
    tags.sort((a, b) => (share(tenth, b, 'slow') - share(tenth, a, 'slow')) || (share(slowest, b, 'slow') - share(slowest, a, 'slow')))
    const over = (part: SlowPart) => part.threshold_ms === null ? '' : ` (${fmtMsShort(part.threshold_ms)}+)`

    return (
        <>
            <p className="legend">
                {PHASES.map(phase => <span key={phase.key}><span className={`swatch ph-${phase.key}`} /> {phase.label}</span>)}
            </p>
            <div className="latency-bars" role="table" aria-label="where the time of a write went, at each percentile">
                {bands.map(band => {
                    const sum = PHASES.reduce((total, phase) => total + (band.phases[phase.key] ?? 0), 0) || 1
                    return (
                        <div key={band.name} className="latency-row" role="row">
                            <span className="latency-name" role="rowheader">{BAND_NAMES[band.name] ?? band.name}</span>
                            <span className="stackbar" role="cell">
                                {PHASES.map(phase => {
                                    const value = band.phases[phase.key] ?? 0
                                    // widths follow the time, but no box gets narrower than its own number
                                    return (
                                        <span key={phase.key} className={`stack-seg ph-${phase.key}`} style={{ flexGrow: value }}
                                              title={`${phase.label}: ${fmtMsShort(value)} (${fmtPct(value / sum)})`}>
                                            {fmtMsShort(value)}
                                        </span>
                                    )
                                })}
                            </span>
                            <span className="latency-total" role="cell"><b>{fmtMsShort(band.total_ms)}</b> <small>{plural(band.n, 'write')}</small></span>
                        </div>
                    )
                })}
            </div>
            {slowest.n > 0 && (
                <div className="table-scroll">
                    <table className="grid-table story">
                        <thead><tr><th>going on at the time</th><th className="num">slowest {tenth ? '0.1%' : '1%'}{over(tenth ?? slowest)}</th>{tenth && <th className="num">slowest 1%{over(slowest)}</th>}<th className="num">all writes</th></tr></thead>
                        <tbody>
                            {tags.map(tag => (
                                <tr key={tag}>
                                    <td>{tag}</td>
                                    <td className="num">{fmtPct(share(tenth ?? slowest, tag, 'slow'))}</td>
                                    {tenth && <td className="num">{fmtPct(share(slowest, tag, 'slow'))}</td>}
                                    <td className="num">{fmtPct(share(slowest, tag, 'all'))}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </>
    )
}
