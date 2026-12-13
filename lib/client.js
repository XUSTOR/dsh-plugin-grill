/* Grill tree — the browser half: one page, tree tabs, node detail, no floating panel. */
window.__ModuleLoader__.load({
    id: 'dsh-plugin-grill',
    factory: (require) => {
        const module = { exports: {} }
        const exports = module.exports
        const React = require('react')
        const h = React.createElement

        const BASE = '/dsh-plugin-grill'
        const POLL_MS = 2000
        const ACCENT = 'var(--accent-color, #22d3ee)'
        const BORDER = 'var(--border-color, #3a3f47)'
        const MUTED = 'var(--text-secondary, #9aa3ad)'

        /** The client side of the session controller, so a view can learn its workspace. */
        let sessions = null

        /** The workspace this page draws, from the session it is mounted in. */
        const workspaceOf = (sessionId) => {
            try {
                const snapshot = sessions?.list?.getSnapshot?.()
                const dir = snapshot?.byId?.[sessionId]?.cwd
                return typeof dir === 'string' && dir.length > 0 ? dir : null
            } catch {
                return null
            }
        }

        /** Follow the session list until this session's workspace is known. */
        function useWorkspace(sessionId) {
            const [dir, setDir] = React.useState(() => workspaceOf(sessionId))
            React.useEffect(() => {
                setDir(workspaceOf(sessionId))
                const store = sessions?.list
                if (typeof store?.subscribe !== 'function') return undefined
                return store.subscribe(() => setDir(workspaceOf(sessionId)))
            }, [sessionId])
            return dir
        }

        /** Every request names its workspace; the host does not keep one. */
        const queryOf = (dir) =>
            typeof dir === 'string' && dir.length > 0 ? `?dir=${encodeURIComponent(dir)}` : ''


        const CHIP = {
            confirmed: { text: '确定', color: ACCENT },
            answered: { text: '已答', color: ACCENT },
            pending: { text: '待定', color: '#e0a020' },
            deferred: { text: '暂缓', color: MUTED },
            rejected: { text: '已否决', color: '#d05050' },
        }

        /**
         * Dot colours, one per state.
         *
         * `answered` is not a settled node: it is answered but still waiting on its
         * children, so it reads as "in progress", not green.
         */
        const DOT = {
            confirmed: { color: '#3fb950', edge: '#3fb950' },
            // Answered, but its children are not settled yet: a hollow green ring,
            // so it cannot be mistaken for a finished branch.
            answered: { color: 'transparent', edge: '#3fb950' },
            pending: { color: '#d29922', edge: '#d29922' },
            deferred: { color: '#ffffff', edge: '#8b949e' },
            rejected: { color: '#6e7681', edge: '#6e7681' },
        }

        /** Tree payload + the list of trees in this project, refreshed together. */
        function useTrees(dir) {
            const [data, setData] = React.useState({ tree: null, rows: [] })
            const [list, setList] = React.useState({ trees: [], current: null })
            const [error, setError] = React.useState('')

            const load = React.useCallback(async () => {
                if (typeof dir !== 'string' || dir.length === 0) {
                    setData({ tree: null, rows: [] })
                    setList({ trees: [], current: null })
                    setError('这个会话没有工作目录。')
                    return
                }
                try {
                    const [treeRes, listRes] = await Promise.all([
                        fetch(BASE + '/tree' + queryOf(dir), { credentials: 'same-origin', cache: 'no-store' }),
                        fetch(BASE + '/trees' + queryOf(dir), { credentials: 'same-origin', cache: 'no-store' }),
                    ])
                    if (!treeRes.ok || !listRes.ok) {
                        setError(`读取失败（HTTP ${treeRes.status}/${listRes.status}）`)
                        return
                    }
                    setError('')
                    const nextTree = await treeRes.json()
                    if (nextTree && typeof nextTree === 'object') setData(nextTree)
                    const nextList = await listRes.json()
                    if (nextList && typeof nextList === 'object') setList(nextList)
                } catch (failure) {
                    setError(`连不上宿主：${String(failure?.message ?? failure)}`)
                }
            }, [dir])

            React.useEffect(() => {
                let gone = false
                let timer
                const tick = async () => {
                    if (gone) return
                    await load()
                    if (!gone) timer = setTimeout(tick, POLL_MS)
                }
                void tick()
                return () => {
                    gone = true
                    clearTimeout(timer)
                }
            }, [load])

            const select = React.useCallback(
                async (title) => {
                    try {
                        await fetch(BASE + '/select' + queryOf(dir), {
                            method: 'POST',
                            credentials: 'same-origin',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ title }),
                        })
                    } catch {
                        /* ignore */
                    }
                    await load()
                },
                [dir, load],
            )

            return { data, list, select, error, load }
        }

        /**
         * The host owns the transcript width handle; it is not a plugin surface.
         * While this page is mounted the handle is hidden — a drag control that
         * does nothing here reads as broken chrome.
         */
        const HIDE_HANDLE_CSS = '[class*="widthHandle"]{display:none !important}'

        /** Hide the handle for as long as this view is mounted. */
        function useHideWidthHandle() {
            React.useEffect(() => {
                const style = document.createElement('style')
                style.textContent = HIDE_HANDLE_CSS
                document.head.appendChild(style)
                return () => {
                    style.remove()
                }
            }, [])
        }

        const COLUMN = {
            width: '100%',
            maxWidth: 'var(--dsh-conversation-column-width, 1100px)',
            margin: '0 auto',
        }

        /** Detail pane: what the selected node says, and a way to change it. */
        function Detail({ node, onFocus, onSave }) {
            const [draft, setDraft] = React.useState('')
            const [dirty, setDirty] = React.useState(false)

            React.useEffect(() => {
                setDraft(node ? node.answer ?? '' : '')
                setDirty(false)
            }, [node?.id, node?.answer])

            if (!node) {
                return h(
                    'div',
                    { style: { padding: 16, fontSize: 12, color: MUTED } },
                    '点左边任意一行看它的详情。',
                )
            }
            const chip = CHIP[node.state] ?? CHIP.pending
            const field = (label, value) =>
                h(
                    'div',
                    { style: { marginTop: 10 } },
                    h('div', { style: { fontSize: 10, color: MUTED, marginBottom: 3 } }, label),
                    h(
                        'div',
                        { style: { fontSize: 12, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                        value && value.length > 0 ? value : '（空）',
                    ),
                )

            return h(
                'div',
                { style: { padding: '4px 16px 20px', fontSize: 12 } },
                h(
                    'div',
                    { style: { display: 'flex', alignItems: 'baseline', gap: 8 } },
                    h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: 11, color: MUTED } }, node.id),
                    h('span', { style: { fontSize: 14, fontWeight: 600 } }, node.title || '（未命名）'),
                ),
                h(
                    'div',
                    { style: { marginTop: 4, display: 'flex', gap: 6 } },
                    h(
                        'span',
                        { style: { fontSize: 10, color: chip.color, border: `1px solid ${chip.color}`, borderRadius: 3, padding: '0 3px' } },
                        chip.text,
                    ),
                ),
                node.path.length > 0 ? field('路径', node.path.map((step) => `${step.id} ${step.title}`).join(' → ')) : null,
                field('问题', node.question),
                h(
                    'div',
                    { style: { marginTop: 10 } },
                    h('div', { style: { fontSize: 10, color: MUTED, marginBottom: 3 } }, '答案'),
                    h('textarea', {
                        value: draft,
                        onChange: (event) => {
                            setDraft(event.target.value)
                            setDirty(true)
                        },
                        rows: 5,
                        style: {
                            width: '100%',
                            boxSizing: 'border-box',
                            resize: 'vertical',
                            background: 'rgba(127,127,127,0.08)',
                            border: `1px solid ${dirty ? ACCENT : BORDER}`,
                            borderRadius: 6,
                            color: 'inherit',
                            fontFamily: 'inherit',
                            fontSize: 12,
                            lineHeight: 1.6,
                            padding: 8,
                        },
                    }),
                    h(
                        'div',
                        { style: { display: 'flex', gap: 8, marginTop: 6, alignItems: 'center' } },
                        h(
                            'button',
                            {
                                type: 'button',
                                disabled: !dirty,
                                onClick: () => onSave(node.id, draft),
                                style: {
                                    background: 'none',
                                    border: `1px solid ${dirty ? ACCENT : BORDER}`,
                                    borderRadius: 6,
                                    color: 'inherit',
                                    cursor: dirty ? 'pointer' : 'default',
                                    fontSize: 11,
                                    padding: '3px 10px',
                                    opacity: dirty ? 1 : 0.5,
                                },
                            },
                            '保存',
                        ),
                        dirty
                            ? h(
                                  'span',
                                  { style: { fontSize: 10, color: MUTED } },
                                  '改答案会退回待答，旧层标为已否决',
                              )
                            : null,
                    ),
                ),
                h(
                    'div',
                    { style: { marginTop: 10 } },
                    h('div', { style: { fontSize: 10, color: MUTED, marginBottom: 3 } }, '子节点'),
                    node.children.length === 0
                        ? h('div', { style: { fontSize: 12, color: MUTED } }, '（无）')
                        : node.children.map((child) =>
                              h(
                                  'div',
                                  {
                                      key: child.id,
                                      onClick: () => onFocus(child.id),
                                      style: { cursor: 'pointer', padding: '2px 0', fontSize: 12 },
                                  },
                                  h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: 10, color: MUTED, marginRight: 6 } }, child.id),
                                  h('span', { style: { color: (CHIP[child.state] ?? CHIP.pending).color, marginRight: 6 } }, (CHIP[child.state] ?? CHIP.pending).text),
                                  child.title || '（未命名）',
                              ),
                          ),
                ),
            )
        }

        /** Tell the host whether this page is on screen. */
        function usePagePresence(dir) {
            React.useEffect(() => {
                if (typeof dir !== 'string' || dir.length === 0) return undefined
                void post('/view', { active: true }, dir)
                return () => {
                    void post('/view', { active: false }, dir)
                }
            }, [dir])
        }

        /** POST a mutation and report whether it landed. */
        async function post(route, body, dir) {
            try {
                const res = await fetch(BASE + route + queryOf(dir), {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body ?? {}),
                })
                return res.ok
            } catch {
                return false
            }
        }

        /** POST and parse the reply, for routes whose refusal the UI has to read. */
        async function postJson(route, body, dir) {
            try {
                const res = await fetch(BASE + route + queryOf(dir), {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body ?? {}),
                })
                let reply = null
                try {
                    reply = await res.json()
                } catch {
                    reply = null
                }
                return { ok: res.ok, status: res.status, body: reply }
            } catch {
                return { ok: false, status: 0, body: null }
            }
        }

        /**
         * One tree line.
         *
         * A branch folds from its caret; the caret keeps its own click handler so
         * folding never also selects the node.
         */
        function Row({ row, focused, hasChildren, collapsed, onToggle, onFocus, onMenu }) {
            const rejected = row.state === 'rejected'
            return h(
                'div',
                {
                    onClick: () => onFocus(row.id),
                    onContextMenu: (event) => {
                        event.preventDefault()
                        onMenu(row, event.clientX, event.clientY)
                    },
                    style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: '3px 6px',
                        paddingLeft: 6 + row.depth * 18,
                        borderRadius: 4,
                        cursor: 'pointer',
                        background: focused ? 'rgba(127,127,127,0.16)' : 'transparent',
                        opacity: rejected ? 0.5 : 1,
                    },
                },
                h(
                    'span',
                    {
                        onClick: (event) => {
                            if (!hasChildren) return
                            event.stopPropagation()
                            onToggle(row.id)
                        },
                        style: {
                            flex: '0 0 auto',
                            width: 16,
                            textAlign: 'center',
                            fontSize: 13,
                            lineHeight: 1,
                            color: MUTED,
                            cursor: hasChildren ? 'pointer' : 'default',
                            userSelect: 'none',
                        },
                        title: hasChildren ? (collapsed ? '展开' : '折叠') : '',
                    },
                    hasChildren ? (collapsed ? '▸' : '▾') : '',
                ),
                // A dot before each node: the state has to be readable at a glance
                // without reading any text.
                h('span', {
                    style: {
                        flex: '0 0 auto',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: (DOT[row.state] ?? DOT.pending).color,
                        border: `1px solid ${(DOT[row.state] ?? DOT.pending).edge}`,
                        boxSizing: 'border-box',
                    },
                    title: (CHIP[row.state] ?? CHIP.pending).text,
                }),
                h('span', { style: { fontFamily: 'ui-monospace, monospace', fontSize: 10, color: MUTED, minWidth: 36 } }, row.id),
                h(
                    'span',
                    {
                        style: {
                            fontSize: 13,
                            flex: 1,
                            textDecoration: rejected ? 'line-through' : 'none',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                        },
                    },
                    row.title || '（未命名）',
                ),
            )
        }

        /** Right-click menu: the row actions live here, not on hover. */
        function ContextMenu({ menu, onClose, onPick }) {
            const box = React.useRef(null)

            React.useEffect(() => {
                if (menu === null) return undefined
                const close = () => onClose()

                // Hit-test on every pointer move instead of relying on
                // `mouseleave`: leaving through a scrolled or overlaid parent
                // does not always fire it, and a menu that will not go away is
                // worse than one that closes eagerly.
                const track = (event) => {
                    const node = box.current
                    if (node === null) return
                    const rect = node.getBoundingClientRect()
                    const margin = 4
                    const inside =
                        event.clientX >= rect.left - margin &&
                        event.clientX <= rect.right + margin &&
                        event.clientY >= rect.top - margin &&
                        event.clientY <= rect.bottom + margin
                    if (!inside) onClose()
                }

                const key = (event) => {
                    if (event.key === 'Escape') onClose()
                }

                window.addEventListener('pointermove', track)
                window.addEventListener('pointerdown', close)
                window.addEventListener('keydown', key)
                return () => {
                    window.removeEventListener('pointermove', track)
                    window.removeEventListener('pointerdown', close)
                    window.removeEventListener('keydown', key)
                }
            }, [menu, onClose])

            if (menu === null) return null

            const item = (label, patch, danger) => h(MenuItem, { key: label, label, patch, danger, onPick })

            return h(
                'div',
                {
                    ref: box,
                    onPointerDown: (event) => event.stopPropagation(),
                    style: {
                        position: 'fixed',
                        left: menu.x,
                        top: menu.y,
                        zIndex: 10001,
                        minWidth: 132,
                        padding: 4,
                        border: `1px solid ${BORDER}`,
                        borderRadius: 8,
                        background: 'var(--panel-color, rgba(20,22,28,0.98))',
                        boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                    },
                },
                h('div', { style: { fontSize: 10, color: MUTED, padding: '2px 10px 4px' } }, `${menu.row.id} ${menu.row.title}`),
                item('标记为已答', { route: '/state', body: { id: menu.row.id, state: 'answered' } }),
                item('重新打开（待定）', { route: '/state', body: { id: menu.row.id, state: 'pending' } }),
                item('标记为暂缓', { route: '/state', body: { id: menu.row.id, state: 'deferred' } }),
                item('标记为已否决', { route: '/state', body: { id: menu.row.id, state: 'rejected' } }),
                item('删除（含子节点）', { route: '/remove', body: { id: menu.row.id } }, true),
            )
        }

        /** One menu row, with the hover highlight a menu is expected to have. */
        function MenuItem({ label, patch, danger, onPick }) {
            const [hover, setHover] = React.useState(false)
            return h(
                'button',
                {
                    type: 'button',
                    onPointerDown: (event) => event.stopPropagation(),
                    onMouseEnter: () => setHover(true),
                    onMouseLeave: () => setHover(false),
                    onClick: () => onPick(patch),
                    style: {
                        display: 'block',
                        width: '100%',
                        textAlign: 'left',
                        background: hover ? 'rgba(127,127,127,0.22)' : 'none',
                        border: 0,
                        borderRadius: 4,
                        color: danger ? '#d05050' : 'inherit',
                        cursor: 'pointer',
                        fontSize: 12,
                        padding: '5px 10px',
                    },
                },
                label,
            )
        }

        /** Whether a row or anything below it still has work. */
        function hasPendingBelow(rows, id) {
            const byId = new Map(rows.map((row) => [row.id, row]))
            const pending = new Set(rows.filter((row) => row.state === 'pending').map((row) => row.id))
            for (const pendingId of pending) {
                let cursor = byId.get(pendingId)
                let guard = 0
                while (cursor !== undefined && guard < 100) {
                    if (cursor.id === id) return true
                    cursor = cursor.parent === null ? undefined : byId.get(cursor.parent)
                    guard += 1
                }
            }
            return false
        }

        /** Run a mutation from a row, then refresh. */
        function useActions(load, dir) {
            return React.useCallback(
                async (patch) => {
                    await post(patch.route, patch.body, dir)
                    await load()
                },
                [dir, load],
            )
        }

        /**
         * The tab menu: rename and delete are the two things a tree tab owns.
         *
         * Same closing rules as the node menu: hit-test on pointer move, close on
         * any outside pointer down or Escape.
         */
        function TabMenu({ menu, onClose, onRename, onDelete }) {
            const box = React.useRef(null)

            React.useEffect(() => {
                if (menu === null) return undefined
                const track = (event) => {
                    const node = box.current
                    if (node === null) return
                    const rect = node.getBoundingClientRect()
                    const margin = 4
                    const inside =
                        event.clientX >= rect.left - margin &&
                        event.clientX <= rect.right + margin &&
                        event.clientY >= rect.top - margin &&
                        event.clientY <= rect.bottom + margin
                    if (!inside) onClose()
                }
                const down = (event) => {
                    const node = box.current
                    if (node !== null && node.contains(event.target)) return
                    onClose()
                }
                const key = (event) => {
                    if (event.key === 'Escape') onClose()
                }
                window.addEventListener('pointermove', track)
                window.addEventListener('pointerdown', down)
                window.addEventListener('keydown', key)
                return () => {
                    window.removeEventListener('pointermove', track)
                    window.removeEventListener('pointerdown', down)
                    window.removeEventListener('keydown', key)
                }
            }, [menu, onClose])

            if (menu === null) return null

            return h(
                'div',
                {
                    ref: box,
                    onPointerDown: (event) => event.stopPropagation(),
                    style: {
                        position: 'fixed',
                        left: menu.x,
                        top: menu.y,
                        zIndex: 10001,
                        minWidth: 132,
                        padding: 4,
                        border: `1px solid ${BORDER}`,
                        borderRadius: 8,
                        background: 'var(--panel-color, rgba(20,22,28,0.98))',
                        boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                    },
                },
                h(MenuItem, { label: '重命名', patch: { action: 'rename' }, onPick: onRename }),
                h(MenuItem, { label: '删除', patch: { action: 'delete' }, danger: true, onPick: onDelete }),
            )
        }

        /** One tab per tree, plus the create entry: the page owns the choice. */
        function TreeTabs({
            trees,
            current,
            onSelect,
            onCreate,
            creating,
            draft,
            createError,
            onDraft,
            onCommit,
            onCancel,
            onTabMenu,
            renaming,
            renameDraft,
            renameError,
            onRenameDraft,
            onRenameCommit,
            onRenameCancel,
        }) {
            const list = Array.isArray(trees) ? trees : []
            const inputStyle = {
                background: 'transparent',
                border: `1px solid ${ACCENT}`,
                borderRadius: 6,
                color: 'inherit',
                fontSize: 12,
                padding: '3px 8px',
                width: 140,
            }
            return h(
                'div',
                {
                    style: {
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '6px 14px',
                        borderBottom: `1px solid ${BORDER}`,
                        overflowX: 'auto',
                    },
                },
                list.map((title) => {
                    if (renaming === title) {
                        return h(
                            'span',
                            { key: title, style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                            h('input', {
                                autoFocus: true,
                                value: renameDraft,
                                placeholder: '新树名',
                                onChange: (event) => onRenameDraft(event.target.value),
                                onKeyDown: (event) => {
                                    if (event.key === 'Enter') onRenameCommit()
                                    if (event.key === 'Escape') onRenameCancel()
                                },
                                onBlur: () => onRenameCancel(),
                                style: inputStyle,
                            }),
                            renameError.length > 0
                                ? h('span', { style: { fontSize: 11, color: '#d05050' } }, renameError)
                                : null,
                        )
                    }
                    const active = title === current
                    return h(
                        'button',
                        {
                            key: title,
                            type: 'button',
                            onClick: () => onSelect(title),
                            onContextMenu: (event) => {
                                event.preventDefault()
                                if (typeof onTabMenu === 'function') {
                                    onTabMenu(title, event.clientX, event.clientY)
                                }
                            },
                            style: {
                                background: active ? 'rgba(127,127,127,0.16)' : 'none',
                                border: `1px solid ${active ? ACCENT : BORDER}`,
                                borderRadius: 6,
                                color: 'inherit',
                                cursor: 'pointer',
                                fontSize: 12,
                                padding: '3px 10px',
                                whiteSpace: 'nowrap',
                                opacity: active ? 1 : 0.75,
                            },
                        },
                        title,
                    )
                }),
                creating
                    ? h(
                          'span',
                          { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                          h('input', {
                              autoFocus: true,
                              value: draft,
                              placeholder: '树名',
                              onChange: (event) => onDraft(event.target.value),
                              onKeyDown: (event) => {
                                  if (event.key === 'Enter') onCommit()
                                  if (event.key === 'Escape') onCancel()
                              },
                              onBlur: () => onCancel(),
                              style: {
                                  background: 'transparent',
                                  border: `1px solid ${ACCENT}`,
                                  borderRadius: 6,
                                  color: 'inherit',
                                  fontSize: 12,
                                  padding: '3px 8px',
                                  width: 140,
                              },
                          }),
                          createError.length > 0
                              ? h('span', { style: { fontSize: 11, color: '#d05050' } }, createError)
                              : null,
                      )
                    : h(
                          'button',
                          {
                              type: 'button',
                              onClick: onCreate,
                              title: '新建一棵树',
                              style: {
                                  background: 'none',
                                  border: `1px dashed ${BORDER}`,
                                  borderRadius: 6,
                                  color: 'inherit',
                                  cursor: 'pointer',
                                  fontSize: 12,
                                  padding: '3px 10px',
                                  whiteSpace: 'nowrap',
                                  opacity: 0.8,
                              },
                          },
                          '＋ 新建树',
                      ),
            )
        }

        function TreeView({ sessionId }) {
            const dir = useWorkspace(sessionId)
            useHideWidthHandle()
            usePagePresence(dir)
            const { data, list, select, error, load } = useTrees(dir)
            const act = useActions(load, dir)
            const [menu, setMenu] = React.useState(null)
            const tree = data.tree
            const rows = Array.isArray(data.rows) ? data.rows : []
            // Folded branches, by node id. Kept per mounted view: the tree is the
            // source of truth for content, this is only what the reader folded away.
            const [collapsed, setCollapsed] = React.useState(() => new Set())
            const hasChildren = new Set(rows.map((row) => row.parent).filter((id) => id !== null))
            const byId = new Map(rows.map((row) => [row.id, row]))
            const hidden = (row) => {
                let cursor = row.parent === null ? undefined : byId.get(row.parent)
                let guard = 0
                while (cursor !== undefined && guard < 200) {
                    if (collapsed.has(cursor.id)) return true
                    cursor = cursor.parent === null ? undefined : byId.get(cursor.parent)
                    guard += 1
                }
                return false
            }
            const visibleRows = rows.filter((row) => !hidden(row))
            const toggle = (id) =>
                setCollapsed((previous) => {
                    const next = new Set(previous)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    return next
                })
            const counts = rows.reduce((acc, row) => {
                acc[row.state] = (acc[row.state] ?? 0) + 1
                return acc
            }, {})

            // Electron has no window.prompt, so naming happens inline: the button
            // turns into an input and Enter commits.
            const [creating, setCreating] = React.useState(false)
            const [draft, setDraft] = React.useState('')
            const [createError, setCreateError] = React.useState('')

            const commitCreate = React.useCallback(async () => {
                const title = draft.trim()
                if (title.length === 0) {
                    setCreating(false)
                    return
                }
                const ok = await post('/create', { title }, dir)
                if (!ok) {
                    setCreateError('这个名字已经有了，或者不合法')
                    return
                }
                setCreating(false)
                setDraft('')
                setCreateError('')
                await load()
            }, [dir, draft, load])

            const startCreate = React.useCallback(() => {
                setDraft('')
                setCreateError('')
                setCreating(true)
            }, [])

            const cancelCreate = React.useCallback(() => {
                setCreating(false)
                setDraft('')
                setCreateError('')
            }, [])

            // Tree tabs: right-click offers rename and delete. Renaming is inline,
            // for the same reason creating is — Electron has no window.prompt.
            const [tabMenu, setTabMenu] = React.useState(null)
            const [renaming, setRenaming] = React.useState(null)
            const [renameDraft, setRenameDraft] = React.useState('')
            const [renameError, setRenameError] = React.useState('')

            const openTabMenu = React.useCallback((title, x, y) => {
                setTabMenu({ title, x, y })
            }, [])

            const closeTabMenu = React.useCallback(() => setTabMenu(null), [])

            const startRename = React.useCallback(() => {
                if (tabMenu === null) return
                setRenaming(tabMenu.title)
                setRenameDraft(tabMenu.title)
                setRenameError('')
                setTabMenu(null)
            }, [tabMenu])

            const commitRename = React.useCallback(async () => {
                const next = renameDraft.trim()
                if (renaming === null) return
                if (next.length === 0) {
                    setRenameError('名字不能为空')
                    return
                }
                if (next === renaming) {
                    setRenaming(null)
                    setRenameError('')
                    return
                }
                let result = await postJson('/rename', { title: renaming, next }, dir)
                if (!result.ok && result.status === 409 && result.body?.detail === 'round') {
                    const proceed = window.confirm('这棵树正在走一轮。改名会先停掉这一轮，确定继续？')
                    if (!proceed) {
                        setRenameError('这一轮还在走，先停掉才能改名')
                        return
                    }
                    result = await postJson('/rename', { title: renaming, next, force: true }, dir)
                }
                if (!result.ok) {
                    setRenameError(
                        result.status === 409
                            ? '这个名字已经有了'
                            : result.status === 404
                              ? '这棵树已经不在了'
                              : '改名失败',
                    )
                    return
                }
                setRenaming(null)
                setRenameError('')
                await load()
            }, [dir, load, renameDraft, renaming])

            const cancelRename = React.useCallback(() => {
                setRenaming(null)
                setRenameDraft('')
                setRenameError('')
            }, [])

            const deleteTree = React.useCallback(async () => {
                if (tabMenu === null) return
                const title = tabMenu.title
                setTabMenu(null)
                const ok = window.confirm(
                    `删除「${title}」？整棵树和它文件夹里的讨论会一起删掉，无法撤销。`,
                )
                if (!ok) return
                let result = await postJson('/delete', { title }, dir)
                if (!result.ok && result.status === 409 && result.body?.detail === 'round') {
                    const proceed = window.confirm('这棵树正在走一轮。删除会先停掉这一轮，确定继续？')
                    if (!proceed) return
                    result = await postJson('/delete', { title, force: true }, dir)
                }
                await load()
            }, [dir, load, tabMenu])

            const tabs = h(TreeTabs, {
                trees: list.trees ?? [],
                current: list.current,
                onSelect: select,
                onCreate: startCreate,
                creating,
                draft,
                createError,
                onDraft: (value) => {
                    setDraft(value)
                    if (createError.length > 0) setCreateError('')
                },
                onCommit: commitCreate,
                onCancel: cancelCreate,
                onTabMenu: openTabMenu,
                renaming,
                renameDraft,
                renameError,
                onRenameDraft: (value) => {
                    setRenameDraft(value)
                    if (renameError.length > 0) setRenameError('')
                },
                onRenameCommit: commitRename,
                onRenameCancel: cancelRename,
            })

            const tabMenuLayer =
                tabMenu === null
                    ? null
                    : h(TabMenu, {
                          menu: tabMenu,
                          onClose: closeTabMenu,
                          onRename: startRename,
                          onDelete: deleteTree,
                      })

            if (tree === null && rows.length === 0) {
                return h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
                    tabs,
                    tabMenuLayer,
                    h(
                        'div',
                        { style: { padding: 24, color: MUTED, fontSize: 13 } },
                        error.length > 0 ? error : '这个项目还没有树。用 /grill-idea <名字> 建一棵。',
                    ),
                )
            }

            return h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
                tabs,
                tabMenuLayer,
                h(
                    'div',
                    { style: { flex: 1, overflow: 'auto', display: 'flex', justifyContent: 'center' } },
                    h(
                        'div',
                        { style: { ...COLUMN, padding: '12px 0 24px', display: 'flex', gap: 0, alignItems: 'flex-start' } },
                        h(
                            'div',
                            { style: { flex: 1, minWidth: 0 } },
                            h(
                            'div',
                            {
                                style: {
                                    display: 'flex',
                                    alignItems: 'baseline',
                                    gap: 10,
                                    padding: '0 8px 8px',
                                    borderBottom: `1px solid ${BORDER}`,
                                },
                            },
                            h('span', { style: { fontSize: 15, fontWeight: 600 } }, tree?.title ?? '树'),
                            h('span', { style: { fontSize: 11, color: MUTED } }, tree?.mode === 'judge' ? '收窄 · 剪枝' : '发散 · 建树'),
                            h('span', { style: { flex: 1 } }),
                            (counts.rejected ?? 0) > 0
                                ? h(
                                      'button',
                                      {
                                          type: 'button',
                                          onClick: () => act({ route: '/cleanup', body: {} }),
                                          style: {
                                              background: 'none',
                                              border: `1px solid ${BORDER}`,
                                              borderRadius: 4,
                                              color: 'inherit',
                                              cursor: 'pointer',
                                              fontSize: 11,
                                              padding: '2px 8px',
                                          },
                                      },
                                      `清理已否决（${counts.rejected}）`,
                                  )
                                : null,
                            h(
                                'span',
                                { style: { fontSize: 11, color: MUTED } },
                                `确定 ${counts.confirmed ?? 0}　待定 ${counts.pending ?? 0}　暂缓 ${counts.deferred ?? 0}　否决 ${counts.rejected ?? 0}`,
                            ),
                        ),
                        h(
                            'div',
                            { style: { padding: '10px 0' } },
                            visibleRows.map((row) =>
                                h(Row, {
                                    key: row.id,
                                    row,
                                    focused: tree?.focus === row.id,
                                    hasChildren: hasChildren.has(row.id),
                                    collapsed: collapsed.has(row.id),
                                    onToggle: toggle,
                                    onFocus: (id) => act({ route: '/focus', body: { id } }),
                                    onMenu: (target, x, y) => setMenu({ row: target, x, y }),
                                }),
                            ),
                        ),
                            ),
                            h(
                                'div',
                                {
                                    style: {
                                        width: 320,
                                        flexShrink: 0,
                                        borderLeft: `1px solid ${BORDER}`,
                                        paddingLeft: 16,
                                        marginLeft: 8,
                                    },
                                },
                                h(Detail, {
                                    node: data.focused ?? null,
                                    onFocus: (id) => act({ route: '/focus', body: { id } }),
                                    onSave: (id, answer) => act({ route: '/answer', body: { id, answer } }),
                                }),
                            ),
                        ),
                    ),
                h(ContextMenu, {
                    menu,
                    onClose: () => setMenu(null),
                    onPick: (patch) => {
                        setMenu(null)
                        const target = patch?.body?.id
                        const deleting = patch?.route === '/remove'
                        // Deleting something still in play must be a deliberate act:
                        // a node below the one being asked, the asked node itself,
                        // or the selected node while a round is live.
                        const targetRow = rows.find((row) => row.id === target)
                        const asking =
                            data.live === true && targetRow !== undefined && (target === data.tree?.focus || targetRow.state === 'pending')
                        if (deleting && target !== undefined && (hasPendingBelow(rows, target) || asking)) {
                            const ok = window.confirm(
                                `${target} 下面还有没问完的节点，或者模型正在问它。删掉会连同整棵子树一起移除，且无法撤销。\n\n确认删除？`,
                            )
                            if (!ok) return
                        }
                        void act(patch)
                    },
                }),
            )
        }

        exports.name = 'dsh-plugin-grill-client'
        exports.inject = ['slots', 'sessions']
        exports.apply = function apply(ctx) {
            sessions = ctx?.sessions ?? null
            const off = []
            try {
                off.push(
                    ctx.slots.inject('conversation.view', () =>
                        ctx.slots.register(
                            {
                                name: 'conversation.view',
                                id: 'grill-tree',
                                order: 50,
                                label: () => '树',
                                // The view lives inside one conversation; its workspace is
                                // that conversation's, never a host-wide "last project".
                                inject: (sessionId) => ({ sessionId }),
                            },
                            TreeView,
                        ),
                    ),
                )
            } catch (error) {
                console.warn('[grill] view slot unavailable:', error)
            }
            if (typeof ctx.effect === 'function') {
                ctx.effect(() => () => {
                    for (const dispose of off) {
                        try {
                            dispose?.()
                        } catch {
                            /* already gone */
                        }
                    }
                })
            }
        }

        return module.exports
    },
})
