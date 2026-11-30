// Records docs/images/live.gif: the Live page watching the C chamber simulator etch a wafer with a fault in it, and
// the run page naming what the detectors caught.
//
//   node e2e/record-live.mjs [app url] [simulator binary]
//
// It needs ChamberWatch serving the web app with a writable API at the URL, by default the preview server on 4173
// passing /api to a backend (`CHAMBERWATCH_API=http://localhost:18080 npx vite preview`), and the simulator built
// (`make` in chamber-sim). A live baseline has to be learned before anything can be judged against it, and it
// learns the way the public one does, from the first three wafers of ten lots, so the script first streams those 30
// clean wafers, off camera, as fast as the simulator runs. Then it films wafer 4 of LOT, 19 by default, whose seeded
// fault is the SF6 flow, Gas 5, stuck at 61% of its setpoint from 170.2 s, and the run page it is stored as. It
// keeps the frames Chrome's screencast sends, with the time each was painted, and ffmpeg turns them into a GIF.
//
// Every run it streams is stored, like any live run. A wafer streamed again is not stored again: its stored run is
// found, nothing is rescored, and the Live page shows that old run as the last wafer it recorded all the same. So the
// script refuses to film a wafer that is already stored, since the film would pass an old run off as one stored on
// camera, and checks that the run the film ends on is that wafer before it writes the GIF. To film it again, use a
// fresh database with the public wafers loaded, or delete that run by hand: its rows in `sample` have no foreign key
// to it, so they go first, and the rest go with the run.

import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'

const APP = (process.argv[2] ?? 'http://localhost:4173').replace(/\/$/, '')
const BINARY = resolve(process.argv[3] ?? defaultBinary())
const OUT = resolve(import.meta.dirname, '../../docs/images/live.gif')

/** The port the Live page's Record button connects to, so the simulator has to listen on this one. */
const PORT = 5610

const SEED = 7
const LOT = Number(process.env.LOT ?? 19)
const WAFER = 4

/** The key the backend stores the filmed wafer under (RunKey.live). */
const FILMED_KEY = `LIVE-s${SEED}-L${LOT}-W${String(WAFER).padStart(2, '0')}`

/** A clean wafer streams in about a second, so this long without a stored run means the recording was lost. */
const CLEAN_LIMIT_MS = 120_000

/** A simulator has sent its whole wafer by the time the run is stored, so this long still running means it hung. */
const EXIT_LIMIT_MS = 30_000

/** The clean wafers the live baseline learns from: wafers 1 to 3 of lots 1 to 10, as the public baseline has. */
const CLEAN = Array.from({ length: 10 }, (_, lot) => [1, 2, 3].map((wafer) => [lot + 1, wafer])).flat()

/** How much faster than real time the filmed wafer etches: its 10 minutes play in about 10 seconds of film. */
const FILMED_RATE = 60

/** The GIF lasts GIF_SPEED times as long as the filming did, at GIF_FPS frames a second, GIF_WIDTH pixels wide. */
const GIF_SPEED = 0.6
const GIF_FPS = 8
const GIF_WIDTH = 960

const VIEWPORT = { width: 1280, height: 860 }

/** How long the page takes to glide down to the figures that name the fault, in seconds of the finished GIF. */
const SCROLL_S = 0.96

function defaultBinary() {
  const base = resolve(import.meta.dirname, '../../chamber-sim/build/chamber-sim')
  return existsSync(`${base}.exe`) ? `${base}.exe` : base
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Holds the camera still for this many seconds of the finished GIF, which plays the film faster than it was shot. */
const hold = (seconds) => sleep((seconds * 1000) / GIF_SPEED)

async function api(path, init = {}) {
  const response = await fetch(APP + path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
  })
  if (!response.ok) {
    throw new Error(`${path} answered ${response.status}: ${await response.text()}`)
  }
  return response.json()
}

/**
 * Starts the simulator for one wafer and resolves once it is listening. It rejects if the simulator exits first, as it
 * does when it cannot listen, so a failed start is reported instead of waited on for ever.
 */
function simulate(lot, wafer, rate, fault) {
  const args = [`--port=${PORT}`, `--rate=${rate}`, `--seed=${SEED}`, `--lot=${lot}`, `--wafer=${wafer}`]
  const child = spawn(BINARY, fault ? [...args, '--fault=random'] : args, { stdio: ['ignore', 'pipe', 'inherit'] })
  return new Promise((listening, failed) => {
    child.once('error', failed)
    child.once('exit', (code, signal) => {
      failed(new Error(`the simulator ${code === null ? `was ended by ${signal}` : `exited with ${code}`} before it listened on ${PORT}`))
    })
    child.stdout.once('data', () => listening(child))
  })
}

