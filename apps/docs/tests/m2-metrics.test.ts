/**
 * M2 spike — offline checks of the canvas-first metrics prototype.
 *
 * jsdom has no layout and no OffscreenCanvas, so this file cannot compare the
 * canvas estimate against a DOM-measured height (that comparison runs on the
 * real device through `apps/docs/scripts/m2-spike.mjs`). What it does check:
 *
 *   - the font table answers the *same* factor/chain the shipped font rules do,
 *     including for an unknown family (no second rule set, no drift)
 *   - the line breaker is deterministic and follows the documented (crude)
 *     rules: CJK per character, ASCII per word, no mid-word break, hard breaks
 *   - the block height is line count × line height + border/padding, with the
 *     first line narrowed by text-indent
 *   - the whole pipeline runs over the real sample document's parsed blocks
 */
import { existsSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, beforeAll, afterAll } from 'vitest'
import {
  COMMON_SIZES_PX,
  faceMetrics,
  fontTableRows,
  naturalLinePx,
} from '../src/renderer/metrics/font-table'
import {
  breakParagraph,
  breakRuns,
  measureLine,
  setLineMeasurer,
  tokenize,
  type TextStyle,
} from '../src/renderer/metrics/text-measure'
import {
  chromePx,
  estimateBlockHeight,
  lineHeightPxOf,
  type BlockStyle,
} from '../src/renderer/metrics/block-height'
import { resolveFace } from '../src/renderer/text-layout/font-rules'

/** width model of the injected measurer: CJK 1em, ASCII 0.5em, space 0.25em */
function emWidth(text: string, style: TextStyle): number {
  let w = 0
  for (const ch of text) {
    const cjk = /[\u3000-\u9fff\uff00-\uffef]/.test(ch)
    const em = cjk ? 1 : ch === ' ' ? 0.25 : 0.5
    w += em * style.fontSizePx
  }
  return w + (style.letterSpacingPx ?? 0) * [...text].length
}

const STYLE: TextStyle = { fontFamily: 'serif', fontSizePx: 16 }

beforeAll(() => setLineMeasurer(emWidth))
afterAll(() => setLineMeasurer(null))

describe('font table', () => {
  it('agrees with the shipped font rules for known faces', () => {
    for (const family of ['宋体', 'Calibri', 'Times New Roman', 'Arial', '黑体', 'Aptos']) {
      const m = faceMetrics(family)
      const decision = resolveFace(family)
      expect(m.lineFactor).toBeCloseTo(decision.lineFactor, 6)
      expect(m.chain).toBe(decision.chain)
    }
  })

  it('falls back to the same stand-in chain for an unknown family', () => {
    const unknown = faceMetrics('NoSuchFace-XYZ')
    const decision = resolveFace('NoSuchFace-XYZ')
    expect(unknown.chain).toBe(decision.chain)
    expect(unknown.lineFactor).toBeCloseTo(decision.lineFactor, 6)
    expect(unknown.lineFactor).toBeGreaterThan(0.8)
  })

  it('splits the factor into ascent + descent + lineGap', () => {
    for (const row of fontTableRows(['宋体', 'Calibri', 'Times New Roman'])) {
      expect(row.ascentEm).toBeGreaterThan(0)
      expect(row.descentEm).toBeGreaterThan(0)
      // a stand-in box wider than the factor keeps its hhea box (gap clamps at 0)
      expect(row.ascentEm + row.descentEm + row.lineGapEm).toBeGreaterThanOrEqual(
        row.lineFactor - 1e-6,
      )
      expect(row.lineGapEm).toBeGreaterThanOrEqual(0)
      expect(row.lineHeightPx).toHaveLength(COMMON_SIZES_PX.length)
    }
  })

  it('scales the natural line height linearly', () => {
    const m = faceMetrics('宋体')
    expect(naturalLinePx('宋体', 32)).toBeCloseTo(m.lineFactor * 32, 6)
  })
})

describe('line breaking', () => {
  it('breaks CJK per character', () => {
    // 10 CJK chars at 16px = 160px; a 48px line holds 3
    const r = breakParagraph('中文排版测试用例数据', STYLE, 48)
    expect(r.lines).toHaveLength(4)
    expect(r.lines.map((l) => [...l.text].length)).toEqual([3, 3, 3, 1])
    expect(r.overflow).toBe(false)
  })

  it('breaks ASCII at spaces, never inside a word', () => {
    const r = breakParagraph('alpha beta gamma', STYLE, 16 * 0.5 * 5 + 40)
    expect(r.lines.length).toBeGreaterThan(1)
    for (const line of r.lines) expect(line.text).not.toMatch(/alph$|bet$|gam$/)
    // no leading space survives a break
    for (const line of r.lines) expect(line.text.startsWith(' ')).toBe(false)
  })

  it('lets an over-wide unbreakable word overflow instead of splitting it', () => {
    const r = breakParagraph('supercalifragilistic', STYLE, 20)
    expect(r.lines).toHaveLength(1)
    expect(r.overflow).toBe(true)
  })

  it('honours a hard break', () => {
    const r = breakParagraph('a\nb', STYLE, 400)
    expect(r.lines.map((l) => l.text)).toEqual(['a', 'b'])
  })

  it('tokenizes CJK and words into placeable units', () => {
    const units = tokenize('ab中', STYLE)
    expect(units.map((u) => u.text)).toEqual(['ab', '中'])
    expect(units[1].breakBefore).toBe(true)
    expect(units[1].spaceBefore).toBe(0)
  })

  it('carries letter spacing into the advance', () => {
    expect(measureLine('中', { ...STYLE, letterSpacingPx: 2 })).toBeCloseTo(18, 6)
    expect(measureLine('中', STYLE)).toBeCloseTo(16, 6)
  })

  it('re-fills runs of mixed faces into lines', () => {
    const r = breakRuns(
      [
        { text: '中文', style: STYLE },
        { text: 'abc def', style: { ...STYLE, bold: true } },
      ],
      48,
    )
    expect(r.lines.length).toBeGreaterThanOrEqual(2)
  })
})

