/**
 * Message helpers shared by the plugin.
 *
 * Dependency-free besides `node:crypto`: the profile has no `@deepseek-ai`
 * scope on disk, so this module must load anywhere.
 */

import { randomUUID } from 'node:crypto'

/** Source kind stamped on every message this plugin writes. */
export const SOURCE_KIND = 'grill'

/** Build the user-role message the host accepts for injected text. */
export function makeUserMessage(text, source = { kind: SOURCE_KIND }) {
    return Object.freeze({
        id: randomUUID(),
        role: 'user',
        content: Object.freeze([Object.freeze({ type: 'text', text: String(text) })]),
        source: Object.freeze({ ...source }),
    })
}

/** Unwrap a message that may be nested in `data`. */
function unwrap(message) {
    if (message === null || typeof message !== 'object') return undefined
    if ('role' in message || 'content' in message) return message
    if (message.data !== null && typeof message.data === 'object') return message.data
    return message
}

/**
 * Whether a message is one of the replaceable directives this plugin injects
 * before a step. The kickoff note shares the source kind but not the form, so it
 * survives as an ordinary user message instead of being replaced every step.
 */
export function isDirective(message) {
    const inner = unwrap(message)
    return inner?.source?.kind === SOURCE_KIND && inner?.source?.form === 'directive'
}