/**
 * Resolves once the simulator has ended, by exiting or by a signal, which leaves no exit code. It rejects if the
 * simulator is still running EXIT_LIMIT_MS later, so a hung one is reported rather than waited on for ever.
 */
function exited(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve()
  }
  return new Promise((done, failed) => {
    const limit = setTimeout(() => {
      failed(new Error(`the simulator was still running ${EXIT_LIMIT_MS / 1000} s after its run was stored`))
    }, EXIT_LIMIT_MS)
    child.once('exit', () => {
      clearTimeout(limit)
      done()
    })
  })
}

/**
 * Ends the simulator if a failed step left it running. It would outlive this script, and on Windows the next run's
 * simulator binds the same port beside it, so the next recording could take the old simulator's wafer.
 */
function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill()
  }
}

/** Waits until the recording that was just started has stored its run, or says why it did not. */
async function recorded() {
  const deadline = Date.now() + CLEAN_LIMIT_MS
  for (;;) {
    const session = await api('/api/live/session')
    if (!session.recording && (session.stored !== null || session.failure !== null)) {
      if (session.failure !== null) {
        throw new Error(`the recording stopped: ${session.failure}`)
      }
      return session.stored
    }
    if (Date.now() > deadline) {
      throw new Error(`no run was stored within ${CLEAN_LIMIT_MS / 1000} s; the session reads ${JSON.stringify(session)}`)
    }
    await sleep(250)
  }
}

async function streamClean(lot, wafer) {
  const simulator = await simulate(lot, wafer, 0, false)
  try {
    await api('/api/live/start', { method: 'POST', body: JSON.stringify({ host: '127.0.0.1', port: PORT }) })
    const stored = await recorded()
    await exited(simulator)
    return stored
  }
  finally {
    stop(simulator)
  }
}

/** Scrolls the page so the top of the element sits a little under the top of the window, easing in and out. */
function glide(locator, seconds) {
  return locator.evaluate((element, ms) => new Promise((done) => {
    const from = window.scrollY
    const to = Math.min(from + element.getBoundingClientRect().top - 16, document.documentElement.scrollHeight - window.innerHeight)
    const start = performance.now()
    const step = (now) => {
      const t = Math.min((now - start) / ms, 1)
      window.scrollTo(0, from + (to - from) * (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2))
      if (t < 1) {
        requestAnimationFrame(step)
      }
      else {
        done()
      }
    }
    requestAnimationFrame(step)
  }), seconds * 1000)
}

/**
 * Starts keeping the frames Chrome's screencast sends, as PNGs in the folder, with the time each was painted: about
 * one per paint, as long as each is acknowledged before the next. Playwright's own video recorder takes JPEG frames
 * from this same screencast and squeezes them into a 1 Mbit/s WebM, which can flash a smeared frame on a still page.
 * The browser sends a frame only when the page changes, so a still page is one frame, and a still page can take about
 * a second to send its first; filming starts once it has. Resolves to a function that stops and returns the frames and
 * the time filming stopped, in seconds on the same clock as the frames' times.
 */
async function screencast(page, dir) {
  const cdp = await page.context().newCDPSession(page)
  const frames = []
  const first = Promise.withResolvers()
  cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    const name = `${String(frames.length).padStart(5, '0')}.png`
    writeFileSync(join(dir, name), Buffer.from(data, 'base64'))
    // the protocol lets a browser leave the paint time out; the time the frame arrived is on the same clock
    frames.push({ name, at: metadata.timestamp ?? Date.now() / 1000 })
    first.resolve()
    // the browser sends the next frame only once this one is acknowledged; the acknowledgement can fail once the
    // browser is closing, and then nothing more is owed for the frame
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
  })
  await cdp.send('Page.startScreencast', { format: 'png', maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height })
  await Promise.race([first.promise, sleep(10_000).then(() => {
    throw new Error('the browser sent no frame within 10 s of filming starting')
  })])
  return async () => {
    await cdp.send('Page.stopScreencast')
    return { frames, end: Date.now() / 1000 }
  }
}

/**
 * The frame each frame of the GIF shows: the one that was on screen at that moment of the filming. Frames come as
 * the page changes, as often as 60 a second while it scrolls and none while it is still, and the GIF needs GIF_FPS a
 * second while lasting GIF_SPEED times as long as the filming did.
 */
function gifFrames(frames, end) {
  const start = frames[0].at
  const count = Math.floor((end - start) * GIF_SPEED * GIF_FPS) + 1
  return Array.from({ length: count }, (_, index) => {
    const moment = start + index / (GIF_SPEED * GIF_FPS)
    return frames.findLast((frame) => frame.at <= moment).name
  })
}

