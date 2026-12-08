/**
 * M2 spike — the DOM side of the canvas measurement: read a block's *style* and
 * its text, and nothing that needs a layout box.
 *
 * Allowed reads: `getComputedStyle` (fonts, sizes, spacing, line-height, the
 * block's own padding/border/margins, text-indent) and the text content. The
 * one geometric input is the column width (`clientWidth`), which is a page
 * property the pager knows per section — it is not derived from the text.
 *
 * Not allowed (that is what the spike replaces): `getBoundingClientRect`,
 * `Range.getClientRects`, `offsetHeight` and friends.
 */
import type { BlockRun, BlockStyle } from './block-height'

export type BlockKind = 'text' | 'table' | 'picture' | 'other'

export interface BlockModel {
  kind: BlockKind
  style: BlockStyle
  runs: BlockRun[]
  /** style-level space outside the block box (px, unscaled): the flow gap */
  spaceBeforePx: number
  spaceAfterPx: number
  /** the block cannot be modelled from its text (reason) */
  unsupported?: string
  /** tags/classes worth naming in the deviation report */
  label: string
}

const px = (v: string | null | undefined, fallback = 0): number => {
  if (!v) return fallback
  const n = parseFloat(v)
  return Number.isFinite(n) ? n : fallback
}

const SKIP_SELECTOR = '.page-gap, .page-float-host, .page-float-carry, script, style'

function isHidden(el: Element): boolean {
  const cs = getComputedStyle(el)
  return cs.display === 'none' || cs.visibility === 'hidden'
}

/** style of the element a text node/break sits in */
function styleOfElement(parent: HTMLElement): BlockRun['style'] {
  const cs = getComputedStyle(parent)
  const whiteSpace = cs.whiteSpace
  return {
    fontFamily: cs.fontFamily,
    fontSizePx: px(cs.fontSize, 16),
    bold: (parseInt(cs.fontWeight, 10) || 400) >= 600,
    italic: cs.fontStyle === 'italic' || cs.fontStyle.startsWith('oblique'),
    letterSpacingPx: cs.letterSpacing === 'normal' ? 0 : px(cs.letterSpacing),
    wordSpacingPx: cs.wordSpacing === 'normal' ? 0 : px(cs.wordSpacing),
    // a font box taller than the block's line-height grows the line it sits on
    lineHeightPx: cs.lineHeight === 'normal' ? 0 : px(cs.lineHeight),
    preserveSpaces: /^(pre|break-spaces)/.test(whiteSpace),
    paddingPx: px(cs.paddingLeft) + px(cs.paddingRight),
  }
}

const sameStyle = (a: BlockRun['style'], b: BlockRun['style']) =>
  a.fontFamily === b.fontFamily &&
  a.fontSizePx === b.fontSizePx &&
  a.bold === b.bold &&
  a.italic === b.italic &&
  a.letterSpacingPx === b.letterSpacingPx &&
  a.wordSpacingPx === b.wordSpacingPx &&
  a.lineHeightPx === b.lineHeightPx &&
  a.preserveSpaces === b.preserveSpaces &&
  a.paddingPx === b.paddingPx

function pushRun(runs: BlockRun[], text: string, style: BlockRun['style']): void {
  if (!text) return
  const prev = runs[runs.length - 1]
  if (prev && sameStyle(prev.style, style)) {
    prev.text += text
    return
  }
  runs.push({ text, style })
}

/**
 * The runs of a block in document order: text nodes with the style their own
 * element resolves to, and a `\n` per hard break (`<br>`, except ProseMirror's
 * trailing phantom one). Element wrappers are walked through, hidden subtrees
 * and the page-gap widgets are skipped.
 */
