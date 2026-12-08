/**
 * M2 spike — offscreen canvas text measurement and greedy line breaking.
 *
 * Widths come from `OffscreenCanvas(1, 1).getContext('2d').measureText`, i.e.
 * the exact advance sum of the face Chromium draws, including the letter- and
 * word-spacing the document CSS asks for (both are canvas text properties in
 * Chromium, so no per-character arithmetic is needed). No DOM layout read.
 *
 * Breaking is deliberately crude (this is the spike, not the shipped breaker):
 *   - break opportunities: before/after an East Asian character, and at ASCII
 *     spaces; a whole ASCII word is one unbreakable unit
 *   - no kinsoku (a closing bracket or 。，、 may open a line), no hyphenation,
 *     no justification (the document justifies through the DOM today), no
 *     shaping (Arabic / Indic joining not modelled), no tab stops
 *   - an over-long unbreakable unit overflows its line instead of breaking
 *     inside the word (Word would hyphenate or, for a long URL, break it)
 * None of these change the *line count* of ordinary Chinese body text, which is
 * what the block height is made of; they are listed so the deviation report can
 * attribute differences.
 */
export interface TextStyle {
  /** CSS font-family chain (quoted names allowed) */
  fontFamily: string
  fontSizePx: number
  bold?: boolean
  italic?: boolean
  /** CSS letter-spacing in px (0 when `normal`) */
  letterSpacingPx?: number
  /** CSS word-spacing in px (0 when `normal`) */
  wordSpacingPx?: number
  /** the run's own computed line box (px): an inline box taller than the block's
   *  line-height grows the line it sits on (the CJK run spans in doc-style-css do) */
  lineHeightPx?: number
  /** CSS white-space keeps spaces (`pre` / `pre-wrap` / `break-spaces`): they
   *  occupy width and start a line instead of collapsing */
  preserveSpaces?: boolean
  /** inline padding the run's element carries (autospace pads), px */
  paddingPx?: number
}

type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

let ctx: Ctx | null = null

/** the shared 1x1 measuring context (created on first use) */
function measureContext(): Ctx {
  if (ctx) return ctx
  if (typeof OffscreenCanvas !== 'undefined') {
    const c = new OffscreenCanvas(1, 1).getContext('2d')
    if (!c) throw new Error('m2: OffscreenCanvas 2d context unavailable')
    ctx = c
  } else {
    const c = document.createElement('canvas')
    c.width = 1
    c.height = 1
    const g = c.getContext('2d')
    if (!g) throw new Error('m2: canvas 2d context unavailable')
    ctx = g
  }
  return ctx
}

/** the canvas font shorthand of a style */
export function cssFont(style: TextStyle): string {
  const weight = style.bold ? '700' : '400'
  const slant = style.italic ? 'italic ' : ''
  return `${slant}${weight} ${style.fontSizePx}px ${style.fontFamily}`
}

const SPACING_PROBED = new Set<string>()

/**
 * Test/offline hook: a width function used instead of the canvas. The offline
 * (node / jsdom) side has no `OffscreenCanvas`, so the pure break/height logic is
 * exercised with an injected advance table; the shipped path never sets it.
 */
let overrideMeasurer: ((text: string, style: TextStyle) => number) | null = null

export function setLineMeasurer(fn: ((text: string, style: TextStyle) => number) | null): void {
  overrideMeasurer = fn
}

/**
 * Advance cache. The breaker asks for the same short strings over and over (CJK
 * characters, the document's recurring words), so one `measureText` per distinct
 * (font, spacing, string) is enough: without it a 285-page document pays ~500k
 * canvas calls and the canvas path does not beat the DOM pass at all.
 */
const WIDTH_CACHE = new Map<string, number>()
const WIDTH_CACHE_MAX = 200_000

