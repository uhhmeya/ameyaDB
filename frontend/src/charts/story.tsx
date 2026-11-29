import type { Explain, Fault, OutageRow, SlowPart, WriteStory } from '../hooks/useRelay.tsx'
import { fmtNum, fmtPct, fmtTime } from './scale.ts'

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
    { key: 'outside', label: "outside the leader's clock" },
]

const BAND_NAMES: Record<string, string> = {
    'p50': 'typical (p50)', 'p90': 'p90', 'p99': 'p99', 'p99.9': 'p99.9', 'max': 'slowest write',
}

function fmtSecs(seconds: number): string {
    return seconds >= 10 ? seconds.toFixed(1) + 's' : seconds >= 0.1 ? seconds.toFixed(2) + 's' : Math.round(seconds * 1000) + 'ms'
}

function fmtMsShort(ms: number): string {
    return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms >= 100 ? Math.round(ms) + 'ms' : ms >= 10 ? ms.toFixed(1) + 'ms' : ms.toFixed(2) + 'ms'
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
                    <tr><th>cause</th><th className="num">time</th><th className="bar-col" aria-hidden="true"></th><th className="num">share</th><th className="num">outages</th><th className="num">longest</th><th>what it points to</th></tr>
                </thead>
                <tbody>
                    {rows.map(row => (
                        <tr key={row.key}>
                            <td><span className={`swatch span ${row.group}`} /> {row.label}</td>
                            <td className="num">{fmtSecs(row.seconds)}</td>
                            <td className="bar-col"><span className="bar-track"><span className={`bar-fill span ${row.group}`} style={{ width: `${(row.seconds / most) * 100}%` }} /></span></td>
                            <td className="num">{fmtPct(row.seconds / explain.oos)}</td>
                            <td className="num">{fmtNum(row.outages)}</td>
                            <td className="num">{fmtSecs(row.longest)}</td>
                            <td className="quiet wrap">{row.fix}</td>
                        </tr>
                    ))}
                </tbody>
                <tfoot>
                    <tr><td>all of it</td><td className="num">{fmtSecs(explain.oos)}</td><td></td><td className="num">100%</td><td className="num">{fmtNum(explain.outages.length)}</td><td></td><td></td></tr>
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
    const REASONS: Record<string, string> = { log_behind: "the candidate's log was behind", old_term: "the candidate's term was old", voted_other: 'the voter had already voted for someone else' }

    return (
        <>
            <div className="table-scroll">
                <table className="grid-table wide story">
                    <thead><tr><th>kind</th><th className="num">started</th><th className="bar-col" aria-hidden="true"></th><th className="num">won</th><th>rule</th></tr></thead>
                    <tbody>
                        {explain.elections.classes.map(row => (
                            <tr key={row.key}>
                                <td>{row.label}</td>
                                <td className="num">{fmtNum(row.count)}</td>
                                <td className="bar-col"><span className="bar-track"><span className={`bar-fill ${row.key === 'removed_leader' ? 'span raft' : 'plain'}`} style={{ width: `${(row.count / most) * 100}%` }} /></span></td>
                                <td className="num">{fmtNum(row.won)}</td>
                                <td className="quiet wrap">{row.about}</td>
                            </tr>
                        ))}
                    </tbody>
                    <tfoot><tr><td>all of them</td><td className="num">{fmtNum(total)}</td><td></td><td className="num">{fmtNum(explain.elections.classes.reduce((sum, row) => sum + row.won, 0))}</td><td></td></tr></tfoot>
                </table>
            </div>
            {(granted > 0 || refused.length > 0) && (
                <p className="story-note">
                    {fmtNum(granted)} votes granted.{' '}
                    {refused.length > 0 && <>Refused: {refused.map(([reason, count], i) => <span key={reason}>{i > 0 && ', '}{fmtNum(count)} because {REASONS[reason] ?? reason}</span>)}.</>}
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
    const byOutcome: Record<string, number> = {}
    for (const row of rows) byOutcome[row.outcome] = (byOutcome[row.outcome] ?? 0) + row.count
    const OUTCOMES: Record<string, string> = { idk: 'answered "I don\'t know"', redirect: 'redirected', timeout: 'got no answer in 1 s' }

    return (
        <>
            <p className="story-note">
                {fmtNum(writes.failed.total)} client writes were not acked:{' '}
                {Object.entries(byOutcome).sort((a, b) => b[1] - a[1]).map(([outcome, count], i) => <span key={outcome}>{i > 0 && ', '}{fmtNum(count)} {OUTCOMES[outcome] ?? outcome}</span>)}.
                {' '}Redirects are normal: the client asked a follower and got pointed at the leader.
            </p>
            <div className="table-scroll">
                <table className="grid-table wide story">
                    <thead><tr><th>what the client saw</th><th>why, from the node's own record</th><th className="num">writes</th><th className="bar-col" aria-hidden="true"></th><th>mostly while</th></tr></thead>
                    <tbody>
                        {rows.map(row => (
                            <tr key={row.outcome + row.reason}>
                                <td>{row.outcome}</td>
                                <td className="wrap">{row.reason}</td>
                                <td className="num">{fmtNum(row.count)}</td>
                                <td className="bar-col"><span className="bar-track"><span className="bar-fill plain" style={{ width: `${(row.count / most) * 100}%` }} /></span></td>
                                <td className="quiet wrap">{topDuring(row.during, explain)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </>
    )
}

function plural(count: number, word: string): string {
    return `${fmtNum(count)} ${word}${count === 1 ? '' : 's'}`
}

function mostlyPhase(part: SlowPart): string {
    const phaseLabel = (key: string) => PHASES.find(phase => phase.key === key)?.label ?? key
    const dominant = Object.entries(part.dominant).sort((a, b) => b[1] - a[1])
    return dominant.map(([key, count]) => `${phaseLabel(key)} in ${fmtPct(count / part.n)}`).join(', ')
}

export function LatencyBars({ writes }: { writes: WriteStory }) {
    const { bands, slowest } = writes.latency
    const tenth = writes.latency.slowest_tenth
    if (bands.length === 0) return <p className="quiet">no acked writes with a record from the leader</p>
    const phaseLabel = (key: string) => PHASES.find(phase => phase.key === key)?.label ?? key
    const tags = Array.from(new Set([...(tenth?.during ?? []), ...slowest.during].map(row => row.tag)))
    const share = (part: SlowPart | undefined, tag: string, key: 'slow' | 'all') => part?.during.find(row => row.tag === tag)?.[key] ?? 0
    tags.sort((a, b) => (share(tenth, b, 'slow') - share(tenth, a, 'slow')) || (share(slowest, b, 'slow') - share(slowest, a, 'slow')))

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
                    <p className="story-note">
                        Biggest part of each write in the slowest 1% ({plural(slowest.n, 'write')}, {fmtMsShort(slowest.threshold_ms ?? 0)} or more): {mostlyPhase(slowest)}.
                        {tenth && tenth.n > 0 && <> In the slowest 0.1% ({plural(tenth.n, 'write')}, {fmtMsShort(tenth.threshold_ms ?? 0)} or more): {mostlyPhase(tenth)}.</>}
                        {' '}Below is what was going on while they ran, next to how often it was going on for all writes. A share much higher than "all writes" points at a cause.
                    </p>
                    <div className="table-scroll">
                        <table className="grid-table wide story">
                            <thead><tr><th>going on at the time</th><th className="num">{tenth ? 'slowest 0.1%' : 'slowest 1%'}</th><th className="bar-col" aria-hidden="true"></th>{tenth && <th className="num">slowest 1%</th>}<th className="num">all writes</th></tr></thead>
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
                    <p className="story-note quiet">"{phaseLabel('outside')}" is the client's total minus the leader's own timing: the network both ways, the test's own python, and any time the request sat unread in a frozen or limping leader's socket.</p>
                </>
            )}
        </>
    )
}

export function Throughput({ writes, explain }: { writes: WriteStory, explain: Explain }) {
    const t = writes.throughput
    if (!t.expected) return <p className="quiet">no healthy write rate was measured before the faults</p>
    const parts = [
        { key: 'acked', label: 'acked', value: t.acked },
        { key: 'outage', label: 'lost while out of service', value: t.lost_in_outages },
        { key: 'slow', label: 'lost while serving, but slower', value: t.lost_while_serving },
    ]
    const total = Math.max(t.expected, t.acked + t.lost_in_outages + t.lost_while_serving)
    const byCause = Object.entries(t.by_cause).sort((a, b) => b[1] - a[1]).slice(0, 4)

    return (
        <>
            <p className="story-note">
                At the healthy rate of {fmtNum(t.healthy_per_sec)} writes/s, {fmtNum(t.seconds)}s should have acked about {fmtNum(t.expected)} client writes.
            </p>
            <span className="stackbar tall">
                {parts.map(part => part.value > 0 && (
                    <span key={part.key} className={`stack-seg tp-${part.key}`} style={{ width: `${(part.value / total) * 100}%` }} title={`${part.label}: ${fmtNum(part.value)}`}>
                        {part.value / total > 0.12 && <span className="seg-label">{fmtPct(part.value / total)}</span>}
                    </span>
                ))}
            </span>
            <p className="legend spaced">
                {parts.map(part => <span key={part.key}><span className={`swatch tp-${part.key}`} /> {part.label}: <b>{fmtNum(part.value)}</b></span>)}
            </p>
            {byCause.length > 0 && (
                <p className="story-note">
                    Biggest losses to outages: {byCause.map(([key, value], i) => <span key={key}>{i > 0 && ', '}{causeInfo(explain, key)?.label ?? key} ({fmtNum(value)})</span>)}.
                </p>
            )}
        </>
    )
}

export function WorstOutages({ explain, faults, onPick }: { explain: Explain, faults: Fault[], onPick: (outage: OutageRow) => void }) {
    const worst = explain.outages.slice().sort((a, b) => (b.t1 - b.t0) - (a.t1 - a.t0)).slice(0, 10)
    if (worst.length === 0) return <p className="quiet">no outages</p>
    const group = (key: string) => causeInfo(explain, key)?.group ?? 'other'

    return (
        <div className="table-scroll">
            <table className="grid-table wide story clickable">
                <thead><tr><th>when</th><th className="num">how long</th><th>what broke it</th><th className="breakdown">time by cause</th><th>faults going on</th></tr></thead>
                <tbody>
                    {worst.map(outage => {
                        const length = outage.t1 - outage.t0
                        const active = faults.filter(fault => fault && fault.t0 <= outage.t1 && (fault.t1 ?? Infinity) >= outage.t0)
                        const parts = Object.entries(outage.by).sort((a, b) => b[1] - a[1])
                        return (
                            <tr key={outage.t0} onClick={() => onPick(outage)} tabIndex={0} onKeyDown={event => { if (event.key === 'Enter') onPick(outage) }}
                                title="show it on the timeline">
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
