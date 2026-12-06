import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import { chromium } from 'playwright'
import { handleRequest, validateRequest } from './desktop-bridge.mjs'
import {
  desktopAuthOptions, desktopOAuthOptions, desktopOAuthAuthorization,
  desktopOAuthStart, desktopOAuthStatus, desktopOAuthCancel,
  signInWithPortal, waitForPortalLogin,
} from './yisama.mjs'

const token = 'isolated-oauth-access-token-never-public'
const refresh = 'isolated-oauth-refresh-never-public'
const serverState = 'isolated-server-oauth-state-never-public'
const status = {
  github_oauth: true, github_client_id: 'github-public-client',
  oidc_enabled: true, oidc_client_id: 'google-public-client',
  oidc_authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
}
const bundle = { success: true, data: {
  access_token: token, access_expires_at: Math.floor(Date.now() / 1000) + 600,
  session: { sid: 'isolated-oauth-session' }, user: { id: 7, username: 'demo' },
} }

async function fixture(t, { passwordOptionsStatus = 200, statusData = status,
  passwordOptions = { password_login_enabled: true, register_enabled: true, email_verification_enabled: false },
  accountData = { id: 7, username: 'demo', display_name: 'OAuth Demo' } } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-oauth-'))
  const previous = Object.fromEntries(['PLUGIN_DATA', 'CODEX_HOME', 'YISAMA_PORTAL_URL']
    .map((key) => [key, process.env[key]]))
  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString()
    const body = text ? JSON.parse(text) : null
    calls.push({ url: req.url, method: req.method, body })
    let data
    if (req.url === '/api/status') data = statusData
    else if (req.url === '/api/assistant/auth/options') {
      if (passwordOptionsStatus !== 200) {
        res.writeHead(passwordOptionsStatus, { 'Content-Type': 'application/json' })
        res.end('{"success":false}')
        return
      }
      data = passwordOptions
    }
    else if (req.url === '/api/user/sms/send' && req.method === 'POST') data = { challenge: 'private-sms-challenge' }
    else if (req.url === '/api/user/sms/verify' && req.method === 'POST') data = bundle.data
    else if (req.url === '/api/oauth/state' && req.method === 'POST') data = { flow_token: serverState }
    else if (req.url === '/api/user/self' && req.headers.authorization === `Bearer ${token}`) {
      data = accountData
    } else {
      res.writeHead(404)
      res.end('{"success":false}')
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: true, data }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  process.env.PLUGIN_DATA = path.join(root, 'data')
  process.env.CODEX_HOME = path.join(root, 'codex')
  process.env.YISAMA_PORTAL_URL = origin
  await fs.mkdir(process.env.PLUGIN_DATA)
  await fs.mkdir(process.env.CODEX_HOME)
  const configFile = path.join(process.env.CODEX_HOME, 'config.toml')
  const sessionFile = path.join(process.env.PLUGIN_DATA, 'session.json')
  await fs.writeFile(configFile, 'model = "personal"\n', 'utf8')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, origin, calls, configFile, sessionFile }
}

function response(url, payload = bundle, ok = true) {
  return { url: () => url, ok: () => ok, json: async () => payload }
}

test('OAuth capabilities identify Google OIDC, not arbitrary OIDC endpoints or missing clients', () => {
  assert.deepEqual(desktopOAuthOptions(status), { googleLoginEnabled: true, githubLoginEnabled: true })
  for (const oidc_authorization_endpoint of [
    'https://example.test/auth', 'https://accounts.google.com.evil.test/o/oauth2/v2/auth',
    'https://accounts.google.com@evil.test/o/oauth2/v2/auth', 'http://accounts.google.com/o/oauth2/v2/auth',
    'https://user@accounts.google.com/o/oauth2/v2/auth', 'https://accounts.google.com/unrelated',
  ]) assert.equal(desktopOAuthOptions({ ...status, oidc_authorization_endpoint }).googleLoginEnabled, false)
  assert.equal(desktopOAuthOptions({ ...status, oidc_client_id: 123 }).googleLoginEnabled, false)
  assert.equal(desktopOAuthOptions({ ...status, github_client_id: '' }).githubLoginEnabled, false)
  assert.equal(desktopOAuthOptions({ ...status, oidc_enabled: false }).googleLoginEnabled, false)
  assert.deepEqual(desktopOAuthOptions(null), { googleLoginEnabled: false, githubLoginEnabled: false })
})

