import { describe, expect, it } from 'vitest'
import { baselineShare, chartMarkers, chartViews, fmtSeconds, highlightParts, latestResolved, phaseCells } from './incidentProof'
import { inProgressProof, resolvedProof } from './proofFixture'

describe('incident proof helpers', () => {
  it('formats durations', () => {
    expect(fmtSeconds(38)).toBe('38 s')
    expect(fmtSeconds(150)).toBe('2.5 min')
    expect(fmtSeconds(null)).toBe('n/a')
  })

  it('splits text around the highlighted key value', () => {
    expect(highlightParts('error_rate = 0.79', '0.79')).toEqual([
      { text: 'error_rate = ', hit: false },
      { text: '0.79', hit: true },
    ])
    expect(highlightParts('nothing here', 'zzz')).toEqual([{ text: 'nothing here', hit: false }])
    expect(highlightParts('plain', null)).toEqual([{ text: 'plain', hit: false }])
  })

  it('lists the four phases and the share of the manual baseline', () => {
    const t = resolvedProof().timings
    expect(phaseCells(t).map((c) => c.key)).toEqual(['detect', 'diagnose', 'act', 'recover'])
    expect(baselineShare(t)).toBeCloseTo((38 / 900) * 100)
    expect(baselineShare(inProgressProof().timings)).toBeNull()
  })

  it('scales error_rate to percent and keeps known labels', () => {
    const [v] = chartViews(resolvedProof().chart)
    expect(v.label).toBe('Error rate')
    expect(v.rows[1].value).toBeCloseTo(80)
  })

  it('returns only the markers that exist, in time order', () => {
    expect(chartMarkers(resolvedProof().chart).map((m) => m.key)).toEqual(['detected', 'action_applied', 'recovered'])
    expect(chartMarkers(inProgressProof().chart).map((m) => m.key)).toEqual(['detected'])
  })

  it('picks the most recently resolved incident', () => {
    const list = [
      { id: 1, state: 'resolved', resolved_ts: 100 },
      { id: 2, state: 'investigating', created_ts: 900 },
      { id: 3, state: 'resolved', resolved_ts: 300 },
      { id: 4, state: 'escalated', resolved_ts: 999 },
    ]
    expect(latestResolved(list)?.id).toBe(3)
    expect(latestResolved([{ id: 9, state: 'open' }])).toBeNull()
    expect(latestResolved([])).toBeNull()
  })
})
