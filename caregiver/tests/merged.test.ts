import { expect, it } from 'vitest'
import { mergedIn } from './merged'

/** As `aapt2 dump xmltree` prints one. */
const A = 'http://schemas.android.com/apk/res/android'
const named = (name: string) => `A: ${A}:name(0x01010003)="${name}" (Raw: "${name}")`
const TREE = `N: android=${A} (line=2)
  E: manifest (line=2)
    A: ${A}:versionCode(0x0101021b)=1
    A: package="app.example" (Raw: "app.example")
      E: uses-permission (line=9)
        ${named('android.permission.INTERNET')}
      E: uses-permission-sdk-23 (line=10)
        ${named('android.permission.CAMERA')}
        A: ${A}:maxSdkVersion(0x01010271)=32
      E: application (line=12)
        ${named('app.example.App')}
          E: activity (line=14)
            ${named('app.example.Main')}
            A: ${A}:exported(0x01010010)=true
              E: intent-filter (line=16)
                  E: action (line=17)
                    ${named('android.intent.action.MAIN')}
          E: receiver (line=20)
            ${named('lib.Receiver')}
            A: ${A}:permission(0x01010006)="android.permission.DUMP" (Raw: "android.permission.DUMP")
            A: ${A}:exported(0x01010010)=true
          E: provider (line=30)
            ${named('lib.Provider')}
            A: ${A}:exported(0x01010010)=false
`

it('reads every permission and every way in, whoever asked for them (review of #328)', () => {
  expect(mergedIn(TREE)).toEqual([
    'activity app.example.Main open to anyone',
    'provider lib.Provider',
    'receiver lib.Receiver open to android.permission.DUMP',
    'uses-permission android.permission.INTERNET',
    'uses-permission-sdk-23 android.permission.CAMERA',
  ])
})

it('says when it cannot read one, never that there is nothing', () => {
  expect(() => mergedIn('')).toThrow('no activity')
  expect(() => mergedIn(TREE.replace('exported(0x01010010)=true', 'exported(0x01010010)=(type 0x12)0xffffffff'))).toThrow('exported is')
  expect(() => mergedIn(TREE.replace(named('lib.Provider'), ''))).toThrow('no name')
})
