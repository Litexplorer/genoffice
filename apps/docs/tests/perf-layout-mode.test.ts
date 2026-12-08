import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installPerfMarkers,
  layoutMode,
  report,
  resetPerfMarks,
  setLayoutMode,
} from '../src/renderer/perf-markers'

afterEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  setLayoutMode('old')
  resetPerfMarks()
  vi.restoreAllMocks()
})

describe('layout mode switch', () => {
  it('starts on the URL value and switches at runtime without a reload', () => {
    expect(layoutMode()).toBe('old')

    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(setLayoutMode('sharded')).toBe('sharded')
    expect(layoutMode()).toBe('sharded')
    expect(report().layoutMode).toBe('sharded')

    setLayoutMode('old')
    expect(layoutMode()).toBe('old')
    expect(report().layoutMode).toBe('old')
  })

  it('reaches the switch and the current mode through window', () => {
    installPerfMarkers()
    const w = window as unknown as {
      __docsLayout?: (mode: 'old' | 'sharded') => string
      __docsPerf?: { report: () => { layoutMode: string } }
    }
    vi.spyOn(console, 'log').mockImplementation(() => {})

    expect(w.__docsLayout!('sharded')).toBe('sharded')
    expect(w.__docsPerf!.report().layoutMode).toBe('sharded')
    expect(w.__docsLayout!('old')).toBe('old')
    expect(w.__docsPerf!.report().layoutMode).toBe('old')
  })
})
