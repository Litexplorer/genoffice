/**
 * M2 spike — block height from style + text, without reading a layout box.
 *
 * What the DOM path measures today (`pagination-measure.ts`): `rect.height` of
 * the block element, i.e. its border box = padding + border + the block's line
 * boxes. Nothing else: Word's space-before/after reach the flow as the margin
 * gap *between* two block tops, not as part of a block's own height, and an
 * exact/atLeast line is already the computed `line-height`.
 *
 * So the canvas reconstruction is:
 *
 *   height = borderTop + paddingTop + lines × lineHeight
 *            + paddingBottom + borderBottom
 *
 * with `lines` from `breakRuns` (canvas advances) and `lineHeight` from the
 * element's computed line-height (a style value, not a measurement) falling
 * back to the font table's natural single-spacing line box when CSS says
 * `normal`.
 *
 * Deliberately out of scope (reported as `unsupported` instead of guessed):
 * tables, pictures and any block whose lines are grown by something other than
 * its text (inline images, floating shapes, superscript/shifted runs, typed
 * line grids). The spike's job is to show whether the *text* path is exact.
 */
import { breakRuns, measureLine, type TextStyle } from './text-measure'
import { naturalLinePx } from './font-table'

/** the block's own box + its text layout parameters */
export interface BlockStyle {
  /** content width available to the lines (px). A column width, not a text
   *  measurement: the pager knows it per section. */
  contentWidthPx: number
  /** resolved line box height (px); `null` = CSS `normal`, use the font table */
  lineHeightPx: number | null
  paddingTopPx: number
  paddingBottomPx: number
  borderTopPx: number
  borderBottomPx: number
  /** CSS text-indent of the first line (px, negative allowed) */
  firstLineIndentPx: number
  /** fallback family for `lineHeightPx === null` (the block's base run face) */
  baseFontFamily: string
  baseFontSizePx: number
}

export interface BlockRun {
  text: string
  style: TextStyle
}

export interface BlockHeight {
  heightPx: number
  lineCount: number
  lineHeightPx: number
  /** widest line's advance (diagnostics) */
  maxLineWidthPx: number
  /** set when the block must not be laid out by this model at all */
  unsupported?: string
}

/** vertical chrome of the block box (border + padding) */
export function chromePx(style: BlockStyle): number {
  return (
    style.paddingTopPx +
    style.paddingBottomPx +
    style.borderTopPx +
    style.borderBottomPx
  )
}

/** the line box height to charge per line */
export function lineHeightPxOf(style: BlockStyle): number {
  if (style.lineHeightPx !== null && style.lineHeightPx > 0) return style.lineHeightPx
  return naturalLinePx(style.baseFontFamily, style.baseFontSizePx)
}

/** plain text of a run sequence (diagnostics / width probes) */
export function runsText(runs: ReadonlyArray<BlockRun>): string {
  let out = ''
  for (const r of runs) out += r.text
  return out
}

/**
 * Height of a text block: the sum of its line boxes + border/padding. `text` may
 * span several runs (mixed faces/sizes): a line's box is the tallest inline box
 * on it, which is how Chromium and Word both lay it out.
 */
export function estimateBlockHeight(
  style: BlockStyle,
  runs: ReadonlyArray<BlockRun>,
  options: { unsupported?: string } = {},
): BlockHeight {
  const lineHeight = lineHeightPxOf(style)
  const chrome = chromePx(style)
  if (options.unsupported) {
    return {
      heightPx: 0,
      lineCount: 0,
      lineHeightPx: lineHeight,
      maxLineWidthPx: 0,
      unsupported: options.unsupported,
    }
  }
  const text = runsText(runs)
  if (text === '') {
    // an empty paragraph still occupies its line (Word keeps the paragraph mark's line)
    return {
      heightPx: chrome + lineHeight,
      lineCount: 1,
      lineHeightPx: lineHeight,
      maxLineWidthPx: 0,
    }
  }
  const indent = style.firstLineIndentPx
  const width = Math.max(1, style.contentWidthPx)
  // the first line is narrowed by text-indent; the rest use the full width. A
  // negative indent widens the first line.
  const firstLineWidth = indent !== 0 ? Math.max(1, width - indent) : undefined
  const result = breakRuns(runs, width, lineHeight, firstLineWidth)
  const lineCount = Math.max(1, result.lines.length)
  const linesPx = result.lines.reduce((sum, l) => sum + (l.height || lineHeight), 0)
  return {
    heightPx: chrome + linesPx,
    lineCount,
    lineHeightPx: lineHeight,
    maxLineWidthPx: result.lines.reduce((m, l) => Math.max(m, l.width), 0),
  }
}

/** advance width of one line of text in a style (used by the report) */
export function lineWidthPx(text: string, style: TextStyle): number {
  return measureLine(text, style)
}
