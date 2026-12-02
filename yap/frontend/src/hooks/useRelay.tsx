import { useEffect, useRef, useState } from 'react'

const RELAY_URL: string = import.meta.env.VITE_RELAY_URL ?? "ws://107.20.154.53:8765"
const INITIAL_BACKOFF_MS = 500
const MAX_BACKOFF_MS = 5000

export const NUM_NODES = 5

export type NodeNow = {
    up: number
    role?: number
    term?: number
    commit?: number
    conn?: number
}

export type TimelineEvent = [number, number, string, number]

export type Fault = {
    id: number
    label: string
    kind: string
    nodes: number[]
    t0: number
    t1: number | null
    hit_leader: boolean
    victim: number | null
    hit_at?: number
    detect_ms?: number | null
    elect_ms?: number | null
    ots_ms?: number | null
}

export type Frame = {
    t: number
    phase: string
    clients?: number
    nodes: NodeNow[]
    ok: number
    redirect: number
    idk: number
    timeout: number
    p50: number | null
    p99: number | null
    max: number | null
    served: number
    viable: boolean
    links: string
    ev: TimelineEvent[]
    fx: Fault[]
}

export type RunHeader = {
    id: string
    label: string
    flags: Record<string, number>
    seed: number
    seconds: number
    hard: boolean
}

export type Check = {
    name: string
    ok: boolean | null
    detail: string
}

export type Metrics = Record<string, number | null>

export type NodeAtEnd = {
    applied: number
    term: number
    keys: number
    digest: string
    hash: string
    log_idx: number
}

export type CauseRow = { key: string, label: string, group: string, fix: string, seconds: number, outages: number, longest: number }
export type ClassRow = { key: string, label: string, about: string, count: number, won: number }
export type OutageRow = { t0: number, t1: number, opener: string, by: Record<string, number> }
export type FailRow = { outcome: string, reason: string, count: number, during: Record<string, number>, turned_away?: boolean }
export type Band = { name: string, n: number, lo_ms: number, hi_ms: number, total_ms: number, phases: Record<string, number> }
export type Situation = { tag: string, slow: number, all: number }

export type SlowPart = { n: number, threshold_ms: number | null, dominant: Record<string, number>, during: Situation[] }

export type WriteStory = {
    failed: { total: number, rows: FailRow[] }
    latency: { n: number, bands: Band[], slowest: SlowPart, slowest_tenth?: SlowPart }
    throughput: { healthy_per_sec: number, seconds: number, expected: number, acked: number, lost_in_outages: number, lost_while_serving: number, by_cause: Record<string, number> }
}

export type Explain = {
    oos: number
    causes: CauseRow[]
    segments: [number, number, string, string][]
    outages: OutageRow[]
    elections: { classes: ClassRow[], list: [number, number, number, string, number, number][] }
    failover: { outages: number, detect_ms?: number | null, delay_ms?: number | null, election_ms?: number | null, back_ms: number | null }
    votes: Record<string, number>
    writes: WriteStory | null
}

export type Summary = {
    verdict: string
    passed: boolean
    unsafe: boolean
    checks: Check[]
    metrics: Metrics
    nodes: (NodeAtEnd | null)[]
    faults: Fault[]
    window: [number, number, number]
    outages: [number, number, number][]
    explain?: Explain
    explain_error?: string
}

export type ClusterStatus = {
    heardFromRelay: boolean
    bornDeadOrParticipating: number
    compileFailed: boolean
    busy: boolean
}

export type Recording = {
    header: RunHeader | null
    frames: Frame[]
    events: TimelineEvent[]
    faults: Fault[]
    summary: Summary | null
    raw: unknown
}

function emptyRecording(header: RunHeader | null): Recording {
    return { header, frames: [], events: [], faults: [], summary: null, raw: null }
}

const LAST_RUN_KEY = 'ameyaDB:lastRun'

function saveLastRun(recording: Recording) {
    try {
        sessionStorage.setItem(LAST_RUN_KEY, JSON.stringify({ run: recording.header, frames: recording.frames, summary: recording.summary }))
    } catch { /* too big or storage unavailable: the run just won't survive a reload */ }
}

