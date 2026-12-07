/**
 * Backup archive inspection and cleanup.
 *
 * Two things accumulate on a deploy host: the archives written before each
 * update, and — from releases that predate the `/tmp` root — archives stored
 * next to the app directory in `.ssh-helper-backups`. `list` is read-only and
 * reports both locations; `prune` keeps the newest N archives, `purge` deletes
 * everything for one resource.
 *
 * Because `prune`/`purge` delete files, `host/gate.js` turns them into an
 * approval prompt. The gate resolves a target, builds the prompt from it and
 * pins it; the tool body then executes the pinned target, so the directories
 * that get deleted are exactly the ones the operator read in the prompt.
 *
 * Every directory comes from `host/shell.js` (`backupLayout` for the current
 * location, `legacyBackupDir` for the old one), so a caller can never point a
 * delete at an arbitrary path. All values are quoted with `shQuote`.
 *
 * @module host/backups
 */

import { backupLayout, DEFAULT_BACKUP_ROOT, legacyBackupDir, safeSegment, shQuote, validateRemotePath } from './shell.js'

/** Accepted actions. */
const ACTIONS = new Set(['list', 'prune', 'purge'])
/** Accepted scopes. */
const SCOPES = new Set(['current', 'legacy', 'both'])
/** Default archive retention used when a resource carries no value. */
const DEFAULT_KEEP = 5
/** Minimum accepted retention. */
const MIN_KEEP = 1
/** Maximum accepted retention. */
const MAX_KEEP = 50
/** Cached pin lifetime (15 minutes), matching the update plan TTL. */
const PIN_TTL_MS = 15 * 60 * 1000
/** Maximum pinned targets. */
const PIN_MAX = 50
/** Captured output tail length. */
const TAIL_MAX_LENGTH = 4096
/** Suffix of an archive that is still being written. */
const PARTIAL_SUFFIX = '.partial'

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

/** @returns {Error} invalid-input error. */
function invalid(message) {
  return taggedError('invalid-input', message)
}

/** @returns {Error} not-found error. */
function notFound(message) {
  return taggedError('not-found', message)
}

/**
 * Clamp one integer option.
 * @param {unknown} value - raw value.
 * @param {number} fallback - default.
 * @param {number} min - lower bound.
 * @param {number} max - upper bound.
 * @returns {number} clamped integer.
 */
function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) return fallback
  return Math.min(max, Math.max(min, Math.round(numeric)))
}

/**
 * Keep the last `max` characters of one output string.
 * @param {unknown} value - raw output.
 * @param {number} max - maximum length.
 * @returns {string} tail.
 */
function tail(value, max = TAIL_MAX_LENGTH) {
  if (typeof value !== 'string') return ''
  return value.length <= max ? value : value.slice(value.length - max)
}

/**
 * Extract one `###NAME` section body.
 * @param {string} text - command output.
 * @param {string} name - section name.
 * @returns {string} section body (empty when absent).
 */
export function sectionBody(text, name) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim() === `###${name}`)
  if (start === -1) return ''
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^###[A-Z_]+$/.test(lines[index].trim())) break
    body.push(lines[index])
  }
  return body.join('\n').trim()
}

/**
 * Parse one archive listing into sorted file names.
 *
 * Only names shaped like `<segment>-<stamp>.tar.gz` are accepted, so a stray
 * file or a shell diagnostic in the output can never become a delete target.
 *
 * @param {string} text - `ls -1` output.
 * @param {string} segment - sanitized resource segment.
 * @returns {string[]} archive file names, newest first.
 */
export function parseArchives(text, segment) {
  const names = []
  const pattern = new RegExp(`^${segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d{8}T\\d{6}Z\\.tar\\.gz$`)
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const name = rawLine.trim()
    if (name === '' || !pattern.test(name) || names.includes(name)) continue
    names.push(name)
  }
  return names.sort().reverse()
}

/**
 * Parse one `du -sk`-shaped value into kilobytes.
 * @param {string} text - raw text.
 * @returns {number} kilobytes (0 when unknown).
 */
