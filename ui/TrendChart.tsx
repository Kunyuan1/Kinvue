import { useMemo, useRef, useState } from 'react'
import type { ComparedMetric, SessionRecord } from '@kinvue/core/session/types'
import {
  earlierThatDay,
  ON_THE_LINE,
  trendAsSent,
  TREND_METRICS,
  trendNotes,
  trendOf,
  trendScale,
  trendTitle,
  usualLabel,
  bandLabel,
  type Trend,
  type TrendScale,
  type TrendPoint,
} from '@kinvue/core/trend'
import { METRIC_NAME, READING_LABEL, READING_UNIT, readingText } from '@kinvue/core/scoring'
import { IN_YOUR_ZONE, knownZone, zoneUnreadable } from '@kinvue/core/session/time'
import { CHART_BOX } from './boxes'

/**
 * One metric over the baseline window, the latest check-in marked and their
 * usual drawn behind it (KV-4). The series and every sentence under it come
 * from `core/trend`; this only draws them.
 *
 * Hand-drawn SVG rather than a chart library: one line, three runtime
 * dependencies kept at three (decided by the owner). Placed by date, so a gap
 * in the check-ins shows as one.
 */

/**
 * The drawing's own coordinates; the SVG scales to the card's width. The right margin holds
 * the latest value, where no line or gridline reaches.
 */
interface Frame {
  W: number
  H: number
  PAD: { left: number; right: number; top: number; bottom: number }
  /** The axis's text, and the latest value's. */
  text: number
  valueText: number
}
const WIDE: Frame = {
  W: 640,
  H: 180,
  PAD: { left: 40, right: 72, top: 16, bottom: 28 },
  text: 11,
  valueText: 12,
}
/**
 * About a card's width on a phone, so the text is drawn near the size it is given (KV-321):
 * the wide frame scaled into one put its 11px dates at five.
 */
const NARROW: Frame = {
  W: 300,
  H: 200,
  PAD: { left: 32, right: 74, top: 16, bottom: 30 },
  text: 13,
  valueText: 14,
}

/** The day a point was captured, where it was captured (KV-28). */
/**
 * Whether dates need a year: when the points cross into another year. The
 * window has no age bound, so for someone checking in monthly it can hold two
 * "Mar 3"s (review of #162).
 */
function spansYears(points: readonly TrendPoint[]): boolean {
  // The year each date is printed with, in its own zone, not the UTC one: near
  // New Year the two differ (second review of #162).
  const years = new Set(
    points.map((p) =>
      new Date(p.capturedAt).toLocaleDateString('en-US', { ...inZone(p), year: 'numeric' }),
    ),
  )
  return years.size > 1
}

/**
 * `knownZone`, not the raw field: '' or an unknown zone throws, and this is
 * drawn above every card (review of #162).
 */
function inZone(point: TrendPoint): { timeZone?: string } {
  const zone = knownZone(point.timeZone)
  return zone === undefined ? {} : { timeZone: zone }
}

/**
 * A point's date, in the zone it was taken. One taken in a zone this device cannot read
 * is in the reader's (KV-166): the hover and the table say so beside it, where they say
 * a point is seeded, and the note under the chart counts them. The first and last dates
 * on the axis do not: they sit at the chart's edges, where a longer label is cut off, and
 * the note is beside them (review of #260).
 */
function dayOf(point: TrendPoint, withYear: boolean): string {
  return new Date(point.capturedAt).toLocaleDateString(undefined, {
    ...inZone(point),
    month: 'short',
    day: 'numeric',
    ...(withYear ? { year: 'numeric' } : {}),
  })
}

/** A reading's time, where it was taken: beside its date on a day of several. */
function timeOf(point: TrendPoint): string {
  return new Date(point.capturedAt).toLocaleTimeString(undefined, {
    ...inZone(point),
    hour: 'numeric',
    minute: '2-digit',
  })
}

