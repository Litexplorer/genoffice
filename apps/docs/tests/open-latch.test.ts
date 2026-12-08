import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FONT_SETTLE_PASSES,
  OPEN_FONT_WAIT_MS,
  OpenPassLatch,
  armOpenLatch,
  bumpPassFontEpoch,
  openLatchSnapshot,
  onOpenLatchOpened,
  passFontEpoch,
  requestPass,
  resetOpenLatch,
  settleOpenLatch,
  type PassRequest,
} from '../src/renderer/open-latch'

/** the document reference and the width a pass reads */
const docA = { name: 'a' }
/** a short bound for the wired tests (the shipped one is OPEN_FONT_WAIT_MS) */
const FONT_BOUND_MS = 50
const docB = { name: 'b' }

const req = (over: Partial<PassRequest> = {}): PassRequest => ({
  reason: 'full',
  signature: { geometry: [docA, 612, 'print|0'], fonts: 0 },
  ...over,
})

afterEach(() => {
  resetOpenLatch()
  delete (document as unknown as { fonts?: FontFaceSet }).fonts
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('open latch', () => {
  it('holds every request until content, fonts and the alias answer are in', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    expect(latch.request(req())).toEqual({ status: 'held', why: 'open' })
    expect(latch.request(req({ reason: 'streaming' }))).toEqual({ status: 'held', why: 'open' })
    const snap = latch.snapshot()
    expect(snap.held).toBe(2)
    // the first reason is the one recorded, not the last
    expect(snap.pendingReason).toBe('full')
    expect(snap.phase).toBe('holding')

    latch.settle('content')
    latch.settle('fonts')
    expect(latch.request(req())).toEqual({ status: 'held', why: 'open' })
    latch.settle('aliases')
    expect(latch.snapshot().phase).toBe('open')
    // the pass that runs is the one the latch released, not a fourth duplicate
    expect(latch.request(req({ reason: 'edit' }))).toEqual({ status: 'ran', why: '' })
  })

  it('notifies its subscribers exactly once, when the last wait lands', () => {
    const latch = new OpenPassLatch()
    const opened = vi.fn()
    latch.onOpened(opened)
    latch.arm()
    latch.settle('fonts')
    latch.settle('aliases')
    expect(opened).not.toHaveBeenCalled()
    latch.settle('content')
    expect(opened).toHaveBeenCalledTimes(1)
    latch.settle('fonts')
    expect(opened).toHaveBeenCalledTimes(1)
  })

  it('opens on the font bound and marks the pass as a fallback one', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    latch.settle('content')
    latch.timeOutFontWaits()
    const snap = latch.snapshot()
    expect(snap.phase).toBe('open')
    expect(snap.fontsTimedOut).toBe(true)
    expect(snap.waits).toEqual({ content: true, fonts: true, aliases: true })
  })

  it('refuses a request that carries the signature already paginated', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    latch.settle('content')
    latch.settle('fonts')
    latch.settle('aliases')
    expect(latch.request(req())).toEqual({ status: 'ran', why: '' })
    // the streamed tail settling, document.fonts.ready and the alias answer all
    // ask for the same document: one pass, three refusals
    expect(latch.request(req({ reason: 'streaming' }))).toEqual({
      status: 'skipped',
      why: 'same-geometry',
    })
    expect(latch.request(req({ reason: 'edit' }))).toEqual({
      status: 'skipped',
      why: 'same-geometry',
    })
    expect(latch.snapshot().skipped).toBe(2)
    // the same width and view with a new document is a real pass
    expect(
      latch.request(req({ signature: { geometry: [docB, 612, 'print|0'], fonts: 0 } })),
    ).toEqual({ status: 'ran', why: '' })
    // so is a new width on the same document
    expect(
      latch.request(req({ signature: { geometry: [docA, 480, 'print|0'], fonts: 0 } })),
    ).toEqual({ status: 'ran', why: '' })
    // and a display-mode / view-mode switch
    expect(
      latch.request(req({ signature: { geometry: [docA, 612, 'web|0'], fonts: 0 } })),
    ).toEqual({ status: 'ran', why: '' })
  })

  it('lets a landing font earn one make-up pass, never a chain', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    latch.timeOutFontWaits()
    latch.settle('content')
    expect(latch.request(req())).toEqual({ status: 'ran', why: '' })
    const fontsLanded = req({ reason: 'fonts', signature: { geometry: [docA, 612, 'print|0'], fonts: 1 } })
    expect(latch.request(fontsLanded)).toEqual({ status: 'ran', why: '' })
    for (let face = 2; face <= 5; face++) {
      expect(
        latch.request({
          reason: 'fonts',
          signature: { geometry: [docA, 612, 'print|0'], fonts: face },
        }),
      ).toEqual({ status: 'skipped', why: 'font-settled' })
    }
    expect(latch.snapshot().fontBudget).toBe(0)
    // a real geometry change refills the budget: the bound is per settle window
    expect(
      latch.request(req({ signature: { geometry: [docB, 612, 'print|0'], fonts: 5 } })),
    ).toEqual({ status: 'ran', why: '' })
    expect(latch.snapshot().fontBudget).toBe(FONT_SETTLE_PASSES)
  })

  it('never refuses a follow-up pass or an explicit layout read', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    expect(latch.request(req({ reason: 'followup:float-geometry', followUp: true }))).toEqual({
      status: 'ran',
      why: '',
    })
    expect(latch.request(req({ reason: 'layout', force: true }))).toEqual({
      status: 'ran',
      why: '',
    })
    // held nothing: the algorithm's own passes are not settle re-announcements
    expect(latch.snapshot().held).toBe(0)
    expect(latch.snapshot().phase).toBe('holding')
  })

  it('passes everything through before any open was armed', () => {
    const latch = new OpenPassLatch()
    expect(latch.request(req())).toEqual({ status: 'ran', why: '' })
    expect(latch.request(req())).toEqual({ status: 'skipped', why: 'same-geometry' })
  })

  it('forgets the previous open when a new one is armed', () => {
    const latch = new OpenPassLatch()
    latch.arm()
    latch.timeOutFontWaits()
    latch.settle('content')
    latch.request(req())
    latch.request(req())
    latch.arm()
    const snap = latch.snapshot()
    expect(snap.ran).toBe(0)
    expect(snap.skipped).toBe(0)
    expect(snap.held).toBe(0)
    expect(snap.phase).toBe('holding')
    // the next open's first pass runs even with an identical signature
    latch.timeOutFontWaits()
    latch.settle('content')
    expect(latch.request(req())).toEqual({ status: 'ran', why: '' })
  })
})

