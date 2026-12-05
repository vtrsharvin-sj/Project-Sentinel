import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { evidenceRowText } from './IncidentDetail'
import Incidents from './Incidents'

describe('evidenceRowText', () => {
  it('formats metric, log and event rows', () => {
    expect(evidenceRowText({ kind: 'metric', service: 'orders-api', metric: 'cpu_percent', value: 91.5 })).toBe(
      'orders-api cpu_percent = 91.50',
    )
    expect(evidenceRowText({ kind: 'log', service: 'gateway', severity: 'error', message: 'boom' })).toBe(
      'gateway [error] boom',
    )
    expect(evidenceRowText({ kind: 'event', service: 'postgres', type: 'die', detail: 'exit 1' })).toBe(
      'postgres die - exit 1',
    )
  })
})

describe('Incidents ?id= link', () => {
  it('redirects to the incident detail route', () => {
    render(
      <MemoryRouter initialEntries={['/incidents?id=7']}>
        <Routes>
          <Route path="/incidents" element={<Incidents />} />
          <Route path="/incidents/:id" element={<div>detail 7</div>} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByText('detail 7')).toBeTruthy()
  })
})