test('OAuth uses the website callback and login state without exposing provider choices as arbitrary URLs', () => {
  const google = desktopOAuthAuthorization('google', status, 'https://portal.test', serverState)
  const url = new URL(google.url)
  assert.equal(google.provider, 'oidc')
  assert.equal(url.origin, 'https://accounts.google.com')
  assert.equal(url.searchParams.get('redirect_uri'), 'https://portal.test/oauth/oidc')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('scope'), 'openid profile email')
  assert.equal(url.searchParams.get('client_id'), status.oidc_client_id)
  assert.equal(url.searchParams.get('state'), serverState)
  const github = new URL(desktopOAuthAuthorization('github', status, 'https://portal.test', serverState).url)
  assert.equal(github.origin, 'https://github.com')
  assert.equal(github.pathname, '/login/oauth/authorize')
  assert.equal(github.searchParams.get('scope'), 'user:email')
  assert.equal(github.searchParams.has('redirect_uri'), false, 'retain the website GitHub application callback')
  for (const provider of ['oidc', '', 'https://evil.test', 'Google']) {
    assert.throws(() => desktopOAuthAuthorization(provider, status, 'https://portal.test', serverState),
      { publicCode: 'AUTH_OAUTH_UNAVAILABLE' })
    assert.throws(() => validateRequest({ id: 1, action: 'oauthStart', provider }))
  }
  assert.throws(() => desktopOAuthAuthorization('google', status, 'https://portal.test', ''), {
    publicCode: 'AUTH_UNAVAILABLE',
  })
  assert.deepEqual(validateRequest({ id: 1, action: 'oauthStart', provider: 'google',
    url: 'https://evil.test', token: 'untrusted', password: 'untrusted' }),
  { id: 1, action: 'oauthStart', provider: 'google' })
  for (const action of ['oauthStatus', 'oauthCancel']) {
    assert.throws(() => validateRequest({ id: 1, action }))
    assert.throws(() => validateRequest({ id: 1, action, loginId: serverState }))
  }
})

test('login options discover website OAuth providers while preserving password login', async (t) => {
  await fixture(t)
  assert.deepEqual(await desktopAuthOptions(), { auth: {
    passwordLoginEnabled: true, registrationEnabled: true, emailVerificationEnabled: false,
    phoneLoginEnabled: false, smsRegistrationEnabled: false, smsPasswordResetEnabled: false,
    googleLoginEnabled: true, githubLoginEnabled: true,
  } })
})

test('website SMS-only registration overrides stale desktop email registration options', async (t) => {
  const site = { ...status, register_enabled: true, password_register_enabled: false, sms_auth_enabled: true }
  await fixture(t, {
    statusData: site,
    passwordOptions: { password_login_enabled: true, register_enabled: true, email_verification_enabled: true },
  })
  assert.deepEqual(await desktopAuthOptions(), { auth: {
    passwordLoginEnabled: true, registrationEnabled: false, emailVerificationEnabled: false,
    phoneLoginEnabled: true, smsRegistrationEnabled: false, smsPasswordResetEnabled: false,
    googleLoginEnabled: true, githubLoginEnabled: true,
  } })
  site.register_enabled = false
  assert.equal((await desktopAuthOptions()).auth.phoneLoginEnabled, true)
})

