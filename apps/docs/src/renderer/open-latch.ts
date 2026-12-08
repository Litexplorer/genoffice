/**
 * One pagination pass per open, not one per trigger (M5).
 *
 * Opening a document asks for the same whole-document pass from four places:
 *
 *  1. the pagination effect's first mount (`remeasure()` at the effect tail),
 *  2. the streamed tail settling (a paced `onUpdate()` per chunk while
 *     `phased-content` streams, then a last one when it lands),
 *  3. `document.fonts.ready` (`onFontsChanged`),
 *  4. the font-alias answer arriving over IPC (`onAliases`).
 *
 * Each of those is a real signal — the pass must not run *before* them — but
 * none of them changes the answer of the others, so three of the four passes
 * were duplicates, and only the last one paginated the finished, correctly
 * faced document.
 *
 * This latch holds every request until the three settle signals are in
 * (content landed, fonts ready, alias answer landed), each bounded by
 * `OPEN_FONT_WAIT_MS`, lets exactly one pass through, and afterwards refuses a
 * request that carries the signature of the pass that already ran (same
 * document, same width, same view, same font epoch). A pass the pagination
 * algorithm schedules for itself (`followUp`) and an explicit "read the layout
 * now" caller (`force`: export, print, `layoutNow`) are never refused — those
 * are not settle re-announcements.
 *
 * The `?perf` report shows every request as `ran` / `skipped` / `held`, so the
 * consolidation is observable: `report().passCount` counts the passes that
 * actually paginated, `passes` still lists the refused ones.
 */
import { isPhasedContentPending, waitForFullContent } from './phased-content'
import { fontAliasesSettled } from './system-fonts'

/** the font waits never hold the first page longer than this */
export const OPEN_FONT_WAIT_MS = 800

/**
 * Font-only passes allowed after the pass that ran: a face that lands late
 * re-lays the line boxes, so it earns one more pass — never a chain, however
 * many `loadingdone` events the face set fires (a CJK document fires thousands).
 * Any pass whose geometry changed refills the budget, so this only bounds the
 * settle window, not later edits.
 */
export const FONT_SETTLE_PASSES = 1

/**
 * ...and one more per this window, so a face that only lands much later (the
 * document keeps being looked at, or the reader styles text with a family whose
 * face was never loaded) still re-paginates: bounded over time instead of
 * permanently refused.
 */
export const FONT_SETTLE_WINDOW_MS = 2000

const clock = (): number => (typeof performance === 'undefined' ? Date.now() : performance.now())

export type LatchWait = 'content' | 'fonts' | 'aliases'
export type LatchPhase = 'idle' | 'holding' | 'open'
export type PassStatus = 'ran' | 'skipped' | 'held'

/**
 * What a pass is defined by. `geometry` holds the inputs a pass reads — the
 * ProseMirror document, the paper/content width, the view mode and display
 * toggles, the header/footer and section state, the style epoch — compared by
 * identity for objects and by value for primitives, so an unchanged document
 * with an unchanged view is recognisable without measuring anything.
 * `fonts` is separate: a difference there alone is a font make-up, not new
 * geometry.
 */
export interface PassSignature {
  geometry: readonly unknown[]
  fonts: number
}

export interface PassRequest {
  /** what asked for the pass; goes into the perf report */
  reason: string
  signature: PassSignature
  /** an explicit layout read (export/print/layoutNow): never held, never skipped */
  force?: boolean
  /** a pass the pagination algorithm scheduled for itself: never held */
  followUp?: boolean
}

export interface PassDecision {
  status: PassStatus
  /** why a request was refused: 'open' | 'same-geometry' | 'font-settled' | '' */
  why: string
}

export interface LatchSnapshot {
  phase: LatchPhase
  /** the reason of the first request held while the latch was closed */
  pendingReason: string
  /** requests held while the latch was closed */
  held: number
  ran: number
  skipped: number
  /** font-only passes left (see FONT_SETTLE_PASSES) */
  fontBudget: number
  /** the open pass ran because a font wait hit its bound */
  fontsTimedOut: boolean
  waits: Record<LatchWait, boolean>
}

