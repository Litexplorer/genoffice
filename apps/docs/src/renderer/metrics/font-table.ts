/**
 * M2 spike — the font table a canvas-first paginator reads.
 *
 * For a declared family (a CSS chain as the document CSS emits it) this answers
 * the vertical box the line box is built from: the single-spacing line factor
 * (the same number the DOM path resolves through `resolveFace`), split into
 * ascent / descent / lineGap in em, plus the natural line height at a size.
 *
 * Sources — no new knowledge, no duplicated rules:
 *   - the factor comes from the existing font rules (`resolveFace`, i.e. the
 *     resolver's face metrics arbitrated against line-factors.generated.ts,
 *     the embedded boxes and the East Asian / Korean routes)
 *   - the ascent/descent split comes from fonts/stand-in-boxes.json, the same
 *     generated hhea boxes line-metrics.ts uses for the glyph shift; the first
 *     chain member Chromium can actually draw wins there
 *   - an unknown family falls through the very same stand-in chain, so the
 *     table can never disagree with what the CSS lays out
 *
 * Offline (no DOM, no font files) the factor is still exact: the font rules are
 * pure data. The ascent/descent split needs the generated snippet only.
 */
import { resolveFace } from '../text-layout/font-rules'
import standInBoxesJson from '../fonts/stand-in-boxes.json'

interface FaceBox {
  ascent: number
  descent: number
}

const standInBoxes = standInBoxesJson as {
  bundled: Record<string, FaceBox>
  installed: Record<string, FaceBox>
}

/** hhea box of the first chain member a box is known for (bundled first, then
 *  the system snapshot) — same lookup as line-metrics.ts `chromiumBox` */
function chainBox(chain: string): FaceBox | null {
  for (const member of chain.split(',')) {
    const key = member.replace(/['"]/g, '').normalize('NFKC').toLowerCase().trim()
    if (!key || key.startsWith('var(')) return null
    const hit = standInBoxes.bundled[key] ?? standInBoxes.installed[key]
    if (hit && hit.ascent > 0) return hit
  }
  return null
}

/** last resort: a generic text face's box (only reached when neither the chain
 *  nor the declared name is known at all) */
const GENERIC_BOX: FaceBox = { ascent: 0.8, descent: 0.2 }

export interface FaceMetrics {
  /** NFKC-lowercased chain head of the declared name */
  declared: string
  /** the CSS chain the DOM lays this family out with */
  chain: string
  /** single-spacing line factor: natural line box / font size */
  lineFactor: number
  /** hhea ascent (em, positive) */
  ascentEm: number
  /** hhea descent (em, positive) */
  descentEm: number
  /** leading the factor carries beyond the hhea box (em, ≥ 0) */
  lineGapEm: number
  /** which font-rule stage decided the factor (diagnostics) */
  factorSource: string
}

const cache = new Map<string, FaceMetrics>()

/** the vertical metrics of one declared family (cached; pure) */
export function faceMetrics(fontFamily: string): FaceMetrics {
  const hit = cache.get(fontFamily)
  if (hit) return hit
  const decision = resolveFace(fontFamily)
  const box =
    chainBox(decision.chain) ?? chainBox(fontFamily) ?? chainBox(decision.face) ?? GENERIC_BOX
  const factor =
    decision.lineFactor > 0 ? decision.lineFactor : box.ascent + box.descent
  const lineGap = Math.max(0, factor - box.ascent - box.descent)
  const metrics: FaceMetrics = {
    declared: decision.declared,
    chain: decision.chain,
    lineFactor: factor,
    ascentEm: box.ascent,
    descentEm: box.descent,
    lineGapEm: lineGap,
    factorSource: decision.factorSource,
  }
  cache.set(fontFamily, metrics)
  return metrics
}

/** natural (single-spacing) line box of a family at a size, in px */
export function naturalLinePx(fontFamily: string, fontSizePx: number): number {
  return faceMetrics(fontFamily).lineFactor * fontSizePx
}

/** Word's common run sizes in px (half-points 18/21/24/28/32/44 → 9/10.5/12/14/16/22pt) */
export const COMMON_SIZES_PX = [12, 14, 16, 18, 21, 24, 28, 32, 36, 44] as const

export interface FontTableRow {
  declared: string
  chain: string
  lineFactor: number
  ascentEm: number
  descentEm: number
  lineGapEm: number
  factorSource: string
  /** natural line height per COMMON_SIZES_PX entry */
  lineHeightPx: number[]
}

/** the table itself, for offline inspection / docs (faces: declared names or chains) */
export function fontTableRows(faces: ReadonlyArray<string>): FontTableRow[] {
  return faces.map((family) => {
    const m = faceMetrics(family)
    return {
      declared: m.declared,
      chain: m.chain,
      lineFactor: m.lineFactor,
      ascentEm: m.ascentEm,
      descentEm: m.descentEm,
      lineGapEm: m.lineGapEm,
      factorSource: m.factorSource,
      lineHeightPx: COMMON_SIZES_PX.map((size) => Math.round(m.lineFactor * size * 100) / 100),
    }
  })
}
