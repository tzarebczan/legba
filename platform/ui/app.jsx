import { useEffect, useState, useRef, useCallback } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig, motion } from 'framer-motion';
import {
  ActivityLogIcon,
  ArrowRightIcon,
  CheckCircledIcon,
  ChevronRightIcon,
  CodeIcon,
  Cross2Icon,
  CubeIcon,
  DesktopIcon,
  ExitIcon,
  GlobeIcon,
  LightningBoltIcon,
  LockClosedIcon,
  MagnifyingGlassIcon,
  PauseIcon,
  PlayIcon,
  StackIcon,
  StopIcon,
  UpdateIcon,
} from '@radix-ui/react-icons';
import orders from '../../examples/orders.js';
import sampleWorkflow from '../../examples/workflow.js';

const sample = 'http://127.0.0.1:7332/';
const fmt = (value) =>
  value == null ? '—' : value >= 1000 ? (value / 1000).toFixed(2) + ' s' : Math.round(value) + ' ms';
const time = (at) => new Date(at).toLocaleTimeString([], { hour12: false });
const pages = { Run: CodeIcon, Browsers: DesktopIcon, History: ActivityLogIcon, Workers: StackIcon };
const titles = {
  Run: 'Run a workflow',
  Browsers: 'Live browsers',
  History: 'Run history',
  Workers: 'Worker fleet',
};
const pretty = (value) => JSON.stringify(value, null, 2);
const intro = 'const n = [3, 5, 8];\nreturn n.reduce((sum, x) => sum + x, 0);';
const fresh = (w) => w.online && !w.draining && !w.busy && !w.session;
function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
        <rect width="32" height="32" rx="8" fill="#17624e" />
        <path d="M9 7v16h14M15 7v10h8M21 7v4h3" stroke="#effff7" fill="none" strokeWidth="2.8" />
      </svg>
      <span className="text-[22px] font-semibold tracking-[-.06em]">Legba</span>
    </div>
  );
}

async function api(token, body, signal) {
  const res = await fetch(body ? '/api/run' : '/api/state', {
    method: body ? 'POST' : 'GET',
    body: body && JSON.stringify(body),
    signal,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  });
  const result = await res.json();
  if (!res.ok) throw Error(result.error?.message ?? 'Could not complete this request.');
  return result;
}

function Login({ enter }) {
  const [error, fail] = useState('');
  const [busy, pending] = useState(false);
  async function login(e) {
    e.preventDefault();
    const token = e.target.token.value.trim();
    pending(true);
    try {
      enter({ token, initial: await api(token) });
    } catch (err) {
      fail(err.message);
      pending(false);
    }
  }
  return (
    <main className="max-w-[1040px] mx-auto p-6 md:p-14">
      <Logo />
      <div className="grid md:grid-cols-2 mt-20 md:mt-36 gap-10 items-center">
        <div>
          <div className="kicker mb-5">Browser operations</div>
          <h1 className="text-5xl sm:text-6xl max-w-[460px]">One place to run and inspect your browsers.</h1>
          <p className="text-muted mt-5 max-w-sm text-base">
            Write a script, watch it run and take control when a task needs your input.
          </p>
        </div>
        <form className="surface p-8 stack" onSubmit={login}>
          <LockClosedIcon width={23} height={23} className="text-fern" />
          <h2 className="text-2xl">Connect to your fleet</h2>
          <label>
            Access token
            <input
              name="token"
              type="password"
              autoComplete="off"
              required
              placeholder="Operator or agent token"
            />
          </label>
          <p className="text-muted text-[13px]">
            Your token stays in this tab until you refresh or disconnect.
          </p>
          {error && (
            <div className="warning" role="alert">
              {error}
            </div>
          )}
          <button className="primary" disabled={busy}>
            {busy ? 'Connecting…' : 'Connect'}
            <ArrowRightIcon />
          </button>
        </form>
      </div>
    </main>
  );
}

