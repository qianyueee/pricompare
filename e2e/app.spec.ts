import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import { expect, test } from '@playwright/test'
import {
  FILE_A_PRICES,
  FILE_B_PRICES,
  BATCH_FIRST,
  BATCH_LAST,
  FIXTURE_PNS,
  SHARED_PN,
  makeBatchesMasterFile,
  makeBigMasterFile,
  makeFileA,
  makeFileB,
  makeMasterFile,
} from '../tests/fixtures/buildFixtures'

const TMP = join(dirname(fileURLToPath(import.meta.url)), '.tmp')
// 注意：容器内 Chromium 对非 ASCII 文件名的 setInputFiles 会静默丢文件，固件名保持 ASCII
const KV_PATH = join(TMP, 'KV202608153_0815.xlsx')
const MASTER_PATH = join(TMP, 'KKMaster.xlsx')
const HC_LABELED_PATH = join(TMP, 'HCQuote20260816_TestE.xlsx')
/** 网页并入时 V 列报价单号 = KZ + 今天 + 字母 */
const d = new Date()
const KZ_TODAY = `KZ${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`

test.beforeAll(async () => {
  mkdirSync(TMP, { recursive: true })
  writeFileSync(KV_PATH, Buffer.from(await makeFileA()))
  writeFileSync(MASTER_PATH, Buffer.from(await makeMasterFile()))
  writeFileSync(HC_LABELED_PATH, Buffer.from(await makeFileB({ quoteNo: '询价 20260816 Test E' })))
})

