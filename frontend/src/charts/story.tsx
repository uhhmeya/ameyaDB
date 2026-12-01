import type { Explain, Fault, SlowPart, WriteStory } from '../hooks/useRelay.tsx'
import { fmtMsShort, fmtNum, fmtPct, fmtTime } from './scale.ts'

export const GROUPS: { key: string, label: string }[] = [
    { key: 'raft', label: "Raft's own doing" },
    { key: 'recovery', label: 'recovering from a fault' },
    { key: 'none', label: 'nobody could lead' },
    { key: 'other', label: 'test stalled or unknown' },
]

const PHASES: { key: string, label: string }[] = [
    { key: 'lock', label: 'waiting for the raft lock' },
    { key: 'disk', label: 'writing the leader\'s log' },
    { key: 'replication', label: 'waiting for a majority to store it' },
    { key: 'reply', label: 'sending the reply' },
    { key: 'outside', label: 'outside the leader: network, client' },
]

const BAND_NAMES: Record<string, string> = {
    'p50': 'typical (p50)', 'p90': 'p90', 'p99': 'p99', 'p99.9': 'p99.9', 'max': 'slowest write',
}

function fmtSecs(seconds: number): string {
    return seconds >= 10 ? seconds.toFixed(1) + 's' : seconds >= 0.1 ? seconds.toFixed(2) + 's' : Math.round(seconds * 1000) + 'ms'
}

export function causeInfo(explain: Explain | undefined, key: string) {
    return explain?.causes.find(cause => cause.key === key)
}

export function GroupLegend() {
    return (
        <p className="legend">
            {GROUPS.map(group => <span key={group.key}><span className={`swatch span ${group.key}`} /> {group.label}</span>)}
        </p>
    )
}

export function CausesTable({ explain }: { explain: Explain }) {
    const rows = explain.causes.filter(cause => cause.seconds > 0).sort((a, b) => b.seconds - a.seconds)
    const most = Math.max(1e-9, ...rows.map(row => row.seconds))
    if (rows.length === 0) return <p className="quiet">writes never stopped for longer than 100ms</p>

    return (
        <div className="table-scroll">
            <table className="grid-table wide story">
                <thead>
                    <tr><th>cause</th><th className="num">time</th><th className="bar-col" aria-hidden="true"></th><th className="num">share</th><th className="num">outages</th><th className="num">longest</th></tr>
                </thead>
                <tbody>
                    {rows.map(row => (
                        <tr key={row.key}>
                            <td title={row.fix}><span className={`swatch span ${row.group}`} /> {row.label}</td>
                            <td className="num">{fmtSecs(row.seconds)}</td>
                            <td className="bar-col"><span className="bar-track"><span className={`bar-fill span ${row.group}`} style={{ width: `${(row.seconds / most) * 100}%` }} /></span></td>
                            <td className="num">{fmtPct(row.seconds / explain.oos)}</td>
                            <td className="num">{fmtNum(row.outages)}</td>
                            <td className="num">{fmtSecs(row.longest)}</td>
                        </tr>
                    ))}
                </tbody>
                <tfoot>
                    <tr><td>all of it</td><td className="num">{fmtSecs(explain.oos)}</td><td></td><td className="num">100%</td><td className="num">{fmtNum(explain.outages.length)}</td><td></td></tr>
                </tfoot>
            </table>
        </div>
    )
}

