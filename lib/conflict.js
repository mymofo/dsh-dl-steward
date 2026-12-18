export const GHD_PACKAGE_NAME = 'dsh-ghd-freedownload'
export const GHD_AUTO_DISABLE_DELAY_MS = 400

/**
 * Runtime probe for the settings page. "Installed" means a plugin row exists,
 * even when the user (or Steward) has disabled it; DSH keeps disabled rows in
 * listPlugins(). Detection is deliberately fail-open: if the host cannot list
 * plugins we report `available:false` instead of falsely claiming GHD is absent.
 */
export async function inspectGhdPlugin(pluginManager) {
  const unavailable = { available: false, installed: null, enabled: null, error: '' }
  if (!pluginManager || typeof pluginManager.listPlugins !== 'function') return unavailable
  try {
    const rows = await pluginManager.listPlugins()
    const matches = (Array.isArray(rows) ? rows : []).filter((row) => row && row.moduleName === GHD_PACKAGE_NAME)
    return {
      available: true,
      installed: matches.length > 0,
      enabled: matches.some((row) => row.enabled === true),
      error: '',
    }
  } catch (error) {
    return Object.assign(unavailable, { available: true, error: String(error && error.message ? error.message : error) })
  }
}

function warn(logger, message) {
  try { logger?.warn?.(message) } catch { /* ignore */ }
}

function outcomeFailure(outcome) {
  if (!outcome || typeof outcome !== 'object' || outcome.application !== 'failed') return ''
  const error = outcome.error
  if (typeof error === 'string' && error) return error
  if (error && typeof error === 'object') {
    const code = typeof error.code === 'string' ? error.code : ''
    const diagnostic = typeof error.diagnostic === 'string' ? error.diagnostic : ''
    if (code && diagnostic) return code + ': ' + diagnostic
    if (diagnostic || code) return diagnostic || code
  }
  return 'plugin manager reported failure'
}

export async function disableGhdIfEnabled(pluginManager, options = {}) {
  const logger = options.logger
  const disabled = []
  const errors = []
  if (!pluginManager || typeof pluginManager.listPlugins !== 'function') {
    return { status: 'unavailable', disabled, errors }
  }
  let rows
  try {
    rows = await pluginManager.listPlugins()
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    errors.push(message)
    warn(logger, '[dl-steward] Could not inspect plugins to disable ' + GHD_PACKAGE_NAME + ': ' + message)
    return { status: 'error', disabled, errors }
  }
  const targets = (Array.isArray(rows) ? rows : []).filter((row) => row
    && row.moduleName === GHD_PACKAGE_NAME
    && row.enabled === true
    && row.readOnlyReason === undefined
    && typeof row.entryId === 'string')
  for (const row of targets) {
    if (typeof pluginManager.setPluginEnabled !== 'function') {
      errors.push('pluginManager.setPluginEnabled is unavailable')
      break
    }
    try {
      const outcome = await pluginManager.setPluginEnabled(row.entryId, false)
      const failure = outcomeFailure(outcome)
      if (failure) {
        errors.push(failure)
        warn(logger, '[dl-steward] Failed to disable ' + GHD_PACKAGE_NAME + ': ' + failure)
        continue
      }
      if (outcome === 'overridden') {
        const message = GHD_PACKAGE_NAME + ' is still enabled (override was not applied)'
        errors.push(message)
        warn(logger, '[dl-steward] ' + message)
        continue
      }
      disabled.push(row.entryId)
    } catch (error) {
      const message = String(error && error.message ? error.message : error)
      errors.push(message)
      warn(logger, '[dl-steward] Failed to disable ' + GHD_PACKAGE_NAME + ': ' + message)
    }
  }
  const status = disabled.length > 0 ? (errors.length > 0 ? 'partial' : 'disabled') : (errors.length > 0 ? 'error' : 'ok')
  return { status, disabled, errors }
}

export function scheduleGhdAutoDisable(ctx, options = {}) {
  const logger = options.logger ?? ctx?.logger
  const requestedDelay = Number(options.delayMs)
  const delayMs = Number.isFinite(requestedDelay) ? Math.max(0, requestedDelay) : GHD_AUTO_DISABLE_DELAY_MS
  let disposed = false
  let armed = false
  let timer = null
  let unsubscribe = null

  const run = async () => {
    if (disposed) return
    if (typeof options.enabled === 'function' && !options.enabled()) return
    if (options.enabled === false) return
    let pluginManager
    try {
      pluginManager = typeof ctx?.get === 'function' ? ctx.get('pluginManager') : ctx?.pluginManager
    } catch (error) {
      warn(logger, '[dl-steward] Could not read pluginManager: ' + String(error && error.message ? error.message : error))
      return
    }
    if (!pluginManager) return
    let result
    try {
      // DSH mounts HMR-reloaded plugins inside an AsyncLocalStorage transaction.
      // Timers inherit that store, and pluginManager.setPluginEnabled rejects
      // nested HMR transactions. Leave the inherited store before toggling.
      const hmr = typeof ctx?.get === 'function' ? ctx.get('hmr') : null
      const executing = hmr && hmr.executing
      if (executing && typeof executing.getStore === 'function' && typeof executing.exit === 'function' && executing.getStore()) {
        result = await executing.exit(() => disableGhdIfEnabled(pluginManager, { logger }))
      } else {
        result = await disableGhdIfEnabled(pluginManager, { logger })
      }
    } catch (error) {
      warn(logger, '[dl-steward] Failed to schedule ' + GHD_PACKAGE_NAME + ' auto-disable: ' + String(error && error.message ? error.message : error))
      return
    }
    if (result.disabled.length > 0) {
      try { logger?.info?.('[dl-steward] Disabled conflicting plugin ' + GHD_PACKAGE_NAME) } catch { /* ignore */ }
    }
  }

  const arm = () => {
    if (disposed || armed) return
    armed = true
    timer = setTimeout(() => {
      timer = null
      void run()
    }, delayMs)
    timer.unref?.()
  }

  let ready = null
  try { ready = typeof ctx?.get === 'function' ? ctx.get('appReady') : null } catch { ready = null }
  if (ready && typeof ready.onReady === 'function') {
    try { unsubscribe = ready.onReady(arm) } catch { arm() }
  } else {
    arm()
  }

  return () => {
    disposed = true
    if (timer) { clearTimeout(timer); timer = null }
    if (typeof unsubscribe === 'function') {
      try { unsubscribe() } catch { /* ignore */ }
      unsubscribe = null
    }
  }
}
