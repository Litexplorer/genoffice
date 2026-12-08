/**
 * Open-time and pagination-pass marks: observation only, no layout behaviour.
 *
 * Everything here is opt-in through `?perf` in the renderer URL. With the flag
 * off every entry point returns on its first `if`, so a normal session pays no
 * timestamps, no allocation and no observer.
 *
 * `?layout=old|sharded` is the M0 rollback switch for the pagination rewrite.
 * The URL is only the starting value: `window.__docsLayout('sharded')` switches
 * the mode for the running session, and the mode is read at pass time (never
 * captured at import), so a switch applies to the very next pass, no reload.
 */

import {
  hfWindowDebug,
  setHfBuildMode,
  setHfWindowMode,
  type HfBuildMode,
  type HfWindowMode,
} from './editor/hf-window'
import { gapTopMode, setGapTopMode, type GapTopMode } from './editor/gap-top-mode'

/** what became of a pass request: `ran` paginated, `skipped` carried the
 *  signature of the pass that already ran, `held` arrived while the open latch
 *  was still waiting for content/fonts/aliases (open-latch.ts) */
export type PassStatus = 'ran' | 'skipped' | 'held'

/** one pagination pass: what asked for it, how long it took, how many blocks */
export interface PassMark {
  reason: string
  ms: number
  blocks: number
  status: PassStatus
}

/** a main-thread stall Chromium reported as a long task */
export interface LongTaskMark {
  start: number
  duration: number
}

export interface PerfReport {
  /** ms since the current open started (keeps growing until the next open) */
  openMs: number
  /** ms from the open start to the first mounted frame, 0 before it */
  firstPaintMs: number
  /** every pass request, in order: the ones that ran and the refused ones */
  passes: PassMark[]
  longTasks: LongTaskMark[]
  /** passes that actually paginated (`skipped`/`held` requests cost nothing) */
  passCount: number
  /** requests refused because the same layout was already paginated */
  skippedPasses: number
  /** requests refused while the open latch was still closed */
  heldPasses: number
  /** the pagination path the next pass takes (switches live, see setLayoutMode) */
  layoutMode: LayoutMode
  /** how the next pass stamps its page-gap flow tops (M4d, see setGapTopMode) */
  gapTop: GapTopMode
}

const PASS_LIMIT = 200
const LONG_TASK_MIN_MS = 200
const LONG_TASK_LIMIT = 200

function search(): string {
  return typeof location === 'undefined' ? '' : location.search
}

export type LayoutMode = 'old' | 'sharded'

/** the `?layout=` value the page loaded with; the session may switch after this */
let currentLayoutMode: LayoutMode =
  new URLSearchParams(search()).get('layout') === 'sharded' ? 'sharded' : 'old'

/** which pagination path the next pass takes; read at pass time, not at import,
 *  so a runtime switch (window.__docsLayout) needs no reload */
export function layoutMode(): LayoutMode {
  return currentLayoutMode
}

/** switch the pagination path for the rest of the session; returns the mode in
 *  effect (anything that is not 'sharded' means the old, one-shot pass) */
export function setLayoutMode(mode: LayoutMode): LayoutMode {
  currentLayoutMode = mode === 'sharded' ? 'sharded' : 'old'
  console.log(`docs: layout mode = ${currentLayoutMode}`)
  return currentLayoutMode
}

let enabled = new URLSearchParams(search()).has('perf')
let openAt = 0
let firstPaintAt = 0
let passAt = 0
let passBlocks = 0
let passReason = 'pass'
let passes: PassMark[] = []
let longTasks: LongTaskMark[] = []
let observer: PerformanceObserver | null = null

function watchLongTasks(): void {
  if (observer || typeof PerformanceObserver === 'undefined') return
  try {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration < LONG_TASK_MIN_MS) continue
        longTasks.push({
          start: Math.round(entry.startTime),
          duration: Math.round(entry.duration),
        })
      }
      if (longTasks.length > LONG_TASK_LIMIT) longTasks = longTasks.slice(-LONG_TASK_LIMIT)
    })
    observer.observe({ entryTypes: ['longtask'] })
  } catch {
    // a platform without long-task support still gets the open and pass marks
    observer = null
  }
}

/** an open begins: before its bytes are read */
export function markOpenStart(): void {
  if (!enabled) return
  watchLongTasks()
  openAt = performance.now()
  firstPaintAt = 0
  passAt = 0
  passes = []
}

/** the first frame of the opened document is mounted */
export function markOpenFirstPaint(): void {
  if (!enabled || openAt === 0) return
  firstPaintAt = performance.now()
}

