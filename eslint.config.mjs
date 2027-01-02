// `@eslint/js` is released independently of `eslint` since v10, so their
// version numbers do not match and should not be made to: asking for
// `@eslint/js` at `eslint`'s version fails to install when that release does
// not exist (KV-134).
import { builtinModules } from 'node:module'
import { dirname, resolve } from 'node:path'
import js from '@eslint/js'
import tseslint from 'typescript-eslint'

/**
 * Refuses the test vectors' module outside a test, in every spelling that loads it: by
 * package name, or by a relative path that resolves to it, from an import, a re-export, a
 * dynamic `import()` or `import x = require()`. The block that turns it on, at the end,
 * says why.
 */
const testVectors = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      banned:
        'Only tests import the test vectors (core/sync/vectors): their private keys are ' +
        'published, so anything signed with them can be forged by anyone.',
    },
  },
  create(context) {
    const VECTORS = /\/core\/sync\/vectors(\.ts)?$/
    const check = (node) => {
      if (node?.type !== 'Literal' || typeof node.value !== 'string') return
      const spec = node.value
      const path = spec.startsWith('.')
        ? resolve(dirname(context.filename), spec).split('\\').join('/')
        : `/${spec.replace(/^@kinvue\//, '')}`
      if (VECTORS.test(path)) context.report({ node, messageId: 'banned' })
    }
    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
    }
  },
}

