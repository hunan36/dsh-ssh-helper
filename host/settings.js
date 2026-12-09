/**
 * Persisted plugin settings.
 *
 * Two fields today:
 * - `approval`: `once` asks the first time and then trusts the approved scope
 *   for `trustMinutes`; `always` skips the approval prompt entirely.
 * - `trustMinutes`: lifetime of one approval in `once` mode.
 *
 * Stored as `settings.json` with mode `0600`. An unreadable file is quarantined
 * by `host/atomic.js` and the store falls back to the defaults.
 *
 * @module host/settings
 */

import path from 'node:path'
import { createJsonFile } from './atomic.js'

/** File name inside the plugin data directory. */
const DATA_FILE = 'settings.json'
/** Accepted approval modes. */
const APPROVAL_MODES = new Set(['once', 'always'])
/** Trust window used when the setting is absent. */
const DEFAULT_TRUST_MINUTES = 30
/** Accepted trust window bounds (one minute .. one day). */
const MIN_TRUST_MINUTES = 1
const MAX_TRUST_MINUTES = 1440

/** Default settings. */
export const DEFAULT_SETTINGS = Object.freeze({ approval: 'once', trustMinutes: DEFAULT_TRUST_MINUTES })

/**
 * Build one tagged error.
 * @param {string} code - machine-readable code.
 * @param {string} message - Chinese message.
 * @returns {Error & { code: string }} tagged error.
 */
function taggedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** @param {unknown} value @returns {boolean} whether the value is a plain object. */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Clamp the trust window to the accepted range.
 * @param {unknown} value - raw minutes.
 * @param {number} fallback - value used when the input is not finite.
 * @returns {number} whole minutes.
 */
function clampMinutes(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(MAX_TRUST_MINUTES, Math.max(MIN_TRUST_MINUTES, Math.round(numeric)))
}

/**
 * Normalize one stored settings document.
 * @param {unknown} parsed - parsed JSON.
 * @param {{ approval: string, trustMinutes: number }} base - values to fall back to.
 * @returns {{ approval: string, trustMinutes: number }} settings.
 */
function normalize(parsed, base) {
  if (!isObject(parsed)) return { ...base }
  return {
    approval: typeof parsed.approval === 'string' && APPROVAL_MODES.has(parsed.approval) ? parsed.approval : base.approval,
    trustMinutes: clampMinutes(parsed.trustMinutes, base.trustMinutes),
  }
}

/**
 * Create the settings store.
 * @param {{ dir: string }} options - plugin data directory.
 * @returns {{
 *   load: () => void,
 *   get: () => { approval: string, trustMinutes: number },
 *   save: (patch?: object) => Promise<{ approval: string, trustMinutes: number }>,
 * }} store API.
 */
export function createSettingsStore({ dir } = {}) {
  if (typeof dir !== 'string' || dir.trim() === '') throw new TypeError('createSettingsStore: dir is required')
  const file = createJsonFile({ dir: path.resolve(dir), filename: DATA_FILE })

  /** @type {{ approval: string, trustMinutes: number }} */
  let current = { ...DEFAULT_SETTINGS }
  let loaded = false

  /** Read the data file once; never throws. */
  function load() {
    if (loaded) return
    loaded = true
    current = normalize(file.read(), DEFAULT_SETTINGS)
  }

  /**
   * @returns {{ approval: string, trustMinutes: number }} copy of the settings.
   */
  function get() {
    if (!loaded) load()
    return { ...current }
  }

  /**
   * Validate and persist a settings patch.
   * @param {object} [patch] - fields to change.
   * @returns {Promise<{ approval: string, trustMinutes: number }>} stored settings.
   */
  async function save(patch = {}) {
    if (!loaded) load()
    const next = { ...current }
    if (patch !== undefined && patch !== null) {
      if (!isObject(patch)) throw taggedError('invalid-input', '设置格式无效')
      if (Object.hasOwn(patch, 'approval')) {
        if (typeof patch.approval !== 'string' || !APPROVAL_MODES.has(patch.approval)) {
          throw taggedError('invalid-input', '授权模式无效：仅支持 once 或 always')
        }
        next.approval = patch.approval
      }
      if (Object.hasOwn(patch, 'trustMinutes')) {
        if (!Number.isFinite(Number(patch.trustMinutes)) || patch.trustMinutes === '' || patch.trustMinutes === null) {
          throw taggedError('invalid-input', '信任窗口必须是数字（分钟）')
        }
        next.trustMinutes = clampMinutes(patch.trustMinutes, current.trustMinutes)
      }
    }
    await file.write(next)
    current = next
    return { ...current }
  }

  return { load, get, save }
}