/** In CSS pixels: about how far a finger rolls in a tap, and less than any scroll. */
const A_TAP_STAYS_WITHIN = 10

function Plot({
  trend,
  scale,
  frame,
}: {
  trend: Trend
  scale: TrendScale
  frame: Frame
}): React.JSX.Element {
  const { W, H, PAD } = frame
  const PLOT_W = W - PAD.left - PAD.right
  const PLOT_H = H - PAD.top - PAD.bottom
  // Which check-in, not which place along the chart: a new one arriving moves every day
  // along, and a day left showing would turn into its neighbour (review of #322).
  const [hovered, setHovered] = useState<string | null>(null)
  /** Where a finger last came down. */
  const landed = useRef<{ x: number; y: number } | null>(null)
  const unit = READING_UNIT[trend.metric]
  // One point a day, its latest reading (KV-170): the rest of the day is in the hover
  // and the table. Placed by time, so a gap between days still shows as one.
  const days = trend.days
  const points = days.map((d) => d.point)
  const withYear = spansYears(trend.points)

  const times = points.map((p) => Date.parse(p.capturedAt))
  const t0 = Math.min(...times)
  const t1 = Math.max(...times)
  // Never narrower than the band, so a calm run is drawn calm (KV-165).
  const { lo, hi, ticks } = scale

  const x = (t: number): number =>
    t1 === t0 ? PAD.left + PLOT_W / 2 : PAD.left + ((t - t0) / (t1 - t0)) * PLOT_W
  const y = (v: number): number => PAD.top + (1 - (v - lo) / (hi - lo)) * PLOT_H
  const xy = points.map((p, i) => ({
    p,
    day: days[i],
    cx: x(times[i] ?? t0),
    cy: y(p.value),
  }))
  const path = xy.map(({ cx, cy }, i) => `${i === 0 ? 'M' : 'L'}${cx},${cy}`).join(' ')
  const label = usualLabel(trend)
  const rangeLabel = bandLabel(trend)
  const range = trend.usualRange
  const first = xy[0]
  const last = xy[xy.length - 1]
  // Found in its day, which may have had a later reading since. Gone when its day is.
  const focus =
    xy.find(({ day }) => day !== undefined && [day.point, ...day.earlier].some((p) => p.id === hovered)) ??
    null

  // The crosshair snaps to the nearest day's point in time (KV-170).
  const nearest = (e: React.PointerEvent<SVGRectElement>): string | null => {
    const box = e.currentTarget.ownerSVGElement?.getBoundingClientRect()
    if (box === undefined || box.width === 0) return hovered
    const px = ((e.clientX - box.left) / box.width) * W
    let best = 0
    xy.forEach(({ cx }, i) => {
      if (Math.abs(cx - px) < Math.abs((xy[best]?.cx ?? 0) - px)) best = i
    })
    return xy[best]?.p.id ?? null
  }

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-label={
          `${trendTitle(trend)}${label === null ? '' : ` Line: ${label}.`}` +
          `${rangeLabel === null ? '' : ` Band: ${rangeLabel}.`}`
        }
      >
        {/* Where no comparison rule fires (KV-165): the latest check-in's
            point is inside exactly when none fired on it. The fill is quiet
            on purpose, so the band reads as background and not as where an
            alarm starts. Its edges carry the contrast (review of #168): the
            fill alone was 1.12:1 against the card, and the dashed edges in
            --color-muted are over 6:1, dashed so they are not the usual line.
            HRV's band has no top, so it runs to the top of the plot with a
            bottom edge only. */}
        {range !== null && (
          <g>
            <rect
              x={PAD.left}
              width={PLOT_W}
              y={y(range.high ?? hi)}
              height={y(range.low) - y(range.high ?? hi)}
              fill="var(--color-line)"
              fillOpacity={0.6}
              data-usual-range
            />
            {[range.low, range.high].map((edge) =>
              edge === null ? null : (
                <line
                  key={edge}
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={y(edge)}
                  y2={y(edge)}
                  stroke="var(--color-muted)"
                  strokeWidth={1}
                  strokeDasharray="3 3"
                  data-band-edge
                />
              ),
            )}
          </g>
        )}

        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--color-line)"
              strokeWidth={1}
            />
            <text
              x={PAD.left - 8}
              y={y(t)}
              textAnchor="end"
              dominantBaseline="middle"
              fontSize={frame.text}
              fill="var(--color-muted)"
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {t}
            </text>
          </g>
        ))}

        {/* Labelled in the key below, not here: the line it would sit on is
            where a reading that moved away from it crosses. */}
        {trend.usual !== null && (
          <line
            x1={PAD.left}
            x2={W - PAD.right}
            y1={y(trend.usual)}
            y2={y(trend.usual)}
            stroke="var(--color-muted)"
            strokeWidth={1}
          />
        )}

        {xy.length > 1 && (
          <path
            d={path}
            fill="none"
            stroke="var(--color-series)"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}

        {focus !== null && (
          <line
            x1={focus.cx}
            x2={focus.cx}
            y1={PAD.top}
            y2={H - PAD.bottom}
            stroke="var(--color-muted)"
            strokeWidth={1}
          />
        )}

        {xy.map(({ p, cx, cy }) => (
          <circle
            key={p.id}
            cx={cx}
            cy={cy}
            // A filled dot's surface ring covers half its stroke, so it is drawn
            // a step larger than a hollow one to read the same size.
            r={p.latest ? 7 : p.seeded ? 4 : 5}
            // Seeded days are hollow (KV-8): never plotted as if measured.
            fill={p.seeded ? 'var(--color-raised)' : 'var(--color-series)'}
            stroke={p.seeded ? 'var(--color-series)' : 'var(--color-raised)'}
            strokeWidth={2}
            data-seeded={p.seeded}
            data-latest={p.latest}
          />
        ))}

        {last?.p.latest === true && (
          <text
            x={last.cx + 12}
            y={last.cy}
            dominantBaseline="middle"
            fontSize={frame.valueText}
            fill="var(--color-ink)"
          >
            {`${readingText(last.p.value)} ${unit}`}
          </text>
        )}

        {/* A lone point is drawn mid-plot, so its date goes under it, not at
            the left edge (second review of #162). */}
        {first !== undefined && (
          <text
            x={first === last ? first.cx : PAD.left}
            y={H - 8}
            textAnchor={first === last ? 'middle' : 'start'}
            fontSize={frame.text}
            fill="var(--color-muted)"
            data-axis-date
          >
            {dayOf(first.p, withYear)}
          </text>
        )}
        {last !== undefined && last !== first && (
          <text
            x={last.cx}
            y={H - 8}
            textAnchor="end"
            fontSize={frame.text}
            fill="var(--color-muted)"
            data-axis-date
          >
            {dayOf(last.p, withYear)}
          </text>
        )}

        <rect
          x={PAD.left}
          y={PAD.top}
          width={PLOT_W}
          height={PLOT_H}
          fill="transparent"
          data-pointer-area
          // A mouse shows the day it is over. A finger shows the one it tapped, until it taps
          // that again or another (KV-321). A tap lifts near where it landed: a finger that
          // came down here to scroll the page is cancelled first, or lifts elsewhere, and
          // picks nothing (review of #322).
          onPointerDown={(e) => {
            landed.current = { x: e.clientX, y: e.clientY }
          }}
          onPointerMove={(e) => {
            if (e.pointerType !== 'touch') setHovered(nearest(e))
          }}
          onPointerUp={(e) => {
            const from = landed.current
            if (e.pointerType !== 'touch' || from === null) return
            if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > A_TAP_STAYS_WITHIN) return
            const tapped = nearest(e)
            setHovered(tapped === focus?.p.id ? null : tapped)
          }}
          onPointerLeave={(e) => {
            if (e.pointerType !== 'touch') setHovered(null)
          }}
        />
      </svg>

      {/* Not a live region: it changes on every pointer move, and a screen
          reader would announce each point crossed. The table below says the
          same, calmly (second review of #162). */}
      {focus !== null && (
        <div
          role="tooltip"
          className="pointer-events-none absolute top-0 rounded-md border border-(--color-line) bg-(--color-ground) px-2 py-1 text-xs"
          style={{
            left: `${(focus.cx / W) * 100}%`,
            transform: focus.cx > W / 2 ? 'translateX(-100%)' : undefined,
          }}
        >
          <p className="font-medium">{`${readingText(focus.p.value)} ${unit}`}</p>
          <p className="text-(--color-muted)">
            {dayOf(focus.p, withYear)}
            {focus.p.latest ? ' · latest' : ''}
            {focus.p.seeded ? ' · seeded demo data' : ''}
            {zoneUnreadable(focus.p.timeZone) ? ` · ${IN_YOUR_ZONE}` : ''}
          </p>
          {/* Every reading of the day is reached from its point (KV-170); the
              sentence is core's, as every sentence the chart says is. */}
          {focus.day !== undefined && earlierThatDay(focus.day, trend.metric) !== null && (
            <p className="text-(--color-muted)">{earlierThatDay(focus.day, trend.metric)}</p>
          )}
        </div>
      )}
    </div>
  )
}

