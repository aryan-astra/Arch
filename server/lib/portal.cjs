'use strict'

/**
 * Student Portal session layer (user-assisted CAPTCHA, never automated).
 *
 * Flow:
 *  1. POST /portal/session/start { username } → { attemptId, captchaPng, mime }
 *     Server GETs the login page with a fresh cookie jar, extracts the
 *     captcha image URL, downloads the bytes, and holds the jar under a
 *     short-lived attempt id. No password is collected at this step.
 *  2. User reads the image and submits text:
 *     POST /portal/session/submit { attemptId, username, password, captchaText }
 *     Server POSTs LoginServlet with the DYNAMICALLY parsed field names.
 *     Success = landing off LoginServlet without the Invalid-credentials
 *     alert. The password is used once and never stored.
 *  3. Authenticated fetches use the stored JSESSIONID jar:
 *     POST /portal/report { formId } (menu navigation via hdnFormId)
 *     POST /portal/inner { subjectId } (mark drill-down)
 *     Responses are raw upstream HTML for the frontend's tested parsers.
 *
 * Expiry: a portal response that looks like the login page means the session
 * died → 401 portal_session_expired so the UI can re-prompt (re-auth only
 * where no new CAPTCHA is needed is impossible here — every portal login
 * needs a CAPTCHA, so expiry always routes back through step 1).
 */

const crypto = require('crypto')

const PORTAL_BASE = 'https://sp.srmist.edu.in/srmiststudentportal'
const LOGIN_PAGE = `${PORTAL_BASE}/students/loginManager/youLogin.jsp`
const LOGIN_SERVLET = `${PORTAL_BASE}/LoginServlet`
const HRD_SYSTEM = `${PORTAL_BASE}/students/template/HRDSystem.jsp`
const INNER_URL = `${PORTAL_BASE}/students/report/studentInternalMarkDetailsInner.jsp`

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const ATTEMPT_TTL_MS = 3 * 60 * 1000
const SESSION_TTL_MS = 12 * 60 * 60 * 1000

function rid() {
  return crypto.randomBytes(16).toString('hex')
}

