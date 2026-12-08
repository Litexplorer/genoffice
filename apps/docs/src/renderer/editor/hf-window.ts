/**
 * M4: which pages' header/footer strips the canvas actually builds.
 *
 * Every page turn carries a `.page-gap` widget (that is what paints the page
 * break and holds the page's height) and, inside it, the previous page's footer
 * strip and the next page's header strip. On a 285-page document that is 568
 * strip subtrees. They are absolutely positioned, so they never move a page —
 * but they are still part of the layout tree that every forced whole-document
 * layout of a pagination pass has to lay out, and only the handful of pages on
 * screen can ever be seen.
 *
 * This module holds the window: `[first, last]` page indices (0-based slices),
 * one page of overscan on both sides, refreshed from the scroller (scroll, zoom
 * and size changes, throttled to one rAF) and after every pass. A gap still
 * builds its box for every page turn; `hfPageBuilt` decides whether the strips
 * go in (pagination-gaps.setPageGaps / reconcileGapHf). Page count, page
 * offsets and the flow geometry are untouched: the box — the part that carries
 * the height — is never virtualized, only its strips.
 *
 * `?hf=all` restores the pre-M4 behaviour (every page's strips built),
 * `?hf=none` builds none at all (diagnostics). Both reach the renderer from
 * `--hf=all` / `--hf=none` on the launch command line, and
 * `window.__docsHf('all' | 'window' | 'none')` switches a running session.
 *
 * M4c: the window is found arithmetically — the page turns a pass has already
 * computed (`pagination-cuts.pageTurnTops`, flow px) plus the canvas' scroll
 * space (origin, viewport height, scroll offset) — so a pass reads nothing at
 * all. It cannot: `getBoundingClientRect`, `clientHeight` and even the
 * `scrollTop` getter each pull a style and layout update in, and in a pass that
 * update is the whole document (measured: ~1.0 s of the 2.0 s pass). Those three
 * numbers are therefore memory, handed over by whichever caller has a clean
 * layout anyway: the pass' own first geometry reader (stampGapFlowTops, which
 * forces the layout whatever this module does) and the throttled scroll sync.
 * `?hfwin=dom` (`--hfwin=dom`, `window.__docsHfWin('dom')`) puts the rect scan
 * back; it is also the fallback whenever the arithmetic lacks its inputs (no
 * pass has reported page turns, a zoom the canvas was not measured at) and for
 * the multi-page grid, whose pages sit side by side.
 */

export type HfBuildMode = 'window' | 'all' | 'none'

/** how the visible page range is located: `calc` from the pass' page turns and
 *  the scroller position (default), `dom` from the gap boxes' rects */
export type HfWindowMode = 'calc' | 'dom'

/** pages of slack on each side of the viewport */
export const HF_OVERSCAN = 1

function flagMode(): HfBuildMode {
  const raw =
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('hf')
  return raw === 'all' || raw === 'none' ? raw : 'window'
}

let mode: HfBuildMode = flagMode()
/** the built page range (0-based slice indices, inclusive); before the first
 *  sync it is the top of the document, where an open always starts */
let first = 0
let last = 2
/** page count of the last pass (0 until one reports it) */
let pages = 0

export function hfBuildMode(): HfBuildMode {
  return mode
}

/** switch the strip-building mode for the rest of the session (`?hf=all` does
 *  the same from the start); returns the mode in effect */
export function setHfBuildMode(next: HfBuildMode): HfBuildMode {
  mode = next === 'all' || next === 'none' ? next : 'window'
  console.log(`docs: header/footer strips = ${mode}`)
  return mode
}

/** pages the current canvas has (0-based count); 0 until a pass reports it */
export function noteHfPageCount(count: number): void {
  pages = count
}

function flagWindowMode(): HfWindowMode {
  const raw =
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('hfwin')
  return raw === 'dom' ? 'dom' : 'calc'
}

let winMode: HfWindowMode = flagWindowMode()

export function hfWindowMode(): HfWindowMode {
  return winMode
}

/** switch how the window is located for the rest of the session (`?hfwin=dom`
 *  starts in the rect-scanning mode); returns the mode in effect */
