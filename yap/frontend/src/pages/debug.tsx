import { useRef, useState } from 'react'
import { Navigate } from 'react-router-dom'
import type { ClusterStatus, Recording } from '../hooks/useRelay.tsx'
import Header from '../header.tsx'
import Latency from '../charts/latency.tsx'
import { CausesTable, ElectionsTable, FailedWrites, LatencyBars } from '../charts/story.tsx'
import { ackRateOf, statsOf } from '../report.ts'
import { fmtPct } from '../charts/scale.ts'
import { savePng } from '../png.ts'

type DebugProps = {
    recording: Recording
    status: ClusterStatus
}

function Debug({ recording, status }: DebugProps) {
    const { header, frames, summary } = recording
    const explain = summary?.explain
    const writes = explain?.writes ?? null
    const ackRate = summary ? ackRateOf(summary) : null
    const unacked = ackRate === null ? null : 1 - ackRate
    const screenRef = useRef<HTMLDivElement>(null)
    const [saving, setSaving] = useState(false)
    if (!header && status.heardFromRelay && !status.busy) return <Navigate to="/run" replace />

    async function downloadPng() {
        if (!header || !screenRef.current || saving) return
        setSaving(true)
        try {
            await savePng(screenRef.current, `${header.id}.png`)
        } catch (error) {
            console.error('could not save the PNG', error)
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="screen" ref={screenRef}>
            <Header page="live">
                {summary && <button className="ghost-button" data-png="skip" onClick={downloadPng} disabled={saving}>{saving ? 'saving…' : 'download this run'}</button>}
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
                        <LatencyBars writes={writes} />
                    </section>
                )}

                {explain && (
                    <div className="panel-row">
                        <section className="panel">
                            <h2>downtime causes</h2>
                            <CausesTable explain={explain} />
                        </section>

                        <section className="panel">
                            <h2>what happened to the {unacked === null ? '' : `${fmtPct(unacked)} of `}un-ACK'd writes?</h2>
                            {writes && <FailedWrites writes={writes} explain={explain} />}
                            <ElectionsTable explain={explain} />
                        </section>
                    </div>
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
