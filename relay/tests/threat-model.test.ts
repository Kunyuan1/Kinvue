import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DELIVERY_RETENTION_MS,
  ENROL_TOKEN_TTL_MS,
  ENVELOPE_RETENTION_MS,
  PAIRING_TTL_MS,
  isPairingId,
} from '@kinvue/core/sync/protocol'
import { ATTEMPT_WINDOW_MS, MAX_FAILED_ATTEMPTS } from '../server'
import { RELAY_FILE_MODE } from '../store'

/**
 * The threat model's rows for the relay as built (KV-233), held to the relay. A row
 * states the relay's numbers and quotes its refusals as #40's screens will meet them, so
 * a constant changed, or a refusal reworded, without the row is caught here rather than
 * in a review of #40. And the model's own rule — "a mitigation counts only when a ticket
 * owns it" — is checked for every row.
 */

const ROOT = join(__dirname, '..', '..')
const architecture = readFileSync(join(ROOT, 'ARCHITECTURE.md'), 'utf8')
const server = readFileSync(join(ROOT, 'relay', 'server.ts'), 'utf8')

const start = architecture.indexOf('### Threat model (KV-36)')
const section = architecture.slice(start, architecture.indexOf('\n---\n', start))

/** Each row's cells, by its id: threat, from whom, mitigation, owner, status. */
const rows = new Map(
  section
    .split('\n')
    .filter((line) => /^\| T\d+ \|/.test(line))
    .map((line) => {
      const cells = line.split(' | ').map((cell) => cell.replace(/^\| |\s*\|$/g, ''))
      return [cells[0], cells.slice(1)] as const
    }),
)
const row = (id: string): string => (rows.get(id) ?? []).join(' | ')

const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

describe('the threat model (KV-36), revisited against the relay (KV-233)', () => {
  it('numbers its rows from T1 with none missing, and gives each an owner and a status', () => {
    expect(start).toBeGreaterThan(-1)
    const ids = [...rows.keys()]
    expect(ids).toEqual(ids.map((_, i) => `T${String(i + 1)}`))
    expect(ids).toContain('T21')
    for (const [id, cells] of rows) {
      expect(cells, id).toHaveLength(5)
      const [, , , owner = '', status = ''] = cells
      expect(owner, id).toMatch(/^#\d+(, #\d+)*$/)
      expect(status.trim(), id).not.toBe('')
    }
  })

  it('says when it was last revisited, and before what it is revisited next', () => {
    expect(section).toMatch(/\*\*Revisited\s+\d{4}-\d{2}-\d{2} \(KV-233\) against the relay as built\*\*/)
    expect(section).toMatch(/\*\*Revisit it next before #40 pairs a real viewer\*\*/)
  })

  it("states the relay's own numbers", () => {
    expect(row('T17')).toContain(`${String(ENROL_TOKEN_TTL_MS / MINUTE_MS)} minutes`)
    expect(row('T17')).toContain(`\`0o${RELAY_FILE_MODE.toString(8)}\``)
    // Crockford's base32 carries five bits a character.
    const idLength = Array.from({ length: 32 }, (_, n) => n).find((n) => isPairingId('0'.repeat(n)))
    expect(row('T18')).toContain(`${String((idLength ?? 0) * 5)} random bits`)
    expect(row('T18')).toContain(`${String(PAIRING_TTL_MS / MINUTE_MS)} minutes`)
    expect(row('T19')).toContain(
      `${String(MAX_FAILED_ATTEMPTS)} failed attempts from one address inside ` +
        `${String(ATTEMPT_WINDOW_MS / MINUTE_MS)} minutes`,
    )
    expect(row('T20')).toContain(
      `at most ${String(ENVELOPE_RETENTION_MS / DAY_MS)} days of arrivals and ` +
        `${String(DELIVERY_RETENTION_MS / DAY_MS)} of fetches`,
    )
  })

  it('quotes each refusal as the relay sends it', () => {
    const quoted = [...section.matchAll(/refused \((\d{3}), "([^"]+)"\)/g)]
    expect(quoted.map((q) => q[2])).toEqual([
      'a check-in device is enrolled',
      'someone joined it already',
      'not a viewer here',
    ])
    for (const [, status, words] of quoted) {
      expect(server, words).toContain(`(${String(status)}, '${String(words)}')`)
    }
  })
})
