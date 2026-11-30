import { expect, test } from '@playwright/test'
import { serveApi } from './api.ts'
import { stat } from './locators.ts'

test('watches a wafer being etched and links to the run it stored', async ({ page }) => {
  await serveApi(page)
  await page.goto('/live')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
  await expect(page.locator('.answer-next')).toHaveText('Start the chamber simulator, then record from it here.')
  await expect(page).toHaveTitle('Live · ChamberWatch')
  await expect(page.getByRole('button', { name: 'Stop recording' })).toBeDisabled()
  // with nothing recorded yet, how to start the simulator is the one next step, so it shows
  const how = page.locator('details.live-how')
  await expect(how).toHaveAttribute('open')
  await expect(how).toContainText('chamber-sim --port=5610')
  await expect(page.getByRole('button', { name: 'Plant a fault: cut Gas 5 flow to 36%' })).toBeDisabled()

  await page.getByRole('button', { name: /Record from/ }).click()

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('A wafer is being etched now.')
  await expect(page.getByRole('button', { name: /Gas 5 flow to 36%/ })).toBeEnabled()
  await expect(how).not.toHaveAttribute('open')
  // the three stats say which wafer, which cycle and how long, so no lead under the h1 says it again
  await expect(stat(page, 'Wafer')).toHaveText('LIVE-s7-L1-W01')
  await expect(page.locator('.answer-next')).toHaveCount(0)
  await expect(stat(page, 'Step')).toHaveText('ETCH_SF6')
  await expect(page.locator('.stat').filter({ hasText: 'Step' }).locator('.stat-detail')).toHaveText('Cycle 12 of 100')
  await expect(page.locator('.stat').filter({ hasText: 'Samples' }).locator('.stat-detail')).toHaveText('128.0 s')
  // the h1 says whether it streams, so the Wafer stat has no detail, and its value still lines up with the others
  await expect(page.locator('.stat').filter({ hasText: 'Wafer' }).locator('.stat-detail')).toHaveCount(0)
  const tops = await page.locator('.figure').first().locator('.stat').evaluateAll((stats) => stats.map((one) => ({
    label: Math.round(one.querySelector('dt')?.getBoundingClientRect().top ?? -1),
    value: Math.round(one.querySelector('.stat-value')?.getBoundingClientRect().top ?? -1),
  })))
  expect(new Set(tops.map((top) => top.label)).size).toBe(1)
  expect(new Set(tops.map((top) => top.value)).size).toBe(1)

  // the page polls while it streams, and the stand-in answers with the finished run next
  await expect(page.getByRole('heading', { level: 2, name: 'The last wafer it recorded' })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
  await expect(page.locator('.answer-next')).toHaveText('The last wafer it recorded, LIVE-s7-L1-W01, is stored as a run.')
  await expect(stat(page, 'Fault put in')).toHaveText('Gas flow stuck low')
  await expect(stat(page, 'Alignment')).toHaveText('ALIGNED')
  await expect(page.getByRole('link', { name: 'open its page' })).toHaveAttribute('href', '/runs/4242')
  // the lead says the run is stored, so the line under the figure's title says only where to look
  await expect(page.getByRole('region', { name: 'The last wafer it recorded' }).locator('.figure-answer'))
    .toHaveText('Open its page to see what the detectors made of it.')
  expect(await page.locator('.figure.numbered h2').allTextContents()).toEqual(['The chamber now', 'The last wafer it recorded'])
})

test('a read-only ChamberWatch says it does not record live runs', async ({ page }) => {
  await serveApi(page, { readOnly: true })
  // hold the settings back, to see the page before it knows whether this instance records
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route((url) => url.pathname === '/api/settings', async (route) => {
    await held
    await route.fallback()
  })
  await page.goto('/live')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
  // until the settings arrive it says neither how to record nor that it cannot
  await expect(page.locator('.answer-next')).toHaveCount(0)
  release()

  await expect(page.locator('.answer-next')).toHaveText('This ChamberWatch is read-only, so it does not record live runs.')
  // the lead says it, so the figure under it does not say it again
  await expect(page.getByText('This ChamberWatch is read-only, so it does not record live runs.')).toHaveCount(1)
  // it cannot record, so the instructions for starting the simulator stay closed
  await expect(page.locator('details.live-how')).not.toHaveAttribute('open')
  await expect(page.getByRole('button', { name: /Record from/ })).toHaveCount(0)
})

test('says why the chamber could not be reached, with a way to ask again', async ({ page }) => {
  await serveApi(page)
  let fail = true
  await page.route((url) => url.pathname === '/api/live/session', (route) => (fail
    ? route.fulfill({ status: 502, contentType: 'application/problem+json', body: JSON.stringify({ title: 'Bad Gateway', detail: 'the server is restarting' }) })
    : route.fallback()))
  await page.goto('/live')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The live session did not load.')
  await expect(page.locator('header.answer').getByRole('status')).toHaveText('The live session did not load.')
  // the h1 says the session did not load, so the panel under it gives only what the API said and the way to ask again
  await expect(page.getByRole('alert').locator('p')).toHaveText(['the server is restarting'])
  await expect(page.getByRole('alert').locator('.state-title')).toHaveCount(0)
  fail = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
})

test('keeps up with a session that answers more slowly than the page polls', async ({ page }) => {
  await serveApi(page)
  let slow = false
  await page.route((url) => url.pathname === '/api/live/session', async (route) => {
    if (slow && route.request().method() === 'GET') {
      await new Promise((resolve) => setTimeout(resolve, 800))
    }
    // a poll the page gave up on has nothing left to answer
    await route.fallback().catch(() => undefined)
  })
  await page.goto('/live')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
  slow = true

  await page.getByRole('button', { name: /Record from/ }).click()

  await expect(page.getByRole('heading', { level: 2, name: 'The last wafer it recorded' })).toBeVisible({ timeout: 10_000 })
})

test('announces the answer, not the clock that ticks under it', async ({ page }) => {
  await serveApi(page)
  await page.goto('/live')
  const header = page.locator('header.answer')
  const status = header.getByRole('status')

  // until the session first loads, the skeleton's "Loading live chamber" is a second status in the header, and a strict
  // locator that finds two fails at once instead of waiting
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
  await expect(status).toHaveText('Nothing is being etched.')
  await expect(header).not.toHaveAttribute('aria-live')
  await page.getByRole('button', { name: /Record from/ }).click()

  await expect(status).toHaveText('A wafer is being etched now.')
  // the cycle and the time tick in the stats, plain text read when the reader gets to them
  await expect(page.locator('.stat').filter({ hasText: 'Samples' }).locator('.stat-detail')).toHaveText(/ s$/)
  await expect(header.locator('[aria-live]')).toHaveCount(0)
  await expect(page.locator('.stats [aria-live]')).toHaveCount(0)
})

test('says a recording stopped without a run, and why', async ({ page }) => {
  await serveApi(page)
  await page.route((url) => url.pathname === '/api/live/session', (route) => route.fulfill({
    json: { recording: false, run: 'LIVE-s7-L1-W02', state: null, cycle: 40, samples: 1200, timeS: 240, stored: null, failure: 'the simulator closed the connection' },
  }))
  await page.goto('/live')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('The last recording stopped.')
  // the reason sits in the header, under the lead it explains, not in a figure of its own below the chamber
  const header = page.locator('header.answer')
  await expect(header.locator('.answer-next')).toHaveText('It stored no run.')
  const alert = header.getByRole('alert')
  await expect(alert).toHaveText('the simulator closed the connection')
  await expect(page.getByRole('region', { name: 'The last recording stopped' })).toHaveCount(0)
  await expect(page.locator('.figure.numbered h2')).toHaveText(['The chamber now'])
  const reason = await alert.boundingBox()
  const chamber = await page.getByRole('region', { name: 'The chamber now' }).boundingBox()
  expect((reason?.y ?? 0) + (reason?.height ?? 0)).toBeLessThan(chamber?.y ?? 0)
})

test('the live page is reachable from every page', async ({ page }) => {
  await serveApi(page)
  await page.goto('/')

  await page.getByRole('link', { name: 'Live', exact: true }).click()

  await expect(page).toHaveURL(/\/live$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is being etched.')
})

for (const width of [320, 375]) {
  test(`fits the live page on a ${width}px phone without sideways scroll`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await serveApi(page)
    await page.goto('/live')

    await expect(page.getByRole('button', { name: /Record from/ })).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  })
}

test('says nothing is at an address the app has no page for', async ({ page }) => {
  await serveApi(page)
  await page.goto('/nowhere')

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nothing is at this address.')
  await expect(page).toHaveTitle('Not found · ChamberWatch')
  await page.getByRole('link', { name: 'Back to the runs' }).click()
  await expect(page).toHaveURL(/\/$/)
})
