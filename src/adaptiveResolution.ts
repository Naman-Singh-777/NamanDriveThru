import type { WebGLRenderer } from 'three'

// Keeps the frame rate smooth on weaker GPUs by trading a little sharpness for speed, and only
// when it has to. The game starts at full resolution. If frames keep taking longer than a 42 fps
// budget it steps the render resolution down (two small steps, never below 80%), and if the
// machine then runs comfortably for a good while it steps back up. A step that just failed is not
// retried for a minute, so it settles instead of flip-flopping. Only the canvas resolution
// changes: the page layout, the camera and everything drawn stay exactly the same.

const STEPS = [1, 0.9, 0.8] // fractions of the starting pixel ratio: never below 80% of full
const WINDOW = 40 // frames averaged before a decision
const SLOW_MS = 24 // average above this (under ~42 fps) is too slow
const FAST_MS = 18 // average under this (~56 fps or better) is comfortable
const DOWN_COOLDOWN_MS = 1200
const UP_AFTER_MS = 8000 // comfortable for this long before trying a step up
const RETRY_FAILED_MS = 60000

export interface AdaptiveResolution {
  /** Call once per rendered frame with the browser's frame timestamp (ms). */
  frame(now: number): void
}

export function createAdaptiveResolution(renderer: WebGLRenderer, basePixelRatio: number): AdaptiveResolution {
  const ratios = STEPS.map((f) => Math.max(0.75, basePixelRatio * f)).filter((r, i, a) => i === 0 || r < a[i - 1] - 0.02)
  let level = 0
  let last = -1
  const window: number[] = []
  let lastChange = -Infinity
  let comfortableSince = -1
  const failedAt: number[] = []

  const apply = (next: number, now: number): void => {
    level = next
    renderer.setPixelRatio(ratios[level])
    lastChange = now
    window.length = 0
    comfortableSince = -1
  }

  return {
    frame(now: number): void {
      const dt = last < 0 ? 0 : now - last
      last = now
      // Ignore the first frame, a hidden tab or a very long pause: they say nothing about the GPU.
      if (dt <= 0 || dt > 700) {
        window.length = 0
        return
      }
      window.push(dt)
      if (window.length < WINDOW) return
      // Average without the slowest tenth of the frames, so a hitch or two (a shader compiling,
      // a tab switch) does not read as "this GPU is too slow".
      const sorted = window.slice().sort((x, y) => x - y)
      const keep = sorted.length - Math.floor(sorted.length / 10)
      let sum = 0
      for (let i = 0; i < keep; i++) sum += sorted[i]
      const avg = sum / keep
      window.length = 0

      if (avg > SLOW_MS && level < ratios.length - 1 && now - lastChange > DOWN_COOLDOWN_MS) {
        failedAt[level] = now // the level we are leaving was too heavy
        apply(level + 1, now)
        return
      }
      if (avg < FAST_MS && level > 0) {
        if (comfortableSince < 0) comfortableSince = now
        const sinceFail = now - (failedAt[level - 1] ?? -Infinity)
        if (now - comfortableSince >= UP_AFTER_MS && sinceFail > RETRY_FAILED_MS) apply(level - 1, now)
      } else {
        comfortableSince = -1
      }
    }
  }
}
