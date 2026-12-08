/**
 * M2 spike entry — `window.__m2`, injected into a *running* editor over CDP.
 *
 * Independent module root: nothing in the shipped renderer imports it, the
 * shipped measurement path (`pagination-measure.ts` / `pagination-lines.ts`)
 * is untouched, and the only pagination code it reuses is the *pure* slicer
 * `computeSectionedSlicesF2` — the spike replaces measurement, not slicing.
 *
 * Two questions, one run:
 *   1. does a canvas/table height match the DOM height of the same block
 *      (per block, bucketed by block kind)
 *   2. does the unchanged slicer, fed those canvas heights, land on the same
 *      page count and the same page tops as the live pagination
 *
 * Not modelled (reported, never guessed): tables, pictures and inline-media
 * blocks keep their DOM height so the slicing comparison isolates the text path.
 */
import { estimateBlockHeight } from './block-height'
import { readBlockModel, skippableBlock, type BlockModel } from './block-model'
import { faceMetrics, fontTableRows, naturalLinePx } from './font-table'
import { breakRuns, measureLine } from './text-measure'
import { computeSectionedSlicesF2 } from '../pagination-slices'
import type { BlockBox, SectionGeom } from '../pagination-types'

// ─── small stats helpers ────────────────────────────────────────────────────

export function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}

const round = (v: number) => Math.round(v * 100) / 100

/** deviation distribution of a set of signed deltas */
export function deviationStats(deltas: number[]) {
  if (deltas.length === 0) return { n: 0, p50: 0, p95: 0, max: 0, meanSigned: 0 }
  const abs = deltas.map(Math.abs)
  return {
    n: abs.length,
    p50: round(quantile(abs, 0.5)),
    p95: round(quantile(abs, 0.95)),
    max: round(Math.max(...abs)),
    meanSigned: round(deltas.reduce((s, v) => s + v, 0) / deltas.length),
  }
}

// ─── the flow ───────────────────────────────────────────────────────────────

function flowRoot(): HTMLElement {
  const pm = document.querySelector<HTMLElement>('.editor-scroll .ProseMirror')
  if (pm) return pm
  const any = document.querySelector<HTMLElement>('.ProseMirror')
  if (!any) throw new Error('m2: no ProseMirror flow in the page')
  return any
}

/** screen px per layout px: the editor's zoom transform, read without a ruler */
function zoomScale(pm: HTMLElement): number {
  const rect = pm.getBoundingClientRect()
  const layout = pm.offsetWidth || 0
  if (layout > 0 && rect.width > 0) {
    const scale = rect.width / layout
    if (scale > 0.1 && scale < 8) return scale
  }
  return 1
}

export interface BlockRow {
  i: number
  label: string
  kind: string
  /** block content height (border box, px unzoomed), DOM baseline */
  domContent: number
  /** the gap the DOM shows between this block and the next (px) */
  domGap: number
  /** what the pager charges for this block: content + the gap after it
   *  (`createMeasureCursor.close` folds inter-block margins into the height) */
  pagerHeight: number
  /** canvas estimate of the content height (NaN when not modelled) */
  canvasContent: number
  /** the gap the style model charges after this block (px) */
  modelGap: number
  /** canvas estimate of what the pager charges: content + gap */
  canvasHeight: number
  /** canvasHeight - pagerHeight */
  delta: number
  lines: number
  /** top of the block in the pager's own flow coordinates (from __pageDebug) */
  pagerTop: number | null
  /** top accumulated from canvas heights */
  canvasTop: number
  unsupported?: string
  textLen: number
}

export interface MeasureReport {
  blocks: number
  measured: number
  skipped: number
  /** per-block height deviation (canvas - pager) */
  heightDeviation: ReturnType<typeof deviationStats>
  /** content-height only (gap excluded), vs the DOM border box */
  contentDeviation: ReturnType<typeof deviationStats>
  /** gap-only deviation (style model vs DOM gap) */
  gapDeviation: ReturnType<typeof deviationStats>
  byKind: Record<string, ReturnType<typeof deviationStats> & { n: number }>
  byBucket: Record<string, ReturnType<typeof deviationStats> & { rows: number }>
  topDeviation: ReturnType<typeof deviationStats>
  worst: BlockRow[]
  rows?: BlockRow[]
  /** index alignment with __pageDebug.blocks (same skip rules) */
  indexAligned: boolean
  timings?: Record<string, number>
}

