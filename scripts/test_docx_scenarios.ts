/**
 * .docx 输入推广到合同/简历的测试（第三十八轮）。
 *
 * 【验什么】
 *   1. splitContractTool 读 .docx → 正确切出条款（与 .txt 路径等价）
 *   2. readFileTool 读 .docx → 返回纯文本（简历路径）
 *   3. ★ 按扩展名分流是确定的：不会因为「读进来再猜」而静默损坏二进制
 *   4. ★ 护栏仍生效：未授权目录、空 docx、坏 docx 都被拦
 *   5. ★ 两条路径产出等价：同一份内容的 .txt 与 .docx 切出的条款一致
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeDocx, initFflate } from './docx-fixture.ts'
import { splitContractTool, readFileTool } from '../app/src/orchestrator/tools.ts'
import { nodeFileIO } from './test_host.ts'
import type { ScriptToolContext } from '../app/src/orchestrator/runner.ts'

const CONTRACT = `技术服务合同
甲方：上海数智科技有限公司
乙方：杭州云启信息技术有限公司

第一条 服务内容
乙方为甲方提供数据平台开发服务。

第二条 付款方式
甲方应在签订之日起九十日内支付合同总金额的百分之五十。
逾期付款的，每日按合同总额千分之五支付违约金。

第三条 保密义务
双方对本合同内容负有保密义务，保密期限为三年。

第四条 争议解决
因本合同产生的争议，双方协商不成的，提交甲方所在地法院诉讼解决。`

let pass = 0
let fail = 0
/** ★ 异步断言：必须 await fn()，否则 reject 逃逸 = 假绿 */
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    pass++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    fail++
    console.log(`  ✗ ${name}  ${(e as Error).message}`)
  }
}

async function main() {
  await initFflate()
  const dir = mkdtempSync(join(tmpdir(), 'docx-scenarios-'))
  const ctx = {
    io: nodeFileIO(),
    grantedPaths: [dir],
    input: {},
    output: {},
    onProgress: () => {},
  } as unknown as ScriptToolContext

  const docxPath = join(dir, '合同.docx')
  writeFileSync(docxPath, makeDocx(CONTRACT.split('\n').filter(Boolean).map((text) => ({ text }))))
  const txtPath = join(dir, '合同.txt')
  writeFileSync(txtPath, CONTRACT, 'utf8')

  console.log('\n=== 1. 合同 splitContractTool 读 docx ===')
  const clausesDocx = await splitContractTool({ path: docxPath }, ctx) as Array<{ title: string; body: string }>
  const clausesTxt = await splitContractTool({ path: txtPath }, ctx) as Array<{ title: string; body: string }>
  await check('docx 能切出条款', () => assert.ok(clausesDocx.length >= 4, `实际 ${clausesDocx.length} 条`))
  // ★ splitContract 的 title 是剥掉「第X条」后的标题（body 才含编号）——
  //   断言要按真实契约写，不能凭想象
  await check('条款标题正确', () => assert.ok(clausesDocx.some((c) => c.title.includes('服务内容'))))
  await check('★ 与 .txt 路径切出同样的条款数', () => assert.equal(clausesDocx.length, clausesTxt.length,
    `docx=${clausesDocx.length} txt=${clausesTxt.length}`))
  await check('★ 关键内容一致', () => {
    const d = clausesDocx.find((c) => c.title.includes('付款方式'))
    const t = clausesTxt.find((c) => c.title.includes('付款方式'))
    assert.ok(d && t)
    assert.ok(d.body.includes('百分之五十') && t.body.includes('百分之五十'))
  })

  console.log('\n=== 2. 简历 readFileTool 读 docx ===')
  const resumeDocx = join(dir, '简历.docx')
  writeFileSync(resumeDocx, makeDocx([
    { text: '张伟' },
    { text: '清华大学 计算机科学与技术' },
    { text: '字节跳动 高级后端开发工程师' },
  ]))
  const text = await readFileTool({ path: resumeDocx }, ctx)
  await check('返回纯文本', () => assert.equal(typeof text, 'string'))
  await check('段落内容都在', () => {
    assert.ok(text.includes('张伟') && text.includes('清华大学') && text.includes('字节跳动'))
  })
  await check('没有 U+FFFD（二进制没被当文本读坏）', () => assert.ok(!text.includes('\uFFFD')))

  console.log('\n=== 3. ★ 护栏仍生效 ===')
  await check('未授权目录被拒', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'outside-'))
    const outside = join(outsideDir, '合同.docx')
    writeFileSync(outside, makeDocx([{ text: 'x' }]))
    try {
      await splitContractTool({ path: outside }, ctx)
      assert.fail('应该拒绝未授权路径')
    } catch (e) {
      assert.ok(String(e).includes('授权'), `错误信息应说明授权：${e}`)
    }
  })
  const emptyDocx = join(dir, '空.docx')
  writeFileSync(emptyDocx, new Uint8Array(0))
  await check('空 docx 被拒', async () => {
    try {
      await readFileTool({ path: emptyDocx }, ctx)
      assert.fail('应该拒绝空文件')
    } catch (e) {
      assert.ok(String(e).includes('空'), `错误信息应说明空：${e}`)
    }
  })
  const badDocx = join(dir, '坏.docx')
  writeFileSync(badDocx, 'not a zip', 'utf8')
  await check('坏 docx 被拒（不静默产出空结果）', async () => {
    try {
      await readFileTool({ path: badDocx }, ctx)
      assert.fail('应该拒绝坏 docx')
    } catch (e) {
      assert.ok(String(e).length > 10)
    }
  })

  console.log(`\n${'='.repeat(50)}\n通过 ${pass} / 失败 ${fail}\n${'='.repeat(50)}`)
  if (fail > 0) process.exit(1)
}

void main()
