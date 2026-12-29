// Throwaway: answers as Claude Code was measured to for effort and Ultracode, and says what each turn ran at.
const { randomUUID } = require('node:crypto')
const fs = require('node:fs')
const [log, version, ...args] = process.argv.slice(2)
const note = (entry) =>
  fs.appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...entry })}\n`)
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${version} (Claude Code)\n`)
  process.exit(0)
}
const arg = (name) => {
  const joined = args.find((a) => a.startsWith(`${name}=`))
  return joined
    ? joined.slice(name.length + 1)
    : args.includes(name)
      ? args[args.indexOf(name) + 1]
      : undefined
}
const anyLevel = Number(version.split('.')[2]) >= 284
const state = {
  model: arg('--model') ?? 'default',
  effort: arg('--effort') ?? 'medium',
  ultracode: false
}
const sessionId = arg('--session-id') ?? arg('--resume') ?? randomUUID()
note({ launched: { model: arg('--model'), effort: arg('--effort'), resume: arg('--resume') } })
const levels = ['low', 'medium', 'high', 'xhigh', 'max']
const model = (value, displayName, resolvedModel, extra = {}) => ({
  value,
  displayName,
  resolvedModel,
  description: `${displayName} for tests`,
  supportsEffort: true,
  supportedEffortLevels: levels,
  supportsFastMode: true,
  supportsAutoMode: true,
  ...extra
})
const models = [
  model('default', 'Default (recommended)', 'claude-opus-5-6'),
  model('opus', 'Opus', 'claude-opus-5-6'),
  model('sonnet', 'Sonnet', 'claude-sonnet-5-6'),
  model('haiku', 'Haiku', 'claude-haiku-5-5', {
    supportsEffort: false,
    supportedEffortLevels: undefined,
    supportsFastMode: false
  })
]
const write = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`)
function apply(settings) {
  const before = { ...state }
  if ('effortLevel' in settings) {
    state.effort = settings.effortLevel ?? 'medium'
  }
  if ('ultracode' in settings) {
    state.ultracode = settings.ultracode === true
  } else if ('effortLevel' in settings && state.effort !== before.effort) {
    state.ultracode = false
  }
  if (state.ultracode && !anyLevel) {
    state.effort = 'xhigh'
  }
  note({ sent: settings, now: { ...state } })
}
function answer(request) {
  if (request.subtype === 'list_models') {
    return { models }
  }
  if (request.subtype === 'initialize') {
    return {
      commands: [],
      models,
      account: {
        email: 'e2e@example.test',
        subscriptionType: 'max',
        tokenSource: 'claude.ai',
        apiProvider: 'firstParty'
      },
      output_style: 'default',
      available_output_styles: ['default']
    }
  }
  if (request.subtype === 'apply_flag_settings') {
    apply(request.settings ?? {})
  }
  if (request.subtype === 'set_model') {
    state.model = request.model ?? 'default'
    note({ setModel: state.model })
  }
  if (request.subtype === 'get_settings') {
    return {
      effective: { fastMode: false, effortLevel: state.effort },
      sources: [],
      applied: { model: state.model, effort: state.effort, ultracode: state.ultracode }
    }
  }
  return {}
}
let buffer = '',
  init = false
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let at
  while ((at = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, at).trim()
    buffer = buffer.slice(at + 1)
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      continue
    }
    if (frame.type === 'user') {
      write({ ...frame, isReplay: true })
      const text = `RAN model=${state.model} effort=${state.effort} ultracode=${state.ultracode}`
      note({ turn: text })
      setTimeout(() => {
        write({
          type: 'assistant',
          uuid: randomUUID(),
          session_id: sessionId,
          parent_tool_use_id: null,
          message: {
            id: randomUUID(),
            role: 'assistant',
            model: 'claude-opus-5-6',
            content: [{ type: 'text', text }]
          }
        })
        write({
          type: 'result',
          subtype: 'success',
          uuid: randomUUID(),
          session_id: sessionId,
          is_error: false,
          terminal_reason: 'completed',
          result: text
        })
      }, 300)
      continue
    }
    if (frame.type !== 'control_request') {
      continue
    }
    write({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: frame.request_id,
        response: answer(frame.request ?? {})
      }
    })
    if (frame.request?.subtype === 'initialize' && !init) {
      init = true
      write({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        uuid: randomUUID(),
        model: 'claude-opus-5-6',
        cwd: process.cwd(),
        tools: [],
        mcp_servers: [],
        permissionMode: 'default',
        slash_commands: [],
        apiKeySource: 'none',
        output_style: 'default'
      })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