test('native SMS registration keeps the challenge in the bridge and honors a newly required human check', async (t) => {
  const site = { ...status, register_enabled: true, password_register_enabled: false, sms_auth_enabled: true,
    turnstile_check: false, user_agreement_enabled: false, privacy_policy_enabled: false }
  const { calls, sessionFile } = await fixture(t, { statusData: site })
  const phone = '13000000000'
  const send = { id: 1, action: 'sendRegistrationSms', phone }
  const verify = { id: 2, action: 'registerPhone', phone, verificationCode: '123456', password: 'mock-password' }
  assert.equal((await desktopAuthOptions()).auth.smsRegistrationEnabled, true)
  assert.deepEqual(await handleRequest(send), { smsSent: true })
  site.turnstile_check = true
  assert.equal((await desktopAuthOptions()).auth.smsRegistrationEnabled, false)
  await assert.rejects(handleRequest(send), { publicCode: 'AUTH_SMS_UNAVAILABLE' })
  await assert.rejects(handleRequest(verify), { publicCode: 'AUTH_SMS_UNAVAILABLE' })
  assert.equal(calls.filter((call) => call.url.startsWith('/api/user/sms/')).length, 1)
  site.turnstile_check = false
  await assert.rejects(handleRequest({ ...verify, phone: '13100000000' }), { publicCode: 'AUTH_SMS_EXPIRED' })
  assert.deepEqual(await handleRequest(verify), { registered: true })
  await assert.rejects(handleRequest(verify), { publicCode: 'AUTH_SMS_EXPIRED' })
  assert.deepEqual(calls.filter((call) => call.url.startsWith('/api/user/sms/')).map((call) => call.body), [
    { mode: 'register', phone },
    { mode: 'register', phone, challenge: 'private-sms-challenge', code: '123456', password: 'mock-password' },
  ])
  await assert.rejects(fs.access(sessionFile), { code: 'ENOENT' })
})

test('desktop uses a separate SMS challenge to reset a password and does not sign in', async (t) => {
  const site = { ...status, sms_auth_enabled: true, sms_password_reset_enabled: true, register_enabled: false, turnstile_check: false }
  const { calls, sessionFile } = await fixture(t, { statusData: site })
  const phone = '13000000000'
  const send = { id: 1, action: 'sendPasswordResetVerification', phone }
  const verify = { id: 2, action: 'resetPassword', phone, verificationCode: '123456', password: 'new-password' }
  assert.equal((await desktopAuthOptions()).auth.smsPasswordResetEnabled, true)
  await assert.rejects(handleRequest(verify), { publicCode: 'AUTH_SMS_EXPIRED' })
  assert.deepEqual(await handleRequest(send), { passwordResetVerificationSent: true })
  await assert.rejects(handleRequest({ ...verify, phone: '13100000000' }), { publicCode: 'AUTH_SMS_EXPIRED' })
  assert.deepEqual(await handleRequest(verify), { passwordReset: true })
  assert.deepEqual(calls.filter((call) => call.url.startsWith('/api/user/sms/')).map((call) => call.body), [
    { mode: 'reset', phone },
    { mode: 'reset', phone, challenge: 'private-sms-challenge', code: '123456', password: 'new-password' },
  ])
  await assert.rejects(fs.access(sessionFile), { code: 'ENOENT' })
})

test('available OAuth providers remain usable when the independent password options service fails', async (t) => {
  await fixture(t, { passwordOptionsStatus: 503 })
  assert.deepEqual(await desktopAuthOptions(), { auth: {
    passwordLoginEnabled: false, registrationEnabled: false, emailVerificationEnabled: false,
    phoneLoginEnabled: false, smsRegistrationEnabled: false, smsPasswordResetEnabled: false,
    googleLoginEnabled: true, githubLoginEnabled: true,
  } })
  const start = await desktopOAuthStart({ provider: 'google' }, { openPortal: async (_, { signal }) => (
    new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }))
  ) })
  assert.equal(start.auth.step, 'oauth')
  assert.deepEqual(await desktopOAuthCancel({ loginId: start.auth.loginId }), { cancelled: true })
})

test('password options failure remains visible when no OAuth provider is available', async (t) => {
  await fixture(t, { passwordOptionsStatus: 503, statusData: {} })
  await assert.rejects(desktopAuthOptions(), { publicCode: 'AUTH_UNAVAILABLE' })
})

