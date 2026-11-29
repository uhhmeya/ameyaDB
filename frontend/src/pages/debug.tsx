import { useState } from 'react'
import { Link } from 'react-router-dom'
import type { ClusterStatus, Explain, OutageRow, Recording } from '../hooks/useRelay.tsx'
import { NUM_NODES } from '../hooks/useRelay.tsx'
import Header from '../header.tsx'
import Tracks, { runEnd } from '../charts/tracks.tsx'
import type { ServiceSpan, View } from '../charts/tracks.tsx'
import Links from '../charts/links.tsx'
import { CausesTable, ElectionsTable, FailedWrites, GroupLegend, LatencyBars, Throughput, WorstOutages, causeInfo } from '../charts/story.tsx'
import { NODE_COLORS, fmtMs, fmtNum, fmtPct, fmtTime, nearestFrame } from '../charts/scale.ts'

const ROLE_NAMES = ['follower', 'candidate', 'leader', 'asking for pre-votes']
const LIVE_VIEW = 30

const VERDICTS: Record<string, { mark: string, tone: string, says: string }> = {
    AGREE: { mark: '✓', tone: 'good', says: 'all five nodes hold the same data' },
    LAGGING: { mark: '…', tone: 'warning', says: 'nothing conflicts, but some node never caught up' },
    DIVERGED: { mark: '✕', tone: 'critical', says: 'nodes hold different data at the same index' },
    INCONCLUSIVE: { mark: '?', tone: 'serious', says: 'a node never answered' },
}

type DebugProps = {
    recording: Recording
    status: ClusterStatus
    sendMsg: (data: unknown) => void
}

function spanLabel(explain: Explain, key: string, tag: string): string {
    const label = causeInfo(explain, key)?.label ?? key
    const tagLabel = causeInfo(explain, tag)?.label ?? tag
    return tag ? `${label} (${tagLabel})` : label
}

export function serviceSpans(recording: Recording): ServiceSpan[] {
    const { frames, summary } = recording
    const explain = summary?.explain
    if (explain) {
        return explain.segments.map(([t0, t1, key, tag]) => ({ t0, t1, group: causeInfo(explain, key)?.group ?? 'other', label: spanLabel(explain, key, tag) }))
    }
    if (summary) {
        return summary.outages.map(([t0, t1, possible]) => possible > (t1 - t0) / 2
            ? { t0, t1, group: 'possible', label: 'no write acked, though some node could reach a majority' }
            : { t0, t1, group: 'none', label: 'no write acked, no node could reach a majority' })
    }
    const spans: ServiceSpan[] = []
    frames.forEach((frame, i) => {
        if (frame.served !== 0 || i === 0 || frame.phase === 'reset') return
        const group = frame.viable ? 'possible' : 'none'
        const last = spans[spans.length - 1]
        if (last && last.group === group && Math.abs(last.t1 - frames[i - 1].t) < 1e-6) last.t1 = frame.t
        else spans.push({ t0: frames[i - 1].t, t1: frame.t, group, label: frame.viable ? 'nothing acked, though a leader was possible' : 'nothing acked, nobody could lead' })
    })
    return spans
}

function defaultView(recording: Recording): View {
    const tMax = runEnd(recording)
    const explain = recording.summary?.explain
    if (!recording.summary) return [Math.max(0, tMax - LIVE_VIEW), tMax]
    const outages = explain ? explain.outages.map(outage => [outage.t0, outage.t1]) : recording.summary.outages.map(([t0, t1]) => [t0, t1])
    const worst = outages.reduce<number[] | null>((best, outage) => !best || outage[1] - outage[0] > best[1] - best[0] ? outage : best, null)
    if (!worst) return [0, Math.min(tMax, LIVE_VIEW)]
    return around(worst[0], worst[1], tMax)
}

function around(t0: number, t1: number, tMax: number): View {
    const half = Math.max(LIVE_VIEW / 2, (t1 - t0) / 2 + 5)
    const mid = (t0 + t1) / 2
    return [Math.max(0, mid - half), Math.min(tMax, mid + half)]
}