/** a pagination pass begins; blocks is the document size it paginates */
export function beginPass(reason: string, blocks: number): void {
  if (!enabled) return
  watchLongTasks()
  passAt = performance.now()
  passBlocks = blocks
  passReason = reason
}

/** close the pass beginPass() opened */
export function endPass(reason: string): void {
  if (!enabled || passAt === 0) return
  const ms = performance.now() - passAt
  passAt = 0
  passes.push({
    reason: reason || passReason,
    ms: Math.round(ms),
    blocks: passBlocks,
    status: 'ran',
  })
  if (passes.length > PASS_LIMIT) passes.shift()
}

/**
 * A pass request the open latch refused (open-latch.ts): recorded so a `?perf`
 * open shows one `ran` pass next to the requests that were merged into it,
 * instead of one mark per trigger.
 */
export function notePassRefused(
  reason: string,
  status: 'skipped' | 'held',
  blocks = 0,
): void {
  if (!enabled) return
  watchLongTasks()
  passes.push({ reason, ms: 0, blocks, status })
  if (passes.length > PASS_LIMIT) passes.shift()
}

export function resetPerfMarks(): void {
  openAt = 0
  firstPaintAt = 0
  passAt = 0
  passBlocks = 0
  passes = []
  longTasks = []
}

/** collection is on from `?perf`; this flips it on for the running session */
export function enablePerfMarks(): string {
  enabled = true
  watchLongTasks()
  return 'perf marks on'
}

export function report(): PerfReport {
  const now = performance.now()
  const ran = passes.filter((p) => p.status === 'ran').length
  return {
    openMs: openAt === 0 ? 0 : Math.round(now - openAt),
    firstPaintMs: openAt !== 0 && firstPaintAt !== 0 ? Math.round(firstPaintAt - openAt) : 0,
    passes: [...passes],
    longTasks: [...longTasks],
    passCount: ran,
    skippedPasses: passes.filter((p) => p.status === 'skipped').length,
    heldPasses: passes.filter((p) => p.status === 'held').length,
    layoutMode: currentLayoutMode,
    gapTop: gapTopMode(),
  }
}

/**
 * put report/reset/enable on window.__docsPerf, merging whatever the existing
 * probe installed there (its snapshot/disable stay reachable)
 *
 * window.__docsLayout(mode) switches the pagination path from the console or a
 * test; the mode in effect is also in window.__docsPerf.report().layoutMode
 *
 * window.__docsHf(mode) does the same for the M4 header/footer strip window
 * (hf-window.ts): 'all' builds every page's strips (the pre-M4 behaviour),
 * 'window' the default, 'none' builds none (diagnostics; a pass has to run for
 * the canvas to catch up)
 *
 * window.__docsHfWin('calc' | 'dom') picks how that window is found (M4c):
 * 'calc' from the pass' page geometry and the scroller position, 'dom' from the
 * gap boxes' rects (`?hfwin=dom` starts there); __docsHfWinState() reports the
 * window in effect and what the arithmetic has to work with
 *
 * window.__docsGapTop('calc' | 'dom') picks how a pass stamps the page-gap flow
 * tops (M4d): 'calc' from the cuts (default, no box read), 'dom' from the gap
 * boxes' rects (the pre-M4d stamp, `?gaptop=dom` starts there). A switch applies
 * to the next pass and needs one (an edit, or __docsPerf's repaginate)
 */
export function installPerfMarkers(): void {
  if (typeof window === 'undefined') return
  const w = window as unknown as {
    __docsPerf?: Record<string, unknown>
    __docsLayout?: (mode: LayoutMode) => string
    __docsHf?: (mode: HfBuildMode) => HfBuildMode
    __docsHfWin?: (mode: HfWindowMode) => HfWindowMode
    __docsHfWinState?: typeof hfWindowDebug
    __docsGapTop?: (mode: GapTopMode) => GapTopMode
  }
  w.__docsPerf = { ...(w.__docsPerf ?? {}), report, reset: resetPerfMarks, enable: enablePerfMarks }
  w.__docsLayout = (mode: LayoutMode) => setLayoutMode(mode)
  w.__docsHf = (mode: HfBuildMode) => setHfBuildMode(mode)
  w.__docsHfWin = (mode: HfWindowMode) => setHfWindowMode(mode)
  w.__docsHfWinState = hfWindowDebug
  w.__docsGapTop = (mode: GapTopMode) => setGapTopMode(mode)
}