export function setHfWindowMode(next: HfWindowMode): HfWindowMode {
  winMode = next === 'dom' ? 'dom' : 'calc'
  console.log(`docs: header/footer window = ${winMode}`)
  return winMode
}

/** where each page turn sits, in flow px at zoom 1 from the first page's content
 *  top (pagination-cuts.pageTurnTops) — the pass' own numbers, never a read */
let turns: readonly number[] = []
/** zoom the canvas origin below was measured at; a different zoom invalidates it
 *  (the scroller's padding does not scale with the paper) */
let anchorZoom = 0
/** scroller-space y of the first page's content top: what turns `scrollTop`
 *  into a flow y. Handed over by a caller that already paid for the layout */
let originPx: number | null = null
/** height of the viewport the window is measured against. Lazily kept: like the
 *  origin it comes from a caller that may read it (`clientHeight` lays the
 *  document out too, so a pass must not ask for it) */
let viewHeightPx: number | null = null
/** the scroller's last known scroll offset. Kept for the same reason: Blink's
 *  `scrollTop` getter updates style and layout, so reading it inside a pass
 *  forces the very layout this module exists to keep out of the pass */
let scrollTopPx = 0

/** hand over the page turns a pass just computed (flow px, zoom 1) */
export function noteHfPageTops(tops: readonly number[]): void {
  turns = tops
}

/** hand over the canvas origin, read at a moment the caller knows the layout is
 *  already clean (the pass' first reader, or a scroll sync) */
export function noteHfCanvasOrigin(origin: number, zoom: number): void {
  if (!Number.isFinite(origin) || !(zoom > 0)) return
  originPx = origin
  anchorZoom = zoom
}

/** hand over the scroller's viewport height, read where the layout is clean
 *  (clientHeight is a layout-forcing read like any box) */
export function noteHfViewportHeight(px: number): void {
  if (Number.isFinite(px) && px > 0) viewHeightPx = px
}

/** hand over the scroller's scroll offset, read where the layout is clean */
export function noteHfScrollTop(px: number): void {
  if (Number.isFinite(px)) scrollTopPx = px
}

/** does the arithmetic window still lack an input for this zoom? (the caller
 *  then reads the DOM once to re-anchor, or holds the window) */
export function hfWindowNeedsAnchor(zoom: number): boolean {
  return originPx === null || viewHeightPx === null || Math.abs(zoom - anchorZoom) > 1e-6
}

/** the current window and what the arithmetic has, for diagnostics */
export function hfWindowDebug(): {
  mode: HfWindowMode
  first: number
  last: number
  turns: number
  anchored: boolean
  anchorZoom: number
  viewHeight: number
  scrollTop: number
} {
  return {
    mode: winMode,
    first,
    last,
    turns: turns.length,
    anchored: originPx !== null && viewHeightPx !== null,
    anchorZoom,
    viewHeight: viewHeightPx ?? 0,
    scrollTop: scrollTopPx,
  }
}

/** is page `page` (0-based) inside the built range? */
export function hfPageBuilt(page: number): boolean {
  if (mode === 'all') return true
  if (mode === 'none') return false
  if (page < 0) return false
  return page >= first && page <= last
}

/**
 * The strips a page gap needs: it carries the footer of the page above it
 * (`page - 1`) and the header of the page it opens (`page`), so it builds when
 * either is inside the window. The pair is built or dropped together — one page
 * of slack, the same order as the overscan.
 */
export function gapStripsNeeded(page: number): boolean {
  return hfPageBuilt(page) || hfPageBuilt(page - 1)
}

/** set the built range; false when nothing moved (the caller then skips the DOM work) */
export function setHfWindow(nextFirst: number, nextLast: number): boolean {
  const f = Math.max(0, Math.floor(nextFirst))
  const l = pages > 0 ? Math.min(Math.floor(nextLast), pages - 1) : Math.floor(nextLast)
  if (f === first && l === last) return false
  first = f
  last = Math.max(f, l)
  return true
}

