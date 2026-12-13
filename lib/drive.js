/**
 * The round driver: what the plugin owes the model, derived from the tree.
 *
 * The model only writes text or opens the host's question card. Everything else
 * — which node is next, whether a question is normal or a regression, when the
 * level is finished — is decided here. Keeping these functions pure means the
 * whole walk can be tested without an agent, a session, or a browser.
 *
 * The selected node is the proposition, not a question. It is never asked; the
 * questions are its children. A child that is itself a branch is never asked
 * either: only pending leaves are questions.
 *
 *   idle    no node is selected, nothing to do
 *   list    the selected node has no children: the model lists this level
 *   ask     a pending leaf exists: the model asks that question
 *   regress the next pending leaf is a sibling of an ancestor: re-judge it first
 *   wrapup  no pending leaf is left: the round owes its discussion
 *
 * @module dsh-plugin-grill/drive
 */

import { childrenOf, derivedState, fileStem, index, pathOf } from './store.js'
import { DEFER_LABEL, REJECT_LABEL } from './flow.js'

/** Short title for one node. */
function titleOf(node) {
    const title = String(node?.title ?? '').trim()
    return title.length > 0 ? title : '(未命名)'
}

/** `1 根 → 1-2 子题`, or an empty string for a missing node. */
function pathLine(tree, id) {
    const chain = pathOf(tree, id)
    if (chain.length === 0) return ''
    return `路径：${chain.map((node) => `${node.id} ${titleOf(node)}`).join(' → ')}`
}

/**
 * First pending leaf under a node, in tree order.
 *
 * A leaf is `pending` when it has no answer yet. Branches are never returned:
 * an answered branch with work below it is descended into, and a discarded
 * (deferred/rejected) branch is skipped with its whole subtree.
 *
 * @param {object} tree Loaded tree.
 * @param {string} parentId Node whose descendants are walked.
 * @returns {object|null} Pending leaf, or null when the branch owes nothing.
 */
export function firstPendingLeaf(tree, parentId) {
    const walk = (id) => {
        for (const child of childrenOf(tree, id)) {
            const state = derivedState(tree, child.id)
            if (state === 'pending') return child
            if (state !== 'answered') continue
            const deep = walk(child.id)
            if (deep !== null) return deep
        }
        return null
    }
    return walk(parentId)
}

/**
 * Whether the next pending leaf sits outside the branch that was just answered.
 *
 * A sibling of the just-answered node is the ordinary next question. A sibling
 * of one of its ancestors means a branch ran dry and the walk climbed back up;
 * that question's premise may have changed, so the model re-judges it first.
 *
 * @param {object} tree Loaded tree.
 * @param {string|null} lastAnswered Node most recently settled.
 * @param {string} nextId The next pending leaf.
 * @returns {boolean} True for a regression.
 */
export function isRegression(tree, lastAnswered, nextId) {
    if (typeof lastAnswered !== 'string' || lastAnswered.length === 0) return false
    if (typeof nextId !== 'string' || nextId.length === 0) return false
    const byId = index(tree)
    const last = byId.get(lastAnswered)
    const next = byId.get(nextId)
    if (last === undefined || next === undefined) return false
    if (next.parent === null) return false
    // Same parent: the next pending is a sibling, not a regression.
    if (next.parent === last.parent) return false

    // The next node's parent is a strict ancestor of the answered node.
    let cursor = last.parent
    let guard = 0
    while (cursor !== null && guard < 100) {
        if (cursor === next.parent) return true
        const parent = byId.get(cursor)
        cursor = parent === undefined ? null : parent.parent
        guard += 1
    }
    return false
}

/**
 * The next thing worth handing to the model after the current one was consumed.
 *
 * @param {object} tree Loaded tree.
 * @param {string} focusId The round's proposition.
 * @param {string|null} [lastAnswered] Node most recently settled.
 * @returns {{kind: 'idle', node?: undefined}
 *   | {kind: 'ask'|'regress', node: string, from?: string}
 *   | {kind: 'wrapup', node: string}} Delivery.
 */
export function nextDelivery(tree, focusId, lastAnswered = null) {
    const byId = index(tree)
    if (typeof focusId !== 'string' || !byId.has(focusId)) return { kind: 'idle' }
    const pending = firstPendingLeaf(tree, focusId)
    if (pending === null) return { kind: 'wrapup', node: focusId }
    if (isRegression(tree, lastAnswered, pending.id)) {
        return { kind: 'regress', node: pending.id, from: lastAnswered ?? undefined }
    }
    return { kind: 'ask', node: pending.id }
}

