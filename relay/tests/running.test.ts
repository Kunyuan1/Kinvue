import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CARD_WAIT_MS } from '@kinvue/core/sync/card'
import { DELIVERY_RETENTION_MS, ENROL_TOKEN_TTL_MS, ENVELOPE_RETENTION_MS } from '@kinvue/core/sync/protocol'

/**
 * `relay/RUNNING.md` is read in a hurry, by somebody who cannot check it (KV-363). What it says
 * that the code decides is held to the code here. Its main step, a new relay after a break-in, is
 * run in `caregiver/tests/restored-relay.test.ts`.
 */

const ROOT = join(__dirname, '..', '..')
const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), 'utf8')
const guide = read('relay', 'RUNNING.md')
const DAY_MS = 24 * 60 * 60 * 1000

/** A heading's anchor, as GitHub makes it. */
const anchorsOf = (text: string): string[] =>
  [...text.matchAll(/^#{1,6} (.+)$/gm)].map(([, title]) =>
    title!.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-'),
  )

describe('the guide to running the relay', () => {
  it('keeps the log no longer than the relay keeps when a check-in arrived', () => {
    const days = (name: string): number => Number(new RegExp(`^${name}=(\\d+)day$`, 'm').exec(guide)?.[1])
    // A journal goes a file at a time, so its last line can outlast the first by the second.
    expect((days('MaxRetentionSec') + days('MaxFileSec')) * DAY_MS).toBe(ENVELOPE_RETENTION_MS)
    expect(guide).toContain(`**Keep it for ${String(ENVELOPE_RETENTION_MS / DAY_MS)} days at most**`)
  })

  it('gives the times the code has', () => {
    expect(guide).toContain(`fetched in the last ${String(DELIVERY_RETENTION_MS / DAY_MS)}`)
    expect(guide).toContain(`for ${String(ENROL_TOKEN_TTL_MS / 60_000)} minutes, only while there is none`)
    expect(guide).toContain(`ends for everyone ${String(CARD_WAIT_MS / 3_600_000)} hours`)
  })

  it('names settings and commands there are, and what the screen says', () => {
    const main = read('relay', 'main.ts')
    const used = [...guide.matchAll(/KINVUE_RELAY_[A-Z_]+/g)].map(([name]) => name)
    expect(used).not.toEqual([])
    for (const name of [...used, 'backup-key', 'SIGUSR2', '.token']) expect(main).toContain(name)
    const screen = read('app', 'renderer', 'components', 'SharingSettings.tsx')
    for (const words of ['Who has access', 'Remove']) {
      expect(guide).toContain(`*${words}*`)
      expect(screen).toContain(words)
    }
  })

  it('links to headings there are', () => {
    const links = [...guide.matchAll(/\]\((\.\.\/README\.md)?#([^)]+)\)/g)]
    expect(links.length).toBeGreaterThan(5)
    for (const [, file, anchor] of links) {
      expect(anchorsOf(file === undefined ? guide : read('README.md'))).toContain(anchor)
    }
    expect(anchorsOf(guide)).toContain('someone-got-into-the-server')
  })
})
