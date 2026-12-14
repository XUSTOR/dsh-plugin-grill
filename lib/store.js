/**
 * The grill tree on disk.
 *
 * A project owns one tree, one file, under `<project>/.grill/<title>.json`. The
 * file is authoritative: the conversation is process, the tree is the result.
 * Every mutation writes immediately, because a panel edit has no "round end" to
 * wait for.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

/** Directory name inside a project. */
export const GRILL_DIR = '.grill'

/** States a node can hold on disk. "confirmed" is derived, never stored. */
export const STATES = ['pending', 'answered', 'deferred', 'rejected']

/** Where the last opened tree is remembered, per project. */
const RECENT_FILE = 'recent.json'

/** Sanitize a title into a file name that is stable on Windows. */
export function fileStem(title) {
    const cleaned = String(title ?? '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
    return cleaned.length > 0 ? cleaned.slice(0, 80) : 'tree'
}

/** Absolute path of a tree folder. */
export function treeDir(projectDir, title) {
    return join(projectDir, GRILL_DIR, fileStem(title))
}

/** Absolute path of a tree's data file, inside its own folder. */
export function treePath(projectDir, title) {
    return join(treeDir(projectDir, title), 'tree.json')
}

/** Create the `.grill` directory when missing. */
function ensureDir(projectDir) {
    const dir = join(projectDir, GRILL_DIR)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    return dir
}

/**
 * Move a tree written by the old layout (`.grill/<title>.json`) into the folder
 * layout (`.grill/<title>/tree.json`). Idempotent.
 */
function migrateOne(projectDir, name) {
    const stem = name.slice(0, -5)
    const from = join(projectDir, GRILL_DIR, name)
    const to = treePath(projectDir, stem)
    try {
        if (!existsSync(from) || existsSync(to)) return
        const dir = treeDir(projectDir, stem)
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
        renameSync(from, to)
    } catch {
        /* a failed migration leaves the old file in place */
    }
}

/** Migrate every old-layout tree in the project. */
export function migrate(projectDir) {
    try {
        const dir = join(projectDir, GRILL_DIR)
        if (!existsSync(dir)) return
        for (const name of readdirSync(dir)) {
            if (!name.endsWith('.json') || name === RECENT_FILE) continue
            migrateOne(projectDir, name)
        }
    } catch {
        /* nothing to migrate */
    }
}

/** Titles of the trees that exist in this project. */
export function listTrees(projectDir) {
    try {
        const dir = join(projectDir, GRILL_DIR)
        if (!existsSync(dir)) return []
        migrate(projectDir)
        const titles = []
        for (const name of readdirSync(dir)) {
            if (name === RECENT_FILE) continue
            if (name.endsWith('.json')) {
                titles.push(name.slice(0, -5))
                continue
            }
            if (existsSync(join(dir, name, 'tree.json'))) titles.push(name)
        }
        return titles
    } catch {
        return []
    }
}

/** Load one tree, or null when it does not exist. */
export function loadTree(projectDir, title) {
    try {
        const path = treePath(projectDir, title)
        if (!existsSync(path)) return null
        const tree = JSON.parse(readFileSync(path, 'utf8'))
        if (!tree || !Array.isArray(tree.nodes)) return null
        return tree
    } catch {
        return null
    }
}

/** Write the tree atomically: temp file, then rename. */
export function saveTree(projectDir, tree) {
    const dir = treeDir(projectDir, tree.title)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const path = join(dir, 'tree.json')
    const temp = `${path}.tmp`
    // Every write bumps `rev`. `updatedAt` cannot carry this: two writes in the
    // same millisecond produce the same ISO string, and the optimistic check in
    // the routes would then treat a concurrent write as no change at all.
    tree.rev = Number.isInteger(tree.rev) ? tree.rev + 1 : 1
    writeFileSync(temp, JSON.stringify(tree, null, 2), 'utf8')
    renameSync(temp, path)
    return path
}

/**
 * Read-modify-write with an optimistic revision check.
 *
 * The panel and the running round both write this file. Saving a tree read a
 * moment ago would silently drop whichever change landed in between, so the
 * file's `rev` is compared before writing and the change is replayed on a fresh
 * copy when it moved.
 *
 * @param {string} projectDir Project directory.
 * @param {string} title Tree title.
 * @param {(tree: object) => any} apply Mutation; return `false` to abort.
 * @returns {{tree: object, result: any}|null} Mutated tree and the mutation result.
 */
export function mutateTree(projectDir, title, apply) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const tree = loadTree(projectDir, title)
        if (tree === null) return null
        const base = Number.isInteger(tree.rev) ? tree.rev : 0
        const result = apply(tree)
        if (result === false) return null
        const current = loadTree(projectDir, title)
        if (current !== null && (Number.isInteger(current.rev) ? current.rev : 0) !== base) continue
        saveTree(projectDir, tree)
        return { tree, result }
    }
    return null
}

