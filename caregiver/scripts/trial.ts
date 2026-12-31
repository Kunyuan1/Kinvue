import { build, from, git, keyAt, pinOn, Refusal, start, THROWAWAY, tools, type Signer } from './signing.ts'

/**
 * CI's, for `updates.sh` (KV-367): the app as `release.ts` builds it, numbered as told and from
 * whatever is checked out, so that an emulator can be updated with it.
 *
 *     node caregiver/scripts/trial.ts <number> <key file> <app.apk>
 *
 * **Never with the family's key** (review of #368). Numbered higher than any release, one such app
 * on a phone would keep every release off it, until somebody removed it with all it holds. So it
 * takes only a key whose certificate says that it is thrown away, which holds before there is a
 * `signer.txt` to know the family's by. Once there is, it takes no key that is named there either.
 */

export function trialOf(args: readonly string[]): { number: number; key: string; to: string } {
  const [number = '', key, to, ...more] = args
  if (!/^[1-9]\d{0,8}$/.test(number) || key === undefined || to === undefined || more.length > 0) {
    throw new Refusal('Usage: trial.ts <number> <key file> <app.apk>')
  }
  return { number: Number(number), key, to }
}

export function onlyThrowaway({ digest, name }: Signer, pin: string | null): void {
  if (digest === pin) throw new Refusal('This is the key that signs releases, and a trial is never signed by it. There is no new app.')
  if (name === THROWAWAY) return
  throw new Refusal(`This key is ${name}, and a trial is signed only by one made to be thrown away, ${THROWAWAY}. There is no new app.`)
}

await start(import.meta.main, async (args) => {
  const { number, key, to } = trialOf(args)
  const pin = pinOn(git)
  await build(tools(), { number, key: keyAt(from(key)), to: from(to), accepts: (signer) => onlyThrowaway(signer, pin) })
})