/**
 * Films the wafer into the folder. Filming starts once the Live page is ready to record with its web fonts in, so the
 * GIF's first frame, the poster GitHub shows before it plays, is that page. Returns the run it was stored as, the
 * frames and the time filming stopped.
 */
async function film(dir) {
  const browser = await chromium.launch()
  try {
    const page = await (await browser.newContext({ viewport: VIEWPORT, colorScheme: 'light' })).newPage()
    await page.goto(`${APP}/live`)
    const record = page.getByRole('button', { name: `Record from 127.0.0.1:${PORT}` })
    await page.getByRole('heading', { level: 1, name: 'Nothing is being etched.' }).waitFor()
    await record.and(page.locator(':enabled')).waitFor()
    await page.evaluate(async () => {
      await document.fonts.ready
    })
    const stopFilming = await screencast(page, dir)
    await hold(1.5)

    const simulator = await simulate(LOT, WAFER, FILMED_RATE, true)
    const outcome = page.getByRole('region', { name: 'The last wafer it recorded' })
    // a recording that stops without a run says why in the header instead
    const stopped = page.locator('header.answer').getByRole('alert')
    try {
      await record.click()
      await page.getByRole('heading', { level: 1, name: 'A wafer is being etched now.' }).waitFor()
      await outcome.or(stopped).waitFor({ timeout: 180_000 })
      if (await stopped.isVisible()) {
        throw new Error(`the recording stopped: ${await stopped.textContent()}`)
      }
      await exited(simulator)
    }
    finally {
      stop(simulator)
    }
    await hold(2)

    await outcome.getByRole('link', { name: 'Open its page' }).click()
    await page.getByRole('region', { name: 'Every channel against the limit' }).waitFor()
    await page.getByRole('heading', { level: 2, name: 'How unusual' }).waitFor()
    await hold(2.5)
    // from the timeline to the top of the ranking: when the flow left its range, when the fault went in, the verdict
    // on whether it was caught, and the foreline pressure ranked under it
    await glide(page.getByRole('region', { name: 'When channels left their range' }), SCROLL_S / GIF_SPEED)
    await hold(3.5)
    const { frames, end } = await stopFilming()

    const run = { id: page.url().split('/').pop(), headline: await page.getByRole('heading', { level: 1 }).textContent() }
    return { run, frames, end }
  }
  finally {
    await browser.close()
  }
}

async function main() {
  if (!Number.isInteger(LOT) || LOT < 1) {
    throw new Error(`LOT has to be a lot number, not "${process.env.LOT}"`)
  }
  if (!existsSync(BINARY)) {
    throw new Error(`no simulator at ${BINARY}; run make in chamber-sim`)
  }
  const settings = await api('/api/settings')
  if (settings.readOnly) {
    throw new Error('this ChamberWatch is read-only, so it cannot record live runs')
  }
  const live = await api('/api/runs?source=LIVE')
  if (live.runs.some((run) => run.key === FILMED_KEY)) {
    throw new Error(`${FILMED_KEY} is already stored, so the film would pass that old run off as new; the top of this script says how to film it again`)
  }
  for (const [lot, wafer] of CLEAN) {
    await streamClean(lot, wafer)
  }
  console.log(`${CLEAN.length} clean wafers stored or found`)
  const dir = mkdtempSync(join(tmpdir(), 'chamberwatch-live-'))
  try {
    const { run, frames, end } = await film(dir)
    // the refusal above trusts FILMED_KEY to be the key the wafer is stored under, so check it before writing the GIF
    const { key } = await api(`/api/runs/${run.id}`)
    if (key !== FILMED_KEY) {
      throw new Error(`the film ends on run ${run.id}, ${key}, not on ${FILMED_KEY}`)
    }
    const sequence = join(dir, 'gif')
    mkdirSync(sequence)
    gifFrames(frames, end).forEach((name, index) => {
      copyFileSync(join(dir, name), join(sequence, `${String(index).padStart(5, '0')}.png`))
    })
    // no dithering: the pages are flat colors
    const filter = `scale=${GIF_WIDTH}:-1:flags=lanczos,split[a][b];`
      + '[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle'
    const ffmpeg = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(GIF_FPS), '-i', join(sequence, '%05d.png'),
      '-vf', filter, '-loop', '0', OUT], { stdio: 'inherit' })
    if (ffmpeg.status !== 0) {
      throw new Error('ffmpeg could not make the GIF')
    }
    console.log(`filmed run ${run.id}, "${run.headline}" in ${frames.length} frames; wrote ${OUT}`)
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

await main()
