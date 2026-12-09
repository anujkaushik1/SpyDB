import { useMemo, useState } from 'react'
import Banner from './Banner'
import { copyText } from './clipboard'
import { count, describe, edgeLabel, facts, ms, parseExplain, planText, type ExplainModel, type PlanNode } from './explain'

// What Go's ExplainQuery returns (postgres.Explain).
export type ExplainLike = { plan: string; analyzed: boolean; statement: string; notes: string[] | null }

type Props = { explain: ExplainLike }

// Visual explain: the plan of one statement as steps with arrows, inputs on
// the left and the result on the right; a click on a step shows what it
// does. "Plan text" shows the same plan as psql prints it.
export default function ExplainView({ explain }: Props) {
  const model = useMemo(() => {
    try {
      return parseExplain(explain.plan, explain.analyzed)
    } catch {
      return null
    }
  }, [explain])
  const [view, setView] = useState<'visual' | 'text'>('visual')
  const [picked, setPicked] = useState(() => (model ? firstPick(model) : 0))
  if (!model) {
    return <div className="vx"><Banner tone="error" title="Couldn’t read the plan" message="Postgres returned a plan SpyDB can’t read." /></div>
  }
  const node = model.nodes[picked] ?? model.root
  return (
    <div className="vx">
      <div className="vx-head">
        <span className="vx-tabs" role="tablist" aria-label="Plan view">
          <button type="button" role="tab" className="vx-tab" aria-selected={view === 'visual'} onClick={() => setView('visual')}>Visual explain</button>
          <button type="button" role="tab" className="vx-tab" aria-selected={view === 'text'} onClick={() => setView('text')}>Plan text</button>
        </span>
        <Summary model={model} />
      </div>
      {(explain.notes ?? []).map((note) => (
        <div key={note} className="vx-note"><Banner tone="info" title={explain.analyzed ? 'Note' : 'Estimates only'} message={note} /></div>
      ))}
      {view === 'visual' ? (
        <>
          <div className="vx-flow-box">
            <p className="vx-flow-caption">Rows move from left to right · click a step</p>
            <div className="vx-flow">
              <Branch node={model.root} analyzed={model.analyzed} picked={picked} onPick={setPicked} />
            </div>
          </div>
          <Detail node={node} analyzed={model.analyzed} />
        </>
      ) : (
        <PlanTextView model={model} picked={picked} onPick={setPicked} />
      )}
    </div>
  )
}

// The step to show first: the first that needs a look, else the one with the most time.
function firstPick(model: ExplainModel): number {
  const bad = model.nodes.find((n) => n.tone === 'bad' || n.flags.length > 0)
  if (bad) return bad.id
  if (!model.analyzed) return model.root.id
  return model.nodes.reduce((best, n) => ((n.self ?? 0) > (best.self ?? 0) ? n : best), model.root).id
}

function Summary({ model }: { model: ExplainModel }) {
  const figures: [string, string, string?][] = model.analyzed
    ? [
        ['Execution', model.executionMs !== undefined ? ms(model.executionMs) : '–'],
        ['Planning', model.planningMs !== undefined ? ms(model.planningMs) : '–'],
        ['Rows', count(model.rows)],
        ...(model.pages !== undefined ? [['Pages read', count(model.pages), model.pagesFromDisk ? `${count(model.pagesFromDisk)} from disk` : 'all from memory'] as [string, string, string]] : []),
      ]
    : [['Rows', `~${count(model.rows)}`, 'expected'], ['Cost', model.root.cost[1].toFixed(2)]]
  return (
    <div className="vx-summary">
      {figures.map(([label, value, sub]) => (
        <span key={label} className="vx-fig" title={sub}>
          <span className="vx-fig-label">{label}</span>
          <span className="vx-fig-value">{value}</span>
        </span>
      ))}
      <span className={`vx-verdict ${model.verdict.tone}`}>{model.verdict.text}</span>
    </div>
  )
}

type BranchProps = { node: PlanNode; analyzed: boolean; picked: number; onPick: (id: number) => void }

// A step and, to its left, its inputs, each with an arrow into it.
function Branch({ node, analyzed, picked, onPick }: BranchProps) {
  return (
    <div className="vx-branch">
      {node.children.length > 0 && (
        <>
          <div className="vx-kids">
            {node.children.map((c) => {
              const edge = edgeLabel(c, analyzed)
              return (
                <div key={c.id} className="vx-kid">
                  <Branch node={c} analyzed={analyzed} picked={picked} onPick={onPick} />
                  <div className="vx-edge" aria-hidden="true">
                    <span className="vx-edge-label">{edge.label}</span>
                    <span className="vx-edge-line" />
                    <span className="vx-edge-sub">{c.subplan ?? edge.sub}</span>
                  </div>
                </div>
              )
            })}
          </div>
          <div className={node.children.length > 1 ? 'vx-join many' : 'vx-join'} aria-hidden="true" />
        </>
      )}
      <Step node={node} analyzed={analyzed} picked={picked === node.id} onPick={onPick} />
    </div>
  )
}

