import { Fragment } from 'react';

const CMDS = [
  ['unsnooze status', <>tracked sessions, reset countdowns, context sizes — or a live dashboard on a TTY</>],
  ['unsnooze dashboard', <>full-screen TUI: status, usage, sessions, doctor, logs, fleet, prompts — with mouse support</>],
  ['unsnooze usage', <>account burn &amp; time-to-limit forecast (<code className="chip">--json</code> for scripts)</>],
  ['unsnooze preview', <>dry-run: what would happen right now, and why — nothing is typed</>],
  ['unsnooze resume-now', <>don't wait for the reset time (<code className="chip">--all</code> for everything)</>],
  ['unsnooze cancel', <>stop tracking a session</>],
  ['unsnooze message <id>', <>per-session wake message (<code className="chip">--clear</code> to reset)</>],
  ['unsnooze prompt add "…"', <>queue a one-shot prompt: at the limit reset a <em>new</em> session opens in the project and types it (<code className="chip">--at</code>, <code className="chip">--now</code>, <code className="chip">--host</code>)</>],
  ['unsnooze sessions', <>list unsnooze-owned multiplexer sessions and panes</>],
  ['unsnooze hosts add <name>', <>register another machine over ssh — key or password auth (<code className="chip">hosts test</code> pre-flights it)</>],
  ['unsnooze fleet', <>every registered host's sessions in one view; resume/cancel remotely from the dashboard's fleet tab</>],
  ['unsnooze design setup', <>register the <code className="chip">claude-design</code> MCP server so Claude Design runs watched inside Claude Code</>],
  ['unsnooze reap', <>close finished panes and empty sessions — dry-run by default</>],
  ['unsnooze doctor', <>install health check, with <code className="chip">--fix</code></>],
  ['unsnooze logs -f', <>what unsnooze has been doing, live</>],
  ['unsnooze report', <>capture a pane to report an undetected banner — how experimental adapters get good</>],
  ['unsnooze update', <>update unsnooze itself (turn on updateCheck for a daily registry check)</>],
  ['unsnooze uninstall', <>remove every change it made (<code className="chip">--purge</code> for state too)</>],
];

export default function Commands() {
  return (
    <section className="poster" id="commands">
      <div className="rv head--end">
        <p className="eyebrow">the toolbox</p>
        <h2 className="poster-h">You mostly just run <span className="hl">claude</span> — unsnooze watches the terminal</h2>
        <p className="section-lede">
          Day to day nothing changes — the shell wrapper watches <code className="chip">claude</code>,
          <code className="chip">codex</code> and friends automatically. The rest of the CLI is
          for looking around — see the{' '}
          <a href="/docs/commands/">full command reference</a> for every flag and example.
        </p>
      </div>
      <div className="cmds rv">
        {CMDS.map(([cmd, desc]) => (
          <Fragment key={cmd}>
            <code>{cmd}</code>
            <span>{desc}</span>
          </Fragment>
        ))}
      </div>
    </section>
  );
}
