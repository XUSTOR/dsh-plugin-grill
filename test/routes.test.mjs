import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHandler, rowsOf, treePayload } from '../lib/routes.js'
import {
    addChildren,
    answerNode,
    createTree,
    getRecent,
    loadTree,
    saveTree,
    setRecent,
    setState,
} from '../lib/store.js'

const dir = mkdtempSync(join(tmpdir(), 'grill-routes-'))
try {
    const tree = createTree(dir, '壁纸补帧', 'idea', '壁纸补帧')
    addChildren(tree, '1', ['用哪版模型', '超分还是插帧', '第三条'])
    answerNode(tree, '1-1', 'rife 4.6')
    addChildren(tree, '1-1', ['由旧答案长出来的'])
    answerNode(tree, '1-1-1', '旧答')
    saveTree(dir, tree)
    setRecent(dir, '壁纸补帧')

    const state = { dir, tree: null, live: true }
    let runningRound = null
    let halted = 0
    const call = (method, url, body) =>
        new Promise((resolve) => {
            const listeners = {}
            const req = {
                url,
                method,
                on: (name, fn) => {
                    listeners[name] = fn
                    return req
                },
                destroy() {},
            }
            let status = 0
            const payload = []
            const res = {
                writeHead(code) {
                    status = code
                },
                end(bytes) {
                    if (bytes) payload.push(bytes)
                    resolve({ status, body: payload.length > 0 ? JSON.parse(payload[0].toString('utf8')) : null })
                },
            }
            const handler = createHandler(
                () => ({ ...state, tree: loadTree(dir, '壁纸补帧') }),
                undefined,
                undefined,
                () => runningRound,
                () => {
                    halted += 1
                },
            )
            const pending = handler(req, res)
            if (body !== undefined) {
                listeners.data(Buffer.from(JSON.stringify(body)))
                listeners.end()
            }
            void pending
        })

    // Reads.
    const treeRes = await call('GET', '/dsh-plugin-grill/tree')
    assert.equal(treeRes.status, 200)
    assert.equal(treeRes.body.tree.title, '壁纸补帧')
    assert.equal(treeRes.body.rows.length, 5)
    assert.equal(treeRes.body.live, true)
    assert.equal(treeRes.body.rows.find((row) => row.id === '1-1').state, 'confirmed')
    assert.equal(treeRes.body.rows.find((row) => row.id === '1-1-1').state, 'confirmed')

    const listRes = await call('GET', '/dsh-plugin-grill/trees')
    assert.deepEqual(listRes.body.trees, ['壁纸补帧'])
    assert.equal(listRes.body.current, '壁纸补帧')

    // The tree page creates trees: success once, conflict the second time.
    const created = await call('POST', '/dsh-plugin-grill/create', { title: '新树' })
    assert.equal(created.status, 200)
    assert.equal(loadTree(dir, '新树').nodes.length, 1)
    assert.equal(loadTree(dir, '新树').mode, 'idea')
    const conflict = await call('POST', '/dsh-plugin-grill/create', { title: '新树' })
    assert.equal(conflict.status, 409)

    // Two edits racing: both must survive. The panel and a running round write
    // the same file, and a plain read-modify-write lost one of them silently.
    await Promise.all([
        call('POST', '/dsh-plugin-grill/state', { id: '1-2', state: 'answered' }),
        call('POST', '/dsh-plugin-grill/answer', { id: '1-3', answer: '并发写进来的答案' }),
    ])
    const afterRace = loadTree(dir, '壁纸补帧')
    assert.equal(afterRace.nodes.find((n) => n.id === '1-2').state, 'answered')
    assert.equal(afterRace.nodes.find((n) => n.id === '1-3').answer, '并发写进来的答案')

    const openExisting = await call('POST', '/dsh-plugin-grill/open', { title: '壁纸补帧', mode: 'judge' })
    assert.equal(openExisting.status, 200)
    assert.equal(loadTree(dir, '壁纸补帧').mode, 'judge')

    const openMissing = await call('POST', '/dsh-plugin-grill/open', { title: '不存在的树', mode: 'idea' })
    assert.equal(openMissing.status, 404)
    assert.equal(loadTree(dir, '不存在的树'), null)

    // Focus is persisted into the tree file, not just the browser.
    const focusRes = await call('POST', '/dsh-plugin-grill/focus', { id: '1-1' })
    assert.equal(focusRes.body.focus, '1-1')
    assert.equal(loadTree(dir, '壁纸补帧').focus, '1-1')

    // The payload carries structured detail for the selected node.
    const focusedRes = await call('GET', '/dsh-plugin-grill/tree')
    assert.equal(focusedRes.body.focused.id, '1-1')
    assert.deepEqual(focusedRes.body.focused.path.map((step) => step.id), ['1'])
    assert.equal(focusedRes.body.focused.title, '用哪版模型')
    assert.equal(focusedRes.body.focused.answer, 'rife 4.6')

    // DESIGN.md §10: editing an answered node puts it back into pending and
    // marks the layer grown from the old answer as rejected — not deleted.
    const editRes = await call('POST', '/dsh-plugin-grill/answer', { id: '1-1', answer: '改成只看不改' })
    assert.equal(editRes.status, 200)
    assert.equal(editRes.body.state, 'pending')
    assert.equal(editRes.body.rejected, 1)
    const edited = loadTree(dir, '壁纸补帧')
    assert.equal(edited.nodes.find((n) => n.id === '1-1').answer, '改成只看不改')
    assert.equal(edited.nodes.find((n) => n.id === '1-1').state, 'pending')
    assert.equal(edited.nodes.find((n) => n.id === '1-1-1').state, 'rejected')
    assert.equal(edited.nodes.some((n) => n.id === '1-1-1'), true, 'the layer is kept until cleanup')

    // State changes land on disk.
    const stateRes = await call('POST', '/dsh-plugin-grill/state', { id: '1-2', state: 'deferred' })
    assert.equal(stateRes.body.state, 'deferred')
    assert.equal(loadTree(dir, '壁纸补帧').nodes.find((n) => n.id === '1-2').state, 'deferred')

    // A bad state is refused.
    const bad = await call('POST', '/dsh-plugin-grill/state', { id: '1-2', state: 'nonsense' })
    assert.equal(bad.status, 400)

    // Deleting a node takes its subtree with it.
    setState(loadTree(dir, '壁纸补帧'), '1-3', 'rejected')
    const del = await call('POST', '/dsh-plugin-grill/remove', { id: '1-3' })
    assert.equal(del.body.removed, 1)
    assert.equal(loadTree(dir, '壁纸补帧').nodes.some((n) => n.id === '1-3'), false)

    // Cleanup clears rejected nodes and their subtrees.
    const tree2 = loadTree(dir, '壁纸补帧')
    setState(tree2, '1-1', 'rejected')
    saveTree(dir, tree2)
    const clean = await call('POST', '/dsh-plugin-grill/cleanup', {})
    assert.equal(clean.body.removed, 2)
    assert.equal(loadTree(dir, '壁纸补帧').nodes.some((n) => n.id === '1-1'), false)

    // Renaming from a tab moves the folder and the title; a project whose
    // "recent" pointer named the old title follows the rename.
    await call('POST', '/dsh-plugin-grill/select', { title: '新树' })
    assert.equal(getRecent(dir), '新树')
    const renamed = await call('POST', '/dsh-plugin-grill/rename', { title: '新树', next: '改名后的树' })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.body.title, '改名后的树')
    assert.equal(loadTree(dir, '新树'), null)
    assert.equal(loadTree(dir, '改名后的树').title, '改名后的树')
    assert.equal(getRecent(dir), '改名后的树')

    // A name already taken is refused and nothing moves.
    const taken = await call('POST', '/dsh-plugin-grill/rename', { title: '改名后的树', next: '壁纸补帧' })
    assert.equal(taken.status, 409)
    assert.equal(loadTree(dir, '改名后的树') !== null, true)

    // Deleting removes the folder entirely and moves the recent pointer on.
    const dropped = await call('POST', '/dsh-plugin-grill/delete', { title: '改名后的树' })
    assert.equal(dropped.status, 200)
    assert.equal(loadTree(dir, '改名后的树'), null)
    assert.equal(existsSync(join(dir, '.grill', '改名后的树')), false)
    assert.equal(getRecent(dir), '壁纸补帧')
    assert.equal((await call('POST', '/dsh-plugin-grill/delete', { title: '改名后的树' })).status, 404)

    // A tree a round is driving cannot be renamed underneath it; forcing the
    // rename stops that round first.
    saveTree(dir, createTree(dir, '走轮中的树', 'idea', '走轮中的树'))
    runningRound = { tree: '走轮中的树' }
    const blockedRename = await call('POST', '/dsh-plugin-grill/rename', {
        title: '走轮中的树',
        next: '另一个名字',
    })
    assert.equal(blockedRename.status, 409)
    assert.equal(blockedRename.body.detail, 'round')
    assert.equal(loadTree(dir, '走轮中的树') !== null, true)
    assert.equal(halted, 0)
    const forcedRename = await call('POST', '/dsh-plugin-grill/rename', {
        title: '走轮中的树',
        next: '另一个名字',
        force: true,
    })
    assert.equal(forcedRename.status, 200)
    assert.equal(halted, 1)
    assert.equal(loadTree(dir, '另一个名字').title, '另一个名字')
    runningRound = null

    // Deleting a tree a round is driving is gated the same way.
    saveTree(dir, createTree(dir, '再走一轮', 'idea', '再走一轮'))
    runningRound = { tree: '再走一轮' }
    const blockedDelete = await call('POST', '/dsh-plugin-grill/delete', { title: '再走一轮' })
    assert.equal(blockedDelete.status, 409)
    assert.equal(blockedDelete.body.detail, 'round')
    assert.equal(loadTree(dir, '再走一轮') !== null, true)
    const forcedDelete = await call('POST', '/dsh-plugin-grill/delete', { title: '再走一轮', force: true })
    assert.equal(forcedDelete.status, 200)
    assert.equal(loadTree(dir, '再走一轮'), null)
    assert.equal(halted, 2)
    runningRound = null

    // Unknown route.
    assert.equal((await call('GET', '/dsh-plugin-grill/nope')).status, 404)
    // Payload helpers still behave.
    assert.equal(treePayload(null).tree, null)
    assert.equal(rowsOf(loadTree(dir, '壁纸补帧'))[0].id, '1')

    // A focus that pointed inside a deleted subtree is cleared, not left dangling.
    const t3 = loadTree(dir, '壁纸补帧')
    addChildren(t3, '1', ['丁'])
    addChildren(t3, '1-3', ['戊'])
    saveTree(dir, t3)
    const deepFocus = await call('POST', '/dsh-plugin-grill/focus', { id: '1-3-1' })
    assert.equal(deepFocus.status, 200)
    await call('POST', '/dsh-plugin-grill/remove', { id: '1-3' })
    assert.equal(loadTree(dir, '壁纸补帧').focus, null)
    assert.equal(loadTree(dir, '壁纸补帧').nodes.some((n) => n.id === '1-3-1'), false)
    console.log('routes.test.mjs: all assertions passed')
} finally {
    rmSync(dir, { recursive: true, force: true })
}