/** width of one string in px under `style` (memoised per font + spacing + text) */
export function measureLine(text: string, style: TextStyle): number {
  if (!text) return 0
  if (overrideMeasurer) return overrideMeasurer(text, style)
  const key = `${style.fontFamily}|${style.bold ? 1 : 0}|${style.italic ? 1 : 0}|${style.fontSizePx}|${style.letterSpacingPx ?? 0}|${style.wordSpacingPx ?? 0}|${text}`
  const hit = WIDTH_CACHE.get(key)
  if (hit !== undefined) return hit
  const width = measureUncached(text, style)
  if (WIDTH_CACHE.size < WIDTH_CACHE_MAX) WIDTH_CACHE.set(key, width)
  return width
}

function measureUncached(text: string, style: TextStyle): number {
  const c = measureContext()
  c.font = cssFont(style)
  if (!SPACING_PROBED.has(cacheKey(style))) {
    // Chromium honours both; a context without them keeps 0 spacing
    try {
      ;(c as unknown as { letterSpacing: string }).letterSpacing = `${style.letterSpacingPx ?? 0}px`
      ;(c as unknown as { wordSpacing: string }).wordSpacing = `${style.wordSpacingPx ?? 0}px`
    } catch {
      /* older canvas: spacing ignored, deviation shows up in the report */
    }
    SPACING_PROBED.add(cacheKey(style))
  }
  return c.measureText(text).width
}

const cacheKey = (style: TextStyle) =>
  `${style.fontFamily}|${style.fontSizePx}|${style.letterSpacingPx ?? 0}|${style.wordSpacingPx ?? 0}`

// ─── tokenization ────────────────────────────────────────────────────────────

/**
 * East Asian wide ranges (the ones `text-layout` treats as per-character
 * breakable): Hangul, CJK radicals/punctuation/kana, CJK ideographs, Yi,
 * compatibility ideographs, CJK/fullwidth forms.
 */
const EA_RE =
  /[\u1100-\u11ff\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u3000]/

const isEa = (ch: string) => EA_RE.test(ch)
const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\u00a0'

/** one placeable unit: a whole ASCII word, a single East Asian character, or a
 *  nonspacing mark run that must stay with its base */
export interface Unit {
  text: string
  /** advance width in px */
  width: number
  /** a line may start with this unit */
  breakBefore: boolean
  /** space charged when this unit follows another one on the same line */
  spaceBefore: number
  style: TextStyle
  /** a hard line break (a w:br / <br>): everything after it opens a new line */
  forcedBreak?: boolean
  /** line box of the inline box this unit came from (px) */
  lineHeightPx: number
}

/** split one styled string into placeable units */
export function tokenize(text: string, style: TextStyle): Unit[] {
  const units: Unit[] = []
  // per-run width cache: a paragraph repeats the same characters, and each
  // measureLine call builds a cache key out of the whole font chain
  const widths = new Map<string, number>()
  const widthOf = (s: string) => {
    const hit = widths.get(s)
    if (hit !== undefined) return hit
    const w = measureLine(s, style)
    widths.set(s, w)
    return w
  }
  const spaceWidth = widthOf(' ')
  const lineHeightPx = style.lineHeightPx ?? 0
  const extra = style.paddingPx ?? 0
  const preserve = style.preserveSpaces === true
  let word = ''
  let wordAfterSpace = false
  let pendingSpace = 0
  const push = (unit: Unit) => {
    units.push(unit)
  }
  const pushWord = () => {
    if (!word) return
    push({
      text: word,
      width: widthOf(word) + (units.length === 0 ? extra : 0),
      breakBefore: units.length === 0 ? false : wordAfterSpace,
      spaceBefore: wordAfterSpace ? pendingSpace : 0,
      style,
      lineHeightPx,
    })
    word = ''
    wordAfterSpace = false
    pendingSpace = 0
  }
  for (const ch of text) {
    if (ch === '\n') {
      pushWord()
      push({ text: '', width: 0, breakBefore: true, spaceBefore: 0, style, lineHeightPx, forcedBreak: true })
      wordAfterSpace = false
      pendingSpace = 0
      continue
    }
    if (isSpace(ch)) {
      if (preserve) {
        // a kept space is content: it occupies its advance and a line may start after it
        pushWord()
        push({
          text: ch === '\t' ? '\t' : ' ',
          width: widthOf(ch),
          breakBefore: units.length > 0,
          spaceBefore: 0,
          style,
          lineHeightPx,
        })
        wordAfterSpace = false
        pendingSpace = 0
        continue
      }
      pushWord()
      pendingSpace = spaceWidth
      wordAfterSpace = true
      continue
    }
    if (isEa(ch)) {
      pushWord()
      push({
        text: ch,
        width: widthOf(ch),
        breakBefore: units.length > 0,
        spaceBefore: 0,
        style,
        lineHeightPx,
      })
      wordAfterSpace = false
      pendingSpace = 0
      continue
    }
    word += ch
  }
  pushWord()
  // trailing inline padding of the run belongs to its last unit
  const last = units[units.length - 1]
  if (last && extra > 0 && units.length > 1) last.width += extra
  return units
}

