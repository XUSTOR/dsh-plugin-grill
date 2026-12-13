/**
 * Views for the tree page.
 *
 * The page lives inside one conversation and names its workspace on every
 * request; the routes never keep a project of their own. Selecting a tree writes
 * that project's "recent" pointer, which is what the commands read.
 */

import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { renderNode } from './skeleton.js'
import {
    childrenOf,
    cleanupRejected,
    createTree,
    derivedState,
    editAnswer,
    index,
    listTrees,
    loadTree,
    removeNode,
    removeTree,
    renameTree,
    saveTree,
    setRecent,
    setState,
} from './store.js'

/** Structured detail of one node, for the page's detail pane. */
export function nodeDetail(tree, id) {
    if (tree === null || typeof id !== 'string') return null
    const byId = index(tree)
    const node = byId.get(id)
    if (node === undefined) return null
    const path = []
    let cursor = node
    let guard = 0
    while (cursor.parent !== null && guard < 100) {
        cursor = byId.get(cursor.parent)
        if (cursor === undefined) break
        path.unshift({ id: cursor.id, title: String(cursor.title ?? '') })
        guard += 1
    }
    return {
        id: node.id,
        title: String(node.title ?? ''),
        state: derivedState(tree, node.id),
        question: String(node.question ?? ''),
        answer: String(node.answer ?? ''),
        path,
        children: childrenOf(tree, node.id).map((child) => ({
            id: child.id,
            title: String(child.title ?? ''),
            state: derivedState(tree, child.id),
        })),
    }
}

/** Prefix served by the host. */
export const BASE = '/dsh-plugin-grill'

/** Flatten a tree into the rows the page draws. */
export function rowsOf(tree) {
    const rows = []
    const walk = (node, depth) => {
        rows.push({
            id: node.id,
            parent: node.parent,
            depth,
            title: String(node.title ?? ''),
            state: derivedState(tree, node.id),
        })
        for (const child of childrenOf(tree, node.id)) walk(child, depth + 1)
    }
    for (const root of childrenOf(tree, null)) walk(root, 0)
    return rows
}

/** The payload the page polls. */
export function treePayload(tree, live = false) {
    if (tree === null) return { tree: null, live: false }
    return {
        tree: {
            title: tree.title,
            mode: tree.mode,
            focus: tree.focus ?? null,
            updatedAt: tree.updatedAt ?? null,
        },
        rows: rowsOf(tree),
        detail: tree.focus ? renderNode(tree, tree.focus) : '',
        focused: nodeDetail(tree, tree.focus),
        live,
    }
}