/** margin gap the flow charges between two adjacent blocks (CSS collapse) */
function collapsedGap(prevAfter: number, nextBefore: number): number {
  if (prevAfter >= 0 && nextBefore >= 0) return Math.max(prevAfter, nextBefore)
  return prevAfter + nextBefore
}

interface Draft {
  el: HTMLElement
  label: string
  kind: string
  domTop: number
  domContent: number
  domGap: number
  model: ReturnType<typeof readBlockModel>
  est: ReturnType<typeof estimateBlockHeight>
}

/**
 * Measure every top-level block of the live flow with the canvas model and
 * compare against the pager's own flow:
 *
 *   - content height (canvas) vs the DOM border box
 *   - charged height (content + inter-block gap) vs what the pager folded
 *   - accumulated tops vs `__pageDebug.blocks[].top`
 */
export function measureAllBlocks(options: { keepRows?: boolean } = {}): MeasureReport {
  const t0 = performance.now()
  const pm = flowRoot()
  const scale = zoomScale(pm)
  const pmRect = pm.getBoundingClientRect()
  const live = debug().blocks ?? []
  const drafts: Draft[] = []
  let skipped = 0
  // page-gap widgets sit between blocks in the DOM flow but not in the content
  // flow: the pager subtracts their height from every later top (`gapAccum`)
  let gapAccum = 0
  const children = Array.from(pm.children) as HTMLElement[]
  for (let i = 0; i < children.length; i++) {
    const el = children[i]
    if (skippableBlock(el)) {
      gapAccum += el.getBoundingClientRect().height / scale
      skipped++
      continue
    }
    const cs = getComputedStyle(el)
    if (cs.display === 'none') {
      skipped++
      continue
    }
    const rect = el.getBoundingClientRect()
    // a mid-paragraph page break parks a page-gap widget *inside* the block: its
    // height is page furniture and the pager subtracts it (`blockGapRects`)
    let innerGap = 0
    for (const gap of el.querySelectorAll('.page-gap-inline')) {
      innerGap += gap.getBoundingClientRect().height / scale
    }
    const domContent = rect.height / scale - innerGap
    if (domContent <= 0) {
      // the pager skips zero-height blocks (break carriers aside)
      skipped++
      gapAccum += innerGap
      continue
    }
    const domTop = (rect.top - pmRect.top - gapAccum * scale) / scale
    const model = readBlockModel(el)
    const est = estimateBlockHeight(model.style, model.runs, { unsupported: model.unsupported })
    drafts.push({
      el,
      label: model.label,
      kind: model.kind,
      domTop,
      domContent,
      domGap: 0,
      model,
      est,
    })
    gapAccum += innerGap
  }
  // the DOM gap between two blocks: their rect distance minus the content height
  for (let i = 0; i < drafts.length; i++) {
    const next = drafts[i + 1]
    if (next) drafts[i].domGap = Math.max(0, next.domTop - (drafts[i].domTop + drafts[i].domContent))
  }
  const indexAligned = live.length === drafts.length
  const rows: BlockRow[] = []
  lastEls = drafts.map((d) => d.el)
  let canvasCursor = drafts.length > 0 ? drafts[0].domTop : 0
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i]
    const next = drafts[i + 1]
    const modelGap = next ? collapsedGap(d.model.spaceAfterPx, next.model.spaceBeforePx) : 0
    const measured = !d.model.unsupported
    const canvasContent = measured ? d.est.heightPx : d.domContent
    const canvasHeight = canvasContent + modelGap
    const pagerHeight = d.domContent + d.domGap
    const pagerTop = indexAligned ? live[i].top : null
    if (i === 0 && pagerTop !== null) canvasCursor = pagerTop
    rows.push({
      i,
      label: d.label,
      kind: d.kind,
      domContent: round(d.domContent),
      domGap: round(d.domGap),
      pagerHeight: round(pagerHeight),
      canvasContent: measured ? round(canvasContent) : NaN,
      modelGap: round(modelGap),
      canvasHeight: round(canvasHeight),
      delta: measured ? round(canvasHeight - pagerHeight) : 0,
      lines: d.est.lineCount,
      pagerTop: pagerTop === null ? null : round(pagerTop),
      canvasTop: round(canvasCursor),
      ...(d.model.unsupported ? { unsupported: d.model.unsupported } : {}),
      textLen: d.model.runs.reduce((n, r) => n + r.text.length, 0),
    })
    canvasCursor += canvasHeight
  }
  const report = summarize(rows, skipped, indexAligned, options.keepRows === true)
  report.timings = { measureMs: round(performance.now() - t0) }
  return report
}

