#!/usr/bin/env node
/**
 * M2 spike driver — measures the running editor with the canvas prototype and
 * writes the deviation report.
 *
 *   node apps/docs/scripts/m2-spike.mjs [--docx <path>] [--port 9421] [--out /tmp/genoffice-perf/m2-spike.json]
 *
 * What it does, in order:
 *   1. bundles `src/renderer/metrics/m2-entry.ts` with esbuild into a standalone
 *      IIFE (the spike is NOT part of the shipped renderer bundle)
 *   2. launches the already-built docs app (`apps/docs/out/main/index.js`) on
 *      the sample document with a CDP port
 *   3. waits for the live pagination to settle, injects the bundle, calls
 *      `window.__m2.run()` and writes the report
 *   4. kills the app
 *
 * The sample is opened read-only (no save, no edits), and the app's own
 * measurement path is untouched — the spike only reads computed styles, text and
 * (for the baseline) the debug snapshot the editor already publishes.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
const PORT = Number(argOf('port', '9421'))
const OUT = resolve(argOf('out', '/tmp/genoffice-perf/m2-spike.json'))
const BUNDLE = '/tmp/genoffice-perf/m2-bundle.js'
const SETTLE_TIMEOUT_MS = Number(argOf('timeout', '180000'))

const log = (...a) => console.log(...a)

async function bundle() {
  mkdirSync(dirname(BUNDLE), { recursive: true })
  const esbuild = join(REPO, 'node_modules/.bin/esbuild')
  if (!existsSync(esbuild)) throw new Error(`esbuild missing at ${esbuild}`)
  const fm = join(REPO, 'packages/font-metrics')
  const args = [
    join(DOCS, 'src/renderer/metrics/m2-entry.ts'),
    '--bundle',
    '--format=iife',
    '--platform=browser',
    '--target=chrome120',
    '--loader:.json=json',
    `--alias:@genoffice/font-metrics/resolve=${fm}/src/resolve.ts`,
    `--alias:@genoffice/font-metrics/word-faces.json=${fm}/word-faces.json`,
    `--alias:@genoffice/font-metrics=${fm}/src/index.ts`,
    `--outfile=${BUNDLE}`,
    '--log-level=warning',
  ]
  await new Promise((res, rej) => {
    const p = spawn(esbuild, args, { cwd: REPO, stdio: 'inherit' })
    p.on('exit', (code) => (code === 0 ? res() : rej(new Error(`esbuild exited ${code}`))))
  })
  log('bundle:', BUNDLE, `${(readFileSync(BUNDLE).length / 1024).toFixed(0)}kB`)
}

async function targets() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/list`)
    return await r.json()
  } catch {
    return null
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitTarget(deadline) {
  while (Date.now() < deadline) {
    const ts = await targets()
    const pages = (ts ?? []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
    if (pages.length > 0) {
      return pages.find((p) => (p.url ?? '').includes('docs')) ?? pages[0]
    }
    await sleep(1000)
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
    if (r.exceptionDetails) throw new Error(`eval exception: ${JSON.stringify(r.exceptionDetails).slice(0, 900)}`)
    return r.result?.value
  }
}

const READY = `(() => {
  const d = window.__pageDebug || {};
  const pm = document.querySelector('.editor-scroll .ProseMirror');
  return JSON.stringify({
    pages: d.slices ? d.slices.length : 0,
    blocks: pm ? pm.children.length : 0,
    passes: (d.followUps || []).length,
    secs: (d.secs || []).length,
    remeasureMs: d.remeasureMs,
  });
})()`

async function main() {
  await bundle()
  mkdirSync('/tmp/gp/m2-spike', { recursive: true })
  const mainJs = join(DOCS, 'out/main/index.js')
  if (!existsSync(mainJs)) throw new Error(`build missing: ${mainJs} (run npm run build -w @genoffice/docs)`)

  const child = spawn(
    join(REPO, 'node_modules/.bin/electron'),
    [
      mainJs,
      '--no-sandbox',
      '--perf',
      '--layout=sharded',
      `--remote-debugging-port=${PORT}`,
      DOCX,
    ],
    {
      cwd: REPO,
      env: { ...process.env, DISPLAY: process.env.DISPLAY ?? ':96', AI_OFFICE_USER_DATA: '/tmp/gp/m2-spike' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const logs = []
  child.stdout.on('data', (b) => logs.push(b.toString()))
  child.stderr.on('data', (b) => logs.push(b.toString()))

  const kill = async () => {
    try {
      child.kill('SIGTERM')
    } catch {
      /* gone */
    }
    await sleep(1500)
    try {
      child.kill('SIGKILL')
    } catch {
      /* gone */
    }
  }

  try {
    const target = await waitTarget(Date.now() + 60000)
    log('target:', target.url)
    const ws = new WebSocket(target.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 })
    await new Promise((res, rej) => {
      ws.once('open', res)
      ws.once('error', rej)
    })
    const cdp = new Cdp(ws)
    await cdp.call('Runtime.enable')

    // settle: live pagination done, flow long, slices stable
    const deadline = Date.now() + SETTLE_TIMEOUT_MS
    let stable = 0
    let lastPages = -1
    while (Date.now() < deadline) {
      await sleep(2000)
      let snapshot
      try {
        snapshot = JSON.parse(await cdp.eval(READY))
      } catch {
        continue
      }
      if (snapshot.pages > 0 && snapshot.blocks > 1000) {
        stable = snapshot.pages === lastPages ? stable + 1 : 0
        lastPages = snapshot.pages
        if (stable >= 2) {
          log('settled:', JSON.stringify(snapshot))
          break
        }
      }
    }
    if (stable < 2) throw new Error('pagination never settled')

    const source = readFileSync(BUNDLE, 'utf8')
    await cdp.eval(source)
    const hasApi = await cdp.eval('typeof window.__m2')
    log('injected __m2:', hasApi)

    const t0 = Date.now()
    const json = await cdp.eval('JSON.stringify(window.__m2.run())')
    const report = JSON.parse(json)
    report.wallMs = Date.now() - t0
    report.baseline = JSON.parse(await cdp.eval(READY))
    writeFileSync(OUT, JSON.stringify(report, null, 2))

    const m = report.measure
    log('\n=== M2 RESULT', OUT, '===')
    log(`blocks: ${m.blocks} rows / measured ${m.measured} / skipped ${m.skipped} / index-aligned ${m.indexAligned}`)
    log(`height  |Δ| p50 ${m.heightDeviation.p50} p95 ${m.heightDeviation.p95} max ${m.heightDeviation.max} signed-mean ${m.heightDeviation.meanSigned}`)
    log(`  content |Δ| p50 ${m.contentDeviation.p50} p95 ${m.contentDeviation.p95} max ${m.contentDeviation.max}`)
    log(`  gap     |Δ| p50 ${m.gapDeviation.p50} p95 ${m.gapDeviation.p95} max ${m.gapDeviation.max}`)
    log(`flow top |Δ| p50 ${m.topDeviation.p50} p95 ${m.topDeviation.p95} max ${m.topDeviation.max} (cumulative drift)`)
    for (const [mode, cmp] of Object.entries(report.slices)) {
      log(`pages [${mode}]: live ${cmp.baselinePages} / canvas ${cmp.canvasPages}` +
        ` | page-top |Δ| p50 ${cmp.pageTopDeviation.p50} p95 ${cmp.pageTopDeviation.p95} max ${cmp.pageTopDeviation.max}` +
        ` | same opening block ${(cmp.openingBlockAgreement * 100).toFixed(1)}%`)
    }
    log('deviation by bucket (canvas height vs pager height):')
    for (const [k, v] of Object.entries(m.byBucket)) {
      log(`  ${k}: rows=${v.rows} measured=${v.n} p50=${v.p50} p95=${v.p95} max=${v.max} signed-mean=${v.meanSigned}`)
    }
    log(`timings: measure ${report.timings?.measureMs}ms, warm second pass ${report.timings?.measureWarmMs}ms` +
      ` (live pass remeasureMs ${report.baseline?.remeasureMs})`)
    log('worst blocks:')
    for (const r of m.worst.slice(0, 8)) {
      log(`  #${r.i} ${r.label} pager=${r.pagerHeight} canvas=${r.canvasHeight} Δ=${r.delta} lines=${r.lines} ${r.unsupported ?? ''}`)
    }
  } finally {
    await kill()
    writeFileSync('/tmp/genoffice-perf/m2-spike.log', logs.join(''))
  }
}

main().catch(async (err) => {
  console.error('M2 SPIKE FAILED:', err?.message ?? err)
  try {
    spawn('pkill', ['-f', 'apps/docs/out/main/index.js'])
  } catch {
    /* ignore */
  }
  process.exitCode = 1
})