function Step({ node, analyzed, picked, onPick }: { node: PlanNode; analyzed: boolean; picked: boolean; onPick: (id: number) => void }) {
  const store = storeOf(node, analyzed)
  return (
    <div className={store ? 'vx-self has-store' : 'vx-self'}>
      {store && (
        <div className={`vx-store ${store.kind}`} title={store.title}>
          <span className="vx-store-name">{store.name}</span>
          <span className="vx-store-sub">{store.sub}</span>
        </div>
      )}
      <button type="button" className={`vx-node t-${node.tone}`} aria-pressed={picked} onClick={() => onPick(node.id)}
              title={describe(node)[0]}>
        <span className="vx-node-top">
          <span className="vx-node-tag">{tagOf(node)}</span>
          {analyzed && node.self !== undefined && <span className="vx-node-time">{ms(node.self)}</span>}
        </span>
        <span className="vx-node-name">{node.title}</span>
        {node.on && <span className="vx-node-on">{node.relation || node.index ? 'on ' : ''}<code>{node.on}</code></span>}
        {analyzed && node.share !== undefined && (
          <span className="vx-bar" aria-hidden="true"><span style={{ width: `${Math.max(node.share, 1.5)}%` }} /></span>
        )}
        <span className="vx-node-meta">
          <span>{analyzed && node.share !== undefined ? `${node.share < 1 ? '<1' : Math.round(node.share)}% of time` : `cost ${node.cost[1].toFixed(0)}`}</span>
          <span>{analyzed && node.rowsOut !== undefined ? `${count(node.rowsOut)} rows` : `~${count(node.estRows)} rows`}</span>
        </span>
        {node.flags.map((f) => <span key={f.text} className={`vx-flag ${f.tone}`}>{f.text}</span>)}
      </button>
    </div>
  )
}

// The table or index a step reads, drawn above it.
function storeOf(node: PlanNode, analyzed: boolean): { kind: 'index' | 'table'; name: string; sub: string; title: string } | null {
  const pages = analyzed && node.pages !== undefined ? ` · ${count(node.pages)} page${node.pages === 1 ? '' : 's'}` : ''
  if (node.index && (node.type === 'Bitmap Index Scan' || node.type === 'Index Scan' || node.type === 'Index Only Scan')) {
    return { kind: 'index', name: node.index, sub: `index${node.type === 'Index Scan' && node.relation ? ` + ${node.relation}` : ''}${pages}`, title: `Reads the index ${node.index}` }
  }
  if (node.relation && /Scan$/.test(node.type)) {
    const rows = analyzed && node.read !== undefined ? ` · ${count(node.read)} rows read` : ''
    return { kind: 'table', name: node.relation, sub: `table${rows || pages}`, title: `Reads the table ${node.relation}` }
  }
  return null
}

function tagOf(node: PlanNode): string {
  if (node.tone === 'bad') return 'Full table read'
  if (node.tone === 'ok') return node.type === 'Bitmap Heap Scan' ? 'Table read by index' : 'Index read'
  if (node.type === 'Seq Scan') return 'Table read'
  if (/Join|Nested Loop/.test(node.type)) return 'Join'
  if (node.type === 'ModifyTable') return 'Change'
  if (node.tone === 'join') return 'Combine'
  return 'Step'
}

function Detail({ node, analyzed }: { node: PlanNode; analyzed: boolean }) {
  const [copied, setCopied] = useState(false)
  return (
    <section className="vx-detail" aria-live="polite">
      <div className="vx-detail-main">
        <h3>{node.title}{node.on ? <> <span className="vx-detail-on">{node.relation || node.index ? 'on ' : ''}{node.on}</span></> : null}</h3>
        {node.subplan && <p className="vx-detail-sub">{node.subplan}</p>}
        {describe(node).map((text) => <p key={text}>{text}</p>)}
        {node.flags.map((f) => <p key={f.text} className={`vx-detail-flag ${f.tone}`}>{f.text}</p>)}
        {node.hint && (
          <div className="vx-hint">
            <p>{node.hint.text}</p>
            <pre>{node.hint.sql}</pre>
            <button type="button" className="btn btn-secondary btn-sm"
                    onClick={() => copyText(node.hint!.sql).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {})}>
              {copied ? 'Copied' : 'Copy SQL'}
            </button>
          </div>
        )}
      </div>
      <div className="vx-detail-side">
        <dl className="vx-facts">
          {facts(node, analyzed).map(([label, value]) => (
            <div key={label} className="vx-fact"><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      </div>
    </section>
  )
}

function PlanTextView({ model, picked, onPick }: { model: ExplainModel; picked: number; onPick: (id: number) => void }) {
  const lines = useMemo(() => planText(model), [model])
  const [copied, setCopied] = useState(false)
  const all = lines.map((l) => l.text).join('\n')
  return (
    <div className="vx-text-box">
      <div className="vx-text-bar">
        <span>The same plan, as psql prints it. Click a line to pick its step.</span>
        <button type="button" className="btn btn-secondary btn-sm"
                onClick={() => copyText(all).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }, () => {})}>
          {copied ? 'Copied' : 'Copy plan'}
        </button>
      </div>
      <pre className="vx-text">
        {lines.map((l, i) => (
          <span key={i} className={l.node === picked ? 'vx-text-line picked' : 'vx-text-line'}
                onClick={l.node !== undefined ? () => onPick(l.node!) : undefined}>{l.text}{'\n'}</span>
        ))}
      </pre>
    </div>
  )
}
