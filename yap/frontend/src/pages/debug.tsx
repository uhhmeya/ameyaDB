import { Navigate } from 'react-router-dom'
import type { ClusterStatus, Recording } from '../hooks/useRelay.tsx'
import Header from '../header.tsx'
import Latency from '../charts/latency.tsx'
import { CausesTable, ElectionsTable, FailedWrites, LatencyBars } from '../charts/story.tsx'
import { reportText, statsOf } from '../report.ts'

type DebugProps = {
    recording: Recording
    status: ClusterStatus
}

function Debug({ recording, status }: DebugProps) {
    const { header, frames, summary } = recording
    const explain = summary?.explain
    const writes = explain?.writes ?? null
    if (!header && status.heardFromRelay && !status.busy) return <Navigate to="/run" replace />

    function downloadReport() {
        if (!header || !summary) return
        const link = document.createElement('a')
        link.href = URL.createObjectURL(new Blob([reportText(header, summary)], { type: 'text/plain' }))
        link.download = `${header.id}.txt`
        link.click()
        URL.revokeObjectURL(link.href)
    }

    return (
        <div className="screen">
            <Header page="live">
                {summary && <button className="ghost-button" onClick={downloadReport}>download this run</button>}
                {header && header.label !== 'baseline' && <span className="chip">{header.label}</span>}
                {summary && (
                    <span className={`status-chip ${summary.passed ? 'good' : 'critical'}`}>
                        {summary.passed ? '✓ passed' : `✕ ${summary.verdict === 'AGREE' ? 'a check failed' : summary.verdict.toLowerCase()}`}
                    </span>
                )}
            </Header>

            <main className="board">
                {!header && <p className="note">starting test.py…</p>}

                {summary && (
                    <div className="stats">
                        {statsOf(summary).map(stat => (
                            <div key={stat.name} className="stat" title={stat.about}><span>{stat.name} =</span> <b>{stat.value}</b></div>
                        ))}
                    </div>
                )}

                {frames.length > 0 && (
                    <section className="panel">
                        <h2>latency</h2>
                        <Latency frames={frames} faultWindow={summary?.window} />
                    </section>
                )}

                {writes && (
                    <section className="panel">
                        <h2>where the time of a write goes</h2>
                        <LatencyBars writes={writes} />
                    </section>
                )}

                {explain && (
                    <section className="panel">
                        <h2>why writes stopped</h2>
                        <CausesTable explain={explain} />
                    </section>
                )}

                {explain && writes && (
                    <section className="panel">
                        <h2>writes not acked</h2>
                        <FailedWrites writes={writes} explain={explain} />
                    </section>
                )}

                {explain && (
                    <section className="panel">
                        <h2>elections</h2>
                        <ElectionsTable explain={explain} />
                    </section>
                )}

                {summary && !explain && !summary.explain_error && (
                    <p className="note">This run was saved before the cause breakdown existed.</p>
                )}

                {summary?.explain_error && (
                    <section className="panel">
                        <h2>the cause breakdown crashed on this run</h2>
                        <pre className="error-text">{summary.explain_error}</pre>
                    </section>
                )}

                {summary && !summary.passed && (
                    <section className="panel">
                        <h2>failed checks</h2>
                        <ul className="checks">
                            {summary.checks.filter(check => check.ok !== true).map(check => (
                                <li key={check.name} className={check.ok === false ? 'critical' : 'serious'}>
                                    <span className="check-mark">{check.ok === false ? '✕' : '?'}</span>
                                    <span><b>{check.name}</b> {check.detail}</span>
                                </li>
                            ))}
                        </ul>
                        {summary.unsafe && <p className="note">What the nodes held is kept on their disks under output/archive.</p>}
                    </section>
                )}
            </main>
        </div>
    )
}

export default Debug
