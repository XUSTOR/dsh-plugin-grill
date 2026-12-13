/**
 * The driver: what the round owes, derived only from the tree.
 */

import assert from 'node:assert/strict'

import {
    firstPendingLeaf,
    initialDelivery,
    instructionFor,
    isRegression,
    nextDelivery,
    phaseOf,
} from '../lib/drive.js'
import { addChildren, answerNode, createTree, setState } from '../lib/store.js'

// --- the tree walk ---------------------------------------------------------

const tree = createTree('/tmp/whatever', '试', 'idea', '根')
addChildren(tree, '1', ['甲', '乙'])
assert.equal(firstPendingLeaf(tree, '1').id, '1-1')

answerNode(tree, '1-1', '选 A')
assert.equal(firstPendingLeaf(tree, '1').id, '1-2')

// The selected node is the proposition: it is never asked, its level is listed.
const fresh = createTree('/tmp/whatever', '新', 'idea', '根')
assert.equal(initialDelivery(fresh, '1').kind, 'list')
assert.equal(phaseOf(fresh, '1').node, '1')

// A node with children asks the first pending leaf.
assert.equal(phaseOf(tree, '1').kind, 'ask')
assert.equal(phaseOf(tree, '1').node, '1-2')
assert.equal(phaseOf(tree, '不存在').kind, 'idle')
assert.equal(phaseOf(tree, null).kind, 'idle')

// Everything settled: the round owes its discussion.
answerNode(tree, '1-2', '选 B')
assert.equal(phaseOf(tree, '1').kind, 'wrapup')

// Selecting an answered leaf is how the user says "dig deeper here".
assert.equal(initialDelivery(tree, '1-1').kind, 'list')
assert.equal(initialDelivery(tree, '1-1').node, '1-1')

// A pending node below the root is a question still owed: the round asks it
// instead of growing another level under it.
const owed = createTree('/tmp/whatever', '欠', 'idea', '根')
addChildren(owed, '1', ['甲的答案还没给', '乙'])
assert.equal(initialDelivery(owed, '1-1').kind, 'ask')
assert.equal(initialDelivery(owed, '1-1').node, '1-1')

// --- branches, dispositions, pending leaves only ---------------------------

const shaped = createTree('/tmp/whatever', '形', 'idea', '根')
addChildren(shaped, '1', ['枝', '叶'])
addChildren(shaped, '1-1', ['枝下'])
answerNode(shaped, '1', '枝')
// A pending leaf inside a branch is reached by descending, never the branch.
assert.equal(firstPendingLeaf(shaped, '1').id, '1-1-1')
// A deferred branch is skipped with its whole subtree.
setState(shaped, '1-1', 'deferred')
assert.equal(firstPendingLeaf(shaped, '1').id, '1-2')
// A rejected branch is skipped too.
setState(shaped, '1-2', 'rejected')
assert.equal(firstPendingLeaf(shaped, '1'), null)
assert.equal(nextDelivery(shaped, '1').kind, 'wrapup')

// --- regression ------------------------------------------------------------

const regress = createTree('/tmp/whatever', '回', 'idea', '根')
addChildren(regress, '1', ['一支', '兄弟'])
addChildren(regress, '1-1', ['支下'])
answerNode(regress, '1-1', '答了')
answerNode(regress, '1-1-1', '答了')
// The sibling of the answered node is the ordinary next question.
assert.equal(isRegression(regress, '1-1', '1-2'), false)
// The next pending inside the answered node is a continuation, not a regression.
const deeper = createTree('/tmp/whatever', '深', 'idea', '根')
addChildren(deeper, '1', ['一'])
answerNode(deeper, '1-1', '答了')
addChildren(deeper, '1-1', ['一之下'])
assert.equal(isRegression(deeper, '1-1', '1-1-1'), false)
// The sibling of an ancestor is a regression.
assert.equal(isRegression(regress, '1-1-1', '1-2'), true)
assert.equal(nextDelivery(regress, '1', '1-1-1').kind, 'regress')
assert.equal(nextDelivery(regress, '1', '1-1-1').node, '1-2')
assert.equal(nextDelivery(regress, '1', null).kind, 'ask')