function Dot({ online }) {
  return (
    <span
      className={'inline-block size-2 shrink-0 rounded-full ' + (online ? 'bg-[#299670]' : 'bg-[#a18e80]')}
    />
  );
}

function Summary({ data }) {
  const runs = data.history.filter((row) =>
    ['render', 'code', 'session-code', 'step', 'workflow', 'continue'].includes(row.op),
  );
  const times = runs
    .filter((r) => r.state === 'ok')
    .map((r) => r.ms)
    .sort((a, b) => a - b);
  const stats = [
    ['Available workers', data.workers.filter(fresh).length + ' / ' + data.workers.length],
    ['Live browsers', data.workers.filter((w) => w.session).length],
    ['Successful runs', times.length + ' / ' + runs.length],
    ['P95 duration', fmt(times[Math.ceil(times.length * 0.95) - 1])],
  ];
  return (
    <div className="surface grid grid-cols-2 md:grid-cols-4 py-4 gap-y-4">
      {stats.map(([label, value], i) => (
        <div
          key={label}
          className={
            'px-5 sm:px-7 ' +
            (i !== 0 ? 'md:border-l md:border-line ' : '') +
            (i % 2 ? 'border-l border-line' : '')
          }
        >
          <p className="text-muted text-[13px]">{label}</p>
          <div className="font-mono text-[23px] tracking-[-.06em] mt-1">{value}</div>
        </div>
      ))}
    </div>
  );
}