test('汇总载入 → 报价按规则并入 → 单元格编辑 → 原格式导出 → 持久化', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  // 打开即汇总大表（空态提示载入）
  await expect(page.getByTestId('master-table')).toBeVisible()
  await expect(page.getByText('拖到窗口任意位置载入历史数据')).toBeVisible()

  // 载入 KK 汇总表 → 确认弹窗（含文本金额规范提示）→ 2 行数据（预编号空行默认隐藏）
  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await expect(page.getByTestId('master-import-dialog')).toBeVisible()
  await expect(page.getByText('将自动规范 1 个文本格式金额')).toBeVisible()
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.locator('[data-cell="1:9"]')).toHaveText('100') // '￥100.00' 已被规范为数字

  // 拖入 KV 风格报价 → 映射弹窗：供应商猜中 + 合并预览（1 行可填充、8 行新增）
  await page.setInputFiles('[data-testid=file-input]', [KV_PATH])
  const dialog = page.getByTestId('mapping-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('vendor-input')).toHaveValue('SKW')
  await expect(page.getByTestId('merge-preview')).toContainText('更新 1 行 · 新增 8 行')
  await expect(page.getByTestId('merge-preview')).toContainText(`报价单号 ${KZ_TODAY}A`)
  await page.getByTestId('batch-input').fill('20260816 Test')
  await page.getByTestId('confirm-mapping').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByText('已并入 +8/改1')).toBeVisible()
  await expect(page.getByTestId('master-row')).toHaveCount(10)

  // 显示层最新批次在最上（批次内保持原顺序）；数据/导出仍按原表顺序
  const firstRow = page.getByTestId('master-row').first()
  await expect(firstRow).toContainText('20260816 Test')
  await expect(firstRow).toContainText(FIXTURE_PNS[1]!)

  // 合并结果：K=45、W 按列序拼接、H = 两家平均 (56.7 + 45) / 2 = 50.85 向上取整
  await expect(page.locator('[data-cell="0:10"]')).toHaveText('45')
  await expect(page.locator('[data-cell="0:22"]')).toHaveText('22Days/3 weeks+cleaning')
  await expect(page.locator('[data-cell="0:7"]')).toHaveText('51')
  // U 列对客价表格里不显示（只在导出的 Excel 里按公式算）
  await expect(page.locator('[data-cell="0:20"]')).toHaveCount(0)
  await expect(page.locator('th[data-colh="20"]')).toHaveCount(0)
  await expect(page.locator('th[data-colh="19"]')).toHaveCount(1)
  // 新增行落在预编号空行（批次写入 B 列）
  await expect(page.locator('[data-cell="2:3"]')).toHaveText(FIXTURE_PNS[1]!)
  await expect(page.locator('[data-cell="2:1"]')).toHaveText('20260816 Test')

  // 单元格编辑：J 列 56.7 → 60
  await page.locator('[data-cell="0:9"]').click()
  await page.getByTestId('cell-editor').fill('60')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-cell="0:9"]')).toHaveText('60')
  await expect(page.locator('[data-cell="0:7"]')).toHaveText('53') // H 跟着重算：(60 + 45) / 2 = 52.5
  await expect(page.getByText('（有未导出更改）')).toBeVisible()

  // 导出：以原工作簿为底，NEGO 透传、编辑与合并结果写回
  const downloadPromise = page.waitForEvent('download')
  await page.getByTestId('export-master-btn').click()
  const download = await downloadPromise
  const outPath = join(TMP, 'master-out.xlsx')
  await download.saveAs(outPath)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(readFileSync(outPath) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('KK询价汇总')!
  expect(ws.getCell('J2').value).toBe(60)
  expect(ws.getCell('K2').value).toBe(45)
  expect(ws.getCell('H2').value).toBe(53)
  expect(ws.getCell('W2').value).toBe('22Days/3 weeks+cleaning')
  expect(ws.getCell('V2').value).toBe(`${KZ_TODAY}A`) // 凯维的 KV 单号不再进 V
  expect(ws.getCell('D4').value).toBe(FIXTURE_PNS[1]) // 新增行占用预编号行、A 序号保留
  expect(ws.getCell('A4').value).toBe(3)
  expect(ws.getCell('J3').value).toBe(100) // 清洗后的文本金额以数字写回
  expect(wb.getWorksheet('NEGO')!.getCell('B1').value).toBe('Basis For Negotiation')

  // 刷新后汇总持久化（含编辑与并入结果）
  await page.reload()
  await expect(page.getByTestId('master-row')).toHaveCount(10)
  await expect(page.locator('[data-cell="0:9"]')).toHaveText('60')

  // ---- NEGO 比价页（独立页面 + 类 Excel 编号/数量格） ----
  // 点 A 列选中两行（行0：J=60/K=45 qty10；行1：J=100/K=90 qty5）→ Ctrl+B 进入
  await page.locator('[data-cell="0:0"]').click()
  await page.locator('[data-cell="1:0"]').click()
  await expect(page.locator('[data-cell="0:0"]')).toHaveText('✓')
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 行')
  await page.keyboard.press('Control+b')
  const nego = page.getByTestId('nego-page')
  await expect(nego).toBeVisible()
  await expect(nego.getByText('最优总价(¥)')).toBeVisible() // 金额表头带 ¥
  // 选中 2 行带入 + 末尾恒保一空行；数量档先留空（灰字提示总表里有的档），填了数量才比价
  await expect(page.getByTestId('nego-line')).toHaveCount(3)
  await expect(page.getByTestId('nego-qty').nth(0)).toHaveValue('')
  await expect(page.getByTestId('nego-qty').nth(0)).toHaveAttribute('placeholder', '10')
  await expect(page.getByTestId('nego-qty').nth(1)).toHaveValue('')
  await expect(page.getByTestId('nego-qty').nth(1)).toHaveAttribute('placeholder', '5')
  await page.getByTestId('nego-qty').nth(0).fill('10')
  await page.getByTestId('nego-qty').nth(1).fill('5')
  // 最低单价高亮；各家总额与最优组合
  await expect(nego.locator('[data-min="1"]')).toHaveCount(2)
  await expect(page.getByTestId('nego-sum-9')).toContainText('1100') // HC 60×10+100×5
  await expect(page.getByTestId('nego-sum-10')).toContainText('900') // SKW 45×10+90×5
  await expect(page.getByTestId('nego-sum-optimal')).toHaveText('900')

  // 空行编号格直接输入 P/N → 数量格灰字占位显示数量档「10」
  await page.getByTestId('nego-pn').nth(2).fill(FIXTURE_PNS[1]!)
  await expect(page.getByTestId('nego-line')).toHaveCount(4) // 自动补新空行
  await expect(page.getByTestId('nego-qty').nth(2)).toHaveAttribute('placeholder', '10')

  // 填数量 20（不在档上）→ 阶梯取 10 档单价、亮「取10档」徽标，总价按 20 算
  await page.getByTestId('nego-qty').nth(2).fill('20')
  await expect(page.getByTestId('nego-tier-badge')).toHaveText('取10档')
  await expect(page.getByTestId('nego-sum-10')).toContainText('5900') // 900 + 250×20
  await expect(page.getByTestId('nego-sum-9')).toContainText('缺1行') // 该行 HC 无报价
  await expect(page.getByTestId('nego-sum-optimal')).toHaveText('5900')

  // 类 Excel 粘贴：编号+数量两列 TSV 一次铺开两行
  await page.getByTestId('nego-pn').nth(3).focus()
  await page.evaluate(
    ([pnA, pnB]) => {
      const el = document.querySelector('[data-ni="3:pn"]')!
      const dt = new DataTransfer()
      dt.setData('text/plain', `${pnA}\t10\n${pnB}\t10`)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    },
    [FIXTURE_PNS[2]!, FIXTURE_PNS[3]!],
  )
  await expect(page.getByTestId('nego-line')).toHaveCount(6) // 5 行数据 + 1 空行
  await expect(page.getByTestId('nego-pn').nth(4)).toHaveValue(FIXTURE_PNS[3]!)
  await expect(page.getByTestId('nego-qty').nth(3)).toHaveValue('10')
  await expect(page.getByTestId('nego-sum-optimal')).toHaveText('8750') // 5900 + 225×10 + 60×10

  // 复制为表格 → 下拉选「比价表」（剪贴板 TSV，NEGO 布局）
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByTestId('nego-copy-btn').click()
  await expect(page.getByTestId('nego-copy-menu')).toBeVisible()
  await page.getByTestId('nego-copy-nego').click()
  await expect(page.getByTestId('nego-copy-menu')).toBeHidden()
  await expect(page.getByTestId('toast')).toContainText('已复制为表格')
  expect((await page.evaluate(() => navigator.clipboard.readText())).split('\n')[0]).toMatch(/^P\/N\tRev\tDescription/)

  // 复制为表格 → 「总表格式」：每个零件取价的那一行，从 B 列批次起 33 列，按比价页的顺序
  await page.getByTestId('nego-copy-btn').click()
  await page.getByTestId('nego-copy-master').click()
  await expect(page.getByTestId('toast')).toContainText('已复制 5 行（汇总表格式，从 B 列批次起）')
  const mfRows = (await page.evaluate(() => navigator.clipboard.readText())).split('\n').map((l) => l.split('\t'))
  expect(mfRows.map((r) => r.length)).toEqual([33, 33, 33, 33, 33])
  expect(mfRows.map((r) => r[2])).toEqual([FIXTURE_PNS[0], '0900001-000', FIXTURE_PNS[1], FIXTURE_PNS[2], FIXTURE_PNS[3]])
  expect(mfRows[2]![5]).toBe('10') // F 数量：下单 20 个时取价的是 10 档那一行
  expect(mfRows[0]![8]).toBe('60') // J 列 HC 价还在 J

  // 导出表格 → 下拉选「比价表」：NEGO 布局 xlsx（RMB 表头、数量在描述后）
  await page.getByTestId('nego-export-btn').click()
  await expect(page.getByTestId('nego-export-menu')).toBeVisible()
  const negoDlPromise = page.waitForEvent('download')
  await page.getByTestId('nego-export-nego').click()
  const negoDl = await negoDlPromise
  await expect(page.getByTestId('nego-export-menu')).toBeHidden()
  expect(negoDl.suggestedFilename()).toMatch(/^NEGO_\d{8}\.xlsx$/)
  const negoOutPath = join(TMP, 'nego-out.xlsx')
  await negoDl.saveAs(negoOutPath)
  const negoWb = new ExcelJS.Workbook()
  await negoWb.xlsx.load(readFileSync(negoOutPath) as unknown as ArrayBuffer)
  const negoWs = negoWb.getWorksheet('NEGO')!
  expect(negoWs.getCell('C1').value).toBe('Description')
  expect(negoWs.getCell('D1').value).toBe("Q'ty")
  expect(negoWs.getCell('E1').value).toBe('HC Unit (RMB)')

  // 导出表格 → 「总表格式」：每个零件取价的那一行，汇总表的列，只有汇总这一张 sheet
  await page.getByTestId('nego-export-btn').click()
  const masterFmtPromise = page.waitForEvent('download')
  await page.getByTestId('nego-export-master').click()
  const masterFmtPath = join(TMP, 'nego-master-format.xlsx')
  await (await masterFmtPromise).saveAs(masterFmtPath)
  const mfWb = new ExcelJS.Workbook()
  await mfWb.xlsx.load(readFileSync(masterFmtPath) as unknown as ArrayBuffer)
  expect(mfWb.worksheets.map((w) => w.name)).toEqual(['KK询价汇总'])
  const mfWs = mfWb.getWorksheet('KK询价汇总')!
  expect(mfWs.getCell('D1').value).toBe('P/N')
  expect([2, 3, 4, 5, 6].map((r) => mfWs.getCell(`D${r}`).value)).toEqual([
    FIXTURE_PNS[0],
    '0900001-000',
    FIXTURE_PNS[1],
    FIXTURE_PNS[2],
    FIXTURE_PNS[3],
  ])
  expect(mfWs.getCell('G4').value).toBe(10) // 下单 20 个时取价的是 10 档那一行
  expect(mfWs.getCell('J2').value).toBe(60)
  expect(mfWs.getCell('D7').value).toBeNull()

  // 下拉开着时 Esc 只收起下拉；再按 Esc 返回汇总，汇总里选中的行还在
  await page.getByTestId('nego-export-btn').click()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('nego-export-menu')).toBeHidden()
  await expect(nego).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(nego).toBeHidden()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 行')
  // 汇总页 Esc：取消全部选中
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('selected-count')).toHaveCount(0)
  await expect(page.locator('[data-cell="0:0"]')).not.toHaveText('✓')
  // 再次 Ctrl+B 内容仍在（页面工作区不清空）
  await page.keyboard.press('Control+b')
  await expect(nego).toBeVisible()
  await expect(page.getByTestId('nego-line')).toHaveCount(6)

  // 同零件号自动合并：粘贴一列里含已存在的 PNS[2] → 重复丢弃，只新增 PNS[4]
  await page.getByTestId('nego-pn').nth(5).focus()
  await page.evaluate(
    ([dup, fresh]) => {
      const el = document.querySelector('[data-ni="5:pn"]')!
      const dt = new DataTransfer()
      dt.setData('text/plain', `${dup}\n${fresh}`)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    },
    [FIXTURE_PNS[2]!, FIXTURE_PNS[4]!],
  )
  await expect(page.getByTestId('nego-line')).toHaveCount(7) // 6 行数据 + 1 空行
  await expect(page.getByTestId('nego-pn').nth(5)).toHaveValue(FIXTURE_PNS[4]!)

  // 点进数量格：下方列出总表里该件的数量档（第 6 行 PNS[4] 只有 10 档），没填时提示 Tab 取最小
  await page.getByTestId('nego-qty').nth(5).focus()
  const pop = page.getByTestId('nego-qty-pop')
  await expect(pop).toBeVisible()
  await expect(pop).toContainText('不填直接 Tab 取最小 10')
  await expect(pop.getByTestId('nego-qty-opt')).toHaveText(['10'])
  // 点选数量档 → 填入、格子不失焦、该档标为取价档
  await pop.getByTestId('nego-qty-opt').first().click()
  await expect(page.getByTestId('nego-qty').nth(5)).toHaveValue('10')
  await expect(page.getByTestId('nego-qty').nth(5)).toBeFocused()
  await expect(pop.getByTestId('nego-qty-opt').first()).toHaveAttribute('data-used', '1')
  // ↑↓ 切换数量档：清空后按 ↓ 取最小档
  await page.getByTestId('nego-qty').nth(5).fill('')
  await page.keyboard.press('ArrowDown')
  await expect(page.getByTestId('nego-qty').nth(5)).toHaveValue('10')
  await page.getByTestId('nego-qty').nth(5).fill('')
  await page.getByTestId('nego-qty').nth(4).click() // 鼠标点到别格：浮层跟着换行
  await expect(pop).toHaveCount(1)

  // 数量 Tab 继承：第 5 行数量 10 → Tab → 第 6 行（PNS[4] 有 10 档）自动填 10 并聚焦
  await page.getByTestId('nego-qty').nth(4).focus()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('nego-qty').nth(5)).toHaveValue('10')
  await expect(page.getByTestId('nego-qty').nth(5)).toBeFocused()
  // 没有该档则留空：第 6 行改成 7 → Tab 到末尾空行的编号格 → 输入 PNS[5]（只有 10 档）
  await page.getByTestId('nego-qty').nth(5).fill('7')
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('nego-pn').nth(6)).toBeFocused()
  await page.getByTestId('nego-pn').nth(6).fill(FIXTURE_PNS[5]!)
  await expect(page.getByTestId('nego-line')).toHaveCount(8)
  await page.getByTestId('nego-qty').nth(5).focus()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('nego-qty').nth(6)).toBeFocused()
  await expect(page.getByTestId('nego-qty').nth(6)).toHaveValue('') // 7 不在档上 → 不填
  await page.keyboard.press('Tab') // 没填直接 Tab → 取该件最小档 10，再跳下一行（末尾空行 → 编号格）
  await expect(page.getByTestId('nego-qty').nth(6)).toHaveValue('10')
  await expect(page.getByTestId('nego-pn').nth(7)).toBeFocused()

  // 手输重复零件号：末尾空行输入已存在的 PNS[4] 回车 → 合并提示、行数不变
  await page.getByTestId('nego-pn').nth(7).fill(FIXTURE_PNS[4]!)
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('toast')).toContainText('已合并为一行')
  await expect(page.getByTestId('nego-line')).toHaveCount(8)

  // 编号列、数量列分两次贴：编号重复的合并并提示，数量按原来的位置对，中间的空格不让后面的错位
  const pasteAt = (cell: string, text: string) =>
    page.locator(`[data-ni="${cell}"]`).evaluate((el, t) => {
      const dt = new DataTransfer()
      dt.setData('text/plain', t)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, text)
  await page.getByTestId('nego-clear-btn').click()
  await pasteAt('0:pn', `${FIXTURE_PNS[0]}\r\n${FIXTURE_PNS[1]}\r\n${FIXTURE_PNS[0]}\r\n${FIXTURE_PNS[2]}\r\n`)
  await expect(page.getByTestId('toast')).toContainText('有 1 个零件号重复')
  await expect(page.getByTestId('nego-line')).toHaveCount(4) // 3 行数据 + 1 空行
  await pasteAt('0:qty', '3\r\n\r\n8\r\n4\r\n')
  await expect(page.getByTestId('toast')).toContainText('用 3，没用 8')
  for (const [i, qty] of ['3', '', '4'].entries()) await expect(page.getByTestId('nego-qty').nth(i)).toHaveValue(qty)

  await page.getByTestId('nego-back-btn').click()
  await expect(nego).toBeHidden()
})

