import { useState } from 'react'
import type { PointerEvent } from 'react'
import type { Frame } from '../hooks/useRelay.tsx'
import { fmtMsShort, fmtTime, linePath, nearestFrame, timeTicks, useWidth } from './scale.ts'

const LEFT = 52
const RIGHT = 16
const TOP = 24
const PLOT_H = 220
const POINTS = 150

type LatencyProps = {
    frames: Frame[]
    faultWindow?: number[]
}

type Point = { t: number, p50: number | null, phase: string }

function tickName(power: number): string {
    return power >= 3 ? `${10 ** (power - 3)}s` : `${10 ** power}ms`
}

// frames are noisy: show the median p50 of each of about POINTS steps, and a gap only where a whole step acked nothing
function smooth(frames: Frame[], tMax: number): Point[] {
    const step = tMax / POINTS
    const points: Point[] = []
    let i = 0
    while (i < frames.length) {
        const bucket = Math.floor(frames[i].t / step)
        let j = i
        while (j < frames.length && Math.floor(frames[j].t / step) === bucket) j++
        const inStep = frames.slice(i, j)
        const acked = inStep.map(frame => frame.p50).filter((ms): ms is number => ms !== null).sort((a, b) => a - b)
        points.push({
            t: Math.min(tMax, (bucket + 0.5) * step),
            p50: acked.length ? acked[Math.floor(acked.length / 2)] : null,
            phase: inStep[Math.floor(inStep.length / 2)].phase,
        })
        i = j
    }
    return points
}

function Latency({ frames, faultWindow }: LatencyProps) {
    const { ref, width } = useWidth<HTMLDivElement>()
    const [cursor, setCursor] = useState<number | null>(null)

    const tMax = Math.max(10, frames.length ? frames[frames.length - 1].t : 0)
    const plotW = Math.max(100, width - LEFT - RIGHT)
    const x = (t: number) => LEFT + (Math.min(Math.max(t, 0), tMax) / tMax) * plotW
    const points = smooth(frames, tMax)

    const seen = points.map(point => point.p50).filter((ms): ms is number => ms !== null && ms > 0)
    const lo = Math.floor(Math.log10(Math.min(1, ...seen)))
    const hi = Math.max(lo + 1, Math.ceil(Math.log10(Math.max(10, ...seen))))
    const y = (ms: number) => TOP + PLOT_H - ((Math.log10(Math.max(ms, 10 ** lo)) - lo) / (hi - lo)) * PLOT_H
    const powers = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
    const height = TOP + PLOT_H + 30

    const pieces: [number, number][][] = [[]]
    for (const point of points) {
        if (point.p50 === null) pieces.push([])
        else pieces[pieces.length - 1].push([x(point.t), y(point.p50)])
    }
    const path = pieces.filter(piece => piece.length > 0).map(piece => linePath(piece.length > 1 ? piece : [piece[0], piece[0]])).join('')

    const markers: { t: number, name: string, side: 'start' | 'end' }[] = []
    if (faultWindow) {
        markers.push({ t: faultWindow[0], name: 'faults start', side: 'start' }, { t: faultWindow[1], name: 'healed', side: 'end' })
        if (faultWindow.length > 3) markers.push({ t: faultWindow[2], name: 'max writes', side: 'start' }, { t: faultWindow[3], name: 'healed again', side: 'end' })
    }
    // on a narrow chart the names run into each other: keep the line, drop a name that would overlap one already placed
    const placed: [number, number][] = []
    const named = markers.map(marker => {
        const at = x(marker.t), wide = marker.name.length * 6.5
        const span = marker.side === 'start' ? [at + 5, at + 5 + wide] : [at - 5 - wide, at - 5]
        const clear = placed.every(([a, b]) => span[1] + 6 < a || span[0] - 6 > b)
        if (clear) placed.push([span[0], span[1]])
        return { ...marker, at, clear }
    })

    function onPointerMove(event: PointerEvent<SVGSVGElement>) {
        const box = event.currentTarget.getBoundingClientRect()
        const t = ((event.clientX - box.left - LEFT) / plotW) * tMax
        setCursor(t < 0 || t > tMax ? null : t)
    }

    const at = cursor !== null && points.length ? points[nearestFrame(points, cursor)] : null

    return (
        <div className="latency" ref={ref}>
            <p className="legend">
                <span><span className="line-key p50" /> p50</span>
            </p>
            {width > 0 && (
                <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
                     aria-label="p50 latency of acked client writes over the whole run"
                     onPointerMove={onPointerMove} onPointerLeave={() => setCursor(null)}>
                    {powers.map(power => (
                        <g key={power}>
                            <line className="grid" x1={LEFT} x2={LEFT + plotW} y1={y(10 ** power)} y2={y(10 ** power)} />
                            <line className="axis" x1={LEFT - 4} x2={LEFT} y1={y(10 ** power)} y2={y(10 ** power)} />
                            <text className="tick" x={LEFT - 8} y={y(10 ** power) + 4} textAnchor="end">{tickName(power)}</text>
                        </g>
                    ))}
                    {timeTicks(tMax).map(t => (
                        <g key={t}>
                            <line className="axis" x1={x(t)} x2={x(t)} y1={TOP + PLOT_H} y2={TOP + PLOT_H + 4} />
                            <text className="tick" x={x(t)} y={TOP + PLOT_H + 18} textAnchor="middle">{fmtTime(t)}</text>
                        </g>
                    ))}
                    <line className="axis" x1={LEFT} x2={LEFT} y1={TOP} y2={TOP + PLOT_H} />
                    <line className="axis" x1={LEFT} x2={LEFT + plotW} y1={TOP + PLOT_H} y2={TOP + PLOT_H} />
                    {named.map(marker => (
                        <g key={marker.name}>
                            <line className="marker" x1={marker.at} x2={marker.at} y1={TOP - 6} y2={TOP + PLOT_H} />
                            {marker.clear && <text className="marker-name" x={marker.at + (marker.side === 'start' ? 5 : -5)} y={TOP - 10} textAnchor={marker.side}>{marker.name}</text>}
                        </g>
                    ))}
                    <path className="line p50" d={path} />
                    {at && <line className="cursor" x1={x(at.t)} x2={x(at.t)} y1={TOP} y2={TOP + PLOT_H} />}
                </svg>
            )}

            {at && (
                <div className="readout" style={x(at.t) > width - 220 ? { right: width - x(at.t) + 12 } : { left: x(at.t) + 12 }}>
                    <div className="readout-time">{fmtTime(at.t)} <span>{at.phase}</span></div>
                    {at.p50 === null ? <div>no writes acked</div> : <div><b>{fmtMsShort(at.p50)}</b> p50</div>}
                </div>
            )}
        </div>
    )
}

export default Latency