function loadLastRun(): Recording {
    const recording = emptyRecording(null)
    try {
        const saved = JSON.parse(sessionStorage.getItem(LAST_RUN_KEY) ?? 'null')
        if (!saved?.run) return recording
        recording.header = saved.run
        for (const frame of saved.frames ?? []) addFrame(recording, frame)
        recording.summary = saved.summary ?? null
        if (recording.summary) recording.faults = recording.summary.faults
    } catch { /* ignore a corrupt entry */ }
    return recording
}

function addFrame(recording: Recording, frame: Frame) {
    recording.frames.push(frame)
    for (const event of frame.ev) recording.events.push(event)
    for (const fault of frame.fx) recording.faults[fault.id] = fault
}

export function useRelay() {
    const wsRef = useRef<WebSocket | null>(null)
    const backoffRef = useRef(INITIAL_BACKOFF_MS)
    const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const cancelledRef = useRef(false)

    const recordingRef = useRef<Recording>(loadLastRun())
    const redrawQueuedRef = useRef(false)

    const [connected, setConnected] = useState(false)
    const [status, setStatus] = useState<ClusterStatus>({ heardFromRelay: false, bornDeadOrParticipating: 0, compileFailed: false, busy: false })
    const [, setRedraws] = useState(0)

    useEffect(() => {
        connectToRelay()
        return () => disconnectFromRelay()
    }, [])

    function redraw() {
        if (redrawQueuedRef.current) return
        redrawQueuedRef.current = true
        requestAnimationFrame(() => {
            redrawQueuedRef.current = false
            setRedraws(count => count + 1)
        })
    }

    function connectToRelay() {
        cancelledRef.current = false
        const ws = new WebSocket(RELAY_URL)
        wsRef.current = ws

        ws.onopen = () => {
            backoffRef.current = INITIAL_BACKOFF_MS
            setConnected(true)
            ws.send(JSON.stringify({ to: "relay", msg: "i am browser" }))
        }

        ws.onmessage = (event) => {
            const update = JSON.parse(event.data)

            setStatus(old => {
                const next = {
                    heardFromRelay: true,
                    bornDeadOrParticipating: update.born_dead_or_participating,
                    compileFailed: update.compile_failed,
                    busy: update.busy,
                }
                const same = old.heardFromRelay && old.bornDeadOrParticipating === next.bornDeadOrParticipating
                    && old.compileFailed === next.compileFailed && old.busy === next.busy
                return same ? old : next
            })

            if (update.run) recordingRef.current = emptyRecording(update.run)
            if (update.frame) addFrame(recordingRef.current, update.frame)
            if (update.summary) {
                recordingRef.current.summary = update.summary
                recordingRef.current.faults = update.summary.faults
                saveLastRun(recordingRef.current)
            }
            if (update.raw) recordingRef.current.raw = update.raw
            redraw()
        }

        ws.onclose = () => {
            if (wsRef.current !== ws) return
            setConnected(false)
            if (cancelledRef.current) return
            retryTimerRef.current = setTimeout(connectToRelay, backoffRef.current)
            backoffRef.current = Math.min(backoffRef.current * 2, MAX_BACKOFF_MS)
        }
    }

    function disconnectFromRelay() {
        cancelledRef.current = true
        if (retryTimerRef.current) clearTimeout(retryTimerRef.current)
        wsRef.current?.close()
    }

    function sendMsg(data: unknown) {
        wsRef.current?.send(JSON.stringify(data))
    }

    function openSavedRun(saved: { run: RunHeader, frames: Frame[], summary: Summary | null, raw?: unknown }) {
        const recording = emptyRecording(saved.run)
        for (const frame of saved.frames) addFrame(recording, frame)
        recording.summary = saved.summary
        recording.raw = saved.raw ?? null
        if (saved.summary) recording.faults = saved.summary.faults
        recordingRef.current = recording
        saveLastRun(recording)
        setRedraws(count => count + 1)
    }

    return {
        connected, status, sendMsg, openSavedRun,
        recording: recordingRef.current,
    }
}
