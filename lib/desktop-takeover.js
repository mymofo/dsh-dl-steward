/**
 * dsh-dl-steward ↔ DSH Desktop file-save takeover.
 *
 * Wraps Electron's dsh-desktop:file-save IPC handler so remote http(s) files
 * opened from DSH's built-in browser/file cards are downloaded by Steward instead
 * of Electron's direct download. Local/blob/data URLs stay on the original handler.
 */
import path from 'node:path'
import { isLoopbackHost } from './policy.js'

export const FILE_SAVE_CHANNEL = 'dsh-desktop:file-save'
const INSTALL_KEY = Symbol.for('dsh-dl-steward.desktop-takeover')

export function isRemoteHttpUrl(value) {
  let url
  try { url = new URL(String(value)) } catch { return false }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !isLoopbackHost(url.hostname) && url.username === '' && url.password === ''
}

export async function downloadViaManager(manager, request, options = {}) {
  const waitMs = Math.max(30000, Math.min(30 * 60 * 1000, Number(options.waitMs) || 30 * 60 * 1000))
  const submitOptions = { conflict: request.conflict === 'overwrite' ? 'overwrite' : 'keepBoth', origin: { kind: 'desktop', label: 'DSH Desktop 保存' } }
  if (request.folder) submitOptions.folder = request.folder
  if (request.name) submitOptions.name = request.name
  const task = manager.submit(request.url, submitOptions)
  const result = await manager.wait([task.id], waitMs)
  const snapshot = ((result && result.tasks) || []).find((item) => item.id === task.id) || manager.get(task.id)
  if (result && result.timedOut) {
    try { await manager.cancel(task.id) } catch { /* ignore */ }
    throw new Error('dsh-dl-steward 下载超时：' + request.url)
  }
  if (!snapshot || snapshot.status !== 'completed' || !snapshot.filePath) {
    throw new Error('dsh-dl-steward 下载失败：' + ((snapshot && snapshot.error) || (snapshot && snapshot.status) || '未知错误'))
  }
  return snapshot
}

/**
 * @param {any} electron Electron module (or { default: electron })
 * @param {import('./downloader.js').DownloadManager} manager
 */
export function installDesktopTakeover(electron, manager, options = {}) {
  const e = electron && electron.default ? electron.default : electron
  const ipcMain = e && (e.ipcMain || (e.default && e.default.ipcMain))
  const dialog = e && (e.dialog || (e.default && e.default.dialog))
  const BrowserWindow = e && (e.BrowserWindow || (e.default && e.default.BrowserWindow))
  if (!manager || typeof manager.submit !== 'function' || typeof manager.wait !== 'function') return { installed: false, reason: 'manager unavailable' }
  if (!ipcMain || typeof ipcMain.handle !== 'function' || typeof ipcMain.removeHandler !== 'function') return { installed: false, reason: 'ipcMain unavailable' }
  if (globalThis[INSTALL_KEY]) return { installed: false, reason: 'already installed' }
  const handlers = ipcMain._invokeHandlers
  const original = handlers && typeof handlers.get === 'function' ? handlers.get(FILE_SAVE_CHANNEL) : undefined
  if (typeof original !== 'function') return { installed: false, reason: 'dsh file-save handler not found' }

  const isTrustedSender = typeof options.isTrustedSender === 'function'
    ? options.isTrustedSender
    : (event) => {
        try {
          const frame = event && event.senderFrame
          const sender = event && event.sender
          if (frame && frame.parent) return false
          if (frame && sender && sender.mainFrame && frame !== sender.mainFrame) return false
          const raw = String((frame && frame.url) || (sender && typeof sender.getURL === 'function' ? sender.getURL() : '') || '')
          if (!raw) return false
          const url = new URL(raw)
          if (url.protocol === 'file:') return true
          return (url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname)
        } catch { return false }
      }
  const wrapper = async (event, value) => {
    if (!value || typeof value !== 'object' || !isRemoteHttpUrl(value.url)) return original(event, value)
    if (!isTrustedSender(event)) return original(event, value)
    const request = { url: String(value.url) }
    if (typeof value.name === 'string' && value.name !== '') request.name = value.name
    if (value.mode === 'saveAs' && dialog && typeof dialog.showSaveDialog === 'function') {
      try {
        const win = BrowserWindow && typeof BrowserWindow.fromWebContents === 'function' ? BrowserWindow.fromWebContents(event && event.sender) : undefined
        const picked = win ? await dialog.showSaveDialog(win, { defaultPath: request.name }) : await dialog.showSaveDialog({ defaultPath: request.name })
        if (!picked || picked.canceled || typeof picked.filePath !== 'string' || picked.filePath === '') return { status: 'cancelled' }
        request.folder = path.dirname(picked.filePath)
        request.name = path.basename(picked.filePath)
        request.conflict = 'overwrite'
      } catch (error) {
        throw new Error('dsh-dl-steward 保存对话框失败：' + String(error && error.message ? error.message : error))
      }
    }
    let snapshot
    try {
      snapshot = await downloadViaManager(manager, request, options)
    } catch (error) {
      throw new Error('dsh-dl-steward 保存失败：' + String(error && error.message ? error.message : error))
    }
    return { status: 'saved', path: snapshot.filePath }
  }

  try {
    ipcMain.removeHandler(FILE_SAVE_CHANNEL)
    ipcMain.handle(FILE_SAVE_CHANNEL, wrapper)
  } catch (error) {
    return { installed: false, reason: String(error && error.message ? error.message : error) }
  }
  const state = { ipcMain, original }
  globalThis[INSTALL_KEY] = state
  return {
    installed: true,
    dispose() {
      if (globalThis[INSTALL_KEY] !== state) return
      try {
        ipcMain.removeHandler(FILE_SAVE_CHANNEL)
        ipcMain.handle(FILE_SAVE_CHANNEL, original)
      } catch { /* ignore */ }
      delete globalThis[INSTALL_KEY]
    },
  }
}
