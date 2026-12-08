/**
 * M4d: where a pagination pass learns the flow y of its page-turn widgets —
 * the number every page reader after the commit anchors on (the flow
 * displacement of a float, a page-absolute box, the paper edges of the last
 * page, the header/footer window).
 *
 * `calc` (default) takes it from the cuts: `pagination-cuts.stampGapTopsFromCuts`
 * — the slice boundary plus the trailing space the block above keeps in the DOM
 * (Word drops it at the page bottom). No box is read, so the pass never triggers
 * the whole-document style+layout its own commit left pending.
 *
 * `dom` puts the pre-M4d stamp back (`pagination-gaps.stampGapFlowTops`): the
 * widgets' own rects. On a 285-page document that is 284
 * `getBoundingClientRect` calls, each preceded by the pass' writes, so the first
 * pays for the whole document (measured 1.0–1.7 s) and the readers after it pay
 * again. Kept as the comparison run.
 *
 * `?gaptop=dom` (`--gaptop=dom` on the launch command line,
 * `window.__docsGapTop('dom')` at runtime) switches a running session back, and
 * the pass falls back to it by itself for the facts the arithmetic does not
 * carry (a mixed-column pull-up, an in-table gap of a floating table) and
 * whenever there is no gap ledger to stamp.
 */

export type GapTopMode = 'calc' | 'dom'

function flagMode(): GapTopMode {
  const raw =
    typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('gaptop')
  return raw === 'dom' ? 'dom' : 'calc'
}

let mode: GapTopMode = flagMode()

export function gapTopMode(): GapTopMode {
  return mode
}

/** switch how the pass stamps the gap tops for the rest of the session
 *  (`?gaptop=dom` starts in the rect-scanning mode); returns the mode in effect */
export function setGapTopMode(next: GapTopMode): GapTopMode {
  mode = next === 'dom' ? 'dom' : 'calc'
  console.log(`docs: page-gap tops = ${mode}`)
  return mode
}
