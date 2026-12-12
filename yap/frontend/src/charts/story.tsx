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
    const refused = Object.entries(explain.votes).filter(([reason]) => reason !== 'ok').sort((a, b) => b[1] - a[1])
    const granted = explain.votes.ok ?? 0
    const REASONS: Record<string, string> = { log_behind: "candidate's log behind", old_term: "candidate's term old", voted_other: 'already voted for another' }

    return (
        <div className="side-by-side">
            <div className="table-scroll">
                <table className="grid-table story">
                    <thead><tr><th>kind</th><th className="num">started</th><th className="num">won</th></tr></thead>
                    <tbody>
                        {explain.elections.classes.map(row => (
                            <tr key={row.key}>
                                {/* runs saved before the rename say "unnecessary but harmless" */}
                                <td title={row.about}>{row.key === 'harmless' ? 'unnecessary' : row.label}</td>
                                <td className={row.key === 'removed_leader' && row.count > 0 ? 'num bad' : 'num'}>{fmtNum(row.count)}</td>
                                <td className="num">{fmtNum(row.won)}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {(granted > 0 || refused.length > 0) && (
                <ul className="vote-list">
                    <li><b>{fmtNum(granted)}</b> votes granted</li>
                    {refused.map(([reason, count]) => <li key={reason}><b>{fmtNum(count)}</b> refused, {REASONS[reason] ?? reason}</li>)}
                </ul>
            )}
        </div>
    )
}

// the rows of the un-ACK'd writes table. the first three always show, even at 0
const UNACKED: { key: string, label: string, about: string, always: boolean, holds: (row: FailRow) => boolean }[] = [
    { key: 'step_down', label: 'step down + IDK', always: true,
      about: 'the leader stepped down while waiting for a majority and told the client "IDK if your write went through"',
      holds: row => row.outcome === 'unknown' && row.reason.startsWith('leader stepped down') },
    { key: 'no_quorum', label: 'no quorum in 2 s', always: true,
      about: 'the leader couldn\'t reach a majority in 2 s and told the client "IDK if your write went through"',
      holds: row => row.outcome === 'unknown' && row.reason.startsWith("leader couldn't reach quorum") },
    { key: 'hung_up', label: 'client hung up', always: true,
      about: 'no answer within the client\'s timeout: the leader was slow, crashed or frozen, or answered too late',
      holds: row => row.outcome === 'timeout' },
    { key: 'overwritten', label: 'newer leader overwrote it', always: false,
      about: 'a newer leader\'s entry committed at its index, and the client was told "your write did not go through"',
      holds: row => row.outcome === 'failed' },
    { key: 'other', label: 'other', always: false, about: 'none of the rules fit: more logging needed', holds: () => true },
]

function sentence(count: number, one: string, many: string) {
    return <><b>{fmtNum(count)}</b> {count === 1 ? one : many}</>
}

export function FailedWrites({ writes, explain }: { writes: WriteStory, explain: Explain }) {
    const rows = UNACKED.map(kind => ({ ...kind, total: 0, committed: 0 as number | null }))
    for (const row of writes.failed.rows.filter(row => !turnedAway(row))) {
        const into = rows[UNACKED.findIndex(kind => kind.holds(row))]
        into.total += row.count
        // runs saved before writes had a final fate lack the count
        into.committed = into.committed === null || row.committed === undefined ? null : into.committed + row.committed
    }
    const later = writes.failed.later_leader
    const started = explain.elections.classes.reduce((sum, row) => sum + row.count, 0)
    const won = explain.elections.classes.reduce((sum, row) => sum + row.won, 0)

    return (
        <>
            <div className="table-scroll">
                <table className="grid-table story">
                    <thead><tr><th></th><th className="num">total</th><th className="num">committed</th></tr></thead>
                    <tbody>
                        {rows.filter(row => row.always || row.total > 0).map(row => (
                            <tr key={row.key}>
                                <td title={row.about}>{row.label}</td>
                                <td className="num">{fmtNum(row.total)}</td>
                                <td className="num" title="later committed anyway: by the same leader after the client gave up, or by a newer leader that had it">
                                    {row.committed === null ? '–' : fmtNum(row.committed)}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            <ul className="facts">
                {later && <li>{sentence(later.total, 'pending write was committed by a different leader', 'pending writes were committed by a different leader')}</li>}
                <li><b>{fmtNum(started)}</b> {started === 1 ? 'election' : 'elections'} elected <b>{fmtNum(won)}</b> {won === 1 ? 'leader' : 'leaders'}</li>
            </ul>
        </>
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
    const over = (part: SlowPart) => part.threshold_ms === null ? '' : `writes that took ${fmtMsShort(part.threshold_ms)} or more`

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
                        <thead><tr><th>excuse</th><th className="num" title={over(tenth ?? slowest)}>{tenth ? 'p99.9' : 'p99'}</th>{tenth && <th className="num" title={over(slowest)}>p99</th>}<th className="num">all writes</th></tr></thead>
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
