import { useState } from 'react'
import type { PointerEvent } from 'react'
import type { Frame } from '../hooks/useRelay.tsx'
import { fmtMsShort, fmtTime, linePath, nearestFrame, timeTicks, useWidth } from './scale.ts'

const LEFT = 52
const RIGHT = 16
const TOP = 14
const PLOT_H = 220

type LatencyProps = {
    frames: Frame[]
    faultWindow?: [number, number, number]
}

function tickName(power: number): string {
    return power >= 3 ? `${10 ** (power - 3)}s` : `${10 ** power}ms`
}

function Latency({ frames, faultWindow }: LatencyProps) {
    const { ref, width } = useWidth<HTMLDivElement>()
    const [cursor, setCursor] = useState<number | null>(null)

    const tMax = Math.max(10, frames.length ? frames[frames.length - 1].t : 0)
    const plotW = Math.max(100, width - LEFT - RIGHT)
    const x = (t: number) => LEFT + (Math.min(Math.max(t, 0), tMax) / tMax) * plotW

    const seen = frames.flatMap(frame => [frame.p50, frame.p99]).filter((ms): ms is number => ms !== null && ms > 0)
    const lo = Math.floor(Math.log10(Math.min(1, ...seen)))
    const hi = Math.max(lo + 1, Math.ceil(Math.log10(Math.max(10, ...seen))))
    const y = (ms: number) => TOP + PLOT_H - ((Math.log10(Math.max(ms, 10 ** lo)) - lo) / (hi - lo)) * PLOT_H
    const powers = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
    const height = TOP + PLOT_H + 30

    const path = (which: 'p50' | 'p99') => {
        const pieces: [number, number][][] = [[]]
        for (const frame of frames) {
            const ms = frame[which]
            if (ms === null) pieces.push([])
            else pieces[pieces.length - 1].push([x(frame.t), y(ms)])
        }
        return pieces.filter(piece => piece.length > 0).map(piece => linePath(piece.length > 1 ? piece : [piece[0], piece[0]])).join('')
    }

    function onPointerMove(event: PointerEvent<SVGSVGElement>) {
        const box = event.currentTarget.getBoundingClientRect()
        const t = ((event.clientX - box.left - LEFT) / plotW) * tMax
        setCursor(t < 0 || t > tMax ? null : t)
    }

    const at = cursor !== null && frames.length ? frames[nearestFrame(frames, cursor)] : null

    return (
        <div className="latency" ref={ref}>
            <p className="legend">
                <span><span className="line-key p50" /> p50</span>
                <span><span className="line-key p99" /> p99</span>
            </p>
            {width > 0 && (
                <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img"
                     aria-label="p50 and p99 latency of acked client writes over the whole run"
                     onPointerMove={onPointerMove} onPointerLeave={() => setCursor(null)}>
                    {powers.map(power => (
                        <g key={power}>
                            <line className="grid" x1={LEFT} x2={LEFT + plotW} y1={y(10 ** power)} y2={y(10 ** power)} />
                            <text className="tick" x={LEFT - 8} y={y(10 ** power) + 4} textAnchor="end">{tickName(power)}</text>
                        </g>
                    ))}
                    {timeTicks(tMax).map(t => (
                        <text key={t} className="tick" x={x(t)} y={TOP + PLOT_H + 20} textAnchor="middle">{fmtTime(t)}</text>
                    ))}
                    {faultWindow && (
                        <>
                            <line className="marker" x1={x(faultWindow[0])} x2={x(faultWindow[0])} y1={TOP - 6} y2={TOP + PLOT_H} />
                            <text className="marker-name" x={x(faultWindow[0]) + 5} y={TOP + 2}>faults start</text>
                            <line className="marker" x1={x(faultWindow[1])} x2={x(faultWindow[1])} y1={TOP - 6} y2={TOP + PLOT_H} />
                            <text className="marker-name" x={x(faultWindow[1]) - 5} y={TOP + 2} textAnchor="end">healed</text>
                        </>
                    )}
                    <path className="line p50" d={path('p50')} />
                    <path className="line p99" d={path('p99')} />
                    {at && <line className="cursor" x1={x(at.t)} x2={x(at.t)} y1={TOP} y2={TOP + PLOT_H} />}
                </svg>
            )}

            {at && (
                <div className="readout" style={x(at.t) > width - 220 ? { right: width - x(at.t) + 12 } : { left: x(at.t) + 12 }}>
                    <div className="readout-time">{fmtTime(at.t)} <span>{at.phase}</span></div>
                    {at.p50 === null
                        ? <div>no writes acked</div>
                        : <div><b>{fmtMsShort(at.p50)}</b> p50 · <b>{fmtMsShort(at.p99 ?? at.p50)}</b> p99</div>}
                </div>
            )}
        </div>
    )
}

export default Latency
