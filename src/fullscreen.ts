// Fullscreen: entered from one button before the loading page, kept by every later click or
// tap, left with three Escapes.
//
// Browsers only allow fullscreen from a user gesture, and asking for it on the very first
// click anywhere collided with the buttons under that click. So the first entry comes from
// its own small button (#ld-fs) on a gate that sits in front of the loading page and is shown
// nowhere else. Once the visitor has been in fullscreen, every click or tap also counts as a
// check, on top of doing whatever it normally does: if the page is not fullscreen and the
// visitor did not leave on purpose, that click puts it back. Leaving on purpose means
// pressing Escape the required number of times (three), which is also the only exit that
// is final. Escape is also how a menu closes, so a single Escape must never throw the
// visitor out: where the Keyboard Lock API exists (Chromium, while fullscreen) Escape is
// delivered to the page instead of the browser, and this module counts presses: three
// within a short window leave fullscreen, a lone press does nothing here. An Escape that
// closes a menu is never counted. Browsers without Keyboard Lock (Firefox, Safari) reserve
// Escape for themselves and cannot be counted, so there any exit counts as a deliberate one
// and nothing pulls the visitor back in.

const ESC_PRESSES_TO_EXIT = 3
const ESC_WINDOW_MS = 2200
// An exit this soon after an Escape key press is that Escape (a long press, or a browser
// that does not hand Escape to the page), not an accident.
const NATIVE_ESC_MS = 900

type LockableKeyboard = { lock?: (codes?: string[]) => Promise<void>; unlock?: () => void }

export function initFullscreen(isOverlayBusy: () => boolean): void {
  const root = document.documentElement
  const button = document.getElementById('ld-fs') as HTMLButtonElement | null
  const gate = document.getElementById('fs-gate')
  // Hand the loading page over once the gate is answered (or when there is nothing to ask).
  const openLoading = (): void => {
    gate?.remove()
    const loading = document.getElementById('loading')
    loading?.querySelectorAll('[inert]').forEach((el) => el.removeAttribute('inert'))
    if (loading && !loading.classList.contains('is-touch')) {
      const skip = document.getElementById('ld-skip') as HTMLButtonElement | null
      const next = document.getElementById('ld-next') as HTMLButtonElement | null
      ;(skip && !skip.hidden ? skip : next)?.focus({ preventScroll: true })
    }
  }
  if (!document.fullscreenEnabled || typeof root.requestFullscreen !== 'function') {
    openLoading()
    return
  }
  button?.focus({ preventScroll: true })

  const keyboard = (navigator as Navigator & { keyboard?: LockableKeyboard }).keyboard
  let enteredOnce = false // fullscreen has been established at least once
  let leftOnPurpose = false // the visitor chose to leave: clicks no longer pull them back
  let ourExit = false // the exit below came from our own three-Escape count
  let lockActive = false // Escape is being delivered to the page, so a lone press never exits
  let requesting = false
  let lastEscAt = -Infinity
  let presses = 0
  let pressTimer: number | undefined
  let hintEl: HTMLElement | null = null
  let hintTimer: number | undefined

  const request = (): void => {
    if (requesting || document.fullscreenElement) return
    requesting = true
    const done = (): void => {
      requesting = false
    }
    try {
      Promise.resolve(root.requestFullscreen({ navigationUI: 'hide' })).then(done, done)
    } catch {
      done()
    }
  }

  // The gate button is the one place fullscreen is asked for. It opens the loading page whatever
  // the browser answers, so a refusal never traps the visitor on the gate.
  button?.addEventListener('click', () => {
    request()
    openLoading()
  })

  // Every click or tap is a fullscreen check once the visitor has been in fullscreen. It only
  // reads the event (no preventDefault / stopPropagation), and a mouse click asks on the click
  // itself, after the press and release have already gone to their target, so the click still
  // does its normal job. A touch or pen contact is a user gesture when it is released.
  const check = (e: Event): void => {
    if (!enteredOnce || leftOnPurpose || document.fullscreenElement) return
    if (e.type === 'pointerup' && (e as PointerEvent).pointerType === 'mouse') return
    request()
  }
  window.addEventListener('click', check, { capture: true, passive: true })
  window.addEventListener('pointerup', check, { capture: true, passive: true })

  const hint = (text: string): void => {
    if (!hintEl) {
      hintEl = document.createElement('div')
      hintEl.setAttribute('role', 'status')
      hintEl.setAttribute('aria-live', 'polite')
      hintEl.style.cssText =
        'position:fixed;left:50%;bottom:26px;z-index:80;transform:translate(-50%,8px);opacity:0;' +
        'pointer-events:none;padding:10px 18px;border-radius:999px;box-sizing:border-box;' +
        'max-width:calc(100vw - 36px);text-align:center;font:600 13px/1.2 system-ui,sans-serif;' +
        'letter-spacing:0.04em;color:#eaf2ff;background:rgba(14,22,34,0.55);' +
        'backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);' +
        'border:1px solid rgba(180,210,255,0.28);box-shadow:0 8px 24px rgba(0,0,0,0.4);' +
        'transition:opacity .18s ease,transform .18s ease;'
      document.body.appendChild(hintEl)
    }
    hintEl.textContent = text
    void hintEl.offsetWidth
    hintEl.style.opacity = '1'
    hintEl.style.transform = 'translate(-50%,0)'
    window.clearTimeout(hintTimer)
    hintTimer = window.setTimeout(hideHint, ESC_WINDOW_MS)
  }
  function hideHint(): void {
    if (!hintEl) return
    hintEl.style.opacity = '0'
    hintEl.style.transform = 'translate(-50%,8px)'
  }

  const resetPresses = (): void => {
    presses = 0
    window.clearTimeout(pressTimer)
    hideHint()
  }

  const leave = (): void => {
    ourExit = true
    resetPresses()
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
  }

  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) {
      enteredOnce = true
      leftOnPurpose = false
      ourExit = false
      // Deliver Escape to the page while fullscreen so a single press is ours.
      if (keyboard?.lock) {
        void keyboard.lock(['Escape']).then(
          () => {
            lockActive = true
          },
          () => {
            lockActive = false
          },
        )
      }
    } else {
      // Deliberate: our three Escapes, an Escape the browser took itself, or a browser that
      // cannot give us Escape at all. Anything else (F11, a system gesture, focus loss) is not,
      // and the next click or tap goes back in.
      const deliberate = ourExit || !lockActive || performance.now() - lastEscAt < NATIVE_ESC_MS
      if (deliberate) leftOnPurpose = true
      ourExit = false
      lockActive = false
      resetPresses()
      try {
        keyboard?.unlock?.()
      } catch {
        // nothing locked
      }
    }
  })

  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Escape') return
    lastEscAt = performance.now()
    if (e.repeat || !document.fullscreenElement) return
    // Closing (or opening) a menu is what this Escape is for: not counted.
    if (isOverlayBusy()) {
      resetPresses()
      return
    }
    presses++
    window.clearTimeout(pressTimer)
    if (presses >= ESC_PRESSES_TO_EXIT) {
      leave()
      return
    }
    pressTimer = window.setTimeout(resetPresses, ESC_WINDOW_MS)
    const left = ESC_PRESSES_TO_EXIT - presses
    hint(`Press Esc ${left} more time${left === 1 ? '' : 's'} to exit fullscreen`)
  })
}