export default tseslint.config(
  { ignores: ['**/out/**', '**/dist/**', '**/release/**', '**/node_modules/**', 'caregiver/android/**'] },
  js.configs.recommended,
  // The non-type-aware preset, for every file: no rule here needs type
  // information. The two that do are added for `app/main/**` alone, below
  // (KV-135). `tests/lint-rules.test.ts` pins which rules run where (KV-134).
  ...tseslint.configs.recommended,
  // The one CommonJS file: run by Electron itself as its main process, which
  // takes no TypeScript, to load the SDK the way the main bundle does (KV-127).
  // So `require` is the point of it, and tsc does not see it to know its globals.
  {
    files: ['app/scripts/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { require: 'readonly', process: 'readonly', console: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  {
    /**
     * The main process's promises, held by lint rather than by comment (KV-135).
     *
     * `app/main` is where the async lifecycle lives — capture start and
     * teardown, the history's writes, the window's — and a dropped `await`
     * there is a silent, hardware-adjacent bug. Its files said which promises
     * were dropped on purpose (`void`) and which rejections were "returned
     * rather than swallowed", and nothing checked either. Now a promise that
     * is neither awaited, returned, caught nor marked `void` fails lint, and
     * so does one handed to something that ignores what it returns.
     *
     * Only here, and only these two. They need type information, which means
     * a TypeScript program for every file they lint: worth it where the
     * promises are, not across `core/`, whose guard and its tests lint probes
     * by text at paths that do not exist (`tests/lint-boundary.test.ts`), nor
     * across the rest of `recommendedTypeChecked`, which is not what #135 was
     * about. Each file gets `app/tsconfig.json`'s program, the nearest one.
     * The lint tests' probes under `app/main` are not on disk, so the project
     * service refuses them; the tests allow their own paths over this config
     * (`tests/lint-probe.ts`) rather than this config naming them.
     */
    files: ['app/main/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },
  {
    files: ['**/*.ts', '**/*.mts', '**/*.tsx'],
    rules: {
      // tsc already resolves every identifier under `strict`, and it knows the
      // Electron/DOM/node globals per file. Leaving no-undef on would need a
      // hand-maintained globals list that can only drift from what tsc sees.
      'no-undef': 'off',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    /**
     * core/ stays free of Electron, React and the SDK (KV-15).
     *
     * ARCHITECTURE.md has claimed this since the beginning and said plainly
     * that it was "enforced socially rather than by tooling". The invariant is
     * what lets `npm test` run in a plain node environment with no camera, no
     * API key and no Electron — and a suite needing a window is a suite that
     * stops being run, so the day this breaks is the day the tests start
     * rotting with nothing to announce it.
     *
     * It also stops being tidiness the moment a second app exists: core/ is
     * meant to be imported by the caregiver client and possibly the sync
     * service (#38), neither of which is Electron.
     *
     * Type-only imports are restricted too, deliberately. `import type` is
     * erased and would not break the suite, but a React or Electron type in a
     * signature couples core/ to the framework just as firmly — and the next
     * value import is then a one-word change with nothing objecting.
     */
    files: ['core/**/*.ts', 'core/**/*.tsx'],
    rules: {
      // The base rule, not `@typescript-eslint/no-restricted-imports`, which is
      // deprecated as of typescript-eslint 8.64.0 and slated for removal in v9.
      // The only reason to prefer the plugin version was `allowTypeImports`,
      // which this config does not use — and **must not gain**. `import type`
      // is erased, so the argument for allowing it is that it cannot break the
      // suite; the reason to ban it anyway is above. A React or Electron type
      // in a signature couples core/ just as firmly, and the next value import
      // is then a one-word change with nothing objecting. The base rule already
      // flags type-only imports, verified against each form below.
      'no-restricted-imports': [
        'error',
        {
          // Everything is a pattern rather than a mix of `paths` and
          // `patterns`. An exact `paths` name matches the package and nothing
          // under it, which is how `electron/main` walked past this rule while
          // `@smartspectra/node-sdk/*` — two entries down, written with more
          // care — did not. One entry per thing banned, stated once, so the
          // subpath and the bare name cannot drift apart or carry different
          // reasons (KV-15).
          patterns: [
            {
              // `electron/main`, `electron/common`, `electron/renderer` and
              // `electron/utility` are all real modules the typings declare,
              // and the subpath form is what Electron's own docs push for
              // main-process code in 28+. This repo is on 44.
              group: ['electron', 'electron/*'],
              message:
                'core/ must not import Electron, including its subpaths. Wire it up in ' +
                'app/main instead, and keep the rule here testable without a harness.',
            },
            {
              // Matches on path segments, so this also catches
              // `@testing-library/react` and any future `@scope/react`. That is
              // the right outcome — none of them belong in core/ — so the
              // wording covers them rather than naming React alone.
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message:
                'core/ must not import React or anything named for it, testing libraries ' +
                'included. It is shared by more than one front end, and the rules here are ' +
                'meant to be tested without rendering anything.',
            },
            {
              group: ['@renderer', '@renderer/*'],
              message:
                'core/ must not reach into the renderer. The dependency runs the other way: ' +
                'app/renderer imports core/, never the reverse.',
            },
            {
              group: ['@smartspectra/node-sdk', '@smartspectra/node-sdk/*'],
              message:
                'core/ must not import the SDK, including its subpaths: the package loads a ' +
                'native runtime through koffi at import time, so importing it here makes the ' +
                'suite need hardware. Reduce the SDK shape in app/main, as ' +
                'app/main/metrics.ts does.',
            },
            {
              // The direction, not another package. Banning the packages left
              // the shortest route to them open: `../../app/main/metrics` is
              // lint-clean and imports the SDK, so a test touching that core
              // module needs hardware without tripping any entry above.
              //
              // It is the likelier accident, not the exotic one.
              // `@kinvue/core/*` is a package name and `@renderer/*` a tsconfig
              // alias; `app/main` has neither, so a relative path is the only
              // spelling available to someone in core/ who wants a type from it.
              group: ['**/app/**', '../app/**', '../../app/**'],
              message:
                'core/ must not import from app/, in any spelling. The dependency runs the ' +
                'other way: app/ imports core/, never the reverse. A relative path into ' +
                'app/main reaches the SDK and makes the suite need hardware.',
            },
          ],
        },
      ],
      // `no-restricted-imports` sees only static forms — `import`, `export
      // from`, side-effect imports. `await import('@smartspectra/node-sdk')`,
      // `require('electron')` and `createRequire(...)('react')` walk past it,
      // and deferring the SDK's load is exactly what someone reading "loads its
      // native runtime at import time" might reach for (KV-129 review). So
      // core/ loads nothing dynamically at all: it has no need to, and a static
      // import is one the rule above can see. Banning the forms outright, rather
      // than listing banned packages a second time, also covers a specifier the
      // rule could never read, like `import(name)`.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message:
            'core/ does not use dynamic import(). Import statically, so the core/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message:
            'core/ does not use require(). Import statically, so the core/ import guard ' +
            'can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='createRequire']",
          message:
            'core/ does not use createRequire(). Import statically, so the core/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: 'TSImportEqualsDeclaration',
          message:
            'core/ does not use `import x = require()`. Import statically, so the core/ ' +
            'import guard can see what is loaded.',
        },
      ],
    },
  },
  {
    /**
     * relay/ is a server, and imports none of the desktop app (KV-39).
     *
     * It runs on a machine the household chose, on Node, with core's source and nothing
     * else installed (`tests/workspaces.test.ts`). Electron, React, the renderer and the
     * SDK are not there to load, and app/ is the other end of the wire: what the two share
     * is `@kinvue/core/sync`, not each other's code. Type-only imports too, for core/'s
     * reason above. `tests/lint-boundary.test.ts` checks every group fires here as well.
     */
    files: ['relay/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['electron', 'electron/*'],
              message:
                'relay/ must not import Electron, including its subpaths: it is a server, ' +
                'and Electron is not installed where it runs.',
            },
            {
              group: ['react', 'react-dom', 'react/*', 'react-dom/*'],
              message:
                'relay/ must not import React or anything named for it: it serves sealed ' +
                'envelopes, and draws nothing.',
            },
            {
              group: ['@renderer', '@renderer/*'],
              message:
                'relay/ must not reach into the renderer. What the relay and the app share ' +
                'lives in @kinvue/core/sync.',
            },
            {
              group: ['@smartspectra/node-sdk', '@smartspectra/node-sdk/*'],
              message:
                'relay/ must not import the SDK: it never sees a capture, and the package ' +
                'loads a native runtime the server does not have.',
            },
            {
              group: ['**/app/**', '../app/**', '../../app/**'],
              message:
                'relay/ must not import from app/, in any spelling. What the relay and the ' +
                'app share lives in @kinvue/core/sync.',
            },
            {
              // By name only, through the boundary `tests/workspaces.test.ts` pins: a
              // relative path walks round it to files core does not export, its tests among
              // them (review of #216).
              group: ['../core', '../core/**', '../../core', '../../core/**'],
              message:
                'relay/ must not import core/ by a relative path. Import it as @kinvue/core, ' +
                'the dependency its package.json declares.',
            },
          ],
        },
      ],
      // core/'s reason, carried over (review of #216): the import rule above sees only
      // static forms, and `await import('electron')` would lint clean here and crash on the
      // household's server. The relay has no need to load anything dynamically.
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message:
            'relay/ does not use dynamic import(). Import statically, so the relay/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message:
            'relay/ does not use require(). Import statically, so the relay/ import guard ' +
            'can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='createRequire']",
          message:
            'relay/ does not use createRequire(). Import statically, so the relay/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: 'TSImportEqualsDeclaration',
          message:
            'relay/ does not use `import x = require()`. Import statically, so the relay/ ' +
            'import guard can see what is loaded.',
        },
      ],
    },
  },
  {
    /**
     * ui/ is drawn by both apps (KV-34, KV-318): the desktop's window and a phone's webview.
     * So it may reach neither app, nor anything only one of them has. React and core/ are
     * what it is made of. Type-only imports too, for core/'s reason above. Its tests run on
     * Node, and are left out. `tests/lint-boundary.test.ts` checks every group fires.
     */
    files: ['ui/**/*.ts', 'ui/**/*.tsx'],
    ignores: ['ui/tests/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['electron', 'electron/*'],
              message: 'ui/ must not import Electron, including its subpaths: a phone draws it too.',
            },
            {
              group: ['@renderer', '@renderer/*'],
              message: 'ui/ must not reach into the renderer. The renderer imports ui/, never the reverse.',
            },
            {
              group: ['@smartspectra/node-sdk', '@smartspectra/node-sdk/*'],
              message: 'ui/ must not import the SDK: it draws a check-in, and never takes one.',
            },
            {
              group: ['**/app/**', '../app/**', '../../app/**'],
              message: 'ui/ must not import from app/, in any spelling: the caregiver’s phone draws it too.',
            },
            {
              group: ['**/relay/**', '../relay/**', '../../relay/**', '@kinvue/relay', '@kinvue/relay/*'],
              message: 'ui/ must not import from relay/: it draws what it is handed, and asks nobody.',
            },
            {
              group: ['**/caregiver/**', '../caregiver/**', '../../caregiver/**', '@kinvue/caregiver', '@kinvue/caregiver/*'],
              message: 'ui/ must not import from caregiver/, in any spelling: the desktop app draws it too.',
            },
            {
              group: ['../core', '../core/**', '../../core', '../../core/**'],
              message:
                'ui/ must not import core/ by a relative path. Import it as @kinvue/core, the ' +
                'dependency its package.json declares.',
            },
            {
              regex: `^(node:.*|(${builtinModules.join('|')})(/.*)?)$`,
              message: 'ui/ must not import a Node module: neither window it is drawn in has one.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message:
            'ui/ does not use dynamic import(). Import statically, so the ui/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message:
            'ui/ does not use require(). Import statically, so the ui/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='createRequire']",
          message:
            'ui/ does not use createRequire(). Import statically, so the ui/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: 'TSImportEqualsDeclaration',
          message:
            'ui/ does not use `import x = require()`. Import statically, so the ui/ import ' +
            'guard can see what is loaded.',
        },
      ],
    },
  },
  {
    /**
     * caregiver/ is an app in a phone's webview (KV-34, KV-315): no Node, no Electron, and
     * neither of the other two ends' code. What it holds the relay and the check-in device
     * to is only worth something while it shares nothing with them but core/. Type-only
     * imports too, for core/'s reason above.
     *
     * What core/ itself reaches is not seen from here: `caregiver/tests/bundle.test.ts`
     * bundles the client as a webview loads it and fails on any Node module, whoever asked
     * for it. Its tests run on Node beside the real other ends, so they are left out. React
     * is not refused, because the screens are written in it. `tests/lint-boundary.test.ts`
     * checks every group fires.
     */
    files: ['caregiver/**/*.ts', 'caregiver/**/*.tsx'],
    ignores: ['caregiver/tests/**', 'caregiver/scripts/**', 'caregiver/dev/vite.config.ts', 'caregiver/shell/vite.config.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['electron', 'electron/*'],
              message:
                'caregiver/ must not import Electron, including its subpaths: it runs in a phone’s webview, ' +
                'which has none.',
            },
            {
              group: ['@renderer', '@renderer/*'],
              message:
                'caregiver/ must not reach into the renderer. What the two apps share lives in ' +
                '@kinvue/core and @kinvue/ui.',
            },
            {
              group: ['@smartspectra/node-sdk', '@smartspectra/node-sdk/*'],
              message:
                'caregiver/ must not import the SDK: it never sees a capture, and the package loads a ' +
                'native runtime no phone has.',
            },
            {
              group: ['**/app/**', '../app/**', '../../app/**'],
              message:
                'caregiver/ must not import from app/, in any spelling: the check-in device is the ' +
                'other end of the wire, and what the two share is @kinvue/core/sync.',
            },
            {
              group: ['**/relay/**', '../relay/**', '../../relay/**', '@kinvue/relay', '@kinvue/relay/*'],
              message:
                'caregiver/ must not import from relay/: the relay is the party its checks are ' +
                'against, and what the two share is @kinvue/core/sync.',
            },
            {
              // The stand-in shell keeps a phone's keys in a browser's localStorage. Its own
              // entry page is the one thing that loads it.
              group: ['**/dev/**', './dev/*', '../dev/*'],
              message:
                'caregiver/ must not import from dev/: that shell keeps keys where any page ' +
                'script can read them, for trying the screens on this computer (KV-318).',
            },
            {
              group: ['../core', '../core/**', '../../core', '../../core/**'],
              message:
                'caregiver/ must not import core/ by a relative path. Import it as @kinvue/core, the ' +
                'dependency its package.json declares.',
            },
            {
              // By either spelling: `crypto` is `node:crypto` too (review of #316). Anchored,
              // since an unanchored `events` would also refuse a file of that name here.
              regex: `^(node:.*|(${builtinModules.join('|')})(/.*)?)$`,
              message:
                'caregiver/ must not import a Node module: it runs in a phone’s webview, where there ' +
                'is none. Take it from the web platform, or through the shell (#179).',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression',
          message:
            'caregiver/ does not use dynamic import(). Import statically, so the caregiver/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='require']",
          message:
            'caregiver/ does not use require(). Import statically, so the caregiver/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: "CallExpression[callee.name='createRequire']",
          message:
            'caregiver/ does not use createRequire(). Import statically, so the caregiver/ import ' +
            'guard can see what is loaded.',
        },
        {
          selector: 'TSImportEqualsDeclaration',
          message:
            'caregiver/ does not use `import x = require()`. Import statically, so the caregiver/ import ' +
            'guard can see what is loaded.',
        },
      ],
    },
  },
  {
    /**
     * The preload and the renderer never import from `app/main` (review of
     * #187), type-only imports included, for the reason core/'s are banned
     * above: `import type` is erased today, and the next value import is a
     * one-word change that pulls `node:fs`, Electron's main process or the SDK
     * into the sandboxed bridge or the page. A type both sides need lives in
     * `app/shared/`, as `Protection` and `CaptureReply` do.
     * `tests/lint-bridge.test.ts` checks it fires.
     */
    files: ['app/preload/**/*.ts', 'app/renderer/**/*.ts', 'app/renderer/**/*.tsx'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              // A directory's pattern covers everything under it: `../main`
              // refuses `../main/cipher` too. One per depth the files sit at.
              group: ['../main', '../../main', '../../../main', '**/app/main'],
              message:
                'The preload and the renderer must not import from app/main, types included. ' +
                'Put what both sides need in app/shared/.',
            },
          ],
        },
      ],
    },
  },
  {
    /**
     * The main process answers only Kinvue's own page, and its renderer stays
     * sandboxed (KV-29).
     *
     * Every IPC handler goes through `handle()` in `app/main/index.ts`, which
     * checks the sender before anything runs. It was first held by a text
     * search over that one file, which `ipcMain.handleOnce` and `ipcMain.once`
     * walked past, which any sibling module escaped — and this repo splits main
     * into siblings on purpose — and which a comment saying `sandbox: true`
     * satisfied while the code said otherwise (review of #169). This reads the
     * code, not its characters, across all of `app/main/`.
     *
     * So: no use of `ipcMain` but the one inside `handle()`, which is disabled
     * there with its reason; no way round the name; and the window's security
     * options only as literals, never a value computed at runtime.
     * `tests/lint-main.test.ts` checks every selector still fires.
     */
    files: ['app/main/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "MemberExpression[object.name='ipcMain']",
          message:
            'app/main registers IPC only through handle() in app/main/index.ts, which ' +
            "answers only Kinvue's own page. ipcMain.handle, handleOnce, on and once all " +
            'skip that check.',
        },
        {
          selector: "MemberExpression[property.name='ipcMain']",
          message:
            'app/main reaches ipcMain only by its own name, so the IPC guard can see every ' +
            'use. Register handlers through handle() in app/main/index.ts.',
        },
        {
          selector: "ImportSpecifier[imported.name='ipcMain'][local.name!='ipcMain']",
          message:
            'app/main does not rename ipcMain on import, so the IPC guard can see every use. ' +
            'Register handlers through handle() in app/main/index.ts.',
        },
        {
          // Electron's checklist item 15 (review of #193): `openExternal` hands
          // its argument to the operating system, which runs whatever is
          // registered for it. One helper holds a fixed list of addresses.
          selector: "MemberExpression[property.name='openExternal']",
          message:
            'app/main opens a link outside the app only through openLink() in ' +
            'app/main/links.ts, which takes a name from its fixed list, never an address ' +
            'from the page (checklist item 15).',
        },
        {
          selector: "ImportSpecifier[imported.name='shell']",
          message:
            'app/main imports shell only in app/main/links.ts, so every link out passes ' +
            'its fixed list (checklist item 15).',
        },
        {
          selector: "Property[key.name='sandbox'][value.value!=true]",
          message:
            'The renderer is sandboxed: sandbox is the literal true, never false or a value ' +
            'computed at runtime (KV-29).',
        },
        {
          selector: "Property[key.name='contextIsolation'][value.value!=true]",
          message:
            'contextIsolation is the literal true, never false or a value computed at ' +
            'runtime (KV-29).',
        },
        {
          selector: "Property[key.name='nodeIntegration'][value.value!=false]",
          message:
            'nodeIntegration is the literal false, never true or a value computed at ' +
            'runtime (KV-29).',
        },
        {
          selector: "Property[key.name='webSecurity'][value.value!=true]",
          message:
            'webSecurity stays on: if it is set at all, it is the literal true (KV-29).',
        },
      ],
    },
  },
  {
    /**
     * The test vectors stay in the tests (review of #277).
     *
     * `core/sync/vectors.ts` holds private keys that are published, so a check-in signed
     * with them can be forged by anyone. Core exports it, because the tests of four
     * workspaces import it by package name, so nothing but this keeps a fallback in #40
     * from importing `DEVICE.signSeed`: it would typecheck, build and pass.
     *
     * A rule of its own rather than one more `no-restricted-imports` pattern: a later
     * block's options for a rule replace an earlier block's, and the core/ and relay/
     * guards above cover their own tests, which import the vectors as they should.
     * `tests/lint-boundary.test.ts` checks it fires.
     */
    files: ['**/*.ts', '**/*.mts', '**/*.tsx'],
    ignores: ['**/tests/**'],
    plugins: { kinvue: { rules: { 'test-vectors': testVectors } } },
    rules: { 'kinvue/test-vectors': 'error' },
  },
)