function parseSetCookies(headers, jar) {
  const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : []
  const list = raw.length > 0 ? raw : (headers.get('set-cookie') ? [headers.get('set-cookie')] : [])
  for (const entry of list) {
    const pair = String(entry).split(';', 1)[0] || ''
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
}

function cookieHeader(jar) {
  return Array.from(jar.entries()).map(([k, v]) => `${k}=${v}`).join('; ')
}

function inputName(html, labelRe) {
  // Find the first <input name="X"> AFTER the label text (inputs always
  // follow their labels in this form; searching backwards hits earlier fields).
  const idx = html.search(labelRe)
  if (idx < 0) return null
  const window_ = html.slice(idx, idx + 2000)
  const m = window_.match(/<input[^>]*name=["']([^"']+)["'][^>]*>/i)
  return m ? m[1] : null
}

function captchaImgUrl(html) {
  const m = html.match(/<img[^>]*(?:captcha)[^>]*src=["']([^"']+)["']/i)
    || html.match(/<img[^>]*src=["']([^"']+)["'][^>]*(?:captcha)/i)
  if (!m) return null
  const src = m[1]
  if (/^https?:\/\//i.test(src)) return src
  if (src.startsWith('/')) return `https://sp.srmist.edu.in${src}`
  return `${PORTAL_BASE}/students/loginManager/${src}`
}

function looksLikeLoginPage(html) {
  return /youLogin\.jsp|NetID \(without/i.test(html || '')
}

function looksInvalidCredentials(html) {
  return /Invalid credentials/i.test(html || '')
}

async function fetchText(url, options, jar) {
  const headers = { ...(options.headers || {}) }
  if (jar && jar.size > 0) headers.Cookie = cookieHeader(jar)
  const resp = await fetch(url, { ...options, headers, redirect: 'manual' });
  parseSetCookies(resp.headers, jar || new Map());
  const text = await resp.text();
  return { resp, text }
}

function createPortalLayer() {
  const attempts = new Map()
  const sessions = new Map()

  function sweep() {
    const now = Date.now()
    for (const [id, a] of attempts) {
      if (a.createdAt + ATTEMPT_TTL_MS <= now) attempts.delete(id)
    }
    for (const [token, s] of sessions) {
      if (s.expiresAt <= now) sessions.delete(token)
    }
  }
  setInterval(sweep, 60 * 1000).unref?.();

  async function start(username) {
    const clean = String(username || '').trim()
    if (!clean) {
      const err = new Error('Username required')
      err.status = 400
      err.reason = 'missing_username'
      throw err
    }
    const jar = new Map()
    const { resp, text } = await fetchText(LOGIN_PAGE, { headers: { 'User-Agent': UA } }, jar)
    if (resp.status >= 400) {
      const err = new Error(`Portal login page unavailable (HTTP ${resp.status})`)
      err.status = 502
      err.reason = 'portal_unreachable'
      throw err
    }
    const imgUrl = captchaImgUrl(text)
    if (!imgUrl) {
      const err = new Error('CAPTCHA image not found on portal login page')
      err.status = 502
      err.reason = 'captcha_not_found'
      throw err
    }
    const imgResp = await fetch(imgUrl, { headers: { 'User-Agent': UA, Referer: LOGIN_PAGE, Cookie: cookieHeader(jar) }, redirect: 'manual' });
    parseSetCookies(imgResp.headers, jar);
    if (imgResp.status >= 400) {
      const err = new Error('CAPTCHA download failed')
      err.status = 502
      err.reason = 'captcha_download_failed'
      throw err
    }
    const bytes = Buffer.from(await imgResp.arrayBuffer())
    const mime = (imgResp.headers.get('content-type') || 'image/jpeg').split(';')[0]
    const attemptId = rid()
    attempts.set(attemptId, { jar, loginHtml: text, createdAt: Date.now(), username: clean })
    return { attemptId, captchaPng: bytes.toString('base64'), mime }
  }

  async function submit(attemptId, username, password, captchaText) {
    const attempt = attempts.get(attemptId)
    attempts.delete(attemptId)
    if (!attempt) {
      const err = new Error('Login attempt expired — restart sign-in')
      err.status = 410
      err.reason = 'attempt_expired'
      throw err
    }
    if (!password || !captchaText) {
      const err = new Error('Password and CAPTCHA text required')
      err.status = 400
      err.reason = 'missing_fields'
      throw err
    }
    const html = attempt.loginHtml
    // Dynamic field names — never hardcode portal internals beyond URLs.
    const userField = inputName(html, /NetID/i) || 'userName'
    const passField = inputName(html, /Password/i) || 'password'
    const captchaField = inputName(html, /Captcha/i) || 'captcha'
    const body = new URLSearchParams({
      [userField]: String(username || attempt.username),
      [passField]: String(password),
      [captchaField]: String(captchaText),
    })
    const jar = attempt.jar
    const { resp, text } = await fetchText(LOGIN_SERVLET, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded',
        Referer: LOGIN_PAGE,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: body.toString(),
    }, jar)
    const location = resp.headers.get('location') || ''
    const ok = (resp.status >= 300 && resp.status < 400 && !/youLogin|LoginServlet/i.test(location))
      || (!looksLikeLoginPage(text) && !looksInvalidCredentials(text) && resp.status < 400)
    if (!ok) {
      const err = new Error('Invalid credentials or CAPTCHA — check and retry')
      err.status = 401
      err.reason = 'portal_auth_failed'
      throw err
    }
    const token = rid()
    sessions.set(token, {
      jar,
      email: String(username || attempt.username),
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    })
    return { portalToken: token }
  }

  function getSession(token) {
    if (!token || typeof token !== 'string') return null
    const s = sessions.get(token)
    if (!s) return null
    if (s.expiresAt <= Date.now()) {
      sessions.delete(token)
      return null
    }
    return s
  }

  async function postForm(token, formId) {
    const s = getSession(token)
    if (!s) {
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    const { resp, text } = await fetchText(HRD_SYSTEM, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: new URLSearchParams({ hdnFormId: String(formId) }).toString(),
    }, s.jar)
    if (resp.status === 401 || looksLikeLoginPage(text)) {
      sessions.delete(token)
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    if (resp.status >= 400) {
      const err = new Error(`Portal request failed (HTTP ${resp.status})`)
      err.status = 502
      err.reason = 'portal_upstream_error'
      throw err
    }
    return { html: text, retrievedAt: new Date().toISOString() }
  }

  async function postInner(token, subjectId) {
    const s = getSession(token)
    if (!s) {
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    const { resp, text } = await fetchText(INNER_URL, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: `${PORTAL_BASE}/students/template/HRDSystem.jsp`,
        Origin: 'https://sp.srmist.edu.in',
      },
      body: new URLSearchParams({ iden: '1', hdnSubjectId: String(subjectId), status: '2' }).toString(),
    }, s.jar)
    if (resp.status === 401 || looksLikeLoginPage(text)) {
      sessions.delete(token)
      const err = new Error('Portal session expired — reconnect')
      err.status = 401
      err.reason = 'portal_session_expired'
      throw err
    }
    if (resp.status >= 400) {
      const err = new Error(`Portal request failed (HTTP ${resp.status})`)
      err.status = 502
      err.reason = 'portal_upstream_error'
      throw err
    }
    return { html: text, retrievedAt: new Date().toISOString() }
  }

  return { start, submit, getSession, postForm, postInner }
}

function registerPortalRoutes(app, deps) {
  const { recordAuthEvent, clientIp } = deps
  const layer = createPortalLayer()

  async function portalSession(req) {
    const token = req.headers['x-portal-token']
    const s = layer.getSession(token)
    return s
  }

  app.post('/portal/session/start', async (req, res) => {
    try {
      const result = await layer.start(req.body && req.body.username)
      recordAuthEvent('portal_login_started', { reason: 'captcha_issued', ip: clientIp(req) })
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/session/submit', async (req, res) => {
    try {
      const result = await layer.submit(
        req.body && req.body.attemptId,
        req.body && req.body.username,
        req.body && req.body.password,
        req.body && req.body.captchaText,
      )
      recordAuthEvent('portal_login_success', { reason: 'authenticated', ip: clientIp(req) })
      res.json({ ok: true, ...result })
    } catch (err) {
      if (err.reason === 'portal_auth_failed') {
        recordAuthEvent('portal_login_failed', { reason: 'auth_failed', ip: clientIp(req) })
      }
      // Password is never logged, stored, or echoed — used once above.
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/report', async (req, res) => {
    try {
      const token = req.headers['x-portal-token']
      const formId = req.body && req.body.formId
      if (!Number.isInteger(formId)) {
        return res.status(400).json({ error: 'formId must be an integer menu id', reason: 'invalid_form' })
      }
      const result = await layer.postForm(token, formId)
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.post('/portal/inner', async (req, res) => {
    try {
      const token = req.headers['x-portal-token']
      const subjectId = req.body && req.body.subjectId
      if (subjectId === undefined || subjectId === null || String(subjectId).trim() === '') {
        return res.status(400).json({ error: 'subjectId required', reason: 'invalid_subject' })
      }
      const result = await layer.postInner(token, subjectId)
      res.json({ ok: true, ...result })
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message, reason: err.reason || 'portal_error' })
    }
  })

  app.get('/portal/session/status', async (req, res) => {
    const s = await portalSession(req)
    if (!s) return res.status(401).json({ ok: false, reason: 'portal_session_expired' })
    res.json({ ok: true })
  })

  return layer
}

module.exports = {
  createPortalLayer,
  registerPortalRoutes,
  inputName,
  captchaImgUrl,
  looksLikeLoginPage,
  looksInvalidCredentials,
}