test('同一批不同供应商报价：第二家自动识别批次并落到同一行', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)

  // 同时拖入：HC 风格（Quote No.=「询价 20260816 Test E」）+ KV 风格（只有真单号，无批次信息）
  await page.setInputFiles('[data-testid=file-input]', [HC_LABELED_PATH, KV_PATH])

  // 弹窗 1（HC）：批次自动取自「询价」标签；R2 的 J 已有旧价 → 9 行全新增
  const dialog = page.getByTestId('mapping-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('vendor-input')).toHaveValue('HC')
  await expect(page.getByTestId('batch-input')).toHaveValue('20260816 Test E')
  await expect(page.getByTestId('merge-preview')).toContainText('更新 0 行 · 新增 9 行')
  await page.getByTestId('confirm-mapping').click()

  // 弹窗 2（KV）：无自带标签 → 按 (P/N,数量) 与总表匹配，自动识别为同一批
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('vendor-input')).toHaveValue('SKW')
  await expect(page.getByTestId('batch-input')).toHaveValue('20260816 Test E')
  await expect(page.getByTestId('batch-suggestion')).toContainText('已识别为同一批')
  await expect(page.getByTestId('batch-suggestion')).toContainText('9/9')
  await expect(page.getByTestId('merge-preview')).toContainText('更新 9 行 · 新增 0 行')
  await page.getByTestId('confirm-mapping').click()
  await expect(dialog).toBeHidden()

  // 两家价落在同一行（HC 新建的 PN0 行：J=56.7、K=45），批次同名；只多出一个批次
  await expect(page.getByTestId('master-row')).toHaveCount(11)
  await expect(page.locator('[data-cell="2:3"]')).toHaveText(FIXTURE_PNS[0]!)
  await expect(page.locator('[data-cell="2:9"]')).toHaveText(String(FILE_B_PRICES[0]))
  await expect(page.locator('[data-cell="2:10"]')).toHaveText(String(FILE_A_PRICES[0]))
  await expect(page.locator('[data-cell="2:1"]')).toHaveText('20260816 Test E')
  await expect(page.getByTestId('batch-filter').locator('option')).toHaveCount(3) // 全部 + Old + Test E
})

