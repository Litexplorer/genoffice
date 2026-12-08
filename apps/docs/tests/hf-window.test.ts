/**
 * M4c: the header/footer window found arithmetically — the page turns a pass
 * computed plus the scroller position, no rect read (hf-window.hfWindowFromScroll)
 * — and the page-turn tops it searches (pagination-cuts.pageTurnTops).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PageCut } from '../src/renderer/pagination-cuts'
import { pageTurnTops } from '../src/renderer/pagination-cuts'
import {
  HF_OVERSCAN,
  hfPageBuilt,
  hfWindowDebug,
  hfWindowFromScroll,
  hfWindowMode,
  hfWindowNeedsAnchor,
  noteHfCanvasOrigin,
  noteHfPageCount,
  noteHfPageTops,
  noteHfScrollTop,
  noteHfViewportHeight,
  setHfWindow,
  setHfWindowMode,
} from '../src/renderer/editor/hf-window'

/** a page turn as the gap builder + applyGapLedger leave it */
function cut(start: number, gapOffsetPx: number, gap?: { heightPx: number; flowTopPx?: number }) {
  return {
    start,
    gapOffsetPx,
    flowOffsetPx: gapOffsetPx,
    ...(gap ? { gap: { kind: 'block', marginBottomPx: 90, marginTopPx: 10, ...gap } } : {}),
  } as unknown as PageCut
}

describe('pageTurnTops', () => {
  it('places every turn from the slice boundary and the accumulated gap heights', () => {
    const tops = pageTurnTops([
      cut(0, 0),
      cut(1000, 200, { heightPx: 200 }),
      cut(2000, 400, { heightPx: 200 }),
    ])
    // gap top = boundary + gaps above (its own included) - its own height
    expect(tops).toEqual([0, 1000, 2200])
  })

  it('prefers the flow top an earlier pass learned from the DOM', () => {
    const tops = pageTurnTops([
      cut(0, 0),
      cut(1000, 200, { heightPx: 200 }),
      cut(2000, 400, { heightPx: 200, flowTopPx: 1905 }),
    ])
    expect(tops[2]).toBe(1905 + 200)
  })

  it('keeps a page without a turn of its own at the page above', () => {
    const tops = pageTurnTops([cut(0, 0), cut(1000, 200, { heightPx: 200 }), cut(1500, 200)])
    expect(tops).toEqual([0, 1000, 1000])
  })
})

describe('hfWindowFromScroll', () => {
  /** 285 pages, 1000 px of paper each, a 100 px turn between them, all at zoom 1;
   *  the canvas' first page starts 500 px into the scroller's content */
  const TURNS = Array.from({ length: 285 }, (_, i) => i * 1100)
  const ORIGIN = 500
  const VIEW = 800

  beforeEach(() => {
    setHfWindowMode('calc')
    setHfWindow(0, 2)
    noteHfPageCount(285)
    noteHfPageTops(TURNS)
    noteHfCanvasOrigin(ORIGIN, 1)
    noteHfViewportHeight(VIEW)
    noteHfScrollTop(0)
  })

  it('holds (null) until a sync anchors the canvas, and never reads a box to do it', async () => {
    // a fresh module instance = a canvas no pass has reported to yet
    vi.resetModules()
    const fresh = await import('../src/renderer/editor/hf-window')
    fresh.noteHfPageTops(TURNS)
    expect(fresh.hfWindowNeedsAnchor(1)).toBe(true)
    expect(fresh.hfWindowFromScroll(1)).toBeNull()
    // what a scroll sync (or the pass' own first reader) hands over
    fresh.noteHfCanvasOrigin(ORIGIN, 1)
    expect(fresh.hfWindowNeedsAnchor(1)).toBe(true) // no viewport height yet
    fresh.noteHfViewportHeight(VIEW)
    fresh.noteHfScrollTop(ORIGIN + 100 * 1100)
    expect(fresh.hfWindowNeedsAnchor(1)).toBe(false)
    expect(fresh.hfWindowFromScroll(1)).toEqual({
      first: 100 - 1 - HF_OVERSCAN,
      last: 100 + HF_OVERSCAN,
    })
  })

  it('finds the pages around the viewport, one page of overscan each side', () => {
    // page 100's content top exactly at the viewport top
    noteHfScrollTop(ORIGIN + 100 * 1100)
    expect(hfWindowFromScroll(1)).toEqual({
      first: 100 - 1 - HF_OVERSCAN,
      last: 100 + HF_OVERSCAN,
    })
    // half a page down: pages 100 and 101 are on screen
    noteHfScrollTop(ORIGIN + 100 * 1100 + 550)
    expect(hfWindowFromScroll(1)).toEqual({
      first: 100 - HF_OVERSCAN,
      last: 101 + HF_OVERSCAN,
    })
  })

  it('scales with the zoom instead of reading the rendered boxes', () => {
    noteHfCanvasOrigin(ORIGIN, 1.5)
    noteHfViewportHeight(VIEW * 1.5)
    noteHfScrollTop(ORIGIN + 100 * 1100 * 1.5)
    expect(hfWindowFromScroll(1.5)).toEqual({
      first: 100 - 1 - HF_OVERSCAN,
      last: 100 + HF_OVERSCAN,
    })
  })

  it('refuses a zoom the canvas origin was not measured at', () => {
    expect(hfWindowFromScroll(0.9)).toBeNull()
    expect(hfWindowNeedsAnchor(0.9)).toBe(true)
  })

  it('clamps the far end of the document to the page count', () => {
    const last = 284
    noteHfScrollTop(ORIGIN + last * 1100 + 400)
    const next = hfWindowFromScroll(1)
    expect(next).not.toBeNull()
    expect(setHfWindow(next!.first, next!.last)).toBe(true)
    expect(hfPageBuilt(last)).toBe(true)
    expect(hfPageBuilt(last + 1)).toBe(false)
    expect(hfWindowDebug()).toMatchObject({ first: last - 1, last })
  })
})

describe('window mode', () => {
  it('defaults to the arithmetic window and switches to the rect scan live', () => {
    expect(hfWindowMode()).toBe('calc')
    expect(setHfWindowMode('dom')).toBe('dom')
    expect(hfWindowMode()).toBe('dom')
    expect(setHfWindowMode('calc')).toBe('calc')
    // anything else means the default
    expect(setHfWindowMode('nonsense' as never)).toBe('calc')
  })
})
