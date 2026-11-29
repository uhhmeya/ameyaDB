import { useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import type { Fault, Frame, Recording, TimelineEvent } from '../hooks/useRelay.tsx'
import { NUM_NODES } from '../hooks/useRelay.tsx'
import { NODE_COLORS, fmtNum, fmtTime, linePath, nearestFrame, niceCeil, timeTicks, useWidth } from './scale.ts'

const LEFT = 132
const RIGHT = 16
const GAP = 20
const LANE_H = 28
const FAULT_H = 19
const MAX_FAULT_ROWS = 6
const STRIP_H = 18
const MIN_VIEW = 2

export type View = [number, number]

export type ElectionMark = [number, number, number, string, number, number]

const ELECTION_ROWS = [
    { key: 'necessary', label: 'necessary' },
    { key: 'retry', label: 'retry' },
    { key: 'removed_leader', label: 'removed a leader' },
    { key: 'harmless', label: 'harmless' },
    { key: 'hopeless', label: 'hopeless' },
]
const ELECTION_ROW_H = 13

type Role = 'down' | 'follower' | 'precandidate' | 'candidate' | 'leader'

type Stretch = {
    t0: number
    t1: number
    role: Role
    term: number
}

export type ServiceSpan = {
    t0: number
    t1: number
    group: string
    label: string
}

type TracksProps = {
    recording: Recording
    spans: ServiceSpan[]
    elections: ElectionMark[] | null
    view: View
    setView: (view: View | null) => void
    cursor: number | null
    setCursor: (t: number | null) => void
}

function stretchesOf(events: TimelineEvent[], node: number, tEnd: number): Stretch[] {
    const stretches: Stretch[] = []
    let role: Role = 'down'
    let since = 0
    let term = 0

    for (const [t, eventNode, kind, eventTerm] of events) {
        if (eventNode !== node) continue

        let next: Role | null = null
        if (kind === 'follower' || kind === 'precandidate' || kind === 'candidate' || kind === 'leader') next = kind
        else if (kind === 'down' || kind === 'cut') next = 'down'
        else if (kind === 'up') next = 'follower'
        if (next === null || (next === role && eventTerm === term)) continue

        if (t > since) stretches.push({ t0: since, t1: t, role, term })
        role = next
        since = Math.max(since, t)
        term = eventTerm
    }
    if (tEnd > since) stretches.push({ t0: since, t1: tEnd, role, term })
    return stretches
}

function rowsOf(faults: Fault[], tEnd: number): Fault[][] {
    const rows: Fault[][] = []
    const sorted = faults.filter(Boolean).slice().sort((a, b) => a.t0 - b.t0)
    for (const fault of sorted) {
        const row = rows.find(row => (row[row.length - 1].t1 ?? tEnd) <= fault.t0)
        if (row) row.push(fault)
        else rows.push([fault])
    }
    return rows
}

export function runEnd(recording: Recording): number {
    const { frames } = recording
    return Math.max(10, frames.length ? frames[frames.length - 1].t : 0)
}

function Tracks({ recording, spans, elections, view, setView, cursor, setCursor }: TracksProps) {
    const { ref, width } = useWidth<HTMLDivElement>()
    const [drag, setDrag] = useState<{ from: number, to: number } | null>(null)
    const { frames, events, faults } = recording

    const tNow = frames.length ? frames[frames.length - 1].t : 0
    const tMax = runEnd(recording)
    const plotW = Math.max(100, width - LEFT - RIGHT)
    const [v0, v1] = view
    const x = (t: number) => LEFT + ((Math.min(Math.max(t, v0), v1) - v0) / (v1 - v0)) * plotW
    const stripX = (t: number) => LEFT + (Math.min(Math.max(t, 0), tMax) / tMax) * plotW
    const stripT = (px: number) => Math.min(tMax, Math.max(0, ((px - LEFT) / plotW) * tMax))

    const sortedEvents = events.slice().sort((a, b) => a[0] - b[0])
    const lanes = Array.from({ length: NUM_NODES }, (_, node) => stretchesOf(sortedEvents, node, tNow))
    const inView = (t0: number, t1: number) => t1 >= v0 && t0 <= v1
    const faultRows = rowsOf(faults.filter(fault => fault && inView(fault.t0, fault.t1 ?? tNow)), tNow)
    const shownRows = faultRows.slice(0, MAX_FAULT_ROWS)
    const hiddenFaults = faultRows.slice(MAX_FAULT_ROWS).reduce((sum, row) => sum + row.length, 0)
    const shown = frames.map((_, i) => i).filter(i => (frames[i].t >= v0 && frames[i].t <= v1)
        || (i + 1 < frames.length && frames[i + 1].t >= v0 && frames[i].t < v0)
        || (i > 0 && frames[i - 1].t <= v1 && frames[i].t > v1))

    let nextY = 8
    const place = (height: number) => {
        const top = nextY
        nextY += height + GAP
        return top
    }
    const faultsY = place(Math.max(1, shownRows.length) * FAULT_H + (hiddenFaults ? 14 : 0))
    const lanesY = place(NUM_NODES * LANE_H)
    const electionsY = elections ? place(ELECTION_ROWS.length * ELECTION_ROW_H) : -1
    const serviceY = place(16)
    const writesH = 120, writesY = place(writesH)
    const latH = 110, latY = place(latH)
    const lagH = 90, lagY = place(lagH)
    const axisY = nextY - GAP + 6
    const height = axisY + 40

    const perSec = (count: number, i: number) => count / Math.max(0.1, i === 0 ? frames[0].t : frames[i].t - frames[i - 1].t)
    const acked = frames.map((frame, i) => perSec(frame.ok, i))
    const failed = frames.map((frame, i) => perSec(frame.idk + frame.timeout, i))
    const writesHi = niceCeil(Math.max(10, ...shown.map(i => Math.max(acked[i], failed[i]))))
    const writesYOf = (value: number) => writesY + writesH - (value / writesHi) * writesH

    const latHi = Math.max(100, niceCeil(Math.max(1, ...shown.map(i => frames[i].p99 ?? 0))))
    const LAT_LO = 0.1
    const latYOf = (ms: number) => latY + latH - (Math.log10(Math.max(LAT_LO, ms) / LAT_LO) / Math.log10(latHi / LAT_LO)) * latH
    const latTicks = [1, 10, 100, 1000, 10000].filter(tick => tick <= latHi)

    const lagOf = (frame: Frame, node: number) => {
        const commits = frame.nodes.filter(other => other.up && other.commit !== undefined).map(other => other.commit as number)
        const mine = frame.nodes[node]
        if (!mine.up || mine.commit === undefined || commits.length === 0) return null
        return Math.max(...commits) - mine.commit
    }
    const lagHi = Math.max(100, niceCeil(Math.max(1, ...shown.flatMap(i => frames[i].nodes.map((_, node) => lagOf(frames[i], node) ?? 0)))))
    const lagYOf = (lag: number) => lagY + lagH - (Math.log10(1 + lag) / Math.log10(1 + lagHi)) * lagH

    const lagLines = Array.from({ length: NUM_NODES }, (_, node) => {
        const pieces: [number, number][][] = [[]]
        for (const i of shown) {
            const value = lagOf(frames[i], node)
            if (value === null) pieces.push([])
            else pieces[pieces.length - 1].push([x(frames[i].t), lagYOf(value)])
        }
        return pieces.filter(piece => piece.length > 1).map(piece => linePath(piece)).join('')
    })

    const ticks = viewTicks(v0, v1)
    const cursorAt = cursor !== null && frames.length ? nearestFrame(frames, cursor) : null
    const cursorFrame = cursorAt === null ? null : frames[cursorAt]
    const cursorFaults = cursor === null ? [] : faults.filter(fault => fault && fault.t0 <= cursor && (fault.t1 ?? tNow) >= cursor)
    const cursorSpan = cursor === null ? null : spans.find(span => span.t0 <= cursor && cursor <= span.t1) ?? null

    function onPointerMove(event: PointerEvent<SVGSVGElement>) {
        const box = event.currentTarget.getBoundingClientRect()
        const t = v0 + ((event.clientX - box.left - LEFT) / plotW) * (v1 - v0)
        setCursor(t < v0 || t > v1 ? null : t)
    }

    function onKeyDown(event: KeyboardEvent<SVGSVGElement>) {
        if (!frames.length) return
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            const at = nearestFrame(frames, cursor ?? (v0 + v1) / 2)
            const next = Math.min(frames.length - 1, Math.max(0, at + (event.key === 'ArrowRight' ? 1 : -1)))
            setCursor(frames[next].t)
            if (frames[next].t > v1 || frames[next].t < v0) {
                const half = (v1 - v0) / 2
                setView([Math.max(0, frames[next].t - half), Math.min(tMax, frames[next].t + half)])
            }
            event.preventDefault()
        }
    }

    function stripPoint(event: PointerEvent<SVGSVGElement>) {
        const box = event.currentTarget.getBoundingClientRect()
        return stripT(event.clientX - box.left)
    }

    function onStripDown(event: PointerEvent<SVGSVGElement>) {
        event.currentTarget.setPointerCapture(event.pointerId)
        const t = stripPoint(event)
        setDrag({ from: t, to: t })
    }

    function onStripMove(event: PointerEvent<SVGSVGElement>) {
        if (!drag) return
        setDrag({ from: drag.from, to: stripPoint(event) })
    }

    function onStripUp(event: PointerEvent<SVGSVGElement>) {
        if (!drag) return
        const to = stripPoint(event)
        const lo = Math.min(drag.from, to), hi = Math.max(drag.from, to)
        if (hi - lo >= MIN_VIEW) setView([lo, hi])
        else {
            const half = (v1 - v0) / 2
            const center = Math.min(tMax - half, Math.max(half, lo))
            setView([Math.max(0, center - half), Math.min(tMax, center + half)])
        }
        setDrag(null)
    }

    const trackName = (name: string, y: number, note?: string) => (
        <>
            <text className="track-name" x={0} y={y + 11}>{name}</text>
            {note && <text className="track-note" x={0} y={y + 25}>{note}</text>}
        </>
    )
    const yTick = (label: string, y: number) => (
        <>
            <line className="grid" x1={LEFT} x2={LEFT + plotW} y1={y} y2={y} />
            <text className="tick" x={LEFT - 8} y={y + 4} textAnchor="end">{label}</text>
        </>
    )
    const brush = drag ? [Math.min(drag.from, drag.to), Math.max(drag.from, drag.to)] : view

    return (
        <div className="tracks" ref={ref}>
            {width > 0 && (
                <>
                    <svg className="strip" width={width} height={STRIP_H + 30} viewBox={`0 0 ${width} ${STRIP_H + 30}`}
                         role="img" aria-label="the whole run. drag across it to zoom the timeline below"
                         onPointerDown={onStripDown} onPointerMove={onStripMove} onPointerUp={onStripUp}>
                        <text className="track-name" x={0} y={12}>whole run</text>
                        <text className="track-note" x={0} y={26}>drag to zoom</text>
                        <rect className="strip-rail" x={LEFT} y={2} width={plotW} height={STRIP_H} rx={3} />
                        <line className="serving" x1={LEFT} x2={stripX(tNow)} y1={2 + STRIP_H / 2} y2={2 + STRIP_H / 2} />
                        {spans.map((span, i) => (
                            <rect key={i} className={`span ${span.group}`} x={stripX(span.t0)} y={2}
                                  width={Math.max(1.5, stripX(span.t1) - stripX(span.t0))} height={STRIP_H} />
                        ))}
                        <rect className="brush" x={stripX(brush[0])} y={0.5} width={Math.max(2, stripX(brush[1]) - stripX(brush[0]))} height={STRIP_H + 3} rx={3} />
                        {timeTicks(tMax).map(t => (
                            <text key={t} className="tick" x={stripX(t)} y={STRIP_H + 18} textAnchor="middle">{fmtTime(t)}</text>
                        ))}
                    </svg>

                    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" tabIndex={0}
                         aria-label="zoomed timeline: faults, what each node was doing, and how the cluster served writes"
                         onPointerMove={onPointerMove} onPointerLeave={() => setCursor(null)} onKeyDown={onKeyDown}>

                        {ticks.map(t => (
                            <g key={t}>
                                <line className="grid" x1={x(t)} x2={x(t)} y1={faultsY} y2={axisY} />
                                <text className="tick" x={x(t)} y={axisY + 16} textAnchor="middle">{fmtClock(t, v1 - v0)}</text>
                            </g>
                        ))}
                        <text className="axis-name" x={LEFT + plotW / 2} y={axisY + 34} textAnchor="middle">time since the run began</text>

                        {trackName('faults', faultsY)}
                        {shownRows.map((row, rowNum) => row.map(fault => {
                            const x0 = x(fault.t0), x1 = x(fault.t1 ?? tNow)
                            const w = Math.max(3, x1 - x0 - 2)
                            return (
                                <g key={fault.id}>
                                    <rect className={fault.hit_leader ? 'fault hit-leader' : 'fault'} x={x0} y={faultsY + rowNum * FAULT_H} width={w} height={FAULT_H - 4} rx={3}>
                                        <title>{fault.label}</title>
                                    </rect>
                                    {w > fault.label.length * 6.2 + 10 && (
                                        <text className={fault.hit_leader ? 'fault-label on-accent' : 'fault-label'} x={x0 + 6} y={faultsY + rowNum * FAULT_H + 10.5}>{fault.label}</text>
                                    )}
                                </g>
                            )
                        }))}
                        {hiddenFaults > 0 && (
                            <text className="track-note" x={LEFT} y={faultsY + shownRows.length * FAULT_H + 9}>
                                +{hiddenFaults} more overlapping faults in this window, hover the timeline to list them
                            </text>
                        )}

                        {lanes.map((stretches, node) => {
                            const mid = lanesY + node * LANE_H + LANE_H / 2
                            return (
                                <g key={node}>
                                    <text className="track-name" x={0} y={mid + 4}>node {node}</text>
                                    <line className="lane-rail" x1={LEFT} x2={LEFT + plotW} y1={mid} y2={mid} />
                                    {stretches.filter(stretch => stretch.role !== 'down' && inView(stretch.t0, stretch.t1)).map((stretch, i) => {
                                        const thick = stretch.role === 'leader' ? 16 : stretch.role === 'follower' ? 2 : 8
                                        const x0 = x(stretch.t0), w = Math.max(1.5, x(stretch.t1) - x0 - (stretch.role === 'follower' ? 0 : 2))
                                        const hollow = stretch.role === 'precandidate'
                                        return (
                                            <g key={i}>
                                                <rect x={x0} y={mid - thick / 2} width={w} height={thick} rx={stretch.role === 'follower' ? 0 : 3}
                                                      fill={hollow ? 'none' : NODE_COLORS[node]} stroke={hollow ? NODE_COLORS[node] : 'none'} strokeWidth={1.5}
                                                      opacity={stretch.role === 'candidate' ? 0.55 : 1} />
                                                {stretch.role === 'leader' && w > 34 && (
                                                    <text className="in-bar" x={x0 + 5} y={mid + 3.5}>t{fmtNum(stretch.term)}</text>
                                                )}
                                            </g>
                                        )
                                    })}
                                </g>
                            )
                        })}

                        {elections && (
                            <>
                                <text className="track-name" x={0} y={electionsY + 11}>elections</text>
                                <text className="track-note" x={0} y={electionsY + 25}>by kind</text>
                                {ELECTION_ROWS.map((row, i) => (
                                    <g key={row.key}>
                                        <line className="lane-rail" x1={LEFT} x2={LEFT + plotW} y1={electionsY + i * ELECTION_ROW_H + ELECTION_ROW_H / 2} y2={electionsY + i * ELECTION_ROW_H + ELECTION_ROW_H / 2} />
                                        <text className="row-tick" x={LEFT - 8} y={electionsY + i * ELECTION_ROW_H + 9.5} textAnchor="end">{row.label}</text>
                                    </g>
                                ))}
                                {elections.filter(([t]) => t >= v0 && t <= v1).map(([t, node, term, kind, won]) => {
                                    const row = ELECTION_ROWS.findIndex(entry => entry.key === kind)
                                    if (row < 0) return null
                                    return (
                                        <rect key={`${node}-${term}-${t}`} className={`elec ${kind}${won ? ' won' : ''}`} x={x(t) - 1.25} width={2.5}
                                              y={electionsY + row * ELECTION_ROW_H + 1.5} height={ELECTION_ROW_H - 3} rx={1}>
                                            <title>{`node${node} started term ${term} at ${fmtClock(t, 10)}: ${ELECTION_ROWS[row].label}${won ? ', won' : ''}`}</title>
                                        </rect>
                                    )
                                })}
                            </>
                        )}

                        {trackName('service', serviceY)}
                        <line className="serving" x1={LEFT} x2={x(tNow)} y1={serviceY + 8} y2={serviceY + 8} />
                        {spans.filter(span => inView(span.t0, span.t1)).map((span, i) => (
                            <rect key={i} className={`span ${span.group}`} x={x(span.t0)} y={serviceY} width={Math.max(2, x(span.t1) - x(span.t0))} height={16} rx={2}>
                                <title>{`${span.label}: ${(span.t1 - span.t0).toFixed(2)}s`}</title>
                            </rect>
                        ))}

                        {trackName('writes / s', writesY, 'acked, failed')}
                        {yTick(fmtNum(writesHi), writesY)}
                        {yTick(fmtNum(writesHi / 2), writesY + writesH / 2)}
                        {yTick('0', writesY + writesH)}
                        {shown.length > 1 && (
                            <>
                                <path className="wash" d={linePath(shown.map(i => [x(frames[i].t), writesYOf(acked[i])]))
                                    + `L${x(frames[shown[shown.length - 1]].t)},${writesY + writesH}L${x(frames[shown[0]].t)},${writesY + writesH}Z`} />
                                <path className="line ink" d={linePath(shown.map(i => [x(frames[i].t), writesYOf(acked[i])]))} />
                                <path className="line bad" d={linePath(shown.map(i => [x(frames[i].t), writesYOf(failed[i])]))} />
                            </>
                        )}

                        {trackName('latency', latY, 'p50, p99 (log)')}
                        {latTicks.map(tick => <g key={tick}>{yTick(tick >= 1000 ? `${tick / 1000}s` : `${tick}ms`, latYOf(tick))}</g>)}
                        {(['p50', 'p99'] as const).map(which => {
                            const pieces: [number, number][][] = [[]]
                            for (const i of shown) {
                                const ms = frames[i][which]
                                if (ms === null) pieces.push([])
                                else pieces[pieces.length - 1].push([x(frames[i].t), latYOf(ms)])
                            }
                            return <path key={which} className={which === 'p99' ? 'line ink' : 'line ink-dim'} d={pieces.filter(piece => piece.length > 1).map(linePath).join('')} />
                        })}

                        {trackName('behind by', lagY, 'entries (log)')}
                        {yTick(fmtNum(lagHi), lagY)}
                        {yTick('0', lagY + lagH)}
                        {lagLines.map((path, node) => <path key={node} className="line" d={path} stroke={NODE_COLORS[node]} />)}

                        {cursor !== null && cursor >= v0 && cursor <= v1 && <line className="cursor" x1={x(cursor)} x2={x(cursor)} y1={4} y2={axisY} />}
                    </svg>
                </>
            )}

            {cursor !== null && cursorFrame && cursor >= v0 && cursor <= v1 && (
                <div className="readout" style={{ top: STRIP_H + 40, ...(x(cursor) > width - 300 ? { right: width - x(cursor) + 14 } : { left: x(cursor) + 14 }) }}>
                    <div className="readout-time">{fmtClock(cursor, 10)} <span>{cursorFrame.phase}</span></div>
                    {cursorSpan && <div className="readout-cause"><span className={`swatch span ${cursorSpan.group}`} /> {cursorSpan.label}</div>}
                    <div><b>{fmtNum(acked[cursorAt ?? 0])}</b> writes / s</div>
                    <div><b>{cursorFrame.p50 === null ? '–' : cursorFrame.p50.toFixed(1) + 'ms'}</b> p50 · <b>{cursorFrame.p99 === null ? '–' : cursorFrame.p99.toFixed(1) + 'ms'}</b> p99</div>
                    {cursorFaults.slice(0, 8).map(fault => <div key={fault.id} className="readout-fault">{fault.label}</div>)}
                    {cursorFaults.length > 8 && <div className="readout-fault">+{cursorFaults.length - 8} more faults</div>}
                </div>
            )}
        </div>
    )
}

function viewTicks(v0: number, v1: number): number[] {
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300].find(candidate => (v1 - v0) / candidate <= 12) ?? 600
    const ticks = []
    for (let t = Math.ceil(v0 / step) * step; t <= v1 + 0.001; t += step) ticks.push(Math.round(t * 10) / 10)
    return ticks
}

function fmtClock(seconds: number, span: number): string {
    if (span > 20) return fmtTime(seconds)
    const whole = Math.max(0, seconds)
    const minutes = Math.floor(whole / 60)
    return `${minutes}:${(whole - minutes * 60).toFixed(1).padStart(4, '0')}`
}

export default Tracks