export function parseKB(text) {
  const match = /(\d+)/.exec(String(text ?? ''))
  if (match === null) return 0
  const value = Number.parseInt(match[1], 10)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

/**
 * Build the read-only listing command for one directory.
 * @param {string} dir - absolute backup directory.
 * @param {string} segment - sanitized resource segment.
 * @param {string} prefix - section prefix (`CURRENT` or `LEGACY`).
 * @returns {string} shell command.
 */
function listingCommand(dir, segment, prefix) {
  return [
    `printf '###${prefix}_ARCHIVES\\n'`,
    // `cd` first so `ls` prints bare file names; a full path would make the
    // listing parser (and the rendered output) depend on the directory length.
    `if [ -d ${shQuote(dir)} ]; then ( cd ${shQuote(dir)} && ls -1 ${shQuote(`${segment}-`)}*.tar.gz 2>/dev/null ); fi`,
    `printf '###${prefix}_KB\\n'`,
    `if [ -d ${shQuote(dir)} ]; then du -sk ${shQuote(dir)} 2>/dev/null | awk '{print $1}'; fi`,
    `printf '###${prefix}_EXISTS\\n'`,
    `if [ -d ${shQuote(dir)} ]; then printf 'yes\\n'; else printf 'no\\n'; fi`,
  ].join('\n')
}

/**
 * Create the backup maintenance service.
 * @param {{ ssh: object, now?: () => number, backupRoot?: string }} options - ssh client and defaults.
 * @returns {object} service with `resolve`, `list`, `execute`, `pin`, `peek` and `clear`.
 */
export function createBackupsService({ ssh, now = () => Date.now(), backupRoot = DEFAULT_BACKUP_ROOT } = {}) {
  if (!ssh || typeof ssh.exec !== 'function') throw new TypeError('createBackupsService: ssh client is required')
  const backupRootDir = validateRemotePath(backupRoot)

  /** @type {Map<string, object>} pinned cleanup targets, insertion ordered. */
  const pins = new Map()

  /**
   * Normalize the agent id used to bind pins.
   * @param {unknown} agentId - raw id.
   * @returns {string} normalized id.
   */
  function agentKey(agentId) {
    return typeof agentId === 'string' ? agentId : ''
  }

  /** Drop expired pins and enforce the cache cap. */
  function prunePins() {
    const at = now()
    for (const [key, pin] of pins) {
      if (!Number.isFinite(pin.expiresAt) || pin.expiresAt <= at) pins.delete(key)
    }
    while (pins.size > PIN_MAX) {
      const oldest = pins.keys().next().value
      if (oldest === undefined) break
      pins.delete(oldest)
    }
  }

  /**
   * Resolve one request into concrete directories.
   *
   * Pure computation: no remote call, so the approval gate can build its prompt
   * from exactly the facts the tool body will later act on.
   *
   * @param {{ resource: object, action?: string, scope?: string, keep?: number, timeoutSeconds?: number }} request - request facts.
   * @returns {object} resolved target.
   */
  function resolve({ resource, action, scope, keep, timeoutSeconds } = {}) {
    if (!resource || typeof resource !== 'object' || typeof resource.id !== 'string' || resource.id === '') {
      throw invalid('缺少资源')
    }
    const normalizedAction = typeof action === 'string' && action !== '' ? action.trim() : 'list'
    if (!ACTIONS.has(normalizedAction)) {
      throw invalid(`不支持的操作 "${normalizedAction}"：仅支持 list、prune 或 purge`)
    }
    const normalizedScope = typeof scope === 'string' && scope !== '' ? scope.trim() : 'current'
    if (!SCOPES.has(normalizedScope)) {
      throw invalid(`不支持的清理范围 "${normalizedScope}"：仅支持 current、legacy 或 both`)
    }

    const appDir = validateRemotePath(resource.appDir)
    const layout = backupLayout({
      appDir,
      backupDir: resource.backupDir,
      name: resource.name,
      timestamp: now(),
      backupRoot: backupRootDir,
    })
    const legacyDir = legacyBackupDir({ appDir, name: resource.name })
    const segment = safeSegment(typeof resource.name === 'string' && resource.name !== '' ? resource.name : layout.baseName)
    const resourceKeep = clampInt(resource.backupKeep, DEFAULT_KEEP, MIN_KEEP, MAX_KEEP)

    return {
      action: normalizedAction,
      scope: normalizedScope,
      resourceId: resource.id,
      resourceName: typeof resource.name === 'string' ? resource.name : '',
      serverId: typeof resource.serverId === 'string' ? resource.serverId : '',
      serverName: typeof resource.serverName === 'string' ? resource.serverName : '',
      appDir,
      dir: layout.dir,
      legacyDir: typeof legacyDir === 'string' ? legacyDir : '',
      segment,
      keep: clampInt(keep, resourceKeep, MIN_KEEP, MAX_KEEP),
      timeoutSeconds: clampInt(timeoutSeconds ?? resource.timeoutSeconds, 600, 30, 3600),
    }
  }

  /**
   * List the archives that stand in the way of one action.
   *
   * Used by the approval prompt so the operator sees the size of what is about
   * to be deleted. Every directory in the result is one {@link resolve}
   * produced, never a caller-provided path.
   *
   * @param {object} account - full account record.
   * @param {object} target - value from {@link resolve}.
   * @returns {Promise<string[]>} directories the action touches.
   */
  function directoriesOf(target) {
    const dirs = []
    if (target.scope === 'current' || target.scope === 'both') dirs.push(target.dir)
    if ((target.scope === 'legacy' || target.scope === 'both') && target.legacyDir !== '' && !dirs.includes(target.legacyDir)) {
      dirs.push(target.legacyDir)
    }
    return dirs
  }

  /**
   * List the archives of one resource in both locations (read-only).
   * @param {object} account - full account record.
   * @param {object} target - value from {@link resolve}.
   * @returns {Promise<object>} archive listing.
   */
  async function list(account, target) {
    const timeoutMs = clampInt(target.timeoutSeconds, 600, 30, 3600) * 1000
    const legacyDir = target.legacyDir === '' ? target.dir : target.legacyDir
    const command = [
      listingCommand(target.dir, target.segment, 'CURRENT'),
      listingCommand(legacyDir, target.segment, 'LEGACY'),
    ].join('\n')
    const result = await ssh.exec(account, command, { timeoutMs })
    const stdout = String(result.stdout ?? '')
    const shared = legacyDir === target.dir
    return {
      action: 'list',
      resourceId: target.resourceId,
      resourceName: target.resourceName,
      appDir: target.appDir,
      dir: target.dir,
      keep: target.keep,
      archives: parseArchives(sectionBody(stdout, 'CURRENT_ARCHIVES'), target.segment),
      totalKB: parseKB(sectionBody(stdout, 'CURRENT_KB')),
      legacyDir: shared ? '' : legacyDir,
      legacyExists: shared ? false : sectionBody(stdout, 'LEGACY_EXISTS') === 'yes',
      legacyArchives: shared ? [] : parseArchives(sectionBody(stdout, 'LEGACY_ARCHIVES'), target.segment),
      legacyTotalKB: shared ? 0 : parseKB(sectionBody(stdout, 'LEGACY_KB')),
    }
  }

  /**
   * Execute one resolved target.
   * @param {object} account - full account record.
   * @param {object} target - value from {@link resolve}.
   * @returns {Promise<object>} outcome.
   */
  async function execute(account, target) {
    if (!target || typeof target !== 'object' || typeof target.dir !== 'string' || target.dir === '') {
      throw invalid('清理目标无效')
    }
    if (target.action === 'list') return list(account, target)
    const dirs = directoriesOf(target)
    if (dirs.length === 0) throw notFound('没有可清理的备份目录')
    const timeoutMs = clampInt(target.timeoutSeconds, 600, 30, 3600) * 1000

    const commands = []
    for (const dir of dirs) {
      const prefix = `${dir}/${target.segment}-`
      if (target.action === 'purge') {
        commands.push(`rm -f ${shQuote(prefix)}*.tar.gz 2>/dev/null || true`)
      } else {
        commands.push(
          `ls -1 ${shQuote(prefix)}*.tar.gz 2>/dev/null | sort -r | tail -n +${target.keep + 1} | while IFS= read -r __f; do rm -f "$__f"; done`,
        )
      }
      commands.push(`rm -f ${shQuote(prefix)}*${PARTIAL_SUFFIX} 2>/dev/null || true`)
      // Only the legacy layout leaves an empty per-resource container behind; the
      // shared `/tmp` root must survive for every other resource.
      if (dir === target.legacyDir && target.legacyDir !== target.dir) {
        commands.push(`rmdir ${shQuote(dir)} 2>/dev/null || true`)
      }
    }
    const result = await ssh.exec(account, commands.join('\n'), { timeoutMs })
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : null
    const success = exitCode === 0
    return {
      action: target.action,
      scope: target.scope,
      resourceId: target.resourceId,
      resourceName: target.resourceName,
      serverId: target.serverId,
      serverName: target.serverName,
      appDir: target.appDir,
      dirs,
      keep: target.action === 'prune' ? target.keep : 0,
      exitCode,
      success,
      stdoutTail: tail(result.stdout),
      stderrTail: tail(result.stderr),
      message: success
        ? target.action === 'purge'
          ? `已删除 ${dirs.join('、')} 下的备份归档。`
          : `已在 ${dirs.join('、')} 中保留最新 ${target.keep} 份备份。`
        : '清理备份时远端命令返回非零退出码，请检查输出。',
    }
  }

  /**
   * Pin one resolved target so the body executes what the prompt described.
   * @param {object} target - value from {@link resolve}.
   * @param {string | undefined} agentId - agent that must consume the pin.
   * @returns {string} pin key.
   */
  function pin(target, agentId) {
    prunePins()
    const key = `${agentKey(agentId)}\u0000${target.resourceId}`
    pins.set(key, { ...target, expiresAt: now() + PIN_TTL_MS })
    return key
  }

  /**
   * Read one pin without consuming it.
   * @param {string | undefined} agentId - calling agent id.
   * @param {string} resourceId - resource id.
   * @returns {object | undefined} pinned target.
   */
  function peek(agentId, resourceId) {
    prunePins()
    if (typeof resourceId !== 'string' || resourceId === '') return undefined
    return pins.get(`${agentKey(agentId)}\u0000${resourceId}`)
  }

  /**
   * Drop one pin.
   * @param {string | undefined} agentId - calling agent id.
   * @param {string} resourceId - resource id.
   */
  function clear(agentId, resourceId) {
    pins.delete(`${agentKey(agentId)}\u0000${resourceId}`)
  }

  return { resolve, list, execute, directoriesOf, pin, peek, clear }
}
