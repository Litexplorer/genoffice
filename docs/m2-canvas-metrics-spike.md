# M2 spike — Canvas 测量 + 字体度量表 替代 DOM 量块高（离线可验证原型）

日期：2026-12-08 · 样本：`尚硅谷大数据技术之Flink.docx`（只读）· 基准：285 页 / 6104 blocks

## 结论（先说结果）

**验收未达标，已按要求停止扩展。**

| 判据 | 目标 | 实测 | 判定 |
| --- | --- | --- | --- |
| 页数（现有分页器 + Canvas 高度切片） | = 285 | **287**（hybrid：表格/图片沿用 DOM 高） / 242（text-only） | ✗ 差 2 页（+0.7%） |
| 逐页顶部偏移 | p95 ≤ 2px，max ≤ 8px | **p50 513px / p95 3008px / max 3315px** | ✗ 差两个数量级 |
| 块高偏差（Canvas vs 分页器实测） | 参考项 | **p50 0 / p95 0.04 / max 34.23px**，95.2% 块完全相等 | ✓ |
| 块内容高偏差（不含块间距） | 参考项 | p50 0 / p95 0.02 / max 34.23px | ✓ |
| 块间距偏差（样式推导 vs DOM） | 参考项 | p50 0 / p95 0 / max 2.09px | ✓ |

**单块高度是准的（p95 = 0.04px），但整篇流的顶部偏移会累积**：6104 个块里 5% 有 1–34px 误差，
累加后整篇 flow top 漂移 p50 640px，逐页顶部偏移因此全灭。页数只差 2 页是因为贪心切片的
每页容量固定，漂移近似线性、被页数"摊平"。

一次全程测量耗时 **1210ms（冷）/ 930ms（热）**，同一份文档的现有 DOM 测量
`remeasureMs ≈ 1480ms`：快约 37%，未达数量级（见文末「性能」）。

## 做了什么

新增独立原型目录 `apps/docs/src/renderer/metrics/`（不被生产代码 import，不接进 remeasurePass）：

- `font-table.ts` — 字体 → `{ascent, descent, lineGap, lineFactor}` 表。`lineFactor` 直接取现有
  字体规则 `resolveFace()`（resolver 度量 vs `line-factors.generated.ts` 仲裁结果），
  ascent/descent 取自 `fonts/stand-in-boxes.json` 的 hhea 盒；未知字体走同一条 stand-in 链，
  因此表与 CSS 永远一致。附带常用字号（12–44px）的自然行高列。
- `text-measure.ts` — `OffscreenCanvas(1,1)` + `measureText`：`measureLine(text, style)`、
  `breakParagraph(text, style, width, …)`、`breakRuns(runs, width, …)`。
  letter-spacing / word-spacing 走 canvas 的 `letterSpacing`/`wordSpacing` 属性；
  断行规则**故意粗暴**：CJK 逐字可断、ASCII 空格可断、整词不可断、`white-space: pre*` 时空格计宽、
  `\n`/`<br>` 硬断；**没有**禁则（标点可在行首）、没有断字、没有两端对齐、没有 shaping、没有 tab stop。
  每行行高取「该行内联盒中最高的 line-height」（Chromium 与 Word 的实际行为）。
- `block-height.ts` — `estimateBlockHeight(style, runs)`：`border+padding + Σ行高`，不读 DOM。
  不建模的块返回 `unsupported`（表格、图片、内联媒体、flex/grid、竖排、文本框、嵌套表格），
  绝不猜数值。
- `block-model.ts` — DOM → 模型：只读 `getComputedStyle`（字体/字号/字距/行高/padding/border/margin/
  text-indent/white-space）与文本；唯一几何输入是列宽 `clientWidth`（属于版面，不属于文本度量）。
  不调用 `getBoundingClientRect` / `Range.getClientRects` 来定高。
- `m2-entry.ts` — `window.__m2 = { run, measureAllBlocks, sliceWithCanvas, probe, fontTableRows }`。
  切片**复用现有纯函数** `computeSectionedSlicesF2`（`pagination-slices.ts`，未改动），
  即「只换测量、不换分页」。

## 怎么验证的（可复现链路）

```bash
# 1) 离线单测（纯逻辑 + 真实 docx 解析，jsdom 无 layout 不能测高度）
npx vitest run apps/docs/tests/m2-metrics.test.ts     # 17 passed

# 2) 真机（推荐，脚本自带构建 app 依赖）
npm run build -w @genoffice/docs                       # out/ 已是最新
node apps/docs/scripts/m2-spike.mjs                    # 起 Electron + CDP，注入 bundle，跑完 kill
# → /tmp/genoffice-perf/m2-spike.json
```

`m2-spike.mjs` 用 esbuild 把 `m2-entry.ts` 打成 IIFE（1.1MB），经 CDP `Runtime.evaluate` 注入
**已跑起来的**编辑器；基准一律取分页器自己的数（`window.__pageDebug.blocks/slices`），
不用静止态 DOM 的 `getBoundingClientRect`——因为分页器测量时 DOM 处于 `measuring-natural`
状态，且 `createMeasureCursor.close()` 会把块间距折进块高：

```
pagerHeight[i] = rect.height[i] + gap[i]     // gap = 下一块 top - (本块 top + 本块高)
```

原型按同一口径计算 `canvasHeight = canvasContent + modelGap`（块间距用 CSS margin 折叠
`max(mb_i, mt_{i+1})` 推导），否则第一页就会差 106px。

注入的编辑器会话里 `indexAligned = true`（我们的行序与 `__pageDebug.blocks` 完全对齐，
6104 行，跳过 page-gap 与零高块）。

## 偏差来自哪几类 block（按量级排序）

