/**
 * dsh-plugin-grill —the harness drives a decision tree; the model only writes.
 *
 * Division of labour (DESIGN.md):
 *
 *   the plugin   owns the flow: which node is next, when a branch is a
 *                regression, when the level is finished, when the round closes
 *   the model    owns the words: this level's questions, one question's options
 *                and description, the wrap-up discussion, and the question card
 *
 * The model never calls a `grill_*` tool —it has none. It writes text or opens
 * the host's `ask_user_question` card. The plugin reads the model's output from
 * the session (as it is appended), never from the `pre-step` inputs, which only
 * carry this turn's messages. It records exactly one thing outside the tree:
 * what it just handed out, and whether that came back.
 *
 * @module dsh-plugin-grill
 */

import { appendFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { instructionFor, nextDelivery, initialDelivery } from './drive.js'
import { classifyAnswer, parseQuestionList } from './flow.js'
import { BASE, createHandler } from './routes.js'
import { renderSkeleton } from './skeleton.js'
import { SOURCE_KIND, isDirective, makeUserMessage } from './state.js'
import {
    addChildren,
    answerNode,
    clearRound,
    createTree,
    getRecent,
    getRound,
    listTrees,
    loadTree,
    mutateTree,
    saveRound,
    saveTree,
    setQuestion,
    setRecent,
    setState,
    treeDir,
} from './store.js'

/** Cordis plugin name. */
export const name = 'grill'

/** Services this plugin needs. `agents` is how a wake finds the live agent. */
export const inject = ['commands', 'tools', 'agents']

/** Marks the directive messages this plugin injects, so they can be replaced and ignored. */
const DIRECTIVE_SOURCE = { kind: SOURCE_KIND, form: 'directive' }

/** The host's model-facing question tool. */
const ASK_TOOL = 'ask_user_question'

/** A delivery is retried once after a turn that came back empty. */
const MAX_ATTEMPTS = 2

/** A delivery wakes the model at most twice: its first turn and one retry. */
const MAX_WAKES = 2

/** Tools that write or run something; everything else is not the guard's business. */
const MUTATING =
    /^(write|edit|apply_patch|patch|multi_edit|write_file|edit_file|pwsh|powershell|bash|shell|terminal|run_command|exec)$/i

/** The argument after `/grill-idea` or `/grill-judge`: this round's topic. */
export function parseGrillInput(rawInput) {
    return { topic: String(rawInput ?? '').trim() }
}

/** DeepSeek Harness home, for the diagnostic logs. */
function dshHome() {
    return process.env.DSH_HOME || join(homedir(), '.dsh')
}

/** Append one diagnostic line; logging must never break the round. */
function log(file, text) {
    try {
        appendFileSync(join(dshHome(), file), `${new Date().toISOString()} ${text}\n`, 'utf8')
    } catch {
        /* diagnostics are best-effort */
    }
}

/** Project directory from a session-like value. */
function dirOf(session) {
    const candidates = [session?.cwd, session?.meta?.cwd, session?.header?.cwd]
    for (const value of candidates) {
        if (typeof value === 'string' && value.length > 0) return value
    }
    return null
}

/** Project directory of the calling agent. */
function projectDirOf(agent) {
    return dirOf(agent?.session) ?? process.cwd()
}

/**
 * Build a directive message this plugin owns, with the message id the host
 * requires. The delivery id lets the pre-step recognize the context this plugin
 * already queued as a wake, so it is not injected twice.
 */
const directive = (text, delivery) =>
    makeUserMessage(text, delivery === undefined ? { ...DIRECTIVE_SOURCE } : { ...DIRECTIVE_SOURCE, delivery })

/** Text of a message's text blocks, or null when there is none. */
function textOf(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
    return text.length > 0 ? text : null
}

/** Whether an assistant message carries tool calls. */
function hasToolCall(message) {
    const content = Array.isArray(message?.content) ? message.content : []
    return content.some((block) => block?.type === 'tool-call')
}

/** Parse a JSON text, or null. */
function parseJson(text) {
    if (typeof text !== 'string' || text.length === 0) return null
    try {
        return JSON.parse(text)
    } catch {
        return null
    }
}

/** The question in an `ask_user_question` call. */
function firstQuestionOf(argumentsText) {
    const args = typeof argumentsText === 'string' ? parseJson(argumentsText) : argumentsText
    return Array.isArray(args?.questions) ? args.questions[0] : undefined
}

/** One in-flight delivery: what the plugin handed out and whether it came back. */
function waiting(delivery, extra = {}) {
    const state = {
        id: randomUUID(),
        kind: delivery.kind,
        node: delivery.node,
        fallback: delivery.fallback,
        topic: delivery.topic,
        judge: delivery.judge,
        clarified: delivery.clarified === true,
        handed: false,
        attempts: 0,
        wakes: 0,
        askCallId: null,
        ...extra,
    }
    if (delivery.kind === 'list') state.after = delivery.after === true
    if (delivery.kind === 'regress') state.from = delivery.from
    return state
}

/** Convert a derived delivery into bookkeeping, or null when nothing is owed. */
function asWaiting(delivery) {
    if (delivery === null || delivery === undefined || delivery.kind === 'idle') return null
    return waiting(delivery)
}

/** A fresh round record for one project. */
function freshRound() {
    return {
        active: false,
        agentId: null,
        treeTitle: null,
        focus: null,
        topic: '',
        startedAt: 0,
        awaiting: null,
        lastAnswered: null,
        /** The followup message this round queued but has not been claimed yet. */
        wake: null,
    }
}

/**
 * Cordis entry point.
 *
 * @param {object} ctx Cordis context.
 * @returns {Function[]} Disposers.
 */
export function apply(ctx) {
    const disposers = []
    const keep = (dispose) => {
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
    }

    /** Rounds, one per project. A round belongs to the tree it edits. */
    const rounds = new Map()

    /**
     * Persist the round next to the project's recent pointer.
     *
     * Only what the next delivery needs is durable; a restart restores the round
     * and the next message in that session continues it.
     */
    const persistRound = (dir, round) => {
        try {
            if (round.active === true) saveRound(dir, round)
            else clearRound(dir)
        } catch {
            /* persistence is best effort */
        }
    }

    const dirOfRound = (round) => {
        for (const [dir, entry] of rounds) if (entry === round) return dir
        return null
    }

    /** Assign the next delivery and remember it for a restart. */
    const hand = (dir, round, next) => {
        round.awaiting = next
        persistRound(dir, round)
    }

    const roundState = (dir) => {
        let state = rounds.get(dir)
        if (state === undefined) {
            state = freshRound()
            const stored = getRound(dir)
            if (stored !== null && stored.active === true && typeof stored.agentId === 'string') {
                Object.assign(state, freshRound(), {
                    active: true,
                    agentId: stored.agentId,
                    treeTitle: stored.treeTitle,
                    focus: stored.focus,
                    topic: typeof stored.topic === 'string' ? stored.topic : '',
                    startedAt: Number.isFinite(stored.startedAt) ? stored.startedAt : Date.now(),
                    awaiting: asWaiting(stored.awaiting),
                })
                log(
                    'grill-inject.log',
                    `restore round tree=${String(state.treeTitle)} kind=${state.awaiting?.kind ?? '?'} node=${state.awaiting?.node ?? '?'}`,
                )
            }
            rounds.set(dir, state)
        }
        return state
    }

    /**
     * Panel presence, one entry per workspace.
     *
     * The page is per window and per workspace; a host-global flag would let one
     * window's open panel stand in for another's.
     */
    const visible = new Map()
    const viewIsOpen = (dir) => {
        const at = typeof dir === 'string' ? visible.get(dir) : undefined
        return typeof at === 'number' && Date.now() - at < 30 * 60_000
    }
    const setPageVisible = (dir, active) => {
        if (typeof dir !== 'string' || dir.length === 0) return
        if (active === true) visible.set(dir, Date.now())
        else visible.delete(dir)
    }

    /**
     * Workspaces this plugin may serve the panel for.
     *
     * The panel request names a directory; trusting any absolute path would let
     * anything that can call the route read and write trees anywhere on disk.
     * Only workspaces that belong to a live agent or that this plugin has already
     * serviced qualify.
     */
    const knownDirs = new Set()
    const noteDir = (dir) => {
        if (typeof dir === 'string' && dir.length > 0) knownDirs.add(dir)
    }
    const collectLiveDirs = () => {
        try {
            for (const agent of ctx?.agents?.list?.() ?? []) noteDir(projectDirOf(agent))
        } catch {
            /* the registry is best-effort here */
        }
        return knownDirs
    }

    const treeIn = (dir) => {
        if (typeof dir !== 'string') return null
        const title = getRecent(dir)
        return title === null ? null : loadTree(dir, title)
    }

    /** The tree this round edits, not whatever the panel has selected now. */
    const roundTree = (dir, round) => {
        if (typeof round.treeTitle !== 'string') return null
        return loadTree(dir, round.treeTitle)
    }

    const isDriving = (dir) => {
        const round = rounds.get(dir)
        return round !== undefined && round.active === true
    }

    const agentOf = (id) => {
        try {
            return ctx?.agents?.get(id) ?? null
        } catch {
            return null
        }
    }

    /** Drop the followup this round queued but nobody claimed. */
    const clearWake = (round) => {
        const wake = round.wake
        round.wake = null
        if (wake === null) return
        try {
            agentOf(wake.agentId)?.inbox?.remove(wake.messageId)
        } catch {
            /* already claimed or gone */
        }
    }

    /**
     * Wake the model with the next thing to hand out.
     *
     * The followup itself carries the tree and the instruction, so the model sees
     * one context block — never a fake "开始这一轮。" or "继续。" chat message. The
     * pre-step recognizes the delivery id and does not inject a second copy.
     *
     * A macrotask, not a microtask: `turn/end` runs while the driver is still
     * draining, and a followup queued in the same microtask can be left behind in
     * the inbox instead of starting the next turn.
     */
    const wakeLater = (agent, round, expected) => {
        setTimeout(() => {
            if (round.active !== true || round.awaiting !== expected) return
            const tree = roundTree(projectDirOf(agent), round)
            if (tree === null) {
                stopRound(round)
                return
            }
            const message = directive(contextFor(tree, round), expected.id)
            round.wake = { agentId: round.agentId, messageId: message.id }
            try {
                agent.followup(message)
            } catch {
                clearWake(round)
                stopRound(round)
            }
        }, 0)
    }

    const stopRound = (round) => {
        clearWake(round)
        round.active = false
        round.awaiting = null
        round.startedAt = 0
        const dir = dirOfRound(round)
        if (dir !== null) persistRound(dir, round)
        log('grill-inject.log', 'stop')
    }

    const closeRound = (round) => {
        clearWake(round)
        round.active = false
        round.awaiting = null
        round.startedAt = 0
        const dir = dirOfRound(round)
        if (dir !== null) persistRound(dir, round)
        log('grill-inject.log', 'close discussion.md')
    }

    /** Whether the wrap-up file moved since this round started. */
    const wrapUpWrittenSince = (dir, tree, since) => {
        try {
            return statSync(join(treeDir(dir, tree.title), 'discussion.md')).mtimeMs >= since
        } catch {
            return false
        }
    }

    /** The next delivery after consuming one, with bookkeeping attached. */
    const advance = (tree, round) => {
        const next = asWaiting(nextDelivery(tree, round.focus, round.lastAnswered))
        if (next === null) closeRound(round)
        return next
    }

    // --- consuming the session -------------------------------------------

    /**
     * What to hand the model right after an answer.
     *
     * The adequacy judgement and the next question travel together: the model
     * answers with a list (dig deeper) or a card (go on), so a round has no
     * separate "够了" turn. A regression keeps the old two-step, because that
     * question first has to survive a re-judgement of its own.
     */
    const continueAfter = (tree, round, answeredNode) => {
        const next = nextDelivery(tree, round.focus, answeredNode)
        if (next.kind === 'idle') {
            stopRound(round)
            return null
        }
        if (next.kind === 'regress') {
            return waiting({ kind: 'regress', node: next.node, from: answeredNode }, { judge: answeredNode })
        }
        return waiting(next, { judge: answeredNode })
    }

    /** A list came back: either questions for the level, or "no more". */
    const consumeList = (dir, round, tree, delivery, message) => {
        const text = textOf(message)
        if (text === null || hasToolCall(message)) {
            log('grill-parse.log', `list empty kind=${delivery.kind} node=${delivery.node} text=${JSON.stringify((text ?? '').slice(0, 200))}`)
            return
        }
        const { titles } = parseQuestionList(text)
        const emptyReply = (delivery.fallback ?? delivery).after === true ? '够了' : '没有了'
        if (titles.length === 0 && text.replace(/[。.]$/, '') !== emptyReply) {
            log('grill-parse.log', `list invalid kind=${delivery.kind} node=${delivery.node} text=${JSON.stringify(text.slice(0, 200))}`)
            return
        }
        let after = tree
        if (titles.length > 0) {
            const updated = mutateTree(dir, round.treeTitle, (fresh) => {
                const created = addChildren(fresh, delivery.node, titles)
                return created.length > 0 ? created.map((node) => node.id) : false
            })
            if (updated === null) {
                stopRound(round)
                return
            }
            after = updated.tree
        }
        log(
            'grill-parse.log',
            `list consumed kind=${delivery.kind} node=${delivery.node} titles=${titles.length} text=${JSON.stringify(text.slice(0, 200))}`,
        )
        hand(dir, round, advance(after, round))
    }

    /**
     * The model declined the next question and listed a deeper level instead.
     *
     * This is the drill half of the merged hand-off: the answer was not enough,
     * so the level grows under the node that was just answered.
     */
    const consumeDrill = (dir, round, delivery, message) => {
        const text = textOf(message)
        if (text === null) return
        if (/^展开[：:]\s*\S/.test(text)) {
            const updated = mutateTree(dir, round.treeTitle, (fresh) => {
                return setState(fresh, delivery.judge, 'pending') ?? false
            })
            if (updated === null) {
                stopRound(round)
                return
            }
            hand(dir, round, waiting({ kind: 'ask', node: delivery.judge, clarified: true }))
            return
        }
        const { titles } = parseQuestionList(text)
        if (titles.length === 0) {
            log(
                'grill-parse.log',
                `drill empty node=${delivery.judge} text=${JSON.stringify(text.slice(0, 200))}`,
            )
            return
        }
        const updated = mutateTree(dir, round.treeTitle, (fresh) => {
            const created = addChildren(fresh, delivery.judge, titles)
            return created.length > 0 ? created.map((node) => node.id) : false
        })
        if (updated === null) {
            stopRound(round)
            return
        }
        log('grill-parse.log', `drill node=${delivery.judge} titles=${titles.length}`)
        hand(dir, round, advance(updated.tree, round))
    }

    /**
     * The model says the next question is already covered before the card goes
     * out: mark it rejected (a kept grey line, not a delete) and move on.
     */
    const consumeSkip = (dir, round, delivery, text) => {
        const updated = mutateTree(dir, round.treeTitle, (fresh) => {
            const node = setState(fresh, delivery.node, 'rejected')
            return node ?? false
        })
        if (updated === null) {
            stopRound(round)
            return
        }
        log('grill-parse.log', `skip node=${delivery.node} text=${JSON.stringify(text.slice(0, 120))}`)
        hand(dir, round, advance(updated.tree, round))
    }

    /** The model called the host's question tool: the card was delivered. */
    const consumeToolCall = (dir, round, delivery, data) => {
        if (data?.name !== ASK_TOOL) return
        if (delivery.askCallId !== null) return
        delivery.askCallId = typeof data.callId === 'string' ? data.callId : ''
        const text = firstQuestionOf(data.arguments)?.question
        const question = typeof text === 'string' ? text.trim() : ''
        if (question.length > 0) {
            mutateTree(dir, round.treeTitle, (fresh) => {
                const node = setQuestion(fresh, delivery.node, question)
                return node ?? false
            })
        }
        log('grill-parse.log', `card offered node=${delivery.node} call=${delivery.askCallId}`)
    }

    /** The user answered the card: write the answer (or its disposition) onto the node. */
    const consumeToolResult = (dir, round, tree, delivery, data) => {
        if (delivery.askCallId === null) return
        if (data?.message?.toolCallId !== delivery.askCallId) return
        if (data.message.isError === true) {
            log('grill-parse.log', `card error node=${delivery.node}`)
            stopRound(round)
            return
        }
        const payload = parseJson(textOf(data.message))
        if (payload?.pending === true) {
            log('grill-parse.log', `card pending node=${delivery.node}`)
            stopRound(round)
            return
        }
        const answer = Array.isArray(payload?.answers) ? payload.answers[0] : undefined
        if (answer === undefined) {
            stopRound(round)
            return
        }
        const verdict = classifyAnswer(answer, tree.mode)
        const nodeId = delivery.node
        const updated = mutateTree(dir, round.treeTitle, (fresh) => {
            const node = answerNode(fresh, nodeId, verdict.answer, verdict.state)
            return node ?? false
        })
        if (updated === null) {
            stopRound(round)
            return
        }
        round.lastAnswered = nodeId
        log(
            'grill-parse.log',
            `answer node=${nodeId} state=${verdict.state} text=${JSON.stringify(String(verdict.answer).slice(0, 200))}`,
        )
        if (verdict.state === 'answered') {
            // One hand-off: the model either asks the next question or lists the
            // questions to dig into — the plugin reads the shape, not a second turn.
            hand(dir, round, continueAfter(updated.tree, round, nodeId))
            return
        }
        hand(dir, round, advance(updated.tree, round))
    }

    /**
     * A card was opened during the relocation step.
     *
     * A yes/no relocation card can name the same node as the first regular
     * question. Keep it in the locate state so neither its text nor its answer
     * is written to that node.
     */
    const consumeLocateCall = (dir, round, tree, delivery, data) => {
        if (data?.name !== ASK_TOOL) return
        if (delivery.askCallId !== null) return
        const callId = typeof data.callId === 'string' ? data.callId : ''
        const question = firstQuestionOf(data.arguments)
        const target = typeof question?.id === 'string' ? question.id.trim() : ''
        if (target.length === 0) return
        const options = Array.isArray(question.options) ? question.options : []
        const labels = options.map((option) => String(option?.label ?? '').trim())
        const isLocateCard = labels.length === 2 && labels.includes('是') && labels.includes('否')
        const fallback = delivery.fallback ?? { kind: 'list', node: delivery.node }
        if (!isLocateCard && fallback.kind === 'ask' && target === fallback.node) {
            const next = asWaiting(fallback)
            if (next === null) return
            hand(dir, round, next)
            consumeToolCall(dir, round, next, data)
            log('grill-parse.log', `locate skip ask node=${target} call=${callId}`)
            return
        }
        if (target === delivery.node || !tree.nodes.some((node) => node.id === target)) return
        delivery.askCallId = callId
        delivery.candidate = target
        log('grill-parse.log', `locate card candidate=${target} call=${callId}`)
    }

    /**
     * The user answered the relocation card.
     *
     * Yes moves the round to the candidate node and restarts it there, forcing a
     * new level so an already-finished branch can still grow. No keeps the round
     * on the selected node and hands the normal first delivery instead.
     */
    const consumeLocateAnswer = (dir, round, tree, delivery, data) => {
        if (delivery.askCallId === null) return
        if (data?.message?.toolCallId !== delivery.askCallId) return
        if (data.message.isError === true) {
            stopRound(round)
            return
        }
        const payload = parseJson(textOf(data.message))
        if (payload?.pending === true) {
            stopRound(round)
            return
        }
        const answer = Array.isArray(payload?.answers) ? payload.answers[0] : undefined
        if (answer === undefined) {
            stopRound(round)
            return
        }
        const selected = Array.isArray(answer.selected) ? answer.selected : []
        // The card is machine-read, so the labels are fixed words: "是" moves the
        // round, anything else keeps it where it is.
        const yes = selected.some((label) => String(label).trim() === '是')
        const candidate = delivery.candidate
        log('grill-parse.log', `locate answer yes=${yes} candidate=${candidate ?? '?'}`)

        if (yes && typeof candidate === 'string' && candidate !== round.focus) {
            const fresh = loadTree(dir, round.treeTitle)
            if (fresh === null) {
                stopRound(round)
                return
            }
            // The target can disappear between the card and the answer: a panel
            // delete or another round may have pruned it. Stay put instead of
            // writing a focus that points at nothing.
            if (!fresh.nodes.some((node) => node.id === candidate)) {
                log('grill-parse.log', `locate gone candidate=${candidate}`)
                hand(dir, round, asWaiting(delivery.fallback ?? { kind: 'list', node: round.focus }))
                return
            }
            fresh.focus = candidate
            saveTree(dir, fresh)
            const agent = agentOf(round.agentId)
            const mode = fresh.mode
            const topic = round.topic
            stopRound(round)
            if (agent === null) return
            startRound(agent, dir, fresh, mode, topic, { locate: false, growIfSettled: true })
            return
        }

        const next = asWaiting(delivery.fallback ?? { kind: 'list', node: round.focus })
        if (next?.kind === 'ask' && next.node === candidate) next.requireCard = true
        hand(dir, round, next)
    }

    /** One committed session event. Only the active round's own session is read. */
    const onSessionEvent = (session, event) => {
        try {
            const dir = dirOf(session)
            if (dir === null) return
            noteDir(dir)
            const round = rounds.get(dir)
            if (round === undefined || round.active !== true) return
            if (round.agentId !== session?.id) return
            const tree = roundTree(dir, round)
            if (tree === null) {
                stopRound(round)
                return
            }
            const delivery = round.awaiting
            if (delivery === null) return
            const type = event?.type
            if (type === 'assistant/message') {
                // A cancelled turn settles with the delivered prefix. It is not
                // a list: wait for the turn to end and let the retry rule run.
                if (event.data?.interrupted === true) return
                const message = event.data?.message
                const withoutToolCall = !hasToolCall(message)
                const fallback = delivery.kind === 'locate' ? delivery.fallback : undefined
                const question = fallback ?? delivery
                if (
                    withoutToolCall && delivery.askCallId === null && delivery.requireCard !== true &&
                    delivery.clarified !== true &&
                    (question.kind === 'ask' || question.kind === 'regress')
                ) {
                    const text = textOf(message)
                    if (text !== null && text.startsWith('跳过')) {
                        consumeSkip(dir, round, question, text)
                        return
                    }
                }
                if (delivery.kind === 'list' || (fallback?.kind === 'list' && withoutToolCall)) {
                    consumeList(dir, round, tree, delivery, message)
                } else if (delivery.kind !== 'locate' && typeof delivery.judge === 'string' && withoutToolCall) {
                    // The merged hand-off came back as text instead of a card:
                    // the answer was not enough, so this is a deeper level.
                    consumeDrill(dir, round, delivery, message)
                }
                return
            }
            if (type === 'tool/call') {
                if (delivery.kind === 'ask' || delivery.kind === 'regress') {
                    consumeToolCall(dir, round, delivery, event.data)
                } else if (delivery.kind === 'locate') {
                    consumeLocateCall(dir, round, tree, delivery, event.data)
                }
                return
            }
            if (type === 'tool/result') {
                // Host shutdown and user stop both abort the card; turn/end gives the cause.
                if (event.data?.error?.code === 'ASK_ABORTED') return
                if (delivery.kind === 'ask' || delivery.kind === 'regress') {
                    consumeToolResult(dir, round, tree, delivery, event.data)
                } else if (delivery.kind === 'locate') {
                    consumeLocateAnswer(dir, round, tree, delivery, event.data)
                }
                return
            }
            if (type === 'turn/end') onTurnEnd(dir, round, tree, event.data?.reason)
        } catch {
            /* a bad event must not break the session */
        }
    }

    /** The turn that carried a delivery closed. Wake only when something is owed. */
    const onTurnEnd = (dir, round, tree, reason) => {
        if (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed') {
            round.active = false
            clearWake(round)
            rounds.delete(dir)
            log('grill-inject.log', 'suspend round reason=disposed')
            return
        }
        // A stop from the user is not a missed delivery: take the hint and stop
        // driving. A blocked turn is the plugin's own wrap-up refusal.
        if (reason?.kind === 'aborted' || reason?.kind === 'blocked') {
            stopRound(round)
            return
        }
        const delivery = round.awaiting
        if (delivery === null) {
            stopRound(round)
            return
        }
        if (delivery.kind === 'wrapup' && wrapUpWrittenSince(dir, tree, round.startedAt)) {
            closeRound(round)
            return
        }
        const agent = agentOf(round.agentId)
        if (agent === null) {
            stopRound(round)
            return
        }

        // The card was opened but no answer came back: the user closed it, or the
        // turn was cancelled. Re-opening it would be nagging — hand control back.
        if (
            (delivery.kind === 'ask' || delivery.kind === 'regress' || delivery.kind === 'locate') &&
            delivery.askCallId !== null
        ) {
            stopRound(round)
            return
        }

        if (delivery.handed !== true) {
            if (delivery.wakes >= MAX_WAKES) {
                stopRound(round)
                return
            }
            delivery.wakes += 1
            wakeLater(agent, round, delivery)
            return
        }

        delivery.attempts += 1
        if (delivery.attempts >= MAX_ATTEMPTS) {
            log('grill-inject.log', `stop after ${delivery.attempts} attempts kind=${delivery.kind} node=${delivery.node}`)
            stopRound(round)
            return
        }
        delivery.handed = false
        if (delivery.wakes >= MAX_WAKES) {
            stopRound(round)
            return
        }
        delivery.wakes += 1
        log('grill-inject.log', `retry kind=${delivery.kind} node=${delivery.node} attempt=${delivery.attempts}`)
        wakeLater(agent, round, delivery)
    }

    // --- handing out ------------------------------------------------------

    /** Context for the model's next turn: the whole tree and what to write. */
    const contextFor = (tree, round) => {
        log(
            'grill-inject.log',
            `hand kind=${round.awaiting.kind} node=${round.awaiting.node} focus=${round.focus} tree=${round.treeTitle}`,
        )
        const topic = round.topic.length > 0 ? `用户这一轮要聊：${round.topic}\n\n` : ''
        return topic + renderSkeleton(tree, tree.mode, round.focus) + '\n\n' + instructionFor(tree, round.awaiting)
    }

    const onPreStep = async ({ agent }, next) => {
        const decision = await next()
        try {
            if (!decision || decision.kind === 'reject') return decision
            const dir = projectDirOf(agent)
            noteDir(dir)
            const round = roundState(dir)
            if (round.active !== true || round.agentId !== agent.id) return decision
            const tree = roundTree(dir, round)
            if (tree === null) {
                stopRound(round)
                return decision
            }
            if (round.awaiting === null) {
                stopRound(round)
                return decision
            }

            // The wrap-up landed: close the round and refuse another model step.
            if (round.awaiting.kind === 'wrapup' && wrapUpWrittenSince(dir, tree, round.startedAt)) {
                closeRound(round)
                return { kind: 'reject' }
            }

            const focusAlive = tree.nodes.some((node) => node.id === round.focus)
            if (!focusAlive) {
                stopRound(round)
                return decision
            }

            const nodeAlive = tree.nodes.some((node) => node.id === round.awaiting.node)
            if (!nodeAlive) {
                hand(dir, round, advance(tree, round))
                if (round.awaiting === null) return { kind: 'reject' }
            }

            round.awaiting.handed = true
            // The panel's selection follows the question being asked, so the tree
            // shows where the conversation is. The round itself keeps its own
            // proposition; only the page's focus moves.
            if (
                (round.awaiting.kind === 'ask' || round.awaiting.kind === 'regress') &&
                tree.focus !== round.awaiting.node
            ) {
                mutateTree(dir, round.treeTitle, (fresh) => {
                    fresh.focus = round.awaiting.node
                    return round.awaiting.node
                })
            }
            const messages = Array.isArray(decision.messages) ? decision.messages : []
            if (round.wake !== null && messages.some((message) => message?.id === round.wake.messageId)) {
                // The context queued by the wake is being claimed now; its id stays
                // pending only for the inbox cleanup, which is no longer needed.
                round.wake = null
            }
            const claimed = messages.find(
                (message) =>
                    isDirective(message) && message?.source?.delivery === round.awaiting.id,
            )
            const rewritten = messages.filter((message) => !isDirective(message))
            rewritten.push(claimed ?? directive(contextFor(tree, round), round.awaiting.id))
            return { ...decision, kind: 'enter', messages: rewritten }
        } catch {
            return decision
        }
    }

    // --- commands ---------------------------------------------------------

    const summarise = (tree, dir) => {
        if (tree === null) {
            const trees = listTrees(dir)
            return trees.length === 0
                ? '这个项目还没有树。在「树」页面点「＋ 新建树」建一棵。'
                : `还没有选中树。现有的树：${trees.join('、')}`
        }
        return renderSkeleton(tree, tree.mode, tree.focus)
    }

    /**
     * What a round hands out first.
     *
     * A round that comes with a topic opens with a relocation check: the model
     * reads the whole tree and says whether this sentence already belongs to an
     * existing node. Everything that is not a relocation resolves to the round's
     * normal first delivery — and a settled branch grows a new level instead of
     * closing, because the user came here to talk about something.
     */
    const firstOf = (tree, focus, topic, options) => {
        const normal = initialDelivery(tree, focus, null)
        const grow = options?.growIfSettled === true
        const base = normal.kind === 'wrapup' && grow ? { kind: 'list', node: focus } : normal
        // A tree with only the selected node has nowhere to relocate to, so the
        // relocation call would be a wasted model call. A node that is itself an
        // owed question is not a place to relocate from either: ask it.
        const elsewhere = (tree.nodes ?? []).some((node) => node.id !== focus)
        const owedHere = base.kind === 'ask' && base.node === focus
        if (options?.locate === true && topic.length > 0 && elsewhere && !owedHere) {
            return { kind: 'locate', node: focus, topic, fallback: base }
        }
        return base
    }

    /** Start a round on the selected proposition, or explain why not. */
    const startRound = (agent, dir, tree, mode, topic, options = {}) => {
        const focus = typeof tree.focus === 'string' ? tree.focus : null
        if (focus === null || !tree.nodes.some((node) => node.id === focus)) {
            return {
                kind: 'error',
                text: '先在「树」页面选中一个节点——选中的节点就是这一轮要展开的命题。',
            }
        }
        // A settled branch with no topic has nothing to ask. Do not open a round
        // that would only close again: ask the user for the sentence first.
        const first = firstOf(tree, focus, topic, options)
        if (first.kind === 'wrapup') {
            return {
                kind: 'error',
                text: '我不清楚你想补充什么。\n\n输入你要讨论的问题：在命令后面写上这一轮要聊的那句话。',
            }
        }

        tree.mode = mode
        saveTree(dir, tree)
        setRecent(dir, tree.title)

        const round = roundState(dir)
        clearWake(round)
        Object.assign(round, freshRound(), {
            active: true,
            agentId: agent.id,
            treeTitle: tree.title,
            focus,
            topic,
            startedAt: Date.now(),
            awaiting: asWaiting(first),
        })
        if (first.kind === 'locate') {
            round.awaiting = waiting(
                { kind: 'locate', node: focus },
                { topic, fallback: first.fallback, locate: true },
            )
        }
        if (round.awaiting === null) {
            round.active = false
            return { kind: 'error', text: '这一轮没有可以交代的东西。' }
        }
        persistRound(dir, round)
        log('grill-inject.log', `start tree=${tree.title} focus=${focus} mode=${mode} first=${first.kind}`)
        wakeLater(agent, round, round.awaiting)
        return { kind: 'success', text: summarise(tree, dir) }
    }

    const tools = ctx?.tools

    const commands = ctx?.commands
    if (commands && typeof commands.register === 'function') {
        try {
            keep(
                commands.register({
                    name: 'grill',
                    description: 'grill：显示当前的树。',
                    handler(invocation) {
                        const agent = invocation?.agent
                        if (!agent) return { kind: 'error', text: '拿不到当前会话。' }
                        const dir = projectDirOf(agent)
                        noteDir(dir)
                        try {
                            return { kind: 'success', text: summarise(treeIn(dir), dir) }
                        } catch (error) {
                            return { kind: 'error', text: `grill 出错：${String(error?.message ?? error)}` }
                        }
                    },
                }),
            )
        } catch {
            /* command surface refused */
        }

        for (const [commandName, mode] of [
            ['grill-idea', 'idea'],
            ['grill-judge', 'judge'],
        ]) {
            try {
                keep(
                    commands.register({
                        name: commandName,
                        description:
                            mode === 'idea'
                                ? 'grill 发散：在选中的节点下面长出一层问题。'
                                : 'grill 收窄：在选中的节点下面剪掉不要的支。',
                        input: { hint: '[这一轮想聊什么，可留空]' },
                        handler(invocation) {
                            const agent = invocation?.agent
                            if (!agent) return { kind: 'error', text: '拿不到当前会话。' }
                            const dir = projectDirOf(agent)
                        noteDir(dir)
                            const { topic } = parseGrillInput(invocation?.rawInput)
                            try {
                                let tree = treeIn(dir)
                                if (tree === null) {
                                    const existing = listTrees(dir)

                                    // An empty project creates its tree from the topic:
                                    // sending the user to the panel to name a tree first
                                    // is a dead end when the command is what they typed.
                                    if (mode === 'idea' && existing.length === 0) {
                                        const title = topic.length > 0 ? topic : '新树'
                                        tree = createTree(dir, title, 'idea', title)
                                        tree.focus = '1'
                                        saveTree(dir, tree)
                                        setRecent(dir, title)
                                    } else {
                                        return {
                                            kind: 'error',
                                            text: [
                                                '还没有选中树。',
                                                existing.length > 0
                                                    ? `这个项目现有的树：${existing.join('、')}。在「树」页面选一棵。`
                                                    : '在「树」页面点「＋ 新建树」建一棵。',
                                            ].join('\n'),
                                        }
                                    }
                                }
                                return startRound(agent, dir, tree, mode, topic, {
                                    locate: topic.length > 0,
                                    growIfSettled: topic.length > 0,
                                })
                            } catch (error) {
                                return { kind: 'error', text: `grill 出错：${String(error?.message ?? error)}` }
                            }
                        },
                    }),
                )
            } catch {
                /* command surface refused */
            }
        }
    }

    // --- read-only guard --------------------------------------------------

    /** The write tool's destination. */
    const writePathOf = (exec) => {
        let args = exec?.arguments ?? exec?.call?.arguments ?? exec?.args
        if (typeof args === 'string') {
            try {
                args = JSON.parse(args)
            } catch {
                return ''
            }
        }
        return typeof args?.file_path === 'string' ? args.file_path : ''
    }

    if (tools && typeof tools.guard === 'function') {
        try {
            keep(
                tools.guard((exec) => {
                    try {
                        const agent = exec?.agent
                        if (agent === undefined || agent === null) return undefined
                        const dir = projectDirOf(agent)
                        const round = rounds.get(dir)
                        if (round === undefined || round.active !== true) return undefined
                        if (round.agentId !== agent.id) return undefined
                        // The window is exactly "a delivery is outstanding": no timer.
                        if (round.awaiting === null) return undefined
                        const toolName = String(
                            exec?.name ?? exec?.tool?.name ?? exec?.call?.name ?? exec?.toolName ?? '',
                        )
                        if (!MUTATING.test(toolName)) return undefined
                        if (toolName.toLowerCase() === 'write') {
                            const filePath = writePathOf(exec)
                            const discussionPath = resolve(treeDir(dir, round.treeTitle), 'discussion.md')
                            if (filePath !== '' && resolve(dir, filePath) === discussionPath) return undefined
                        }
                        return 'grill 进行中：这一轮只许写收口文件 discussion.md，先别改别的文件或跑命令。'
                    } catch {
                        return undefined
                    }
                }),
            )
        } catch {
            /* guard surface refused */
        }
    }

    // --- panel route ------------------------------------------------------

    /**
     * The workspace a panel request belongs to.
     *
     * The page lives inside one conversation, so the browser names the workspace
     * it is drawing: without it the panel would have to guess from a host-global
     * "last touched project", which is what made every window show the same trees.
     */
    const panelDirOf = (url) => {
        try {
            const dir = url?.searchParams?.get('dir')
            if (typeof dir !== 'string' || dir.length === 0 || !isAbsolute(dir)) return null
            collectLiveDirs()
            if (!knownDirs.has(dir)) {
                log('grill-inject.log', `panel refused dir=${dir}`)
                return null
            }
            return statSync(dir).isDirectory() ? dir : null
        } catch {
            return null
        }
    }

    if (typeof ctx?.inject === 'function') {
        try {
            ctx.inject(['webServer'], (scoped) => {
                try {
                    return scoped.webServer.register({
                        kind: 'prefix',
                        path: BASE,
                        handler: createHandler(
                            (url) => {
                                const dir = panelDirOf(url)
                                return { dir, tree: treeIn(dir), live: isDriving(dir) }
                            },
                            setPageVisible,
                            viewIsOpen,
                            (dir) => {
                                const round = rounds.get(dir)
                                return round !== undefined && round.active === true
                                    ? { tree: round.treeTitle }
                                    : null
                            },
                            (dir) => {
                                const round = rounds.get(dir)
                                if (round !== undefined && round.active === true) stopRound(round)
                            },
                        ),
                    })
                } catch {
                    return undefined
                }
            })
        } catch {
            /* no web server in this host */
        }
    }

    // --- events -----------------------------------------------------------

    if (typeof ctx?.on === 'function') {
        keep(ctx.on('session/event', onSessionEvent))
        keep(ctx.on('agent/pre-step', onPreStep))
    }

    const disposeAll = () => {
        for (const dispose of disposers.splice(0).reverse()) {
            try {
                dispose()
            } catch {
                /* already gone */
            }
        }
    }
    if (typeof ctx?.effect === 'function') keep(ctx.effect(() => disposeAll))
    return disposers
}