/** Read the recent record: `{title, round}`; an unreadable file reads empty. */
function readRecent(projectDir) {
    try {
        const path = join(projectDir, GRILL_DIR, RECENT_FILE)
        if (!existsSync(path)) return {}
        const data = JSON.parse(readFileSync(path, 'utf8'))
        return typeof data === 'object' && data !== null ? data : {}
    } catch {
        return {}
    }
}

/** Write the recent record, best effort. */
function writeRecent(projectDir, record) {
    try {
        ensureDir(projectDir)
        writeFileSync(join(projectDir, GRILL_DIR, RECENT_FILE), JSON.stringify(record), 'utf8')
    } catch {
        /* remembering is best-effort */
    }
}

/** Remember which tree this project was last working on, keeping any live round. */
export function setRecent(projectDir, title) {
    const record = readRecent(projectDir)
    record.title = String(title)
    writeRecent(projectDir, record)
}

/** Title of the tree last worked on, or null. */
export function getRecent(projectDir) {
    const record = readRecent(projectDir)
    return typeof record.title === 'string' ? record.title : null
}

/**
 * Remember the round driving this project, so a restart resumes the delivery
 * instead of losing it.
 *
 * Only the round's identity and the delivery are durable: attempt counters, the
 * card id and the wake message belong to the running process and are rebuilt
 * when the delivery is handed out again.
 */
export function saveRound(projectDir, round) {
    const record = readRecent(projectDir)
    const awaiting = round.awaiting
    record.round = {
        active: round.active === true,
        agentId: round.agentId,
        treeTitle: round.treeTitle,
        focus: round.focus,
        topic: round.topic,
        startedAt: round.startedAt,
        awaiting: awaiting === null || awaiting === undefined
            ? null
            : {
                  kind: awaiting.kind,
                  node: awaiting.node,
                  ...(awaiting.judge === undefined ? {} : { judge: awaiting.judge }),
                  ...(awaiting.clarified === true ? { clarified: true } : {}),
                  ...(awaiting.fallback === undefined ? {} : { fallback: awaiting.fallback }),
                  ...(awaiting.topic === undefined ? {} : { topic: awaiting.topic }),
                  ...(awaiting.after === true ? { after: true } : {}),
                  ...(awaiting.from === undefined ? {} : { from: awaiting.from }),
              },
    }
    writeRecent(projectDir, record)
}

/** Drop the remembered round; the tree stays. */
export function clearRound(projectDir) {
    const record = readRecent(projectDir)
    if (record.round === undefined) return
    delete record.round
    writeRecent(projectDir, record)
}

/** The round remembered for this project, or null. */
export function getRound(projectDir) {
    const record = readRecent(projectDir)
    return typeof record.round === 'object' && record.round !== null ? record.round : null
}

/**
 * Delete a tree folder, including its discussion and any other notes in it.
 *
 * The project's "recent" pointer is moved to another tree (or cleared) when it
 * named this one, so the next round does not start on a tree that is gone.
 *
 * @returns {boolean} True when a tree was removed.
 */
