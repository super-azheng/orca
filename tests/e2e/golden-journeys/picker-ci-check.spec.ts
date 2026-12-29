// Throwaway check; never merged. Starts the real OpenCode alone, many times, and records the model it runs.
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from '@stablyai/playwright-test'

const root = mkdtempSync(path.join(os.tmpdir(), 'orca-oc-diag-'))
const requests: { at: number; model: string; level: string; text: string }[] = []
const server = createServer((req, res) => {
  let raw = ''
  req.on('data', (chunk) => (raw += chunk))
  req.on('end', () => {
    const body = JSON.parse(raw || '{}')
    const text = JSON.stringify(body.messages?.at(-1)?.content ?? '')
    requests.push({ at: Date.now(), model: body.model, level: body.reasoning_effort ?? 'none', text })
    res.setHeader('content-type', 'text/event-stream')
    const base = { id: 'x', object: 'chat.completion.chunk', created: 1, model: body.model }
    const delta = (d: object, finish: string | null) =>
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`
    res.write(delta({ role: 'assistant', content: 'ok' }, null))
    res.write(delta({}, 'stop'))
    res.end('data: [DONE]\n\n')
  })
})
// Everything but OpenCode's own hosted service may go out.
const refused: string[] = []
const passed: string[] = []
let catalogOpen = false
const proxy = createServer()
proxy.on('connect', (req, socket, head) => {
  const [host, port] = (req.url ?? '').split(':')
  // Killed CLIs reset their connections.
  socket.on('error', () => {})
  // Only the public model list may pass, and only when a case asks; no prompt can leave.
  if (/opencode\.ai$/.test(host) && !(catalogOpen && host === 'models.opencode.ai')) {
    refused.push(host)
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  passed.push(host)
  const out = connect(Number(port) || 443, host, () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    out.write(head)
    out.pipe(socket)
    socket.pipe(out)
  })
  out.on('error', () => socket.destroy())
  socket.on('error', () => out.destroy())
})
proxy.on('clientError', (_error, socket) => socket.destroy())
server.on('clientError', (_error, socket) => socket.destroy())
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// oxlint-disable-next-line eslint/no-empty-pattern -- no app here
test('which model OpenCode really starts on', async ({}) => {
  test.setTimeout(1_700_000)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  const via = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`
  const home = path.join(root, 'home')
  mkdirSync(home, { recursive: true })
  execFileSync('bash', ['-lc', 'curl -fsSL https://opencode.ai/install | bash -s -- --version 2.6.7 --no-modify-path'], {
    env: { ...process.env, HOME: home },
    timeout: 240_000
  })
  const real = path.join(home, '.opencode/bin/opencode')
  const config = {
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
      },
      openai: { settings: { baseURL }, package: '@opencode/ai/providers/openai-compatible' }
    }
  }
  const lane = (name: string) => {
    const xdg = path.join(root, name)
    const cwd = path.join(root, `repo-${name}`)
    mkdirSync(path.join(xdg, 'config/opencode'), { recursive: true })
    mkdirSync(cwd, { recursive: true })
    execFileSync('git', ['init', '-q', cwd])
    writeFileSync(path.join(xdg, 'config/opencode/opencode.json'), JSON.stringify(config))
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      TERM: 'xterm-256color',
      STUB_KEY: 'x',
      OPENAI_API_KEY: 'x',
      XDG_CONFIG_HOME: `${xdg}/config`,
      XDG_DATA_HOME: `${xdg}/data`,
      XDG_STATE_HOME: `${xdg}/state`,
      XDG_CACHE_HOME: `${xdg}/cache`,
      HTTPS_PROXY: via,
      HTTP_PROXY: via,
      NO_PROXY: '127.0.0.1,localhost',
      OPENCODE_DISABLE_AUTOUPDATE: 'true'
    }
    return { cwd, env }
  }

  {
    const { cwd, env } = lane('list')
    const child = spawn(real, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd,
      env: { ...env, OPENCODE_SERVER_USERNAME: 'opencode', OPENCODE_SERVER_PASSWORD: 'pw' }
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    let address = ''
    for (let i = 0; i < 200 && !address; i += 1) {
      address = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? ''
      await wait(50)
    }
    const began = Date.now()
    let last = ''
    while (Date.now() - began < 12_000 && address) {
      const url = new URL('/api/model', address)
      url.searchParams.set('location[directory]', cwd)
      const reply = await fetch(url, {
        headers: { Authorization: `Basic ${Buffer.from('opencode:pw').toString('base64')}` }
      })
        .then((r) => r.json())
        .catch((e) => ({ error: String(e) }))
      const rows = (reply.data ?? []).filter((m: { providerID?: string }) => m.providerID === 'stub' || m.providerID === 'openai')
      const seen = JSON.stringify({
        total: reply.data?.length,
        openai: rows.filter((m: { providerID?: string }) => m.providerID === 'openai').length,
        stub: rows.slice(0, 4).map((m: { id: string; variants?: { id: string }[]; capabilities?: { reasoning?: unknown } }) => [
          m.id,
          m.variants?.map((v) => v.id),
          m.capabilities?.reasoning
        ]),
        error: reply.error
      })
      if (seen !== last) {
        console.log(`   models after ${Date.now() - began}ms ${seen.slice(0, 900)}`)
        last = seen
      }
      await wait(100)
    }
    child.kill('SIGKILL')
  }

  const listing = async (): Promise<string> => {
    const { cwd, env } = lane('pick')
    const out = execFileSync(real, ['models'], { cwd, env, encoding: 'utf8', timeout: 60_000 })
    const ids = out.split('\n').filter((line) => line.startsWith('openai/'))
    console.log('   now openai models', ids.length, ids.slice(0, 6).join(' '))
    return ids[0]?.trim() ?? ''
  }
  const builtIn = await listing().catch((error) => (console.log('   now listing failed', String(error).slice(0, 300)), ''))
  const picks = ['stub/thinker', 'stub/thinker#high', ...(builtIn ? [builtIn, `${builtIn}#high`] : [])]
  const table: Record<string, string[]> = {}
  const cases = [
    { name: 'quiet', open: true, keep: 0, load: false, reps: 6 },
    { name: 'busy', open: true, keep: 0, load: true, reps: 40 }
  ]
  const kill = (pid: number | undefined) => {
    try {
      process.kill(-pid!, 'SIGKILL')
    } catch {}
  }
  for (const one of cases) {
    catalogOpen = one.open
    const { cwd, env } = lane(one.name)
    const burners = one.load
      ? Array.from({ length: os.cpus().length * 2 }, () =>
          spawn('sh', ['-c', 'while :; do :; done'], { detached: true, stdio: 'ignore' })
        )
      : []
    const running: (number | undefined)[] = []
    for (let rep = 0; rep < one.reps; rep += 1) {
      for (const ref of rep % 2 ? picks.toReversed() : picks) {
        const full = ref
        const word = `w${one.name.replace(/\W/g, '')}${rep}${ref.replace(/\W/g, '')}`
        const child = spawn(
          'script',
          ['-qfec', `stty cols 120 rows 40; exec ${real} --standalone --prompt 'say ${word}'`, '/dev/null'],
          {
            cwd,
            detached: true,
            env: {
              ...env,
              OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: full, agents: { build: { model: full } } })
            }
          }
        )
        running.push(child.pid)
        child.on('error', () => {})
        let screen = ''
        child.stdout.on('data', (d) => (screen += d))
        const began = Date.now()
        let got = ''
        while (Date.now() - began < 25_000 && !got) {
          const hit = requests.find((r) => r.text.includes(word) && !r.text.includes('title'))
          const footer = /Build[^\n]{0,60}Big Pickle/.test(screen.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ''))
          got = hit ? `${hit.model}#${hit.level}` : footer ? 'BIG-PICKLE' : ''
          await wait(50)
        }
        const [model, level = 'none'] = ref.slice(ref.indexOf('/') + 1).split('#')
        ;(table[`${one.name} ${ref}`] ??= []).push(
          got === `${model}#${level}` ? `ok ${Date.now() - began}` : `WRONG ${got || 'nothing'}`
        )
        while (running.length > one.keep) {
          kill(running.shift())
        }
        await wait(200)
      }
    }
    for (const pid of running) {
      kill(pid)
    }
    for (const burner of burners) {
      kill(burner.pid)
    }
    for (const ref of picks) {
      const results = table[`${one.name} ${ref}`]
      const wrong = results.filter((result) => result.startsWith('WRONG'))
      console.log(`   now ${`${one.name} ${ref}`.padEnd(40)} wrong ${wrong.length}/${results.length} | ${[...new Set(wrong)].join(' | ')}`)
    }
    // Its own log says why a model was refused.
    const logs = execFileSync('bash', ['-c', `grep -rhiE 'fallback|not found|unavailable|variant|invalid model|model.*(missing|unknown)' ${path.join(root, one.name)}/data/opencode/log ${path.join(root, one.name)}/state/opencode 2>/dev/null | cut -c1-260 | sort | uniq -c | sort -rn | head -12 || true`]).toString()
    console.log(logs.split('\n').map((line) => `   now log ${line}`).join('\n'))
  }
  console.log('   refused passed', JSON.stringify([...new Set(passed)]))
  console.log('   refused hosts', JSON.stringify([...new Set(refused)]), refused.length)
  server.close()
  proxy.close()
  throw new Error('done')
})
