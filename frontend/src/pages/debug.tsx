import { Link } from 'react-router-dom'
import type { ClusterStatus, Frame, Recording, Summary } from '../hooks/useRelay.tsx'
import Header from '../header.tsx'
import Latency from '../charts/latency.tsx'
import { CausesTable, ElectionsTable, FailedWrites, GroupLegend, LatencyBars, WorstOutages } from '../charts/story.tsx'
import { NODE_COLORS, fmtMs, fmtMsShort, fmtNum, fmtPct, fmtTime } from '../charts/scale.ts'

const ROLE_NAMES = ['follower', 'candidate', 'leader', 'asking for pre-votes']

type DebugProps = {
    recording: Recording
    status: ClusterStatus
    sendMsg: (data: unknown) => void
}

type Stat = { value: string, says: string, more?: string }

function statsOf(summary: Summary): Stat[] {
    const { metrics, explain } = summary
    const writes = explain?.writes
    const failover = explain?.failover
    const classCount = (key: string) => explain?.elections.classes.find(row => row.key === key)?.count ?? 0
    const ms = (value: number | null) => value === null || value === undefined ? '–' : fmtMsShort(value)

    // runs saved before the ack rate existed: work it out from the table of writes that weren't acked
    const notAcked = writes?.failed.rows.filter(row => row.outcome !== 'redirect').reduce((sum, row) => sum + row.count, 0) ?? 0
    const ackRate = metrics.ack_rate ?? (writes ? writes.throughput.acked / Math.max(1, writes.throughput.acked + notAcked) : null)

    const stats: Stat[] = [
        { value: fmtPct(metrics.availability), says: 'of the time the cluster was acking writes', more: `out of service ${fmtNum(metrics.oos, 1)}s of ${fmtNum(metrics.seconds)}s` },
        { value: fmtPct(ackRate), says: 'of client writes were acked', more: metrics.sent ? `${fmtNum(metrics.sent)} sent, ${fmtNum(metrics.redirects)} redirects not counted` : undefined },
        { value: fmtNum(metrics.writes_per_sec), says: 'writes acked per second', more: `${fmtPct(metrics.goodput)} of the ${fmtNum(metrics.healthy_per_sec)}/s before the faults` },
        { value: ms(metrics.p50), says: 'p50 latency' },
        { value: ms(metrics.p99), says: 'p99 latency', more: `slowest ${ms(metrics.max)}` },
        { value: fmtNum(metrics.elections), says: 'elections started',
          more: `${fmtNum(metrics.leader_changes)} won` + (explain ? `, ${fmtNum(classCount('removed_leader'))} removed a working leader, ${fmtNum(classCount('hopeless'))} hopeless` : '') },
    ]
    if (failover?.outages) stats.push({ value: fmtMs(failover.back_ms), says: 'to ack again after losing a leader',
                                        more: `noticed in ${fmtMs(failover.noticed_ms)}, new leader in ${fmtMs(failover.elected_ms)}, median of ${failover.outages}` })
    if (metrics.clients) stats.push({ value: fmtNum(metrics.clients), says: 'clients writing nonstop', more: 'doubled until writes/s stopped growing' })
    return stats
}