export function ElectionsTable({ explain }: { explain: Explain }) {
    const total = explain.elections.classes.reduce((sum, row) => sum + row.count, 0)
    const most = Math.max(1, ...explain.elections.classes.map(row => row.count))
    const refused = Object.entries(explain.votes).filter(([reason]) => reason !== 'ok').sort((a, b) => b[1] - a[1])
    const granted = explain.votes.ok ?? 0
    const REASONS: Record<string, string> = { log_behind: "candidate's log behind", old_term: "candidate's term old", voted_other: 'already voted for another' }

    return (
        <>
            <div className="table-scroll">
                <table className="grid-table wide story">
                    <thead><tr><th>kind</th><th className="num">started</th><th className="bar-col" aria-hidden="true"></th><th className="num">won</th></tr></thead>
                    <tbody>
                        {explain.elections.classes.map(row => (
                            <tr key={row.key}>
                                <td title={row.about}>{row.label}</td>
                                <td className="num">{fmtNum(row.count)}</td>
                                <td className="bar-col"><span className="bar-track"><span className={`bar-fill ${row.key === 'removed_leader' ? 'span raft' : 'plain'}`} style={{ width: `${(row.count / most) * 100}%` }} /></span></td>
                                <td className="num">{fmtNum(row.won)}</td>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot><tr><td>all of them</td><td className="num">{fmtNum(total)}</td><td></td><td className="num">{fmtNum(explain.elections.classes.reduce((sum, row) => sum + row.won, 0))}</td></tr></tfoot>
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
    const rows = writes.failed.rows
    if (rows.length === 0) return <p className="quiet">every client write was acked</p>
    const most = Math.max(1, ...rows.map(row => row.count))
    const OUTCOMES: Record<string, string> = { idk: '"I don\'t know"', redirect: 'redirected', timeout: 'no answer in 1s' }

    return (
        <div className="table-scroll">
            <table className="grid-table wide story">
                <thead><tr><th>what the client got</th><th>why, from the node's own record</th><th className="num">writes</th><th className="bar-col" aria-hidden="true"></th><th>mostly while</th></tr></thead>
                <tbody>
                    {rows.map(row => (
                        <tr key={row.outcome + row.reason}>
                            <td>{OUTCOMES[row.outcome] ?? row.outcome}</td>
                            <td className="wrap">{row.reason}</td>
                            <td className="num">{fmtNum(row.count)}</td>
                            <td className="bar-col"><span className="bar-track"><span className="bar-fill plain" style={{ width: `${(row.count / most) * 100}%` }} /></span></td>
                            <td className="quiet wrap">{topDuring(row.during, explain)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    )
}

function plural(count: number, word: string): string {
    return `${fmtNum(count)} ${word}${count === 1 ? '' : 's'}`
}

export function LatencyBars({ writes }: { writes: WriteStory }) {
    const { bands, slowest } = writes.latency
    const tenth = writes.latency.slowest_tenth
    if (bands.length === 0) return <p className="quiet">no acked writes with a record from the leader</p>
    const phaseLabel = (key: string) => PHASES.find(phase => phase.key === key)?.label ?? key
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
                                    const share = value / sum
                                    if (share <= 0) return null
                                    return (
                                        <span key={phase.key} className={`stack-seg ph-${phase.key}`} style={{ width: `${share * 100}%` }}
                                              title={`${phaseLabel(phase.key)}: ${fmtMsShort(value)} (${fmtPct(share)})`}>
                                            {share > 0.14 && <span className="seg-label">{fmtMsShort(value)}</span>}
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
                <>
                    <h3 className="sub">what was going on during the slowest writes</h3>
                    <div className="table-scroll">
                        <table className="grid-table wide story">
                            <thead><tr><th>going on at the time</th><th className="num">slowest {tenth ? '0.1%' : '1%'}{over(tenth ?? slowest)}</th><th className="bar-col" aria-hidden="true"></th>{tenth && <th className="num">slowest 1%{over(slowest)}</th>}<th className="num">all writes</th></tr></thead>
                            <tbody>
                                {tags.map(tag => (
                                    <tr key={tag}>
                                        <td>{tag}</td>
                                        <td className="num">{fmtPct(share(tenth ?? slowest, tag, 'slow'))}</td>
                                        <td className="bar-col"><span className="bar-track"><span className="bar-fill plain" style={{ width: `${share(tenth ?? slowest, tag, 'slow') * 100}%` }} /></span></td>
                                        {tenth && <td className="num">{fmtPct(share(slowest, tag, 'slow'))}</td>}
                                        <td className="num">{fmtPct(share(slowest, tag, 'all'))}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </>
            )}
        </>
    )
}

export function WorstOutages({ explain, faults }: { explain: Explain, faults: Fault[] }) {
    const worst = explain.outages.slice().sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0)).slice(0, 10)
    if (worst.length === 0) return <p className="quiet">no outages</p>
    const group = (key: string) => causeInfo(explain, key)?.group ?? 'other'

    return (
        <div className="table-scroll">
            <table className="grid-table wide story">
                <thead><tr><th>when</th><th className="num">how long</th><th>what broke it</th><th className="breakdown">time by cause</th><th>faults going on</th></tr></thead>
                <tbody>
                    {worst.map(outage => {
                        const length = outage.t1 - outage.t0
                        const active = faults.filter(fault => fault && fault.t0 <= outage.t1 && (fault.t1 ?? Infinity) >= outage.t0)
                        const parts = Object.entries(outage.by).sort((a, b) => b[1] - a[1])
                        return (
                            <tr key={outage.t0}>
                                <td>{fmtTime(outage.t0)}</td>
                                <td className="num">{fmtSecs(length)}</td>
                                <td className="wrap">{outage.opener}</td>
                                <td className="breakdown">
                                    <span className="stackbar thin">
                                        {parts.map(([key, value]) => (
                                            <span key={key} className={`stack-seg span ${group(key)}`} style={{ width: `${(value / length) * 100}%` }}
                                                  title={`${causeInfo(explain, key)?.label ?? key}: ${fmtSecs(value)}`} />
                                        ))}
                                    </span>
                                    <small className="quiet">{parts.slice(0, 2).map(([key, value]) => `${causeInfo(explain, key)?.label ?? key} ${fmtSecs(value)}`).join(', ')}</small>
                                </td>
                                <td className="quiet wrap">{active.slice(0, 3).map(fault => fault.label).join('; ')}{active.length > 3 ? `; +${active.length - 3} more` : ''}</td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )
}