function readRuns(el: HTMLElement): BlockRun[] {
  const runs: BlockRun[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = (node as Text).parentElement
      if (!parent) return
      pushRun(runs, (node as Text).data, styleOfElement(parent))
      return
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return
    const child = node as HTMLElement
    if (child.tagName === 'BR') {
      if (child.classList.contains('ProseMirror-trailingBreak')) return
      const parent = child.parentElement ?? el
      pushRun(runs, '\n', styleOfElement(parent))
      return
    }
    if (child.closest(SKIP_SELECTOR)) return
    if (child.classList.contains('ProseMirror-separator')) return
    if (isHidden(child)) return
    for (const grand of Array.from(child.childNodes)) walk(grand)
  }
  for (const child of Array.from(el.childNodes)) walk(child)
  return runs
}

/** reason a block cannot be modelled from its own text, if any */
function unsupportedReason(el: HTMLElement, cs: CSSStyleDeclaration): string | undefined {
  if (el.tagName === 'TABLE' || el.classList.contains('doc-table')) return 'table'
  const media = el.querySelectorAll('img, canvas, svg, video, iframe, .doc-img-wrap')
  const hasText = (el.textContent ?? '').trim() !== ''
  if (media.length > 0) return hasText ? 'inline-media' : 'picture'
  if (cs.display.includes('flex') || cs.display.includes('grid')) return 'flex-grid'
  if (cs.writingMode && cs.writingMode !== 'horizontal-tb') return 'vertical-text'
  if (el.querySelector('table')) return 'nested-table'
  // a text box / floating shape paragraph is laid out in its own coordinate space
  if (el.classList.contains('doc-textbox-para') || el.closest('.doc-textbox, .box-rotator')) {
    return 'textbox'
  }
  return undefined
}

/** kind of block, for the deviation buckets */
function kindOf(el: HTMLElement, unsupported: string | undefined): BlockKind {
  if (unsupported === 'table') return 'table'
  if (unsupported === 'picture' || unsupported === 'inline-media') return 'picture'
  if (unsupported) return 'other'
  return 'text'
}

function labelOf(el: HTMLElement): string {
  const cls = Array.from(el.classList)
    .filter((c) => /^doc-|^img-/.test(c))
    .slice(0, 3)
    .join('.')
  const style = el.dataset.style
  return `${el.tagName.toLowerCase()}${style ? `[${style}]` : ''}${cls ? `.${cls}` : ''}`
}

/**
 * Read one top-level block. `contentWidthPx` is passed in when the caller knows
 * the column width (it does, per section); otherwise the element's own content
 * width is used.
 */
export function readBlockModel(el: HTMLElement, contentWidthPx?: number): BlockModel {
  const cs = getComputedStyle(el)
  const paddingLeft = px(cs.paddingLeft)
  const paddingRight = px(cs.paddingRight)
  const width =
    contentWidthPx ??
    Math.max(1, (el.clientWidth || 0) - paddingLeft - paddingRight)
  const unsupported = unsupportedReason(el, cs)
  const style: BlockStyle = {
    contentWidthPx: width,
    lineHeightPx: cs.lineHeight === 'normal' ? null : px(cs.lineHeight, null as unknown as number),
    paddingTopPx: px(cs.paddingTop),
    paddingBottomPx: px(cs.paddingBottom),
    borderTopPx: px(cs.borderTopWidth),
    borderBottomPx: px(cs.borderBottomWidth),
    firstLineIndentPx: cs.textIndent === 'normal' ? 0 : px(cs.textIndent),
    baseFontFamily: cs.fontFamily,
    baseFontSizePx: px(cs.fontSize, 16),
  }
  return {
    kind: kindOf(el, unsupported),
    style,
    runs: unsupported ? [] : readRuns(el),
    spaceBeforePx: px(cs.marginTop),
    spaceAfterPx: px(cs.marginBottom),
    unsupported,
    label: labelOf(el),
  }
}

/** true for elements the flow scan must skip entirely (page-gap widgets etc.) */
export function skippableBlock(el: HTMLElement): boolean {
  return el.classList.contains('page-gap') || el.classList.contains('page-float-host')
}
