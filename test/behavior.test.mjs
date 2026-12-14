/**
 * Who writes the tree, and where the model's output is read from.
 *
 * These assertions drive the real entry point with a fake host. The important
 * property is that the plugin consumes the session's `assistant/message` and
 * `tool/result` events — not the `pre-step` inputs — and that exactly one
 * delivery is in flight at a time.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../lib/index.js'
import {
    addChildren,
    answerNode,
    createTree,
    derivedState,
    editAnswer,
    getRound,
    loadTree,
    removeNode,
    saveTree,
    setRecent,
} from '../lib/store.js'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function makeHarness() {
    const captured = { preStep: null, sessionEvent: null, commands: [], followups: [], pending: [], guard: null, agents: new Map() }
    const ctx = {
        commands: {
            register(definition) {
                captured.commands.push(definition)
                return () => {}
            },
        },
        tools: {
            guard(handler) {
                captured.guard = handler
                return () => {}
            },
        },
        agents: {
            get(id) {
                return captured.agents.get(id) ?? null
            },
        },
        on(event, handler) {
            if (event === 'agent/pre-step') captured.preStep = handler
            if (event === 'session/event') captured.sessionEvent = handler
            return () => {}
        },
        effect: () => () => {},
        inject: () => undefined,
    }
    apply(ctx)

    const makeAgent = (id, dir) => {
        const agent = {
            id,
            session: { id, cwd: dir, header: { cwd: dir } },
            followup(message) {
                captured.followups.push(message)
                captured.pending.push(message)
            },
        }
        captured.agents.set(id, agent)
        return agent
    }

    const command = (name) => captured.commands.find((entry) => entry.name === name)

    const preStep = async (agent) => {
        // Mimic the host claiming the next queued message. A wake carries the
        // injection itself; a continuation step after a tool result has nothing
        // new to claim.
        const claimed =
            captured.pending.length > 0
                ? captured.pending.shift()
                : { role: 'user', content: [{ type: 'text', text: '继续' }] }
        const decision = await captured.preStep({ agent }, async () => ({
            kind: 'enter',
            messages: [claimed],
        }))
        return decision
    }

    const allText = (decision) =>
        (Array.isArray(decision?.messages) ? decision.messages : [])
            .map((message) => message.content.map((block) => block.text ?? '').join(''))
            .join('\n')

    const injected = (decision) =>
        (Array.isArray(decision?.messages) ? decision.messages : [])
            .filter((message) => message?.source?.kind === 'grill')
            .map((message) => message.content.map((block) => block.text ?? '').join(''))
            .join('\n')

    const emit = (agent, type, data) => {
        captured.sessionEvent(agent.session, { type, data })
    }

    const assistant = (agent, text) =>
        emit(agent, 'assistant/message', {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text }] },
            stream: [],
        })

    const ask = (agent, callId, question) =>
        emit(agent, 'tool/call', {
            turn: 1,
            step: 1,
            callId,
            name: 'ask_user_question',
            arguments: JSON.stringify({ questions: [{ id: 'q', question }] }),
        })

    const answer = (agent, callId, payload) =>
        emit(agent, 'tool/result', {
            turn: 1,
            step: 1,
            message: {
                role: 'tool',
                toolCallId: callId,
                content: [{ type: 'text', text: JSON.stringify(payload) }],
            },
        })

    const questionError = (agent, callId, code) =>
        emit(agent, 'tool/result', {
            turn: 1,
            step: 1,
            message: { role: 'tool', toolCallId: callId, isError: true },
            error: { name: 'UserQuestionError', code },
        })

    const turnEnd = (agent) => emit(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })

    return { captured, makeAgent, command, preStep, injected, allText, emit, assistant, ask, answer, questionError, turnEnd }
}

const dir = mkdtempSync(join(tmpdir(), 'grill-behavior-'))
const dir2 = mkdtempSync(join(tmpdir(), 'grill-regress-'))
try {
    const harness = makeHarness()
    const { captured, makeAgent, command, preStep, injected, allText, assistant, ask, answer, turnEnd, emit } = harness

    // --- no grill_* tools: the model cannot write the tree ------------------
    assert.deepEqual(
        captured.commands.map((entry) => entry.name).sort(),
        ['grill', 'grill-idea', 'grill-judge'],
    )

    const tree = createTree(dir, '写树', 'idea', '根')
    tree.focus = '1'
    saveTree(dir, tree)
    setRecent(dir, '写树')

    const agent = makeAgent('session-1', dir)

    // Outside a round nothing is injected.
    const quiet = await preStep(agent)
    assert.equal(injected(quiet), '', 'no injection outside a round')

    // Start a round the way a user does. The wake is a macrotask, so let it run.
    const started = command('grill-idea').handler({ agent, rawInput: '测试' })
    assert.equal(started.kind, 'success')
    await flush()
    assert.equal(captured.followups.length, 1, 'the round wakes the model once')

    // The first delivery is the level's question list. The kickoff note survives
    // as an ordinary user message; the injected directive is replaced each step.
    const listing = await preStep(agent)
    assert.match(injected(listing), /列出这一层要讨论的全部问题/)
    assert.match(injected(listing), /问：<问题原文>/)
    assert.match(allText(listing), /用户这一轮要聊：测试/)

    // The model's list is read from the session, and becomes children.
    assistant(agent, '问：甲\n问：乙')
    assert.deepEqual(
        loadTree(dir, '写树').nodes.map((node) => node.id),
        ['1', '1-1', '1-2'],
    )
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').title, '甲')

    // The turn ended: the next delivery is handed in a new turn.
    turnEnd(agent)
    await flush()
    assert.equal(captured.followups.length, 2)
    const firstQuestion = await preStep(agent)
    assert.match(injected(firstQuestion), /ask_user_question/)
    assert.match(injected(firstQuestion), /「甲」/)
    assert.equal(allText(firstQuestion).includes('继续。'), false, 'a wake message never reaches the model')
    assert.equal(loadTree(dir, '写树').focus, '1-1', 'the panel selection follows the asked question')

    // The model asks; the plugin records the question and then the answer.
    ask(agent, 'call-1', '甲这一题怎么定？')
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').question, '甲这一题怎么定？')
    answer(agent, 'call-1', { answers: [{ id: 'q', custom: '这个问题需要分详细的类别 你展开说' }] })
    const clarify = injected(await preStep(agent))
    assert.match(clarify, /如果用户请你展开/)
    assert.match(clarify, /这个问题需要分详细的类别 你展开说/)
    assert.match(clarify, /答案充分时，用 ask_user_question/)
    assistant(agent, '展开：可以按逻辑错误和时序问题分开统计。')
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').state, 'pending')
    assert.deepEqual(getRound(dir).awaiting, { kind: 'ask', node: '1-1', clarified: true })
    turnEnd(agent)
    await flush()
    const confirm = injected(await preStep(agent))
    assert.match(confirm, /问用户这一题：「甲」（节点 1-1）/)
    assert.match(confirm, /用解释里给出的具体方案组织选项/)
    ask(agent, 'call-1-confirm', '甲这一题怎么定？')
    answer(agent, 'call-1-confirm', { answers: [{ id: 'q', custom: '什么是公平' }] })
    const define = injected(await preStep(agent))
    assert.match(define, /用户这次提交的是：什么是公平/)
    assert.match(define, /就在本题语境下解释「公平」的含义/)
    assistant(agent, '展开：这里说的公平是用相同的统计口径比较同类案例。')
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').state, 'pending')
    assert.deepEqual(getRound(dir).awaiting, { kind: 'ask', node: '1-1', clarified: true })
    turnEnd(agent)
    await flush()
    assert.match(injected(await preStep(agent)), /问用户这一题：「甲」（节点 1-1）/)
    ask(agent, 'call-1-final', '甲这一题怎么定？')
    answer(agent, 'call-1-final', { answers: [{ id: 'q', selected: ['A (Recommended)'] }] })
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').state, 'answered')
    assert.match(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1').answer, /A/)

    // After an answer the same hand-off carries both decisions: the model either
    // lists a deeper level or asks the next question. There is no "够了" turn.
    const deeper = await preStep(agent)
    assert.match(injected(deeper), /刚答完/)
    assert.match(injected(deeper), /不够，就列出还要追问的问题/)
    assert.match(injected(deeper), /ask_user_question/)
    assert.match(injected(deeper), /「乙」/)
    assistant(agent, '问：甲之下')
    assert.equal(loadTree(dir, '写树').nodes.some((node) => node.id === '1-1-1'), true)
    turnEnd(agent)
    await flush()
    const childQuestion = await preStep(agent)
    assert.match(injected(childQuestion), /「甲之下」/)

    // "现在不考虑" is a disposition, not an answer: the node is deferred and the
    // driver moves to the next pending question without offering a deeper level.
    ask(agent, 'call-2', '甲之下怎么定？')
    answer(agent, 'call-2', { answers: [{ id: 'q', selected: ['现在不考虑'] }] })
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-1-1').state, 'deferred')

    // 1-2 is a sibling of 1-1, an ancestor of the node just settled: the driver
    // goes back to it and asks the model to re-judge the question first.
    const sibling = await preStep(agent)
    assert.match(injected(sibling), /还成不成立/)
    assert.match(injected(sibling), /「乙」/)

    // The idea-mode skip is a defer too.
    ask(agent, 'call-3', '乙怎么定？')
    answer(agent, 'call-3', { answers: [{ id: 'q', selected: [] }] })
    assert.equal(loadTree(dir, '写树').nodes.find((node) => node.id === '1-2').state, 'deferred')

    // Nothing is pending: the round owes discussion.md.
    const wrap = await preStep(agent)
    assert.match(injected(wrap), /discussion\.md/)
    assert.match(injected(wrap), /\.grill\/写树\/discussion\.md/)

    // Only write to this round's discussion.md passes while the round is driven.
    const guardMessage = 'grill 进行中：这一轮只许写收口文件 discussion.md，先别改别的文件或跑命令。'
    const wrapPath = join(dir, '.grill', '写树', 'discussion.md')
    const otherWrapPath = join(dir, '.grill', '旁树', 'discussion.md')
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: { file_path: wrapPath } }),
        undefined,
    )
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: '{"file_path":".grill/写树/discussion.md"}' }),
        undefined,
    )
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: { file_path: otherWrapPath } }),
        guardMessage,
    )
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: { file_path: 'discussion.md' } }),
        guardMessage,
    )
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: { path: wrapPath, file_path: 'notes.md' } }),
        guardMessage,
    )
    assert.equal(
        captured.guard({ agent, name: 'edit', arguments: { file_path: wrapPath } }),
        guardMessage,
    )
    assert.equal(
        captured.guard({ agent, name: 'pwsh', arguments: { command: 'echo hi' } }),
        guardMessage,
    )

    // The file's mtime is newer than the round's start: the next step is refused
    // and the round closes.
    writeFileSync(wrapPath, '# 讨论\n', 'utf8')
    const closed = await preStep(agent)
    assert.equal(closed.kind, 'reject')
    const afterClose = await preStep(agent)
    assert.equal(allText(afterClose).includes('树：写树'), false, 'a closed round injects no tree')
    assert.equal(
        captured.guard({ agent, name: 'write', arguments: { file_path: join(dir, 'notes.md') } }),
        undefined,
        'the guard is gone once the round closes',
    )

    // --- regression: the next pending is an ancestor's sibling --------------

    const regressTree = createTree(dir2, '回树', 'idea', '根')
    addChildren(regressTree, '1', ['一支', '兄弟', '末题'])
    addChildren(regressTree, '1-1', ['支下'])
    addChildren(regressTree, '1-3', ['已作废的旧追问'])
    addChildren(regressTree, '1-3-1', ['旧追问的子题'])
    answerNode(regressTree, '1-1', '一支定了')
    answerNode(regressTree, '1-3-1', '旧答案', 'rejected')
    answerNode(regressTree, '1-3-1-1', '保留的子题答案')
    regressTree.focus = '1'
    saveTree(dir2, regressTree)
    setRecent(dir2, '回树')

    const agent2 = makeAgent('session-2', dir2)
    command('grill-idea').handler({ agent: agent2, rawInput: '' })

    // The first pending leaf is 1-1-1.
    const askLeaf = await preStep(agent2)
    assert.match(injected(askLeaf), /「支下」/)
    ask(agent2, 'call-r1', '支下怎么定？')
    answer(agent2, 'call-r1', { answers: [{ id: 'q', selected: ['定了'] }] })
    // An answer hands over both decisions at once: dig deeper, or go back and
    // re-judge the ancestor's sibling. There is no separate "够了" turn.
    const leafLevel = await preStep(agent2)
    assert.match(injected(leafLevel), /刚答完/)
    assert.match(injected(leafLevel), /不够，就列出还要追问的问题/)
    assert.match(injected(leafLevel), /还成不成立/)
    assert.match(injected(leafLevel), /「兄弟」/)

    // An explicit skip leaves the node in the tree and continues to the next question.
    assistant(agent2, '跳过：兄弟已经被支下的答案覆盖')
    turnEnd(agent2)
    await flush()
    assert.equal(loadTree(dir2, '回树').nodes.find((node) => node.id === '1-2')?.state, 'rejected')

    const lastRegression = injected(await preStep(agent2))
    assert.match(lastRegression, /「末题」/)
    assert.match(lastRegression, /还成不成立/)
    const beforeMiss = loadTree(dir2, '回树')
    const beforeRetry = captured.followups.length
    assistant(agent2, '它不成立了')
    turnEnd(agent2)
    await flush()
    assert.deepEqual(loadTree(dir2, '回树'), beforeMiss, 'plain text leaves the question and its subtree intact')
    assert.equal(captured.followups.length, beforeRetry + 1, 'the first miss wakes the model again')
    assert.match(injected(await preStep(agent2)), /现在要回到节点「末题」/)

    turnEnd(agent2)
    await flush()
    assert.equal(captured.followups.length, beforeRetry + 1, 'the second miss stops instead of waking')
    assert.equal(getRound(dir2), null)
    assert.equal(injected(await preStep(agent2)), '')
    assert.deepEqual(loadTree(dir2, '回树'), beforeMiss, 'stopping leaves the entire tree intact')

    // --- a delivery that never comes back is retried once, then stopped ------

    const dir3 = mkdtempSync(join(tmpdir(), 'grill-retry-'))
    try {
        const retryTree = createTree(dir3, '停树', 'idea', '根')
        retryTree.focus = '1'
        saveTree(dir3, retryTree)
        setRecent(dir3, '停树')
        const agent3 = makeAgent('session-3', dir3)
        const before = captured.followups.length
        command('grill-idea').handler({ agent: agent3, rawInput: '' })
        await flush()
        const kickoffCount = captured.followups.length
        assert.equal(kickoffCount, before + 1)
        const first = await preStep(agent3)
        assert.match(injected(first), /列出这一层要讨论的全部问题/)

        // Prose does not complete a list, even if it contains the empty-list reply.
        assistant(agent3, '我们先聊复测范围，目前没有了。')
        assert.equal(getRound(dir3)?.awaiting?.kind, 'list')
        turnEnd(agent3)
        await flush()
        const retries = captured.followups.length
        assert.equal(retries, kickoffCount + 1, 'the first miss wakes the model again')

        const second = await preStep(agent3)
        assert.match(injected(second), /列出这一层要讨论的全部问题/)
        assistant(agent3, '问：')
        turnEnd(agent3)
        await flush()
        assert.equal(captured.followups.length, retries, 'the second miss stops instead of waking')

        const stopped = await preStep(agent3)
        assert.equal(allText(stopped).includes('树：停树'), false, 'a stopped round injects nothing')
        assert.equal(
            captured.guard({ agent: agent3, name: 'write', arguments: { file_path: join(dir3, 'x.md') } }),
            undefined,
            'the guard is gone after a stop',
        )
        assert.equal(loadTree(dir3, '停树').nodes.length, 1)

        // The explicit empty-list reply does finish the list and allow wrap-up.
        command('grill-idea').handler({ agent: agent3, rawInput: '' })
        await flush()
        await preStep(agent3)
        assistant(agent3, '没有了。')
        assert.equal(getRound(dir3)?.awaiting?.kind, 'wrapup')
        turnEnd(agent3)
        await flush()
        assert.match(injected(await preStep(agent3)), /discussion\.md/)
        assert.equal(loadTree(dir3, '停树').nodes.length, 1)
    } finally {
        rmSync(dir3, { recursive: true, force: true })
    }

    // --- relocation at round start -----------------------------------------

    const dir4 = mkdtempSync(join(tmpdir(), 'grill-locate-'))
    try {
        const located = createTree(dir4, '定位树', 'idea', '根')
        addChildren(located, '1', ['甲', '乙'])
        answerNode(located, '1-1', '甲定了')
        answerNode(located, '1-2', '乙定了')
        located.focus = '1'
        saveTree(dir4, located)
        setRecent(dir4, '定位树')

        const agent4 = makeAgent('session-4', dir4)
        command('grill-idea').handler({ agent: agent4, rawInput: '乙这件事' })
        await flush()

        // The round opens with the relocation check, not with a list.
        const opening = await preStep(agent4)
        assert.match(injected(opening), /这一轮用户想聊：「乙这件事」/)
        assert.match(injected(opening), /定位到那里/)

        // The model points at 1-2; the user says yes, so the round moves there.
        emit(agent4, 'tool/call', {
            turn: 1,
            step: 1,
            callId: 'call-loc',
            name: 'ask_user_question',
            arguments: JSON.stringify({
                questions: [{ id: '1-2', question: '您是指「乙」吗？', options: [{ label: '是' }, { label: '否' }] }],
            }),
        })
        emit(agent4, 'tool/result', {
            turn: 1,
            step: 1,
            message: {
                role: 'tool',
                toolCallId: 'call-loc',
                content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: '1-2', selected: ['是'] }] }) }],
            },
        })
        assert.equal(loadTree(dir4, '定位树').focus, '1-2')
        await flush()

        // At the relocated node the round grows a level even though it was settled.
        const relocated = await preStep(agent4)
        assert.match(injected(relocated), /列出这一层要讨论的全部问题/)
        assert.match(injected(relocated), /「乙」/)

        // No keeps the round where it is and hands the normal first delivery.
        const stay = loadTree(dir4, '定位树')
        stay.focus = '1'
        saveTree(dir4, stay)
        command('grill-idea').handler({ agent: agent4, rawInput: '乙这件事' })
        await flush()
        await preStep(agent4)
        emit(agent4, 'tool/call', {
            turn: 2,
            step: 1,
            callId: 'call-loc2',
            name: 'ask_user_question',
            arguments: JSON.stringify({
                questions: [{ id: '1-2', question: '您是指「乙」吗？', options: [{ label: '是' }, { label: '否' }] }],
            }),
        })
        emit(agent4, 'tool/result', {
            turn: 2,
            step: 1,
            message: {
                role: 'tool',
                toolCallId: 'call-loc2',
                content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: '1-2', selected: ['否'] }] }) }],
            },
        })
        const stayPut = await preStep(agent4)
        assert.match(injected(stayPut), /列出这一层要讨论的全部问题/)
        assert.match(injected(stayPut), /「根」/)
        assert.equal(loadTree(dir4, '定位树').focus, '1')

        // A target that disappeared before the answer keeps the round where it is.
        command('grill-idea').handler({ agent: agent4, rawInput: '乙这件事' })
        await flush()
        await preStep(agent4)
        emit(agent4, 'tool/call', {
            turn: 3,
            step: 1,
            callId: 'call-loc3',
            name: 'ask_user_question',
            arguments: JSON.stringify({
                questions: [{ id: '1-2', question: '您是指「乙」吗？', options: [{ label: '是' }, { label: '否' }] }],
            }),
        })
        const pruned = loadTree(dir4, '定位树')
        removeNode(pruned, '1-2')
        saveTree(dir4, pruned)
        emit(agent4, 'tool/result', {
            turn: 3,
            step: 1,
            message: {
                role: 'tool',
                toolCallId: 'call-loc3',
                content: [{ type: 'text', text: JSON.stringify({ answers: [{ id: '1-2', selected: ['是'] }] }) }],
            },
        })
        const survived = await preStep(agent4)
        assert.match(injected(survived), /列出这一层要讨论的全部问题/)
        assert.equal(loadTree(dir4, '定位树').focus, '1')

        // Both cards can name the same pending node. Only the regular card writes to it.
        const pending = createTree(dir4, '定位树', 'idea', '根')
        const [first] = addChildren(pending, '1', ['甲', '乙'])
        pending.focus = '1'
        const openWithPendingQuestion = async () => {
            saveTree(dir4, pending)
            command('grill-idea').handler({ agent: agent4, rawInput: '甲这件事' })
            await flush()
            assert.match(injected(await preStep(agent4)), /定位到那里/)
        }

        for (const choice of ['是', '否']) {
            await openWithPendingQuestion()
            emit(agent4, 'tool/call', {
                callId: 'call-locate-first',
                name: 'ask_user_question',
                arguments: JSON.stringify({
                    questions: [{ id: first.id, question: '您是指「甲」吗？', options: [{ label: '是' }, { label: '否' }] }],
                }),
            })
            assert.deepEqual(loadTree(dir4, '定位树').nodes[1], first, 'a relocation card does not overwrite the question')
            answer(agent4, 'call-locate-first', { answers: [{ selected: [choice] }] })
            const afterLocate = loadTree(dir4, '定位树')
            assert.deepEqual(afterLocate.nodes[1], first, 'a relocation choice is not an answer to the node')
            assert.equal(afterLocate.focus, choice === '是' ? first.id : '1')
            await flush()
            const nextQuestion = injected(await preStep(agent4))
            assert.match(nextQuestion, /问用户这一题：「甲」/)
            if (choice === '否') {
                assert.match(nextQuestion, /用户刚才拒绝的是定位/)
                assistant(agent4, '跳过：用户选了「否」，本轮不定位到甲。')
                assert.deepEqual(loadTree(dir4, '定位树').nodes[1], first, 'declining relocation does not skip the question')
                turnEnd(agent4)
                await flush()
                assert.match(injected(await preStep(agent4)), /问用户这一题：「甲」/)
                ask(agent4, 'call-after-decline', '甲怎么定？')
                answer(agent4, 'call-after-decline', { answers: [{ selected: ['方案 A'] }] })
                assert.equal(loadTree(dir4, '定位树').nodes[1].answer, '方案 A')
            }
        }

        await openWithPendingQuestion()
        emit(agent4, 'tool/call', {
            callId: 'call-ask-first',
            name: 'ask_user_question',
            arguments: JSON.stringify({
                questions: [{
                    id: first.id,
                    question: '要做甲吗？',
                    multi_select: true,
                    options: [{ label: '是' }, { label: '否' }, { label: '现在不考虑' }, { label: '不予回答' }],
                }],
            }),
        })
        answer(agent4, 'call-ask-first', { answers: [{ selected: ['是'] }] })
        const answeredFirst = loadTree(dir4, '定位树').nodes[1]
        assert.equal(answeredFirst.question, '要做甲吗？')
        assert.equal(answeredFirst.answer, '是')
        assert.equal(answeredFirst.state, 'answered')
    } finally {
        rmSync(dir4, { recursive: true, force: true })
    }

    // --- no topic on a settled branch: ask for the sentence, do not open a round

    const dir5 = mkdtempSync(join(tmpdir(), 'grill-topic-'))
    try {
        const settled = createTree(dir5, '稳树', 'idea', '根')
        addChildren(settled, '1', ['唯一'])
        answerNode(settled, '1-1', '定了')
        settled.focus = '1'
        saveTree(dir5, settled)
        setRecent(dir5, '稳树')

        const agent5 = makeAgent('session-5', dir5)
        const before = captured.followups.length
        const asked = command('grill-idea').handler({ agent: agent5, rawInput: '   ' })
        assert.match(asked.text, /我不清楚你想补充什么/)
        assert.match(asked.text, /输入你要讨论的问题/)
        await flush()
        assert.equal(captured.followups.length, before, 'no round starts without a topic')
        const quiet = await preStep(agent5)
        assert.equal(allText(quiet).includes('树：稳树'), false)
    } finally {
        rmSync(dir5, { recursive: true, force: true })
    }

    // --- a tree with only the selected node skips the relocation call --------

    const dir6 = mkdtempSync(join(tmpdir(), 'grill-solo-'))
    try {
        const only = createTree(dir6, '独树', 'idea', '根')
        only.focus = '1'
        saveTree(dir6, only)
        setRecent(dir6, '独树')

        const agent6 = makeAgent('session-6', dir6)
        command('grill-idea').handler({ agent: agent6, rawInput: '就想理一理' })
        await flush()
        const solo = await preStep(agent6)
        assert.match(injected(solo), /列出这一层要讨论的全部问题/)
        assert.equal(injected(solo).includes('这一轮用户想聊'), false, 'no relocation call with nowhere to go')
    } finally {
        rmSync(dir6, { recursive: true, force: true })
    }

    // --- a live round survives a restart ------------------------------------

    const dir7 = mkdtempSync(join(tmpdir(), 'grill-restart-'))
    try {
        const restartTree = createTree(dir7, '续树', 'idea', '根')
        addChildren(restartTree, '1', ['甲', '乙'])
        restartTree.focus = '1'
        saveTree(dir7, restartTree)
        setRecent(dir7, '续树')

        const firstHost = makeHarness()
        const agent7 = firstHost.makeAgent('session-7', dir7)
        firstHost.command('grill-idea').handler({ agent: agent7, rawInput: '' })
        await flush()
        const opening = await firstHost.preStep(agent7)
        assert.match(firstHost.injected(opening), /「甲」/)

        // The delivery is written next to the recent pointer.
        const stored = JSON.parse(readFileSync(join(dir7, '.grill', 'recent.json'), 'utf8'))
        assert.equal(stored.title, '续树')
        assert.equal(stored.round.active, true)
        assert.equal(stored.round.agentId, 'session-7')
        assert.equal(stored.round.awaiting.kind, 'ask')
        assert.equal(stored.round.awaiting.node, '1-1')

        // A fresh host (the same process after a restart) resumes that delivery.
        const secondHost = makeHarness()
        const resumedAgent = secondHost.makeAgent('session-7', dir7)
        const resumed = await secondHost.preStep(resumedAgent)
        assert.match(secondHost.injected(resumed), /「甲」/)
        assert.match(secondHost.injected(resumed), /ask_user_question/)

        // A merged delivery still judges the previous answer after a restart.
        secondHost.ask(resumedAgent, 'restart-ask', '甲怎么定？')
        secondHost.answer(resumedAgent, 'restart-ask', { answers: [{ selected: ['甲定了'] }] })
        const merged = secondHost.injected(await secondHost.preStep(resumedAgent))
        assert.match(merged, /先判断用户是否已作答/)
        assert.match(merged, /问用户这一题：「乙」/)
        const mergedHost = makeHarness()
        const mergedAgent = mergedHost.makeAgent('session-7', dir7)
        assert.equal(mergedHost.injected(await mergedHost.preStep(mergedAgent)), merged)

        // DSH aborts an open card before reporting why the turn ended.
        saveTree(dir7, restartTree)
        firstHost.command('grill-idea').handler({ agent: agent7, rawInput: '继续讨论甲' })
        await flush()
        const locate = firstHost.injected(await firstHost.preStep(agent7))
        assert.match(locate, /这一轮用户想聊：「继续讨论甲」/)
        assert.match(locate, /问用户这一题：「甲」/)
        const locateCall = {
            turn: 1,
            step: 1,
            callId: 'restart-locate',
            name: 'ask_user_question',
            arguments: JSON.stringify({
                questions: [{ id: '1-1', question: '要定位到甲吗？', options: [{ label: '是' }, { label: '否' }] }],
            }),
        }
        firstHost.emit(agent7, 'tool/call', locateCall)
        firstHost.questionError(agent7, locateCall.callId, 'ASK_ABORTED')
        firstHost.emit(agent7, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
        assert.equal(getRound(dir7)?.awaiting?.kind, 'locate')

        const locateHost = makeHarness()
        const locateAgent = locateHost.makeAgent('session-7', dir7)
        assert.equal(locateHost.injected(await locateHost.preStep(locateAgent)), locate)
        locateHost.emit(locateAgent, 'tool/call', { ...locateCall, callId: 'resumed-locate' })
        locateHost.answer(locateAgent, 'resumed-locate', { answers: [{ selected: ['否'] }] })
        assert.match(locateHost.injected(await locateHost.preStep(locateAgent)), /问用户这一题：「甲」/)
        assert.equal(getRound(dir7)?.awaiting?.kind, 'ask')

        // An explicit stop or dismiss still clears the round.
        locateHost.ask(locateAgent, 'stop-ask', '甲怎么定？')
        locateHost.questionError(locateAgent, 'stop-ask', 'ASK_ABORTED')
        locateHost.emit(locateAgent, 'turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } })
        assert.equal(getRound(dir7), null)

        locateHost.command('grill-idea').handler({ agent: locateAgent, rawInput: '' })
        await flush()
        await locateHost.preStep(locateAgent)
        locateHost.ask(locateAgent, 'cancel-ask', '甲怎么定？')
        locateHost.questionError(locateAgent, 'cancel-ask', 'ASK_CANCELLED')
        assert.equal(getRound(dir7), null)
    } finally {
        rmSync(dir7, { recursive: true, force: true })
    }

    // --- selecting a pending question asks it, it does not grow under it -----

    const dir8 = mkdtempSync(join(tmpdir(), 'grill-owed-'))
    try {
        const owed = createTree(dir8, '待树', 'idea', '根')
        addChildren(owed, '1', ['甲', '乙'])
        owed.focus = '1-1'
        saveTree(dir8, owed)
        setRecent(dir8, '待树')

        const agent8 = makeAgent('session-8', dir8)
        command('grill-idea').handler({ agent: agent8, rawInput: '继续' })
        await flush()
        const resumed = await preStep(agent8)
        assert.match(injected(resumed), /ask_user_question/)
        assert.match(injected(resumed), /「甲」/)
        assert.equal(injected(resumed).includes('这一轮用户想聊'), false, 'no relocation for an owed question')
        const after = loadTree(dir8, '待树')
        assert.equal(after.nodes.find((node) => node.id === '1-1').state, 'pending')
        assert.equal(after.nodes.some((node) => node.parent === '1-1'), false, 'no level grew under the pending question')

        // Editing an answer makes the original question due again, even with its old layer still on disk.
        answerNode(after, '1-1', '原答案')
        addChildren(after, '1-1', ['旧追问'])
        editAnswer(after, '1-1', '新答案')
        saveTree(dir8, after)

        for (const topic of ['', '重新确认甲']) {
            const opened = command('grill-idea').handler({ agent: agent8, rawInput: topic })
            assert.equal(opened.kind, 'success')
            await flush()
            const askedAgain = injected(await preStep(agent8))
            assert.match(askedAgain, /问用户这一题：「甲」（节点 1-1）/)
            assert.deepEqual(getRound(dir8)?.awaiting, { kind: 'ask', node: '1-1' })
            const tree = loadTree(dir8, '待树')
            assert.equal(tree.nodes.find((node) => node.id === '1-1').state, 'pending')
            assert.deepEqual(
                tree.nodes.filter((node) => node.parent === '1-1').map((node) => [node.id, node.state]),
                [['1-1-1', 'rejected']],
            )
        }
    } finally {
        rmSync(dir8, { recursive: true, force: true })
    }

    // --- a question already covered is skipped before the card --------------

    const dir9 = mkdtempSync(join(tmpdir(), 'grill-skip-'))
    try {
        const skipTree = createTree(dir9, '跳树', 'idea', '根')
        addChildren(skipTree, '1', ['甲', '乙'])
        answerNode(skipTree, '1', '甲已经定了')
        skipTree.focus = '1'
        setRecent(dir9, '跳树')

        const agent9 = makeAgent('session-9', dir9)
        for (const topic of ['', '继续讨论']) {
            saveTree(dir9, skipTree)
            command('grill-idea').handler({ agent: agent9, rawInput: topic })
            await flush()
            const firstAsk = injected(await preStep(agent9))
            assert.match(firstAsk, /问用户这一题：「甲」/)
            assert.equal(firstAsk.includes('定位到那里'), topic.length > 0)

            assistant(agent9, '跳过：甲已经被根节点的答案覆盖')
            assert.equal(loadTree(dir9, '跳树').nodes.find((node) => node.id === '1-1')?.state, 'rejected')
            turnEnd(agent9)
            await flush()
            const secondAsk = injected(await preStep(agent9))
            assert.match(secondAsk, /问用户这一题：「乙」/)
        }
    } finally {
        rmSync(dir9, { recursive: true, force: true })
    }

    console.log('behavior.test.mjs: all assertions passed')
} finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
}
