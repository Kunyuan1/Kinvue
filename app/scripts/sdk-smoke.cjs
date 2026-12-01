// Run by Electron itself, as its main process (KV-127):
//
//   npx electron scripts/sdk-smoke.cjs        (from app/; CI adds --no-sandbox, under xvfb-run)
//
// Loads the SmartSpectra SDK the way the app's main bundle does at startup —
// statically, so koffi loads the native runtime as the import runs — and exits
// 0 if it loaded and 1 if it did not. It proves the runtime loads under this
// Electron's Node; it is not a capture. There is no camera and no key in CI,
// and a capture calls into the runtime where this only loads it (README, the
// two levels of an Electron bump).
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

let sdk
try {
  sdk = require('@smartspectra/node-sdk')
} catch (e) {
  console.error('The SmartSpectra SDK did not load under this Electron:')
  console.error(e)
  app.exit(1)
}

if (sdk !== undefined) {
  if (typeof sdk.SmartSpectraSDK !== 'function') {
    console.error('The SDK loaded, but exports no SmartSpectraSDK: its shape has changed.')
    app.exit(1)
  } else {
    console.log('The SmartSpectra SDK and its native runtime loaded.')
    app.whenReady().then(
      () => app.exit(0),
      (e) => {
        console.error(e)
        app.exit(1)
      },
    )
  }
}