/** Read a JSON body, bounded and tolerant. */
function readBody(req) {
    return new Promise((resolve) => {
        let size = 0
        const chunks = []
        req.on('data', (chunk) => {
            size += chunk.length
            if (size > 64_000) {
                resolve(null)
                req.destroy()
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => {
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch {
                resolve(null)
            }
        })
        req.on('error', () => resolve(null))
    })
}

/**
 * @param {(url: URL) => {dir: string | null, tree: object | null}} getState Project for one request.
 * @param {(dir: string | null, active: boolean) => void} [setPageVisible] Called when a page says it is on screen.
 * @param {(dir: string | null) => boolean} [isPageVisible] Whether that workspace's page is on screen.
 * @param {(dir: string | null) => {tree: string | null} | null} [currentRound] The round driving that workspace, if any.
 * @param {(dir: string | null) => void} [haltRound] Stop the round driving that workspace.
 */
export function createHandler(getState, setPageVisible, isPageVisible, currentRound, haltRound) {
    return async function handle(req, res) {
        const send = (code, body) => {
            try {
                const bytes = Buffer.from(JSON.stringify(body))
                res.writeHead(code, {
                    'Content-Type': 'application/json; charset=utf-8',
                    'Cache-Control': 'no-store',
                    'Content-Length': bytes.length,
                })
                res.end(bytes)
            } catch {
                /* connection gone */
            }
        }
        try {
            const url = new URL(String(req?.url ?? '/'), 'http://localhost')
            const pathname = url.pathname
            const route = pathname.startsWith(BASE) ? pathname.slice(BASE.length) : pathname
            const state = getState(url) ?? {}
            const dir = typeof state.dir === 'string' ? state.dir : null
            const method = req?.method

            if (route === '/tree' && method === 'GET') {
                const payload = treePayload(state.tree ?? null, state.live === true)
                payload.pageVisible = typeof isPageVisible === 'function' ? isPageVisible(dir) : false
                return send(200, payload)
            }

            // The page announces itself so the host can read the next message as
            // an instruction about the tree instead of ordinary chat.
            if (route === '/view' && method === 'POST') {
                const body = await readBody(req)
                if (typeof setPageVisible === 'function') setPageVisible(dir, body?.active === true)
                return send(200, { ok: true, active: typeof isPageVisible === 'function' ? isPageVisible(dir) : false })
            }

            if (route === '/trees' && method === 'GET') {
                return send(200, {
                    trees: dir === null ? [] : listTrees(dir),
                    current: state.tree?.title ?? null,
                })
            }

            if (route === '/select' && method === 'POST') {
                const body = await readBody(req)
                const title = typeof body?.title === 'string' ? body.title.trim() : ''
                if (dir === null || title.length === 0) return send(400, { ok: false, detail: 'bad request' })
                if (loadTree(dir, title) === null) return send(404, { ok: false, detail: 'no such tree' })
                setRecent(dir, title)
                return send(200, { ok: true, current: title })
            }

            /**
             * Create a tree from the tree page.
             *
             * The page owns the choice of tree, so creation lives here too; the
             * commands only act on whatever the page has selected.
             */
            if (route === '/create' && method === 'POST') {
                const body = await readBody(req)
                const title = typeof body?.title === 'string' ? body.title.trim() : ''
                if (dir === null || title.length === 0) return send(400, { ok: false, detail: 'bad request' })
                if (loadTree(dir, title) !== null) return send(409, { ok: false, detail: 'exists' })
                const created = createTree(dir, title, 'idea', title)
                saveTree(dir, created)
                setRecent(dir, title)
                return send(200, { ok: true, title })
            }

            /**
             * Rename a tree from its tab.
             *
             * The folder is the identity, so renaming moves it; the file's title
             * and the project's recent pointer follow. A tree that a round is
             * driving cannot be renamed underneath it: the round stops first, and
             * only when the page explicitly forces it.
             */
            if (route === '/rename' && method === 'POST') {
                const body = await readBody(req)
                const title = typeof body?.title === 'string' ? body.title.trim() : ''
                const next = typeof body?.next === 'string' ? body.next.trim() : ''
                if (dir === null || title.length === 0 || next.length === 0) {
                    return send(400, { ok: false, detail: 'bad request' })
                }
                if (title === next) return send(200, { ok: true, title })
                const running = typeof currentRound === 'function' ? currentRound(dir) : null
                if (running !== null && running !== undefined && running.tree === title) {
                    if (body?.force !== true) return send(409, { ok: false, detail: 'round' })
                    if (typeof haltRound === 'function') haltRound(dir)
                }
                const renamed = renameTree(dir, title, next)
                if (renamed.error === 'missing') return send(404, { ok: false, detail: 'no such tree' })
                if (renamed.error === 'exists') return send(409, { ok: false, detail: 'exists' })
                return send(200, { ok: true, title: renamed.title })
            }

            /**
             * Delete a tree, and everything else in its folder.
             *
             * A tree a round is driving is gated the same way as a rename: the
             * round stops first, and only when the page forces the delete.
             */
            if (route === '/delete' && method === 'POST') {
                const body = await readBody(req)
                const title = typeof body?.title === 'string' ? body.title.trim() : ''
                if (dir === null || title.length === 0) return send(400, { ok: false, detail: 'bad request' })
                const running = typeof currentRound === 'function' ? currentRound(dir) : null
                if (running !== null && running !== undefined && running.tree === title) {
                    if (body?.force !== true) return send(409, { ok: false, detail: 'round' })
                    if (typeof haltRound === 'function') haltRound(dir)
                }
                if (!removeTree(dir, title)) return send(404, { ok: false, detail: 'no such tree' })
                return send(200, { ok: true })
            }

            /**
             * Client diagnostics.
             *
             * The renderer console is unreachable in this shell, so the client
             * reports whether its command decoration registered; the host appends
             * it to a file that can be read from outside.
             */
            if (route === '/client-log' && method === 'POST') {
                const body = await readBody(req)
                try {
                    appendFileSync(
                        join(process.env.USERPROFILE ?? '.', '.dsh', 'grill-client.log'),
                        `${new Date().toISOString()} ${JSON.stringify(body)}\n`,
                        'utf8',
                    )
                } catch {
                    /* logging must never fail the request */
                }
                return send(200, { ok: true })
            }

            /**
             * Open an existing tree, for the `/grill` popup.
             *
             * Creation lives in the command handler alone: the popup can only
             * list trees that already exist, so a second create path here would
             * be dead code that can drift from the real one.
             */
            if (route === '/open' && method === 'POST') {
                const body = await readBody(req)
                const title = typeof body?.title === 'string' ? body.title.trim() : ''
                const mode = body?.mode === 'judge' ? 'judge' : 'idea'
                if (dir === null || title.length === 0) return send(400, { ok: false, detail: 'bad request' })
                const tree = loadTree(dir, title)
                if (tree === null) return send(404, { ok: false, detail: 'no such tree' })
                tree.mode = mode
                saveTree(dir, tree)
                setRecent(dir, title)
                return send(200, { ok: true, title })
            }

            // --- mutations: the panel edits the tree file directly ---------

            if (
                method === 'POST' &&
                (route === '/focus' || route === '/state' || route === '/answer' || route === '/remove' || route === '/cleanup')
            ) {
                const id = dir === null ? null : state.tree?.title
                if (dir === null || typeof id !== 'string') return send(400, { ok: false, detail: 'no tree' })
                if (loadTree(dir, id) === null) return send(400, { ok: false, detail: 'no tree' })
                const body = await readBody(req)

                /**
                 * Read-modify-write with an optimistic check.
                 *
                 * The panel and a running model both edit this file. Saving a tree
                 * read a moment ago silently discards whichever change landed in
                 * between, so the file's `updatedAt` is compared before writing and
                 * the change is replayed on a fresh copy when it moved.
                 */
                const mutate = (apply) => {
                    for (let attempt = 0; attempt < 5; attempt++) {
                        const tree = loadTree(dir, id)
                        if (tree === null) return { ok: false, code: 400, detail: 'no tree' }
                        const base = Number.isInteger(tree.rev) ? tree.rev : 0
                        const result = apply(tree)
                        if (result === false) return { ok: false, code: 400, detail: 'bad request' }
                        const current = loadTree(dir, id)
                        if (current !== null && (Number.isInteger(current.rev) ? current.rev : 0) !== base) continue
                        saveTree(dir, tree)
                        return { ok: true, tree, result }
                    }
                    return { ok: false, code: 409, detail: 'conflict' }
                }

                if (route === '/cleanup') {
                    const done = mutate((tree) => cleanupRejected(tree))
                    if (!done.ok) return send(done.code, { ok: false, detail: done.detail })
                    return send(200, { ok: true, removed: done.result })
                }

                const nodeId = typeof body?.id === 'string' ? body.id.trim() : ''
                if (nodeId.length === 0) return send(400, { ok: false, detail: 'missing id' })

                if (route === '/focus') {
                    const done = mutate((tree) => {
                        tree.focus = tree.nodes.some((node) => node.id === nodeId) ? nodeId : null
                        return tree.focus
                    })
                    if (!done.ok) return send(done.code, { ok: false, detail: done.detail })
                    return send(200, { ok: true, focus: done.result })
                }

                if (route === '/state') {
                    const next = String(body?.state ?? '')
                    const done = mutate((tree) => {
                        const node = setState(tree, nodeId, next)
                        return node ?? false
                    })
                    if (!done.ok) return send(done.code, { ok: false, detail: done.detail })
                    return send(200, { ok: true, id: done.result.id, state: done.result.state })
                }

                if (route === '/answer') {
                    const text = typeof body?.answer === 'string' ? body.answer : ''
                    const done = mutate((tree) => editAnswer(tree, nodeId, text) ?? false)
                    if (!done.ok) return send(done.code, { ok: false, detail: done.detail })
                    return send(200, {
                        ok: true,
                        id: done.result.node.id,
                        state: done.result.node.state,
                        rejected: done.result.rejected,
                    })
                }

                const done = mutate((tree) => removeNode(tree, nodeId))
                if (!done.ok) return send(done.code, { ok: false, detail: done.detail })
                return send(200, { ok: true, removed: done.result })
            }

            return send(404, { error: 'not found' })
        } catch (error) {
            return send(500, { error: String(error?.message ?? error) })
        }
    }
}
