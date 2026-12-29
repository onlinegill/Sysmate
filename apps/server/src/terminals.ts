import { randomUUID } from "node:crypto";
import type { TerminalSession } from "@sysmate/contracts";
import { spawn, type IPty } from "node-pty";
import { UserError } from "./errors.js";

const MAX_SESSIONS = 8;
const MAX_SCROLLBACK = 256 * 1024;
const KILL_DELAY_MS = 2_000;
/** Only these reach a shell. Sysmate's own settings and paths stay out of it. */
const PASSED_ENVIRONMENT = ["HOME", "USER", "LOGNAME", "PATH", "LANG", "LC_ALL", "SHELL", "TZ"];

/** The environment for anything Sysmate runs on the owner's behalf. */
export function cleanEnvironment(extraPath?: string): Record<string, string> {
  const environment: Record<string, string> = { TERM: "xterm-256color", COLORTERM: "truecolor" };
  for (const name of PASSED_ENVIRONMENT) {
    const value = process.env[name];
    if (value) environment[name] = value;
  }
  if (extraPath) environment.PATH = `${extraPath}:${environment.PATH ?? ""}`;
  return environment;
}

type Listener = { output: (data: string) => void; exit: (code: number) => void };

type Terminal = TerminalSession & {
  pty: IPty;
  scrollback: string;
  listeners: Set<Listener>;
  killTimer?: NodeJS.Timeout;
};

const validSize = (value: unknown, maximum: number): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= maximum;

const FINISHED_LINGER_MS = 3_000;

export class TerminalManager {
  private readonly terminals = new Map<string, Terminal>();
  private counter = 0;

  constructor(
    private readonly onChange: (sessions: TerminalSession[]) => void,
    private readonly extraPath?: string,
  ) {}

  list(): TerminalSession[] {
    return [...this.terminals.values()].map(({ id, title, running, exitCode, createdAt }) => ({
      id, title, running, exitCode, createdAt,
    }));
  }

  rename(id: string, title: string): TerminalSession {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new UserError("not_found", "That terminal no longer exists.");
    if (typeof title !== "string" || !title.trim() || title.length > 120) {
      throw new UserError("invalid_params", "Enter a title of up to 120 characters.");
    }
    terminal.title = title.trim();
    this.onChange(this.list());
    return this.list().find((item) => item.id === id) as TerminalSession;
  }

  async create(cwd: string): Promise<TerminalSession> {
    // Sessions that have ended hold no more than a title, so they never take a slot.
    for (const [id, item] of this.terminals) {
      if (!item.running) this.terminals.delete(id);
    }
    if (this.terminals.size >= MAX_SESSIONS) {
      throw new UserError("limit", `You can run up to ${MAX_SESSIONS} terminals at once.`);
    }
    this.counter += 1;
    const terminal: Terminal = {
      id: randomUUID(),
      title: `Terminal ${this.counter}`,
      running: true,
      exitCode: null,
      createdAt: Date.now(),
      pty: await this.spawn(cwd),
      scrollback: "",
      listeners: new Set(),
    };
    terminal.pty.onData((data) => {
      terminal.scrollback = (terminal.scrollback + data).slice(-MAX_SCROLLBACK);
      for (const listener of terminal.listeners) listener.output(data);
    });
    terminal.pty.onExit(({ exitCode }) => {
      clearTimeout(terminal.killTimer);
      terminal.running = false;
      terminal.exitCode = exitCode;
      for (const listener of terminal.listeners) listener.exit(exitCode);
      this.onChange(this.list());
      // Reported as stopped first, then gone: a finished shell must not look like a running slot.
      setTimeout(() => {
        this.terminals.delete(terminal.id);
        this.onChange(this.list());
      }, FINISHED_LINGER_MS).unref();
    });
    this.terminals.set(terminal.id, terminal);
    this.onChange(this.list());
    return this.list().find((item) => item.id === terminal.id) as TerminalSession;
  }

  /**
   * node-pty throws a bare "posix_spawnp failed" when it cannot get a pseudo-terminal, which
   * says nothing to the owner. This says what happened and what to do about it.
   */
  private async spawn(cwd: string): Promise<IPty> {
    try {
      return spawn("/bin/bash", ["--login"], {
        name: "xterm-256color",
        cols: 100,
        rows: 30,
        cwd,
        env: cleanEnvironment(this.extraPath),
      });
    } catch (failure) {
      console.error("Sysmate terminal: could not start a shell:", failure);
      throw new UserError(
        "unavailable",
        "Sysmate could not open a terminal. This host has no spare pseudo-terminal, so close " +
          "other terminals or shells and try again.",
      );
    }
  }

  /** Returns the scrollback so far, or nothing if the session does not exist. */
  attach(id: string, listener: Listener): { scrollback: string; detach: () => void } | undefined {
    const terminal = this.terminals.get(id);
    if (!terminal) return undefined;
    terminal.listeners.add(listener);
    return { scrollback: terminal.scrollback, detach: () => terminal.listeners.delete(listener) };
  }

  write(id: string, data: unknown): void {
    const terminal = this.terminals.get(id);
    if (terminal?.running && typeof data === "string") terminal.pty.write(data);
  }

  resize(id: string, cols: unknown, rows: unknown): void {
    const terminal = this.terminals.get(id);
    if (terminal?.running && validSize(cols, 500) && validSize(rows, 200)) terminal.pty.resize(cols, rows);
  }

  stop(id: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new UserError("not_found", "That terminal no longer exists.");
    if (!terminal.running) return;
    terminal.pty.kill("SIGHUP");
    terminal.killTimer = setTimeout(() => terminal.pty.kill("SIGKILL"), KILL_DELAY_MS);
    terminal.killTimer.unref();
  }

  remove(id: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new UserError("not_found", "That terminal no longer exists.");
    if (terminal.running) throw new UserError("busy", "Stop this terminal before removing it.");
    this.terminals.delete(id);
    this.onChange(this.list());
  }

  stopAll(): void {
    for (const terminal of this.terminals.values()) {
      if (terminal.running) terminal.pty.kill("SIGKILL");
    }
  }
}
