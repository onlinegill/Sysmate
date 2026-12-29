import type { BrowserInput, BrowserOutput, BrowserState } from "@sysmate/contracts";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { closeBrowser, doneBrowserControl, forgetBrowserSignIns, openBrowser, socketUrl, takeBrowserControl } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

type Frame = { data: string; width: number; height: number };
const MIN_WIDTH = 320;
const MIN_HEIGHT = 240;
const MAX_RETRY_MS = 8_000;
const PASSED_KEYS = new Set([
  "Tab", "Enter", "Backspace", "Escape", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown", "Insert", "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9",
  "F10", "F11", "F12",
]);
const BUTTONS = ["left", "middle", "right"] as const;

const toWebAddress = (entered: string) =>
  /^[a-z][a-z\d+.-]*:/i.test(entered) ? entered : `https://${entered}`;

/** Draws frames on a canvas. It never flickers, and a slow decode drops to the newest frame. */
function useFramePainter(canvas: { current: HTMLCanvasElement | null }, onPaint?: () => void) {
  const latest = useRef<Frame>();
  const decoding = useRef(false);
  return useCallback(function paint(frame: Frame) {
    latest.current = frame;
    if (decoding.current) return;
    decoding.current = true;
    const image = new Image();
    const finish = () => {
      decoding.current = false;
      if (latest.current !== frame && latest.current) paint(latest.current);
    };
    image.onload = () => {
      const target = canvas.current;
      if (target) {
        if (target.width !== image.naturalWidth) target.width = image.naturalWidth;
        if (target.height !== image.naturalHeight) target.height = image.naturalHeight;
        target.getContext("2d")?.drawImage(image, 0, 0);
        onPaint?.();
      }
      finish();
    };
    image.onerror = finish;
    image.src = `data:image/jpeg;base64,${frame.data}`;
  }, [canvas, onPaint]);
}

/** A watch-only view for chat cards. It never resizes or controls the page. */
export function BrowserLivePicture({ id, fallback }: { id: string; fallback?: { image?: string | null; title?: string } }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  const markReady = useCallback(() => setReady(true), []);
  const paint = useFramePainter(canvas, markReady);
  useEffect(() => {
    let stopped = false;
    let connection: WebSocket | undefined;
    let timer = 0;
    const connect = (wait: number) => {
      connection = new WebSocket(socketUrl(`/v1/browser?id=${id}`));
      connection.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as BrowserOutput;
        if (message.type === "frame") {
          paint(message);
        }
      };
      connection.onclose = (event) => {
        if (!stopped && event.code !== 4404) timer = window.setTimeout(() => connect(Math.min(wait * 2, MAX_RETRY_MS)), wait);
      };
    };
    connect(1_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
      connection?.close();
    };
  }, [id, paint]);
  return (
    <>
      <canvas ref={canvas} class={ready ? "browser-card-picture" : "browser-card-picture waiting"} aria-label="Live browser page" />
      {!ready && (
        fallback?.image ? (
          <img class="browser-card-picture" alt={fallback.title || "Browser page"} src={`data:image/jpeg;base64,${fallback.image}`} />
        ) : (
          <div class="browser-card-skeleton" />
        )
      )}
    </>
  );
}

