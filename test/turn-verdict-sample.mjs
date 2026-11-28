import assert from 'node:assert/strict'
import { clip, clipHeadTail } from '../lib/shared/text.mjs'
import { buildTurnVerdictPrompt } from '../lib/router/turn-verdict.mjs'

// turn-verdict used to send only the first 4000 characters of the executor's
// final reply, so a conclusion at the end of a long delivery was invisible and
// the judge reported "truncated / missing conclusion" for finished work. The
// prompt now samples head+tail.

const MARKER = /…\[中间省略 (\d+) 字符\]…/

// 1. Regression: a 4,687-character reply whose conclusion sits in the last 100
//    characters must reach the verdict prompt.
{
  const conclusion = '结论：任务已完成，共 3 项全部落地。'
  const body = '正文内容'.repeat(1000)
  const filler = '…'
  let text = body
  while ([...text].length < 4687 - [...conclusion].length) text += filler
  text = [...text].slice(0, 4687 - [...conclusion].length).join('') + conclusion
  assert.equal([...text].length, 4687)

  const sampled = clipHeadTail(text)
  assert.ok(sampled.includes(conclusion), 'the conclusion survives sampling: ' + JSON.stringify(sampled.slice(-120)))
  assert.notEqual([...sampled].length, 4001, 'no longer the old 4000+ellipsis cut')
  assert.ok([...sampled].length > 4000, 'budget grew slightly')

  const prompt = buildTurnVerdictPrompt({ ticket: { goal: '三段交付' }, assistantText: text })
  assert.ok(prompt.includes(conclusion), 'the verdict prompt contains the conclusion')
  const match = MARKER.exec(prompt)
  assert.ok(match, 'the omitted middle is marked with its character count')
  assert.equal(Number(match[1]), 4687 - 3000 - 1500, 'the omitted count is exact')
}

// 2. A short input passes through untouched.
{
  const short = '短回复'.repeat(25) // 75 chars
  assert.equal(clipHeadTail(short), short)
  assert.equal(clipHeadTail(short).includes('中间省略'), false)
}

// 3. Over budget: head, marker with the exact count, and an intact tail.
{
  const text = 'H'.repeat(3000) + 'M'.repeat(5500) + 'T'.repeat(1500)
  assert.equal([...text].length, 10000)
  const sampled = clipHeadTail(text)
  assert.ok(sampled.startsWith('H'.repeat(3000)), 'keeps the head')
  assert.ok(sampled.endsWith('T'.repeat(1500)), 'keeps the last 1500 characters intact')
  assert.ok(sampled.includes('…[中间省略 5500 字符]…'), 'marker carries the exact omitted count: ' + JSON.stringify(sampled.slice(2995, 3060)))
  // Budget is head + tail plus the marker itself.
  assert.ok([...sampled].length > 4500 && [...sampled].length < 4600, 'total is about 4500: ' + [...sampled].length)

  // Exactly at the budget: no marker, returned verbatim.
  const exact = 'E'.repeat(4500)
  assert.equal(clipHeadTail(exact), exact)
  assert.equal(clipHeadTail(exact).includes('中间省略'), false)
}

// 4. The prompt carries the explicit "sampling is not incompleteness" rule.
{
  const prompt = buildTurnVerdictPrompt({ ticket: { goal: 'g' }, assistantText: 'short' })
  assert.ok(prompt.includes('不得因为看到省略标记就判定任务未完成'), 'the sample marker rule is stated')
  assert.ok(prompt.includes('拿不准时倾向判 done 或 blocked_user，不要判 failed'))
}

// 5. clip() itself is unchanged (head-only, still used by goal/summary/evidence).
{
  const long = 'x'.repeat(5000)
  const clipped = clip(long, 4000)
  assert.equal([...clipped].length, 4001, 'clip keeps its head-only semantics')
  assert.equal(clipped.endsWith('…'), true)
  assert.equal(clipped.includes('中间省略'), false)
}

console.log('turn verdict sampling ok')
