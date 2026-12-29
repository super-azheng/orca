// Throwaway check; never merged.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { expect, test, type Page } from '@stablyai/playwright-test'
import {
  attachRepoAndOpenTerminal,
  createRestartSession
} from '../desktop/electron-fixtures/orca-restart'
import { waitForActiveWorktree, waitForSessionReady } from '../desktop/renderer-probes/store'
import { createSeededTestRepo } from '../workspaces/repository-fixtures/seeded-test-repo'
import { cleanupTestRepository } from '../global-teardown'

const root = mkdtempSync(path.join(os.tmpdir(), 'orca-oc-ci-'))
const debugLog = path.join(root, 'debug.jsonl')
let debugMark = 0
const debug = (): void => {
  const lines = existsSync(debugLog) ? readFileSync(debugLog, 'utf8').trim().split('\n') : []
  for (const line of lines.slice(debugMark)) {
    console.log('   dbg', line.slice(0, 700))
  }
  debugMark = lines.length
}
const log = path.join(root, 'launches.jsonl')
const requests: { model: string; level: string; text: string }[] = []

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', () => {
    if (req.method !== 'POST') {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'thinker', object: 'model' }] }))
      return
    }
    const body = JSON.parse(raw || '{}')
    const last = JSON.stringify(body.messages?.at(-1)?.content ?? body.input?.at?.(-1) ?? '')
    const level = body.reasoning_effort ?? body.reasoning?.effort ?? 'none sent'
    requests.push({ model: body.model, level, text: last.slice(0, 200) })
    console.log(`   request model=${body.model} level=${level} text=${last.slice(0, 120)}`)
    res.setHeader('content-type', 'text/event-stream')
    const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model }
    const delta = (d: object, finish: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`
    res.write(delta({ role: 'assistant', content: `RAN level=${level}` }, null))
    res.write(delta({}, 'stop'))
    res.end('data: [DONE]\n\n')
  })
})

/** Records each start, then runs the real CLI with the stand-in provider's config. */
function wrapper(name: string, real: string, config: object): string {
  const dir = path.join(root, `bin-${name}`)
  const xdg = path.join(root, `xdg-${name}`)
  mkdirSync(path.join(xdg, 'config', 'opencode'), { recursive: true })
  writeFileSync(path.join(xdg, 'config', 'opencode', 'opencode.json'), JSON.stringify(config))
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'opencode')
  const note = `const fs=require('fs');let c={};try{c=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT||'{}')}catch{};fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({cli:${JSON.stringify(name)},argv:process.argv.slice(1),model:c.model,agents:c.agents,leaked:process.env.ORCA_OPENCODE_STARTUP_EFFORT})+'\\n')`
  writeFileSync(
    file,
    `#!/bin/sh
ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(process.execPath)} -e ${JSON.stringify(note).replaceAll('$', '\\$').replaceAll('`', '\\`')} -- "$@"
export XDG_CONFIG_HOME=${xdg}/config XDG_DATA_HOME=${xdg}/data XDG_STATE_HOME=${xdg}/state XDG_CACHE_HOME=${xdg}/cache STUB_KEY=x
exec ${JSON.stringify(real)} "$@"
`
  )
  chmodSync(file, 0o755)
  return file
}

/** The real Codex with a made-up key: it can list its models, and nothing here sends a prompt. */
function codexWrapper(real: string): string {
  const dir = path.join(root, 'bin-codex')
  const codexHome = path.join(root, 'codex-home')
  mkdirSync(dir, { recursive: true })
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(path.join(codexHome, 'config.toml'), 'model_reasoning_effort = "high"\n')
  writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-made-up' }))
  const file = path.join(dir, 'codex')
  writeFileSync(
    file,
    `#!/bin/sh\nexport CODEX_HOME=${JSON.stringify(codexHome)}\nexec ${JSON.stringify(real)} "$@"\n`
  )
  chmodSync(file, 0o755)
  return file
}
function claudeWrapper(): string {
  const dir = path.join(root, 'bin-claude')
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'claude')
  const stub = path.join(process.cwd(), 'tests/e2e/fixtures/ultracode-claude-stub.cjs')
  writeFileSync(
    file,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(stub)} ${JSON.stringify(path.join(root, 'claude.jsonl'))} 2.1.358 "$@"\n`
  )
  chmodSync(file, 0o755)
  return file
}
let mark = 0
const launches = (): Record<string, unknown>[] => {
  const lines = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  const fresh = lines.slice(mark)
  mark = lines.length
  return fresh.map((line) => JSON.parse(line))
}
const failures: string[] = []
function check(name: string, actual: unknown, expected: unknown): void {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  console.log(
    `${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` | got ${JSON.stringify(actual)} | want ${JSON.stringify(expected)}`}`
  )
  if (!ok) {
    failures.push(name)
  }
}
const sh = (command: string, env: Record<string, string> = {}) =>
  execFileSync('bash', ['-lc', command], {
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 240_000
  })

// oxlint-disable-next-line eslint/no-empty-pattern -- the app is launched by hand here
test('OpenCode starts at the picked level', async ({}, testInfo) => {
  test.setTimeout(1_500_000)
  const shotDir = testInfo.outputDir
  mkdirSync(shotDir, { recursive: true })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`

  const home2 = path.join(root, 'home2')
  mkdirSync(home2, { recursive: true })
  sh('curl -fsSL https://opencode.ai/install | bash -s -- --version 2.6.7 --no-modify-path', {
    HOME: home2
  })
  const real2 = path.join(home2, '.opencode/bin/opencode')
  const home1 = path.join(root, 'home1')
  mkdirSync(home1, { recursive: true })
  sh(
    `cd ${home1} && npm init -y >/dev/null && npm i --no-audit --no-fund opencode-ai@1.19.6 2>&1 | tail -3`
  )
  const real1 = path.join(home1, 'node_modules/.bin/opencode')

  const two = wrapper('2', real2, {
    model: 'stub/plain',
    providers: {
      stub: {
        name: 'Stub',
        env: ['STUB_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL, apiKey: 'x' },
        models: {
          thinker: {
            name: 'Thinker',
            capabilities: { reasoning: { supported: true, effort: ['low', 'medium', 'high'] } },
            variants: [{ id: 'deep', settings: { reasoningEffort: 'high' } }]
          },
          plain: { name: 'Plain' }
        }
      }
    }
  })
  const one = wrapper('1', real1, {
    provider: {
      stub: {
        name: 'Stub',
        npm: '@ai-sdk/openai-compatible',
        options: { baseURL, apiKey: 'x' },
        models: { thinker: { name: 'Thinker', reasoning: true } }
      }
    }
  })
  console.log('versions', sh(`${two} --version`).trim(), '|', sh(`${one} --version`).trim())
  console.log('1.x lists', sh(`${one} models stub --verbose 2>&1 | head -60`).slice(0, 1800))
  launches()

  const repo = createSeededTestRepo({ publishPath: false })
  const newSession = () =>
    createRestartSession(testInfo, {
      PATH: `${path.join(root, 'bin-claude')}${path.delimiter}${path.join(root, 'bin-codex')}${path.delimiter}${path.dirname(two)}${path.delimiter}${process.env.PATH ?? ''}`,
      OC_DEBUG_LOG: debugLog
    })
  let session = newSession()
  let app: Awaited<ReturnType<typeof session.launch>>['app'] | undefined
  let page!: Page
  let n = 0
  const shot = (name: string) =>
    page
      .screenshot({ path: path.join(shotDir, `${String(++n).padStart(2, '0')}-${name}.png`) })
      .catch(() => {})
  const wait = (ms: number) => page.waitForTimeout(ms)
  const spares: string[] = []
  const part = async (name: string, run: () => Promise<void>): Promise<void> => {
    console.log(`\n### ${name}`)
    try {
      await run()
    } catch (error) {
      failures.push(name)
      console.log(`FAIL ${name} threw: ${String(error).split('\n').slice(0, 6).join(' / ')}`)
      await shot(`threw-${name.replace(/\W+/g, '-').slice(0, 40)}`)
      await close().catch(() => {})
    }
    for (const line of launches()) {
      console.log('   start', JSON.stringify(line))
    }
    debug()
  }
  const settings = (value: unknown) =>
    page.evaluate(async (v) => {
      await window.__store!.getState().updateSettings(v as never)
    }, value)
  const box = () => page.locator('[data-start-page-box]')
  const trigger = () => page.locator('[data-start-page-box] [data-agent-launch-picker-trigger]')
  const menu = () => page.locator('[role=menu]')
  const card = () => page.locator('[data-agent-model-setup-card]')
  const row = (name: RegExp) => menu().locator('[cmdk-item]', { hasText: name }).first()
  const slider = () => card().locator('[role=slider]').first()
  const level = async () =>
    (await slider().count()) ? await slider().getAttribute('aria-valuetext') : 'no level'
  const pill = async () => (await trigger().innerText()).replace(/\s+/g, ' ').trim()
  const openIn = async (terminal: boolean) => {
    const both = card().getByRole('switch', { name: 'Open in terminal' })
    if (await both.count()) {
      if (((await both.getAttribute('aria-checked')) === 'true') !== terminal) {
        await both.click()
      }
    } else {
      await card()
        .getByText(terminal ? 'Terminal' : 'Chat', { exact: true })
        .click()
    }
    await wait(800)
  }
  const openStart = async () => {
    await page
      .getByRole('button', { name: /^New( |$)/ })
      .first()
      .click({ force: true })
    await expect(trigger()).toBeVisible({ timeout: 30_000 })
    await wait(1500)
  }
  const pick = async (model: RegExp, wanted: string | null, terminal: boolean) => {
    await trigger().click({ force: true })
    await expect(menu()).toBeVisible({ timeout: 30_000 })
    await menu().getByPlaceholder('Search models').fill(model.source)
    await expect(row(model)).toBeVisible({ timeout: 60_000 })
    await row(model).click()
    await wait(900)
    await openIn(terminal)
    if (wanted && (await slider().count())) {
      await slider().focus()
      await page.keyboard.press('Home')
      for (let i = 0; i < 8 && (await level()) !== wanted; i += 1) {
        await page.keyboard.press('ArrowRight')
        await wait(250)
      }
    }
    await wait(900)
    const side = await card().locator('[data-surface][data-state=on]').getAttribute('data-surface')
    check('Open in matches', side, terminal ? 'terminal' : 'chat')
    return { level: await level(), pill: await pill() }
  }
  // The first Escape clears the search.
  const close = async () => {
    for (let i = 0; i < 4 && (await menu().count()); i += 1) {
      await page.keyboard.press('Escape')
      await wait(700)
    }
    await expect.poll(() => menu().count(), { timeout: 5000 }).toBe(0)
  }
  /** The place chip decides whether this starts in the workspace that exists or a new one. */
  const place = async (existing: boolean) => {
    const chip = page.getByRole('button', { name: /^Where: / })
    if (/New workspace/.test((await chip.getAttribute('aria-label')) ?? '') === existing) {
      await chip.click()
      await wait(900)
      const items = page.locator('[data-radix-popper-content-wrapper] [cmdk-item]')
      console.log('   places', JSON.stringify(await items.allInnerTexts()))
      await items
        .filter({ hasText: existing ? 'Main checkout' : 'New workspace' })
        .first()
        .click()
      await wait(900)
      await shot('place')
    }
    console.log('   place', await chip.getAttribute('aria-label'))
  }
  const send = async (text: string) => {
    await page.locator('[data-start-page-box] .ProseMirror').click()
    await page.keyboard.type(text)
    await wait(300)
    await page.locator('[data-start-page-box]').getByRole('button').last().click()
  }
  const answered = async (text: string) => {
    await expect
      .poll(() => requests.some((r) => r.text.includes(text)), { timeout: 90_000 })
      .toBe(true)
      .catch(() => {})
    const hit = requests.findLast((r) => r.text.includes(text))
    return hit ? `${hit.model} ${hit.level}` : 'no request'
  }

  try {
    let repoNow = repo
    const freshApp = async () => {
      if (app) {
        await session.dispose(app)
        app = undefined
        session = newSession()
        repoNow = createSeededTestRepo({ publishPath: false })
        spares.push(repoNow)
      }
      const launched = await session.launch()
      app = launched.app
      page = launched.page
      await waitForSessionReady(page)
      await attachRepoAndOpenTerminal(page, repoNow)
      await waitForActiveWorktree(page)
    }
    const claude = claudeWrapper()
    sh(
      `mkdir -p ${root}/cx && cd ${root}/cx && npm init -y >/dev/null && npm i --no-audit --no-fund @openai/codex 2>&1 | tail -2`
    )
    const codex = codexWrapper(path.join(root, 'cx/node_modules/.bin/codex'))
    console.log('   codex', sh(`${codex} --version`).trim())
    /** Every text the button shows while nobody touches it. */
    const watch = async (ms = 9000): Promise<string> => {
      const seen: string[] = []
      const began = Date.now()
      while (Date.now() - began < ms) {
        const text = (await trigger().count()) ? (await pill()) || '(icon only)' : '(no button)'
        if (seen.at(-1)?.split(' @')[0] !== text) {
          seen.push(`${text} @${Date.now() - began}ms`)
        }
        await wait(100)
      }
      return seen.join('  ->  ')
    }
    const ticked = async () => {
      await trigger().click({ force: true })
      await expect(menu()).toBeVisible({ timeout: 30_000 })
      await wait(2500)
      const rows = await menu().locator('[cmdk-item][data-current=true]').allInnerTexts()
      const state = {
        ticked: rows.map((row) => row.replace(/\s+/g, ' ')),
        level: await level(),
        opensIn: await card()
          .locator('[data-surface][data-state=on]')
          .getAttribute('data-surface', { timeout: 2000 })
          .catch(() => 'one place only')
      }
      return state
    }
    const ticked2 = async () => ({
      name: (
        await menu().locator('[cmdk-item][data-current=true] span').first().innerText()
      ).trim(),
      level: (await level()) ?? 'no level',
      opensIn: await card()
        .locator('[data-surface][data-state=on]')
        .getAttribute('data-surface', { timeout: 2000 })
        .catch(() => '')
    })
    const look = async (name: string) => {
      console.log(`   BUTTON ${name}: ${await watch()}`)
      await shot(`${name}-closed`)
      console.log(`   MENU   ${name}: ${JSON.stringify(await ticked())}`)
      await shot(`${name}-open`)
      const open = await ticked2()
      await close()
      const after = await pill()
      console.log(`   AFTER  ${name}: ${after}`)
      const want = [open.name, open.level, open.opensIn === 'terminal' ? 'Terminal' : '']
      check(`${name} button names the ticked row`, after.includes(open.name), true)
      check(
        `${name} button shows the card's level`,
        ['Default', 'no level'].includes(open.level) ||
          new RegExp(`\\b${open.level.slice(0, 3)}`, 'i').test(after),
        true
      )
      void want
    }
    const setup = async (agent: 'claude' | 'opencode' | 'codex', chat: boolean, saved?: object) => {
      await freshApp()
      await settings({
        experimentalUnifiedSidebar: true,
        claudeCodeThemeSyncOffer: 'settled',
        defaultTuiAgent: agent,
        nativeChatProviders: { claude: chat, codex: chat, opencode: chat },
        agentCmdOverrides: { opencode: two, claude, codex },
        agentLaunchChoices: saved ? { [agent]: saved } : {}
      })
      await wait(4000)
      await openStart()
    }
    const saved = {
      claude: { model: 'opus', options: { effort: 'high' } },
      opencode: { model: 'stub/thinker', options: { effort: 'high' } },
      codex: undefined
    }
    for (const agent of ['codex', 'claude', 'opencode'] as const) {
      for (const chat of [true, false]) {
        const where = chat ? 'chat' : 'terminal'
        await part(`${agent} ${where}, nothing saved or picked`, async () => {
          await setup(agent, chat)
          await look(`${agent}-${where}-fresh`)
          // The same page with only "Open in" changed.
          await trigger().click({ force: true })
          await wait(1500)
          const other = card().locator('[data-surface][data-state=off]')
          if (await other.count()) {
            await other.click()
            await wait(1200)
            console.log(
              `   SWITCH ${agent}-${where}: ${await pill()} | ${JSON.stringify({ level: await level() })}`
            )
            await shot(`${agent}-${where}-switched`)
          }
          await close()
        })
        await part(`${agent} ${where}, default model saved in Settings`, async () => {
          if (!saved[agent]) {
            return
          }
          await setup(agent, chat, saved[agent])
          await look(`${agent}-${where}-saved`)
        })
        await part(`${agent} ${where}, picked by hand, then a new page`, async () => {
          await setup(agent, chat)
          const model = agent === 'claude' ? /Sonnet/ : agent === 'codex' ? /GPT/ : /Thinker/
          await trigger().click({ force: true })
          await menu().getByPlaceholder('Search models').fill(model.source)
          await row(model).click()
          await wait(1000)
          await close()
          console.log(`   PICKED ${agent}-${where}: ${await pill()}`)
          await shot(`${agent}-${where}-picked`)
          await openStart()
          console.log(`   AGAIN  ${agent}-${where}: ${await watch(4000)}`)
          await shot(`${agent}-${where}-again`)
        })
      }
    }
  } finally {
    await session.dispose(app)
    server.close()
    cleanupTestRepository(repo)
    for (const spare of spares) {
      cleanupTestRepository(spare)
    }
  }
  console.log(`\nRESULT ${failures.length ? `FAILED: ${failures.join('; ')}` : 'ALL PASS'}`)
  // Fails on purpose so the screenshots are uploaded.
  throw new Error(`collected ${n} screenshots; failures: ${failures.length}`)
})