/** bucket a row for the attribution table */
function bucketOf(row: BlockRow): string {
  if (row.unsupported) return row.unsupported
  if (row.kind === 'table') return 'table'
  if (row.kind === 'picture') return 'picture'
  if (row.textLen === 0) return 'empty-para'
  if (row.lines === 1) return 'para-1-line'
  if (row.lines <= 3) return 'para-2-3-lines'
  return 'para-4plus-lines'
}

function summarize(
  rows: BlockRow[],
  skipped: number,
  indexAligned: boolean,
  keepRows: boolean,
): MeasureReport {
  const measured = rows.filter((r) => !Number.isNaN(r.canvasContent))
  const byKind: Record<string, ReturnType<typeof deviationStats> & { n: number }> = {}
  for (const r of measured) {
    const list = (byKind[r.kind] ??= { ...deviationStats([]), n: 0 })
    list.n++
  }
  for (const key of Object.keys(byKind)) {
    const list = measured.filter((r) => r.kind === key)
    byKind[key] = { ...deviationStats(list.map((r) => r.delta)), n: list.length }
  }
  const bucketKeys = new Set(rows.map(bucketOf))
  const byBucket: Record<string, ReturnType<typeof deviationStats> & { rows: number }> = {}
  for (const key of bucketKeys) {
    const all = rows.filter((r) => bucketOf(r) === key)
    const list = all.filter((r) => !Number.isNaN(r.canvasContent))
    byBucket[key] = { ...deviationStats(list.map((r) => r.delta)), rows: all.length }
  }
  const topDeltas = measured
    .filter((r) => r.pagerTop !== null)
    .map((r) => r.canvasTop - (r.pagerTop as number))
  const worst = [...measured].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta)).slice(0, 25)
  return {
    blocks: rows.length,
    measured: measured.length,
    skipped,
    heightDeviation: deviationStats(measured.map((r) => r.delta)),
    contentDeviation: deviationStats(measured.map((r) => r.canvasContent - r.domContent)),
    gapDeviation: deviationStats(measured.map((r) => r.modelGap - r.domGap)),
    byKind,
    byBucket,
    topDeviation: indexAligned ? deviationStats(topDeltas) : { n: 0, p50: 0, p95: 0, max: 0, meanSigned: 0 },
    worst,
    indexAligned,
    ...(keepRows ? { rows } : {}),
  }
}

// ─── slicing with canvas heights ────────────────────────────────────────────

interface DebugSlices {
  slices?: Array<{ start: number; end: number; section?: number }>
  secs?: Array<{ startType?: string; cols?: number; first?: number; last?: number; contentH?: number }>
  blocks?: Array<{ top: number; height: number; section?: number; nLines?: number }>
}

function debug(): DebugSlices {
  return (window as unknown as { __pageDebug?: DebugSlices }).__pageDebug ?? {}
}

/** page geometry per section, from the live paginator's own debug snapshot */
function geomsFrom(debugSlices: DebugSlices, fallbackContentH: number): SectionGeom[] {
  const secs = debugSlices.secs ?? []
  if (secs.length === 0) return [{ contentHeight: fallbackContentH, forceBreak: false }]
  return secs.map((s) => ({
    contentHeight: s.contentH && s.contentH > 0 ? s.contentH : fallbackContentH,
    forceBreak: s.startType ? s.startType !== 'continuous' : false,
    ...(s.startType ? { startType: s.startType as SectionGeom['startType'] } : {}),
    cols: Math.max(1, s.cols ?? 1),
  }))
}

export interface SliceComparison {
  baselinePages: number
  canvasPages: number
  /** pages compared (min of the two) */
  compared: number
  pageTopDeviation: ReturnType<typeof deviationStats>
  firstDivergence: { page: number; baseline: number; canvas: number; delta: number } | null
  /** drift-free agreement: the share of pages that open on the same block */
  openingBlockAgreement: number
  /** pages whose opening block differs */
  openingBlockMismatches: Array<{ page: number; baselineBlock: number; canvasBlock: number }>
  /** the content height the spike sliced with */
  contentHeight: number
  /** 'hybrid' = unmodelled blocks keep their DOM height, 'text-only' = modelled blocks only */
  mode: 'hybrid' | 'text-only'
}