function Workers({ data, act, simple, go }) {
  return (
    <section className="surface">
      <div className="row px-5 py-4 border-b border-line">
        <h2 className="flex items-center gap-2.5">
          <StackIcon />
          Workers
        </h2>
        {simple && (
          <button onClick={() => go('Workers')} className="text-fern text-xs p-1">
            Manage <ChevronRightIcon />
          </button>
        )}
      </div>
      <ul className="divide-y divide-line">
        {data.workers.map((w) => (
          <li key={w.name} className="flex gap-3 p-5 flex-wrap items-center">
            <div className="grid place-items-center bg-fog rounded-xl size-10">
              <CubeIcon width={21} height={21} />
            </div>
            <div className="item flex-1">
              <strong className="font-medium">{w.name}</strong>
              <span className="mono text-muted">
                {w.region} · {w.isolation === 'vm' ? 'VM · ' + (w.ready ?? 0) + ' spare' : 'Process'}
              </span>
            </div>
            {!simple && (
              <div className="mono flex flex-wrap gap-5 text-muted">
                <span>{w.code ? 'Code + render' : 'Render only'}</span>
                <span>
                  {w.jobs ?? 0} jobs · {w.cycles ?? 0} recycles
                </span>
                <span>Node RSS {w.rss ? Math.round(w.rss / 1048576) + ' MB' : '—'}</span>
              </div>
            )}
            <span className="tag">
              <Dot online={w.online} />
              {!w.online
                ? 'Offline'
                : w.draining
                  ? 'Draining'
                  : w.session
                    ? 'Leased'
                    : w.busy
                      ? 'Busy'
                      : 'Ready'}
            </span>
            {!simple && data.role === 'operator' && (
              <button
                className="secondary"
                onClick={() => act({ op: w.draining ? 'resume' : 'drain', id: w.name })}
              >
                {w.draining ? <PlayIcon /> : <PauseIcon />}
                {w.draining ? 'Resume' : 'Drain'}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Timing({ timing }) {
  const rows = Object.entries(timing ?? {}).filter(([key]) => key !== 'totalMs');
  if (!rows.length) return null;
  return (
    <div className="stack gap-2 border-t border-line p-5">
      {rows.map(([key, ms]) => (
        <div key={key} className="grid grid-cols-[86px_1fr_68px] gap-3 items-center">
          <span className="text-muted text-xs capitalize">{key.slice(0, -2)}</span>
          <div className="rounded-full h-1.5 bg-fog">
            <div
              className="rounded-full bg-[#388d73] h-full"
              style={{ width: Math.min(100, (ms / Math.max(timing.totalMs, 1)) * 100) + '%' }}
            />
          </div>
          <span className="mono text-right">{fmt(ms)}</span>
        </div>
      ))}
      {timing.programMs !== undefined && (
        <p className="text-xs text-muted mt-1">Program time includes browser calls.</p>
      )}
    </div>
  );
}

function History({ data, act, simple, go }) {
  const [query, search] = useState('');
  const [selected, select] = useState('');
  const rows = data.history.filter((r) =>
    [r.worker, r.op, r.state, r.id].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <section className="surface">
      <div className="row p-5 border-b border-line flex-wrap">
        <h2 className="flex items-center gap-2.5">
          <ActivityLogIcon />
          {simple ? 'Recent activity' : 'Requests'}
        </h2>
        {simple ? (
          <button className="p-1 text-fern text-xs" onClick={() => go('History')}>
            View all <ChevronRightIcon />
          </button>
        ) : (
          <label className="flex gap-2 items-center">
            <MagnifyingGlassIcon />
            <input
              aria-label="Filter requests"
              placeholder="Worker, status or ID"
              value={query}
              onChange={(e) => search(e.target.value)}
              className="m-0! py-1.5"
            />
          </label>
        )}
      </div>
      {data.active.map((r) => (
        <div key={r.id} className="row py-3 px-5 bg-fog">
          <span>
            {r.op} · {r.worker ?? 'Queued'}
          </span>
          <span className="mono">{fmt(r.ms)}</span>
          {data.role === 'operator' && (
            <button className="secondary" onClick={() => act({ op: 'cancel', id: r.id })}>
              <StopIcon />
              Cancel
            </button>
          )}
        </div>
      ))}
      {!rows.length && !data.active.length && (
        <div className="p-6 text-muted">
          {query ? 'No matching requests.' : 'Run a workflow to see durations and outcomes here.'}
        </div>
      )}
      {rows.slice(0, simple ? 4 : 150).map((r) => (
        <div key={r.id} className="border-b border-line last:border-none">
          <button
            className="grid grid-cols-[1fr_auto_auto] sm:grid-cols-[82px_1fr_1fr_auto_90px_16px] text-left rounded-none gap-3 w-full py-3 px-5"
            aria-expanded={selected === r.id}
            onClick={() => select(selected === r.id ? '' : r.id)}
          >
            <span className="mono text-muted hidden sm:inline">{time(r.at)}</span>
            <span className="capitalize">{r.op}</span>
            <span className="mono text-muted hidden sm:inline">{r.worker ?? '—'}</span>
            <span className={r.state === 'ok' ? 'tag' : 'text-[#923720] text-xs break-all'}>
              {r.state === 'ok' ? 'Success' : r.state}
            </span>
            <span className="mono text-right">{fmt(r.ms)}</span>
            <ChevronRightIcon className={'hidden sm:block ' + (selected === r.id ? 'rotate-90' : '')} />
          </button>
          {selected === r.id && (
            <div className="bg-[#fafcfb]">
              <p className="mono px-5 py-3 break-all">
                {r.id} · Queue {fmt(r.queueMs)} · {r.calls ?? 0} tool calls
              </p>
              <Timing timing={r.timing} />
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

function Checkpoint({ row, busy, submit, operator, prompt, run }) {
  const [value, setValue] = useState('');
  const [label, show] = useState(prompt);
  const [error, fail] = useState('');
  const [confirm, ask] = useState(false);
  const ref = { id: row.id, revision: row.revision };
  return (
    <div className="stack gap-3 border-t border-line p-4">
      <div className="row flex-wrap">
        <span className="flex gap-2 items-center">
          <span className="tag capitalize">{row.state}</span>
          <span className="mono" title={row.id}>
            {row.worker} · {row.id.slice(0, 8)} · v{row.revision}
          </span>
        </span>
        <span className="text-muted text-xs">
          {row.mode === 'vm' ? 'Same VM' : 'Fresh page'} · Expires {time(row.expiresAt)}
        </span>
      </div>
      {row.state === 'interrupted' && (
        <p className="warning">Check the last action before starting again. This run cannot resume.</p>
      )}
      {row.state === 'paused' &&
        (label || prompt ? (
          <strong className="font-medium break-words">{label ?? prompt}</strong>
        ) : (
          <button
            className="secondary self-start"
            disabled={busy}
            onClick={async () => {
              try {
                show((await run({ op: 'checkpoint', ...ref })).label);
                fail('');
              } catch (e) {
                fail(e.message);
              }
            }}
          >
            View checkpoint prompt
          </button>
        ))}
      {error && <p className="warning">{error}</p>}
      {row.state === 'paused' && (
        <form
          className="flex gap-2 flex-wrap items-center"
          onSubmit={(e) => {
            e.preventDefault();
            void submit({ op: 'continue', ...ref, input: { value } });
          }}
        >
          <input
            className="flex-1 min-w-36"
            placeholder="Reply to checkpoint"
            aria-label="Checkpoint reply"
            maxLength={4096}
            autoComplete="off"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button type="submit" disabled={busy} className="primary">
            <PlayIcon />
            Resume workflow
          </button>
          {operator && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => (confirm ? submit({ op: 'discard', ...ref }) : ask(true))}
            >
              {confirm ? 'Confirm discard' : 'Discard'}
            </button>
          )}
        </form>
      )}
    </div>
  );
}

function Editor({ data, run, region, setRegion, session }) {
  const [mode, setMode] = useState(data.workers.some((w) => w.code) ? 'code' : 'render');
  const [url, setUrl] = useState(data.demo ? sample : '');
  const [program, editProgram] = useState(
    session ? 'return await tools.browser.text({});' : data.demo ? orders : intro,
  );
  const [workflow, editWorkflow] = useState(
    data.demo
      ? sampleWorkflow
      : "const reply = await tools.workflow.checkpoint({ label: 'Enter a number' });\nreturn Number(reply) * 2;",
  );
  const [isolation, place] = useState(data.workers.some((w) => w.isolation === 'vm') ? 'vm' : 'process');
  const durable = mode === 'workflow';
  const [source, edit] = durable ? [workflow, editWorkflow] : [program, editProgram];
  const canPause = data.workers.some((w) => w.durable);
  const saved = data.workflows.filter((w) => w.state !== 'completed');
  const [result, show] = useState();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [selector, wait] = useState('');
  const [detail, expand] = useState(false);
  const code = mode !== 'render';
  const regions = [...new Set(data.workers.map((w) => w.region))];
  async function submit(action) {
    setBusy(true);
    fail('');
    show(undefined);
    try {
      const input = code ? { source } : { url, waitFor: selector || undefined };
      const value = await run(
        action ??
          (session
            ? { op: 'session-code', input, id: session.id, revision: session.revision }
            : { op: mode, region: region || undefined, input, isolation }),
      );
      show(value);
    } catch (err) {
      fail(err.message);
    } finally {
      setBusy(false);
    }
  }
  const lines = source.split('\n');
  return (
    <section className="surface">
      <div className="row px-4 py-3 flex-wrap">
        {!session ? (
          <div className="flex flex-wrap items-center gap-1 bg-fog p-1 rounded-lg">
            <button
              className={mode === 'code' ? 'bg-white shadow-sm' : 'text-muted'}
              disabled={busy || !data.workers.some((w) => w.code)}
              onClick={() => setMode('code')}
            >
              <CodeIcon />
              Code mode
            </button>
            <button
              className={!code ? 'bg-white shadow-sm' : 'text-muted'}
              disabled={busy}
              onClick={() => setMode('render')}
            >
              <GlobeIcon />
              Render
            </button>
            {(canPause || saved.length > 0) && (
              <button
                className={durable ? 'bg-white shadow-sm' : 'text-muted'}
                disabled={busy}
                onClick={() => setMode('workflow')}
              >
                <PauseIcon /> Workflow{saved.length ? ' (' + saved.length + ')' : ''}
              </button>
            )}
          </div>
        ) : (
          <h2>Run on this page</h2>
        )}
        {!session && (
          <label className="flex flex-wrap items-center gap-2 text-muted">
            <GlobeIcon />
            {data.workers.some((w) => w.isolation === 'vm') && (
              <select
                className="w-auto m-0! py-1.5"
                aria-label="Isolation"
                value={isolation}
                disabled={busy}
                onChange={(e) => place(e.target.value)}
              >
                <option value="vm">VM</option>
                {data.workers.some((w) => w.isolation === 'process') && (
                  <option value="process">Process</option>
                )}
              </select>
            )}
            <select
              className="w-auto m-0! py-1.5"
              aria-label="Region"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
            >
              <option value="">Any region</option>
              {regions.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        )}
      </div>
      {durable && (
        <>
          <p className="px-5 py-3 bg-fog leading-6">
            Pause with <code>await tools.workflow.checkpoint({'{ label }'})</code>.{' '}
            {isolation === 'vm' ? 'The VM retains the page on resume.' : 'Reopen the page after resuming.'}
          </p>
          <div className="max-h-72 overflow-auto">
            {saved.map((row) => (
              <Checkpoint
                key={row.id + row.revision}
                row={row}
                submit={submit}
                run={run}
                prompt={
                  result?.workflow?.id === row.id && result.workflow.revision === row.revision
                    ? result.workflow.label
                    : undefined
                }
                busy={busy}
                operator={data.role === 'operator'}
              />
            ))}
          </div>
        </>
      )}
      {code ? (
        <div className="bg-[#162420] text-[#e6f5ec]">
          <div className="row text-[#aec7bd] mono px-5 py-3 border-b border-white/10">
            <span>{data.demo && !session && !durable ? 'orders.js' : 'workflow.js'}</span>
            <span>Psychoscript</span>
          </div>
          <div className="flex font-mono text-[13px] leading-6 h-[318px] overflow-hidden">
            <div className="overflow-hidden shrink-0 bg-[#192824] w-11">
              <div
                id={session ? 'session-lines' : 'lines'}
                className="py-4 text-[#8ba79d] pr-3 text-right select-none"
                aria-hidden="true"
              >
                {lines.map((_, i) => (
                  <div key={i}>{i + 1}</div>
                ))}
              </div>
            </div>
            <textarea
              aria-label="Program"
              spellCheck={false}
              wrap="off"
              autoCapitalize="off"
              value={source}
              onChange={(e) => edit(e.target.value)}
              onScroll={(e) => {
                document.getElementById(session ? 'session-lines' : 'lines').style.transform =
                  'translateY(-' + e.target.scrollTop + 'px)';
              }}
              className="resize-none font-mono text-[#e4f1e9] px-4 py-4 bg-transparent border-none rounded-none focus-visible:outline-offset-[-3px]"
            />
          </div>
        </div>
      ) : (
        <div className="stack p-5 border-y border-line">
          <label>
            Page URL
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://example.com/"
            />
          </label>
          <label>
            Wait for selector <span className="text-muted">(optional)</span>
            <input value={selector} onChange={(e) => wait(e.target.value)} placeholder="h1" />
          </label>
        </div>
      )}
      <div className="row p-4 bg-[#fafbf9] border-b border-line flex-wrap">
        <span className="mono text-muted">{code ? '64 calls max · ' : ''}30s timeout</span>
        <button
          className="primary"
          disabled={busy || (code ? !source.trim() : !url)}
          onClick={() => submit()}
        >
          <PlayIcon />
          {busy ? 'Running…' : durable ? 'Start workflow' : code ? 'Run code' : 'Render page'}
        </button>
      </div>
      <div className="p-5 stack gap-3" aria-live="polite">
        <div className="row flex-wrap">
          <h2 className="text-base">Result</h2>
          {result?.worker && (
            <span className="tag">
              <CheckCircledIcon />
              {result.worker} · {fmt(result.timing?.totalMs)}
            </span>
          )}
        </div>
        {error ? (
          <p className="warning">{error}</p>
        ) : busy ? (
          <div className="bg-fog h-12 animate-pulse rounded-lg" />
        ) : result ? (
          <>
            <pre className="bg-fog p-4 max-h-80 overflow-auto rounded-lg">
              {pretty(
                result.discarded
                  ? 'Checkpoint discarded'
                  : result.workflow?.state === 'paused'
                    ? result.workflow
                    : result.value !== undefined
                      ? result.value
                      : result.content,
              )}
            </pre>
            {result.logs?.length > 0 && <pre>{result.logs.join('\n')}</pre>}
            {result.timing && (
              <button onClick={() => expand(!detail)} className="self-start secondary">
                <ActivityLogIcon />
                {detail ? 'Hide timings' : 'View timings'}{' '}
                {result.calls != null ? '· ' + result.calls + ' calls' : ''}
              </button>
            )}
            {detail &&
              result.trace?.map((row, i) => (
                <div key={i} className="row mono">
                  <span>
                    {i + 1}. browser.{row.name}
                  </span>
                  <span>{fmt(row.ms)}</span>
                </div>
              ))}
          </>
        ) : (
          <p className="text-muted">
            {code ? 'Return a value to inspect it here.' : 'Visible page text will appear here.'}
          </p>
        )}
      </div>
      {detail && result && <Timing timing={result.timing} />}
    </section>
  );
}
function Viewer({ session, data, run, act }) {
  const [frame, display] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const live = useRef(0);
  const mounted = useRef(true);
  const human = session.owner === 'human';
  const { id, revision } = session;
  const operator = data.role === 'operator';
  const action = useCallback(
    async (op, input) => {
      if (op === 'frame' && live.current) return;
      live.current++;
      if (op !== 'frame') setBusy(true);
      try {
        const result = await run({ op, input, id, revision });
        if (result.jpeg && mounted.current) display(result);
        if (op !== 'frame') fail('');
        return result;
      } catch (err) {
        if (op !== 'frame' || !err.message.includes('current action')) fail(err.message);
      } finally {
        live.current--;
        if (op !== 'frame') setBusy(false);
      }
    },
    [id, revision, run],
  );
  useEffect(() => {
    mounted.current = true;
    if (!operator) return;
    void action('frame');
    const poll = setInterval(() => {
      if (!document.hidden && !live.current) void action('frame');
    }, 1500);
    return () => {
      mounted.current = false;
      clearInterval(poll);
    };
  }, [operator, action]);
  function click(e) {
    if (!human || busy) return;
    const b = e.target.getBoundingClientRect();
    void action('manual', {
      action: 'click',
      x: Math.floor(((e.clientX - b.left) / b.width) * frame.width),
      y: Math.floor(((e.clientY - b.top) / b.height) * frame.height),
    });
  }
  return (
    <div className="stack">
      <section className="surface">
        <div className="row flex-wrap p-4">
          <span className="tag">
            <Dot online />
            {human ? 'Human control' : 'Agent control'}
          </span>
          <span className="text-muted mono">Expires {time(session.expiresAt)}</span>
          {operator && (
            <div className="flex gap-2">
              <button
                className="primary"
                disabled={busy}
                onClick={() => act({ op: human ? 'return' : 'take', id, revision })}
              >
                {human ? 'Return to agent' : 'Take control'}
              </button>
              <button
                className="secondary"
                disabled={busy}
                onClick={() => act({ op: 'close', id, revision })}
              >
                End browser
              </button>
            </div>
          )}
        </div>
        {operator &&
          (frame ? (
            <img
              className={'w-full border-y border-line ' + (human ? 'cursor-crosshair' : '')}
              onClick={click}
              alt="Current browser viewport"
              src={'data:image/jpeg;base64,' + frame.jpeg}
            />
          ) : (
            <div className="aspect-video animate-pulse bg-fog" />
          ))}
        {operator && human && (
          <div className="p-4 stack gap-3">
            <label>
              Insert text into the focused field
              <input
                placeholder="Select a field in the preview first"
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <div className="flex gap-2 flex-wrap">
              <button
                className="primary"
                disabled={busy || !text}
                onClick={async () => {
                  if (await action('manual', { action: 'type', text })) setText('');
                }}
              >
                Insert text
              </button>
              {['Tab', 'Enter', 'Escape', 'Backspace'].map((key) => (
                <button
                  disabled={busy}
                  key={key}
                  className="secondary"
                  onClick={() => action('manual', { action: 'key', key })}
                >
                  {key}
                </button>
              ))}
              {[650, -650].map((delta) => (
                <button
                  disabled={busy}
                  key={delta}
                  className="secondary"
                  onClick={() => action('manual', { action: 'scroll', delta })}
                >
                  {delta > 0 ? 'Scroll down' : 'Scroll up'}
                </button>
              ))}
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="warning">
            {error}
          </p>
        )}
      </section>
      {!human && data.workers.some((w) => w.code && w.session?.id === id) && (
        <Editor data={data} session={session} run={run} />
      )}
    </div>
  );
}

function Browsers({ data, run, act }) {
  const [url, setUrl] = useState(data.demo ? sample : '');
  const [id, select] = useState(null);
  const [busy, setBusy] = useState(false);
  const sessions = data.workers.filter((w) => w.session);
  const active = sessions.find((w) => w.session.id === id) ?? sessions[0];
  return (
    <div className="stack">
      <form
        className="surface flex flex-wrap items-end gap-4 p-5"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          const result = await act({ op: 'open', input: { url } });
          if (result) select(result.id);
          setBusy(false);
        }}
      >
        <label className="flex-1 min-w-52">
          Starting URL
          <input
            required
            type="url"
            value={url}
            placeholder="https://example.com"
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <button disabled={busy || !data.workers.some(fresh)} className="primary">
          <DesktopIcon />
          {busy ? 'Opening…' : 'Open browser'}
        </button>
      </form>
      {!active ? (
        <div className="p-7 surface">
          <h2>No live browsers</h2>
          <p className="text-muted mt-2">
            An open browser keeps one worker and its page for up to ten minutes. End it to release the worker.
          </p>
        </div>
      ) : (
        <>
          <div className="flex gap-3 flex-wrap">
            {sessions.map((w) => (
              <button
                className={w === active ? 'primary' : 'secondary'}
                key={w.name}
                onClick={() => select(w.session.id)}
              >
                {w.name} · {w.region}
              </button>
            ))}
          </div>
          <Viewer key={active.session.id} session={active.session} data={data} run={run} act={act} />
        </>
      )}
    </div>
  );
}

function Console({ session, exit }) {
  const [data, update] = useState(session.initial);
  const [section, go] = useState('Run');
  const [region, setRegion] = useState('');
  const [error, fail] = useState('');
  const [offline, connection] = useState(false);
  const latest = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++latest.current;
    try {
      const info = await api(session.token);
      if (version === latest.current) {
        update(info);
        connection(false);
      }
    } catch {
      connection(true);
    }
  }, [session]);
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 1800);
    return () => clearInterval(timer);
  }, [refresh]);
  const run = useCallback(
    async (job) => {
      try {
        return await api(session.token, job);
      } finally {
        if (job.op !== 'frame') void refresh();
      }
    },
    [session, refresh],
  );
  async function act(job) {
    fail('');
    try {
      return await run(job);
    } catch (e) {
      fail(e.message);
    }
  }
  const props = { data, run, act, go };
  return (
    <>
      <header className="bg-white border-b border-line">
        <div className="mx-auto max-w-[1350px] flex flex-wrap gap-x-6 gap-y-3 px-4 sm:px-8 min-h-20 items-center py-4">
          <Logo />
          <div className="border-l border-line pl-5 text-sm hidden sm:block">{data.tenant}</div>
          <nav className="mx-auto order-3 lg:order-none flex w-full lg:w-auto items-center justify-between sm:justify-center sm:gap-2">
            {Object.entries(pages).map(([name, Icon]) => (
              <button
                key={name}
                onClick={() => {
                  go(name);
                  fail('');
                }}
                aria-current={section === name ? 'page' : undefined}
                className={
                  'px-2 sm:px-4 text-[13px] sm:text-sm ' +
                  (section === name ? 'bg-fog text-fern' : 'text-muted')
                }
              >
                <Icon className="hidden sm:block" />
                {name}
              </button>
            ))}
          </nav>
          <div className="flex items-center gap-3 ml-auto lg:ml-0">
            <span className="tag capitalize">{data.role}</span>
            <button title="Disconnect" aria-label="Disconnect" onClick={exit}>
              <ExitIcon />
            </button>
          </div>
        </div>
      </header>
      <main className="px-4 sm:px-8 py-7 sm:py-9 max-w-[1250px] mx-auto stack gap-6">
        <div className="row flex-wrap">
          <div className="item">
            <div className="kicker">{data.demo ? 'Local demo' : 'Browser operations'}</div>
            <h1>{titles[section]}</h1>
          </div>
          <button onClick={refresh} className="secondary">
            <Dot online={!offline} />
            {offline ? 'Reconnect' : 'Live updates'}
            <UpdateIcon />
          </button>
        </div>
        {error && (
          <div className="row warning" role="alert">
            {error}
            <button aria-label="Dismiss" onClick={() => fail('')}>
              <Cross2Icon />
            </button>
          </div>
        )}
        {offline && <p className="warning">Connection lost. Showing the last available data.</p>}
        <Summary data={data} />
        <motion.div
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18 }}
        >
          <div className={section === 'Run' ? 'cols' : 'hidden'}>
            <Editor {...props} region={region} setRegion={setRegion} />
            <aside className="stack">
              <Workers {...props} simple />
              <div className="rounded-2xl bg-[#e1eee7] p-5 stack gap-3">
                <h2 className="flex items-center gap-2 text-fern">
                  <LightningBoltIcon /> {data.demo ? 'Try the sample order' : 'Code mode'}
                </h2>
                <p className="leading-6 text-[#315c4b]">
                  {data.demo
                    ? 'Run the script to check three quantities against the same order. Inspect the totals and the time spent on each action.'
                    : 'Use tools.browser to open approved pages and process results in one program. Await each browser action.'}
                </p>
                <button onClick={() => go('Browsers')} className="secondary self-start">
                  Open a live browser <ArrowRightIcon />
                </button>
              </div>
            </aside>
          </div>
          {section === 'Run' && (
            <div className="mt-5">
              <History {...props} simple />
            </div>
          )}
          {section === 'Browsers' && <Browsers {...props} />}
          {section === 'Workers' && <Workers {...props} />}
          {section === 'History' && <History {...props} />}
        </motion.div>
        <footer className="text-xs text-muted pb-5">
          Durations reflect recent requests. History keeps up to 150 entries in memory and excludes page
          content.
        </footer>
      </main>
    </>
  );
}
function App() {
  const [session, connect] = useState(null);
  return (
    <MotionConfig reducedMotion="user">
      {session ? <Console session={session} exit={() => connect(null)} /> : <Login enter={connect} />}
    </MotionConfig>
  );
}
createRoot(document.getElementById('root')).render(<App />);
