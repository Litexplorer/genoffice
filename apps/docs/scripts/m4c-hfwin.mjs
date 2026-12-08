#!/usr/bin/env node
/**
 * M4c probe: how a pagination pass spends its time when the header/footer
 * window is computed arithmetically (`?hfwin=calc`) instead of from the gap
 * boxes' rects (`?hfwin=dom`), and whether the strips still land on the right
 * pages far down the document.
 *
 *   node apps/docs/scripts/m4c-hfwin.mjs [--rounds 3] [--hfwin dom|calc] [--port 9361]
 *
 * Launches the built app on the sample, waits for the live pagination to
 * settle, reads `__docsPerf.report()` / `__pageDebug`, scrolls to two far pages
 * and reports the strips inside the viewport. Prints one JSON line per round.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const here = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(here, '../../..')
const DOCS = resolve(here, '..')

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const DOCX = resolve(argOf('docx', join(REPO, '尚硅谷大数据技术之Flink.docx')))
const ROUNDS = Number(argOf('rounds', '3'))
const HFWIN = argOf('hfwin', '')
const PORT = Number(argOf('port', '9361'))
const SETTLE_TIMEOUT_MS = Number(argOf('timeout', '180000'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function targets() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`)
    return await r.json()
  } catch {
    return null
  }
}

async function waitTarget(deadline) {
  while (Date.now() < deadline) {
    const ts = await targets()
    const pages = (ts ?? []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (pages.length > 0) return pages.find((p) => (p.url ?? '').includes('docs')) ?? pages[0]
    await sleep(500)
  }
  throw new Error('no CDP page target')
}

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString())
      } catch {
        return
      }
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      if (msg.error) p.rej(new Error(JSON.stringify(msg.error)))
      else p.res(msg.result ?? {})
    })
  }
  call(method, params = {}) {
    const id = ++this.id
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expression, timeoutMs = 240000) {
    const guard = new Promise((_, rej) => setTimeout(() => rej(new Error('eval timeout')), timeoutMs))
    const r = await Promise.race([
      this.call('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
        timeout: timeoutMs,
      }),
      guard,
    ])
    if (r.exceptionDetails)
      throw new Error(`eval exception: ${JSON.stringify(r.exceptionDetails).slice(0, 900)}`)
    return r.result?.value
  }
}

const READY = `(() => {
  const d = window.__pageDebug || {};
  const pm = document.querySelector('.editor-scroll .ProseMirror');
  return JSON.stringify({
    pages: d.slices ? d.slices.length : 0,
    blocks: pm ? pm.children.length : 0,
    remeasureMs: d.remeasureMs,
    passes: (window.__docsPerf && window.__docsPerf.report ? window.__docsPerf.report().passCount : -1),
  });
})()`

const REPORT = `(() => {
  const rep = window.__docsPerf && window.__docsPerf.report ? window.__docsPerf.report() : null
  const d = window.__pageDebug || {}
  const lt = rep ? rep.longTasks : []
  const sync = Array.isArray(d.syncMs) ? d.syncMs : []
  return JSON.stringify({
    pages: d.slices ? d.slices.length : 0,
    passCount: rep ? rep.passCount : -1,
    skipped: rep ? rep.skippedPasses : -1,
    held: rep ? rep.heldPasses : -1,
    passes: rep ? rep.passes : [],
    longTaskMax: lt.length === 0 ? 0 : Math.max(...lt.map((l) => l.duration)),
    longTaskTop: lt.slice().sort((a, b) => b.duration - a.duration).slice(0, 5),
    remeasureMs: d.remeasureMs,
    measureMs: d.measureMs,
    sliceMs: d.sliceMs,
    commitMs: d.commitMs,
    setGapsMs: d.setGapsMs,
    gapsBuildMs: d.gapsBuildMs,
    syncMs: sync,
    hfWinMode: d.hfWinMode,
    hfWinState: window.__docsHfWinState ? window.__docsHfWinState() : null,
  })
})()`

/** scroll so that page `page` sits near the top of the viewport, then report
 *  which header/footer strips are on screen */