test('HC 阶梯省略行：第二数量档自动继承零件号并入', async ({ page }) => {
  const LADDER_PATH = join(TMP, 'HCQuote20260817_TedLadder.xlsx')
  writeFileSync(LADDER_PATH, Buffer.from(await makeFileB({ quoteNo: '询价 20260817 Ted', ladder: true })))
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)

  // 拖入阶梯省略行版 HC 报价：18 行全识别（9 零件 × 2 档），弹窗提示继承
  await page.setInputFiles('[data-testid=file-input]', [LADDER_PATH])
  const dialog = page.getByTestId('mapping-dialog')
  await expect(dialog).toBeVisible()
  await expect(page.getByTestId('batch-input')).toHaveValue('20260817 Ted')
  await expect(dialog.getByText(/省略零件号/)).toBeVisible()
  await expect(page.getByTestId('merge-preview')).toContainText('更新 0 行 · 新增 18 行')
  await page.getByTestId('confirm-mapping').click()
  await expect(dialog).toBeHidden()
  await expect(page.getByTestId('master-row')).toHaveCount(20)

  // 省略行档位落为独立行：PN1 × 20 → J=255（340×0.75），零件号继承
  await expect(page.locator('[data-cell="5:3"]')).toHaveText(FIXTURE_PNS[1]!)
  await expect(page.locator('[data-cell="5:6"]')).toHaveText('20')
  await expect(page.locator('[data-cell="5:9"]')).toHaveText('255')

  // 比价页「显示所有数量档」：PN1 有 10、20 两档；先按下单 20 个比价（HC 只取 20 档 255）
  await page.keyboard.press('Control+b')
  const nego = page.getByTestId('nego-page')
  await expect(nego).toBeVisible()
  await page.getByTestId('nego-pn').first().fill(FIXTURE_PNS[1]!)
  await page.getByTestId('nego-qty').first().fill('20')
  await expect(page.getByTestId('nego-sum-9')).toHaveText('5100') // 255×20
  // 勾选 → 每档一行（数量格换成档的数量），总价按各档数量算，合计为各档相加
  await page.getByTestId('nego-allqty').check()
  await expect(page.getByTestId('nego-tier-qty')).toHaveText(['10', '20'])
  await expect(page.getByTestId('nego-qty')).toHaveCount(0)
  await expect(page.getByTestId('nego-line')).toHaveCount(2) // 1 个零件 + 末尾空行
  await expect(page.getByTestId('nego-tier-row')).toHaveCount(1)
  await expect(page.getByTestId('nego-sum-9')).toHaveText('8500') // 340×10 + 255×20
  await expect(nego).toContainText('1 个零件 · 2 个数量档')
  // 末尾空行照常输入编号 → 也按档展开
  await page.getByTestId('nego-pn').nth(1).fill(FIXTURE_PNS[2]!)
  await expect(page.getByTestId('nego-tier-qty')).toHaveText(['10', '20', '10', '20'])
  await expect(page.getByTestId('nego-sum-9')).toHaveText('8925') // 8500 + 17×10 + 12.75×20
  // 总表格式复制：各档的那一行都带上（按比价页顺序）
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByTestId('nego-copy-btn').click()
  await page.getByTestId('nego-copy-master').click()
  await expect(page.getByTestId('toast')).toContainText('已复制 4 行')
  const tierRows = (await page.evaluate(() => navigator.clipboard.readText())).split('\n').map((l) => l.split('\t'))
  expect(tierRows.map((r) => [r[2], r[5]])).toEqual([
    [FIXTURE_PNS[1], '10'],
    [FIXTURE_PNS[1], '20'],
    [FIXTURE_PNS[2], '10'],
    [FIXTURE_PNS[2], '20'],
  ])
  // 取消勾选：回到按填的数量比价，填过的 20 还在
  await page.getByTestId('nego-allqty').uncheck()
  await expect(page.getByTestId('nego-tier-row')).toHaveCount(0)
  await expect(page.getByTestId('nego-qty').first()).toHaveValue('20')
  await expect(page.getByTestId('nego-sum-9')).toHaveText('5100')
})

