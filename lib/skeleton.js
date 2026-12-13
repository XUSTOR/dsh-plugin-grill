/**
 * What the model sees of the tree.
 *
 * Every step injects the whole tree — no truncation, no "ask for details on
 * demand": the tree's length is itself information (DESIGN.md). Only the
 * plugin writes it; the model writes questions, one question's options, and the
 * wrap-up discussion.
 *
 * @module dsh-plugin-grill/skeleton
 */

import { childrenOf, derivedState, index } from './store.js'

/** One Chinese label per derived state. */
export const STATE_LABEL = {
    confirmed: '确定',
    answered: '已答',
    pending: '待定',
    deferred: '暂缓',
    rejected: '已否决',
}

/** Indent for a path id: depth counts the dashes. */
function depthOf(id) {
    return id.split('-').length - 1
}

/** Short title for one node. */
function titleOf(node) {
    const title = String(node.title ?? '').trim()
    return title.length > 0 ? title : '(未命名)'
}

/** One line per node, in tree order, indented by depth. */
function lines(tree, byId) {
    const out = []
    const walk = (node, depth) => {
        const state = STATE_LABEL[derivedState(tree, node.id)] ?? '待定'
        const pad = '  '.repeat(depth)
        const answer = String(node.answer ?? '').trim()
        const shown = answer.length > 0 ? `  —  答：${answer}` : ''
        out.push(`${pad}${node.id}  ${state}  ${titleOf(node)}${shown}`)
        for (const child of childrenOf(tree, node.id)) walk(child, depth + 1)
    }
    for (const root of childrenOf(tree, null)) walk(root, 0)
    void byId
    return out
}

/**
 * The skeleton injected before every step.
 *
 * @param {object} tree Loaded tree.
 * @param {string} mode Either `idea` (build) or `judge` (narrow).
 * @param {string|null} [focusId] The round's proposition; defaults to the
 *   panel's selection. The round keeps its own proposition, so the panel can be
 *   used for inspection without retargeting the questions.
 * @returns {string} Text for the injection.
 */
export function renderSkeleton(tree, mode, focusId = tree.focus) {
    const byId = index(tree)
    const counts = { confirmed: 0, answered: 0, pending: 0, deferred: 0, rejected: 0 }
    for (const node of tree.nodes ?? []) {
        const state = derivedState(tree, node.id)
        if (state in counts) counts[state] += 1
    }
    const focus = typeof focusId === 'string' && byId.has(focusId) ? focusId : null
    const focusLine = focus === null ? '命题：无' : `命题：${focus}  ${titleOf(byId.get(focus))}`
    const heading =
        `树：${tree.title}（${mode === 'idea' ? '发散，建树' : '收窄，剪枝'}）` +
        `  ${counts.confirmed} 确定 / ${counts.answered} 已答 / ${counts.pending} 待定 / ` +
        `${counts.deferred} 暂缓 / ${counts.rejected} 已否决`

    return [heading, focusLine, '', ...lines(tree, byId)].join('\n')
}

/** Detail of one node: question, answer, and its children. */
export function renderNode(tree, id) {
    const byId = index(tree)
    const node = byId.get(id)
    if (node === undefined) return `没有节点 ${id}。`
    const state = STATE_LABEL[derivedState(tree, id)] ?? '待定'
    const chain = []
    let cursor = node
    let guard = 0
    while (cursor.parent !== null && guard < 100) {
        cursor = byId.get(cursor.parent)
        if (cursor === undefined) break
        chain.unshift(`${cursor.id} ${titleOf(cursor)}`)
        guard += 1
    }
    const children = childrenOf(tree, id)
    return [
        `节点 ${id}  ${state}  ${titleOf(node)}`,
        chain.length > 0 ? `路径：${chain.join(' → ')} → ${id}` : '路径：根',
        node.question ? `问题：${node.question}` : '问题：（还没问过）',
        node.answer ? `答案：${node.answer}` : '答案：（还没答）',
        children.length > 0
            ? `子节点：${children.map((c) => `${c.id} ${STATE_LABEL[derivedState(tree, c.id)]} ${titleOf(c)}`).join('；')}`
            : '子节点：无',
    ].join('\n')
}

export { depthOf, titleOf }
