import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * What the finished Android app asks for and lets in (KV-327): every permission, and every part
 * of it another app could start, its libraries' merged in with its own. Run by CI's `android`
 * job on the release app, and compared with `caregiver/android/app/merged.txt`, so a line there
 * is one somebody decided on (review of #328).
 *
 *     node caregiver/tests/merged.ts <aapt2> <app.apk>
 */

const COMPONENTS = ['activity', 'activity-alias', 'service', 'receiver', 'provider']

/** The lines of `merged.txt`, from what `aapt2 dump xmltree` prints of a manifest. */
export function mergedIn(tree: string): string[] {
  const elements: { tag: string; attributes: Map<string, string> }[] = []
  for (const line of tree.split(/\r?\n/)) {
    const tag = /^\s*E: (\S+)/.exec(line)?.[1]
    if (tag !== undefined) elements.push({ tag, attributes: new Map() })
    const [, name, quoted, bare] =
      /^\s*A: http:\/\/schemas\.android\.com\/apk\/res\/android:(\w+)\(0x[\da-f]+\)=(?:"([^"]*)"|(\S+))/.exec(line) ?? []
    if (name !== undefined) elements.at(-1)?.attributes.set(name, quoted ?? bare ?? '')
  }
  const lines = elements.flatMap(({ tag, attributes }) => {
    // `uses-permission-sdk-23` is asked for as much as the plain one is.
    if (!tag.startsWith('uses-permission') && !COMPONENTS.includes(tag)) return []
    const name = attributes.get('name')
    if (name === undefined) throw new Error(`a <${tag}> with no name to read`)
    if (!COMPONENTS.includes(tag)) return [`${tag} ${name}`]
    const exported = attributes.get('exported') ?? 'false'
    if (exported !== 'true' && exported !== 'false') throw new Error(`${name}: exported is ${exported}`)
    const holder = attributes.get('permission')
    const to = exported === 'false' ? '' : holder === undefined ? ' open to anyone' : ` open to ${holder}`
    return [`${tag} ${name}${to}`]
  })
  // An app has a screen. None found is a dump this cannot read, never an app that asks nothing.
  if (!lines.some((l) => l.startsWith('activity '))) throw new Error('no activity in this manifest')
  return lines.sort()
}

// The real path, or through a linked folder this would check nothing and pass (KV-369).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [aapt2 = '', apk = ''] = process.argv.slice(2)
  const tree = execFileSync(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const found = mergedIn(tree)
  const decided = readFileSync(resolve(import.meta.dirname, '../android/app/merged.txt'), 'utf8').trim().split('\n')
  console.log(found.join('\n'))
  const odd = [
    ...found.filter((l) => !decided.includes(l)).map((l) => `in the app, and not in merged.txt: ${l}`),
    ...decided.filter((l) => !found.includes(l)).map((l) => `in merged.txt, and not in the app: ${l}`),
  ]
  if (odd.length > 0) {
    console.error(`\n${odd.join('\n')}`)
    process.exitCode = 1
  }
}
