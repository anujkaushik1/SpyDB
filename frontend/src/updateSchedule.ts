import type { Status } from '../bindings/github.com/anujkaushik1/SpyDB/updater'

const FIVE_MINUTES = 5 * 60_000
const FOCUS_COOLDOWN = 60_000

type Check = () => PromiseLike<Status> & { cancel: () => void }

// One schedule for the window, independent of the active tab. A sleeping
// laptop can miss intervals, so check again when it wakes or reconnects.
export function watchUpdates(check: Check, offer: (status: Status) => void) {
  let request: ReturnType<Check> | null = null
  let lastCheck = -Infinity
  let stopped = false
  const poll = async () => {
    if (stopped || request) return
    lastCheck = Date.now()
    try {
      request = check()
      const status = await request
      if (!stopped && status.available) offer(status)
    } catch {
      // Offline or cancelled. The next check can try again.
    } finally {
      request = null
    }
  }
  const resume = () => {
    if (!document.hidden && Date.now() - lastCheck >= FOCUS_COOLDOWN) void poll()
  }
  const timer = window.setInterval(poll, FIVE_MINUTES)
  window.addEventListener('focus', resume)
  window.addEventListener('online', poll)
  document.addEventListener('visibilitychange', resume)
  void poll()
  return () => {
    stopped = true
    window.clearInterval(timer)
    window.removeEventListener('focus', resume)
    window.removeEventListener('online', poll)
    document.removeEventListener('visibilitychange', resume)
    request?.cancel()
  }
}

// Later applies to this release for this session. A change to the minimum
// can make that same release required even without a new tag.
export function shouldOffer(status: Status, dismissed: string | null) {
  return status.available && (status.required || status.latest !== dismissed)
}