test('汇总页选区：拖选行/列/格区，复制、清空、删除行与一步撤销', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)

  // 行拖选：A 格按住拖到下一行 → 已选 2 行 → Ctrl+C 复制整行 TSV
  await page.locator('[data-cell="0:0"]').hover()
  await page.mouse.down()
  await page.locator('[data-cell="1:0"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 行')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 2 行（从 B 列批次起）')
  // 从 B 列批次起 33 列（A 列序号不带）；U 列对客价按 H 现算：H 90 → 60，H 空着的行留空
  const rowsCopied = (await page.evaluate(() => navigator.clipboard.readText())).split('\n').map((l) => l.split('\t'))
  expect(rowsCopied.map((r) => r.length)).toEqual([33, 33])
  expect(rowsCopied.map((r) => r[0])).toEqual(['20260801 Old', '20260801 Old'])
  expect(rowsCopied.map((r) => r[2])).toEqual([FIXTURE_PNS[0], '0900001-000']) // D P/N
  expect(rowsCopied.map((r) => r[19])).toEqual(['', '60']) // U Quote (EA)
  expect(rowsCopied.map((r) => r[21])).toEqual(['22Days', '']) // W 交期
  // 剪贴板里还有带汇总表格式的 HTML：第一行浅蓝、第二行白，U 列是 $ 格式
  const copiedHtml = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read()
    return await (await item!.getType('text/html')).text()
  })
  const trs = [...copiedHtml.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => m[1]!)
  expect(trs).toHaveLength(2)
  expect(trs[0]).toContain('background:#D9E1F2')
  expect(trs[1]).toContain('background:#FFFFFF')
  expect(trs[1]).toContain("mso-number-format:'\\0022$\\0022\\#\\,\\#\\#0\\.00'\" bgcolor=\"#FFFFFF\" align=\"center\" valign=\"middle\">60</td>")

  // 导出所选：只有这 2 行，列和样式同汇总表，只有汇总这一张 sheet（NEGO 不带）
  const selDl = page.waitForEvent('download')
  await page.getByTestId('export-selected-btn').click()
  const selPath = join(TMP, 'selected-rows.xlsx')
  await (await selDl).saveAs(selPath)
  await expect(page.getByTestId('toast')).toContainText('已导出 2 行')
  const selWb = new ExcelJS.Workbook()
  await selWb.xlsx.load(readFileSync(selPath) as unknown as ArrayBuffer)
  expect(selWb.worksheets.map((w) => w.name)).toEqual(['KK询价汇总'])
  const selWs = selWb.getWorksheet('KK询价汇总')!
  expect(selWs.getCell('D2').value).toBe(FIXTURE_PNS[0])
  expect(selWs.getCell('D3').value).toBe('0900001-000')
  expect(selWs.getCell('J3').value).toBe(100)
  // U 列 Quote (EA) 是美元报价公式：H 90 ÷ 6.7 × 4.2（没写清洗等级）= 56.4 → 60；H 空着的行公式照写、结果为空
  expect(selWs.getCell('U3').value).toMatchObject({ result: 60 })
  expect((selWs.getCell('U3').value as { formula: string }).formula).toContain('H3/6.7*4.2')
  expect((selWs.getCell('U2').value as { formula: string }).formula).toContain('H2/6.7*4.2')
  expect(selWs.getCell('A4').value).toBeNull() // 预编号空行不带
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 行') // 导出后选中不变

  // Esc 取消全部选中
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('selected-count')).toHaveCount(0)

  // 列拖选：表头 J 按住拖到 K → 已选 2 列 → Delete 清空可见行 → Ctrl+Z 撤销
  await page.locator('th[data-colh="9"]').hover()
  await page.mouse.down()
  await page.locator('th[data-colh="10"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 列')
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-cell="0:9"]')).toHaveText('')
  await expect(page.locator('[data-cell="1:10"]')).toHaveText('')
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-cell="0:9"]')).toHaveText('56.7')
  await expect(page.locator('[data-cell="1:10"]')).toHaveText('90')

  // 格区拖选：J2 按住拖到 K3 → 已选 2×2 格 → Delete 清空 → Ctrl+Z 撤销
  await page.locator('[data-cell="0:9"]').hover()
  await page.mouse.down()
  await page.locator('[data-cell="1:10"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2×2 格')
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-cell="1:9"]')).toHaveText('')
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-cell="1:9"]')).toHaveText('100')

  // 回归：单击格仍进入编辑；编辑中按 Esc 只取消编辑
  await page.locator('[data-cell="0:9"]').click()
  await expect(page.getByTestId('cell-editor')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('cell-editor')).toHaveCount(0)

  // 删除行：单击 A 选 1 行 → 「删除行」→ 行数-1、后行上移、A 重排 → Ctrl+Z 恢复
  await page.locator('[data-cell="0:0"]').click()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 1 行')
  await page.getByTestId('delete-rows-btn').click()
  await expect(page.getByTestId('master-row')).toHaveCount(1)
  await expect(page.locator('[data-cell="0:3"]')).toHaveText('0900001-000')
  await expect(page.locator('[data-cell="0:0"]')).toHaveText('1')
  await page.keyboard.press('Control+z')
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.locator('[data-cell="0:3"]')).toHaveText(FIXTURE_PNS[0]!)
})

test('并入智能化：重复拖入跳过、修订版原位更新', async ({ page }) => {
  const REVISED_PATH = join(TMP, 'HCQuote20260816_TestE_rev.xlsx')
  writeFileSync(REVISED_PATH, Buffer.from(await makeFileB({ quoteNo: '询价 20260816 Test E', priceFactor: 2 })))

  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)

  // 第一次并入：批次取自带标签；底表 PNS[0]×10 的 J 已被老批次占用 → 9 行全新增（含跨批次重询提醒）
  await page.setInputFiles('[data-testid=file-input]', [HC_LABELED_PATH])
  await expect(page.getByTestId('batch-input')).toHaveValue('20260816 Test E')
  await expect(page.getByTestId('merge-warnings')).toContainText('重询')
  await page.getByTestId('confirm-mapping').click()
  await expect(page.getByTestId('master-row')).toHaveCount(11)

  // 重复拖入同一份 → 预览全部「跳过（已在表内）」→ 确认后行数不变
  await page.setInputFiles('[data-testid=file-input]', [HC_LABELED_PATH])
  await expect(page.getByTestId('merge-preview')).toContainText('跳过 9 行（已在表内）')
  await expect(page.getByTestId('merge-preview')).toContainText('更新 0 行 · 新增 0 行')
  await page.getByTestId('confirm-mapping').click()
  await expect(page.getByTestId('toast')).toContainText('跳过 9 行')
  await expect(page.getByTestId('master-row')).toHaveCount(11)

  // 拖入修订版（同批次、价格×2）→ 预览「修订 9 行」+ 修订提醒 → 原位更新，不加行
  await page.setInputFiles('[data-testid=file-input]', [REVISED_PATH])
  await expect(page.getByTestId('merge-preview')).toContainText('修订 9 行')
  await expect(page.getByTestId('merge-warnings')).toContainText('识别为同批次修订报价')
  await page.getByTestId('confirm-mapping').click()
  await expect(page.getByTestId('toast')).toContainText('修订 9 行')
  await expect(page.getByTestId('master-row')).toHaveCount(11)
  // Test E 批次的 FIXTURE_PNS[0]×10 占了首个预编号空行（文件行下标 2）：J 价 56.7 → 113.4；
  // 老批次同件行（文件行下标 0）不受影响
  await expect(page.locator('[data-cell="2:9"]')).toHaveText('113.4')
  await expect(page.locator('[data-cell="0:9"]')).toHaveText('56.7')
})

