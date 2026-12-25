import test from 'node:test'
import assert from 'node:assert/strict'
import { eventsToTranscript, firstUserText } from '../lib/transcript.js'

const events = [
  { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
  {
    type: 'user/message',
    seq: 1,
    time: 2,
    data: {
      id: 'm1',
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '帮我打个招呼' }],
    },
  },
  {
    type: 'user/message',
    seq: 2,
    time: 3,
    data: {
      id: 'm2',
      role: 'user',
      source: { kind: 'plugin:dsh-better-sidebar' },
      content: [{ type: 'text', text: '这是注入的上下文' }],
    },
  },
  {
    type: 'assistant/message',
    seq: 3,
    time: 4,
    data: {
      turn: 1,
      step: 1,
      message: { id: 'm3', role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '你好！今天宜：a、b、c。' }] },
    },
  },
  {
    type: 'tool/call',
    seq: 4,
    time: 5,
    data: { turn: 1, step: 1, callId: 'c1', name: 'skill', arguments: '{"name":"demo"}' },
  },
  {
    type: 'tool/result',
    seq: 5,
    time: 6,
    data: {
      turn: 1,
      step: 1,
      message: { id: 'm4', role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(3000) }] },
    },
  },
  { type: 'turn/end', seq: 6, time: 7, data: { turn: 1, reason: { kind: 'completed' } } },
]

test('eventsToTranscript renders user/assistant/tool/turn lines with seq prefix', () => {
  const text = eventsToTranscript(events)
  assert.match(text, /^\[0\] user\/message|^\[0\] turn\/start/m)
  assert.match(text, /\[1\] user\/message: 帮我打个招呼/)
  assert.match(text, /\[2\] user\/message\(注入\/plugin:dsh-better-sidebar，非用户输入\): 这是注入的上下文/)
  assert.match(text, /\[3\] assistant\/message: 你好！今天宜：a、b、c。/)
  assert.match(text, /\[4\] tool\/call skill\(\{"name":"demo"\}\)/)
  assert.match(text, /\[5\] tool\/result: x+/)
  assert.match(text, /截断/)
  assert.match(text, /\[6\] turn\/end: .*completed/)
  assert.equal(firstUserText(events), '帮我打个招呼')
})

test('tolerates malformed events and empty input', () => {
  assert.equal(eventsToTranscript([]), '')
  assert.equal(eventsToTranscript(null), '')
  assert.equal(eventsToTranscript([null, {}, { type: 'unknown', seq: 1 }]), '')
})