1. **中英混排段落 + Word 自动间距（autospace）— 最大单块误差，±21~34px（整一行）**
   `p.doc-ea-strut` / `p`（多行段落）共 34 块少算一整行、4 块多算一行。根因明确：
   Word 的中英文间距在这套 CSS 里由 `.doc-autospace-pad::before { content:' ';
   word-spacing: var(--doc-autospace-gap) }` 交付，`font-size:0` 的伪元素宽度
   （≈0.2em/接缝）纯文本模型看不见；181 字符的段落有十几处 CJK↔Latin 接缝，
   合计 50–80px，正好把 4 行挤成 5 行。含 `doc-autospace-pad` 的块占 0.9%。
2. **`atLeast` / `exact` 行规则：真实行盒比 computed `line-height` 高 1–2px**
   232 块（3.9%），全部是 `-1/-2px`：`doc-lh-fixed`、`doc-ea-strut` 单行段落。
   单项很小，但它是**累积漂移的主项**（232px）。同一批块里 `--doc-lead-top` 一类
   行首补偿在 DOM 里由伪元素撑出，同样不可见。
3. **表格 / 图片 / 内联媒体（完全不建模）— 119 块**（6 表格、56 图片、57 内联媒体）
   这些块沿用 DOM 高，因此**不贡献漂移**，但把「完全不读 DOM」这一目标挡住，
   且切片器拿不到 `tableRows`（跨页只能在行边界切），会改变跨页切点。
4. 其余（`para-1-line` 4260 块 p95=0.02、`para-2-3-lines` 906 块 p95=2.01）已经很准，
   残留是字距/对齐取整级别。

> 一句话：**字号、行高、字距这条主路径已经准到 0.04px；差的是「伪元素交付的间距」
> （autospace / lead）和「非文本块」（表格/图片）。**

## 缩小差距的最小改动建议（按性价比）

1. **把伪元素间距变成样式级可读量**：`readBlockModel` 里对 `.doc-autospace-pad` 统计接缝数，
   按其 `--doc-autospace-gap`（0.125em × `--doc-autospace-pad-le`）把宽度加到前一个 run 上；
   预计消掉 ±31px 那 34 块，并把 `para-2-3-lines` 的 p95 从 2px 压到 0。
2. **给每种 style 记一个「行盒残差」**（+1~2px）：用一次真机 DOM 采样标定后写进 font-table，
   或在 canvas 通过后按 style 校正一次。这是把 232 块 3.9% 的 `-1px` 归零的最小改动，
   也是唯一能让累积漂移下降一个数量级的做法。
3. **加漂移锚点**：canvas 顶部偏移每 N 页（或每遇到一个不建模块）用一次 DOM 读数重置，
   把「整篇 6104 块的累积误差」变成「页内误差」。这是**不解决 1、2 也能达到
   p95 ≤ 2px 页顶偏差**的最便宜手段，且只读一次 DOM，不回到逐块测量。
4. 表格/图片走解析模型（`plan.tableGeom` 的行高）而不是 DOM，否则跨页切点仍与现网不同。

## 性能

同一实例内实测（真机、样本文档、`m2-spike.mjs` 打印）：

| 阶段 | 耗时 |
| --- | --- |
| `measureAllBlocks()` 冷（空缓存） | **1210ms** |
| 同一次运行的第二遍（宽度缓存热） | **930ms** |
| 现有 DOM 测量（`__pageDebug.remeasureMs`，同一实例） | **1480ms** |

只快 ~37%，没到数量级。已实测的瓶颈归因（同一实例内 micro-benchmark）：

| 操作 | 量 | 耗时 |
| --- | --- | --- |
| `getComputedStyle` 于 6323 个块 | 6323 次 | 35ms |
| `getComputedStyle` 于 22164 个文本节点 | 22164 次 | 108ms |
| `measureText` | 100k 次 | 60ms |

样式读取只占 ~143ms，`measureText` 即便 100 万次也只有几百 ms，所以剩下 ~0.6–1s 花在
我们的 JS 自己身上：逐字符建 unit（本文档约 140 万字符）、每行贪心比较、每个块建 model 对象。
真正的优化方向是「按 style 预取一次、按 run 复用 unit 宽度、行内宽度用前缀和」，
而不是再动 canvas——这是下一步最划算的改动。

## 局限（写清楚，不含糊）

- 断行没有禁则/断字/shaping/tab stop/两端对齐；对这份中文文档影响有限，对阿拉伯文、
  印地文、长 URL、含 tab 的段落不可用。
- 不建模：表格、图片、内联媒体、flex/grid、竖排、文本框、嵌套表格、伪元素行盒（见上）。
- 列宽仍取自元素 `clientWidth`（版面量），列宽不应由文本度量推导。
- 离线（jsdom）没有 layout 也没有 `OffscreenCanvas`，只能验证纯逻辑；高度对比必须在真机跑，
  `m2-metrics.test.ts` 里对真实 docx 只验证「每块都有有限且合理的高度」。
- 基准比较口径依赖 `__pageDebug` 的 `blocks[].top/height`（分页器自己的数），
  若该快照结构变化，脚本要同步改。
- **状态敏感**：同一份代码在"settle 之后立刻测"的实例里得到 p95 = 0.04px / 漂移 640px；
  在一个已经存活几分钟、分页器 snapshot 与当前 DOM 不再同步的实例里，同一模型给出
  p95 = 2.01px / 漂移 4195px。所以对比必须在 `m2-spike.mjs` 的 settle 之后做，
  `__pageDebug` 是"某一次 pass"的快照，不能当实时基准用。
- `probe()` 的行号是"上一次测量"的行序（跳过 page-gap 与零高块），不是 `pm.children` 下标。