function Nodes({ frame, summary }: { frame: Frame, summary: Summary | null }) {
    const mostCaughtUp = Math.max(0, ...frame.nodes.filter(node => node.up).map(node => node.commit ?? 0))

    return (
        <div className="table-scroll">
            <table className="grid-table">
                <thead>
                    <tr>
                        <th></th><th>doing</th><th>term</th><th>committed</th><th>behind</th>
                        {summary && <><th>applied</th><th>log ends at</th><th>keys</th><th>apply hash</th></>}
                    </tr>
                </thead>
                <tbody>
                    {frame.nodes.map((node, i) => {
                        const held = summary?.nodes[i]
                        return (
                            <tr key={i}>
                                <td><span className="line-key" style={{ background: NODE_COLORS[i] }} />node {i}</td>
                                {node.up ? (
                                    <>
                                        <td>{node.up === 2 ? 'gone quiet' : ROLE_NAMES[node.role ?? 0]}</td>
                                        <td>{fmtNum(node.term)}</td>
                                        <td>{(node.commit ?? 0).toLocaleString()}</td>
                                        <td>{fmtNum(mostCaughtUp - (node.commit ?? 0))}</td>
                                    </>
                                ) : (
                                    <td colSpan={4} className="quiet">down</td>
                                )}
                                {summary && (held
                                    ? <><td>{held.applied.toLocaleString()}</td><td>{held.log_idx.toLocaleString()}</td><td>{held.keys.toLocaleString()}</td><td>{held.hash}</td></>
                                    : <td colSpan={4} className="quiet">no reply</td>)}
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )
}

function Debug({ recording, status, sendMsg }: DebugProps) {
    const { header, frames, faults, summary } = recording
    const explain = summary?.explain
    const writes = explain?.writes ?? null
    const latest = frames.length ? frames[frames.length - 1] : null

    function downloadRun() {
        const blob = new Blob([JSON.stringify({ run: header, frames, summary, raw: recording.raw })], { type: 'application/json' })
        const link = document.createElement('a')
        link.href = URL.createObjectURL(blob)
        link.download = `${header?.id ?? 'run'}.json`
        link.click()
        URL.revokeObjectURL(link.href)
    }

    return (
        <div className="screen">
            <Header stuck>
                {status.busy && <button className="ghost-button" onClick={() => sendMsg({ to: "relay", msg: "stop" })}>stop the test</button>}
                {frames.length > 0 && <button className="ghost-button" onClick={downloadRun}>download this run</button>}
                {header && header.label !== 'baseline' && <span className="chip">{header.label}</span>}
                {summary
                    ? <span className={`status-chip ${summary.passed ? 'good' : 'critical'}`}>{summary.passed ? '✓ passed' : `✕ ${summary.verdict === 'AGREE' ? 'a check failed' : summary.verdict.toLowerCase()}`}</span>
                    : latest && <span className="status-chip">{latest.phase} {fmtTime(latest.t)}{latest.clients ? `, ${latest.clients} clients` : ''}</span>}
            </Header>

            <main className="board">
                {!header && (
                    <p className="empty">
                        Start a test from the <Link to="/run">run page</Link>, or open a run you downloaded earlier from the <Link to="/">first page</Link>.
                    </p>
                )}

                {summary && (
                    <div className="stats">
                        {statsOf(summary).map(stat => (
                            <div key={stat.says} className="stat">
                                <b>{stat.value}</b>
                                <span>{stat.says}</span>
                                {stat.more && <small>{stat.more}</small>}
                            </div>
                        ))}
                    </div>
                )}

                {frames.length > 0 && (
                    <section className="panel">
                        <h2>latency <small>acked client writes, every half second of the run</small></h2>
                        <Latency frames={frames} faultWindow={summary?.window} />
                    </section>
                )}

                {writes && (
                    <section className="panel">
                        <h2>where the time of a write goes <small>acked client writes, timed by the leader and by the client</small></h2>
                        <LatencyBars writes={writes} />
                    </section>
                )}

                {explain && (
                    <section className="panel">
                        <h2>why writes stopped <small>each second out of service, given one cause</small></h2>
                        <GroupLegend />
                        <CausesTable explain={explain} />
                    </section>
                )}

                {explain && (
                    <section className="panel">
                        <h2>worst outages</h2>
                        <WorstOutages explain={explain} faults={faults} />
                    </section>
                )}

                {explain && writes && (
                    <section className="panel">
                        <h2>why writes were not acked <small>client writes</small></h2>
                        <FailedWrites writes={writes} explain={explain} />
                    </section>
                )}

                {summary && !explain && !summary.explain_error && (
                    <p className="note">This run was saved before the cause breakdown existed.</p>
                )}

                {summary?.explain_error && (
                    <section className="panel">
                        <h2>the cause breakdown crashed on this run</h2>
                        <p className="note">Once the bug is fixed, <code>python3 explain.py runs/&lt;run id&gt;/raw.json</code> prints the causes again.</p>
                        <pre className="error-text">{summary.explain_error}</pre>
                    </section>
                )}

                {summary && (
                    <div className="columns even">
                        {explain && (
                            <section className="panel">
                                <h2>elections</h2>
                                <ElectionsTable explain={explain} />
                            </section>
                        )}
                        <section className="panel">
                            <h2>checks</h2>
                            <ul className="checks">
                                {summary.checks.map(check => (
                                    <li key={check.name} className={check.ok === true ? 'good' : check.ok === false ? 'critical' : 'serious'}>
                                        <span className="check-mark">{check.ok === true ? '✓' : check.ok === false ? '✕' : '?'}</span>
                                        <span><b>{check.name}</b> {check.detail}</span>
                                    </li>
                                ))}
                            </ul>
                            {summary.unsafe && <p className="note">What the nodes held is kept on their disks under output/archive.</p>}
                        </section>
                    </div>
                )}

                {latest && (
                    <section className="panel">
                        <h2>nodes <small>{summary ? 'at the end' : 'now'}</small></h2>
                        <Nodes frame={latest} summary={summary} />
                    </section>
                )}
            </main>
        </div>
    )
}

export default Debug