// ─── line breaking ───────────────────────────────────────────────────────────

export interface Line {
  /** the text placed on the line (runs concatenated) */
  text: string
  /** natural advance sum of that text (px) */
  width: number
  /** the line box: the tallest inline box on the line (falls back to the
   *  caller's default when the runs carry no line-height) */
  height: number
}

export interface BreakResult {
  lines: Line[]
  /** true when a unit wider than the available width overflows its line */
  overflow: boolean
}

const EPS = 0.01

/**
 * Greedy fill of `units` into `width`-wide lines. Trailing spaces are not
 * charged (CSS collapses them at a line end), so a line's width is the ink
 * width of what fits.
 */
export function fillUnits(
  units: ReadonlyArray<Unit>,
  width: number,
  defaultLineHeightPx = 0,
  /** the first line's width when it differs (CSS text-indent narrows it) */
  firstLineWidth?: number,
): BreakResult {
  const lines: Line[] = []
  let cur = 0
  let text = ''
  let used = false
  let overflow = false
  let lineHeight = 0
  const flush = () => {
    lines.push({ text, width: cur, height: lineHeight || defaultLineHeightPx })
    cur = 0
    text = ''
    used = false
    lineHeight = 0
  }
  const limit = () => (lines.length === 0 && firstLineWidth !== undefined ? firstLineWidth : width)
  for (const u of units) {
    if (u.forcedBreak) {
      flush()
      continue
    }
    if (u.lineHeightPx > lineHeight) lineHeight = u.lineHeightPx
    if (used && cur + u.spaceBefore + u.width > limit() + EPS) {
      flush()
      lineHeight = u.lineHeightPx
    }
    if (!used) {
      cur = u.width
      text = u.text
      used = true
      if (u.width > limit() + EPS) overflow = true
      continue
    }
    cur += u.spaceBefore + u.width
    text += u.text
  }
  if (used || lines.length === 0) flush()
  return { lines, overflow }
}

/** break one styled paragraph into lines no wider than `width` px */
export function breakParagraph(
  text: string,
  style: TextStyle,
  width: number,
  defaultLineHeightPx = 0,
  firstLineWidth?: number,
): BreakResult {
  return fillUnits(tokenize(text, style), width, defaultLineHeightPx, firstLineWidth)
}

/** break a run sequence (mixed fonts / sizes / spacing) into lines */
export function breakRuns(
  runs: ReadonlyArray<{ text: string; style: TextStyle }>,
  width: number,
  defaultLineHeightPx = 0,
  firstLineWidth?: number,
): BreakResult {
  const units: Unit[] = []
  let prevText = ''
  for (const run of runs) {
    const runUnits = tokenize(run.text, run.style)
    for (const u of runUnits) {
      // a run boundary inside a word (w:rPr split of one word) is not a break
      if (units.length > 0 && !u.breakBefore && prevText !== '' && !/[ \t]$/.test(prevText)) {
        u.breakBefore = false
        u.spaceBefore = 0
      }
      units.push(u)
    }
    prevText = run.text
  }
  return fillUnits(units, width, defaultLineHeightPx, firstLineWidth)
}