export function removeTree(projectDir, title) {
    const dir = treeDir(projectDir, title)
    if (!existsSync(join(dir, 'tree.json'))) return false
    try {
        rmSync(dir, { recursive: true, force: true })
    } catch {
        return false
    }
    if (getRecent(projectDir) === title) {
        const remaining = listTrees(projectDir)
        if (remaining.length > 0) setRecent(projectDir, remaining[0])
        else {
            try {
                rmSync(join(projectDir, GRILL_DIR, RECENT_FILE), { force: true })
            } catch {
                /* best effort */
            }
        }
    }
    return true
}

/**
 * Rename a tree: the folder moves, the title inside the file follows, and the
 * project's "recent" pointer follows the old title.
 *
 * @returns {{title: string}|{error: 'missing'|'exists'}}
 */
export function renameTree(projectDir, title, nextTitle) {
    const stem = fileStem(nextTitle)
    const from = treeDir(projectDir, title)
    if (!existsSync(join(from, 'tree.json'))) return { error: 'missing' }
    const to = treeDir(projectDir, stem)
    if (from === to) return { title: stem }
    if (existsSync(to)) return { error: 'exists' }
    try {
        renameSync(from, to)
    } catch {
        return { error: 'exists' }
    }
    const tree = loadTree(projectDir, stem)
    if (tree === null) return { error: 'missing' }
    tree.title = stem
    saveTree(projectDir, tree)
    if (getRecent(projectDir) === title) setRecent(projectDir, stem)
    return { title: stem }
}

/** A fresh tree with one root node. */
export function createTree(projectDir, title, mode, rootTitle) {
    const now = new Date().toISOString()
    return {
        version: 1,
        title,
        mode,
        focus: null,
        createdAt: now,
        updatedAt: now,
        nodes: [
            {
                id: '1',
                parent: null,
                title: rootTitle ?? title,
                question: '',
                answer: '',
                state: 'pending',
            },
        ],
    }
}

/** All nodes indexed by id. */
export function index(tree) {
    const map = new Map()
    for (const node of tree.nodes ?? []) map.set(node.id, node)
    return map
}

/** Direct children of a node, in id order. */
export function childrenOf(tree, id) {
    return (tree.nodes ?? []).filter((node) => node.parent === id)
}

/** Ancestor chain from root to the node. */
export function pathOf(tree, id) {
    const byId = index(tree)
    const chain = []
    let cursor = byId.get(id)
    let guard = 0
    while (cursor !== undefined && guard < 100) {
        chain.unshift(cursor)
        cursor = cursor.parent === null ? undefined : byId.get(cursor.parent)
        guard += 1
    }
    return chain
}

/**
 * Derived state of one node.
 *
 * A node is a proposition, not a question: once it has children it is decided by
 * them, never by an answer of its own. A branch is `confirmed` when every child
 * that is still live is confirmed, and `answered` while it still has work below
 * it. `pending` is a question: a leaf that is not answered yet, or a node whose
 * whole layer was discarded and is waiting to be asked again.
 *
 * @param {object} tree Loaded tree.
 * @param {string} id Node id.
 * @param {Set<string>} [seen] Cycle guard.
 * @returns {'pending'|'answered'|'confirmed'|'deferred'|'rejected'} Derived state.
 */
export function derivedState(tree, id, seen = new Set()) {
    const byId = index(tree)
    const node = byId.get(id)
    if (node === undefined) return 'pending'
    if (node.state === 'rejected') return 'rejected'
    if (node.state === 'deferred') return 'deferred'

    const children = childrenOf(tree, id)
    const live = children.filter((child) => child.state !== 'rejected')
    // A node whose layer was entirely discarded is a question again: the panel
    // retracts the answer, keeps the discarded children as stakes, and the next
    // round asks the node once more.
    if (live.length === 0) return node.state === 'answered' ? 'confirmed' : 'pending'

    if (seen.has(id)) return 'confirmed'
    seen.add(id)
    for (const child of live) {
        if (derivedState(tree, child.id, seen) !== 'confirmed') return 'answered'
    }
    return 'confirmed'
}

/** Whether the whole tree is done: no node is pending. */
export function isComplete(tree) {
    return (tree.nodes ?? []).every((node) => derivedState(tree, node.id) !== 'pending')
}

