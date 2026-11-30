import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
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
    const [hard, setHard] = useState(true)
    const [prevote, setPrevote] = useState(false)
    const [checkquorum, setCheckquorum] = useState(false)
    const [moreFlags, setMoreFlags] = useState('')
    const [label, setLabel] = useState('')
    const [seed, setSeed] = useState('')
    const [runs, setRuns] = useState('1')
    const [faults, setFaults] = useState(true)
    const [clients, setClients] = useState('10')
    const [thinkMs, setThinkMs] = useState('5')

    useEffect(() => {
        if (!connected) navigate('/')
    }, [connected])

    const flags: Record<string, number> = {}
    if (prevote) flags.prevote = 1
    if (checkquorum) flags.checkquorum = 1
    for (const pair of moreFlags.split(/[\s,]+/)) {
        const [name, value] = pair.split('=')
        if (name && value && !Number.isNaN(Number(value))) flags[name] = Number(value)
    }
    const load = { clients: Math.max(1, Number(clients) || 10), think_ms: Math.max(0, Number(thinkMs) || 0) }
    const variant = [
        ...(faults ? [] : ['quiet']),
        ...Object.keys(flags).sort().map(name => flags[name] === 1 ? name : `${name}=${flags[name]}`),
        ...(load.clients !== 10 || load.think_ms !== 5 ? [`${load.clients}x${load.think_ms}ms`] : []),
    ].join('+') || 'baseline'

    function runTest() {
        const total = (Number(minutes) || 0) * 60 + (Number(seconds) || 0)
        sendMsg({
            to: "relay", msg: "run",
            config: { seconds: total || 300, seed: seed.trim() === '' ? null : Number(seed), runs: Math.max(1, Number(runs) || 1), hard, flags, label, faults, ...load },
        })
        navigate('/debug')
    }

    let content
    if (status.busy) {
        content = (
            <>
                <p className="hint">a test is running</p>
                <Link className="run-button" to="/debug">watch it</Link>
            </>
        )
    } else if (ready) {
        content = (
            <div className="run-form">
                <p className="run-about">
                    {faults
                        ? 'random chaos: crashes, cut links, slow links, lost msgs, one way links, slow disks & frozen processes at random moments, on top of each other'
                        : 'quiet run: no faults, so it shows how often the cluster holds elections and how fast writes are when nothing breaks'}
                </p>

                <div className="fields">
                    <label className="field">faults
                        <select value={faults ? 'chaos' : 'none'} onChange={event => setFaults(event.target.value === 'chaos')}>
                            <option value="chaos">random chaos</option>
                            <option value="none">none (quiet run)</option>
                        </select>
                    </label>
                    <div className="field">{faults ? 'time of faults' : 'length of run'}
                        <div className="duration">
                            <label><input type="number" min="0" value={minutes} onChange={event => setMinutes(event.target.value)} /> min</label>
                            <label><input type="number" min="0" value={seconds} onChange={event => setSeconds(event.target.value)} /> sec</label>
                        </div>
                    </div>
                    <label className="field">cut links
                        <select value={hard ? 'firewall' : 'node'} onChange={event => setHard(event.target.value === 'firewall')}>
                            <option value="firewall">with the firewall</option>
                            <option value="node">inside the nodes</option>
                        </select>
                    </label>
                    <label className="field">seed
                        <input type="text" inputMode="numeric" placeholder="random" value={seed} onChange={event => setSeed(event.target.value.replace(/[^0-9]/g, ''))} />
                    </label>
                    <label className="field">runs
                        <input type="number" min="1" value={runs} onChange={event => setRuns(event.target.value)} />
                    </label>
                </div>
                {Number(runs) > 1 && (
                    <p className="run-about">
                        {seed ? `runs seeds ${seed} to ${Number(seed) + Number(runs) - 1} back to back. ` : 'each run gets a random seed. '}
                        to compare a change fairly, run the same seeds before and after it, then python3 compare.py runs/
                    </p>
                )}

                <div className="fields">
                    <div className="field wide">switches
                        <div className="switches">
                            <label className="toggle"><input type="checkbox" checked={prevote} onChange={event => setPrevote(event.target.checked)} /> prevote</label>
                            <label className="toggle"><input type="checkbox" checked={checkquorum} onChange={event => setCheckquorum(event.target.checked)} /> checkquorum</label>
                        </div>
                    </div>
                    <label className="field">more flags
                        <input type="text" placeholder="sticky_ms=150" value={moreFlags} onChange={event => setMoreFlags(event.target.value)} />
                    </label>
                    <label className="field">call this variant
                        <input type="text" placeholder={variant} value={label} onChange={event => setLabel(event.target.value)} />
                    </label>
                </div>

                <div className="fields">
                    <label className="field">clients
                        <input type="number" min="1" value={clients} onChange={event => setClients(event.target.value)} />
                    </label>
                    <label className="field">think time (ms)
                        <input type="number" min="0" value={thinkMs} onChange={event => setThinkMs(event.target.value)} />
                    </label>
                </div>

                <button className="run-button" onClick={runTest}>run test.py</button>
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
            <Header />
            <main className="stage">{content}</main>
        </div>
    )
}

export default Run
