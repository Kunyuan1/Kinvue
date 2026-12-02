// Run by Electron itself, as its main process (KV-127):
//
//   npx --no electron scripts/sdk-smoke.cjs        (from app/; CI adds --no-sandbox, under xvfb-run)
//
// Loads the SmartSpectra SDK the way the app's main bundle does at startup —
// statically, both entries `app/main/vitals.ts` imports, so koffi loads the
// native runtime as the import runs — and exits 0 if it loaded and 1 if it did
// not. It proves the runtime loads under this Electron's Node; it is not a
// capture. There is no camera and no key in CI, and a capture calls into the
// runtime where this only loads it (README, the two levels of an Electron bump).
//
// Every failure exits rather than throws: an uncaught error in Electron's main
// process opens a dialog, which under xvfb nobody closes, and the job would
// hang until it timed out instead of failing.
'use strict'

const { app } = require('electron')

console.log(
  `Electron ${process.versions.electron}, Node ${process.versions.node}, ` +
    `Chromium ${process.versions.chrome}, on ${process.platform}-${process.arch}`,
)

/** Says why, and exits 1. Every later step checks `failed` rather than carrying on. */
let failed = false
function fail(...why) {
  for (const line of why) console.error(line)
  failed = true
  app.exit(1)
}

// The binary that booted must be the one the lockfile pins: a green run on any
// other Electron proves nothing about this PR's (review of #266). `npx --no`
// refuses to fetch one, and this catches whatever else could put another here.
const pinned = require('electron/package.json').version
if (process.versions.electron !== pinned) {
  fail(`Booted Electron ${process.versions.electron}, but the installed package is ${pinned}.`)
}

let sdk, messages
if (!failed) {
  try {
    sdk = require('@smartspectra/node-sdk')
    messages = require('@smartspectra/node-sdk/messages')
  } catch (e) {
    fail('The SmartSpectra SDK did not load under this Electron:', e)
  }
}

if (!failed && typeof sdk.SmartSpectraSDK !== 'function') {
  fail('The SDK loaded, but exports no SmartSpectraSDK: its shape has changed.')
}
if (!failed && typeof messages.decodeMetrics !== 'function') {
  fail('The SDK loaded, but its /messages entry exports no decodeMetrics: its shape has changed.')
}

if (!failed) {
  console.log('The SmartSpectra SDK, its /messages entry and its native runtime loaded.')
  app.whenReady().then(
    () => app.exit(0),
    (e) => fail(e),
  )
}
