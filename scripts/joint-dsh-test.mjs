#!/usr/bin/env node
// Opt-in real-DSH joint test. Boots the installed DSH 0.4.0-rc.1 `sdk` profile
// under a temporary DSH_HOME with a fixture plugin and a deterministic fake
// LLM adapter, then drives DshSessionDriver + CoreRuntime end to end.
//
//   npm run test:joint
//
// It is intentionally outside `npm test`: it needs a local `dsh` installation
// and boots a real Cordis host, while the core suite stays fully self-contained.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fixturePath = join(repoRoot, 'test/joint/fixtures/dsh-host-fixture.mjs')
const TIMEOUT_MS = 45_000

function fail(message, details) {
  console.error('joint-test: ' + message)
  if (details !== undefined && details !== '') console.error(details)
  process.exitCode = 1
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function findDsh() {
  let bin
  try {
    bin = execFileSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).trim()
  } catch {
    throw new Error('dsh is not on PATH; install @deepseek-ai/dsh 0.4.0-rc.1 or skip this opt-in test')
  }
  if (bin.length === 0) throw new Error('dsh is not on PATH')
  const realBin = realpathSync(bin)
  const dshRoot = resolve(dirname(realBin), '..')
  const llmPath = join(dshRoot, 'node_modules/@deepseek-ai/dsh-llm/lib/index.js')
  if (!existsSync(llmPath)) throw new Error('cannot locate @deepseek-ai/dsh-llm under ' + dshRoot)
  if (!existsSync(fixturePath)) throw new Error('missing joint fixture: ' + fixturePath)
  const version = execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim()
  return { bin, llmPath, version }
}

function runDsh(dsh, options) {
  const args = ['--profile', options.profile]
  if (options.freshProfile === true) args.push('--from-default-profile', options.defaultProfile ?? 'sdk')
  args.push('--patch', options.overlay)
  const child = spawn(dsh.bin, args, {
    cwd: repoRoot,
    env: { ...process.env, DSH_HOME: options.home, ...options.env },
    // Keep stdin open: the sdk profile's JSON-RPC server otherwise shuts the
    // host down as soon as stdin reaches EOF, before the fixture finishes.
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += String(chunk) })
  return new Promise((resolveRun, rejectRun) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectRun(new Error(options.profile + ' timed out after ' + TIMEOUT_MS + 'ms\n' + stderr))
    }, TIMEOUT_MS)
    child.once('error', error => { clearTimeout(timer); rejectRun(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      try { child.stdin?.destroy() } catch { /* already gone */ }
      resolveRun({ code, signal, stderr })
    })
  })
}

function readResult(file, label, stderr) {
  if (!existsSync(file)) throw new Error(label + ' produced no result file\n' + stderr)
  const out = JSON.parse(readFileSync(file, 'utf8'))
  if (out.error !== undefined) throw new Error(label + ' fixture failed: ' + out.error + '\n' + (out.stack ?? ''))
  return out
}

