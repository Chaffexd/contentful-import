#!/usr/bin/env node
/**
 * Validates that `contentful-import` preserves per-locale publish state.
 *
 * Reads the same content file the import used, then reads back every entry and
 * asset that carries `sys.fieldStatus` from the destination environment and
 * compares the live/draft state locale by locale.
 *
 * Run the import FIRST, then run this. Use a scratch environment, never production.
 *
 *   export MANAGEMENT_TOKEN=<cma-token>
 *   node validate-locale-parity.mjs \
 *     --space-id jarzihmooqc3 \
 *     --environment-id Test-data-migration \
 *     --content-file /contentful-exports/data/export.json
 */
import { readFileSync } from 'node:fs'
import { createClient } from 'contentful-management'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), all[i + 1]])
    return pairs
  }, [])
)

const spaceId = args['space-id']
const environmentId = args['environment-id'] || 'master'
const contentFile = args['content-file']
const accessToken = process.env.MANAGEMENT_TOKEN

if (!spaceId || !contentFile || !accessToken) {
  console.error('Required: --space-id, --content-file, and MANAGEMENT_TOKEN in the environment.')
  process.exit(1)
}

const LIVE = ['published', 'changed']
const client = createClient({ accessToken }, { type: 'plain' })

// `changed` cannot be reconstructed by an import (it needs two writes), so an
// expected `changed` is satisfied by an actual `published`. Everything else is exact.
function statusMatches(expected, actual) {
  if (expected === actual) return true
  if (expected === 'changed' && actual === 'published') return true
  return false
}

async function main() {
  const content = JSON.parse(readFileSync(contentFile, 'utf8'))

  const destinationLocales = await client.locale.getMany({ spaceId, environmentId, query: { limit: 1000 } })
  const localeCodes = new Set(destinationLocales.items.map((l) => l.code))
  console.log(`Destination locales: ${[...localeCodes].join(', ')}\n`)

  const targets = []
  for (const [namespace, key] of [['entry', 'entries'], ['asset', 'assets']]) {
    for (const entity of content[key] || []) {
      if (entity.sys?.fieldStatus?.['*']) {
        targets.push({ namespace, id: entity.sys.id, expected: entity.sys.fieldStatus['*'] })
      }
    }
  }

  if (!targets.length) {
    console.log('No entities in the content file carry sys.fieldStatus — nothing to compare.')
    console.log('(Re-export with a current contentful-export if you expected some.)')
    return
  }

  console.log(`Comparing ${targets.length} entities that carry fieldStatus...\n`)

  let matched = 0
  const mismatches = []
  const missing = []

  for (const target of targets) {
    const idParam = `${target.namespace}Id`
    let actualEntity
    try {
      actualEntity = await client[target.namespace].get({ spaceId, environmentId, [idParam]: target.id })
    } catch (err) {
      missing.push({ ...target, reason: err.name || String(err) })
      continue
    }

    const actual = actualEntity.sys?.fieldStatus?.['*'] || {}
    const problems = []

    // Locales the export names, that exist in the destination, must match.
    for (const [locale, expectedStatus] of Object.entries(target.expected)) {
      if (!localeCodes.has(locale)) continue
      const actualStatus = actual[locale] ?? 'draft'
      if (!statusMatches(expectedStatus, actualStatus)) {
        problems.push(`${locale}: expected ${expectedStatus}, got ${actualStatus}`)
      }
    }

    // Locales the export does NOT name must not have been published by the import.
    for (const [locale, actualStatus] of Object.entries(actual)) {
      if (locale in target.expected) continue
      if (LIVE.includes(actualStatus)) {
        problems.push(`${locale}: not in the export, but got ${actualStatus}`)
      }
    }

    if (problems.length) {
      mismatches.push({ ...target, problems })
    } else {
      matched++
    }
  }

  console.log(`PARITY: ${matched}/${targets.length}`)

  if (missing.length) {
    console.log(`\nNot found in destination (${missing.length}):`)
    for (const m of missing.slice(0, 20)) console.log(`  ${m.namespace} ${m.id} — ${m.reason}`)
    if (missing.length > 20) console.log(`  ...and ${missing.length - 20} more`)
  }

  if (mismatches.length) {
    console.log(`\nMismatches (${mismatches.length}):`)
    for (const m of mismatches.slice(0, 20)) {
      console.log(`  ${m.namespace} ${m.id}`)
      for (const p of m.problems) console.log(`      ${p}`)
    }
    if (mismatches.length > 20) console.log(`  ...and ${mismatches.length - 20} more`)
  }

  process.exit(mismatches.length || missing.length ? 1 : 0)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
