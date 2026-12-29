import type { TerminalInput, TerminalOutput } from "@sysmate/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "preact/hooks";
import { createTerminal, removeTerminal, socketUrl, stopTerminal } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const terminalIdFromHash = () => /^#\/terminal\/([\w-]+)$/.exec(location.hash)?.[1];
const RECONNECT_MS = 1_500;

function LiveTerminal({ id, send }: { id: string; send: { current?: (message: TerminalInput) => void } }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const terminal = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "ui-monospace, monospace",
      // Read the token so the terminal surface matches the panel behind it in every palette.
      theme: {
        background:
          getComputedStyle(document.documentElement).getPropertyValue("--terminal").trim() || "#0b0d10",
        foreground:
          getComputedStyle(document.documentElement).getPropertyValue("--terminal-text").trim() || "#dfe6ef",
      },
      scrollback: 5000,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host.current as HTMLDivElement);

    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let closed = false;
    let exited = false;

    const transmit = (message: TerminalInput) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };
    const resize = () => {
      fit.fit();
      transmit({ type: "resize", cols: terminal.cols, rows: terminal.rows });
    };
    const connect = () => {
      socket = new WebSocket(socketUrl(`/v1/terminal?id=${id}`));
      socket.onopen = () => {
        terminal.reset();
        resize();
      };
      socket.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as TerminalOutput;
        if (message.type === "output") terminal.write(message.data);
        else {
          exited = true;
          terminal.write(`\r\n[Session ended with code ${message.code}]\r\n`);
        }
      };
      socket.onclose = (event) => {
        if (!closed && !exited && event.code !== 4404 && event.code !== 4401) {
          timer = setTimeout(connect, RECONNECT_MS);
        }
      };
    };

    send.current = transmit;
    terminal.onData((data) => transmit({ type: "input", data }));
    const observer = new ResizeObserver(resize);
    observer.observe(host.current as HTMLDivElement);
    connect();
    terminal.focus();

    return () => {
      closed = true;
      clearTimeout(timer);
      observer.disconnect();
      socket?.close();
      send.current = undefined;
      terminal.dispose();
    };
  }, [id, send]);

  return <div class="terminal-live" ref={host} />;
}

export function TerminalView({ workspace }: { workspace: Workspace }) {
  const { terminals, fail } = workspace;
  const [selected, setSelected] = useState(terminalIdFromHash);
  const [line, setLine] = useState("");
  const [error, setError] = useState<string>();
  const send = useRef<(message: TerminalInput) => void>();
  const session = terminals.find((item) => item.id === selected);

  const start = async () => {
    try {
      const created = await createTerminal();
      setError(undefined);
      location.replace(`#/terminal/${created.id}`);
    } catch (failure) {
      fail(failure);
      setError((failure as Error).message);
      if (location.hash === "#/terminal/new") location.replace("#/terminal");
    }
  };

  useEffect(() => {
    const update = () => {
      if (location.hash === "#/terminal/new") void start();
      else setSelected(terminalIdFromHash());
    };
    update();
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);

  const submit = (event: Event) => {
    event.preventDefault();
    if (!line) return;
    send.current?.({ type: "input", data: `${line}\r` });
    setLine("");
  };

  const clearSession = async () => {
    if (!session) return;
    await removeTerminal(session.id).catch(fail);
    location.hash = "#/terminal";
  };

  return (
    <section id="terminal-view" class="view terminal-view" aria-labelledby="terminal-title">
      <div class="browser-titlebar">
        <h1 id="terminal-title">Sessions</h1>
        <span class="browser-title-hint">Follow output live and send input to running processes.</span>
        <a id="open-terminal" class="button button-soft button-small" href="#/terminal/new"><Icon name="plus" /><span>Open terminal</span></a>
      </div>
      {error && <div class="inline-notice" role="alert">{error}</div>}
      <div class="terminal-layout">
        <div class="surface session-picker">
          <div class="picker-heading">
            <span>Sessions</span>
            <a class="ghost-icon" href="#/terminal/new" aria-label="Add session" title="Add session"><Icon name="plus" /></a>
          </div>
          <div class="picker-list">
            {terminals.length === 0 && <div class="empty-small">No sessions yet.</div>}
            {terminals.map((item) => (
              <a key={item.id} class={item.id === selected ? "picker-session selected" : "picker-session"} href={`#/terminal/${item.id}`}>
                <span class="picker-session-top"><Icon name="terminal" /><span>{item.title}</span></span>
                <span class="picker-session-bottom"><span>Bash</span><span>{item.running ? "Running" : "Ended"}</span></span>
              </a>
            ))}
          </div>
        </div>
        <div class="terminal-panel">
          <div class="terminal-toolbar">
            <div class="terminal-identity">
              <span id="terminal-name">{session?.title ?? "No session selected"}</span>
              <span class={session?.running ? "terminal-pill running" : "terminal-pill"}>{session ? (session.running ? "Running" : "Ended") : "Idle"}</span>
            </div>
            <div class="terminal-tools">
              {session?.running ? (
                <button id="stop-session" class="tool-button tool-danger" type="button" onClick={() => stopTerminal(session.id).catch(fail)}><Icon name="stop" /><span>Stop</span></button>
              ) : (
                <button id="remove-session" class="tool-button" type="button" disabled={!session} onClick={clearSession}>Remove</button>
              )}
            </div>
          </div>
          <div class="terminal-body" id="terminal-body">
            {session ? (
              <LiveTerminal key={session.id} id={session.id} send={send} />
            ) : (
              <div class="terminal-empty">
                <span class="terminal-empty-icon"><Icon name="terminal" /></span>
                <strong>No session open</strong>
                <p>Launch a session to see its output here.</p>
                <a class="button button-primary button-small" href="#/terminal/new">Start terminal <Icon name="arrow" /></a>
              </div>
            )}
          </div>
          <form class="terminal-composer" onSubmit={submit}>
            <span class="prompt-marker">❯</span>
            <textarea
              id="terminal-input"
              rows={1}
              aria-label="Send terminal input"
              placeholder="Send input to this session…"
              disabled={!session?.running}
              value={line}
              onInput={(event) => setLine(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) submit(event);
              }}
            />
            <button id="send-input" type="submit" class="send-button" aria-label="Send input" title="Send input (Enter)" disabled={!session?.running || !line}><Icon name="send" /></button>
          </form>
          <div class="terminal-footer">
            <span>{session?.running ? "Input goes to the running process" : "Start a session to send input"}</span>
            <span>Enter to send · Shift+Enter for newline</span>
          </div>
        </div>
      </div>
    </section>
  );
}
