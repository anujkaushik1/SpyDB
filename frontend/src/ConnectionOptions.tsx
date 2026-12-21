import { useEffect, useState, type ChangeEvent, type ReactNode } from 'react'
import { FileService } from '../bindings/github.com/anujkaushik1/SpyDB'
import { sshErrors, type SshField, type SshValues } from './connectionSecurity'
import { EyeIcon, EyeOffIcon, FolderOpenIcon } from './icons'

// The rows under a connect form's fields: SSL and the SSH tunnel (Postgres,
// ClickHouse). Each row is a title, one line on what the choice does, and
// its control on the right; what the choice needs opens under it.

// Native file dialogs are in the desktop app only (FileService.Desktop);
// the browser build types paths. Asked once.
let desktopAnswer: Promise<boolean> | null = null
function useDesktop() {
  const [desktop, setDesktop] = useState(false)
  useEffect(() => {
    desktopAnswer ??= FileService.Desktop().then((yes) => yes, () => false)
    let live = true
    desktopAnswer.then((yes) => { if (live) setDesktop(yes) })
    return () => { live = false }
  }, [])
  return desktop
}

export function OptionRows({ children }: { children: ReactNode }) {
  return <div className="conn-options col-full">{children}</div>
}

// One row. The title is the control's label: a click on it toggles a
// switch, or focuses a select.
export function OptionRow({ title, note, controlId, control, open, children }: {
  title: string
  note: string
  controlId: string
  control: ReactNode
  open: boolean
  children?: ReactNode
}) {
  return (
    <div className={open ? 'conn-option open' : 'conn-option'}>
      <div className="conn-option-head">
        <label className="conn-option-text" htmlFor={controlId}>
          <span className="conn-option-title">{title}</span>
          <span className="conn-option-note">{note}</span>
        </label>
        {control}
      </div>
      {open && children && <div className="conn-option-body">{children}</div>}
    </div>
  )
}

export function Switch({ id, checked, onChange, label }: { id: string; checked: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <span className={checked ? 'conn-switch on' : 'conn-switch'}>
      <input type="checkbox" role="switch" id={id} checked={checked} aria-label={label}
             onChange={(e: ChangeEvent<HTMLInputElement>) => onChange(e.target.checked)} />
      <span className="conn-switch-track" aria-hidden="true" />
    </span>
  )
}

export function OptionField({ id, label, error, className, children }: { id: string; label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <div className={className ? `field ${className}` : 'field'}>
      <label className="label" htmlFor={id}>{label}</label>
      {children}
      {error && <p className="field-error" id={`${id}-error`}>{error}</p>}
    </div>
  )
}

const textProps = { autoComplete: 'off', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false } as const

// A file's path, typed or chosen in the Open dialog (the folder button,
// in the desktop app).
export function FileField({ id, label, value, onChange, placeholder, kind, error, className }: {
  id: string
  label: string
  value: string
  onChange: (path: string) => void
  placeholder: string
  kind: 'ssh' | 'cert'
  error?: string
  className?: string
}) {
  const desktop = useDesktop()
  const choose = async () => {
    try {
      const path = await FileService.ChooseKeyFile(kind)
      if (path) onChange(path)
    } catch { /* cancelled, or no dialogs: the path can still be typed */ }
  }
  return (
    <OptionField id={id} label={label} error={error} className={className}>
      <div className={desktop ? 'input-group' : undefined}>
        <input id={id} className="input input-path" value={value} placeholder={placeholder} title={value || undefined}
               onChange={(e) => onChange(e.target.value)} aria-invalid={error ? true : undefined}
               aria-describedby={error ? `${id}-error` : undefined} {...textProps} />
        {desktop && (
          <button type="button" className="icon-btn" onClick={choose} aria-label={`Choose the ${label.toLowerCase()} file`} title="Choose a file…">
            <FolderOpenIcon />
          </button>
        )}
      </div>
    </OptionField>
  )
}

// The SSH server, its user, and how to sign in: a password, a key file, or
// (with neither) the keys in ~/.ssh and the SSH agent.
export function SshTunnelFields({ idPrefix, values, onChange, showErrors }: {
  idPrefix: string
  values: SshValues
  onChange: (next: SshValues) => void
  showErrors: boolean
}) {
  const [show, setShow] = useState(false)
  const errors = showErrors ? sshErrors(values) : {}
  const set = (field: keyof SshValues) => (e: ChangeEvent<HTMLInputElement>) =>
    onChange({ ...values, [field]: field === 'port' ? e.target.value.replace(/\D/g, '') : e.target.value })
  const input = (field: SshField | 'password' | 'keyPassphrase') => ({
    id: `${idPrefix}-${field}`, className: 'input', value: values[field], onChange: set(field),
    'aria-invalid': errors[field as SshField] ? true : undefined,
    'aria-describedby': errors[field as SshField] ? `${idPrefix}-${field}-error` : undefined,
    ...textProps,
  })
  return (
    <>
      <OptionField id={`${idPrefix}-host`} label="SSH server" error={errors.host} className="col-host">
        <input {...input('host')} placeholder="bastion.example.com" />
      </OptionField>
      <OptionField id={`${idPrefix}-port`} label="SSH port" error={errors.port} className="col-port">
        <input {...input('port')} inputMode="numeric" maxLength={5} placeholder="22" />
      </OptionField>
      <OptionField id={`${idPrefix}-user`} label="SSH user" error={errors.user}>
        <input {...input('user')} placeholder="ubuntu" />
      </OptionField>
      <OptionField id={`${idPrefix}-password`} label="SSH password">
        <div className="input-group">
          <input {...input('password')} type={show ? 'text' : 'password'} placeholder="None: use a key" />
          <button type="button" className="icon-btn" onClick={() => setShow((s) => !s)}
                  aria-label={show ? 'Hide SSH password' : 'Show SSH password'} aria-pressed={show}>
            {show ? <EyeOffIcon /> : <EyeIcon />}
          </button>
        </div>
      </OptionField>
      <FileField id={`${idPrefix}-keyFile`} label="Private key" kind="ssh" value={values.keyFile}
                 onChange={(keyFile) => onChange({ ...values, keyFile })} placeholder="None: ~/.ssh and the agent" />
      <OptionField id={`${idPrefix}-keyPassphrase`} label="Key passphrase">
        <input {...input('keyPassphrase')} type={show ? 'text' : 'password'} placeholder="None" />
      </OptionField>
    </>
  )
}
