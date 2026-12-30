import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CARD_WAIT_MS } from '@kinvue/core/sync/card'
import { DELIVERY_RETENTION_MS, ENROL_TOKEN_TTL_MS, ENVELOPE_RETENTION_MS } from '@kinvue/core/sync/protocol'
import { restoreChoicesFrom } from '../main'

/**
 * `relay/RUNNING.md` is read in a hurry, by somebody who cannot check it (KV-363). The times,
 * settings, commands and links in it are held to the code here, by value and not by sentence, so
 * it can be reworded (review of #365). Its main step, a new relay after a break-in, is run in
 * `caregiver/tests/restored-relay.test.ts`. That journald does what the guide says of it is not
 * tested anywhere.
 */

const ROOT = join(__dirname, '..', '..')
const read = (...path: string[]): string => readFileSync(join(ROOT, ...path), 'utf8')
const guide = read('relay', 'RUNNING.md')
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** What a file of settings in the guide sets `name` to. */
const setting = (name: string): string | undefined => new RegExp(`^${name}=(.+)$`, 'm').exec(guide)?.[1]

/** The anchors of a page's headings, as GitHub makes them. A `#` in a block of code is no heading. */
const anchorsOf = (text: string): string[] => {
  const seen = new Map<string, number>()
  return [...text.replace(/^```.*?^```$/gms, '').matchAll(/^#{1,6} (.+)$/gm)].map(([, title]) => {
    const anchor = title!.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replaceAll(' ', '-')
    const before = seen.get(anchor) ?? 0
    seen.set(anchor, before + 1)
    return before === 0 ? anchor : `${anchor}-${String(before)}`
  })
}

describe('the guide to running the relay', () => {
  const retention = Number(setting('MaxRetentionSec')?.replace('day', ''))
  const file = Number(setting('MaxFileSec')?.replace('day', ''))

  it('has a log whose two limits add up to how long the relay keeps when a check-in arrived', () => {
    expect((retention + file) * DAY_MS).toBe(ENVELOPE_RETENTION_MS)
  })

  it('gives no time but those the code has', () => {
    const given = (unit: string): number[] =>
      [...new Set([...guide.matchAll(new RegExp(`(\\d+)\\s+${unit}s?\\b`, 'g'))].map(([, n]) => Number(n)))].sort(
        (a, b) => a - b,
      )
    // How old a journal file is when it goes, and how long the relay keeps arrivals and fetches.
    const days = [retention, ENVELOPE_RETENTION_MS / DAY_MS, DELIVERY_RETENTION_MS / DAY_MS]
    expect(given('day')).toEqual(days)
    expect(given('hour')).toEqual([CARD_WAIT_MS / HOUR_MS])
    expect(given('minute')).toEqual([ENROL_TOKEN_TTL_MS / MINUTE_MS])
    // "More than a minute", of the phone's lock.
    const app = read('caregiver', 'android/app/src/main/java/app/kinvue/caregiver/CaregiverApp.java')
    expect(guide).toContain('more than a minute')
    expect(app).toContain('new AppLock(60_000)')
  })

  it('uses settings, signals, files and commands there are', () => {
    const main = read('relay', 'main.ts')
    const settings = [...guide.matchAll(/KINVUE_RELAY_[A-Z_]+/g)].map(([name]) => name)
    expect(settings).not.toEqual([])
    for (const name of settings) expect(main).toContain(name)

    const signals = [...guide.matchAll(/systemctl kill -s (\w+) (\S+?)`/g)]
    expect(signals).not.toEqual([])
    for (const [, signal, unit] of signals) {
      expect(main).toContain(`process.on('SIG${signal!}'`)
      expect(guide).toContain(`/etc/systemd/system/${unit!}.service`)
    }

    const data = /KINVUE_RELAY_DATA=([^\s"]+)/.exec(guide)?.[1]
    expect(guide).toContain(`\`${data!}.token\``)
    expect(main).toContain('`${config.dataFile}.token`')

    const restores = [...guide.matchAll(/node main\.js restore ([^`]+)`/g)].map(([, args]) => args!.split(' '))
    expect(restores).toEqual([['--not-newest', '<file>']])
    expect(restoreChoicesFrom(restores[0]!)).toMatchObject({ file: '<file>', notNewest: true })
    for (const command of ['backup-key', 'status', 'backup']) {
      expect(guide).toContain(`\`${command}\``)
      expect(main).toContain(`node main.js ${command}`)
    }
  })

  it('names what is on the Sharing screen as it is named there', () => {
    const screen = read('app', 'renderer', 'components', 'SharingSettings.tsx')
    expect(guide).toContain('*Who has access*')
    expect(screen).toContain('Who has access')
    expect(guide).toContain('*Remove*')
    expect(screen).toContain("'Remove…'")
  })

  it('links to headings there are', () => {
    const links = [...guide.matchAll(/\]\((\.\.\/README\.md)?#([^)]+)\)/g)]
    expect(links.length).toBeGreaterThan(5)
    const here = anchorsOf(guide)
    const readme = anchorsOf(read('README.md'))
    for (const [, elsewhere, anchor] of links) expect(elsewhere === undefined ? here : readme).toContain(anchor)
    expect(here.filter((anchor) => anchor.startsWith('etc'))).toEqual([])
  })
})