test('大表只画看得见的行：滚动、编辑中滚走照样保存、跨屏拖选、再拖接着加选、筛选后回到顶部', async ({ page }) => {
  const BIG_PATH = join(TMP, 'KKMasterBig.xlsx')
  writeFileSync(BIG_PATH, Buffer.from(await makeBigMasterFile(400)))
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [BIG_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByText('显示 400 行')).toBeVisible()

  // 只画开头几十行，其余用等高空行占位，滚动条照样是 400 行那么长
  const rendered = await page.getByTestId('master-row').count()
  expect(rendered).toBeGreaterThan(20)
  expect(rendered).toBeLessThan(120)
  const scroller = page.getByTestId('master-table').locator('xpath=..')
  expect(await scroller.evaluate((el) => el.scrollHeight)).toBeGreaterThan(400 * 21)
  const colB = () => page.locator('th[data-colh="1"]').evaluate((el) => el.getBoundingClientRect().width)
  const colBTop = await colB()

  // 编辑中把这一行滚出屏幕：改的内容照样保存
  await page.locator('[data-cell="3:5"]').click()
  await page.getByTestId('cell-editor').fill('EDITED WHILE SCROLLING')
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await expect(page.locator('[data-cell="399:3"]')).toHaveText('1000399-000')
  await expect(page.locator('[data-cell="3:5"]')).toHaveCount(0)
  expect(await colB()).toBe(colBTop) // 列宽不随滚动变
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(page.locator('[data-cell="3:5"]')).toHaveText('EDITED WHILE SCROLLING')
  await expect(page.getByTestId('cell-editor')).toHaveCount(0)

  // 跨屏拖选行：A 列第 3 行按下，滚到第 301 行再松开 → 299 行
  await page.locator('[data-cell="2:0"]').hover()
  await page.mouse.down()
  await scroller.evaluate((el) => {
    el.scrollTop = 290 * 21
  })
  await page.locator('[data-cell="300:0"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 299 行')
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 299 行')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('selected-count')).toHaveCount(0)

  // 再拖一段接着加选，不取消前面选的：先拖第 3–6 行，再拖第 11–15 行又退回到第 13 行 → 4 + 3 = 7 行
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  const dragA = async (from: number, ...to: number[]) => {
    await page.locator(`[data-cell="${from}:0"]`).hover()
    await page.mouse.down()
    for (const t of to) await page.locator(`[data-cell="${t}:0"]`).hover()
    await page.mouse.up()
  }
  await dragA(2, 5)
  await expect(page.getByTestId('selected-count')).toHaveText('已选 4 行')
  await dragA(10, 14, 12)
  await expect(page.getByTestId('selected-count')).toHaveText('已选 7 行')
  for (const r of [2, 5, 10, 12]) await expect(page.locator(`[data-cell="${r}:0"]`)).toHaveText('✓')
  for (const r of [6, 9, 13]) await expect(page.locator(`[data-cell="${r}:0"]`)).toHaveText(String(r + 1))
  // 单击已选的行照旧是取消这一行
  await page.locator('[data-cell="12:0"]').click()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 6 行')
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 6 行')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('selected-count')).toHaveCount(0)

  // 表头拖选列同样接着加选：D–F 再加 H–I → 5 列
  const dragHeader = async (from: number, to: number) => {
    await page.locator(`th[data-colh="${from}"]`).hover()
    await page.mouse.down()
    await page.locator(`th[data-colh="${to}"]`).hover()
    await page.mouse.up()
  }
  await dragHeader(3, 5)
  await expect(page.getByTestId('selected-count')).toHaveText('已选 3 列')
  await dragHeader(7, 8)
  await expect(page.getByTestId('selected-count')).toHaveText('已选 5 列')
  await page.keyboard.press('Escape')

  // 在某一列里拖着框格子也一样接着加：D 列框第 3–5 行，再框第 9–10 行 → 复制出来上下接成一列 5 个零件号
  const dragCells = async (from: string, to: string) => {
    await page.locator(`[data-cell="${from}"]`).hover()
    await page.mouse.down()
    await page.locator(`[data-cell="${to}"]`).hover()
    await page.mouse.up()
  }
  await dragCells('2:3', '4:3')
  await expect(page.getByTestId('selected-count')).toHaveText('已选 3×1 格')
  await dragCells('8:3', '9:3')
  await expect(page.getByTestId('selected-count')).toHaveText('已选 2 块格区')
  await expect(page.locator('[data-cell="3:3"]')).toHaveClass(/inset/) // 第一块还在
  await expect(page.locator('[data-cell="9:3"]')).toHaveClass(/inset/)
  await expect(page.locator('[data-cell="6:3"]')).not.toHaveClass(/inset/)
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 2 块格区（5 行）')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    ['1000002-000', '1000003-000', '1000004-000', '1000008-000', '1000009-000'].join('\n'),
  )
  // 再框一块别的列（J 列第 2 行）：列取并集（D、J 两列，和表头选列一样中间不补），不在框里的格子留空
  // （单击格子是编辑，只框一格要拖出去再拖回来）
  await page.locator('[data-cell="1:9"]').hover()
  await page.mouse.down()
  await page.locator('[data-cell="1:8"]').hover()
  await page.locator('[data-cell="1:9"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 3 块格区')
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 3 块格区（6 行）')
  const blocks = (await page.evaluate(() => navigator.clipboard.readText())).split('\n')
  expect(blocks[0]).toBe('\t101') // 第 2 行只框了 J 列
  expect(blocks[1]).toBe('1000002-000\t')
  // Delete 清空所有框住的格子，Ctrl+Z 一步撤销
  await page.keyboard.press('Delete')
  await expect(page.locator('[data-cell="9:3"]')).toHaveText('')
  await expect(page.locator('[data-cell="1:9"]')).toHaveText('')
  await expect(page.locator('[data-cell="5:3"]')).toHaveText('1000005-000')
  await page.keyboard.press('Control+z')
  await expect(page.locator('[data-cell="2:3"]')).toHaveText('1000002-000')
  await expect(page.locator('[data-cell="1:9"]')).toHaveText('101')
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('selected-count')).toHaveCount(0)

  // 滚在表尾时搜索：只剩 1 行，照样画出来；清空搜索后从顶部重新画
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.getByTestId('search-input').fill('1000005-000')
  await expect(page.getByTestId('master-row')).toHaveCount(1)
  await expect(page.locator('[data-cell="5:3"]')).toHaveText('1000005-000')
  await page.getByTestId('search-input').fill('')
  await expect(page.getByText('显示 400 行')).toBeVisible()
  await expect(page.locator('[data-cell="0:3"]')).toHaveText('1000000-000')
})

