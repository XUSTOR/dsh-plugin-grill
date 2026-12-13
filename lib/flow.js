/**
 * What the model's words mean to the plugin.
 *
 * The model is a content generator: it reads the tree and writes the next piece
 * of text, or asks through the host's question card. The plugin parses that
 * text, asks nothing itself, writes the tree, and decides what comes next.
 *
 * Two shapes are expected, never mixed in one answer:
 *
 *   问：半年后怎么判断这条跑不跑得通
 *   问：要不要换城市
 *
 * and, for one question, the model calls `ask_user_question` with options it
 * wrote. The answer comes back as the tool's JSON result: selected labels plus
 * an optional custom sentence. The two fixed dispositions are written as the
 * last options, so a selected label is all the plugin needs to see.
 *
 * @module dsh-plugin-grill/flow
 */

/** A question marker: `问：` or `问题：`, with optional spaces after it. */
const QUESTION_MARKER = /(?:问题|问)\s*[:：]\s*/

/** Fixed dispositions written into every question card. */
export const DEFER_LABEL = '现在不考虑'
export const REJECT_LABEL = '不予回答'

/**
 * Read the list of questions for one level.
 *
 * Splitting on the marker instead of scanning lines: the model may put several
 * questions on one line, or keep prose before the first one. Each title ends at
 * its first line break.
 *
 * @param {string} text Model output.
 * @returns {{titles: string[]}} Titles in the order they were written.
 */
export function parseQuestionList(text) {
    const parts = String(text ?? '').split(QUESTION_MARKER)
    const titles = []
    for (const part of parts.slice(1)) {
        const title = part.split(/\r?\n/)[0].trim().replace(/^[-•·]\s*/, '')
        if (title.length > 0 && !titles.includes(title)) titles.push(title)
    }
    return { titles }
}

/** The host's recommended-option mark, stripped before an answer is stored. */
const RECOMMENDED_MARK = /\s*[(（]\s*Recommended\s*[)）]\s*$/i

/**
 * Turn the card's answer into the text stored on the node.
 *
 * The "(Recommended)" mark is a display convention on the card, not part of what
 * the user chose, so it never reaches the tree.
 *
 * @param {{selected?: string[], custom?: string}} answer Host answer.
 * @returns {string} What the node records.
 */
export function answerText(answer) {
    const selected = Array.isArray(answer?.selected) ? answer.selected : []
    const labels = selected
        .map((label) => String(label).replace(RECOMMENDED_MARK, '').trim())
        .filter((label) => label.length > 0)
    const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
    if (custom.length > 0 && labels.length === 0) return custom
    if (custom.length > 0) return `${labels.join('、')}；补充：${custom}`
    if (labels.length === 0) return '（跳过）'
    return labels.join('、')
}

/**
 * Read one card answer as a node decision.
 *
 * DESIGN.md §9: the only non-answer dispositions are "现在不考虑" (defer) and
 * "不予回答" (reject); the idea-mode skip means defer, and "我不清楚" is gone.
 * In judge mode the host's skip button is read as a refusal, since judge mode
 * offers no idea-mode skip disposition.
 *
 * @param {{selected?: string[], custom?: string}} answer Host answer.
 * @param {'idea'|'judge'} mode Round mode.
 * @returns {{state: 'answered'|'deferred'|'rejected', answer: string}} Decision.
 */
export function classifyAnswer(answer, mode) {
    const selected = Array.isArray(answer?.selected)
        ? answer.selected.filter((label) => typeof label === 'string' && label.length > 0)
        : []
    const custom = typeof answer?.custom === 'string' ? answer.custom.trim() : ''
    const text = answerText(answer)
    const picked = (label) => selected.some((entry) => entry.includes(label))

    if (picked(DEFER_LABEL)) return { state: 'deferred', answer: text }
    if (picked(REJECT_LABEL)) return { state: 'rejected', answer: text }
    if (selected.length === 0 && custom.length === 0) {
        return { state: mode === 'judge' ? 'rejected' : 'deferred', answer: text }
    }
    return { state: 'answered', answer: text }
}
