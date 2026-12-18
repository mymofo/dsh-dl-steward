/**
 * Pure task-state migrations. Version 3 adds an explicit schemaVersion and
 * keeps the legacy `version` field for old readers. Unknown future formats
 * are rejected instead of being guessed at.
 */
export const STATE_SCHEMA_VERSION = 3

export function migrateState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.tasks)) return null
  const from = Number(raw.version ?? raw.schemaVersion)
  if (![1, 2, STATE_SCHEMA_VERSION].includes(from)) return null
  const tasks = raw.tasks.filter((t) => t && typeof t.id === 'string' && typeof t.url === 'string').map((t) => ({ ...t }))
  const state = { ...raw, version: STATE_SCHEMA_VERSION, schemaVersion: STATE_SCHEMA_VERSION, tasks }
  return { state, from, migrated: from !== STATE_SCHEMA_VERSION, migrations: from === STATE_SCHEMA_VERSION ? [] : [`tasks/v${from}->v${STATE_SCHEMA_VERSION}`] }
}