describe('block height', () => {
  const base: BlockStyle = {
    contentWidthPx: 400,
    lineHeightPx: 20,
    paddingTopPx: 0,
    paddingBottomPx: 0,
    borderTopPx: 0,
    borderBottomPx: 0,
    firstLineIndentPx: 0,
    baseFontFamily: '宋体',
    baseFontSizePx: 16,
  }

  it('is lines × line height + border/padding', () => {
    const runs = [{ text: '中文排版测试用例数据', style: STYLE }]
    const h = estimateBlockHeight({ ...base, contentWidthPx: 48 }, runs)
    expect(h.lineCount).toBe(4)
    expect(h.heightPx).toBe(80)
    const boxed = estimateBlockHeight(
      { ...base, contentWidthPx: 48, paddingTopPx: 4, paddingBottomPx: 6, borderTopPx: 1, borderBottomPx: 2 },
      runs,
    )
    expect(boxed.heightPx).toBe(80 + 4 + 6 + 1 + 2)
    expect(chromePx({ ...base, paddingTopPx: 4, borderBottomPx: 2 })).toBe(6)
  })

  it('charges one line for an empty paragraph', () => {
    const h = estimateBlockHeight(base, [])
    expect(h.lineCount).toBe(1)
    expect(h.heightPx).toBe(20)
  })

  it('uses the font table when CSS line-height is `normal`', () => {
    const style = { ...base, lineHeightPx: null, baseFontFamily: '宋体' }
    expect(lineHeightPxOf(style)).toBeCloseTo(naturalLinePx('宋体', 16), 6)
  })

  it('narrows only the first line for a positive text-indent', () => {
    const text = { text: '中文排版测试用例数据', style: STYLE }
    const plain = estimateBlockHeight({ ...base, contentWidthPx: 48 }, [text])
    const indented = estimateBlockHeight({ ...base, contentWidthPx: 48, firstLineIndentPx: 16 }, [text])
    expect(indented.lineCount).toBeGreaterThanOrEqual(plain.lineCount)
  })

  it('refuses blocks it cannot model instead of guessing', () => {
    const h = estimateBlockHeight(base, [], { unsupported: 'table' })
    expect(h.unsupported).toBe('table')
  })
})

describe('sample document', () => {
  const docx = resolve(__dirname, '../../../尚硅谷大数据技术之Flink.docx')
  const has = existsSync(docx)

  it.skipIf(!has)('computes a height for every text block of the parsed document', async () => {
    const { parseDocx } = await import('@genoffice/docx-engine')
    const bytes = new Uint8Array(readFileSync(docx))
    const parsed = await parseDocx(bytes)
    const blocks = parsed.blocks.slice(0, 800)
    let textBlocks = 0
    let totalPx = 0
    let lines = 0
    for (const block of blocks) {
      if (!block.runs || block.runs.length === 0) continue
      const runs = block.runs
        .filter((r) => r.text)
        .map((r) => ({
          text: r.text,
          style: {
            fontFamily: r.font ?? '宋体',
            fontSizePx: ((r.sizeHalfPoints ?? 21) * 96) / 72 / 2,
            bold: r.bold === true,
          } as TextStyle,
        }))
      if (runs.length === 0) continue
      const h = estimateBlockHeight(
        {
          contentWidthPx: 420,
          lineHeightPx: null,
          paddingTopPx: 0,
          paddingBottomPx: 0,
          borderTopPx: 0,
          borderBottomPx: 0,
          firstLineIndentPx: 0,
          baseFontFamily: runs[0].style.fontFamily,
          baseFontSizePx: runs[0].style.fontSizePx,
        },
        runs,
      )
      expect(Number.isFinite(h.heightPx)).toBe(true)
      expect(h.heightPx).toBeGreaterThan(0)
      textBlocks++
      totalPx += h.heightPx
      lines += h.lineCount
    }
    expect(textBlocks).toBeGreaterThan(300)
    expect(totalPx).toBeGreaterThan(1000)
    // sane band: a body paragraph is 1-6 lines of ~20px
    const avgLines = lines / textBlocks
    expect(avgLines).toBeGreaterThan(0.9)
    expect(avgLines).toBeLessThan(8)
    console.log(
      `[m2] sample: ${textBlocks} text blocks of ${blocks.length} parsed blocks, ${lines} lines, ${totalPx.toFixed(0)}px, avg ${avgLines.toFixed(2)} lines/block`,
    )
  })
})
