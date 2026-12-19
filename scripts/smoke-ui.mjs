// Exercise a production build without contacting SRM or using real credentials.
import { SANITIZED_ATTENDANCE_PAGE } from '../src/lib/__fixtures__/attendance-page.ts'
import { chromium } from 'playwright'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, relative } from 'node:path'

const browser = await chromium.launch({ executablePath: process.env.ARCH_CHROMIUM || undefined })
const sizes = readdirSync('dist/assets').filter(f => f.endsWith('.js')).map(f => readFileSync('dist/assets/' + f))
console.log('JS bytes', sizes.reduce((n,f) => n + f.length,0), 'gzip', sizes.reduce((n,f) => n + gzipSync(f).length,0))
try {
  for (const [width,height] of [[375,812],[1366,768],[390,844],[320,640],[900,700],[1920,1080]]) {
    const page = await browser.newPage({ viewport:{ width, height }, serviceWorkers:'block' })
    const legacy = width === 390
    await page.clock.setFixedTime(new Date(legacy ? '2026-12-13T12:00:00Z' : '2026-12-15T12:00:00Z'))
    const errors = [], external = [], requests = []
    let rejectAttendance = false, logins = 0
    page.on('pageerror', e => errors.push(e.message))
    page.setDefaultTimeout(12000)
    await page.route('**/*', r => {
      const u = new URL(r.request().url())
      if (u.host !== 'arch.test') { external.push(u.host); return r.abort() }
      if (u.pathname === '/auth/login') return r.fulfill({ json:{ success:true, sessionToken:'fixture-' + ++logins } })
      if (u.pathname === '/' || /^\/(assets\/[^/]+|[^/]+\.(?:png|js|webmanifest|svg|ico))$/.test(u.pathname)) {
        const file = u.pathname === '/' ? 'dist/index.html' : 'dist' + u.pathname
        if (existsSync(file)) return r.fulfill({ path:file })
      }
      requests.push(u.pathname)
      if (u.pathname === '/proxy/page/My_Attendance' && !legacy) {
        if (rejectAttendance) return r.fulfill({ status:401, json:{ reason:'session_missing' } })
        return r.fulfill({ contentType:'text/html', body:SANITIZED_ATTENDANCE_PAGE })
      }
      if (u.pathname === '/portal/session/start') {
        return r.fulfill({ status:410, json:{ reason:'portal_google_required' } })
      }
      return r.fulfill({ status:503, json:{ error:'Simulated outage' } })
    })
    try {
      await page.goto('https://arch.test/')
      const shot = async name => {
        await page.screenshot({ animations:'disabled', path:join(tmpdir(),'arch-'+name+width+'.png') })
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      }
      const button = name => page.getByRole('button',{name, exact:true}).first()
      await page.getByLabel('SRM NetID or email').waitFor()
      await shot('welcome')
      if (width === 1366) {
        await page.getByLabel('Card style').selectOption('sunset')
        await page.locator('.student-pass[data-palette="sunset"]').waitFor()
        const card = page.locator('.student-pass-hang')
        await card.hover()
        const box = await card.boundingBox()
        await page.mouse.down()
        await page.mouse.move(box.x + box.width / 2 + 32, box.y + box.height / 2 + 8)
        assert((await card.boundingBox()).x > box.x + 5)
        await page.mouse.up()
        await button('Tug lanyard').click()
      }
      if (width === 375) {
        await button('Plan offline').click()
        await page.getByRole('dialog').locator('textarea').fill('17/25')
        await button('Calculate').click()
        await page.getByText(/Attend 7 more/).waitFor()
        await page.keyboard.press('Escape')
        assert.deepEqual(requests, [])
      }
      await page.getByLabel('SRM NetID or email').fill('demo0123')
      await button('Continue').click()
      await page.getByLabel('Academia password', { exact: true }).fill('fixture')
      if (width === 900) await page.getByRole('checkbox', { name:/Auto re-login/ }).check()
      await shot('password')
      const start = Date.now()
      await button('Sign in').click()
      await button('Attendance').waitFor()
      console.log(width, 'mock login to dashboard ms', Date.now()-start, 'third-party hosts', external, 'requests', requests)
      assert.deepEqual(external, [])
      await button('Attendance').click()
      if (width === 390) {
        await button('Retry sync').waitFor()
        await shot('empty')
      } else {
        await page.getByText('Test Theory', { exact: true }).waitFor()
        await shot('attendance')
        await button('Leave planner').click()
        await page.getByLabel('Planned leaves').fill('2')
        assert.match(await page.locator('.attendance-planner-stats').innerText(), /75%/)
        await page.keyboard.press('Escape')
      }
      await page.locator('main button').filter({ hasText: 'Student Portal' }).first().click()
      const dialog = page.getByRole('dialog')
      const password = dialog.getByLabel('Student Portal password')
      const official = dialog.getByRole('link', { name: /Open Student Portal/ })
      await official.waitFor()
      assert.equal(new URL(await official.getAttribute('href')).origin, 'https://sp.srmist.edu.in')
      if (legacy) {
        await password.waitFor()
        await password.fill('fixture')
        await button('Connect & sync').click()
        await password.waitFor({ state: 'detached' })
        assert.equal(requests.filter(x => x.startsWith('/portal/session')).length, 1)
      } else {
        assert.equal(await password.count(), 0)
        assert.equal(requests.some(x => x.startsWith('/portal/session')), false)
      }
      await dialog.locator('summary').click()
      await dialog.locator('textarea').fill('17/25')
      await button('Calculate').click()
      await dialog.getByText(/Attend 7 more/).waitFor()
      await shot('planner')
      await page.keyboard.press('Escape')
      if (width === 1366) {
        for (const name of ['Marks', 'Calendar', 'Timetable', 'Mess', 'Community', 'Papers', 'Portal', 'Profile']) {
          await button(name).click()
          assert((await page.locator('main').innerText()).trim().length > 0, name)
          await shot(name)
        }
        const themes = page.getByLabel('Choose theme')
        for (const value of await themes.locator('option').evaluateAll(o => o.map(e => e.value))) {
          await themes.selectOption(value)
          await page.locator('html.theme-' + value).waitFor()
        }
        await themes.selectOption('light')
        await button('Home').click()
        await button('Choose day order').waitFor()
        await shot('home-light')
        await button('Choose day order').click()
        await page.getByRole('dialog').getByRole('button', { name: 'Day 2' }).click()
        await page.getByText('Timetable unavailable', { exact:true }).last().waitFor()
        await button('Profile').click()
        await button('Sign out').click()
        await page.getByLabel('SRM NetID or email').waitFor()
      }
      assert.equal(requests.filter(p => p === '/proxy/page/My_Attendance').length, 1)
      assert.deepEqual(external, [])
      if (width === 900) {
        await page.waitForFunction(() => localStorage.getItem('academia.credentials.v1'))
        rejectAttendance = true
        // Two consecutive 401s after an opted-in login must never create a loop.
        const secondFailure = page.waitForResponse(r => r.url().endsWith('My_Attendance') && logins === 2)
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await secondFailure
        await button('Sign in again').waitFor()
        const wake = page.waitForResponse(r => r.url().endsWith('My_Attendance'))
        await page.evaluate(() => window.dispatchEvent(new Event('focus')))
        await wake
        await button('Sign in again').waitFor()
        assert.equal(logins, 2)
        await button('Sign in again').click()
        await page.getByLabel('SRM NetID or email').waitFor()
        assert.equal(await page.evaluate(() => localStorage.getItem('academia.credentials.v1')), null)
      }
      assert.deepEqual(errors,[])
      console.log('Passed', width, 'px')
    } catch (error) {
      console.log(await page.locator('body').innerText().then(s => s.slice(0,900)), errors)
      throw error
    } finally { await page.close() }
  }
  await checkOfflineReload()
} finally { await browser.close() }

