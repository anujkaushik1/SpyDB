// SSL and the SSH tunnel in the Postgres and ClickHouse connect forms
// (ConnectionOptions.tsx), against a small SSH server (redisseed sshd) that
// forwards to the test databases: SSL's modes and certificate fields, the
// SSH fields' checks, Test with a wrong and a right SSH password, Connect
// through the tunnel and read a table, the footer's tunnel mark, the saved
// connection's own line, and ClickHouse's HTTPS fields. Only the table
// spydb_ui_tunnel (made by run.mjs) and ClickHouse's spydb_ui are read.
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { check, sleep } from './cdp.mjs'
import { exe, root, work } from './harness.mjs'

export default async function tunnelTest(p, { shots, pg }) {
  const { evaluate, click, waitFor, shot } = p
  const seeder = join(work, `redisseed${exe}`)
  execFileSync('go', ['build', '-o', seeder, './e2e/redisseed'], { cwd: root, stdio: 'inherit' })
  // A fresh password each run: Chrome checks a password that signs in against
  // known leaks, and a well-known one ("secret") gets its warning dialog, which
  // takes all the test's clicks on Linux and Windows.
  const sshPassword = `spydb-${randomBytes(9).toString('base64url')}`
  const sshd = spawn(seeder, ['127.0.0.1:1', 'sshd', 'tunnel', sshPassword])
  let addr = ''
  sshd.stdout.on('data', (d) => { addr += d })
  for (let i = 0; i < 100 && !addr.includes('\n'); i++) await sleep(100)
  const [sshHost, sshPort] = addr.trim().split(':')
  check('the test SSH server runs', !!sshPort, addr)

  const form = `[...document.querySelectorAll('form.card')].find((f) => f.offsetParent)`
  const banner = () => evaluate(`${form}?.querySelector('.banner')?.innerText ?? ''`)
  const button = (text) => `[...${form}.querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(text)})`
  const byId = (id) => `document.getElementById(${JSON.stringify(id)})`
  const setValue = (id, value) => evaluate(`(() => { const el = ${byId(id)}; if (!el) return false; const set = Object.getOwnPropertyDescriptor(el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return true })()`)
  const note = (title) => evaluate(`[...document.querySelectorAll('.conn-option')].find((o) => o.querySelector('.conn-option-title')?.innerText === ${JSON.stringify(title)})?.querySelector('.conn-option-note')?.innerText ?? ''`)
  const theme = async (name, file) => {
    const before = await evaluate(`document.documentElement.dataset.theme ?? ''`)
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(name)}`)
    await sleep(150)
    await shot(file)
    await evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(before)}`)
  }
  const noTitlebar = async (file) => {
    const platform = await evaluate(`document.documentElement.dataset.platform ?? ''`)
    await evaluate(`document.documentElement.dataset.platform = 'linux'`)
    await sleep(150)
    await shot(file)
    await evaluate(`document.documentElement.dataset.platform = ${JSON.stringify(platform)}`)
  }
  const footer = () => evaluate(`document.querySelector('.sidebar-footer-host')?.innerText ?? ''`)
  // Through SSH the footer shows the tunnel's arch; its title names the server.
  const footerTunnel = () => evaluate(`(() => { const h = document.querySelector('.sidebar-footer-host'); return !!h?.querySelector('.footer-tunnel svg') ? h.title : '' })()`)

  try {
    // ----- Postgres: the form's SSL and SSH rows -----
    await waitFor(`!!${byId('pg-ssl-mode')}`, 20000)
    for (const [id, value] of [['host', 'localhost'], ['port', '5432'], ['user', pg.user], ['database', pg.db], ['password', pg.password]]) await setValue(id, value)
    check('SSL starts at Prefer, its note says the certificate isn’t checked', (await evaluate(`${byId('pg-ssl-mode')}.value`)) === 'prefer' && (await note('SSL')).includes('isn’t checked'), await note('SSL'))
    check('…with no certificate fields, and the SSH tunnel off', await evaluate(`!${byId('sslRootCert')} && !${byId('pg-ssh-host')} && !${byId('pg-ssh-on')}.checked`), null)
    await shot(`${shots}/1-pg-form.png`)

    await setValue('pg-ssl-mode', 'verify-full')
    check('Verify full: the CA certificate and client certificate fields open', await waitFor(`!!${byId('sslRootCert')} && !!${byId('sslCert')} && !!${byId('sslKey')}`), null)
    check('…and the note says the certificate must name this host', (await note('SSL')).includes('name this host'), await note('SSL'))
    await setValue('sslCert', '/nowhere/client.crt')
    await click(button('Test'))
    check('a client certificate without its key: the key field says so', await waitFor(`${form}.querySelector('#sslKey-error')?.innerText.includes('Choose the key')`), await evaluate(`${form}.querySelector('.field-error')?.innerText`))
    await setValue('sslCert', '')
    await setValue('sslRootCert', '~/certs/rds-global-bundle.pem')
    await shot(`${shots}/2-pg-ssl.png`)
    await theme('light', `${shots}/2b-pg-ssl-light.png`)
    // SSL against a test server without SSL: require is refused in plain words.
    await setValue('sslRootCert', '')
    await setValue('pg-ssl-mode', 'require')
    await click(button('Test'))
    const sslOn = execFileSync(process.env.E2E_PSQL ?? 'psql', ['-h', 'localhost', '-U', pg.user, '-d', pg.db, '-Atc', 'SHOW ssl'], { encoding: 'utf8', env: { ...process.env, PGPASSWORD: pg.password } }).trim() === 'on'
    if (sslOn) check('Require against a server with SSL: connected over TLS', await waitFor(`${form}.querySelector('.banner')?.innerText.includes('over TLS')`, 15000), await banner())
    else check('Require against a server without SSL: it says the server doesn’t take SSL', await waitFor(`${form}.querySelector('.banner')?.innerText.includes("doesn't take SSL connections")`, 15000), await banner())
    await setValue('pg-ssl-mode', 'prefer')
    check('Prefer again: the certificate fields close', await waitFor(`!${byId('sslRootCert')}`), null)

    // ----- Postgres through the SSH tunnel -----
    await click(byId('pg-ssh-on'))
    check('SSH on: its fields open, and the note says Host is as the SSH server sees it', await waitFor(`!!${byId('pg-ssh-host')}`) && (await note('SSH tunnel')).includes('Host is the database as that server sees it'), await note('SSH tunnel'))
    await click(button('Test'))
    check('SSH on with no server or user: both fields say so', await waitFor(`${form}.querySelector('#pg-ssh-host-error') && ${form}.querySelector('#pg-ssh-user-error')`) && await evaluate(`document.activeElement?.id === 'pg-ssh-host'`), await evaluate(`document.activeElement?.id`))
    await setValue('pg-ssh-host', sshHost)
    await setValue('pg-ssh-port', sshPort)
    await setValue('pg-ssh-user', 'tunnel')
    await setValue('pg-ssh-password', 'wrong')
    await click(button('Test'))
    check('a wrong SSH password: the SSH server refused the sign-in', await waitFor(`${form}.querySelector('.banner')?.innerText.includes('refused the sign-in')`, 15000), await banner())
    await setValue('pg-ssh-password', sshPassword)
    await click(button('Test'))
    check('the right one: connected through the tunnel, the SSH key shown the first time', await waitFor(`${form}.querySelector('.banner')?.innerText.includes('through tunnel@${sshHost}')`, 15000) && (await banner()).includes('keeps its key SHA256:'), await banner())
    check('the suggested name says via the SSH server', (await evaluate(`${byId('connection-name')}.placeholder`)) === `${pg.db} @ localhost via ${sshHost}`, await evaluate(`${byId('connection-name')}.placeholder`))
    await shot(`${shots}/3-pg-ssh.png`)
    await theme('light', `${shots}/3b-pg-ssh-light.png`)
    await noTitlebar(`${shots}/3c-pg-ssh-no-titlebar.png`)

    await click(button('Connect'))
    const table = `[...document.querySelectorAll('.tree-item')].find((b) => b.querySelector('.tree-label')?.innerText === 'spydb_ui_tunnel')`
    check('connected through the tunnel: the tables are there', await waitFor(`!!(${table})`, 20000), await banner())
    check('the footer shows the tunnel, and its title says via the SSH server', (await footer()).includes('localhost:5432') && (await footerTunnel()).includes(`localhost:5432 via tunnel@${sshHost}`), await footerTunnel())
    await click(table)
    check('a table reads through the tunnel', await waitFor(`[...document.querySelectorAll('.tab-panel')].find((e) => !e.hidden)?.querySelectorAll('tbody tr').length === 3`, 15000), null)
    await shot(`${shots}/4-pg-connected.png`)
    await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
    await waitFor(`!!${byId('pg-ssl-mode')}`, 15000)
    const saved = `[...document.querySelectorAll('.conn-item')].find((i) => i.querySelector('.conn-sub')?.innerText.includes('via ${sshHost}'))`
    check('the saved connection’s line says via the SSH server', await waitFor(`!!(${saved})`), await evaluate(`[...document.querySelectorAll('.conn-sub')].map((e) => e.innerText)`))
    await click(saved)
    check('picked again: the SSH tunnel comes back on, with its server', await waitFor(`${byId('pg-ssh-on')}?.checked && ${byId('pg-ssh-host')}?.value === ${JSON.stringify(sshHost)}`), null)

    // ----- ClickHouse: HTTPS's fields, and the SSH tunnel -----
    if (process.platform === 'win32') return // no ClickHouse on the Windows runner
    await click(`[...document.querySelectorAll('.rail-engine')].find((b) => b.innerText.trim() === 'CH')`)
    await waitFor(`document.querySelector('.card-subtitle')?.innerText === 'ClickHouse' && !!${byId('secure')}`, 20000)
    check('HTTPS off: plain HTTP, no certificate fields', (await note('HTTPS')).startsWith('Off') && await evaluate(`!${byId('caCert')}`), await note('HTTPS'))
    await click(byId('secure'))
    check('HTTPS on: port 8443, the certificate fields and Don’t check open', await waitFor(`${byId('port')}.value === '8443' && !!${byId('caCert')} && !!${byId('skipVerify')}`), await evaluate(`${byId('port')}.value`))
    await click(byId('skipVerify'))
    check('Don’t check: the note says the certificate isn’t checked', (await note('HTTPS')).includes('isn’t checked'), await note('HTTPS'))
    await shot(`${shots}/5-ch-https.png`)
    await theme('light', `${shots}/5b-ch-https-light.png`)
    await click(byId('skipVerify'))
    await click(byId('secure'))
    check('HTTPS off again: 8123', await waitFor(`${byId('port')}.value === '8123' && !${byId('caCert')}`), null)

    const chUrl = new URL(process.env.E2E_CH ?? 'http://127.0.0.1:8123')
    await setValue('host', chUrl.hostname)
    await setValue('port', chUrl.port || '8123')
    await setValue('database', 'spydb_ui')
    await click(byId('ch-ssh-on'))
    await waitFor(`!!${byId('ch-ssh-host')}`)
    await setValue('ch-ssh-host', sshHost)
    await setValue('ch-ssh-port', sshPort)
    await setValue('ch-ssh-user', 'tunnel')
    await setValue('ch-ssh-password', sshPassword)
    await click(button('Test'))
    check('ClickHouse Test through the tunnel', await waitFor(`${form}.querySelector('.banner')?.innerText.includes('through tunnel@${sshHost}')`, 15000), await banner())
    await shot(`${shots}/6-ch-ssh.png`)
    await click(button('Connect'))
    check('ClickHouse connected through the tunnel: its tables, and the footer says via', await waitFor(`!!document.querySelector('.tree-item')`, 20000) && (await footerTunnel()).includes(`via tunnel@${sshHost}`), await footerTunnel())
    await click(`document.querySelector('.sidebar-footer [aria-label="Disconnect"]')`)
    await waitFor(`!!${byId('secure')}`, 15000)
  } finally {
    sshd.kill()
  }
}