describe('open latch wiring', () => {
  it('opens a document in one pass once the tail, the fonts and the aliases land', async () => {
    /** a FontFaceSet stand-in: nothing is loading, ready is already resolved */
    const fonts = { status: 'loaded' as FontFaceSet['status'], ready: Promise.resolve() }
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true })
    armOpenLatch()
    expect(openLatchSnapshot().phase).toBe('holding')
    // the effect's first mount and the streaming paced passes are all held
    expect(requestPass(req({ reason: 'streaming' })).status).toBe('held')
    expect(requestPass(req({ reason: 'fonts' })).status).toBe('held')
    // content (no phased tail in this fixture) and fonts settle on the next frames
    await new Promise((resolve) => setTimeout(resolve, 60))
    settleOpenLatch('aliases')
    expect(openLatchSnapshot().phase).toBe('open')
    expect(requestPass(req({ reason: 'aliases' }))).toEqual({ status: 'ran', why: '' })
    expect(requestPass(req({ reason: 'fonts' }))).toEqual({
      status: 'skipped',
      why: 'same-geometry',
    })
    const snap = openLatchSnapshot()
    expect(snap.ran).toBe(1)
    expect(snap.skipped).toBe(1)
    expect(snap.held).toBe(2)
  })

  it('bounds the font wait and reports the timeout', async () => {
    vi.useFakeTimers()
    const fonts = { status: 'loading' as FontFaceSet['status'], ready: new Promise<void>(() => {}) }
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true })
    armOpenLatch(FONT_BOUND_MS)
    expect(openLatchSnapshot().phase).toBe('holding')
    vi.advanceTimersByTime(FONT_BOUND_MS - 5)
    expect(openLatchSnapshot().phase).toBe('holding')
    vi.advanceTimersByTime(10)
    const snap = openLatchSnapshot()
    expect(snap.phase).toBe('open')
    // the alias wait is bounded by the same deadline, the fonts by the latch's
    expect(snap.fontsTimedOut).toBe(true)
    expect(FONT_BOUND_MS).toBeLessThan(OPEN_FONT_WAIT_MS)
  })

  it('tracks the font epoch separately from the geometry', () => {
    resetOpenLatch()
    const before = passFontEpoch()
    expect(bumpPassFontEpoch()).toBe(before + 1)
    expect(passFontEpoch()).toBe(before + 1)
    // a subscriber registered through the module API sees the opening
    const opened = vi.fn()
    const off = onOpenLatchOpened(opened)
    armOpenLatch()
    settleOpenLatch('aliases')
    settleOpenLatch('fonts')
    settleOpenLatch('content')
    expect(opened).toHaveBeenCalledTimes(1)
    off()
  })
})
