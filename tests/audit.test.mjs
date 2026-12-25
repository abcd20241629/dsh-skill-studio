import test from 'node:test'
import assert from 'node:assert/strict'
import { buildAuditorPrompt, parseAuditorOutput, transcriptMentionsStandard } from '../lib/audit.js'

const items = [
  { id: 's1', text: '用户说「打个招呼」时，先一句话问候' },
  { id: 's2', text: '回复里必须列出三条今天宜做的事' },
]

test('buildAuditorPrompt lists every item, transcript and JSON contract', () => {
  const { system, prompt } = buildAuditorPrompt({
    standardItems: items,
    transcript: '[1] user/message: 打个招呼',
    skillName: 'hello-demo',
    standardFilePath: 'D:/dsh/.dsh/skill-studio/projects/st-1/standard.json',
  })
  for (const item of items) {
    assert.match(prompt, new RegExp(item.id))
    assert.match(prompt, new RegExp(item.text))
  }
  assert.match(prompt, /打个招呼/)
  assert.match(prompt, /hello-demo/)
  assert.match(prompt, /standard\.json/)
  assert.match(system, /unknown/)
  assert.match(system, /偷看了标准/)
  assert.match(system, /只输出一个 JSON/)
})

test('parseAuditorOutput accepts fenced JSON and fills missing items with unknown', () => {
  const raw = '```json\n{"verdicts":[{"id":"s1","result":"pass","evidence":"第 3 条记录"}],"notes":"ok"}\n```'
  const result = parseAuditorOutput(raw, items)
  assert.equal(result.verdicts.length, 2)
  assert.deepEqual(result.verdicts[0], { id: 's1', result: 'pass', evidence: '第 3 条记录' })
  assert.deepEqual(result.verdicts[1], { id: 's2', result: 'unknown', evidence: '审计输出缺少该条' })
  assert.equal(result.passed, 1)
  assert.equal(result.total, 2)
  assert.equal(result.notes, 'ok')
})

test('parseAuditorOutput tolerates prose around the JSON object', () => {
  const raw = '下面是结果：\n{"verdicts":[{"id":"s1","result":"fail","evidence":"没问候"},{"id":"s2","result":"pass","evidence":"有三条"}],"notes":"n"}\n以上。'
  const result = parseAuditorOutput(raw, items)
  assert.equal(result.passed, 1)
  assert.equal(result.verdicts[0].result, 'fail')
})

test('parseAuditorOutput rejects invalid result, unknown id, duplicate id, bad JSON', () => {
  assert.throws(
    () => parseAuditorOutput('{"verdicts":[{"id":"s1","result":"maybe","evidence":""}]}', items),
    (e) => e.code === 'bad-audit-output',
  )
  assert.throws(
    () => parseAuditorOutput('{"verdicts":[{"id":"zz","result":"pass","evidence":""}]}', items),
    (e) => e.code === 'bad-audit-output',
  )
  assert.throws(
    () => parseAuditorOutput('{"verdicts":[{"id":"s1","result":"pass"},{"id":"s1","result":"fail"}]}', items),
    (e) => e.code === 'bad-audit-output',
  )
  assert.throws(() => parseAuditorOutput('not json', items), (e) => e.code === 'bad-audit-output')
  assert.throws(() => parseAuditorOutput('', items), (e) => e.code === 'bad-audit-output')
  assert.throws(() => parseAuditorOutput('{"verdicts":{}}', items), (e) => e.code === 'bad-audit-output')
})

test('parseAuditorOutput without standard ids derives verdict order from output', () => {
  const result = parseAuditorOutput('{"verdicts":[{"id":"a","result":"pass","evidence":"e"},{"id":"b","result":"unknown","evidence":"缺"}]}')
  assert.deepEqual(result.verdicts.map((v) => v.id), ['a', 'b'])
  assert.equal(result.total, 2)
})

test('transcriptMentionsStandard detects standard.json reads', () => {
  assert.equal(transcriptMentionsStandard('[4] tool/call cat({"path":"D:/dsh/.dsh/skill-studio/projects/st-1/standard.json"})'), true)
  assert.equal(transcriptMentionsStandard('[4] tool/call cat({"path":"skills/hello/SKILL.md"})'), false)
})