test('OAuth callback requires the exact origin, provider and state and removes all listeners', async () => {
  const context = new EventEmitter()
  const pending = waitForPortalLogin(context, 'https://portal.test', 1000, { provider: 'oidc', state: serverState })
  for (const url of [
    `https://other.test/api/oauth/oidc?state=${serverState}`,
    `https://portal.test/api/oauth/github?state=${serverState}`,
    'https://portal.test/api/oauth/oidc?state=other-state',
    'https://portal.test/api/user/login',
  ]) context.emit('response', response(url))
  let finished = false
  pending.promise.then(() => { finished = true })
  await nextTurn()
  assert.equal(finished, false)
  context.emit('response', response(`https://portal.test/api/oauth/oidc?state=${serverState}`))
  assert.deepEqual(await pending.promise, bundle)
  assert.equal(context.listenerCount('response'), 0)
  assert.equal(context.listenerCount('close'), 0)
})

test('denied, invalid, timed-out and closed OAuth windows return safe actionable errors', async () => {
  const authorization = { provider: 'github', state: serverState }
  for (const [payload, ok] of [[{ success: false, message: token }, true], [bundle, false],
    [{ success: true, data: { access_token: 'short' } }, true]]) {
    const context = new EventEmitter()
    const pending = waitForPortalLogin(context, 'https://portal.test', 1000, authorization)
    context.emit('response', response(`https://portal.test/api/oauth/github?state=${serverState}`, payload, ok))
    await assert.rejects(pending.promise, (error) => {
      assert.equal(error.publicCode, 'AUTH_OAUTH_REJECTED')
      assert.doesNotMatch(error.message, /isolated|access_token/)
      return true
    })
    assert.equal(context.listenerCount('response'), 0)
  }
  const context = new EventEmitter()
  const denied = waitForPortalLogin(context, 'https://portal.test', 1000, authorization)
  context.emit('response', response(
    `https://portal.test/api/oauth/github?state=${serverState}&error=access_denied`, { success: false }))
  await assert.rejects(denied.promise, { publicCode: 'AUTH_OAUTH_CANCELLED' })
  const closed = waitForPortalLogin(context, 'https://portal.test', 1000, authorization)
  context.emit('close')
  await assert.rejects(closed.promise, { publicCode: 'AUTH_OAUTH_CANCELLED' })
  const timeout = waitForPortalLogin(context, 'https://portal.test', 10, authorization)
  await assert.rejects(timeout.promise, { publicCode: 'AUTH_OAUTH_TIMEOUT' })
  assert.equal(context.listenerCount('response'), 0)
})

test('both desktop OAuth providers acknowledge login separately from configuration and keep secrets local', async (t) => {
  const { origin, calls, sessionFile, configFile } = await fixture(t)
  for (const provider of ['google', 'github']) {
    let complete, observed
    const start = await desktopOAuthStart({ provider }, { openPortal: async (portal, options) => {
      observed = { portal, ...options }
      return new Promise((resolve) => { complete = resolve })
    } })
    const loginId = start.auth.loginId
    await nextTurn()
    assert.equal(observed.portal, origin)
    assert.equal(observed.authorization.state, serverState)
    assert.equal(observed.authorization.provider, provider === 'google' ? 'oidc' : provider)
    assert.equal(observed.persistSession, false)
    assert.deepEqual(calls.filter((call) => call.url === '/api/oauth/state').at(-1).body,
      { provider: provider === 'google' ? 'oidc' : provider, intent: 'login' })
    assert.deepEqual(await desktopOAuthStatus({ loginId }), start)
    await assert.rejects(desktopOAuthStatus({ loginId: 'wrong-flow' }), { publicCode: 'AUTH_OAUTH_EXPIRED' })
    complete({ origin, token, sessionId: 'isolated-oauth-session', expiresAt: bundle.data.access_expires_at,
      cookies: [{ name: 'new_api_refresh', value: refresh, domain: '127.0.0.1',
        path: '/api/user/auth', httpOnly: true, secure: false, sameSite: 'Strict', expires: -1 }] })
    await nextTurn()
    const result = await desktopOAuthStatus({ loginId })
    assert.equal(result.loggedIn, true)
    assert.equal(result.configured, false)
    assert.equal(result.setupPending, true)
    assert.equal(result.username, 'OAuth Demo')
    assert.equal(await fs.readFile(configFile, 'utf8'), 'model = "personal"\n')
    const saved = JSON.parse(await fs.readFile(sessionFile, 'utf8'))
    assert.equal(saved.token, token)
    assert.equal(saved.cookies[0].value, refresh)
    assert.doesNotMatch(JSON.stringify([start, result]), /isolated|access_token|flow_token/)
    await assert.rejects(desktopOAuthStatus({ loginId }), { publicCode: 'AUTH_OAUTH_EXPIRED' })
  }
})