// --- instructions ----------------------------------------------------------

const list = instructionFor(tree, { kind: 'list', node: '1-1' })
assert.ok(list.includes('「甲」'), 'the listing instruction names the node')
assert.ok(list.includes('问：'))
assert.ok(list.includes('不要调用任何工具'))

const afterTree = createTree('/tmp/whatever', '够', 'idea', '根')
addChildren(afterTree, '1', ['甲'])
answerNode(afterTree, '1-1', 'rife 4.6')
const after = instructionFor(afterTree, { kind: 'list', node: '1-1', after: true })
assert.ok(after.includes('刚答完'))
assert.ok(after.includes('rife 4.6'))
assert.ok(after.includes('够了，就只写：够了'))

const ask = instructionFor(tree, { kind: 'ask', node: '1-2' })
assert.ok(ask.includes('ask_user_question'))
assert.ok(ask.includes('「乙」'))
assert.ok(ask.includes('现在不考虑'))
assert.ok(ask.includes('不予回答'))
assert.ok(ask.includes('推荐项排最前'))
assert.ok(ask.includes('不要写 (Recommended)'), 'the mark would pre-select the option in a multi-select card')
assert.ok(ask.includes('multi_select'), 'the card tells the model that multi-select is on')
assert.ok(ask.includes('跳过：'), 'a covered question can be skipped before the card')

// The merged hand-off: after an answer the judgement and the next question
// travel together, so a round never spends a turn on a bare "够了".
const merged = instructionFor(tree, { kind: 'ask', node: '1-2', judge: '1-1' })
assert.ok(merged.includes('刚答完'))
assert.ok(merged.includes('不够，就列出还要追问的问题'))
assert.ok(merged.includes('ask_user_question'))
assert.ok(merged.includes('「乙」'))
assert.ok(merged.includes('选 A'), 'the judged answer travels with the hand-off')

const mergedWrap = instructionFor(tree, { kind: 'wrapup', node: '1', judge: '1-2' })
assert.ok(mergedWrap.includes('不够，就列出还要追问的问题'))
assert.ok(mergedWrap.includes('discussion.md'))
assert.ok(!mergedWrap.includes('这一支没有待定了。'), 'no settled claim before the judgement')

const back = instructionFor(regress, { kind: 'regress', node: '1-2', from: '1-1-1' })
assert.ok(back.includes('还成不成立'))
assert.ok(back.includes('不成立或已被前面的答案覆盖：只写一句「跳过：<为什么>」。'))
assert.ok(back.includes('1-1-1'))
assert.ok(back.includes('multi_select'))

// The merged regression: the same hand-off also carries the adequacy judgement,
// so returning to an ancestor's sibling costs no extra turn either.
const backMerged = instructionFor(regress, { kind: 'regress', node: '1-2', from: '1-1-1', judge: '1-1-1' })
assert.ok(backMerged.includes('刚答完'))
assert.ok(backMerged.includes('不够，就列出还要追问的问题'))
assert.ok(backMerged.includes('还成不成立'))
assert.ok(backMerged.includes('答了'))

const wrap = instructionFor(tree, { kind: 'wrapup', node: '1' })
assert.ok(wrap.includes('discussion.md'))
assert.ok(wrap.includes('.grill/试/'))

// The relocation step opens a round: it carries the user's topic and the round's
// normal first delivery, so one output either moves the round or does the work.
const locate = instructionFor(fresh, {
    kind: 'locate',
    node: '1',
    topic: '甲这件事',
    fallback: { kind: 'list', node: '1' },
})
assert.ok(locate.includes('甲这件事'))
assert.ok(locate.includes('定位到那里'))
assert.ok(locate.includes('label 只写「是」和「否」'))
assert.ok(locate.includes('列出这一层要讨论的全部问题'))
assert.ok(locate.includes('问：'))

console.log('drive.test.mjs: all assertions passed')
