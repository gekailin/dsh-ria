#!/usr/bin/env node
// Compile lib/*.ts to dist/*.js, then copy the hand-written browser client.
//
// The host loads the published package from node_modules, where Node's type
// stripping is disabled (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING), so the
// plugin must ship JavaScript even though its sources are TypeScript.

import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
if (!existsSync(tsc)) {
  console.error('build: typescript is not installed; run npm install')
  process.exit(1)
}

rmSync(join(root, 'dist'), { recursive: true, force: true })
execFileSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json')], { cwd: root, stdio: 'inherit' })

mkdirSync(join(root, 'dist'), { recursive: true })
if (existsSync(join(root, 'lib', 'client.js'))) {
  copyFileSync(join(root, 'lib', 'client.js'), join(root, 'dist', 'client.js'))
}
console.error('build: dist ready')