test('cancel aborts only the owned login window and a late result never overwrites the previous account', async (t) => {
  const { sessionFile } = await fixture(t)
  const previous = '{"origin":"previous-account","token":"previous-local-token"}\n'
  await fs.writeFile(sessionFile, previous, 'utf8')
  let complete, signal
  const start = await desktopOAuthStart({ provider: 'github' }, { openPortal: async (_, options) => {
    signal = options.signal
    return new Promise((resolve) => {
      complete = resolve
      signal.addEventListener('abort', () => resolve({ token }), { once: true })
    })
  } })
  assert.deepEqual(await desktopOAuthCancel({ loginId: start.auth.loginId }), { cancelled: true })
  assert.equal(signal.aborted, true)
  complete({ token: 'late-result' })
  await nextTurn()
  assert.equal(await fs.readFile(sessionFile, 'utf8'), previous)
  await assert.rejects(desktopOAuthStatus({ loginId: start.auth.loginId }), { publicCode: 'AUTH_OAUTH_EXPIRED' })
})

test('an invalid verified OAuth account never replaces the previous session or changes configuration', async (t) => {
  const { origin, sessionFile, configFile } = await fixture(t, { accountData: { id: 0, username: 'invalid' } })
  const previous = '{"origin":"previous-account","token":"previous-local-token"}\n'
  await fs.writeFile(sessionFile, previous, 'utf8')
  const start = await desktopOAuthStart({ provider: 'github' }, {
    openPortal: async () => ({ origin, token }),
  })
  await nextTurn()
  await assert.rejects(desktopOAuthStatus({ loginId: start.auth.loginId }), { publicCode: 'AUTH_UNAVAILABLE' })
  assert.equal(await fs.readFile(sessionFile, 'utf8'), previous)
  assert.equal(await fs.readFile(configFile, 'utf8'), 'model = "personal"\n')
  await assert.rejects(desktopOAuthStatus({ loginId: start.auth.loginId }), { publicCode: 'AUTH_OAUTH_EXPIRED' })
})

test('browser startup failures and expired attempts do not change account files', async (t) => {
  const { sessionFile } = await fixture(t)
  const failed = await desktopOAuthStart({ provider: 'google' }, { openPortal: async () => {
    throw new Error(`private browser diagnostics ${token}`)
  } })
  await nextTurn()
  await assert.rejects(desktopOAuthStatus({ loginId: failed.auth.loginId }), (error) => {
    assert.equal(error.publicCode, 'AUTH_OAUTH_REJECTED')
    assert.doesNotMatch(error.message, /private|isolated/)
    return true
  })
  let aborted = false
  const startedAt = Date.now()
  const expired = await desktopOAuthStart({ provider: 'github' }, { openPortal: async (_, { signal }) => (
    new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(null) }, { once: true }))
  ) })
  t.mock.method(Date, 'now', () => startedAt + 301000)
  await assert.rejects(desktopOAuthStatus({ loginId: expired.auth.loginId }), { publicCode: 'AUTH_OAUTH_TIMEOUT' })
  assert.equal(aborted, true)
  await assert.rejects(fs.access(sessionFile), { code: 'ENOENT' })
})

test('cancelling while a browser context is being created cannot lose the abort signal', async () => {
  const authorization = desktopOAuthAuthorization('google', status, 'https://portal.test', serverState)
  const controller = new AbortController()
  const context = new EventEmitter()
  context.newPage = async () => ({ goto: async () => {} })
  let contextReady, creationStarted, closed = false
  const started = new Promise((resolve) => { creationStarted = resolve })
  const completion = signInWithPortal('https://portal.test', {
    authorization, signal: controller.signal, persistSession: false,
    launchBrowser: async () => ({
      newContext: () => { creationStarted(); return new Promise((resolve) => { contextReady = resolve }) },
      close: async () => { closed = true },
    }),
  })
  try {
    await started
    controller.abort()
    contextReady(context)
    await assert.rejects(Promise.race([
      completion,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Abort signal was lost')), 200)),
    ]), { publicCode: 'AUTH_OAUTH_CANCELLED' })
    assert.equal(closed, true)
    assert.equal(context.listenerCount('response'), 0)
    assert.equal(context.listenerCount('close'), 0)
  } finally {
    context.emit('close')
    await completion.catch(() => {})
  }
})