/**
 * What the round needs when it starts, derived only from the tree.
 *
 * A node with no children always gets its level listed first — even an answered
 * leaf, because selecting a settled node and asking for a round is how the user
 * says "dig deeper here". Only once children exist does the tree decide between
 * the next pending question and wrap-up.
 *
 * @param {object} tree Loaded tree.
 * @param {string|null} focusId The selected proposition.
 * @param {string|null} [lastAnswered] Node most recently settled.
 * @returns {ReturnType<typeof nextDelivery>|{kind: 'list', node: string}} Delivery.
 */
export function initialDelivery(tree, focusId, lastAnswered = null) {
    if (typeof focusId !== 'string') return { kind: 'idle' }
    const node = index(tree).get(focusId)
    if (node === undefined) return { kind: 'idle' }
    // Rejected children stay in the tree after an edit, but the question is due again.
    if (node.parent !== null && derivedState(tree, focusId) === 'pending') {
        return { kind: 'ask', node: focusId }
    }
    if (childrenOf(tree, focusId).length === 0) {
        return { kind: 'list', node: focusId }
    }
    return nextDelivery(tree, focusId, lastAnswered)
}

/**
 * Phase of the tree, without any in-flight bookkeeping. Used when a round
 * starts or recovers; during a round the driver follows the delivery it handed
 * out instead of re-deriving it every step.
 *
 * @param {object} tree Loaded tree.
 * @param {string|null} focusId Selected node.
 * @param {string|null} [lastAnswered] Node most recently settled.
 * @returns {ReturnType<typeof initialDelivery>} Phase.
 */
export function phaseOf(tree, focusId, lastAnswered = null) {
    return initialDelivery(tree, focusId, lastAnswered)
}

/**
 * The instruction that makes the model produce what this delivery needs.
 *
 * The model is told what to write, never what to do with the tree: no tool
 * names for writes, no ids to remember beyond the node it is working on, no
 * protocol beyond the marker text and the question card.
 *
 * @param {object} tree Loaded tree.
 * @param {object} delivery Current delivery.
 * @returns {string} Text appended to the injected context.
 */