/** index of the block that opens the page starting at `y` (last block with top <= y) */
function openingBlock(tops: number[], y: number): number {
  let lo = 0
  let hi = tops.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (tops[mid] <= y + 0.5) {
      hit = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return hit
}

/** rebuild the flow's (top, height) list from the measured rows */
function blocksFromRows(
  rows: BlockRow[],
  mode: 'hybrid' | 'text-only',
): { blocks: BlockBox[]; total: number } {
  const blocks: BlockBox[] = []
  for (const r of rows) {
    const unmodelled = Number.isNaN(r.canvasContent)
    if (mode === 'text-only' && unmodelled) continue
    // the slicer expects the charged height (content + the gap the pager folds in)
    const height = unmodelled ? r.pagerHeight : r.canvasHeight
    if (height <= 0) continue
    blocks.push({
      top: r.canvasTop,
      height,
      // line boundaries the slicer may cut at: even division of the block's height
      ...(r.lines > 1
        ? { lineOffsets: evenOffsets(r.lines, height), splitMinLines: 2 }
        : {}),
    })
  }
  const last = blocks[blocks.length - 1]
  return { blocks, total: last ? last.top + last.height : 0 }
}

function evenOffsets(lines: number, height: number): number[] {
  const out: number[] = []
  for (let k = 1; k < lines; k++) out.push((height * k) / lines)
  return out
}

/**
 * Slice the canvas-measured flow with the shipped slicer and compare page count
 * and page tops against the live pagination.
 */
export function sliceWithCanvas(
  mode: 'hybrid' | 'text-only' = 'hybrid',
  report?: MeasureReport,
): SliceComparison {
  const rep = report?.rows ? report : measureAllBlocks({ keepRows: true })
  const rows = rep.rows ?? []
  const live = debug()
  const baseline = live.slices ?? []
  const { blocks, total } = blocksFromRows(rows, mode)
  const contentHeight =
    live.secs?.[0]?.contentH && live.secs[0].contentH! > 0 ? live.secs[0].contentH! : 1000
  const geoms = geomsFrom(live, contentHeight)
  const slices = computeSectionedSlicesF2(blocks, geoms, total)
  const compared = Math.min(slices.length, baseline.length)
  const deltas: number[] = []
  let firstDivergence: SliceComparison['firstDivergence'] = null
  for (let i = 0; i < compared; i++) {
    const delta = slices[i].start - baseline[i].start
    deltas.push(delta)
    if (!firstDivergence && Math.abs(delta) > 8) {
      firstDivergence = {
        page: i,
        baseline: round(baseline[i].start),
        canvas: round(slices[i].start),
        delta: round(delta),
      }
    }
  }
  // drift-free check: does a page open on the same block in both flows?
  const liveTops = rows.map((r) => (r.pagerTop === null ? r.canvasTop : r.pagerTop))
  const canvasTops = rows.map((r) => r.canvasTop)
  const openingBlockMismatches: SliceComparison['openingBlockMismatches'] = []
  let agree = 0
  for (let i = 0; i < compared; i++) {
    const a = openingBlock(liveTops, baseline[i].start)
    const b = openingBlock(canvasTops, slices[i].start)
    if (a === b) agree++
    else openingBlockMismatches.push({ page: i, baselineBlock: a, canvasBlock: b })
  }
  return {
    baselinePages: baseline.length,
    canvasPages: slices.length,
    compared,
    pageTopDeviation: deviationStats(deltas),
    firstDivergence,
    openingBlockAgreement: compared > 0 ? round(agree / compared) : 0,
    openingBlockMismatches: openingBlockMismatches.slice(0, 20),
    contentHeight,
    mode,
  }
}

// ─── the whole run ──────────────────────────────────────────────────────────

export interface M2Report {
  capturedAt: string
  url: string
  flow: { blocks: number; zoomScale: number }
  measure: Omit<MeasureReport, 'rows'>
  slices: { hybrid: SliceComparison; textOnly: SliceComparison }
  fonts: ReturnType<typeof fontTableRows>
}

/** everything the receipt needs, in one call */
export function run(options: { faces?: string[]; keepRows?: boolean } = {}): M2Report {
  const pm = flowRoot()
  const t0 = performance.now()
  const report = measureAllBlocks({ keepRows: true })
  const tMeasure = performance.now() - t0
  // second pass over the same flow: the advance cache is warm, which is the
  // number a re-pagination (the actual work) would pay
  const t1 = performance.now()
  measureAllBlocks()
  const tWarm = performance.now() - t1
  const faces = options.faces ?? defaultFaces(pm)
  const hybrid = sliceWithCanvas('hybrid', report)
  const textOnly = sliceWithCanvas('text-only', report)
  const out: M2Report & { timings?: Record<string, number> } = {
    capturedAt: new Date().toISOString(),
    url: location.href,
    flow: { blocks: report.blocks, zoomScale: round(zoomScale(pm)) },
    measure: { ...report, rows: undefined } as unknown as M2Report['measure'],
    slices: { hybrid, textOnly },
    fonts: fontTableRows(faces),
  }
  out.timings = { measureMs: round(tMeasure), measureWarmMs: round(tWarm) }
  return out
}

/** the faces actually present in the flow (so the font table covers the document) */
function defaultFaces(pm: HTMLElement): string[] {
  const seen = new Map<string, number>()
  const walker = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT)
  let node = walker.nextNode()
  let guard = 0
  while (node && guard++ < 200000) {
    const parent = node.parentElement
    node = walker.nextNode()
    if (!parent) continue
    const fam = getComputedStyle(parent).fontFamily
    seen.set(fam, (seen.get(fam) ?? 0) + 1)
  }
  return [...seen.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([f]) => f)
}

