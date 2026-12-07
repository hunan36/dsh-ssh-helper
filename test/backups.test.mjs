/**
 * Unit tests for host/backups.js and the backup cleanup part of host/gate.js:
 * path derivation, archive parsing, the generated delete commands, pinning and
 * the approval prompt.
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import { createBackupsService, parseArchives, parseKB, sectionBody } from '../host/backups.js'
import { createUpdateGate } from '../host/gate.js'

const RESOURCE = {
  id: 'resource-1',
  name: 'web-api',
  serverId: 'server-1',
  serverName: 'Deploy Server',
  appDir: '/opt/web-api',
  backupEnabled: true,
  backupKeep: 3,
  timeoutSeconds: 60,
}

/**
 * Create a fake ssh client that records commands.
 * @param {string} [stdout] - canned stdout.
 * @returns {object} fake client.
 */
function fakeSsh(stdout = '') {
  const calls = []
  return {
    calls,
    async exec(record, command, options = {}) {
      calls.push({ command, options })
      return { exitCode: 0, signal: null, stdout, stderr: '', durationMs: 1, truncated: false }
    },
  }
}

test('parseArchives accepts only well-formed archives, newest first', () => {
  const text = [
    '../escape.tar.gz',
    'web-api-20260101T000000Z.tar.gz',
    'web-api-20260202T000000Z.tar.gz',
    'other-20260101T000000Z.tar.gz',
    'web-api-20260101T000000Z.tar.gz.partial',
    'web-api-notatimestamp.tar.gz',
    '  web-api-20260303T000000Z.tar.gz  ',
  ].join('\n')
  assert.deepEqual(parseArchives(text, 'web-api'), [
    'web-api-20260303T000000Z.tar.gz',
    'web-api-20260202T000000Z.tar.gz',
    'web-api-20260101T000000Z.tar.gz',
  ])
  assert.deepEqual(parseArchives('', 'web-api'), [])
  assert.deepEqual(parseArchives('garbage\n', 'web-api'), [])
})

test('sectionBody and parseKB read the listing sections', () => {
  const stdout = ['###CURRENT_ARCHIVES', 'web-api-20260101T000000Z.tar.gz', '###CURRENT_KB', '2048', '###CURRENT_EXISTS', 'yes'].join('\n')
  assert.equal(sectionBody(stdout, 'CURRENT_ARCHIVES'), 'web-api-20260101T000000Z.tar.gz')
  assert.equal(sectionBody(stdout, 'CURRENT_KB'), '2048')
  assert.equal(parseKB(sectionBody(stdout, 'CURRENT_KB')), 2048)
  assert.equal(parseKB(''), 0)
  assert.equal(sectionBody(stdout, 'MISSING'), '')
})

test('resolve derives the current and legacy directories and clamps keep', () => {
  const service = createBackupsService({ ssh: fakeSsh() })
  const target = service.resolve({ resource: RESOURCE, action: 'prune', scope: 'both' })
  assert.equal(target.dir, '/tmp/ssh-helper-backups/web-api')
  assert.equal(target.legacyDir, '/opt/.ssh-helper-backups/web-api')
  assert.equal(target.segment, 'web-api')
  assert.equal(target.keep, 3)
  assert.equal(target.scope, 'both')

  assert.equal(service.resolve({ resource: RESOURCE, keep: 99 }).keep, 50)
  assert.equal(service.resolve({ resource: RESOURCE, keep: 0 }).keep, 1)
  assert.equal(service.resolve({ resource: RESOURCE }).action, 'list')
  assert.equal(service.resolve({ resource: RESOURCE }).scope, 'current')

  const custom = { ...RESOURCE, backupKeep: 7, backupDir: '/var/backups/api' }
  assert.equal(service.resolve({ resource: custom }).dir, '/var/backups/api')
  assert.equal(service.resolve({ resource: custom }).keep, 7)

  assert.throws(() => service.resolve({ resource: null }), (error) => error.code === 'invalid-input')
  assert.throws(() => service.resolve({ resource: RESOURCE, action: 'destroy' }), (error) => error.code === 'invalid-input')
  assert.throws(() => service.resolve({ resource: RESOURCE, scope: 'everything' }), (error) => error.code === 'invalid-input')
})