export function instructionFor(tree, delivery) {
    if (delivery === null || delivery === undefined) return ''
    const byId = index(tree)
    const node = typeof delivery.node === 'string' ? byId.get(delivery.node) : undefined
    const title = titleOf(node)

    if (delivery.kind === 'list') {
        const after = delivery.after === true
        const answer = after && node !== undefined && String(node.answer ?? '').length > 0
            ? `用户刚答完这一题，答案是：${node.answer}`
            : ''
        return [
            '',
            '---',
            after
                ? `刚答完的节点是「${title}」（${delivery.node}）。先判断这个答案够不够：`
                : `现在请你为节点「${title}」（${delivery.node}）列出这一层要讨论的全部问题。`,
            after
                ? '不够，就列出还要追问的问题；够了，就只写：够了。'
                : '这一层是把这个命题定下来必须先回答的事；如果没有需要问的，就只写：没有了。',
            '需要列问题时，一行一个，格式固定：',
            '问：<问题原文>',
            answer,
            '只写问题，不写选项，不解释。这一轮只写列表，不要调用任何工具。',
        ]
            .filter((line) => line.length > 0)
            .join('\n')
    }

    if (delivery.kind === 'ask') {
        const judged = typeof delivery.judge === 'string' ? byId.get(delivery.judge) : undefined
        const after = judged === undefined
            ? []
            : [
                  `刚答完的节点是「${titleOf(judged)}」（${delivery.judge}）。先判断这个答案够不够：`,
                  '不够，就列出还要追问的问题，一行一个，格式固定：问：<问题原文>；',
                  '够了，就按下面对下一题提问。',
                  judged.answer.length > 0 ? `用户刚答完这一题，答案是：${judged.answer}` : '',
              ]
        return [
            '',
            '---',
            ...after,
            `现在用 ask_user_question 问用户这一题：「${title}」（节点 ${delivery.node}）。`,
            pathLine(tree, delivery.node),
            '只问这一题。选项写 2–4 个，每个带一句 description；推荐项排最前，但 label 里不要写 (Recommended)：',
            '多选卡片会把带这个标记的选项默认勾上，用户输入自己的答案时就得先取消它。',
            '每一题都开多选：questions 里带 "multi_select": true。用户可能同时要几项，答案会并列记下。',
            delivery.requireCard === true
                ? '用户刚才拒绝的是定位。请直接弹出这一题的普通问答框。'
                : '如果这一题已经被前面的答案覆盖、不必再问：不要弹框，只写一句「跳过：<为什么>」。',
            '最后固定再加两个处置选项：',
            `  ${DEFER_LABEL} —— 这一轮先不定，下一轮可以重新打开`,
            `  ${REJECT_LABEL} —— 这一轮不再问这个`,
            'questions 里只放这一题；question 字段写这一题的题面；id 用节点编号。',
            '写完后调用 ask_user_question，不要写别的解释。',
        ]
            .filter((line) => line.length > 0)
            .join('\n')
    }

    if (delivery.kind === 'regress') {
        const from = typeof delivery.from === 'string' ? byId.get(delivery.from) : undefined
        const judged = typeof delivery.judge === 'string' ? byId.get(delivery.judge) : undefined
        const after = judged === undefined
            ? []
            : [
                  `刚答完的节点是「${titleOf(judged)}」（${delivery.judge}）。先判断这个答案够不够：`,
                  '不够，就列出还要追问的问题，一行一个，格式固定：问：<问题原文>；',
                  '够了，就判断下面这一题还成不成立。',
                  judged.answer.length > 0 ? `用户刚答完这一题，答案是：${judged.answer}` : '',
              ]
        return [
            '',
            '---',
            ...after,
            '先看整棵树。',
            `现在要回到节点「${title}」（${delivery.node}）。`,
            pathLine(tree, delivery.node),
            from === undefined
                ? ''
                : `它是刚答完的「${titleOf(from)}」（${from.id}）的某一层祖先的兄弟，不是同一层的下一题。`,
            '先判断这一题还成不成立：',
            '还成立：按下面格式用 ask_user_question 问它。',
            '不成立或已被前面的答案覆盖：只写一句「跳过：<为什么>」。',
            '',
            '提问格式：选项写 2–4 个，推荐项排最前，每个带一句 description；label 里不要写 (Recommended)。',
            '这一题也开多选：questions 里带 "multi_select": true。',
            `最后固定加两个处置选项：${DEFER_LABEL} / ${REJECT_LABEL}。`,
            'questions 里只放这一题；id 用节点编号。',
        ]
            .filter((line) => line.length > 0)
            .join('\n')
    }

    if (delivery.kind === 'locate') {
        // The relocation check happens at the very start of a round, before any
        // question is handed out: the input is the user's new sentence, not an
        // answer to something. Whatever is not a relocation is the round's normal
        // first delivery, appended below.
        const fallback = delivery.fallback ?? { kind: 'list', node: delivery.node }
        return [
            '',
            '---',
            `这一轮用户想聊：「${String(delivery.topic ?? '')}」。`,
            '先看整棵树：这句话是不是已经在某个节点下被问过、答过？',
            `- 属于当前选中的节点「${title}」（${delivery.node}）：做下面这件事。`,
            '- 在别的节点下：不要做下面的事，改用 ask_user_question 问用户',
            '  「您是指“<那个节点的标题>”吗？它不在您选的这个节点，要定位到那里吗？」',
            '  选项写两个，label 只写「是」和「否」；去向写在各自的 description 里（定位到那里 / 就在这里继续）。',
            '  id 用那个节点的编号。',
            '',
            instructionFor(tree, fallback),
        ]
            .filter((line, index) => line.length > 0 || index > 0)
            .join('\n')
    }

    if (delivery.kind === 'wrapup') {
        const relative = `.grill/${fileStem(tree.title)}/discussion.md`
        const judged = typeof delivery.judge === 'string' ? byId.get(delivery.judge) : undefined
        const after = judged === undefined
            ? []
            : [
                  `刚答完的节点是「${titleOf(judged)}」（${delivery.judge}）。先判断这个答案够不够：`,
                  '不够，就列出还要追问的问题，一行一个，格式固定：问：<问题原文>；',
                  '够了，就写收口。',
                  judged.answer.length > 0 ? `用户刚答完这一题，答案是：${judged.answer}` : '',
              ]
        return [
            '',
            '---',
            ...after,
            judged === undefined ? '这一支没有待定了。' : '',
            `请用 write 工具写这个文件，file_path 就用这个相对路径：${relative}`,
            '内容写这一轮怎么想的、分歧在哪、为什么最后这么定。内容由你写，插件不代写。',
            '只写这一个文件，写完就停；不要只回复文字，也不要再问问题。',
        ].filter((line) => line.length > 0).join('\n')
    }

    return ''
}
