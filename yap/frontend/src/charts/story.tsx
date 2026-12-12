import { Fragment } from 'react'
import type { Explain, FailRow, LaterLeader, SlowPart, WriteStory } from '../hooks/useRelay.tsx'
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

// what the client heard back: the names of the reply bytes the engine sends (Status in globals.h)
const ANSWERS: Record<string, string> = {
    unknown: 'IDK IF WRITE WENT THROUGH',
    failed: 'WRITE DID NOT GO THROUGH',
    no_leader: 'IDK WHO LEADER IS',
    redirect: 'LEADER IS',
}

// what finally happened to the writes in a row (runs saved before that existed lack it)
const EVENTUALLY: { key: 'committed' | 'never' | 'unknown', about: string }[] = [
    { key: 'committed', about: 'the client hung up before the ACK, or the node that took it later saw it committed at its index' },
    { key: 'never', about: 'the client was told so, or the node later saw a newer entry committed at its index' },
    { key: 'unknown', about: 'no record from the node, or it restarted or got a snapshot before it could see' },
]

// the cause most of a row's writes were sent during, and all of them for the tooltip
function mostlyDuring(during: Record<string, number>, explain: Explain): { text: string, all: string } {
    const total = Object.values(during).reduce((sum, value) => sum + value, 0) || 1
    const parts = Object.entries(during).sort((a, b) => b[1] - a[1])
        .map(([key, count]) => `${causeInfo(explain, key)?.label ?? key} ${Math.round(100 * count / total)}%`)
    return { text: parts[0] ?? '', all: parts.join(', ') }
}

function Count({ value, strong }: { value: number | undefined, strong?: boolean }) {
    if (!value) return <td className="num zero">–</td>
    return <td className={strong ? 'num key' : 'num'}>{fmtNum(value)}</td>
}

export function FailedWrites({ writes, explain }: { writes: WriteStory, explain: Explain }) {
    const timeoutS = writes.failed.client_timeout_s ?? 1
    // LEADER IS, IDK WHO LEADER IS, or a node that stopped leading just before appending turned the write away before
    // any log had it: those only get a line under the tables
    const away: Record<string, number> = {}
    for (const row of writes.failed.rows.filter(turnedAway)) away[row.outcome] = (away[row.outcome] ?? 0) + row.count

    const groups: { outcome: string, rows: FailRow[], total: number }[] = []
    for (const row of writes.failed.rows.filter(row => !turnedAway(row))) {
        let group = groups.find(found => found.outcome === row.outcome)
        if (!group) groups.push(group = { outcome: row.outcome, rows: [], total: 0 })
        group.rows.push(row)
        group.total += row.count
    }
    groups.sort((a, b) => b.total - a.total)
    const kept = groups.flatMap(group => group.rows)
    const hasFates = kept.some(row => row.committed !== undefined)
    const sum = (key: 'count' | 'committed' | 'never' | 'unknown') => kept.reduce((total, row) => total + (row[key] ?? 0), 0)
    const later = writes.failed.later_leader
    const columns = hasFates ? 6 : 3

    return (
        <>
            <div className="story-tables">
                {groups.length === 0 ? <p className="quiet">every write sent to a leader was acked</p> : (
                    <div className="table-scroll">
                        <table className="grid-table story writes">
                            <thead>
                                {hasFates && (
                                    <tr className="spanner">
                                        <th></th><th></th><th colSpan={3} className="span"><span>eventually</span></th><th></th>
                                    </tr>
                                )}
                                <tr>
                                    <th>reply, and why from the node's record</th>
                                    <th className="num">writes</th>
                                    {hasFates && EVENTUALLY.map(column => <th key={column.key} className="num" title={column.about}>{column.key}</th>)}
                                    <th>mostly during</th>
                                </tr>
                            </thead>
                            {groups.map(group => (
                                <tbody key={group.outcome}>
                                    <tr className="group">
                                        <td colSpan={columns}>
                                            {group.outcome === 'timeout'
                                                ? <>NO ANSWER <span className="quiet">within the client's {timeoutS} s</span></>
                                                : ANSWERS[group.outcome] ?? group.outcome}
                                        </td>
                                    </tr>
                                    {group.rows.map(row => {
                                        const during = mostlyDuring(row.during, explain)
                                        return (
                                            <tr key={row.reason} className="item">
                                                <td>{row.reason}</td>
                                                <td className="num">{fmtNum(row.count)}</td>
                                                {hasFates && EVENTUALLY.map(column => <Count key={column.key} value={row[column.key]} />)}
                                                <td className="quiet" title={during.all}>{during.text}</td>
                                            </tr>
                                        )
                                    })}
                                </tbody>
                            ))}
                            <tfoot>
                                <tr>
                                    <td>all</td>
                                    <td className="num">{fmtNum(sum('count'))}</td>
                                    {hasFates && EVENTUALLY.map(column => <Count key={column.key} value={sum(column.key)} />)}
                                    <td></td>
                                </tr>
                            </tfoot>
                        </table>
                    </div>
                )}
                {hasFates && later && <LaterTerm later={later} />}
            </div>
            {Object.keys(away).length > 0 && (
                <p className="footnote">
                    turned away before any log took them: {Object.entries(away).sort((a, b) => b[1] - a[1])
                        .map(([outcome, count]) => `${fmtNum(count)} ${ANSWERS[outcome] ?? outcome}`).join(', ')}
                </p>
            )}
        </>
    )
}

// the minority-leader edge case: a pending write a newer term committed only because the leader in between, which
// lacked it, was lost before its no-op committed. with the leaders behind it, so a count of 0 still says how close it came
function LaterTerm({ later }: { later: LaterLeader }) {
    const { leaders } = later
    const window = leaders.noop_p50_ms === null || leaders.noop_p99_ms === null ? '–'
        : `${fmtMsShort(leaders.noop_p50_ms)} / ${fmtMsShort(leaders.noop_p99_ms)}`

    return (
        <div className="table-scroll">
            <table className="grid-table story later">
                <thead><tr><th>pending writes a newer term committed</th><th className="num">{fmtNum(later.total)}</th></tr></thead>
                <tbody>
                    <tr className="item">
                        <td>a later leader already had them</td>
                        <Count value={later.had_it} />
                    </tr>
                    <tr className="item">
                        <td title="the leader elected in between lacked them, so its no-op committing would have overwritten them. it was lost first, and a node that still had them led next">
                            outlived a newer leader lost before its no-op
                        </td>
                        <Count value={later.rescued} strong />
                    </tr>
                    {later.unclear > 0 && <tr className="item"><td>the notes can't tell</td><Count value={later.unclear} /></tr>}
                </tbody>
                <tbody>
                    <tr className="group"><td>LEADERS ELECTED</td><td className="num">{fmtNum(leaders.won)}</td></tr>
                    <tr className="item"><td>lost before their no-op committed</td><Count value={leaders.lost_before_noop} /></tr>
                    <tr className="item"><td>of those, ones an older write outlived</td><Count value={leaders.rescuers} strong /></tr>
                    <tr className="item">
                        <td title="how long a leader is exposed: from winning to its no-op committing on a majority">win → no-op committed, p50 / p99</td>
                        <td className="num">{window}</td>
                    </tr>
                </tbody>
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
