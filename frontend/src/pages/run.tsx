import { useEffect, useState } from 'react'
import { Navigate, useNavigate } from 'react-router-dom'
import type { ClusterStatus } from '../hooks/useRelay.tsx'
import { NUM_NODES } from '../hooks/useRelay.tsx'
import Header from '../header.tsx'

type RunProps = {
    connected: boolean
    sendMsg: (data: unknown) => void
    status: ClusterStatus
}

function Run({ connected, sendMsg, status }: RunProps) {
    const navigate = useNavigate()
    const ready = status.bornDeadOrParticipating >= NUM_NODES

    const [minutes, setMinutes] = useState('5')
    const [seconds, setSeconds] = useState('0')
    const [prevote, setPrevote] = useState(false)
    const [checkquorum, setCheckquorum] = useState(false)
    const [runs, setRuns] = useState('1')
    const [starting, setStarting] = useState(false)

    useEffect(() => {
        if (!connected) navigate('/')
    }, [connected])

    function runTest() {
        const total = (Number(minutes) || 0) * 60 + (Number(seconds) || 0)
        const flags: Record<string, number> = {}
        if (prevote) flags.prevote = 1
        if (checkquorum) flags.checkquorum = 1
        sendMsg({ to: "relay", msg: "run", config: { seconds: total || 300, runs: Math.max(1, Number(runs) || 1), flags } })
        setStarting(true)
    }

    if (status.busy) return <Navigate to="/debug" replace />

    let content
    if (ready) {
        content = (
            <div className="run-form">
                <p className="run-about">
                    random chaos: crashes, cut links, slow links, lost msgs, one way links, slow disks & frozen processes at random moments, on top of each other
                </p>

                <div className="fields">
                    <div className="field">time of faults
                        <div className="duration">
                            <label><input type="number" min="0" value={minutes} onChange={event => setMinutes(event.target.value)} /> min</label>
                            <label><input type="number" min="0" value={seconds} onChange={event => setSeconds(event.target.value)} /> sec</label>
                        </div>
                    </div>
                    <label className="field">runs
                        <input type="number" min="1" value={runs} onChange={event => setRuns(event.target.value)} />
                    </label>
                    <div className="field wide">switches
                        <div className="switches">
                            <label className="toggle"><input type="checkbox" checked={prevote} onChange={event => setPrevote(event.target.checked)} /> prevote</label>
                            <label className="toggle"><input type="checkbox" checked={checkquorum} onChange={event => setCheckquorum(event.target.checked)} /> checkquorum</label>
                        </div>
                    </div>
                </div>

                <button className="run-button" onClick={runTest} disabled={starting}>{starting ? 'starting…' : 'run test.py'}</button>
            </div>
        )
    } else if (status.compileFailed) {
        content = <p className="hint problem">nodes failed to compile</p>
    } else {
        content = (
            <>
                <p className="hint">waiting for all nodes to be born dead ({status.bornDeadOrParticipating}/{NUM_NODES})</p>
                <div className="node-dots" aria-hidden="true">
                    {Array.from({ length: NUM_NODES }, (_, node) => <span key={node} className={node < status.bornDeadOrParticipating ? 'born' : ''} />)}
                </div>
            </>
        )
    }

    return (
        <div className="screen">
            <Header page="run" />
            <main className="stage">{content}</main>
        </div>
    )
}

export default Run