const sameGeometry = (a: readonly unknown[], b: readonly unknown[]): boolean => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export class OpenPassLatch {
  private phase: LatchPhase = 'idle'
  private waits: Record<LatchWait, boolean> = { content: true, fonts: true, aliases: true }
  private pendingReason = ''
  private held = 0
  private ran = 0
  private skipped = 0
  private fontBudget = 0
  private lastFontPassAt = 0
  private fontsTimedOut = false
  private last: PassSignature | null = null
  private opened = new Set<() => void>()

  /** an open begins: nothing may pass until all three settle signals are in */
  arm(): void {
    this.phase = 'holding'
    this.waits = { content: false, fonts: false, aliases: false }
    this.pendingReason = ''
    this.held = 0
    this.ran = 0
    this.skipped = 0
    this.fontBudget = 0
    this.lastFontPassAt = 0
    this.fontsTimedOut = false
    this.last = null
  }

  /** one settle signal is in; the latch opens when all three are (idempotent) */
  settle(part: LatchWait): void {
    this.waits[part] = true
    this.maybeOpen()
  }

  /** the font bound expired: run on the fallback faces, the landing earns one
   *  make-up pass through the font budget */
  timeOutFontWaits(): void {
    if (this.phase !== 'holding') return
    if (!this.waits.fonts || !this.waits.aliases) this.fontsTimedOut = true
    this.waits.fonts = true
    this.waits.aliases = true
    this.maybeOpen()
  }

  request(req: PassRequest): PassDecision {
    // the pagination algorithm's own follow-up passes and explicit layout reads
    // are not settle re-announcements: refusing them would change the page list
    if (req.followUp || req.force) return this.run(req, true)
    if (this.phase === 'holding') {
      this.held++
      if (!this.pendingReason) this.pendingReason = req.reason
      return { status: 'held', why: 'open' }
    }
    const last = this.last
    if (last && sameGeometry(last.geometry, req.signature.geometry)) {
      if (last.fonts === req.signature.fonts) {
        this.skipped++
        return { status: 'skipped', why: 'same-geometry' }
      }
      const now = clock()
      if (this.fontBudget <= 0 && now - this.lastFontPassAt < FONT_SETTLE_WINDOW_MS) {
        this.skipped++
        return { status: 'skipped', why: 'font-settled' }
      }
      this.fontBudget = Math.max(0, this.fontBudget - 1)
      this.lastFontPassAt = now
      // the geometry is the one already paginated: no refill, this is the make-up
      return this.run(req, false)
    }
    return this.run(req, true)
  }

  snapshot(): LatchSnapshot {
    return {
      phase: this.phase,
      pendingReason: this.pendingReason,
      held: this.held,
      ran: this.ran,
      skipped: this.skipped,
      fontBudget: this.fontBudget,
      fontsTimedOut: this.fontsTimedOut,
      waits: { ...this.waits },
    }
  }

  /** subscribe to the latch opening; the callback runs the open pass. Does not
   *  replay for an already-open latch: the effect that subscribes asks for its
   *  own pass in the same synchronous body, so a replay would duplicate it. */
  onOpened(cb: () => void): () => void {
    this.opened.add(cb)
    return () => {
      this.opened.delete(cb)
    }
  }

  reset(): void {
    this.opened.clear()
    this.phase = 'idle'
    this.waits = { content: true, fonts: true, aliases: true }
    this.pendingReason = ''
    this.held = 0
    this.ran = 0
    this.skipped = 0
    this.fontBudget = 0
    this.lastFontPassAt = 0
    this.fontsTimedOut = false
    this.last = null
  }

  private maybeOpen(): void {
    if (this.phase !== 'holding') return
    if (!this.waits.content || !this.waits.fonts || !this.waits.aliases) return
    this.phase = 'open'
    for (const cb of [...this.opened]) cb()
  }

  private run(req: PassRequest, refillFontBudget: boolean): PassDecision {
    this.last = req.signature
    if (refillFontBudget) this.fontBudget = FONT_SETTLE_PASSES
    this.ran++
    return { status: 'ran', why: '' }
  }
}

/** the session's latch: one open at a time, and a blank document opens no latch */
const latch = new OpenPassLatch()
let waitTimer: ReturnType<typeof setTimeout> | null = null
let fontEpoch = 0

function clearWaitTimer(): void {
  if (waitTimer === null) return
  clearTimeout(waitTimer)
  waitTimer = null
}

/** two frames (or a timer where there is no rAF): the mounted blocks have been
 *  laid out and every face their text pulls in has been registered */
function nextFrames(cb: () => void): void {
  const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
  if (!raf) {
    setTimeout(cb, 32)
    return
  }
  raf(() => raf(cb))
}

function settleFontsWhenReady(): void {
  const fonts =
    typeof document === 'undefined'
      ? undefined
      : (document as Document & { fonts?: FontFaceSet }).fonts
  if (!fonts) {
    settleOpenLatch('fonts')
    return
  }
  const check = (): void => {
    // `document.fonts.status` + `ready` is the reliable signal in Electron:
    // Chromium's FontFaceSet goes loading -> loaded and resolves `ready` with
    // it (the renderer already paginates off the same pair, see App.tsx). A
    // rejected `ready` settles too — the fallback faces are the answer then.
    if (fonts.status === 'loading')
      void fonts.ready.then(
        () => settleOpenLatch('fonts'),
        () => settleOpenLatch('fonts'),
      )
    else settleOpenLatch('fonts')
  }
  nextFrames(check)
}

/**
 * Arm the latch for a document that is opening: call this once the first block
 * chunk is mounted (so `waitForFullContent()` is *this* open's promise) and
 * before the state that re-creates the pagination effect is set.
 */
export function armOpenLatch(timeoutMs = OPEN_FONT_WAIT_MS): void {
  clearWaitTimer()
  latch.arm()
  // the streamed tail: immediately resolved for a document mounted in one pass
  if (isPhasedContentPending()) void waitForFullContent().then(() => settleOpenLatch('content'))
  else settleOpenLatch('content')
  settleFontsWhenReady()
  // the alias answer rides IPC and resolves at once when nothing was asked
  void fontAliasesSettled(timeoutMs).then(() => settleOpenLatch('aliases'))
  // the bound: a face that never lands must not hold the first page
  waitTimer = setTimeout(() => {
    waitTimer = null
    latch.timeOutFontWaits()
  }, timeoutMs)
}

export function settleOpenLatch(part: LatchWait): void {
  latch.settle(part)
  const waits = latch.snapshot().waits
  if (waits.content && waits.fonts && waits.aliases) clearWaitTimer()
}

/** the latch opened: `cb` runs the single open pass (see App.tsx) */
export function onOpenLatchOpened(cb: () => void): () => void {
  return latch.onOpened(cb)
}

export function requestPass(req: PassRequest): PassDecision {
  return latch.request(req)
}

export function openLatchSnapshot(): LatchSnapshot {
  return latch.snapshot()
}

/** a font (or the alias answer) landed: only this part of the signature moved */
export function bumpPassFontEpoch(): number {
  return ++fontEpoch
}

export function passFontEpoch(): number {
  return fontEpoch
}

/** drop the latch and its bound (a replaced renderer, and tests) */
export function resetOpenLatch(): void {
  clearWaitTimer()
  latch.reset()
  fontEpoch = 0
}
