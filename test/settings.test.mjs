/**
 * Unit tests for host/settings.js: defaults, persistence, validation and
 * recovery from an unreadable file.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createSettingsStore } from '../host/settings.js'

test('settings default to once/30 and persist a patch with mode 0600', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ssh-helper-settings-'))
  try {
    const store = createSettingsStore({ dir })
    assert.deepEqual(store.get(), { approval: 'once', trustMinutes: 30 })

    const saved = await store.save({ approval: 'always', trustMinutes: 5 })
    assert.deepEqual(saved, { approval: 'always', trustMinutes: 5 })

    const file = path.join(dir, 'settings.json')
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { approval: 'always', trustMinutes: 5 })
    assert.equal(statSync(file).mode & 0o777, 0o600)

    const reloaded = createSettingsStore({ dir })
    reloaded.load()
    assert.deepEqual(reloaded.get(), { approval: 'always', trustMinutes: 5 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings reject an unknown approval mode and clamp the trust window', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ssh-helper-settings-'))
  try {
    const store = createSettingsStore({ dir })
    await assert.rejects(store.save({ approval: 'sometimes' }), (error) => error.code === 'invalid-input')
    await assert.rejects(store.save({ trustMinutes: 'soon' }), (error) => error.code === 'invalid-input')
    assert.deepEqual(store.get(), { approval: 'once', trustMinutes: 30 })

    assert.deepEqual(await store.save({ trustMinutes: 0 }), { approval: 'once', trustMinutes: 1 })
    assert.deepEqual(await store.save({ trustMinutes: 99999 }), { approval: 'once', trustMinutes: 1440 })
    assert.deepEqual(await store.save({ approval: 'once' }), { approval: 'once', trustMinutes: 1440 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable settings file falls back to the defaults', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-ssh-helper-settings-'))
  try {
    writeFileSync(path.join(dir, 'settings.json'), '{ not json', 'utf8')
    const store = createSettingsStore({ dir })
    store.load()
    assert.deepEqual(store.get(), { approval: 'once', trustMinutes: 30 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