test('搜索后双击批次显示整批、返回搜索；格子里的字可选中复制，拖出格子仍是框格区', async ({ page }) => {
  const BATCHES_PATH = join(TMP, 'KKMasterBatches.xlsx')
  writeFileSync(BATCHES_PATH, Buffer.from(await makeBatchesMasterFile()))
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [BATCHES_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByText('显示 278 行')).toBeVisible()

  // 搜零件号：最新一批和最早一批各一行
  await page.getByTestId('search-input').fill(SHARED_PN)
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  // 双击最早那一批的批次格（不在下拉列出的最近 60 批里）→ 搜索清空，只看这一批 150 行；
  // 刚才搜到的那一行标黄、滚到眼前，双击不进编辑
  await page.locator('[data-cell="120:1"]').dblclick()
  await expect(page.getByTestId('search-input')).toHaveValue('')
  await expect(page.getByTestId('batch-filter')).toHaveValue(BATCH_FIRST)
  await expect(page.getByText('显示 150 行')).toBeVisible()
  await expect(page.getByTestId('batch-jump')).toContainText(`整批 ${BATCH_FIRST}`)
  await expect(page.getByTestId('batch-jump-back')).toHaveText(`← 返回搜索「${SHARED_PN}」`)
  await expect(page.locator('[data-cell="120:3"]')).toBeInViewport()
  await expect(page.locator('tr[data-marked]')).toHaveCount(1)
  await expect(page.locator('tr[data-marked] [data-cell="120:3"]')).toHaveText(SHARED_PN)
  await page.waitForTimeout(500)
  await expect(page.getByTestId('cell-editor')).toHaveCount(0)
  // 「← 返回搜索」：回到刚才搜到的两行
  await page.getByTestId('batch-jump-back').click()
  await expect(page.getByTestId('search-input')).toHaveValue(SHARED_PN)
  await expect(page.getByTestId('batch-filter')).toHaveValue('')
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.getByTestId('batch-jump')).toHaveCount(0)
  // 最新那一批：双击后这一批 2 行；手动改了批次下拉就不算整批了，标黄和返回一起取消
  await page.locator('[data-cell="276:1"]').dblclick()
  await expect(page.getByTestId('batch-filter')).toHaveValue(BATCH_LAST)
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.locator('[data-cell="277:3"]')).toHaveText('3000641-000')
  await page.getByTestId('batch-filter').selectOption('')
  await expect(page.getByTestId('batch-jump')).toHaveCount(0)
  await expect(page.locator('tr[data-marked]')).toHaveCount(0)
  await expect(page.getByText('显示 278 行')).toBeVisible()

  // 双击进整批后直接输入新的搜索：照样全表搜，批次自动回到「全部批次」（不用先手动切回）
  await page.getByTestId('search-input').fill(SHARED_PN)
  await page.locator('[data-cell="276:1"]').dblclick()
  await expect(page.getByTestId('batch-filter')).toHaveValue(BATCH_LAST)
  await page.getByTestId('search-input').fill('2000005')
  await expect(page.getByTestId('batch-filter')).toHaveValue('')
  await expect(page.getByTestId('batch-jump')).toHaveCount(0)
  await expect(page.getByTestId('master-row')).toHaveCount(1)
  await expect(page.locator('[data-cell="5:3"]')).toHaveText('2000005-000') // 最早那一批里的，不在刚才的整批里
  // 自己在下拉里选的批次照旧：搜索只在这一批里
  await page.getByTestId('batch-filter').selectOption(BATCH_LAST)
  await expect(page.getByTestId('search-input')).toHaveValue('2000005')
  await expect(page.getByTestId('master-row')).toHaveCount(0)
  await page.getByTestId('search-input').fill('3000641')
  await expect(page.getByTestId('batch-filter')).toHaveValue(BATCH_LAST)
  await expect(page.getByTestId('master-row')).toHaveCount(1)
  await page.getByTestId('batch-filter').selectOption('')
  await page.getByTestId('search-input').fill('')
  await expect(page.getByText('显示 278 行')).toBeVisible()

  // 单击批次格照样编辑（稍等一下才出编辑框）
  await page.locator('[data-cell="277:1"]').click()
  await expect(page.getByTestId('cell-editor')).toHaveValue(BATCH_LAST)
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('cell-editor')).toHaveCount(0)

  // 在一个格子里按住拖选一段文字：不进编辑、不框格区，Ctrl+C 复制的就是这段文字
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  const DESC = 'PLATE, BATCH 64 ROW 2'
  const box = (await page.locator('[data-cell="277:5"]').boundingBox())!
  const y = box.y + box.height / 2
  await page.mouse.move(box.x + 3, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 5 })
  await page.mouse.up()
  const picked = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(picked.length).toBeGreaterThan(3)
  expect(DESC.startsWith(picked)).toBe(true)
  await page.waitForTimeout(100)
  await expect(page.getByTestId('cell-editor')).toHaveCount(0)
  await expect(page.getByTestId('selected-count')).toHaveCount(0)
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText(`已复制文字「${picked.trim()}」`)
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(picked)

  // 从格子里拖出去到旁边一格：是框格区，选到一半的文字清掉，Ctrl+C 复制格区
  await page.mouse.move(box.x + 3, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 3 })
  await page.locator('[data-cell="277:6"]').hover()
  await page.mouse.up()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 1×2 格')
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 1×2 格')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${DESC}\t1`)

  // 有选区时在格子里再选文字：Ctrl+C 复制选中的文字；之后点 A 列选行，Ctrl+C 又是复制整行
  await page.mouse.move(box.x + 3, y)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.4, y, { steps: 5 })
  await page.mouse.up()
  const picked2 = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(picked2.length).toBeGreaterThan(3)
  await page.keyboard.press('Control+c')
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(picked2)
  await page.keyboard.press('Escape')
  await page.locator('[data-cell="277:0"]').click()
  await expect(page.getByTestId('selected-count')).toHaveText('已选 1 行')
  expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 1 行')
  await expect
    .poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).split('\t').slice(0, 3))
    .toEqual([BATCH_LAST, '2', '3000641-000'])
})

