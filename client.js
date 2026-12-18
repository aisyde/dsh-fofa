window.__ModuleLoader__.load({
  id: '@local/dsh-fofa-quota',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useSyncExternalStore, useState, useCallback, useEffect } = React

    const PANEL_ID = '@local/dsh-fofa-quota'
    const NS = 'fofaQuota'
    const QUOTA_URL = 'api/local-fofa-quota/quota'
    const ACCOUNTS_URL = 'api/local-fofa-quota/accounts'

    const zh = {
      panel: 'FOFA',
      title: 'FOFA 账号',
      total_download: '总下载额度',
      total_query: '总查询额度',
      login_cookie: 'Cookie 登录',
      login_api: 'API 登录',
      adding: '验证中…',
      refresh: '刷新',
      refreshing: '刷新中…',
      updated: '更新于 {time}',
      waiting: '正在读取 FOFA 额度…',
      failed: '读取失败',
      retry: '重试',
      remove: '移除',
      section_cookie: 'Cookie 登录',
      section_api: 'API 登录',
      download: '下载',
      query: '查询',
      quota_unknown: '—',
      account_error: '读取失败',
      added: '已添加 {id}',
      removed: '已移除 {id}',
      no_accounts: '暂无账号',
      col_account: '账号',
      col_valid: '有效性',
      col_download: '下载额度',
      col_query: '查询额度',
      col_action: '操作',
      placeholder: '粘贴 Cookie 或 API Key',
      overview: '额度总览',
      accounts_count: '{count} 个账号',
      enter_value: '请输入 Cookie 或 API Key',
      detected_api: '已识别 API Key',
      detected_cookie: '已识别 Cookie',
      batch_hint: '每行一个，自动识别 Cookie / API Key',
      batch_result: '成功 {added} 个，失败 {failed} 个',
      valid: '有效',
      invalid: '无效',
    }
    const en = {
      panel: 'FOFA',
      title: 'FOFA accounts',
      total_download: 'Total download quota',
      total_query: 'Total query quota',
      login_cookie: 'Cookie login',
      login_api: 'API login',
      adding: 'Verifying…',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      updated: 'Updated at {time}',
      waiting: 'Reading FOFA quota…',
      failed: 'Could not read quota',
      retry: 'Retry',
      remove: 'Remove',
      section_cookie: 'Cookie login',
      section_api: 'API login',
      download: 'Download',
      query: 'Query',
      quota_unknown: '—',
      account_error: 'read failed',
      added: 'Added {id}',
      removed: 'Removed {id}',
      no_accounts: 'No accounts',
      col_account: 'Account',
      col_valid: 'Validity',
      col_download: 'Download quota',
      col_query: 'Query quota',
      col_action: 'Action',
      placeholder: 'Paste Cookie or API Key',
      overview: 'Quota overview',
      accounts_count: '{count} accounts',
      enter_value: 'Enter a Cookie or API key',
      detected_api: 'API key detected',
      detected_cookie: 'Cookie detected',
      batch_hint: 'One per line — Cookie / API key auto-detected',
      batch_result: '{added} added, {failed} failed',
      valid: 'Valid',
      invalid: 'Invalid',
    }

    function formatNumber(value) {
      if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—'
      return Number(value).toLocaleString('en-US')
    }

    /** One account's download and query allowances, whichever endpoint family it uses. */
    function allowances(account) {
      if (account.kind === 'cookie') {
        const web = account.web_quota
        if (!web || web.status !== 'ok') return null
        return { download: web.web_data?.remaining ?? null, query: web.web_query?.remaining ?? null }
      }
      const api = account.api_quota
      if (!api || api.status !== 'ok') return null
      return { download: api.remain_api_data ?? null, query: api.remain_api_query ?? null }
    }

    async function readJson(url, init) {
      const carrier = globalThis.__DSH_TRANSPORT__?.fetch
      const request = new URL(url, document.baseURI)
      const options = { credentials: 'include', cache: 'no-store', ...init }
      const response = carrier ? await carrier(request, options) : await fetch(request, options)
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      return { ok: response.ok, status: response.status, payload }
    }

    function createQuotaStore() {
      let state = { snapshot: null, pending: true, error: null, notice: null }
      const listeners = new Set()
      let controller
      let started = false

      const emit = () => { for (const listener of listeners) listener() }
      const patch = (next) => { state = { ...state, ...next }; emit() }

      const fetchNow = async (force = false) => {
        if (!force && controller !== undefined) return
        controller?.abort()
        const current = new AbortController()
        controller = current
        patch({ pending: true })
        try {
          const url = force ? `${QUOTA_URL}?force=1` : QUOTA_URL
          const { ok, status, payload } = await readJson(url, { method: 'GET', signal: current.signal, headers: { accept: 'application/json' } })
          if (current.signal.aborted) return
          if (!ok || !payload || !Array.isArray(payload.accounts)) throw new Error(`HTTP ${status}`)
          patch({ snapshot: payload, error: null })
        } catch (reason) {
          if (current.signal.aborted) return
          patch({ error: reason instanceof Error ? reason.message : String(reason) })
        } finally {
          if (controller === current) {
            controller = undefined
            if (!current.signal.aborted) patch({ pending: false })
          }
        }
      }

      const start = () => {
        if (started) return
        started = true
        queueMicrotask(() => { if (started) void fetchNow(true) })
      }
      const stop = () => {
        if (!started) return
        started = false
        controller?.abort()
        controller = undefined
      }

      return {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          start()
          return () => { listeners.delete(listener); if (listeners.size === 0) stop() }
        },
        refresh() { void fetchNow(true) },
        notify(notice) { patch({ notice }); void fetchNow(true) },
      }
    }

    const quotaStore = createQuotaStore()
    const useQuota = () => useSyncExternalStore(quotaStore.subscribe, quotaStore.getSnapshot)

    /** Inline SVG icons — never emoji for structural icons. */
    function Icon({ name, size = 16 }) {
      const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' }
      if (name === 'refresh') return h('svg', common,
        h('path', { d: 'M20 6v5h-5M4 18v-5h5' }),
        h('path', { d: 'M6.1 8.2A7 7 0 0 1 18.7 7L20 11M4 13l1.3 4a7 7 0 0 0 12.6-1.2' }))
      if (name === 'key') return h('svg', common,
        h('circle', { cx: 8, cy: 15, r: 4 }), h('path', { d: 'M10.8 12.2 20 3M17 6l2 2M14 9l2 2' }))
      if (name === 'close') return h('svg', common, h('path', { d: 'M6 6l12 12M18 6 6 18' }))
      if (name === 'down') return h('svg', common, h('path', { d: 'M12 3v12M7 10l5 5 5-5M4 21h16' }))
      if (name === 'search') return h('svg', common,
        h('circle', { cx: 11, cy: 11, r: 7 }), h('path', { d: 'M16 16l5 5' }))
      return h('svg', common, h('circle', { cx: 12, cy: 12, r: 9 }))
    }

    /** KPI strip: two oversized numbers with a manual Refresh action in the middle. */
    function KpiStrip({ t, download, query, pending, onRefresh }) {
      return h('div', { className: 'fq-kpis' },
        h('div', { className: 'fq-kpi', 'data-fofa-total': 'download' },
          h('div', { className: 'fq-kpi-label' }, h(Icon, { name: 'down', size: 12 }), t('total_download')),
          h('div', { className: 'fq-kpi-value' }, download)),
        h('div', { className: 'fq-kpi-middle' },
          h('button', {
            className: 'fq-refresh-btn', type: 'button', disabled: pending,
            'data-fofa-action': 'refresh', 'aria-label': t('refresh'),
            onClick: onRefresh,
          }, h(Icon, { name: 'refresh', size: 13 }), pending ? t('refreshing') : t('refresh'))),
        h('div', { className: 'fq-kpi fq-kpi-amber', 'data-fofa-total': 'query' },
          h('div', { className: 'fq-kpi-label' }, h(Icon, { name: 'search', size: 12 }), t('total_query')),
          h('div', { className: 'fq-kpi-value' }, query)))
    }

    /** One shared multi-line input + two login buttons. Multiple lines trigger batch auto-detection. */
    function LoginBar({ t, onDone }) {
      const [value, setValue] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const [notice, setNotice] = useState(null)
      const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const isBatch = lines.length > 1
      const looksLikeApiKey = lines.length === 1 && /^[0-9a-fA-F]{32}$/.test(lines[0])
      const hint = isBatch ? t('batch_hint') : (lines.length ? t(looksLikeApiKey ? 'detected_api' : 'detected_cookie') : '')

      const submit = useCallback(async () => {
        if (!lines.length) { setError(t('enter_value')); return }
        if (busy) return
        setBusy(true)
        setError(null)
        setNotice(null)
        try {
          const payloadBody = isBatch
            ? { action: 'add-batch', value }
            : { action: looksLikeApiKey ? 'add-api-key' : 'add-cookie', value: lines[0] }
          const { ok, status, payload } = await readJson(ACCOUNTS_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payloadBody),
          })
          if (!ok || !payload?.ok) throw new Error(payload?.error || `HTTP ${status}`)
          setValue('')
          if (payload.added !== undefined) {
            const failedDetails = (payload.results ?? []).filter((entry) => !entry.ok).slice(0, 3).map((entry) => entry.error).join('；')
            setNotice(t('batch_result', { added: payload.added, failed: payload.failed }) + (failedDetails ? ` — ${failedDetails}` : ''))
          }
          onDone(payload)
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason))
        } finally {
          setBusy(false)
        }
      }, [value, lines, isBatch, looksLikeApiKey, busy, onDone, t])

      const onKeyDown = useCallback((event) => {
        if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return
        event.preventDefault()
        void submit()
      }, [submit])

      const inputWrap = h('div', { className: 'fq-input-wrap' },
        h(Icon, { name: 'key', size: 14 }),
        h('textarea', {
          className: 'fq-input', rows: 1, value, spellCheck: false, autoComplete: 'off',
          placeholder: t('placeholder'), 'aria-label': t('batch_hint'), disabled: busy,
          onChange: (event) => { setValue(event.target.value); if (error) setError(null); if (notice) setNotice(null) },
          onKeyDown,
        }))
      const segmented = h('div', { className: 'fq-segmented', role: 'group', 'aria-label': t('title') },
        h('button', {
          className: 'fq-seg' + (!looksLikeApiKey && !isBatch ? ' is-active' : ''), type: 'button', disabled: busy,
          'data-fofa-login': 'cookie', 'data-fofa-action': 'login-cookie',
          'aria-pressed': String(!looksLikeApiKey && !isBatch), onClick: () => submit(),
        }, t('login_cookie')),
        h('button', {
          className: 'fq-seg' + (looksLikeApiKey && !isBatch ? ' is-active' : ''), type: 'button', disabled: busy,
          'data-fofa-login': 'api', 'data-fofa-action': 'login-api',
          'aria-pressed': String(looksLikeApiKey && !isBatch), onClick: () => submit(),
        }, t('login_api')))
      const commandLine = h('div', { className: 'fq-command-line' }, inputWrap, segmented)
      const messages = [
        hint && !error && h('div', { className: 'fq-hint' }, hint),
        notice && !error && h('div', { className: 'fq-login-notice', role: 'status' }, notice),
        error && h('div', { className: 'fq-login-error', role: 'alert' }, error),
      ].filter(Boolean)
      return h('div', { className: 'fq-command' }, commandLine, ...messages)
    }

    function AccountRow({ account, t }) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const allowance = allowances(account)
      const remove = useCallback(async () => {
        if (busy) return
        setBusy(true)
        setError(null)
        try {
          const { ok, status, payload } = await readJson(ACCOUNTS_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ action: 'remove', id: account.id }),
          })
          if (!ok || !payload?.ok) throw new Error(payload?.error || `HTTP ${status}`)
          quotaStore.notify({ kind: 'removed', id: account.id })
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason))
        } finally {
          setBusy(false)
        }
      }, [busy, account.id])
      const accountError = error || (account.status === 'error' ? (account.error || t('account_error')) : null)
      return h(React.Fragment, null,
        h('tr', { 'data-fofa-account': account.id, 'data-fofa-kind': account.kind },
          h('td', { className: 'fq-account-name', title: account.username || account.id },
            account.name || account.id),
          h('td', { className: 'fq-valid ' + (account.status === 'ok' ? 'is-valid' : 'is-invalid') },
            t(account.status === 'ok' ? 'valid' : 'invalid')),
          h('td', { className: 'fq-num' }, allowance ? formatNumber(allowance.download) : t('quota_unknown')),
          h('td', { className: 'fq-num' }, allowance ? formatNumber(allowance.query) : t('quota_unknown')),
          h('td', { className: 'fq-act' },
            h('button', {
              className: 'fq-icon-btn fq-remove', type: 'button', disabled: busy,
              title: t('remove'), 'aria-label': `${t('remove')} ${account.id}`,
              'data-fofa-action': 'remove', onClick: remove,
            }, busy ? '…' : h(Icon, { name: 'close', size: 13 })))),
        accountError && h('tr', { className: 'fq-err-row' },
          h('td', { colSpan: 5 }, accountError)))
    }

    /** One side as a borderless, ruled table — headers carry the labels once. */
    function AccountTable({ titleKey, list, kind, t }) {
      const sorted = [...list].sort((left, right) => Number(right.status === 'ok') - Number(left.status === 'ok'))
      return h('section', { className: 'fq-card', 'data-fofa-group': kind },
        h('header', { className: 'fq-card-head' },
          h('span', { className: 'fq-dot' + (kind === 'cookie' ? ' fq-dot-blue' : ' fq-dot-amber') }),
          h('h3', null, t(titleKey)),
          h('span', { className: 'fq-count' }, t('accounts_count', { count: list.length }))),
        h('table', { className: 'fq-table' },
          h('thead', null, h('tr', null,
            h('th', null, t('col_account')),
            h('th', null, t('col_valid')),
            h('th', { className: 'fq-num' }, t('col_download')),
            h('th', { className: 'fq-num' }, t('col_query')),
            h('th', { className: 'fq-act' }, t('col_action')))),
          h('tbody', null,
            sorted.length
              ? sorted.map((account) => h(AccountRow, { key: account.id, account, t }))
              : h('tr', null, h('td', { className: 'fq-empty', colSpan: 5 }, t('no_accounts'))))))
    }

    const styles = `
      .fq-root { box-sizing: border-box; width: 100%; min-width: 0; padding: 16px 12px 14px; color: var(--dsw-alias-label-primary); font: inherit; }
      .fq-root *, .fq-root *::before, .fq-root *::after { box-sizing: border-box; }
      .fq-header { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; margin: 0 0 14px; }
      .fq-header h2 { margin: 0; font-size: 13px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
      .fq-header span { color: var(--dsw-alias-label-secondary); font-size: 10px; }
      .fq-kpis { display: grid; grid-template-columns: 1fr auto 1fr; align-items: stretch; gap: 1px; margin-bottom: 14px; background: var(--dsw-alias-border-l1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; overflow: hidden; }
      .fq-kpi { min-width: 0; padding: 12px 12px 11px; background: var(--dsw-alias-bg-layer-2); text-align: center; }
      .fq-kpi-label { display: flex; align-items: center; justify-content: center; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 10px; letter-spacing: .04em; white-space: nowrap; }
      .fq-kpi-value { margin-top: 3px; font-size: clamp(22px, 5vw, 30px); line-height: 1.05; font-weight: 700; letter-spacing: -.03em; font-variant-numeric: tabular-nums; text-align: center; }
      .fq-kpi-amber .fq-kpi-value { color: var(--dsw-alias-state-warn-primary); }
      .fq-kpi-middle { display: grid; place-items: center; padding: 0 10px; background: var(--dsw-alias-bg-layer-2); }
      .fq-refresh-btn { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 7px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease; }
      .fq-refresh-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .fq-refresh-btn:disabled { opacity: .5; cursor: default; }
      .fq-command { margin-bottom: 14px; }
      .fq-command-line { display: flex; align-items: center; gap: 6px; }
      .fq-input-wrap { display: flex; align-items: center; gap: 6px; flex: 1 1 90px; min-width: 0; height: 39px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
      .fq-input-wrap:focus-within { border-color: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); }
      .fq-input { flex: 1; min-width: 0; min-height: 37px; max-height: 76px; resize: vertical; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; }
      .fq-input::placeholder { color: var(--dsw-alias-label-secondary); }
      .fq-segmented { display: inline-flex; flex: 0 0 auto; padding: 3px; gap: 2px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); }
      .fq-seg { height: 39px; padding: 0 14px; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; white-space: nowrap; cursor: pointer; transition: background .12s ease, color .12s ease; }
      .fq-seg:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
      .fq-seg.is-active { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-layer-1); }
      .fq-seg:disabled, .fq-icon-btn:disabled { opacity: .45; cursor: default; }
      .fq-icon-btn { display: grid; place-items: center; flex: 0 0 auto; width: 39px; height: 39px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background .12s ease, color .12s ease; }
      .fq-icon-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .fq-hint, .fq-login-error { margin-top: 6px; font-size: 10px; line-height: 14px; overflow-wrap: anywhere; }
      .fq-login-notice { margin-top: 6px; font-size: 10px; line-height: 14px; color: var(--dsw-alias-state-success-primary); overflow-wrap: anywhere; }
      .fq-hint { color: var(--dsw-alias-label-secondary); }
      .fq-login-error { color: var(--dsw-alias-state-error-primary); }
      .fq-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      .fq-card { min-width: 0; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 10px 10px 6px; }
      .fq-card-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
      .fq-card-head h3 { margin: 0; font-size: 11px; font-weight: 650; letter-spacing: .03em; }
      .fq-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: var(--dsw-alias-brand-primary); }
      .fq-dot-amber { background: var(--dsw-alias-state-warn-primary); }
      .fq-count { margin-left: auto; color: var(--dsw-alias-label-secondary); font-size: 9px; }
      .fq-table { width: 100%; border-collapse: collapse; font-size: 11px; }
      .fq-table th { padding: 4px 4px 6px; border-bottom: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); font-size: 9px; font-weight: 600; text-align: center; white-space: nowrap; }
      .fq-table td { padding: 7px 4px; border-bottom: 1px solid var(--dsw-alias-border-l1); text-align: center; }
      .fq-table tbody tr:last-child td { border-bottom: none; }
      .fq-table tbody tr:hover td { background: var(--dsw-alias-bg-layer-2); }
      .fq-num { text-align: center; font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
      .fq-act { width: 24px; text-align: center; }
      .fq-account-name { max-width: 90px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: center; }
      .fq-valid { font-size: 10px; font-weight: 600; white-space: nowrap; }
      .fq-valid.is-valid { color: var(--dsw-alias-state-success-primary); }
      .fq-valid.is-invalid { color: var(--dsw-alias-state-error-primary); }
      .fq-empty { padding: 14px 4px !important; color: var(--dsw-alias-label-secondary); text-align: center; }
      .fq-err-row td { color: var(--dsw-alias-state-error-primary); font-size: 10px; overflow-wrap: anywhere; }
      .fq-remove { width: 20px; height: 20px; border: none; background: transparent; }
      .fq-remove:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); }
      .fq-error, .fq-notice { margin-bottom: 10px; padding: 7px 9px; border-radius: 7px; font-size: 10px; line-height: 14px; }
      .fq-error { border: 1px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
      .fq-notice { border: 1px solid var(--dsw-alias-state-success-primary); color: var(--dsw-alias-state-success-primary); }
      .fq-loading { padding: 22px 0; text-align: center; color: var(--dsw-alias-label-secondary); font-size: 11px; }
      .fq-status { margin-top: 12px; display: flex; justify-content: space-between; color: var(--dsw-alias-label-secondary); font-size: 9px; }
      .fq-root :is(button, input, a):focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      @media (max-width: 560px) { .fq-grid { grid-template-columns: 1fr; } .fq-command-line { flex-wrap: wrap; } .fq-kpis { grid-template-columns: 1fr 1fr; } .fq-kpi-middle { grid-column: 1 / -1; padding: 6px 0; } }
      @media (prefers-reduced-motion: reduce) { .fq-seg, .fq-icon-btn { transition: none; } }
        `

    function FofaPanel({ t }) {
      const { snapshot, pending, error, notice } = useQuota()
      const [noticeText, setNoticeText] = useState(null)

      useEffect(() => {
        if (!notice) return undefined
        setNoticeText(t(notice.kind === 'removed' ? 'removed' : 'added', { id: notice.id }))
        const timer = setTimeout(() => setNoticeText(null), 4000)
        return () => clearTimeout(timer)
      }, [notice, t])

      const onDone = useCallback((payload) => {
        quotaStore.notify({ kind: 'added', id: payload.id })
      }, [])

      const totals = snapshot?.totals
      const accounts = snapshot?.accounts ?? []
      const cookies = accounts.filter((account) => account.kind === 'cookie')
      const apiKeys = accounts.filter((account) => account.kind === 'api_key')
      const updated = snapshot ? new Date(snapshot.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : ''

      return h('div', { className: 'fq-root', 'data-fofa-panel': 'true' },
        h('style', null, styles),
        h('div', { className: 'fq-header' },
          h('h2', null, t('title')),
          h('span', null, t('overview'))),
        h(KpiStrip, {
          t, download: formatNumber(totals?.download), query: formatNumber(totals?.query),
          pending, onRefresh: () => quotaStore.refresh(),
        }),
        h(LoginBar, { t, onDone }),
        error && h('div', { className: 'fq-error', role: 'alert' }, `${t('failed')}: ${error}`),
        noticeText && h('div', { className: 'fq-notice', role: 'status' }, noticeText),
        !snapshot && pending
          ? h('div', { className: 'fq-loading' }, t('waiting'))
          : h('div', { className: 'fq-grid' },
              h(AccountTable, { titleKey: 'section_cookie', list: cookies, kind: 'cookie', t }),
              h(AccountTable, { titleKey: 'section_api', list: apiKeys, kind: 'api_key', t })),
        h('div', { className: 'fq-status' },
          h('span', null, updated ? t('updated', { time: updated }) : ''),
          h('span', null, pending ? t('refreshing') : '')))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)

        function PanelWithLocale() {
          return h(FofaPanel, { t })
        }

        function PanelIcon({ size }) {
          return h('svg', {
            width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true',
            stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
          },
          h('rect', { x: 3, y: 5, width: 18, height: 14, rx: 2.5 }),
          h('path', { d: 'M7 14l3-3 2.5 2 4-5 2.5 2' }))
        }

        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'local-fofa-quota: dictionaries')
        ctx.effect(() => ctx.slots.inject('main', function* () {
          yield ctx.slots.register({ name: 'main', key: PANEL_ID, locale: NS }, PanelWithLocale)
        }), 'local-fofa-quota: main panel')
        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 5, label: () => t('panel'), locale: NS,
        }, PanelIcon)), 'local-fofa-quota: sidebar entry')
      },
    }
  },
})
