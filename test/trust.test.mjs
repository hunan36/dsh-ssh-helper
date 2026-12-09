/**
 * Unit tests for host/trust.js: scope matching, command fingerprinting, expiry
 * and revocation.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createTrustStore, resourceFingerprint } from '../host/trust.js'

/** @returns {object} resource fixture with the four fingerprinted fields. */
function resource() {
  return { appDir: '/opt/web-api', updateCommand: 'echo update', restartCommand: 'echo restart', verifyCommand: 'echo verify' }
}

test('a grant trusts exactly its scope until it expires', () => {
  let clock = 1_000_000
  const trust = createTrustStore({ now: () => clock })
  const scope = { agentId: 'agent-a', kind: 'apply', serverId: 'server-1', resourceId: 'res-1', fingerprint: resourceFingerprint(resource()) }

  assert.equal(trust.isTrusted(scope), false)
  trust.grant({ ...scope, label: 'web-api', minutes: 10 })
  assert.equal(trust.isTrusted(scope), true)
  assert.equal(trust.isTrusted({ ...scope, agentId: 'agent-b' }), false)
  assert.equal(trust.isTrusted({ ...scope, kind: 'rollback' }), false)
  assert.equal(trust.isTrusted({ ...scope, resourceId: 'res-2' }), false)

  clock += 9 * 60_000
  assert.equal(trust.isTrusted(scope), true)
  clock += 2 * 60_000
  assert.equal(trust.isTrusted(scope), false)
  assert.deepEqual(trust.list(), [])
})

test('changing a command invalidates the grant', () => {
  const trust = createTrustStore()
  const base = resource()
  const scope = { agentId: 'agent-a', kind: 'apply', serverId: 'server-1', resourceId: 'res-1', fingerprint: resourceFingerprint(base) }
  trust.grant({ ...scope, minutes: 30 })
  assert.equal(trust.isTrusted(scope), true)
  const changed = { ...base, updateCommand: 'rm -rf /opt/web-api && echo update' }
  assert.equal(trust.isTrusted({ ...scope, fingerprint: resourceFingerprint(changed) }), false)
})

test('a grant needs an agent scope and can be revoked', () => {
  let clock = 1_000_000
  const trust = createTrustStore({ now: () => clock })
  assert.equal(trust.grant({ kind: 'apply', serverId: 'server-1' }), undefined)
  assert.equal(trust.grant({ agentId: '', kind: 'apply' }), undefined)

  const grant = trust.grant({ agentId: 'agent-a', kind: 'upload', serverId: 'server-1', label: '6.25', minutes: 30 })
  assert.equal(typeof grant.id, 'string')
  assert.equal(trust.list().length, 1)
  assert.equal(trust.list()[0].label, '6.25')
  assert.equal(trust.list()[0].remainingMs, 30 * 60_000)

  clock += 60_000
  assert.equal(trust.list()[0].remainingMs, 29 * 60_000)

  assert.equal(trust.revoke(grant.id), true)
  assert.equal(trust.revoke(grant.id), false)
  assert.deepEqual(trust.list(), [])
})

test('a second grant for the same scope extends the window instead of duplicating', () => {
  let clock = 1_000_000
  const trust = createTrustStore({ now: () => clock })
  const scope = { agentId: 'agent-a', kind: 'upload', serverId: 'server-1' }
  trust.grant({ ...scope, minutes: 5 })
  clock += 4 * 60_000
  trust.grant({ ...scope, minutes: 30 })
  assert.equal(trust.list().length, 1)
  assert.equal(trust.list()[0].remainingMs, 30 * 60_000)
  assert.equal(trust.isTrusted(scope), true)
})
