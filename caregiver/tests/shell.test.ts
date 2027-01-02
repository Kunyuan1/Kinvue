import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { build, type Rollup } from 'vite'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { relayAddress } from '../relay-client'
import { BACK } from '../screens/back'
import type { Native } from '../shell/native'

/**
 * The phone's app as it is committed (KV-327), held to what KV-34 decided: the page ships inside
 * the signed app, never from an address, and nothing changes it once it is there. No lint sees
 * Gradle or a manifest, and nobody would notice a line added to either.
 *
 * What only a build can say — that the Java compiles, and what the finished app asks Android for —
 * is the `android` job's, in CI.
 */

const ROOT = resolve(__dirname, '../..')
const ANDROID = 'caregiver/android'
const JAVA = `${ANDROID}/app/src/main/java/app/kinvue/caregiver`
const CAPACITOR = 'node_modules/@capacitor/android/capacitor'
const text = (path: string): string => readFileSync(resolve(ROOT, path), 'utf8')
const json = (path: string): unknown => JSON.parse(text(path))
const all = (source: string, pattern: RegExp): string[] =>
  [...source.matchAll(pattern)].map((m) => m[1] ?? '')
/** XML with its comments out, so a line is only counted where it does something. */
const xml = (path: string): string => text(path).replace(/<!--[\s\S]*?-->/g, '')
const code = (path: string): string =>
  text(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const config = json(`${ANDROID}/app/src/main/assets/capacitor.config.json`) as {
  server: Record<string, string>
  android: { minWebViewVersion: number }
}

describe('the page is the one in the app (KV-34, KV-327)', () => {
  it('is configured with no address to load instead, and with this and nothing more', () => {
    // Whole, since every key Capacitor knows is one more thing the shell may do: `server.url`
    // and `allowNavigation` load a page from elsewhere, `cleartext` in the clear, and
    // `webContentsDebuggingEnabled` opens a release to whoever plugs the phone in.
    expect(config).toEqual({
      appId: 'app.kinvue.caregiver',
      appName: 'Kinvue',
      loggingBehavior: 'none',
      backgroundColor: '#0f1115',
      server: { androidScheme: 'https', errorPath: 'update-webview.html' },
      android: { minWebViewVersion: 111 },
      plugins: { CapacitorCookies: { disabled: true }, CapacitorHttp: { disabled: true } },
    })
    expect(json(`${ANDROID}/app/src/main/assets/capacitor.plugins.json`)).toEqual([])
    // And Gradle asks it again of whatever is there when the app is packed.
    const gradle = code(`${ANDROID}/app/build.gradle`)
    expect(gradle).toContain("def allowed = ['androidScheme', 'errorPath'] as Set")
    expect(gradle).toContain("tasks.named('preBuild') { dependsOn 'checkShell' }")
  })

  it('has nothing in the tree that updates an app from outside its store', () => {
    const { packages } = json('package-lock.json') as { packages: Record<string, unknown> }
    const names = Object.keys(packages).map((p) => p.slice(p.lastIndexOf('node_modules/') + 13))
    expect(names.filter((n) => /live-?update|hot-?code|code-?push|capgo|capawesome|appflow|cordova|^@ionic/i.test(n))).toEqual([])
    expect(names.filter((n) => n.startsWith('@capacitor')).sort()).toEqual(['@capacitor/android', '@capacitor/core'])
  })

  it('puts a plugin that does nothing where Capacitor’s own way to swap the page is', () => {
    // Capacitor's bridge registers these itself. One more, in a release after this, is one more
    // thing the page can ask of the phone: it is read before it is let in.
    const bridge = text(`${CAPACITOR}/src/main/java/com/getcapacitor/Bridge.java`)
    expect(all(bridge, /registerPlugin\(com\.getcapacitor\.plugin\.(\w+)\.class\)/g)).toEqual([
      'CapacitorCookies', 'WebView', 'CapacitorHttp', 'SystemBars',
    ])
    expect(text(`${CAPACITOR}/src/main/java/com/getcapacitor/plugin/WebView.java`)).toMatch(/@CapacitorPlugin\s+public class WebView /)
    // The other two are turned off by a key it reads before one is made: the cookie one, once
    // made, has the whole process keep cookies (review of #328).
    expect(bridge).toContain('DISABLEABLE_PLUGINS = Arrays.asList("CapacitorCookies", "CapacitorHttp", "SystemBars");')
    expect(bridge).toContain('config.getPluginConfiguration(pluginId).getBoolean("disabled", false)')
    expect(bridge).toMatch(/if \(isDisabled\(pluginId\)\) \{[^}]*return;\s+\}\s+try \{\s+this\.plugins\.put\(pluginId, new PluginHandle\(this, pluginClass\)\)/)
    // The fourth stays on: it is what keeps the page clear of the phone's bars and keyboard, which
    // Android now draws over an app that does nothing about it.
    expect(text(`${CAPACITOR}/src/main/java/com/getcapacitor/plugin/SystemBars.java`)).toMatch(/INSETS_HANDLING_NATIVE[^]*setOnApplyWindowInsetsListener/)
    // The last registered under a name is the one there is, and the app's come after.
    expect(bridge.indexOf('getcapacitor.plugin.WebView.class')).toBeLessThan(bridge.indexOf('this.registerPlugin(pluginClass);'))
    expect(bridge).toMatch(/this\.plugins\.put\(pluginId, /)
    expect(code(`${JAVA}/NoWebViewPlugin.java`)).toMatch(/@CapacitorPlugin\(name = "WebView"\)\s+public class NoWebViewPlugin extends Plugin \{\}/)
    const main = code(`${JAVA}/MainActivity.java`)
    expect(all(main, /registerPlugin\((\w+)\.class\)/g)).toEqual(['PhonePlugin', 'NoWebViewPlugin'])
    expect(main.indexOf('NoWebViewPlugin.class')).toBeLessThan(main.indexOf('super.onCreate'))
  })

  it('asks for a strong unlock or the PIN, and is in no picture, on every version (review of #328)', () => {
    // What is set, and no more: how the screens and the lock behave is for the Java tests, and on
    // Android for #329. A pattern of the code around it would pass while it did nothing.
    const main = code(`${JAVA}/MainActivity.java`)
    expect(all(main, /\b(BIOMETRIC_(?:STRONG|WEAK)|DEVICE_CREDENTIAL)\b/g)).toEqual(['BIOMETRIC_STRONG', 'DEVICE_CREDENTIAL'])
    expect(main).toContain('LayoutParams.FLAG_SECURE')
    expect(main).not.toMatch(/clearFlags|SDK_INT/)
    expect(code(`${JAVA}/CaregiverApp.java`)).toContain('Intent.ACTION_SCREEN_OFF')
    expect(code(`${ANDROID}/app/src/main/AndroidManifest.xml`)).toContain('android:name=".CaregiverApp"')
  })

  it('asks the page about Back by the name it listens for (KV-329)', () => {
    expect(all(code(`${JAVA}/MainActivity.java`), /new Event\('([^']+)', \{ cancelable: true \}\)/g)).toEqual([BACK])
  })

  it('follows nothing out of the app', () => {
    expect(code(`${JAVA}/PhonePlugin.java`)).toMatch(/shouldOverrideLoad\(Uri url\) \{[^}]*"localhost"\.equals\(url\.getAuthority\(\)\);\s+return ours \? null : Boolean\.TRUE;/)
  })
})

describe('the native half is ours, Capacitor’s and Google’s (KV-327)', () => {
  const gradle = code(`${ANDROID}/app/build.gradle`)

  it('depends on these, and fetches from these', () => {
    expect(all(gradle, /^\s*\w*[iI]mplementation\s+(.+)$/gm)).toEqual([
      "project(':capacitor-android')",
      '"androidx.appcompat:appcompat:${rootProject.ext.androidxAppCompatVersion}"',
      '"junit:junit:${rootProject.ext.junitVersion}"',
      "'androidx.test:runner:1.7.0'",
      '"junit:junit:${rootProject.ext.junitVersion}"',
    ])
    // Its tests' alone, which are an app of their own (KV-329).
    expect(all(gradle, /androidTestImplementation (.+)/g)).toEqual([
      "'androidx.test:runner:1.7.0'", '"junit:junit:${rootProject.ext.junitVersion}"',
    ])
    expect(all(code(`${ANDROID}/settings.gradle`), /include '([^']+)'/g)).toEqual([':app', ':capacitor-android'])
    const root = code(`${ANDROID}/build.gradle`)
    expect(all(root, /classpath '([^']+)'/g)).toEqual(['com.android.tools.build:gradle:9.4.1'])
    expect(root).not.toMatch(/maven\s*\{|jcenter|mavenLocal/)
  })

  it('builds with the versions this Capacitor was released with', () => {
    // Dependabot moves the packages and not this file, so a bump fails here until it is moved too.
    const theirs = text(`${CAPACITOR}/build.gradle`)
    const named = (source: string, pattern: RegExp) =>
      Object.fromEntries([...source.matchAll(pattern)].map((m) => [m[1], m[2]]))
    const versions = named(theirs, /^\s*(\w+Version) = .* : '([\d.]+)'$/gm)
    expect(Object.keys(versions).length).toBeGreaterThan(8)
    expect(named(code(`${ANDROID}/variables.gradle`), /^\s*(\w+Version) = '([\d.]+)'$/gm)).toEqual(versions)
    expect(theirs).toContain(`classpath '${all(code(`${ANDROID}/build.gradle`), /classpath '([^']+)'/g)[0]}'`)
  })

  it('is built by a Gradle whose bytes are known', () => {
    // A jar in a repo is a program nobody reads. This is the published sum of 9.8.2's.
    const jar = readFileSync(resolve(ROOT, `${ANDROID}/gradle/wrapper/gradle-wrapper.jar`))
    expect(createHash('sha256').update(jar).digest('hex')).toBe('3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98')
    const properties = text(`${ANDROID}/gradle/wrapper/gradle-wrapper.properties`)
    expect(properties).toContain('distributionUrl=https\\://services.gradle.org/distributions/gradle-9.8.2-bin.zip\n')
    expect(properties).toMatch(/^distributionSha256Sum=21bd5da2de49b642904077f38c0efdc7778e92b3ed0889392dca61b97e389607$/m)
  })

  it('keeps one store, one key and one queue however many screens there are (review of #328)', () => {
    // Android makes one CaregiverApp for as long as the app runs, so what only it makes is one.
    const made = ['CaregiverApp', 'PhonePlugin', 'MainActivity', 'Places'].flatMap((f) =>
      all(code(`${JAVA}/${f}.java`), /(?:new |\.new)(Places|Kept|Sealed|PhoneKey|PhoneDisk|SingleThreadExecutor)\(/g).map((what) => `${f} ${what}`),
    )
    expect(made).toEqual([
      'CaregiverApp Places', 'CaregiverApp PhoneKey', 'CaregiverApp PhoneDisk',
      'Places SingleThreadExecutor', 'Places Kept', 'Places Sealed', 'Places Kept', 'Places Kept',
    ])
  })

  it('comes through the release’s shrinking with what is found by name (review of #328)', () => {
    // Capacitor finds plugins and their methods by reflection, which R8 does not see. Its rules
    // reach this app with it, and a release without them opens to nothing it can call.
    expect(gradle).toContain('minifyEnabled = true')
    expect(text(`${CAPACITOR}/build.gradle`)).toMatch(/^\s*consumerProguardFiles 'proguard-rules\.pro'$/m)
    expect(text(`${CAPACITOR}/proguard-rules.pro`)).toMatch(/^\s*-keep public class \* extends com\.getcapacitor\.Plugin \{ \*; \}$/m)
    for (const plugin of ['PhonePlugin', 'NoWebViewPlugin']) {
      expect(code(`${JAVA}/${plugin}.java`)).toMatch(new RegExp(`public class ${plugin} extends Plugin `))
    }
  })

  it('answers every name the page calls it by', () => {
    const plugin = code(`${JAVA}/PhonePlugin.java`)
    const page = text('caregiver/shell/main.tsx')
    expect(page).toContain(`registerPlugin<Native>('${all(plugin, /@CapacitorPlugin\(\s*name = "(\w+)"/g)[0]}')`)
    const methods: Record<keyof Native, true> = { read: true, write: true, remove: true, request: true, stop: true, reminder: true, remindAt: true, remindNoMore: true }
    expect(all(plugin, /@PluginMethod\s+public void (\w+)\(PluginCall call\)/g)).toEqual(Object.keys(methods))
  })
})

describe('what the phone gives the app, and what leaves it (T5, T12)', () => {
  const manifest = xml(`${ANDROID}/app/src/main/AndroidManifest.xml`)

  it('asks for the network, the phone’s unlock and a daily reminder', () => {
    expect(all(manifest, /<uses-permission android:name="([^"]+)" \/>/g)).toEqual([
      'android.permission.INTERNET', 'android.permission.USE_BIOMETRIC',
      'android.permission.POST_NOTIFICATIONS', 'android.permission.RECEIVE_BOOT_COMPLETED',
    ])
    // The first screen, and no other way in: no link, no file, no other app. The receiver hears
    // Android alone: a restart, an update, and the clock or its zone being changed (KV-43).
    expect(all(manifest, /<(activity|service|receiver|provider|data)\b/g)).toEqual(['activity', 'receiver'])
    expect(all(manifest, /<action android:name="([^"]+)" \/>/g)).toEqual([
      'android.intent.action.MAIN',
      'android.intent.action.BOOT_COMPLETED', 'android.intent.action.MY_PACKAGE_REPLACED',
      'android.intent.action.TIME_SET', 'android.intent.action.TIMEZONE_CHANGED',
    ])
    expect(manifest).toMatch(/<receiver\s+android:name="\.ReminderReceiver"\s+android:exported="false">/)
  })

  it('reminds in words that say nothing of anyone, and are the same every day (KV-43, T6)', () => {
    const reminder = code(`${JAVA}/Reminder.java`)
    expect(all(reminder, /\.setContent(?:Title|Text)\((.+)\)$/gm)).toEqual([
      'app.getString(R.string.reminder_title)', 'app.getString(R.string.reminder_text)',
    ])
    // Whatever is set on it, whole: a subtitle, a bigger text or a picture would be one more place.
    expect(all(reminder, /^\s+\.(set\w+)\(/gm)).toEqual([
      'setAction', 'setSmallIcon', 'setContentTitle', 'setContentText', 'setCategory', 'setContentIntent', 'setAutoCancel',
    ])
    const words = xml(`${ANDROID}/app/src/main/res/values/strings.xml`)
    expect(all(words, /<string name="reminder_\w+">([^<]+)</g)).toEqual([
      'Daily reminder',
      'Time to look at the check-ins',
      'Your daily reminder. It comes every day, new check-in or not.',
    ])
    // Nobody sends it: Google's push would come as a library, and it is not one of these.
    expect(json('package-lock.json')).not.toHaveProperty(['packages', 'node_modules/@capacitor/push-notifications'])
  })

  it('keeps everything out of backups and off a new phone', () => {
    expect(manifest).toContain('android:allowBackup="false"')
    expect(manifest).toContain('android:fullBackupContent="false"')
    expect(manifest).toContain('android:dataExtractionRules="@xml/nothing_leaves"')
    const rules = xml(`${ANDROID}/app/src/main/res/xml/nothing_leaves.xml`)
    for (const way of ['cloud-backup', 'device-transfer']) {
      const [, inside = ''] = new RegExp(`<${way}>([\\s\\S]*)</${way}>`).exec(rules) ?? []
      expect(all(inside, /<exclude domain="(\w+)" path="\." \/>/g), way).toEqual([
        'root', 'file', 'database', 'sharedpref', 'external',
      ])
    }
    expect(rules).not.toContain('<include')
    // And where Android itself backs nothing up, which Capacitor also serves no page from.
    const folders = ['CaregiverApp', 'PhonePlugin', 'MainActivity', 'Places', 'Kept', 'Reminder', 'ReminderReceiver'].flatMap((f) =>
      all(code(`${JAVA}/${f}.java`), /\b(get\w*(?:Dirs?|Directory)|openFile\w+|getSharedPreferences)\(/g),
    )
    expect(folders).toEqual(['getNoBackupFilesDir'])
    // It serves the page files from these folders and what is in them, and no other (review of
    // #328). The page's policy, which lets it ask for nothing, is the other half.
    const server = text(`${CAPACITOR}/src/main/java/com/getcapacitor/AndroidProtocolHandler.java`)
    expect(all(server, /(?:context\.|Environment\.)(get\w+(?:Dirs?|Directory))\(/g)).toEqual([
      'getFilesDir', 'getCacheDir', 'getExternalStorageDirectory', 'getExternalFilesDirs', 'getExternalCacheDirs',
    ])
    expect(server).toMatch(/if \(!isInAllowedLocation\(canonicalFile\)\) \{\s+throw/)
  })

  it('is told by the page of the same addresses the phone will send to (review of #328)', () => {
    const java = code(`${JAVA}/RelayRequest.java`)
    expect(java).toContain('boolean here = tryingOut && "http".equals(parsed.getProtocol()) && "127.0.0.1".equals(parsed.getHost());')
    expect(text('caregiver/shell/main.tsx')).toContain('thisMachine: Capacitor.DEBUG === true,')
    const taken = (typed: string, debug: boolean) => 'origin' in relayAddress(typed, debug)
    for (const debug of [true, false]) {
      expect(taken('https://relay.example', debug)).toBe(true)
      expect(taken('http://127.0.0.1:8787', debug)).toBe(debug)
      for (const other of ['127.0.0.2', '[::1]', 'localhost', 'relay.example']) {
        expect(taken(`http://${other}`, debug), other).toBe(false)
      }
    }
  })

  it('speaks to nobody in the clear, but for a debug build and the computer it is plugged into', () => {
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network"')
    const release = xml(`${ANDROID}/app/src/main/res/xml/network.xml`)
    expect(all(release, /cleartextTrafficPermitted="(\w+)"/g)).toEqual(['false'])
    expect(all(release, /<certificates src="([^"]+)"/g)).toEqual(['system'])
    const debug = xml(`${ANDROID}/app/src/debug/res/xml/network.xml`)
    expect(all(debug, /<domain includeSubdomains="false">([^<]+)</g)).toEqual(['127.0.0.1'])
    expect(all(debug, /<certificates src="([^"]+)"/g)).toEqual(['system'])
    expect(code(`${JAVA}/PhonePlugin.java`)).toContain('RelayRequest.address(call.getString("url", ""), BuildConfig.DEBUG)')
  })
})

/** What Vite puts in the place of a module only Node has: an empty object. */
const NODE_STAND_IN = '__vite-browser-external'

describe('the page as it is packed', () => {
  let output: Rollup.RollupOutput['output']
  let standIn: readonly string[] = []
  let production = false
  beforeAll(async () => {
    // Vitest says `test`, and a page built under that carries React's development build,
    // which no phone is given (review of #388).
    vi.stubEnv('NODE_ENV', 'production')
    const built = await build({
      configFile: resolve(ROOT, 'caregiver/shell/vite.config.ts'),
      build: { write: false },
      logLevel: 'silent',
      plugins: [{
        name: 'who-asks-for-node',
        configResolved(config) {
          production = config.isProduction
        },
        generateBundle() {
          standIn = this.getModuleInfo(NODE_STAND_IN)?.importers ?? []
        },
      }],
    })
    output = (built as Rollup.RollupOutput).output
    vi.unstubAllEnvs()
  }, 60_000)

  it('is built here as it is for a phone, and not as for a test', () => {
    expect(production).toBe(true)
    const modules = output.flatMap((o) => (o.type === 'chunk' ? Object.keys(o.modules) : []))
    expect(modules.filter((m) => m.includes('react-dom-client'))).toEqual([expect.stringMatching(/\.production\.js$/)])
  })

  it('is one script and one stylesheet of its own, under a policy that lets it ask the network nothing', () => {
    const html = output.find((o) => o.fileName === 'index.html')
    const page = html?.type === 'asset' ? String(html.source) : ''
    expect(all(page, /\b(?:src|href)="([^"]+)"/g).every((at) => /^\/assets\/index-[\w-]+\.(js|css)$/.test(at)), page).toBe(true)
    expect(all(page, /\b(?:src|href)="([^"]+)"/g)).toHaveLength(2)
    // A webview that cannot be handed Capacitor's script first gets it written in here, straight
    // after <head>. A policy governs what follows it, so it must not come before that.
    expect(page.indexOf('<head>')).toBeGreaterThan(-1)
    expect(page.indexOf('<head>')).toBeLessThan(page.indexOf('Content-Security-Policy'))
    expect(text(`${CAPACITOR}/src/main/java/com/getcapacitor/JSInjector.java`)).toContain('html.indexOf("<head>") + "<head>".length()')
    const [policy = ''] = all(page.replace(/<!--[\s\S]*?-->/g, ''), /content="(default-src[^"]+)"/g)
    expect(policy.split('; ')).toEqual([
      "default-src 'none'",
      "script-src 'self' 'wasm-unsafe-eval'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data:",
      "connect-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ])
  })

  it('carries these packages, and nothing of the stand-in shell, the other two ends or Node', () => {
    const modules = output.flatMap((o) => (o.type === 'chunk' ? Object.keys(o.modules) : []))
      .map((m) => m.replaceAll('\\', '/').replace(/^\0/, ''))
    expect(modules.filter((m) => /\/(app|relay|caregiver\/dev)\/[^/]*\.tsx?$|^node:/.test(m))).toEqual([])
    // libsodium alone asks for one, Node's `crypto`, where a browser has no secure source of
    // its own (KV-387). Empty, it makes libsodium refuse, never fall back to a weaker one.
    expect(standIn.map((m) => m.replaceAll('\\', '/').replace(/^.*\/node_modules\//, ''))).toEqual([
      'libsodium/dist/modules-esm/libsodium.mjs',
    ])
    expect(modules.filter((m) => m.startsWith('__') && m !== NODE_STAND_IN)).toEqual([])
    const packages = modules.flatMap((m) => /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(m)?.[1] ?? [])
    expect([...new Set(packages)].sort()).toEqual([
      '@capacitor/core', 'libsodium', 'libsodium-wrappers', 'react', 'react-dom', 'scheduler',
    ])
  })

  it('is built for the oldest webview the app opens in', async () => {
    const { default: shell } = await import('../shell/vite.config')
    expect(shell.build?.target).toBe(`chrome${config.android.minWebViewVersion}`)
    // What an older one is shown is in the app too: public/ is copied beside the page.
    expect(readdirSync(resolve(ROOT, 'caregiver/shell/public'))).toEqual([config.server.errorPath])
  })
})

it('has Capacitor in its shell and nowhere else', () => {
  const files = readdirSync(resolve(ROOT, 'caregiver'), { recursive: true, encoding: 'utf8' })
    .map((f) => f.replaceAll('\\', '/'))
    .filter((f) => /\.tsx?$/.test(f) && !/^(tests|android|node_modules)\//.test(f))
  expect(files).toContain('phone.ts')
  expect(files.filter((f) => text(`caregiver/${f}`).includes("from '@capacitor"))).toEqual(['shell/main.tsx'])
})