/** Next free id under a parent (`1` → `1-1`, `1-2`, …). */
export function nextChildId(tree, parentId) {
    const siblings = childrenOf(tree, parentId)
    let max = 0
    for (const sibling of siblings) {
        const tail = sibling.id.slice(sibling.id.lastIndexOf('-') + 1)
        const value = Number.parseInt(tail, 10)
        if (Number.isFinite(value) && value > max) max = value
    }
    return parentId === null ? String(max + 1) : `${parentId}-${max + 1}`
}

/** Append children under a node and return the new nodes. */
export function addChildren(tree, parentId, titles) {
    const created = []
    for (const title of titles) {
        const id = nextChildId(tree, parentId)
        const node = {
            id,
            parent: parentId,
            title: String(title ?? '').trim() || id,
            question: '',
            answer: '',
            state: 'pending',
        }
        tree.nodes.push(node)
        created.push(node)
    }
    tree.updatedAt = new Date().toISOString()
    return created
}

/** Set one node's answer and state. */
export function answerNode(tree, id, answer, state = 'answered') {
    const node = index(tree).get(id)
    if (node === undefined) return null
    node.answer = String(answer ?? '')
    node.state = STATES.includes(state) ? state : 'answered'
    tree.updatedAt = new Date().toISOString()
    return node
}

/**
 * Replace an answer from the panel.
 *
 * DESIGN.md §10: editing an answered node puts that node back into `pending`,
 * and the layer grown from the old answer is discarded as a whole — marked
 * `rejected`, not deleted. The panel's "clean rejected" action is what really
 * removes it. A node that was never answered is simply answered by hand.
 *
 * @returns {{node: object, rejected: number}|null} The node and how many direct
 *   children were discarded, or null when the node does not exist.
 */
export function editAnswer(tree, id, answer) {
    const node = index(tree).get(id)
    if (node === undefined) return null
    const text = String(answer ?? '')

    if (node.state !== 'answered') {
        node.answer = text
        node.state = text.length > 0 ? 'answered' : node.state
        tree.updatedAt = new Date().toISOString()
        return { node, rejected: 0 }
    }

    if (text === String(node.answer ?? '')) return { node, rejected: 0 }

    node.answer = text
    node.state = 'pending'
    let rejected = 0
    for (const child of childrenOf(tree, id)) {
        if (child.state === 'rejected') continue
        child.state = 'rejected'
        rejected += 1
    }
    tree.updatedAt = new Date().toISOString()
    return { node, rejected }
}

/** Record the question text of a node once the model asks it. */
export function setQuestion(tree, id, question) {
    const node = index(tree).get(id)
    if (node === undefined) return null
    node.question = String(question ?? '')
    tree.updatedAt = new Date().toISOString()
    return node
}

/** Change a node's state directly (used by the panel). */
export function setState(tree, id, state) {
    const node = index(tree).get(id)
    if (node === undefined) return null
    if (!STATES.includes(state)) return null
    node.state = state
    tree.updatedAt = new Date().toISOString()
    return node
}

/** Remove one node and its whole subtree. */
export function removeNode(tree, id) {
    const doomed = new Set([id])
    let grew = true
    while (grew) {
        grew = false
        for (const node of tree.nodes) {
            if (node.parent !== null && doomed.has(node.parent) && !doomed.has(node.id)) {
                doomed.add(node.id)
                grew = true
            }
        }
    }
    const before = tree.nodes.length
    tree.nodes = tree.nodes.filter((node) => !doomed.has(node.id))
    if (tree.focus !== null && tree.nodes.every((node) => node.id !== tree.focus)) tree.focus = null
    tree.updatedAt = new Date().toISOString()
    return before - tree.nodes.length
}

/** Drop every rejected node and its subtree. */
export function cleanupRejected(tree) {
    let removed = 0
    let again = true
    while (again) {
        again = false
        const rejected = tree.nodes.filter((node) => node.state === 'rejected')
        if (rejected.length === 0) break
        for (const node of rejected) {
            removed += removeNode(tree, node.id)
            again = true
        }
    }
    return removed
}
