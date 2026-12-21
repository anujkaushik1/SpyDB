import { CancelError, Events } from '@wailsio/runtime'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Service as Updater, type Status } from '../bindings/github.com/anujkaushik1/SpyDB/updater'
import { errorMessage } from './Banner'
import { copyText } from './clipboard'
import { shouldOffer, watchUpdates } from './updateSchedule'
import { Spinner } from './icons'

// How far Go's Install has got (updater.Progress, sent as an event).
type Progress = { step: 'download' | 'install' | 'restart', percent: number }

// Mounted alongside App so navigation, open connections and full view
// never interrupt the timer. Pause it while the installer owns the dialog.
export default function UpdateCheck() {
  const [status, setStatus] = useState<Status | null>(null)
  const [installing, setInstalling] = useState(false)
  const dismissed = useRef<string | null>(null)

  useEffect(() => {
    if (installing) return
    return watchUpdates(Updater.Check, (next) => {
      if (!shouldOffer(next, dismissed.current)) return
      // A transient failure to read the policy mustn't unlock a required dialog.
      setStatus((current) => current?.required && !next.required ? current : next)
    })
  }, [installing])

  return status && <UpdateDialog status={status} onInstalling={setInstalling} onLater={() => {
    dismissed.current = status.latest
    setStatus(null)
  }} />
}

function UpdateDialog({ status, onLater, onInstalling }: { status: Status; onLater: () => void; onInstalling: (busy: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const el = dialog.current!
    // Above full-screen diagrams, editors and existing overlays. Older
    // WebKit still gets the fixed backdrop when showModal isn't available.
    if (el.showModal) el.showModal()
    else el.setAttribute('open', '')
    el.querySelector<HTMLElement>('.save-query-title')?.focus()
    return () => el.close?.()
  }, [])

  const [progress, setProgress] = useState<Progress | null>(null) // set while installing
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const running = useRef<ReturnType<typeof Updater.Install> | null>(null)

  useEffect(() => Events.On('spydb:update-progress', (e) => setProgress(e.data as Progress)), [])

  const installing = progress !== null
  const install = async () => {
    if (running.current) return
    onInstalling(true)
    setError(null)
    setProgress({ step: 'download', percent: 0 })
    const call = Updater.Install() // on success SpyDB quits and opens again
    running.current = call
    try {
      await call
    } catch (err) {
      if (!(err instanceof CancelError)) setError(errorMessage(err)) // Cancel: back to the question
      setProgress(null)
      onInstalling(false)
    } finally {
      running.current = null
    }
  }
  // Only while downloading: stopping the install itself could leave it half done.
  const cancel = () => running.current?.cancel()
  const copy = async () => {
    await copyText(status.command)
    setCopied(true)
  }
  const later = () => { if (!installing && !status.required) onLater() }

  const where = status.platform === 'mac' ? 'Terminal' : status.platform === 'windows' ? 'PowerShell' : 'a terminal'
  return (
    <dialog ref={dialog} className="palette-backdrop centered update-backdrop" role="alertdialog" aria-label="Update SpyDB"
            onMouseDown={later} onCancel={(e) => { e.preventDefault(); later() }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Escape') { e.preventDefault(); later() }
            }}>
      <div className="save-query update" onMouseDown={(e) => e.stopPropagation()}>
        <p className="save-query-title" tabIndex={-1}>
          {status.required ? `Update SpyDB to ${status.latest}` : `SpyDB ${status.latest} is out`}
        </p>
        <p className="save-query-note">
          You have {status.current}.{' '}
          {status.required
            ? 'This update is required: SpyDB can’t be used until it’s installed.'
            : 'Install it now? SpyDB restarts with it. Your saved connections and queries stay.'}
        </p>

        {!status.canInstall && (
          <>
            <p className="save-query-note">{status.problem} Install it from {where} instead, with:</p>
            <code className="update-command">{status.command}</code>
          </>
        )}
        {installing && (
          <p className="update-progress">
            <Spinner />
            {progress.step === 'download' && `Downloading… ${progress.percent}%`}
            {progress.step === 'install' && (status.platform === 'ubuntu'
              ? 'Installing… Type your password in the window that opens.'
              : 'Installing…')}
            {progress.step === 'restart' && (status.platform === 'windows'
              ? 'SpyDB closes to install it, then opens again in a few seconds…'
              : 'Restarting SpyDB…')}
          </p>
        )}
        {error && (
          <>
            <p className="delete-rows-error">{error}</p>
            {status.canInstall && (
              <>
                <p className="save-query-note">Or install it from {where}, with:</p>
                <code className="update-command">{status.command}</code>
              </>
            )}
          </>
        )}

        <div className="save-query-actions">
          {progress?.step === 'download' && <button type="button" className="btn btn-secondary btn-sm" onClick={cancel}>Cancel</button>}
          {status.required
            ? <button type="button" className="btn btn-secondary btn-sm" onClick={() => Updater.Quit()} disabled={installing}>Quit SpyDB</button>
            : <button type="button" className="btn btn-secondary btn-sm" onClick={later} disabled={installing}>Later</button>}
          {(!status.canInstall || error) && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={copy}>{copied ? 'Copied' : 'Copy command'}</button>
          )}
          {status.canInstall && (
            <button type="button" className="btn btn-primary btn-sm" onClick={install} disabled={installing}>
              {error ? 'Try again' : 'Install and restart'}
            </button>
          )}
        </div>
      </div>
    </dialog>
  )
}
