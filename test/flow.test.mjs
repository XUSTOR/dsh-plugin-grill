/**
 * The marker-text protocol and the answer decision, tested as data in and out.
 */

import assert from 'node:assert/strict'

import {
    DEFER_LABEL,
    REJECT_LABEL,
    answerText,
    classifyAnswer,
    parseQuestionList,
} from '../lib/flow.js'

// --- listing a level -------------------------------------------------------

const listed = parseQuestionList(`
好，这一层要问的是：

问：这 10 万从涨薪里出，还是从私活里出
问：主业合同允许你接私活吗
问:半年后怎么判断这条跑不跑得通

先问这几个。
`)
assert.deepEqual(listed.titles, [
    '这 10 万从涨薪里出，还是从私活里出',
    '主业合同允许你接私活吗',
    '半年后怎么判断这条跑不跑得通',
])

// Duplicates collapse, empty titles are dropped.
assert.deepEqual(parseQuestionList('问：A\n问：A\n问：\n').titles, ['A'])

// Several markers on one line still list several questions, and prose before the
// first marker is ignored — the model does not always honour line breaks.
assert.deepEqual(parseQuestionList('这一层要问：问：甲 问：乙').titles, ['甲', '乙'])
assert.deepEqual(parseQuestionList('好，要问：\n问：甲\n\n先问这个。').titles, ['甲'])

// Prose alone lists nothing.
assert.deepEqual(parseQuestionList('我觉得这个问题很复杂。').titles, [])

// --- the stored answer -----------------------------------------------------

assert.equal(answerText({ selected: ['A (Recommended)'] }), 'A')
assert.equal(answerText({ selected: ['甲（Recommended）', '乙'] }), '甲、乙')
assert.equal(answerText({ selected: [], custom: '自己写的' }), '自己写的')
assert.equal(answerText({ selected: ['甲'], custom: '补充一句' }), '甲；补充：补充一句')
assert.equal(answerText({ selected: [] }), '（跳过）')

// --- dispositions ----------------------------------------------------------

// A normal choice is an answer; the display-only recommendation mark is dropped.
assert.deepEqual(classifyAnswer({ selected: ['插帧 (Recommended)'] }, 'idea'), {
    state: 'answered',
    answer: '插帧',
})
// Free text alone is an answer.
assert.deepEqual(classifyAnswer({ selected: [], custom: '改成只看不改' }, 'judge'), {
    state: 'answered',
    answer: '改成只看不改',
})
// The two fixed dispositions are read from the labels the model wrote.
assert.equal(classifyAnswer({ selected: [`${DEFER_LABEL}`] }, 'idea').state, 'deferred')
assert.equal(classifyAnswer({ selected: [`${REJECT_LABEL}`] }, 'idea').state, 'rejected')
// The idea-mode skip is the same as "现在不考虑"; judge's skip is a refusal.
assert.equal(classifyAnswer({ selected: [] }, 'idea').state, 'deferred')
assert.equal(classifyAnswer({ selected: [] }, 'judge').state, 'rejected')
// A recommended suffix on a disposition still matches.
assert.equal(classifyAnswer({ selected: [`${DEFER_LABEL} (Recommended)`] }, 'idea').state, 'deferred')

// --- multi-select ----------------------------------------------------------

// Several picked labels are one answer, joined in the order the user picked.
assert.equal(answerText({ selected: ['甲', '乙', '丙'] }), '甲、乙、丙')
assert.deepEqual(classifyAnswer({ selected: ['人在环里的绝对执行', '可复现的 skill 链'] }, 'idea'), {
    state: 'answered',
    answer: '人在环里的绝对执行、可复现的 skill 链',
})
// Picked labels plus a written supplement keep both.
assert.equal(answerText({ selected: ['甲', '乙'], custom: '还要这个' }), '甲、乙；补充：还要这个')
// A disposition wins even when other labels were picked with it.
assert.equal(classifyAnswer({ selected: ['甲', `${DEFER_LABEL}`] }, 'idea').state, 'deferred')
assert.equal(classifyAnswer({ selected: ['甲', `${REJECT_LABEL}`] }, 'judge').state, 'rejected')

console.log('flow.test.mjs: all assertions passed')