function scrollAndProbe(page) {
  return `(async () => {
    const scroller = document.querySelector('.editor-scroll')
    const pm = document.querySelector('.editor-scroll .ProseMirror')
    if (!scroller || !pm) return JSON.stringify({ error: 'no scroller' })
    const gaps = [...pm.querySelectorAll('.page-gap[data-hf-gap-page]')]
    const target = gaps.find((el) => Number(el.dataset.hfGapPage) === ${page})
    if (!target) return JSON.stringify({ error: 'no gap for page ${page}' })
    const sBox = scroller.getBoundingClientRect()
    const gBox = target.getBoundingClientRect()
    const want = scroller.scrollTop + (gBox.top - sBox.top) - 40
    scroller.scrollTop = want
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))
    await waitFrame()
    await waitFrame()
    const box = scroller.getBoundingClientRect()
    const strips = [...pm.querySelectorAll('.page-gap-hf')].map((el) => {
      const r = el.getBoundingClientRect()
      return {
        kind: el.dataset.hfKind,
        pageIdx: Number(el.dataset.hfPageIdx),
        pageNo: el.dataset.hfPage,
        visible: r.bottom > box.top && r.top < box.bottom,
        text: (el.textContent || '').replace(/[\\s\\u00a0]+/g, ' ').trim().slice(0, 60),
      }
    })
    const built = strips.length
    const visible = strips.filter((s) => s.visible)
    // the reference the arithmetic window has to agree with: the gap boxes'
    // own rects, binary searched exactly as hfWindowFromDom does (kept as the
    // fallback path inside the app, replicated here for the comparison)
    const state = window.__docsHfWinState ? window.__docsHfWinState() : null
    let domWin = null
    {
      const els = [...pm.querySelectorAll('.page-gap[data-hf-gap-page]')]
      if (els.length > 0) {
        const pageOf = (i) => Number(els[i].dataset.hfGapPage) || 0
        const sBox2 = scroller.getBoundingClientRect()
        const viewTop = sBox2.top
        const viewBottom = sBox2.bottom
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
        domWin = { first: pageOf(firstIdx) - 1 - 1, last: pageOf(lastIdx) + 1 }
      }
    }
    return JSON.stringify({
      asked: ${page},
      state,
      domWin,
      scrollTop: Math.round(scroller.scrollTop),
      scrollH: Math.round(scroller.scrollHeight),
      clientH: Math.round(scroller.clientHeight),
      builtStrips: built,
      visibleStrips: visible,
      builtGaps: pm.querySelectorAll('.page-gap[data-hf-gap-page]').length,
      filledGaps: pm.querySelectorAll('.page-gap[data-hf-gap-page]').length
        ? [...pm.querySelectorAll('.page-gap[data-hf-gap-page]')].filter(
            (el) => el.querySelector('.page-gap-hf'),
          ).length
        : 0,
    })
  })()`
}

async function runRound(round) {
  const mainJs = join(DOCS, 'out/main/index.js')
  if (!existsSync(mainJs)) throw new Error(`build missing: ${mainJs}`)
  const args = [
    mainJs,
    '--no-sandbox',
    '--perf',
    '--layout=sharded',
    ...(HFWIN ? [`--hfwin=${HFWIN}`] : []),
    `--remote-debugging-port=${PORT}`,
    DOCX,
  ]
  const child = spawn(join(REPO, 'node_modules/.bin/electron'), args, {
    cwd: REPO,
    env: {
      ...process.env,
      DISPLAY: process.env.DISPLAY ?? ':96',
      AI_OFFICE_USER_DATA: '/tmp/gp/m4c',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const logs = []
  child.stdout.on('data', (b) => logs.push(b.toString()))
  child.stderr.on('data', (b) => logs.push(b.toString()))
  const kill = async () => {
    try {
      child.kill('SIGTERM')
    } catch {
      /* gone */
    }
    await sleep(1200)
    try {
      child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }
  try {
    const target = await waitTarget(Date.now() + 60000)
    const ws = new WebSocket(target.webSocketDebuggerUrl, {
      perMessageDeflate: false,
      maxPayload: 256 * 1024 * 1024,
    })
    await new Promise((res, rej) => {
      ws.once('open', res)
      ws.once('error', rej)
    })
    const cdp = new Cdp(ws)
    await cdp.call('Runtime.enable')
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    let stable = 0
    let lastPages = -1
    let snap = null
    while (Date.now() < deadline) {
      await sleep(1500)
      let s
      try {
        s = JSON.parse(await cdp.eval(READY))
      } catch {
        continue
      }
      if (s.pages > 0 && s.blocks > 1000) {
        stable = s.pages === lastPages ? stable + 1 : 0
        lastPages = s.pages
        snap = s
        if (stable >= 2) break
      }
    }
    if (stable < 2) throw new Error('pagination never settled')
    // let the trailing long-task entries land
    await sleep(1500)
    const report = JSON.parse(await cdp.eval(REPORT))
    const p100 = JSON.parse(await cdp.eval(scrollAndProbe(100)))
    await sleep(300)
    const p200 = JSON.parse(await cdp.eval(scrollAndProbe(200)))
    await sleep(300)
    // back to the top: the strips there must come back
    const pTop = JSON.parse(await cdp.eval(scrollAndProbe(1)))
    // agreement of the arithmetic window with the rect scan, across the document
    const spread = []
    for (const page of [1, 20, 60, 100, 140, 180, 220, 260, 284]) {
      spread.push(JSON.parse(await cdp.eval(scrollAndProbe(page))))
      await sleep(150)
    }
    ws.close()
    return { round, report, scroll: { p100, p200, pTop, spread } }
  } finally {
    await kill()
  }
}

const rounds = []
for (let i = 1; i <= ROUNDS; i++) {
  try {
    rounds.push(await runRound(i))
  } catch (e) {
    rounds.push({ round: i, error: String(e) })
  }
}
const median = (xs) => {
  const a = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((x, y) => x - y)
  return a.length === 0 ? null : a[Math.floor(a.length / 2)]
}
const ok = rounds.filter((r) => !r.error)
console.log(
  JSON.stringify(
    {
      hfwin: HFWIN || 'default',
      rounds,
      medians: {
        passMs: median(ok.map((r) => (r.report.passes.find((p) => p.status === 'ran') || {}).ms)),
        remeasureMs: median(ok.map((r) => r.report.remeasureMs)),
        longTaskMax: median(ok.map((r) => r.report.longTaskMax)),
        pages: median(ok.map((r) => r.report.pages)),
        passCount: median(ok.map((r) => r.report.passCount)),
      },
    },
    null,
    2,
  ),
)
