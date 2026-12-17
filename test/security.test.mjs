/**
 * Аудит github-safe: лимит тела ответа, редактирование сетевых ошибок,
 * запрет percent-encoded обходов, проверка аргументов инструментов и
 * подтверждение удаления токена в интерфейсе.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { createClient, readBodyCapped, redact } from '../lib/http.js'
import { check } from '../lib/policy.js'
import { createTools } from '../lib/tools.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const TOKEN = 'ghp_' + 'C'.repeat(36)

function ctxWithToken() {
  return {
    get(name) {
      if (name === 'credentials') return { resolve: async () => ({ value: TOKEN }) }
      return undefined
    },
  }
}

test('http: тело ответа читается не больше лимита, остаток потока отменяется', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  let cancelled = false
  const chunk = new TextEncoder().encode('x'.repeat(300 * 1024))
  let sent = 0
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      if (sent >= 4) { controller.close(); return }
      sent += 1
      controller.enqueue(chunk)
    },
    cancel() { cancelled = true },
  }), { status: 200, headers: { 'content-type': 'text/plain' } })

  const client = createClient(ctxWithToken())
  const result = await client.request('GET', '/rate_limit')
  assert.equal(result.truncated, true)
  assert.equal(result.text.length, 512 * 1024)
  assert.equal(cancelled, true, 'остаток большого тела не дочитывается')

  const small = new Response('ok', { status: 200 })
  const capped = await readBodyCapped(small, 1024)
  assert.deepEqual(capped, { text: 'ok', truncated: false })
})

test('http: status() заворачивает сетевую ошибку и скрывает токен', async (t) => {
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })
  globalThis.fetch = async () => { throw new Error(`connect failed for bearer ${TOKEN}`) }
  const client = createClient(ctxWithToken())
  await assert.rejects(
    () => client.status(),
    (error) => {
      assert.equal(error.name, 'GithubError')
      assert.equal(error.code, 'network')
      assert.equal(error.message.includes(TOKEN), false)
      return true
    },
  )
  assert.equal(redact(`token ${TOKEN} rejected`, TOKEN).includes(TOKEN), false)
})

test('policy: percent-encoded точка и разделители запрещены', () => {
  for (const path of [
    '/repos/acme/app/contents/%2e%2e/%2e%2e/user',
    '/repos/acme/app/contents/a%2fb',
    '/repos/acme/app/contents/a%5Cb',
    '/repos/acme/app/contents/%2E%2E/hooks',
  ]) {
    const verdict = check('GET', path)
    assert.equal(verdict.ok, false, `должен быть запрет: ${path}`)
    assert.match(verdict.reason, /percent|недопустим/)
  }
  // Обычные percent-encoded имена файлов (кириллица, пробелы) остаются разрешены.
  assert.equal(check('GET', '/repos/acme/app/contents/%D1%84%D0%B0%D0%B9%D0%BB%20name.txt').ok, true)
  assert.equal(check('PUT', '/repos/acme/app/contents/docs/%D1%82%D0%B5%D1%81%D1%82.md').ok, true)
})

test('tools: недопустимые state/labels и огромный content отклоняются до сети', async () => {
  const calls = []
  const client = {
    request: async (method, path, options) => { calls.push({ method, path, options }); return { data: {} } },
    status: async () => ({ ok: true, rateLimit: { remaining: 1 } }),
  }
  const tools = Object.fromEntries(createTools(client).map((tool) => [tool.name, tool]))

  await assert.rejects(
    () => tools.github_pr_write.execute({ owner: 'acme', repo: 'app', action: 'update', number: 1, state: 'merged' }),
    /state: ожидается open или closed/,
  )
  await assert.rejects(
    () => tools.github_issue.execute({ owner: 'acme', repo: 'app', action: 'list', state: 'weird' }),
    /state: ожидается open, closed или all/,
  )
  await assert.rejects(
    () => tools.github_issue_write.execute({ owner: 'acme', repo: 'app', action: 'create', title: 't', labels: ['ok', 5] }),
    /labels: ожидается массив/,
  )
  await assert.rejects(
    () => tools.github_file_write.execute({ owner: 'acme', repo: 'app', path: 'a.txt', content: 'x'.repeat(1_000_001), message: 'm' }),
    /больше 1 МБ/,
  )
  await assert.rejects(
    () => tools.github_push_files.execute({ owner: 'acme', repo: 'app', message: 'm', files: [{ path: 'a.bin', content: 'x'.repeat(1_000_001) }] }),
    /больше 1 МБ/,
  )
  assert.equal(calls.length, 0, 'ни один некорректный вызов не дошёл до сети')

  // Корректный вызов по-прежнему проходит.
  await tools.github_issue.execute({ owner: 'acme', repo: 'app', action: 'list', state: 'closed' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].options.query.state, 'closed')
})

/* --- UI: подтверждение удаления токена ---------------------------------- */

const hooks = []
let cursor = 0
const statefulReact = {
  createElement: (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children },
  }),
  useState(initial) {
    const index = cursor
    cursor += 1
    if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useReducer(_reducer, initial) {
    const index = cursor
    cursor += 1
    if (!(index in hooks)) hooks[index] = initial
    return [hooks[index], (value) => { hooks[index] = typeof value === 'function' ? value(hooks[index]) : value }]
  },
  useEffect() {},
  useRef(value) {
    const index = cursor
    cursor += 1
    if (!(index in hooks)) hooks[index] = { current: value }
    return hooks[index]
  },
  useCallback(fn) { return fn },
  useMemo(fn) { return fn() },
}