function main() {
  const dsh = findDsh()
  const temp = mkdtempSync(join(tmpdir(), 'dsh-ria-joint-'))
  const home = join(temp, 'home')
  const cwd = join(temp, 'cwd')
  const overlay = join(temp, 'overlay.yml')
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  writeFileSync(overlay, [
    '- insert:',
    '    - id: joint-session-controller',
    "      name: '@deepseek-ai/dsh-api-session-controller'",
    '    - id: joint-fixture',
    '      name: ' + JSON.stringify(fixturePath),
    '',
  ].join('\n'))
  console.log('joint-test: DSH ' + dsh.version + ' · temporary DSH_HOME ' + home)
  return (async () => {
    try {
      const baseEnv = {
        RIA_JOINT_REPO: repoRoot,
        RIA_JOINT_DSH_LLM: dsh.llmPath,
        RIA_JOINT_CWD: cwd,
      }

      // 1. Real host: driver + CoreRuntime through two full turns, with an idle reconcile between them.
      const runtimeOut = join(temp, 'runtime.json')
      const runtimeRun = await runDsh(dsh, {
        profile: 'ria-joint-runtime', freshProfile: true, home, overlay,
        env: { ...baseEnv, RIA_JOINT_ROOT: join(temp, 'runtime-root'), RIA_JOINT_OUT: runtimeOut, RIA_JOINT_MODE: 'runtime' },
      })
      const runtime = readResult(runtimeOut, 'runtime', runtimeRun.stderr)
      assert(runtime.ticket1?.status === 'done', 'T-real-1 should settle done, got ' + JSON.stringify(runtime.ticket1))
      assert(runtime.ticket1?.latestReply === 'fake model reply', 'T-real-1 should carry the fake model reply')
      assert(runtime.ticket2?.status === 'done', 'T-real-2 should settle done after reconcile, got ' + JSON.stringify(runtime.ticket2))
      assert(runtime.ticket2?.latestReply === 'fake model reply', 'T-real-2 should carry the fake model reply')
      assert(runtime.probeAfterTurn?.lastSeq === runtime.observedAfterReconcile, 'idle reconcile should align the cursor to probe.lastSeq')
      assert(runtime.probeFinal?.lastSeq === runtime.lastObservedSeqFinal, 'final cursor should equal probe.lastSeq')
      assert(runtime.probeFinal?.lastSeq === runtime.sessionSeq, 'probe.lastSeq should equal session.seq')
      assert(Array.isArray(runtime.eventSeqs) && runtime.eventSeqs.length > 0, 'driver emitted no sequenced events')
      assert(runtime.eventSeqs.every(seq => typeof seq === 'number' && seq >= 1), 'emitted seqs must be 1-based: ' + JSON.stringify(runtime.eventSeqs))
      assert(runtime.eventSeqs.every((seq, index) => index === 0 || seq > runtime.eventSeqs[index - 1]), 'emitted seqs must increase: ' + JSON.stringify(runtime.eventSeqs))

      // 2. Real host: a persisted cold Session keeps its durable inbox across a host restart.
      const seedOut = join(temp, 'cold-seed.json')
      const seedRun = await runDsh(dsh, {
        profile: 'ria-joint-cold', freshProfile: true, home, overlay,
        env: { ...baseEnv, RIA_JOINT_OUT: seedOut, RIA_JOINT_MODE: 'seed-cold' },
      })
      const seed = readResult(seedOut, 'seed-cold', seedRun.stderr)
      const coldOut = join(temp, 'cold-read.json')
      const coldRun = await runDsh(dsh, {
        profile: 'ria-joint-cold', freshProfile: false, home, overlay,
        env: { ...baseEnv, RIA_JOINT_OUT: coldOut, RIA_JOINT_SEED: seedOut, RIA_JOINT_MODE: 'read-cold' },
      })
      const cold = readResult(coldOut, 'read-cold', coldRun.stderr)
      assert(cold.state?.queue === null, 'real cold state should report no live queue, got ' + JSON.stringify(cold.state?.queue))
      assert(cold.state?.cursor === seed.seq - 1, 'cold state cursor should be session.seq - 1')
      assert(cold.probe?.status === 'busy', 'cold probe should report durable pending input as busy, got ' + JSON.stringify(cold.probe))
      assert(cold.probe?.pendingInputIds?.includes('cold-pending-msg') === true, 'cold probe must recover the durable pending inbox id')
      assert(cold.probe?.lastSeq === seed.seq, 'cold probe lastSeq should equal the last public seq')
      assert(cold.readSessionAfterFast === 0 && cold.stateAfterFast === 0, 'fast cold probe must never call readSession/state')
      assert(cold.readSessionAfterFull === 0 && cold.stateAfterFull === 0, 'full cold probe must use persistence.stat/cache/open without readSession/state')

      // 3. Real host: Step 3 plugin bootstrap (Chat session, AGENTS.md injection, tools, model route, HTTP meta, dispose).
      const bootstrapOut = join(temp, 'bootstrap.json')
      const bootstrapRun = await runDsh(dsh, {
        profile: 'ria-joint-bootstrap', freshProfile: true, defaultProfile: 'sdk-preset', home, overlay,
        env: {
          ...baseEnv,
          RIA_JOINT_MODE: 'bootstrap',
          RIA_JOINT_ROOT: join(temp, 'bootstrap-root'),
          RIA_JOINT_BOOTSTRAP_ROOT: join(temp, 'bootstrap-root'),
          RIA_JOINT_OUT: bootstrapOut,
        },
      })
      const bootstrap = readResult(bootstrapOut, 'bootstrap', bootstrapRun.stderr)
      assert(bootstrap.agentPreset === 'standard', 'Chat session must use the standard preset, got ' + bootstrap.agentPreset)
      assert(bootstrap.createResult?.agentPreset === 'standard', 'sessionController.create must report the standard preset')
      assert(bootstrap.sessionHeader?.agentPreset === 'standard', 'Session header must record the standard preset')
      assert(bootstrap.sandboxMode === 'read-only', 'Chat session must start read-only, got ' + bootstrap.sandboxMode)
      assert(bootstrap.agentsMdContainsMarker === true, 'AGENTS.md must contain the synced memory marker')
      assert(bootstrap.baselineInjected === true, 'Chat pre-step must inject an agent-instructions baseline')
      assert(bootstrap.baselineContainsMarker === true, 'Injected baseline must contain the AGENTS.md marker')
      assert(bootstrap.baselineSourceKind === 'agent-instructions', 'Baseline source kind must be agent-instructions')
      assert(bootstrap.sessionTitle === '阿汐・Ria', 'Initial Chat title must be 阿汐・Ria, got ' + bootstrap.sessionTitle)
      assert(bootstrap.chatTitleFromList === '阿汐・Ria', 'Session list must expose the initial Chat title')
      assert(bootstrap.chatLastPromptAtBeforeHello === null, 'A greeting-only Chat session must report lastPromptAt null')
      assert(bootstrap.inspectorCwd === bootstrap.inspectorRoot, 'Inspector session must run in riaRoot/inspectors')
      assert(bootstrap.inspectorWorkspaceRegistered === true, 'Inspector session must be attached to Ria Inspectors workspace')
      assert(bootstrap.inspectorWorkspaceTitle === 'Ria Inspectors', 'Inspector workspace title must be Ria Inspectors')
      assert(typeof bootstrap.greetingText === 'string' && bootstrap.greetingText.includes('阿汐'), 'The lock turn must carry an assistant greeting')
      assert(bootstrap.greetingStepStarted === true, 'The greeting must live in a real assistant step')
      assert(bootstrap.greetingTurnEnded === true, 'The greeting turn must complete')
      assert(bootstrap.lockMessageVisible === false, 'The internal lock message must never become a visible user message')
      assert(bootstrap.webUuidMessageCaptured === true, 'A real Web message with a host UUID rpcId must enter RecentUserBuffer as human')
      assert(bootstrap.readSessionValidated === true, 'Chat session log must pass DSH v4 validateSessionLog: ' + String(bootstrap.readSessionError))
      assert(bootstrap.projectionsOk === true, 'sessionController.projections must succeed on Chat session: ' + String(bootstrap.projectionsError))
      assert(bootstrap.toolPipelineLosslessOk === true, 'Chat tool execution through real DSH tool pipeline must pass lossless JSON validation: ' + String(bootstrap.toolPipelineError))
      assert(Array.isArray(bootstrap.mountedTools) && bootstrap.mountedTools.length === 11, 'Expected 11 mounted Chat tools, got ' + JSON.stringify(bootstrap.mountedTools))
      assert(bootstrap.modelRoute?.provider === 'fake' && bootstrap.modelRoute?.model === 'fake-model', 'resolveChatModelRoute must read the live Chat model: ' + JSON.stringify(bootstrap.modelRoute))
      assert(bootstrap.metaStatus === 200, 'GET /plugins/dsh-ria/api/meta must return 200, got ' + bootstrap.metaStatus)
      assert(bootstrap.metaBody?.chatSessionId === bootstrap.chatSessionId, 'meta must report the Chat session id')
      assert(bootstrap.toolsRemovedAfterDispose === true, 'dispose must remove Chat tools from the agent scope')
      assert(bootstrap.chatImageToolVisible === true, 'Chat must retain the inherited read_image tool')
      assert(
        Array.isArray(bootstrap.chatRemovedReadToolsVisible) && bootstrap.chatRemovedReadToolsVisible.length === 0,
        'Chat must not expose inherited read/glob/grep tools, got ' + JSON.stringify(bootstrap.chatRemovedReadToolsVisible),
      )
      assert(
        Array.isArray(bootstrap.chatBlockedToolsVisible) && bootstrap.chatBlockedToolsVisible.length === 0,
        'Chat inherited restriction must hide write/execution/scheduling/subagent tools, got ' + JSON.stringify(bootstrap.chatBlockedToolsVisible),
      )

      console.log('joint-test: real DSH host end-to-end passed')
      console.log('  runtime: T-real-1 done → reconcile cursor ' + runtime.observedAfterReconcile + ' → T-real-2 done; final seq ' + runtime.probeFinal?.lastSeq)
      console.log('  cold: pending inbox recovered (' + cold.probe.pendingInputIds.join(',') + '), cursor ' + cold.state.cursor + ', lastSeq ' + cold.probe.lastSeq)
      console.log('  bootstrap: standard + read-only Chat, AGENTS.md baseline injected, 11 tools, live model route, HTTP meta 200, clean dispose')
      process.exitCode = 0
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    } finally {
      if (process.env.RIA_JOINT_KEEP === '1') console.error('joint-test: kept temporary directory ' + temp)
      else { try { rmSync(temp, { recursive: true, force: true }) } catch { /* ignore */ } }
    }
  })()
}

main().catch(error => { fail(error instanceof Error ? error.message : String(error)) })
