import assert from 'node:assert/strict'

import { parseGrillInput } from '../lib/index.js'
import { renderNode, renderSkeleton, STATE_LABEL } from '../lib/skeleton.js'
import { addChildren, answerNode, createTree, setState } from '../lib/store.js'

// --- the command argument ------------------------------------------------

// The mode lives in the command name, so the argument is only this round's topic.
assert.deepEqual(parseGrillInput(''), { topic: '' })
assert.deepEqual(parseGrillInput('   '), { topic: '' })
assert.deepEqual(parseGrillInput('壁纸补帧'), { topic: '壁纸补帧' })
assert.deepEqual(parseGrillInput('  壁纸 补帧 '), { topic: '壁纸 补帧' })

// --- the skeleton ---------------------------------------------------------

const tree = createTree('/tmp', '壁纸补帧', 'idea', '壁纸补帧')
addChildren(tree, '1', ['用哪版模型', '超分还是插帧'])
answerNode(tree, '1-1', 'rife 4.6')
tree.focus = '1-2'

const skeleton = renderSkeleton(tree, 'idea')
assert.match(skeleton, /树：壁纸补帧（发散，建树）/)
assert.match(skeleton, /命题：1-2/)
assert.match(skeleton, /1-1  确定  用哪版模型  —  答：rife 4\.6/)
assert.match(skeleton, /1-2  待定  超分还是插帧/)
assert.match(skeleton, /1 已答/) // the proposition with one confirmed child is not 确定
// The plugin writes the tree, so the skeleton does not send the model to tools.
assert.equal(/grill_/.test(skeleton), false, 'no grill_* tool is offered')
assert.equal(/decisions\.md|open\.md/.test(skeleton), false, 'the deleted wrap-up files are gone')
// The tree is the skeleton; the task text comes from instructionFor().
assert.equal(/ask_user_question|discussion\.md/.test(skeleton), false, 'no task text in the skeleton')

// The round's proposition can differ from the panel's selection.
const pinned = renderSkeleton(tree, 'idea', '1-1')
assert.match(pinned, /命题：1-1/)

// Narrowing swaps the heading, not the tree.
const narrow = renderSkeleton(tree, 'judge')
assert.match(narrow, /收窄，剪枝/)
assert.equal(/grill_reject/.test(narrow), false, 'narrowing is described, not delegated')

// A deferred node shows as 暂缓, and it is not part of the pending count.
setState(tree, '1-2', 'deferred')
assert.match(renderSkeleton(tree, 'idea'), /1-2  暂缓  超分还是插帧/)

// --- one node -------------------------------------------------------------

const detail = renderNode(tree, '1-1')
assert.match(detail, /节点 1-1/)
assert.match(detail, /路径：1 壁纸补帧 → 1-1/)
assert.match(detail, /问题：（还没问过）/)
assert.match(detail, /答案：rife 4\.6/)
assert.match(detail, /子节点：无/)

assert.equal(STATE_LABEL.confirmed, '确定')
assert.equal(STATE_LABEL.deferred, '暂缓')

console.log('skeleton.test.mjs: all assertions passed')