test('resolve honors a custom backup root and rejects an unsafe one', () => {
  const service = createBackupsService({ ssh: fakeSsh(), backupRoot: '/var/backups/ssh-helper' })
  assert.equal(service.resolve({ resource: RESOURCE }).dir, '/var/backups/ssh-helper/web-api')
  assert.throws(() => createBackupsService({ ssh: fakeSsh(), backupRoot: 'relative' }), (error) => error.code === 'invalid-path')
})

test('list is read-only and reports both locations', async () => {
  const ssh = fakeSsh(
    [
      '###CURRENT_ARCHIVES',
      'web-api-20260101T000000Z.tar.gz',
      '###CURRENT_KB',
      '4096',
      '###CURRENT_EXISTS',
      'yes',
      '###LEGACY_ARCHIVES',
      'web-api-20251212T000000Z.tar.gz',
      '###LEGACY_KB',
      '1024',
      '###LEGACY_EXISTS',
      'yes',
    ].join('\n'),
  )
  const service = createBackupsService({ ssh })
  const target = service.resolve({ resource: RESOURCE })
  const listed = await service.list({ id: 'account' }, target)
  assert.equal(listed.action, 'list')
  assert.deepEqual(listed.archives, ['web-api-20260101T000000Z.tar.gz'])
  assert.equal(listed.totalKB, 4096)
  assert.deepEqual(listed.legacyArchives, ['web-api-20251212T000000Z.tar.gz'])
  assert.equal(listed.legacyTotalKB, 1024)
  assert.equal(listed.legacyExists, true)
  const command = ssh.calls[0].command
  assert.ok(command.includes('/tmp/ssh-helper-backups/web-api'))
  assert.ok(command.includes('/opt/.ssh-helper-backups/web-api'))
  assert.equal(/rm |rmdir/.test(command), false, 'listing must never delete')
})

test('prune keeps the newest N archives in the selected scope', async () => {
  const ssh = fakeSsh()
  const service = createBackupsService({ ssh })
  const target = service.resolve({ resource: RESOURCE, action: 'prune', scope: 'current', keep: 2 })
  const result = await service.execute({ id: 'account' }, target)
  assert.equal(result.success, true)
  assert.deepEqual(result.dirs, ['/tmp/ssh-helper-backups/web-api'])
  assert.equal(result.keep, 2)
  const command = ssh.calls[0].command
  assert.ok(command.includes('tail -n +3'))
  assert.ok(command.includes('/tmp/ssh-helper-backups/web-api/web-api-'))
  assert.equal(command.includes('/opt/.ssh-helper-backups'), false)
  assert.ok(command.includes('.partial'))
  assert.equal(result.message.includes('最新 2 份'), true)
})

test('purge deletes every archive and removes the legacy container only', async () => {
  const ssh = fakeSsh()
  const service = createBackupsService({ ssh })
  const target = service.resolve({ resource: RESOURCE, action: 'purge', scope: 'both' })
  const result = await service.execute({ id: 'account' }, target)
  assert.equal(result.success, true)
  assert.deepEqual(result.dirs, ['/tmp/ssh-helper-backups/web-api', '/opt/.ssh-helper-backups/web-api'])
  const command = ssh.calls[0].command
  assert.ok(command.includes("rm -f '/tmp/ssh-helper-backups/web-api/web-api-'*.tar.gz"))
  assert.ok(command.includes("rm -f '/opt/.ssh-helper-backups/web-api/web-api-'*.tar.gz"))
  // The shared /tmp root must survive; the empty per-resource legacy dir may go.
  assert.equal(command.includes("rmdir '/tmp/ssh-helper-backups/web-api'"), false)
  assert.ok(command.includes("rmdir '/opt/.ssh-helper-backups/web-api'"))
})