function Debug({ recording, status, sendMsg }: DebugProps) {
    const [cursor, setCursor] = useState<number | null>(null)
    const [pickedView, setPickedView] = useState<{ view: View, run: string | undefined } | null>(null)
    const { header, frames, faults, summary } = recording
    const explain = summary?.explain
    const writes = explain?.writes ?? null

    const spans = serviceSpans(recording)
    const view = pickedView && pickedView.run === header?.id ? pickedView.view : defaultView(recording)
    const setView = (next: View | null) => setPickedView(next ? { view: next, run: header?.id } : null)

    const latest = frames.length ? frames[frames.length - 1] : null
    const shown = cursor !== null && frames.length ? frames[nearestFrame(frames, cursor)] : latest
    const verdict = summary ? VERDICTS[summary.verdict] : null
    const metrics = summary?.metrics
    const when = cursor !== null && shown ? `at ${fmtTime(shown.t)}` : 'at the end'

    function downloadRun() {
        const blob = new Blob([JSON.stringify({ run: header, frames, summary, raw: recording.raw })], { type: 'application/json' })
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = `${header?.id ?? 'run'}.json`
        link.click()
        URL.revokeObjectURL(link.href)
    }

    function showOutage(outage: OutageRow) {
        setView(around(outage.t0, outage.t1, runEnd(recording)))
        document.getElementById('timeline')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }

    const mostCaughtUp = shown ? Math.max(0, ...shown.nodes.filter(node => node.up).map(node => node.commit ?? 0)) : 0
    const flags = header ? Object.keys(header.flags).sort().map(flag => header.flags[flag] === 1 ? flag : `${flag}=${header.flags[flag]}`) : []
    const flagChips = header && header.label !== (flags.join('+') || 'baseline') ? (flags.length ? flags : ['no flags set']) : []
    const topCauses = explain ? explain.causes.filter(cause => cause.seconds > 0).sort((a, b) => b.seconds - a.seconds).slice(0, 2) : []
    const classCount = (key: string) => explain?.elections.classes.find(row => row.key === key)?.count ?? 0
    const topFailure = writes?.failed.rows.find(row => row.outcome !== 'redirect')

    return (
        <div className="screen">
            <Header>
                {status.busy && <button className="ghost-button" onClick={() => sendMsg({ to: "relay", msg: "stop" })}>stop the test</button>}
                {frames.length > 0 && <button className="ghost-button" onClick={downloadRun}>download this run</button>}
            </Header>

            <main className="board">
                <div className="title-block">
                    <h1>{header ? 'random chaos' : 'nothing has run yet'}</h1>
                    {header && (
                        <div className="chips">
                            <span className="chip">{header.label}</span>
                            {flagChips.map(flag => <span key={flag} className="chip">{flag}</span>)}
                            <span className="chip quiet-chip">seed {header.seed}</span>
                        </div>
                    )}
                    {summary
                        ? <span className={`status-chip ${summary.passed ? 'good' : 'critical'}`}>{summary.passed ? '✓ passed' : `✕ ${summary.verdict === 'AGREE' ? 'a check failed' : summary.verdict.toLowerCase()}`}</span>
                        : latest && <span className="status-chip">{latest.phase} {fmtTime(latest.t)}</span>}
                </div>

                {!header && (
                    <p className="empty">
                        Start a test from the <Link to="/run">run page</Link>, or open a run you downloaded earlier from the <Link to="/">first page</Link>.
                    </p>
                )}

                {summary && verdict && metrics && (
                    <>
                        <section className="panel verdict">
                            <span className={`verdict-mark ${verdict.tone}`} aria-hidden="true">{verdict.mark}</span>
                            <div>
                                <h2>{verdict.says}</h2>
                                <p>
                                    <span className="chip">{summary.verdict.toLowerCase()}</span>
                                    <span>{summary.passed ? 'Every check passed.' : 'A check failed, so the database was cleared for the next run.'}</span>
                                    {summary.unsafe && <span>What the nodes held was kept on their disks under output/archive for debugging.</span>}
                                </p>
                            </div>
                        </section>

                        <div className="tiles">
                            <div className="tile"><span>writes got through</span><b>{fmtPct(metrics.availability)}</b><small>of {fmtNum(metrics.seconds)}s measured</small></div>
                            <div className="tile"><span>out of service</span><b>{fmtNum(metrics.oos, 1)}s</b>
                                <small>{explain ? topCauses.map(cause => `${fmtNum(cause.seconds, 1)}s ${cause.label}`).join(', ') || 'no outages' : `${fmtNum(metrics.oos_avoidable, 1)}s of it while some node could have led`}</small></div>
                            <div className="tile"><span>elections started</span><b>{fmtNum(metrics.elections)}</b>
                                <small>{fmtNum(metrics.leader_changes)} won{explain ? `, ${fmtNum(classCount('removed_leader'))} removed a working leader, ${fmtNum(classCount('hopeless'))} hopeless` : `, ${fmtNum(metrics.term_growth)} terms burned`}</small></div>
                            {explain && (
                                <div className="tile"><span>back after a lost leader</span><b>{fmtMs(explain.failover.back_ms)}</b>
                                    <small>{explain.failover.outages ? `noticed in ${fmtMs(explain.failover.noticed_ms)}, new leader in ${fmtMs(explain.failover.elected_ms)} (median of ${explain.failover.outages})` : 'no leader was lost'}</small></div>
                            )}
                            <div className="tile"><span>writes per second</span><b>{fmtNum(metrics.writes_per_sec)}</b><small>{fmtPct(metrics.goodput)} of the healthy rate, p50 {fmtMs(metrics.p50)}, p99 {fmtMs(metrics.p99)}</small></div>
                            {writes && (
                                <div className="tile"><span>client writes not acked</span><b>{fmtNum(writes.failed.total)}</b>
                                    <small>{topFailure ? `most: ${topFailure.reason}` : 'every client write was acked'}</small></div>
                            )}
                        </div>
                    </>
                )}

                {explain && (
                    <section className="panel">
                        <h2>why writes stopped <small>every second out of service, given exactly one cause</small></h2>
                        <GroupLegend />
                        <CausesTable explain={explain} />
                    </section>
                )}

                {header && (
                    <section className="panel" id="timeline">
                        <div className="panel-head">
                            <h2>timeline</h2>
                            <div className="view-buttons">
                                <span className="quiet">showing {fmtTime(view[0])} to {fmtTime(view[1])}</span>
                                <button className="ghost-button small" onClick={() => setView([0, runEnd(recording)])}>whole run</button>
                                <button className="ghost-button small" onClick={() => setView(null)}>{summary ? 'worst outage' : 'follow live'}</button>
                            </div>
                        </div>
                        <p className="legend">
                            {Array.from({ length: NUM_NODES }, (_, node) => (
                                <span key={node}><span className="line-key" style={{ background: NODE_COLORS[node] }} /> node {node}</span>
                            ))}
                            <span className="legend-gap" />
                            <span><span className="role-key thick" /> leading</span>
                            <span><span className="role-key medium" /> campaigning</span>
                            <span><span className="role-key hollow" /> asking for pre-votes</span>
                            <span><span className="role-key thin" /> following</span>
                        </p>
                        {explain ? <GroupLegend /> : (
                            <p className="legend">
                                <span><span className="swatch span possible" /> no writes, though a leader was possible</span>
                                <span><span className="swatch span none" /> no writes, nobody could lead</span>
                            </p>
                        )}
                        <Tracks recording={recording} spans={spans} elections={explain?.elections.list ?? null} view={view} setView={setView} cursor={cursor} setCursor={setCursor} />

                        <div className="moment">
                            <div>
                                <h3>links <small>{when}</small></h3>
                                <Links frame={shown} />
                            </div>
                            <div>
                                <h3>nodes <small>{when}</small></h3>
                                <table className="grid-table">
                                    <thead><tr><th></th><th>doing</th><th>term</th><th>committed</th><th>behind</th></tr></thead>
                                    <tbody>
                                        {(shown?.nodes ?? []).map((node, i) => (
                                            <tr key={i}>
                                                <td><span className="line-key" style={{ background: NODE_COLORS[i] }} />node {i}</td>
                                                {node.up ? (
                                                    <>
                                                        <td>{node.up === 2 ? 'gone quiet' : ROLE_NAMES[node.role ?? 0]}</td>
                                                        <td>{fmtNum(node.term)}</td>
                                                        <td>{fmtNum(node.commit)}</td>
                                                        <td>{fmtNum(mostCaughtUp - (node.commit ?? 0))}</td>
                                                    </>
                                                ) : (
                                                    <td colSpan={4} className="quiet">down</td>
                                                )}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </section>
                )}

                {header && !summary && frames.length > 0 && (
                    <p className="note">The checks and the cause breakdown show up here when the run ends. Hover the timeline to look at any moment, or drag across the whole-run strip to zoom.</p>
                )}

                {summary && !explain && !summary.explain_error && (
                    <p className="note">This run was recorded before the cause breakdown existed, so only the timeline and the checks are shown.</p>
                )}

                {summary?.explain_error && (
                    <section className="panel">
                        <h2>the cause breakdown crashed on this run</h2>
                        <p className="note">The run, its checks and its raw data are saved; only the breakdown is missing. Once the bug is fixed, <code>python3 explain.py runs/&lt;run id&gt;/raw.json</code> prints the causes again. The error:</p>
                        <pre className="error-text">{summary.explain_error}</pre>
                    </section>
                )}

                {explain && (
                    <section className="panel">
                        <h2>worst outages <small>click one to see it on the timeline</small></h2>
                        <WorstOutages explain={explain} faults={faults} onPick={showOutage} />
                    </section>
                )}

                {explain && (
                    <div className="columns even">
                        <section className="panel">
                            <h2>elections <small>judged by what was true when each one started</small></h2>
                            <ElectionsTable explain={explain} />
                        </section>
                        {writes && (
                            <section className="panel">
                                <h2>throughput <small>client writes acked, against the healthy rate</small></h2>
                                <Throughput writes={writes} explain={explain} />
                            </section>
                        )}
                    </div>
                )}

                {writes && (
                    <section className="panel">
                        <h2>why writes were not acked <small>client writes only, joined to the node's own record of each one</small></h2>
                        <FailedWrites writes={writes} explain={explain!} />
                    </section>
                )}

                {writes && (
                    <section className="panel">
                        <h2>where the time of a write goes <small>acked client writes, timed by the leader and by the client</small></h2>
                        <LatencyBars writes={writes} />
                    </section>
                )}

                {summary && verdict && metrics && (
                    <div className="columns even">
                        <section className="panel">
                            <h2>checks</h2>
                            <ul className="checks">
                                {summary.checks.map(check => (
                                    <li key={check.name} className={check.ok === true ? 'good' : check.ok === false ? 'critical' : 'serious'}>
                                        <span className="check-mark">{check.ok === true ? '✓' : check.ok === false ? '✕' : '?'}</span>
                                        <span><b>{check.name}</b>{check.detail}</span>
                                    </li>
                                ))}
                            </ul>
                        </section>
                        <section className="panel">
                            <h2>what each node held at the end</h2>
                            <div className="table-scroll">
                                <table className="grid-table wide">
                                    <thead><tr><th></th><th>applied up to</th><th>log ends at</th><th>term</th><th>keys</th><th>apply hash</th></tr></thead>
                                    <tbody>
                                        {summary.nodes.map((node, i) => (
                                            <tr key={i}>
                                                <td><span className="line-key" style={{ background: NODE_COLORS[i] }} />node {i}</td>
                                                {node
                                                    ? <><td>{node.applied.toLocaleString()}</td><td>{node.log_idx.toLocaleString()}</td><td>{fmtNum(node.term)}</td><td>{node.keys.toLocaleString()}</td><td>{node.hash}</td></>
                                                    : <td colSpan={5} className="quiet">no reply</td>}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </section>
                    </div>
                )}
            </main>
        </div>
    )
}

export default Debug
