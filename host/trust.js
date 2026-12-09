/**
 * Runtime approval trust store.
 *
 * DSH's approval seam only issues one-shot grants (`allowed-once`): the host
 * has no allow-always, no remembered rule and no grant store, and its prompt
 * cannot offer a third button. This store supplies the "allow for this task"
 * memory on the plugin side instead.
 *
 * The grant is recorded by the tool body, which only runs after the host
 * resolved an `allowed-once` decision — so an entry here means "the operator
 * approved this exact scope". Grants die with the host process (they are not
 * persisted) and expire after the configured window.
 *
 * A grant is bound to the agent, the action, the server and the resource, plus
 * a fingerprint of the commands and directory. Editing the update/restart/verify
 * commands or the app directory after an approval invalidates the grant, so an
 * approved scope can never be replayed against different commands.
 *
 * @module host/trust
 */

import { createHash, randomUUID } from 'node:crypto'

/** Maximum simultaneously remembered grants. */
const MAX_GRANTS = 100
/** Default trust window when the caller omits one. */
const DEFAULT_MINUTES = 30

/**
 * Fingerprint the command surface of one resource (or plan).
 *
 * Plans carry the same four fields, so the gate and the tool body derive the
 * same value without a second lookup.
 *
 * @param {object} source - resource or plan.
 * @returns {string} short hex fingerprint.
 */
export function resourceFingerprint(source) {
  const field = (key) => (source && typeof source[key] === 'string' ? source[key] : '')
  return createHash('sha1')
    .update([field('appDir'), field('updateCommand'), field('restartCommand'), field('verifyCommand')].join('\u0000'))
    .digest('hex')
    .slice(0, 16)
}

/**
 * Build the map key of one grant.
 * @param {{ agentId?: string, kind: string, serverId?: string, resourceId?: string, fingerprint?: string }} scope - scope.
 * @returns {string} key.
 */
function scopeKey(scope) {
  return [scope.agentId ?? '', scope.kind ?? '', scope.serverId ?? '', scope.resourceId ?? '', scope.fingerprint ?? ''].join('|')
}

/**
 * Create the trust store.
 * @param {{ now?: () => number }} [options] - clock override for tests.
 * @returns {{
 *   grant: (scope: object) => object | undefined,
 *   isTrusted: (scope: object) => boolean,
 *   list: () => object[],
 *   revoke: (id: string) => boolean,
 * }} store API.
 */
export function createTrustStore({ now = () => Date.now() } = {}) {
  /** @type {Map<string, object>} key -> grant. */
  const grants = new Map()

  /** Drop expired grants and enforce the cap (oldest first). */
  function prune() {
    const at = now()
    for (const [key, grant] of grants) {
      if (grant.expiresAt <= at) grants.delete(key)
    }
    while (grants.size > MAX_GRANTS) {
      const oldest = grants.keys().next().value
      if (oldest === undefined) break
      grants.delete(oldest)
    }
  }

  /**
   * Remember one approved scope.
   *
   * Called from a tool body, so reaching this point already proves the host
   * dispatched the call after an approval. A call without an agent identity
   * cannot be scoped and is skipped.
   *
   * @param {{ agentId?: string, kind: string, serverId?: string, resourceId?: string, label?: string, fingerprint?: string, minutes?: number }} scope - approved scope.
   * @returns {object | undefined} stored grant view, or undefined when unscopable.
   */
  function grant(scope) {
    if (!scope || typeof scope.agentId !== 'string' || scope.agentId === '') return undefined
    if (typeof scope.kind !== 'string' || scope.kind === '') return undefined
    prune()
    const minutes = Number.isFinite(Number(scope.minutes)) && Number(scope.minutes) > 0 ? Number(scope.minutes) : DEFAULT_MINUTES
    const at = now()
    const grant = {
      id: scopeKey(scope),
      kind: scope.kind,
      serverId: typeof scope.serverId === 'string' ? scope.serverId : '',
      resourceId: typeof scope.resourceId === 'string' ? scope.resourceId : '',
      label: typeof scope.label === 'string' ? scope.label : '',
      fingerprint: typeof scope.fingerprint === 'string' ? scope.fingerprint : '',
      grantedAt: at,
      expiresAt: at + minutes * 60_000,
    }
    grants.delete(grant.id)
    grants.set(grant.id, grant)
    prune()
    return toView(grant)
  }

  /**
   * Whether one scope is currently trusted.
   * @param {{ agentId?: string, kind: string, serverId?: string, resourceId?: string, fingerprint?: string }} scope - scope to test.
   * @returns {boolean} trust state.
   */
  function isTrusted(scope) {
    if (!scope || typeof scope.agentId !== 'string' || scope.agentId === '') return false
    prune()
    return grants.has(scopeKey(scope))
  }

  /**
   * @returns {object[]} active grants newest first.
   */
  function list() {
    prune()
    return [...grants.values()].reverse().map(toView)
  }

  /**
   * Drop one grant.
   * @param {string} id - grant id (as reported by `list`).
   * @returns {boolean} whether anything was removed.
   */
  function revoke(id) {
    if (typeof id !== 'string' || id === '') return false
    prune()
    return grants.delete(id)
  }

  /**
   * Project one grant for the panel.
   * @param {object} grant - stored grant.
   * @returns {object} view.
   */
  function toView(grant) {
    return {
      id: grant.id,
      kind: grant.kind,
      serverId: grant.serverId,
      resourceId: grant.resourceId,
      label: grant.label,
      grantedAt: new Date(grant.grantedAt).toISOString(),
      expiresAt: new Date(grant.expiresAt).toISOString(),
      remainingMs: Math.max(0, grant.expiresAt - now()),
    }
  }

  return { grant, isTrusted, list, revoke }
}