/** the page gaps in document order; each carries the page it opens in
 *  `data-hf-gap-page` (the strips' own `data-hf-page` is the shown number, not
 *  an index) */
function pageGapEls(pm: HTMLElement): HTMLElement[] {
  return Array.from(pm.querySelectorAll<HTMLElement>('.page-gap[data-hf-gap-page]'))
}

/**
 * The page range a viewport can see, read from the gap widgets' own boxes — the
 * same client-pixel space the scroller scrolls in, so zoom and the Multiple
 * Pages grid need no correction. Binary search on the y axis (the gaps are in
 * document order): a grid row whose strips are built but not shown costs a few
 * extra strips, never a missing one. Pages without a gap widget of their own
 * (the first page, in-table cut markers) are covered by their neighbours' spans
 * and the overscan.
 *
 * M4c keeps this as the fallback (`?hfwin=dom`, the multi-page grid, an
 * unanchored canvas): every call reads boxes, and the first read after a pass'
 * commit lays the whole flow out.
 */
export function hfWindowFromDom(
  pm: HTMLElement,
  viewTop: number,
  viewBottom: number,
): { first: number; last: number } | null {
  const els = pageGapEls(pm)
  if (els.length === 0) return null
  const pageOf = (i: number) => Number(els[i].dataset.hfGapPage) || 0
  // first gap whose bottom edge reaches the viewport top
  let lo = 0
  let hi = els.length - 1
  let firstIdx = els.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (els[mid].getBoundingClientRect().bottom >= viewTop) {
      firstIdx = mid
      hi = mid - 1
    } else lo = mid + 1
  }
  // last gap whose top edge is above the viewport bottom
  lo = 0
  hi = els.length - 1
  let lastIdx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (els[mid].getBoundingClientRect().top <= viewBottom) {
      lastIdx = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  if (lastIdx < firstIdx) lastIdx = firstIdx
  // the gap at `firstIdx` opens page p, so page p - 1 (the one above it) is in view
  return {
    first: pageOf(firstIdx) - 1 - HF_OVERSCAN,
    last: pageOf(lastIdx) + HF_OVERSCAN,
  }
}

/**
 * The same range, arithmetically: the page turns a pass handed over
 * (noteHfPageTops) plus the scroller's own `scrollTop`/`clientHeight`, all it
 * needs. `scrollTop` and `clientHeight` are answered by the scroll box itself,
 * so this call never lays the document out — that is the whole point of M4c.
 *
 * Every input is memory the caller handed over (noteHfScrollTop, noteHfCanvasOrigin,
 * noteHfViewportHeight, noteHfPageTops) — this call reads nothing. Null when the
 * inputs are missing, or were measured at another zoom: the caller then holds
 * the window, or re-anchors once (where its layout is clean anyway) and asks
 * again. The search runs on flow px at zoom 1, so the zoom is a plain scale
 * factor and needs no correction.
 */
export function hfWindowFromScroll(zoom: number): { first: number; last: number } | null {
  const origin = originPx
  const viewHeight = viewHeightPx
  if (origin === null || viewHeight === null || Math.abs(zoom - anchorZoom) > 1e-6) return null
  if (turns.length < 2 || !(zoom > 0)) return null
  const top = (scrollTopPx - origin) / zoom
  const bottom = (scrollTopPx + Math.max(0, viewHeight) - origin) / zoom
  // first turn at or below the viewport top: the page above it holds the top
  let lo = 0
  let hi = turns.length - 1
  let firstIdx = turns.length
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (turns[mid] >= top) {
      firstIdx = mid
      hi = mid - 1
    } else lo = mid + 1
  }
  // last turn at or above the viewport bottom: it opens a page on screen
  lo = 0
  hi = turns.length - 1
  let lastIdx = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (turns[mid] <= bottom) {
      lastIdx = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  if (lastIdx < firstIdx) lastIdx = firstIdx
  // as in the DOM version: the page above the first turn in view, one page of
  // slack on both sides (the turn tops are page starts, so the box's own
  // bottom margin is inside the slack)
  return { first: firstIdx - 1 - HF_OVERSCAN, last: lastIdx + HF_OVERSCAN }
}