test('execute reports a failed remote command instead of claiming success', async () => {
  const ssh = {
    calls: [],
    async exec(record, command, options = {}) {
      this.calls.push({ command, options })
      return { exitCode: 1, signal: null, stdout: '', stderr: 'permission denied', durationMs: 1, truncated: false }
    },
  }
  const service = createBackupsService({ ssh })
  const target = service.resolve({ resource: RESOURCE, action: 'purge' })
  const result = await service.execute({ id: 'account' }, target)
  assert.equal(result.success, false)
  assert.equal(result.exitCode, 1)
  assert.ok(result.message.includes('非零退出码'))
})

test('pins are agent-bound, expiring and consumable', () => {
  let clock = Date.parse('2026-11-06T13:00:00Z')
  const service = createBackupsService({ ssh: fakeSsh(), now: () => clock })
  const target = service.resolve({ resource: RESOURCE, action: 'purge', scope: 'legacy' })
  assert.equal(target.scope, 'legacy')
  service.pin(target, 'agent-a')
  assert.equal(service.peek('agent-a', RESOURCE.id).action, 'purge')
  assert.equal(service.peek('agent-b', RESOURCE.id), undefined)
  service.clear('agent-a', RESOURCE.id)
  assert.equal(service.peek('agent-a', RESOURCE.id), undefined)

  service.pin(target, 'agent-a')
  clock += 16 * 60 * 1000
  assert.equal(service.peek('agent-a', RESOURCE.id), undefined)
})

test('the gate asks for prune/purge, pins the target and never gates listing', async () => {
  const ssh = fakeSsh()
  const service = createBackupsService({ ssh })
  const update = { peekPlan: () => undefined, resolveRollbackTarget: () => undefined }
  const resources = { find: (query) => (query === 'web-api' ? RESOURCE : undefined) }
  const gate = createUpdateGate({ update, resources, backups: service })
  const next = () => 'NEXT'

  assert.equal(await gate({ name: 'ssh_helper_backups', arguments: { action: 'list', resource: 'web-api' }, agent: { id: 'agent-a' } }, next), 'NEXT')
  assert.equal(await gate({ name: 'ssh_helper_backups', arguments: { action: 'purge', resource: 'missing' }, agent: { id: 'agent-a' } }, next), 'NEXT')
  assert.equal(await gate({ name: 'ssh_helper_backups', arguments: { action: 'purge' }, agent: { id: 'agent-a' } }, next), 'NEXT')
  assert.equal(await gate({ name: 'ssh_helper_backups', arguments: { action: 'nonsense', resource: 'web-api' }, agent: { id: 'agent-a' } }, next), 'NEXT')

  const decision = await gate(
    { name: 'ssh_helper_backups', arguments: { action: 'purge', resource: 'web-api', scope: 'both' }, agent: { id: 'agent-a' } },
    next,
  )
  assert.equal(decision.kind, 'ask')
  assert.ok(decision.reason.includes('/tmp/ssh-helper-backups/web-api'))
  assert.ok(decision.reason.includes('/opt/.ssh-helper-backups/web-api'))
  assert.ok(decision.reason.includes('no longer be restored'))
  assert.ok(decision.displayReason.zh.includes('无法再用于回滚'))
  assert.equal(service.peek('agent-a', RESOURCE.id).action, 'purge')

  const prune = await gate(
    { name: 'ssh_helper_backups', arguments: { action: 'prune', resource: 'web-api', keep: 2 }, agent: { id: 'agent-a' } },
    next,
  )
  assert.equal(prune.kind, 'ask')
  assert.ok(prune.reason.includes('keeping the newest 2'))
  assert.equal(service.peek('agent-a', RESOURCE.id).keep, 2)
})

test('the gate is skipped when no backups service is wired', async () => {
  const gate = createUpdateGate({
    update: { peekPlan: () => undefined, resolveRollbackTarget: () => undefined },
    resources: { find: () => RESOURCE },
  })
  assert.equal(await gate({ name: 'ssh_helper_backups', arguments: { action: 'purge', resource: 'web-api' } }, () => 'NEXT'), 'NEXT')
})
