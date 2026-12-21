import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ExcelJS from 'exceljs'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { makeMasterFile } from '../tests/fixtures/buildFixtures'
import { makeQuote } from '../tests/fixtures/rows'

// 网页版由 Mac 上的 pricompare 服务发出（playwright.config.ts 第二个 webServer，临时数据目录）
const SERVER = 'http://127.0.0.1:5180'
const TMP = join(dirname(fileURLToPath(import.meta.url)), '.tmp')
const MASTER_PATH = join(TMP, 'KKMasterServer.xlsx')
// Cloudflare 通道端口（scripts/e2e-server.mjs 里的 --tunnel-port）：公司域名经 cloudflared 接到这里，一律输密码只读
const TUNNEL = 'http://127.0.0.1:5181'
const TONY_PASSWORD = 'KVS_e2e'

test.use({ baseURL: SERVER })

test.beforeAll(async () => {
  mkdirSync(TMP, { recursive: true })
  writeFileSync(MASTER_PATH, Buffer.from(await makeMasterFile()))
})

async function serverMaster(request: APIRequestContext) {
  const res = await request.get(`${SERVER}/api/master`)
  return (await res.json()) as { version: number; master: { rows: { cells: (string | number | null)[] }[] } | null }
}

test('网页版连服务：导入、改格存到服务、后台并入实时出现、Tony 只读', async ({ page, browser, request }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  // Zane（本机访问）可以导入汇总表，存到服务上
  await page.setInputFiles('[data-testid=file-input]', [MASTER_PATH])
  await page.getByTestId('confirm-master-import').click()
  await expect(page.getByTestId('master-row')).toHaveCount(2)
  await expect.poll(async () => (await serverMaster(request)).version).toBe(1)
  const file = await (await request.get(`${SERVER}/api/master/file`)).json()
  expect(file.name).toBe('KKMasterServer.xlsx')

  // 改格：本页立即生效，服务上也改了；清掉浏览器存储刷新后仍在（数据在服务上）
  await page.locator('[data-cell="0:10"]').click()
  await page.getByTestId('cell-editor').fill('77')
  await page.getByTestId('cell-editor').press('Enter')
  await expect(page.locator('[data-cell="0:10"]')).toHaveText('77')
  await expect.poll(async () => (await serverMaster(request)).master?.rows[0]?.cells[10]).toBe(77)
  await page.evaluate(() => localStorage.clear())
  await page.reload()
  await expect(page.locator('[data-cell="0:10"]')).toHaveText('77')

  // 撤销也经服务
  await page.locator('[data-cell="0:11"]').click()
  await page.getByTestId('cell-editor').fill('12')
  await page.getByTestId('cell-editor').press('Enter')
  await page.getByTestId('undo-btn').click()
  await expect(page.locator('[data-cell="0:11"]')).toHaveText('')
  await expect.poll(async () => (await serverMaster(request)).master?.rows[0]?.cells[11]).toBeNull()

  // 已下给供应商的 PO（Mac 上 po_tags.py 写的 po-tags.json）：按料号标在批次后面，批次下拉也带上
  const first = (await serverMaster(request)).master!.rows[0]!.cells
  writeFileSync(
    join(TMP, 'server-data', 'po-tags.json'),
    JSON.stringify({ pos: [{ po: '40001', vendor: 'ZTL', date: '2099-12-31', pns: [String(first[3])] }] }),
  )
  await page.reload()
  await expect(page.locator('[data-cell="0:1"] [data-testid=po-tag]')).toHaveText('PO40001 ZTL')
  await expect(page.locator('[data-testid=batch-filter] option', { hasText: `${String(first[1]).trim()} PO40001 ZTL` })).toHaveCount(1)
  // 批次名很长时截短批次名，PO 号标签整个露在格子里；撤销改回原批次名
  const batchCell = page.locator('[data-cell="0:1"]')
  await batchCell.click()
  await page.getByTestId('cell-editor').fill(`${String(first[1]).trim()} ${'0994325-003 '.repeat(8)}(1/3)`)
  await page.getByTestId('cell-editor').press('Enter')
  await expect(batchCell.getByTestId('po-tag')).toHaveText('PO40001 ZTL')
  const cellBox = (await batchCell.boundingBox())!
  const tagBox = (await batchCell.getByTestId('po-tag').boundingBox())!
  expect(tagBox.x + tagBox.width).toBeLessThanOrEqual(cellBox.x + cellBox.width)
  await page.getByTestId('undo-btn').click()
  await expect.poll(async () => (await serverMaster(request)).master?.rows[0]?.cells[1]).toBe(first[1])

  // Tony 经公司域名（Cloudflare 通道端口）打开：先输密码，进去只读，看不到 O、P、Q、S 列
  const tonyCtx = await browser.newContext({ baseURL: TUNNEL, permissions: ['clipboard-read', 'clipboard-write'] })
  const tony = await tonyCtx.newPage()
  await tony.goto('/')
  await tony.locator('input[name=password]').fill(TONY_PASSWORD)
  await tony.locator('button[type=submit]').click()
  await expect(tony.getByTestId('read-only-badge')).toBeVisible()
  await expect(tony.getByTestId('add-files-btn')).toHaveCount(0)
  await expect(tony.getByTestId('master-row')).toHaveCount(2)
  await expect(tony.locator('[data-cell="0:14"]')).toHaveCount(0) // O
  await expect(tony.locator('[data-cell="0:18"]')).toHaveCount(0) // S
  await expect(tony.locator('[data-cell="0:17"]')).toHaveCount(1) // R 材料费照常显示
  await expect(tony.locator('[data-cell="0:20"]')).toHaveCount(0) // U 对客价谁都不显示
  await tony.locator('[data-cell="0:10"]').click()
  await expect(tony.getByTestId('cell-editor')).toHaveCount(0)

  // 后台每小时并入（命令行经接口发 merge 操作）：两边页面不刷新就出现新报价
  const { version } = await serverMaster(request)
  const merged = await request.post(`${SERVER}/api/ops`, {
    headers: { 'x-pri-client': '1', 'x-pri-source': 'cli' },
    data: {
      baseVersion: version,
      opId: 'hourly-e2e',
      op: {
        kind: 'merge',
        quotes: [makeQuote('0777777-000', { qty: 4, amount: 321 })],
        options: { batch: '20261013 Hourly', vendorSlot: 11, vendorId: 'cl', vendorDisplay: 'CL' },
      },
    },
  })
  expect(merged.ok()).toBe(true)
  await expect(page.getByTestId('master-row')).toHaveCount(3)
  await expect(tony.getByTestId('master-row')).toHaveCount(3)
  await expect(tony.getByTestId('master-row').first()).toContainText('0777777-000')

  // Zane 改的格，Tony 那边也实时更新
  await page.locator('[data-cell="1:9"]').click()
  await page.getByTestId('cell-editor').fill('95')
  await page.getByTestId('cell-editor').press('Enter')
  await expect(tony.locator('[data-cell="1:9"]')).toHaveText('95')

  // Tony 搜零件号后双击批次格：显示这一批全部行（只读账号双击也不进编辑），「← 返回搜索」回到搜索结果
  await tony.getByTestId('search-input').fill('0900001')
  await expect(tony.getByTestId('master-row')).toHaveCount(1)
  await tony.locator('[data-cell="1:1"]').dblclick()
  await expect(tony.getByTestId('master-row')).toHaveCount(2)
  await expect(tony.getByTestId('batch-filter')).toHaveValue('20260801 Old')
  await expect(tony.locator('tr[data-marked] [data-cell="1:3"]')).toHaveText('0900001-000')
  await tony.getByTestId('batch-jump-back').click()
  await expect(tony.getByTestId('master-row')).toHaveCount(1)
  // 格子里的字可以选中复制：三击选中整格，Ctrl+C 复制的就是这个零件号；双击选中一个词
  await tony.locator('[data-cell="1:3"]').click({ clickCount: 3 })
  expect(await tony.evaluate(() => window.getSelection()?.toString())).toBe('0900001-000')
  await tony.keyboard.press('Control+c')
  await expect(tony.getByTestId('toast')).toContainText('已复制文字「0900001-000」')
  await expect.poll(() => tony.evaluate(() => navigator.clipboard.readText())).toBe('0900001-000')
  await tony.locator('[data-cell="1:9"]').dblclick({ position: { x: 10, y: 8 } }) // 点在字上
  expect(await tony.evaluate(() => window.getSelection()?.toString())).toBe('95')
  await expect(tony.getByTestId('cell-editor')).toHaveCount(0)
  await tony.getByTestId('search-input').fill('')
  await expect(tony.getByTestId('master-row')).toHaveCount(3)

  // Tony 复制整行贴进汇总表 Excel（从 B 列批次起）：看不到的 O、P、Q、S 照样占一列（内容留空），后面的列不左移
  await page.locator('[data-cell="1:15"]').click()
  await page.getByTestId('cell-editor').fill('12.3') // P USD：Tony 看不到，也不该复制给他
  await page.getByTestId('cell-editor').press('Enter')
  await page.locator('[data-cell="1:22"]').click()
  await page.getByTestId('cell-editor').fill('15Days')
  await page.getByTestId('cell-editor').press('Enter')
  await expect(tony.locator('[data-cell="1:22"]')).toHaveText('15Days')
  await tony.locator('[data-cell="1:0"]').click()
  await tony.keyboard.press('Control+c')
  await expect(tony.getByTestId('toast')).toContainText('已复制 1 行')
  const copied = (await tony.evaluate(() => navigator.clipboard.readText())).split('\t')
  const at = (col: number) => copied[col - 1] // 第一格是 B 列
  expect(copied).toHaveLength(33)
  expect(at(3)).toBe('0900001-000')
  expect(at(9)).toBe('95')
  expect([at(14), at(15), at(16), at(18)]).toEqual(['', '', '', ''])
  expect(at(22)).toBe('15Days') // W 交期还在 W

  // 比价页「复制为表格 → 总表格式」：和主表选行复制一样，从 B 列起，O、P、Q、S 留空
  await tony.keyboard.press('Control+b')
  await expect(tony.getByTestId('nego-page')).toBeVisible()
  await expect(tony.getByTestId('nego-qty').first()).toHaveValue('') // 数量档先留空，填了才取价
  await tony.getByTestId('nego-qty').first().fill('5')
  await tony.getByTestId('nego-copy-btn').click()
  await tony.getByTestId('nego-copy-master').click()
  await expect(tony.getByTestId('toast')).toContainText('已复制 1 行（汇总表格式，从 B 列批次起）')
  const negoCopied = (await tony.evaluate(() => navigator.clipboard.readText())).split('\t')
  expect(negoCopied).toEqual(copied)
  await tony.keyboard.press('Escape') // 返回汇总，选中的行保留
  await expect(tony.getByTestId('nego-page')).toBeHidden()
  await tony.keyboard.press('Escape')

  // Tony 可以导出：在服务上的原件上打补丁，含刚才的改动和后台并入的报价
  // （容器里的 Chromium 不认中文下载名，这里不查文件名）
  const download = tony.waitForEvent('download')
  await tony.getByTestId('export-master-btn').click()
  const outPath = join(TMP, 'server-export.xlsx')
  await (await download).saveAs(outPath)
  const wb = new ExcelJS.Workbook()
  await wb.xlsx.load(readFileSync(outPath) as unknown as ArrayBuffer)
  const ws = wb.getWorksheet('KK询价汇总')!
  expect(ws.getCell('J3').value).toBe(95)
  expect(ws.getCell('K2').value).toBe(77)
  expect(ws.getCell('D4').value).toBe('0777777-000')
  expect(ws.getCell('L4').value).toBe(321)
  expect(wb.getWorksheet('NEGO')?.getCell('A2').value).toBe('marker')

  // Tony 也能只导出选中的行（只读账号照样可以导出）
  await tony.locator('[data-cell="1:0"]').click()
  await expect(tony.getByTestId('selected-count')).toHaveText('已选 1 行')
  await expect(tony.getByTestId('delete-rows-btn')).toHaveCount(0)
  const selDownload = tony.waitForEvent('download')
  await tony.getByTestId('export-selected-btn').click()
  const selPath = join(TMP, 'server-export-selected.xlsx')
  await (await selDownload).saveAs(selPath)
  const selWb = new ExcelJS.Workbook()
  await selWb.xlsx.load(readFileSync(selPath) as unknown as ArrayBuffer)
  expect(selWb.worksheets.map((w) => w.name)).toEqual(['KK询价汇总'])
  const selWs = selWb.getWorksheet('KK询价汇总')!
  expect(selWs.getCell('J2').value).toBe(95) // 第 2 行（Zane 刚改的那一行）
  expect(selWs.getCell('D3').value).toBeNull()
  await tony.keyboard.press('Escape')
  await expect(tony.getByTestId('selected-count')).toHaveCount(0)

  // Tony 直接调接口改表也会被拒（在他的页面里发，带着他的登录 cookie）
  const denied = await tony.evaluate(async () => {
    const res = await fetch('/api/ops', {
      method: 'POST',
      headers: { 'x-pri-client': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ baseVersion: 0, opId: 'tony', op: { kind: 'deleteRows', rows: [0] } }),
    })
    return res.status
  })
  expect(denied).toBe(403)
  await tonyCtx.close()
})