test('cancelling during page creation closes the owned browser without waiting for the page', async () => {
  const authorization = desktopOAuthAuthorization('google', status, 'https://portal.test', serverState)
  const controller = new AbortController()
  const context = new EventEmitter()
  let pageReady, creationStarted, closed = false
  const started = new Promise((resolve) => { creationStarted = resolve })
  const page = { goto: async () => {} }
  context.newPage = () => {
    creationStarted()
    return new Promise((resolve) => { pageReady = resolve })
  }
  const completion = signInWithPortal('https://portal.test', {
    authorization, signal: controller.signal, persistSession: false,
    launchBrowser: async () => ({
      newContext: async () => context,
      close: async () => { closed = true; pageReady(page) },
    }),
  })
  try {
    await started
    controller.abort()
    await assert.rejects(Promise.race([
      completion,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Page creation blocked cancellation')), 200)),
    ]), { publicCode: 'AUTH_OAUTH_CANCELLED' })
    assert.equal(closed, true)
    assert.equal(context.listenerCount('response'), 0)
    assert.equal(context.listenerCount('close'), 0)
  } finally {
    pageReady(page)
    await completion.catch(() => {})
  }
})

test('page creation failure closes the browser and handles callback cleanup rejection', async () => {
  const authorization = desktopOAuthAuthorization('google', status, 'https://portal.test', serverState)
  const context = new EventEmitter()
  context.newPage = async () => { throw new Error('isolated page creation failure') }
  let closed = false
  await assert.rejects(signInWithPortal('https://portal.test', {
    authorization, persistSession: false,
    launchBrowser: async () => ({
      newContext: async () => context,
      close: async () => { closed = true },
    }),
  }), /isolated page creation failure/)
  await nextTurn()
  assert.equal(closed, true)
  assert.equal(context.listenerCount('response'), 0)
  assert.equal(context.listenerCount('close'), 0)
})

test('installed-browser OAuth captures a renewable callback in an isolated window without persisting prematurely', async (t) => {
  const { origin, sessionFile } = await fixture(t)
  const authorization = desktopOAuthAuthorization('google', status, origin, serverState)
  const browser = await chromium.launch({
    headless: true, channel: process.env.YISAMA_TEST_BROWSER || (process.platform === 'win32' ? 'msedge' : undefined),
  })
  t.after(() => browser.close())
  let closed = false
  const session = await signInWithPortal(origin, { authorization, persistSession: false,
    launchBrowser: async () => ({
      async newContext() {
        const context = await browser.newContext()
        await context.route('**/*', async (route) => {
          const url = new URL(route.request().url())
          if (url.origin === 'https://accounts.google.com') {
            return route.fulfill({ contentType: 'text/html',
              body: `<script>location.href=${JSON.stringify(`${origin}/oauth/oidc?state=${serverState}`)}</script>` })
          }
          if (url.pathname === '/oauth/oidc') return route.fulfill({ contentType: 'text/html',
            body: `<script>fetch('/api/oauth/oidc?state=${serverState}&code=isolated-code')</script>` })
          if (url.pathname === '/api/oauth/oidc') return route.fulfill({
            contentType: 'application/json', body: JSON.stringify(bundle),
            headers: { 'set-cookie': `new_api_refresh=${refresh}; Path=/api/user/auth; HttpOnly; SameSite=Strict` },
          })
          return route.abort()
        })
        return context
      },
      async close() { closed = true; await browser.close() },
    }),
  })
  assert.equal(session.token, token)
  assert.equal(session.cookies.length, 1)
  assert.equal(session.cookies[0].value, refresh)
  assert.equal(session.sessionId, 'isolated-oauth-session')
  assert.equal(closed, true)
  await assert.rejects(fs.access(sessionFile), { code: 'ENOENT' })
})