export function BrowserPanel({ id, firstUrl, onClose }: { id: string; firstUrl?: string; onClose: () => void }) {
  const socket = useRef<WebSocket>();
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const frameSize = useRef<{ width: number; height: number }>();
  const [hasFrame, setHasFrame] = useState(false);
  const markHasFrame = useCallback(() => setHasFrame(true), []);
  const paint = useFramePainter(canvas, markHasFrame);
  const [state, setState] = useState<BrowserState>();
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string>();
  const [connected, setConnected] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const expandButton = useRef<HTMLButtonElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const shownUrl = useRef("");

  useEffect(() => {
    if (!expanded) return;
    const leave = (event: KeyboardEvent) => {
      // Inside the page, Esc and Tab belong to the website.
      if (viewport.current?.contains(document.activeElement)) return;
      if (event.key === "Escape") {
        setExpanded(false);
        return;
      }
      // Full window covers the app, so Tab stays inside the browser panel.
      if (event.key !== "Tab" || !panel.current) return;
      const stops = [...panel.current.querySelectorAll<HTMLElement>('button:not(:disabled), input, [tabindex="0"]')];
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      const inside = panel.current.contains(document.activeElement);
      if (event.shiftKey && (!inside || document.activeElement === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || document.activeElement === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    addEventListener("keydown", leave);
    return () => {
      removeEventListener("keydown", leave);
      // Leaving full window puts focus back on the control that opened it.
      expandButton.current?.focus();
    };
  }, [expanded]);

  const send = useCallback((message: BrowserInput) => {
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify(message));
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer = 0;
    let navigated = false;
    const measure = () => {
      const box = viewport.current?.getBoundingClientRect();
      if (box && box.width >= MIN_WIDTH && box.height >= MIN_HEIGHT) {
        send({ type: "resize", width: Math.round(box.width), height: Math.round(box.height) });
      }
    };
    const connect = (wait: number) => {
      const connection = new WebSocket(socketUrl(`/v1/browser?id=${id}`));
      socket.current = connection;
      connection.onopen = () => {
        setConnected(true);
        setError(undefined);
        wait = 1_000;
        measure();
        if (firstUrl && !navigated) {
          navigated = true;
          send({ type: "navigate", url: firstUrl });
        }
      };
      connection.onclose = (event) => {
        setConnected(false);
        if (!stopped && event.code !== 4404) timer = window.setTimeout(() => connect(Math.min(wait * 2, MAX_RETRY_MS)), wait);
      };
      connection.onmessage = (event) => {
        const message = JSON.parse(String(event.data)) as BrowserOutput;
        if (message.type === "frame") {
          frameSize.current = message;
          paint(message);
        } else if (message.type === "clipboard") {
          void navigator.clipboard?.writeText(message.text).catch(() => undefined);
        } else if (message.type === "error") {
          setError(message.message);
        } else if (message.type === "state") {
          setState(message);
          // Only a real change, so a status update never overwrites what the owner is typing.
          if (message.url !== shownUrl.current) {
            shownUrl.current = message.url;
            // Never under the owner's fingers: a page finishing must not replace what they are typing.
            if (document.activeElement !== addressInput.current) setAddress(message.url);
            if (!message.url) addressInput.current?.focus();
          }
        }
      };
    };
    connect(1_000);
    const observer = new ResizeObserver(measure);
    if (viewport.current) observer.observe(viewport.current);
    return () => {
      stopped = true;
      clearTimeout(timer);
      observer.disconnect();
      socket.current?.close();
    };
  }, [id, send, firstUrl, paint]);

  // The picture keeps its shape inside the box, so measure from the picture, not the box.
  const point = (event: MouseEvent) => {
    const box = viewport.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    const width = frameSize.current?.width ?? box.width;
    const height = frameSize.current?.height ?? box.height;
    const scale = Math.min(box.width / width, box.height / height);
    return {
      x: (event.clientX - box.left - (box.width - width * scale) / 2) / scale,
      y: (event.clientY - box.top - (box.height - height * scale) / 2) / scale,
    };
  };

  const clicks = useRef(1);
  const moving = useRef<{ x: number; y: number }>();
  const move = (event: PointerEvent) => {
    const waiting = moving.current;
    moving.current = point(event);
    if (waiting) return;
    requestAnimationFrame(() => {
      if (moving.current) send({ type: "mouse", ...moving.current, button: "left" });
      moving.current = undefined;
    });
  };

  // A trackpad fires dozens of wheel events a second, plus momentum. Sent one by one, the remote
  // Chrome animates each and they pile up, so the page lurches. One combined scroll per frame.
  const wheeling = useRef<{ x: number; y: number; deltaX: number; deltaY: number }>();
  const wheel = (event: WheelEvent) => {
    event.preventDefault();
    const box = viewport.current?.getBoundingClientRect();
    const width = frameSize.current?.width ?? box?.width ?? 1;
    const height = frameSize.current?.height ?? box?.height ?? 1;
    const scale = box ? Math.min(box.width / width, box.height / height) || 1 : 1;
    // Lines and pages (some mice) become pixels; then from the panel's size to the page's.
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
    const pending = wheeling.current;
    const next = {
      ...point(event),
      deltaX: (pending?.deltaX ?? 0) + (event.deltaX * unit) / scale,
      deltaY: (pending?.deltaY ?? 0) + (event.deltaY * unit) / scale,
    };
    wheeling.current = next;
    if (pending) return;
    requestAnimationFrame(() => {
      const scroll = wheeling.current;
      wheeling.current = undefined;
      if (scroll && (Math.abs(scroll.deltaX) >= 1 || Math.abs(scroll.deltaY) >= 1)) {
        send({ type: "wheel", x: scroll.x, y: scroll.y, deltaX: Math.round(scroll.deltaX), deltaY: Math.round(scroll.deltaY) });
      }
    });
  };

  const navigate = (event: Event) => {
    event.preventDefault();
    // Read from the box: a paste and a fast Enter can beat the next redraw.
    const entered = (addressInput.current?.value ?? address).trim();
    if (!entered) return;
    setError(undefined);
    send({ type: "navigate", url: toWebAddress(entered) });
    viewport.current?.focus();
  };

  const keyboard = (event: KeyboardEvent, pressed: boolean) => {
    // Autofill can send a key event with no key.
    if (!event.key) return;
    // On a Mac, Command does what Control does on the Linux browser.
    const command = event.metaKey || event.ctrlKey;
    if (command || event.altKey) {
      if (!pressed || ["Meta", "Control", "Alt", "Shift"].includes(event.key)) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (command && key === "v") return; // The paste event below carries the text.
      event.preventDefault();
      if (command && key === "c") send({ type: "copy" });
      send({
        type: "shortcut",
        key,
        modifiers: [...(command ? ["Control" as const] : []), ...(event.altKey ? ["Alt" as const] : []), ...(event.shiftKey ? ["Shift" as const] : [])],
      });
    } else if (PASSED_KEYS.has(event.key)) {
      event.preventDefault();
      send({ type: "key", key: event.key, pressed });
    } else if (pressed && event.key.length === 1) {
      event.preventDefault();
      send({ type: "text", text: event.key });
    }
  };

  return (
    <div ref={panel} class={expanded ? "browser-panel expanded" : "browser-panel"} role={expanded ? "dialog" : undefined} aria-modal={expanded ? "true" : undefined} aria-label={expanded ? "Browser, full window" : undefined}>
      <div class="browser-toolbar">
        <button class="icon-button" id="browser-back" type="button" aria-label="Go back" title="Go back" disabled={!state?.canGoBack} onClick={() => send({ type: "back" })}><Icon name="back" /></button>
        <button class="icon-button browser-forward" id="browser-forward" type="button" aria-label="Go forward" title="Go forward" disabled={!state?.canGoForward} onClick={() => send({ type: "forward" })}><Icon name="back" /></button>
        <button class="icon-button" id="browser-reload" type="button" aria-label={state?.isLoading ? "Stop loading" : "Reload page"} title={state?.isLoading ? "Stop loading" : "Reload page"} onClick={() => send({ type: state?.isLoading ? "stop" : "reload" })}><Icon name={state?.isLoading ? "close" : "refresh"} /></button>
        <form class="browser-address" onSubmit={navigate}>
          <Icon name={address.startsWith("https:") ? "lock" : "globe"} />
          <input ref={addressInput} id="browser-address" type="text" value={address} aria-label="Page address" placeholder="Enter a web address" spellcheck={false} autocomplete="off" onInput={(event) => setAddress(event.currentTarget.value)} />
        </form>
        <button class="icon-button" id="browser-new-tab" type="button" aria-label="New tab" title="New tab" onClick={() => send({ type: "newTab" })}><Icon name="plus" /></button>
        <button ref={expandButton} class="icon-button" id="browser-expand" type="button" aria-pressed={expanded} aria-label={expanded ? "Exit full window" : "Expand to full window"} title={expanded ? "Exit full window (Esc)" : "Expand to full window"} onClick={() => setExpanded(!expanded)}><Icon name={expanded ? "shrink" : "expand"} /></button>
        <button class="icon-button" id="browser-close" type="button" aria-label="Close browser" title="Close browser" onClick={onClose}><Icon name="close" /></button>
      </div>
      {state && state.tabs.length > 1 && (
        <div class="browser-tabs" role="tablist" aria-label="Browser tabs">
          {state.tabs.map((tab) => (
            <div key={tab.id} class={tab.id === state.activeTabId ? "browser-tab active" : "browser-tab"}>
              <button type="button" role="tab" aria-selected={tab.id === state.activeTabId} onClick={() => send({ type: "activateTab", tabId: tab.id })}>{tab.title || tab.url || "New tab"}</button>
              <button type="button" aria-label="Close tab" onClick={() => send({ type: "closeTab", tabId: tab.id })}><Icon name="close" /></button>
            </div>
          ))}
        </div>
      )}
      <div
        ref={viewport}
        class="browser-viewport"
        tabIndex={0}
        role="application"
        aria-label="Remote browser page. Click to focus, then use the keyboard."
        onPointerDown={(event) => { viewport.current?.focus(); viewport.current?.setPointerCapture(event.pointerId); clicks.current = event.detail || 1; send({ type: "mouse", ...point(event), button: BUTTONS[event.button] ?? "left", clicks: clicks.current, pressed: true }); }}
        onPointerUp={(event) => send({ type: "mouse", ...point(event), button: BUTTONS[event.button] ?? "left", clicks: clicks.current, pressed: false })}
        onPointerMove={move}
        onPaste={(event) => { const text = event.clipboardData?.getData("text"); if (text) { event.preventDefault(); send({ type: "text", text }); } }}
        onContextMenu={(event) => event.preventDefault()}
        onWheel={wheel}
        onKeyDown={(event) => keyboard(event, true)}
        onKeyUp={(event) => keyboard(event, false)}
      >
        <canvas ref={canvas} class="browser-image" hidden={!(hasFrame && state?.url)} aria-label="Live browser page" />
        {!(hasFrame && state?.url) && <p class="browser-placeholder">{connected ? "Enter a web address to begin." : "Connecting to the browser…"}</p>}
      </div>
      {error && <p class="field-error browser-error" role="alert">{error}</p>}
      <div class={connected && !state?.isLoading ? "browser-status quiet" : "browser-status"}><span class={connected ? "work-foot-dot" : "work-foot-dot offline"} /><span>{connected ? (state?.isLoading ? "Loading…" : "Private Chrome session on your host") : "Reconnecting…"}</span></div>
    </div>
  );
}

export function BrowserView({ workspace }: { workspace: Workspace }) {
  const { browsers, fail } = workspace;
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  const [activeId, setActiveId] = useState<string>();
  const [firstUrl, setFirstUrl] = useState<string>();
  const [address, setAddress] = useState("");
  const active = browsers.find((item) => item.id === activeId) ?? browsers[0];

  const start = async (url?: string) => {
    setFirstUrl(url);
    setStarting(true);
    setError(undefined);
    try {
      setActiveId((await openBrowser()).id);
    } catch (failure) {
      fail(failure);
      setError((failure as Error).message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <section id="browser-view" class="view browser-view" aria-labelledby="browser-title">
      <div class="browser-titlebar">
        <h1 id="browser-title">Browser</h1>
        <span class="browser-title-hint">{active?.ownerControl ? "You have control. The bot is paused until you press Done." : ""}</span>
        <button id="forget-sign-ins" class="button button-soft button-small" type="button" title="Sign out of every website in Sysmate's browser" onClick={() => void forgetBrowserSignIns().catch(fail)}>Forget sign-ins</button>
        <button id="open-browser" class="button button-soft button-small" type="button" disabled={starting} onClick={() => start()}><Icon name="plus" /> {starting ? "Starting…" : "New browser"}</button>
        {active && (
          active.ownerControl ? (
            <button id="browser-done" class="button button-primary button-small" type="button" onClick={() => void doneBrowserControl(active.id).catch(fail)}>Done</button>
          ) : (
            <button id="browser-take" class="button button-soft button-small" type="button" onClick={() => void takeBrowserControl(active.id).catch(fail)}>Take control</button>
          )
        )}
      </div>
      {error && <div class="inline-notice" role="alert">{error}</div>}
      {browsers.length > 1 && (
        <div class="browser-sessions">
          {browsers.map((item, index) => (
            <button key={item.id} type="button" class={item.id === active?.id ? "button button-soft button-small selected" : "button button-soft button-small"} onClick={() => setActiveId(item.id)}>Browser {index + 1}</button>
          ))}
        </div>
      )}
      {active ? (
        <BrowserPanel key={active.id} id={active.id} firstUrl={active.id === activeId ? firstUrl : undefined} onClose={() => closeBrowser(active.id).catch(fail)} />
      ) : (
        <div class="browser-panel">
          <form
            class="browser-toolbar"
            onSubmit={(event) => {
              event.preventDefault();
              if (address.trim()) void start(toWebAddress(address.trim()));
            }}
          >
            <div class="browser-address">
              <Icon name="globe" />
              <input id="browser-start-address" type="text" value={address} aria-label="Page address" placeholder="Enter a web address" spellcheck={false} autocomplete="off" disabled={starting} onInput={(event) => setAddress(event.currentTarget.value)} />
            </div>
            <button class="button button-primary button-small" type="submit" disabled={starting || !address.trim()}>{starting ? "Starting…" : "Go"}</button>
          </form>
          <div class="browser-viewport"><p class="browser-placeholder">Enter a web address to start a private Chrome session.</p></div>
        </div>
      )}
    </section>
  );
}