function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(render)
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (typeof node.type === 'function') return render(node.type(node.props ?? {}))
  const raw = node.props?.children
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw.flat(Infinity) : [raw]
  return { type: node.type, props: node.props ?? {}, children: list.map(render) }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  visit(node)
  for (const child of node.children) walk(child, visit)
}

function find(node, predicate) {
  const found = []
  walk(node, (element) => { if (predicate(element)) found.push(element) })
  return found
}

function texts(node, found = []) {
  if (typeof node === 'string') { found.push(node); return found }
  if (node === null || node === undefined) return found
  if (Array.isArray(node)) { for (const item of node) texts(item, found); return found }
  for (const child of node.children) texts(child, found)
  return found
}

test('client: «Удалить токен» сначала спрашивает подтверждение', async () => {
  hooks.length = 0
  const source = await readFile(join(ROOT, 'client.js'), 'utf8')
  const captured = {}
  const styles = []
  const sandbox = {
    window: { __ModuleLoader__: { load: (options) => { captured.options = options } }, addEventListener() {}, removeEventListener() {} },
    document: {
      createElement: () => ({ textContent: '', remove() {} }),
      head: { appendChild: (node) => styles.push(node.textContent) },
      body: { backgroundColor: 'rgb(20,20,20)' },
    },
    getComputedStyle: () => ({ backgroundColor: 'rgb(20,20,20)' }),
    console: { error() {}, warn() {}, log() {} },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, remaining: 5, update: { status: 'behind', installed: 'abc1234', latest: 'def5678', message: '' } }) }),
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  const module = captured.options.factory((name) => {
    if (name === 'react') return statefulReact
    throw new Error(`неожиданный модуль ${name}`)
  })
  const registered = []
  let unsetCalls = 0
  let failUnset = false
  const ctx = {
    effect: (callback) => { callback(); return () => {} },
    locale: { register() {}, bind: () => (key) => `githubSafe.${key}` },
    slots: {
      inject(_name, callback) { return callback() },
      register(options, component) { registered.push({ options, component }); return () => {} },
    },
    remote: {
      credentials: {
        describe: async () => ({ value: { GITHUB_TOKEN: { configured: true, writable: true } } }),
        set: async () => {},
        unset: async () => {
          unsetCalls += 1
          if (failUnset) throw new Error('credential store denied removal')
        },
      },
      $on: () => () => {},
    },
  }
  module.apply(ctx)
  await new Promise((resolve) => setTimeout(resolve, 20))

  const detail = registered.find((entry) => entry.options.name === 'plugins.detail.section')
  assert.ok(detail, 'секция страницы плагина зарегистрирована')
  const subject = { subject: { kind: 'bundle', pkg: { name: 'dsh-github-safe' } } }
  const rerender = () => {
    cursor = 0
    return render(detail.component(subject))
  }
  let tree = rerender()
  const clearButton = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.clearTitle')[0]
  assert.ok(clearButton, 'кнопка удаления токена есть')
  assert.equal(find(tree, (node) => node.props?.role === 'alert').length, 0, 'подтверждения по умолчанию нет')

  clearButton.props.onClick()
  assert.equal(unsetCalls, 0, 'первый клик не удаляет токен')
  tree = rerender()
  const alert = find(tree, (node) => node.props?.role === 'alert' && texts(node).join('') === 'githubSafe.confirmClear')[0]
  assert.ok(alert, 'показан вопрос о подтверждении')
  const yes = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.confirmClearYes')[0]
  const no = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.confirmClearNo')[0]
  assert.ok(yes && no, 'есть «Да, удалить» и «Отмена»')

  no.props.onClick()
  assert.equal(unsetCalls, 0, 'отмена ничего не удаляет')
  tree = rerender()
  assert.equal(find(tree, (node) => node.props?.role === 'alert').length, 0, 'вопрос закрыт')

  const again = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.clearTitle')[0]
  again.props.onClick()
  tree = rerender()
  const confirm = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.confirmClearYes')[0]
  confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(unsetCalls, 1, 'подтверждённое удаление вызывает unset')
  tree = rerender()
  const cleared = find(tree, (node) => node.props?.role === 'status'
    && node.props?.['aria-live'] === 'polite'
    && texts(node).join('') === 'githubSafe.cleared')[0]
  assert.ok(cleared, 'результат удаления объявляется вежливым live-регионом')

  // Ошибка удаления не должна маскироваться под ошибку сохранения.
  failUnset = true
  const removeAgain = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.clearTitle')[0]
  removeAgain.props.onClick()
  tree = rerender()
  const confirmAgain = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.confirmClearYes')[0]
  confirmAgain.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = rerender()
  assert.equal(unsetCalls, 2)
  const failed = find(tree, (node) => node.props?.role === 'status'
    && node.props?.['aria-live'] === 'polite'
    && texts(node).join('') === 'githubSafe.clearFailed')[0]
  assert.ok(failed, 'ошибка удаления — отдельный clearFailed в live-регионе')
  assert.equal(texts(tree).join(' ').includes('githubSafe.failed'), false, 'ошибка сохранения не подставляется')

  // Сообщение об операции обновления тоже доступно как вежливый статус.
  const update = find(tree, (node) => node.type === 'button' && node.props?.['aria-label'] === 'githubSafe.updateButtonTitle')[0]
  assert.ok(update, 'кнопка обновления при доступной версии')
  update.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 20))
  tree = rerender()
  const updated = find(tree, (node) => node.props?.role === 'status'
    && node.props?.['aria-live'] === 'polite'
    && texts(node).join('') === 'githubSafe.updateScheduled')[0]
  assert.ok(updated, 'сообщение обновления объявляется вежливым live-регионом')
})