test('批次下拉的 Consolidated：只看表里的零件（批次写 PO 号），后面跟着各批的询价；双击 PO 批次看这张 PO', async ({ page }) => {
  const CONS = 'Consolidated PO20261128KK'
  const { KK_HEADERS } = await import('../src/engine/export/kkLayout')
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('KK询价汇总')
  ws.getRow(1).values = [...KK_HEADERS]
  // [批次, Item, P/N, 描述, 数量, HC, SKW, AE 来源]
  const data: [string, number, string | null, string, number, number | null, number | null, string | null][] = [
    ['20261101 Alpha', 1, '1000001-000', 'BRACKET, ALPHA', 5, 100, null, null], // 0
    ['20261101 Alpha', 2, '1000002-000', 'PLATE, ALPHA', 5, 200, null, null], // 1 不在 Consolidated 表里
    ['20261110 Beta', 1, '1000001-000_AB', 'BRACKET, BETA', 10, 90, null, null], // 2 料号带版本后缀
    ['20261110 Beta', 2, '1000003-000', 'COVER, BETA', 1, 50, null, null], // 3
    ['22566837', 10, '1000001-000', 'BRACKET, PO', 20, null, 480, CONS], // 4
    ['22566837', 20, '1000009-000', 'HOUSING, PO', 1, null, 250, CONS], // 5 别的批次没询过
    ['22565340', 10, null, 'JIG, STOPPER', 2, null, null, CONS], // 6 没有 P/N
  ]
  data.forEach(([batch, item, pn, desc, qty, hc, skw, src], i) => {
    const r = ws.getRow(2 + i)
    r.getCell(1).value = i + 1
    r.getCell(2).value = batch
    r.getCell(3).value = item
    if (pn) r.getCell(4).value = pn
    r.getCell(6).value = desc
    r.getCell(7).value = qty
    if (hc !== null) r.getCell(10).value = hc
    if (skw !== null) r.getCell(11).value = skw
    if (src) r.getCell(31).value = src
  })
  const path = join(TMP, 'KKMasterCons.xlsx')
  writeFileSync(path, Buffer.from(await wb.xlsx.writeBuffer()))
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [path])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByText('显示 7 行')).toBeVisible()

  // 下拉：全部批次下面先是 Consolidated 视图，PO 号批次照常列在普通批次里
  const filter = page.getByTestId('batch-filter')
  await expect(filter.locator('option')).toHaveText([
    '全部批次',
    `${CONS}（零件 + 询价）`,
    '22565340',
    '22566837',
    '20261110 Beta',
    '20261101 Alpha',
  ])
  await filter.selectOption(`cons:${CONS}`)
  const order = async () =>
    page.getByTestId('master-row').evaluateAll((trs) => trs.map((tr) => tr.querySelector('[data-cell$=":3"]')?.getAttribute('data-cell')))
  await expect.poll(order).toEqual(['4:3', '2:3', '0:3', '5:3', '6:3'])
  await expect(page.getByTestId('cons-summary')).toContainText('3 个零件，1 个有询价')
  await expect(page.locator('tr[data-marked]')).toHaveCount(3) // Consolidated 表自己的行标黄
  await expect(page.locator('[data-cell="4:10"]')).toHaveText('480')
  // 询价行的批次列也显示这个零件的 PO 号；原来的询价批次在鼠标提示里
  await expect(page.locator('[data-cell="2:1"]')).toHaveText('22566837')
  await expect(page.locator('[data-cell="0:1"]')).toHaveText('22566837')
  await expect(page.locator('[data-cell="2:1"]')).toHaveAttribute('title', /询价批次 20261110 Beta/)

  // 视图里搜索：只在表里的零件里搜；搜 PO 号也带出它下面的询价行
  await page.getByTestId('search-input').fill('22566837')
  await expect.poll(order).toEqual(['4:3', '2:3', '0:3', '5:3'])
  await page.getByTestId('search-input').fill('1000003')
  await expect(page.getByTestId('master-row')).toHaveCount(0)
  await page.getByTestId('search-input').fill('1000001')
  await expect.poll(order).toEqual(['4:3', '2:3', '0:3'])
  // 双击别的批次进整批，「← 返回」回到 Consolidated 视图的搜索
  await page.locator('[data-cell="2:1"]').dblclick()
  await expect(filter).toHaveValue('20261110 Beta')
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.getByTestId('batch-jump-back')).toHaveText('← 返回搜索「1000001」')
  await page.getByTestId('batch-jump-back').click()
  await expect(filter).toHaveValue(`cons:${CONS}`)
  await expect(page.getByTestId('search-input')).toHaveValue('1000001')
  await expect(page.getByTestId('master-row')).toHaveCount(3)

  // 视图里双击 PO 号批次格：看这张 PO 的行，返回回到 Consolidated 视图
  await page.getByTestId('search-input').fill('')
  await expect(page.getByTestId('master-row')).toHaveCount(5)
  await page.locator('[data-cell="5:1"]').dblclick()
  await expect(filter).toHaveValue('22566837')
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect(page.getByTestId('batch-jump-back')).toHaveText(`← 返回 ${CONS}`)
  await page.getByTestId('batch-jump-back').click()
  await expect(filter).toHaveValue(`cons:${CONS}`)
  await expect(page.getByTestId('master-row')).toHaveCount(5)

  // 只改显示：回到全部批次，这些行还是原来的询价批次
  await filter.selectOption('')
  await expect(page.locator('[data-cell="2:1"]')).toHaveText('20261110 Beta')
  await expect(page.locator('[data-cell="0:1"]')).toHaveText('20261101 Alpha')
})

test('排列切换：默认同一零件的不同数量相邻，切到「按数量档」每批里各零件同一档相邻', async ({ page }) => {
  const { KK_HEADERS } = await import('../src/engine/export/kkLayout')
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('KK询价汇总')
  ws.getRow(1).values = [...KK_HEADERS]
  // [批次, P/N, 数量]；2000002 一套用 2 件，数量 2/10/20 对应 1/5/10 套
  const data: [string, string, number][] = [
    ['20261201 Old', '1000001-000', 1], // 0
    ['20261201 Old', '1000001-000', 5], // 1
    ['20261210 New', '2000001-000', 1], // 2
    ['20261210 New', '2000001-000', 5], // 3
    ['20261210 New', '2000001-000', 10], // 4
    ['20261210 New', '2000002-000', 2], // 5
    ['20261210 New', '2000002-000', 10], // 6
    ['20261210 New', '2000002-000', 20], // 7
  ]
  data.forEach(([batch, pn, qty], i) => {
    const r = ws.getRow(2 + i)
    r.getCell(1).value = i + 1
    r.getCell(2).value = batch
    r.getCell(4).value = pn
    r.getCell(6).value = 'PLATE'
    r.getCell(7).value = qty
    r.getCell(10).value = 100 + i
  })
  const path = join(TMP, 'KKMasterQty.xlsx')
  writeFileSync(path, Buffer.from(await wb.xlsx.writeBuffer()))
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await page.setInputFiles('[data-testid=file-input]', [path])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByText('显示 8 行')).toBeVisible()

  const order = async () =>
    page.getByTestId('master-row').evaluateAll((trs) =>
      trs.map((tr) => Number(tr.querySelector('[data-cell$=":3"]')?.getAttribute('data-cell')?.split(':')[0])),
    )
  // 默认：和原来一样，最新批次在上，批次里同一零件的数量挨着
  await expect(page.getByTestId('row-order-part')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(order).toEqual([2, 3, 4, 5, 6, 7, 0, 1])

  // 按数量档：每批里先是各零件的第 1 档（1 件、2 件），再第 2 档、第 3 档；批次先后不变
  await page.getByTestId('row-order-qty').click()
  await expect(page.getByTestId('row-order-qty')).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(order).toEqual([2, 5, 3, 6, 4, 7, 0, 1])

  // 复制选中的行按看到的顺序
  await page.locator('[data-cell="5:0"]').click()
  await page.locator('[data-cell="3:0"]').click()
  await page.keyboard.press('Control+c')
  await expect(page.getByTestId('toast')).toContainText('已复制 2 行')
  await expect
    .poll(async () =>
      (await page.evaluate(() => navigator.clipboard.readText()))
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => line.split('\t').slice(2, 6).join(' ')),
    )
    .toEqual(['2000002-000  PLATE 2', '2000001-000  PLATE 5'])
  await page.keyboard.press('Escape')

  // 选一批、搜索也照样按数量档排
  await page.getByTestId('search-input').fill('2000001')
  await expect.poll(order).toEqual([2, 3, 4])
  await page.getByTestId('search-input').fill('')
  await page.getByTestId('batch-filter').selectOption('20261201 Old')
  await expect.poll(order).toEqual([0, 1])

  // 切回按零件
  await page.getByTestId('batch-filter').selectOption('')
  await page.getByTestId('row-order-part').click()
  await expect.poll(order).toEqual([2, 3, 4, 5, 6, 7, 0, 1])
})
