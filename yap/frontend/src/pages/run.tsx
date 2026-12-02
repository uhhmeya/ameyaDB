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
    const [prevote, setPrevote] = useState(false)
    const [checkquorum, setCheckquorum] = useState(false)
    const [starting, setStarting] = useState(false)

    useEffect(() => {
        if (!connected) navigate('/')
    }, [connected])

    function runTest() {
        const flags: Record<string, number> = {}
        if (prevote) flags.prevote = 1
        if (checkquorum) flags.checkquorum = 1
        sendMsg({ to: "relay", msg: "run", config: { seconds: (Number(minutes) || 5) * 60, flags } })
        setStarting(true)
    }

    if (status.busy) return <Navigate to="/debug" replace />

    let content
    if (ready) {
        content = (
            <div className="run-form">
                <div className="field">time of faults
                    <div className="duration">
                        <label><input type="number" min="1" value={minutes} onChange={event => setMinutes(event.target.value)} /> min</label>
                    </div>
                </div>

                <div className="switches big">
                    <label className="toggle"><input type="checkbox" checked={prevote} onChange={event => setPrevote(event.target.checked)} /> prevote</label>
                    <label className="toggle"><input type="checkbox" checked={checkquorum} onChange={event => setCheckquorum(event.target.checked)} /> checkquorum</label>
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
