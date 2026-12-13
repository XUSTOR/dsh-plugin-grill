import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
    addChildren,
    answerNode,
    cleanupRejected,
    createTree,
    derivedState,
    editAnswer,
    fileStem,
    getRecent,
    isComplete,
    listTrees,
    loadTree,
    mutateTree,
    nextChildId,
    pathOf,
    removeNode,
    saveTree,
    setRecent,
    setState,
} from '../lib/store.js'

const dir = mkdtempSync(join(tmpdir(), 'grill-store-'))
try {
    // A fresh tree has exactly one root, pending.
    const tree = createTree(dir, '壁纸补帧', 'idea', '壁纸补帧')
    assert.equal(tree.nodes.length, 1)
    assert.equal(tree.nodes[0].id, '1')
    assert.equal(derivedState(tree, '1'), 'pending')
    assert.equal(isComplete(tree), false)

    // Ids are allocated by the store, not by the model.
    assert.equal(nextChildId(tree, '1'), '1-1')
    const kids = addChildren(tree, '1', ['用哪版模型', '超分还是插帧'])
    assert.deepEqual(kids.map((n) => n.id), ['1-1', '1-2'])
    assert.equal(nextChildId(tree, '1'), '1-3')

    // A node with children is a proposition: it is decided by them, so it is
    // never "pending" itself. Pending belongs to leaves only.
    assert.equal(derivedState(tree, '1'), 'answered')
    assert.equal(derivedState(tree, '1-1'), 'pending')
    assert.equal(isComplete(tree), false)

    answerNode(tree, '1-1', 'rife 4.6')
    assert.equal(derivedState(tree, '1-1'), 'confirmed')
    assert.equal(derivedState(tree, '1'), 'answered')
    answerNode(tree, '1-2', '插帧')
    assert.equal(derivedState(tree, '1'), 'confirmed')
    assert.equal(isComplete(tree), true)

    // Deferred does not block completion, rejected survives until cleanup.
    setState(tree, '1-2', 'deferred')
    assert.equal(derivedState(tree, '1-2'), 'deferred')
    assert.equal(derivedState(tree, '1'), 'answered')
    assert.equal(isComplete(tree), true)
    addChildren(tree, '1-2', ['补一层'])
    assert.equal(derivedState(tree, '1-2'), 'deferred')
    assert.equal(isComplete(tree), false)
    setState(tree, '1-2-1', 'rejected')
    assert.equal(derivedState(tree, '1-2-1'), 'rejected')
    assert.equal(isComplete(tree), true)

    // Cleanup drops the rejected subtree for good.
    const removed = cleanupRejected(tree)
    assert.equal(removed, 1)
    assert.equal(tree.nodes.some((n) => n.id === '1-2-1'), false)

    // Removing a node removes its subtree.
    addChildren(tree, '1-1', ['再一层'])
    const before = tree.nodes.length
    assert.equal(removeNode(tree, '1-1'), 2)
    assert.equal(tree.nodes.length, before - 2)

    // Paths run from the root.
    addChildren(tree, '1', ['新的一支'])
    assert.deepEqual(pathOf(tree, '1-3').map((n) => n.id), ['1', '1-3'])

    // --- editing an answer retracts the layer grown from the old one --------

    const retract = createTree(dir, '撤', 'idea', '根')
    addChildren(retract, '1', ['甲'])
    answerNode(retract, '1-1', '旧答案')
    addChildren(retract, '1-1', ['旧答案长出来的题'])
    answerNode(retract, '1-1-1', '旧答案长出来的答')
    assert.equal(derivedState(retract, '1-1'), 'confirmed')

    const edited = editAnswer(retract, '1-1', '新答案')
    assert.equal(edited.node.state, 'pending')
    assert.equal(edited.node.answer, '新答案')
    assert.equal(edited.rejected, 1)
    assert.equal(retract.nodes.find((n) => n.id === '1-1-1').state, 'rejected')
    // The child is marked, not deleted: the panel's cleanup removes it.
    assert.equal(retract.nodes.some((n) => n.id === '1-1-1'), true)
    assert.equal(derivedState(retract, '1-1'), 'pending')

    // Saving the same text again is a no-op: nothing else is discarded.
    const again = editAnswer(retract, '1-1', '新答案')
    assert.equal(again.rejected, 0)
    assert.equal(retract.nodes.find((n) => n.id === '1-1-1').state, 'rejected')

    // Editing a pending node by hand simply answers it.
    const manual = createTree(dir, '手', 'idea', '根')
    addChildren(manual, '1', ['甲'])
    assert.equal(editAnswer(manual, '1-1', '手填').node.state, 'answered')
    saveTree(dir, retract)
    saveTree(dir, manual)

    // --- the file ----------------------------------------------------------

    saveTree(dir, tree)
    setRecent(dir, tree.title)
    assert.deepEqual(listTrees(dir).sort(), ['壁纸补帧', '撤', '手'].sort())
    assert.equal(loadTree(dir, '壁纸补帧').nodes.length, tree.nodes.length)
    assert.equal(getRecent(dir), '壁纸补帧')

    // The tree lives in its own folder, next to its wrap-up file.
    assert.equal(existsSync(join(dir, '.grill', '壁纸补帧', 'tree.json')), true)

    // A read-modify-write helper replays on a stale copy instead of losing it.
    const first = mutateTree(dir, '壁纸补帧', (fresh) => {
        addChildren(fresh, '1', ['并发'])
        return true
    })
    assert.notEqual(first, null)
    const stale = loadTree(dir, '壁纸补帧')
    const second = mutateTree(dir, '壁纸补帧', (fresh) => {
        addChildren(fresh, '1', ['再并发'])
        return true
    })
    assert.notEqual(second, null)
    assert.equal(loadTree(dir, '壁纸补帧').nodes.some((n) => n.id === '1-4'), true)
    assert.equal(stale.rev < loadTree(dir, '壁纸补帧').rev, true)

    // A tree written by the old layout is migrated on the next listing.
    writeFileSync(
        join(dir, '.grill', '旧树.json'),
        JSON.stringify({ version: 1, title: '旧树', mode: 'idea', nodes: [] }),
        'utf8',
    )
    const titles = listTrees(dir)
    assert.equal(titles.includes('旧树'), true)
    assert.equal(existsSync(join(dir, '.grill', '旧树.json')), false)
    assert.equal(existsSync(join(dir, '.grill', '旧树', 'tree.json')), true)

    // Illegal file characters are replaced, not passed through.
    assert.equal(fileStem('a/b:c*d'), 'a_b_c_d')
    assert.equal(fileStem('   '), 'tree')

    console.log('store.test.mjs: all assertions passed')
} finally {
    rmSync(dir, { recursive: true, force: true })
}