// Use a fresh origin with the actual production service worker and only build files.
async function checkOfflineReload() {
  const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.svg':'image/svg+xml', '.webmanifest':'application/manifest+json', '.png':'image/png' }
  const files = new Map(readdirSync('dist', { recursive:true, withFileTypes:true })
    .filter(file => file.isFile())
    .map(file => {
      const path = join(file.parentPath, file.name)
      return ['/' + relative('dist', path).replaceAll('\\','/'), path]
    }))
  const server = createServer((req,res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const file = files.get(path === '/' ? '/index.html' : path)
    if (!file) return res.writeHead(404).end()
    res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream')
    res.end(readFileSync(file))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const page = await browser.newPage({ viewport:{ width:375,height:812 } })
  page.setDefaultTimeout(12000)
  try {
    await page.goto('http://127.0.0.1:' + server.address().port)
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null)
    const cachedPaths = await page.evaluate(async () => {
      const keys = await caches.keys()
      const requests = await Promise.all(keys.map(async key => (await caches.open(key)).keys()))
      return requests.flat().map(request => new URL(request.url).pathname)
    })
    for (const icon of ['/apple-touch-icon.png', '/pwa-192.png', '/pwa-512.png', '/pwa-maskable-512.png']) {
      assert(cachedPaths.includes(icon), 'Offline icon missing ' + icon)
    }
    assert(!cachedPaths.some(path => path.startsWith('/readme/') || path.includes('card-back-note')))
    await page.context().setOffline(true)
    const response = await page.reload()
    assert(response.fromServiceWorker())
    await page.getByRole('button', { name:'Plan offline', exact:true }).click()
    await page.locator('textarea').fill('17/25')
    await page.getByRole('button', { name:'Calculate' }).click()
    await page.getByText(/Attend 7 more/).waitFor()
    console.log('Passed offline PWA reload and planner')
  } finally {
    await page.close()
    server.close()
  }
}