/** elements of the last measurement pass, in row order (probe() indexes these) */
let lastEls: HTMLElement[] = []

/** exported for the offline (vitest) side: the pure pieces, no DOM */
export const pure = {
  faceMetrics,
  naturalLinePx,
  measureLine,
  breakRuns,
  estimateBlockHeight,
}


/** one block in full detail — for attributing a deviation to a class/size */
export function probe(index: number) {
  const pm = flowRoot()
  // row index of the last pass when there is one (rows and DOM children differ:
  // page-gap widgets and zero-height blocks are skipped)
  const el =
    lastEls.length > 0 ? lastEls[index] : (pm.children[index] as HTMLElement | undefined)
  if (!el) return { index, error: 'no such block' }
  const scale = zoomScale(pm)
  const model = readBlockModel(el)
  const est = estimateBlockHeight(model.style, model.runs, { unsupported: model.unsupported })
  const cs = getComputedStyle(el)
  const domHeight = el.getBoundingClientRect().height / scale
  const range = document.createRange()
  range.selectNodeContents(el)
  const rects = Array.from(range.getClientRects()).filter((r) => r.height > 0 && r.width > 0)
  // real line count: group the inline rects by their snapped top edge
  const domLines = new Set(rects.map((r) => Math.round(r.top * 2) / 2)).size
  const ourLines = model.unsupported
    ? []
    : breakRuns(model.runs, Math.max(1, model.style.contentWidthPx), 0).lines
  const domLineWidths = [...new Set(rects.map((r) => Math.round(r.top * 2) / 2))]
    .sort((a, b) => a - b)
    .map((y) => round(rects.filter((r) => Math.round(r.top * 2) / 2 === y).reduce((m, r) => Math.max(m, r.right), 0) -
      rects.filter((r) => Math.round(r.top * 2) / 2 === y).reduce((m, r) => Math.min(m, r.left), Infinity)))
  return {
    index,
    tag: el.tagName,
    cls: el.className,
    dataStyle: el.getAttribute('data-style'),
    domHeight: round(domHeight),
    canvasHeight: round(est.heightPx),
    lines: est.lineCount,
    domLines,
    ourLineWidths: ourLines.map((l) => round(l.width)),
    ourLineTexts: ourLines.map((l) => l.text.slice(0, 24)),
    domLineWidths,
    unsupported: model.unsupported ?? null,
    runs: model.runs.length,
    text: (el.textContent ?? '').slice(0, 200),
    computed: {
      lineHeight: cs.lineHeight,
      fontSize: cs.fontSize,
      fontFamily: cs.fontFamily,
      paddingTop: cs.paddingTop,
      paddingBottom: cs.paddingBottom,
      borderTopWidth: cs.borderTopWidth,
      borderBottomWidth: cs.borderBottomWidth,
      textIndent: cs.textIndent,
      marginTop: cs.marginTop,
      marginBottom: cs.marginBottom,
      display: cs.display,
      writingMode: cs.writingMode,
    },
    width: { model: round(model.style.contentWidthPx), clientWidth: el.clientWidth },
    html: el.outerHTML.slice(0, 700),
  }
}

// expose for CDP
;(window as unknown as Record<string, unknown>).__m2 = {
  run,
  measureAllBlocks,
  sliceWithCanvas,
  fontTableRows,
  quantile,
  probe,
  pure,
}