/** The sentences under the chart, from `core/trend`. */
function Notes({ trend }: { trend: Trend }): React.JSX.Element {
  return (
    <>
      {trendNotes(trend).map((note) => (
        <p key={note} className="mt-1 text-sm text-(--color-muted)">
          {note}
        </p>
      ))}
    </>
  )
}

export default function TrendChart({
  records,
  personId,
  asSent = false,
  compact = false,
}: {
  records: readonly SessionRecord[]
  personId: string
  /** On a viewer's device, which holds only what it was sent: shaped by `trendAsSent` (KV-321). */
  asSent?: boolean
  /** Drawn for a narrow screen and a finger, whoever's it is. */
  compact?: boolean
}): React.JSX.Element | null {
  const [metric, setMetric] = useState<ComparedMetric>('pulse')
  const trend = useMemo(
    () => (asSent ? trendAsSent : trendOf)(records, personId, metric),
    [records, personId, metric, asSent],
  )
  // No usable check-in at all — for any metric, since that is what null means:
  // nothing to draw, and the cards say why.
  if (trend === null) return null

  const unit = READING_UNIT[metric]
  const withYear = spansYears(trend.points)
  // Of what is drawn, as `seededPoints` is, so a kind is keyed only if it is on the
  // chart (review of #262).
  const measuredPoints = trend.days.length - trend.seededPoints
  // Each reading's day, for the table: a day of several shows each reading's time,
  // and which one the line goes through (review of #262).
  const dayOfReading = new Map(
    trend.days.flatMap((d) => [d.point, ...d.earlier].map((p) => [p.id, d] as const)),
  )
  const several = (p: TrendPoint): boolean => (dayOfReading.get(p.id)?.earlier.length ?? 0) > 0
  const onTheLine = (p: TrendPoint): boolean => several(p) && dayOfReading.get(p.id)?.point.id === p.id
  // Null exactly when there are no points: nothing to draw, only to say.
  const scale = trendScale(trend)
  return (
    <section className={CHART_BOX}>
      <div className="mb-3 flex flex-wrap gap-2" role="group" aria-label="Metric">
        {TREND_METRICS.map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={m === metric}
            onClick={() => setMetric(m)}
            className={
              compact
                ? `min-h-12 rounded-lg border-2 px-4 py-2 ${
                    m === metric
                      ? 'border-(--color-ink) font-medium'
                      : 'border-(--color-control) text-(--color-muted)'
                  }`
                : `rounded-md border px-3 py-1 text-sm ${
                    m === metric
                      ? 'border-(--color-muted) text-(--color-ink)'
                      : 'border-(--color-line) text-(--color-muted) hover:bg-(--color-ground)'
                  }`
            }
          >
            {READING_LABEL[m]}
          </button>
        ))}
      </div>

      {scale === null ? (
        <>
          <p className="text-sm text-(--color-muted)">
            {`No ${METRIC_NAME[metric]} readings to draw.`}
          </p>
          {/* The notes still stand with nothing drawn: this is the tab where a
              caregiver has least else to go on (second review of #162). */}
          <Notes trend={trend} />
        </>
      ) : (
        <>
          <h2 className="mb-2 text-sm font-medium">{trendTitle(trend)}</h2>
          {/* Keyed by metric: a hovered index is a point on one metric's line,
              and a tab changed from the keyboard never fires pointerleave
              (second review of #162). */}
          <Plot key={metric} trend={trend} scale={scale} frame={compact ? NARROW : WIDE} />
          <p className="mt-2 flex flex-wrap items-center gap-4 text-xs text-(--color-muted)">
            {usualLabel(trend) !== null && (
              <span className="flex items-center gap-1">
                <svg width="14" height="10" aria-hidden="true">
                  <line x1="0" x2="14" y1="5" y2="5" stroke="var(--color-muted)" strokeWidth="1" />
                </svg>
                {usualLabel(trend)}
              </span>
            )}
            {bandLabel(trend) !== null && (
              <span className="flex items-center gap-1">
                <svg width="14" height="10" aria-hidden="true">
                  <rect width="14" height="10" fill="var(--color-line)" fillOpacity="0.6" />
                  <line x1="0" x2="14" y1="0.5" y2="0.5" stroke="var(--color-muted)" strokeDasharray="3 3" />
                  <line x1="0" x2="14" y1="9.5" y2="9.5" stroke="var(--color-muted)" strokeDasharray="3 3" />
                </svg>
                {bandLabel(trend)}
              </span>
            )}
            {/* Each kind keyed only if it is on the chart: an all-seeded demo
                has no filled dot to explain (review of #162). */}
            {trend.seededPoints > 0 && (
              <>
                {measuredPoints > 0 && (
                  <span className="flex items-center gap-1">
                    <svg width="10" height="10" aria-hidden="true">
                      <circle cx="5" cy="5" r="4" fill="var(--color-series)" />
                    </svg>
                    measured
                  </span>
                )}
                <span className="flex items-center gap-1">
                  <svg width="10" height="10" aria-hidden="true">
                    <circle
                      cx="5"
                      cy="5"
                      r="3.5"
                      fill="none"
                      stroke="var(--color-series)"
                      strokeWidth="1.5"
                    />
                  </svg>
                  seeded demo data
                </span>
              </>
            )}
          </p>
          <Notes trend={trend} />
          <details className="mt-2 text-sm">
            <summary className={`cursor-pointer text-(--color-muted) ${compact ? 'py-3' : ''}`}>
              Show as a table
            </summary>
            <table className="mt-2 w-full text-left">
              <thead className="text-(--color-muted)">
                <tr>
                  <th className="font-normal">Date</th>
                  <th className="font-normal">{`${READING_LABEL[metric]} (${unit})`}</th>
                  <th className="font-normal" />
                </tr>
              </thead>
              <tbody style={{ fontVariantNumeric: 'tabular-nums' }}>
                {[...trend.points].reverse().map((p) => (
                  <tr key={p.id}>
                    <td>{several(p) ? `${dayOf(p, withYear)}, ${timeOf(p)}` : dayOf(p, withYear)}</td>
                    <td>{readingText(p.value)}</td>
                    <td className="text-(--color-muted)">
                      {[
                        p.latest ? 'latest' : '',
                        onTheLine(p) ? ON_THE_LINE : '',
                        p.seeded ? 'seeded demo data' : '',
                        zoneUnreadable(p.timeZone) ? IN_YOUR_ZONE : '',
                      ]
                        .filter((s) => s !== '')
                        .join(' · ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>
        </>
      )}
    </section>
  )
}
