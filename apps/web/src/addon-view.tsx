import { useEffect, useRef, useState } from "preact/hooks";
import type { AddonPageReply, AddonPageRequest } from "@sysmate/contracts";
import { callAddonTool, draftText, getChat, listAddons, modelContext, sendMessage, setAddonKey } from "./api";
import type { Workspace } from "./workspace";

/** `#/addon/<id>` shows that add-on's page. */
export const addonIdFromHash = () => /^#\/addon\/([a-z0-9][a-z0-9-]{0,62})/.exec(location.hash)?.[1];

/** `#/addon/<id>/<ref>` also asks the page to open one of its items, such as a ticket. */
export const addonItemFromHash = (): string | null => {
  const raw = /^#\/addon\/[a-z0-9][a-z0-9-]{0,62}\/(.{1,600})$/.exec(location.hash)?.[1];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw).slice(0, 200);
  } catch {
    return null;
  }
};

const isRequest = (value: unknown): value is AddonPageRequest => {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return message.sysmate === 1 && typeof message.id === "number" && typeof message.type === "string";
};

/**
 * An add-on's page, in a frame sandboxed away from Sysmate: it has an opaque origin, so it can't
 * read Sysmate's cookies, call its API or reach the network. Everything it needs goes through the
 * messages answered here, and those only reach the add-on's own tools and the owner's bots.
 */
export function AddonView({ workspace }: { workspace: Workspace }) {
  const id = addonIdFromHash();
  const frame = useRef<HTMLIFrameElement>(null);
  const [failed, setFailed] = useState(false);
  // Bumped to load the page afresh, which gives it a new token (after a restart or a long idle).
  const [generation, setGeneration] = useState(0);
  const lastReload = useRef(0);
  const bots = useRef(workspace.bots);
  bots.current = workspace.bots;

  useEffect(() => {
    if (!id) return;
    setFailed(false);
    const node = frame.current;
    const reply = (message: AddonPageReply, source?: MessageEventSource | null) => {
      if (frame.current !== node) return;
      const target = source ?? node?.contentWindow;
      if (target && "postMessage" in target) (target as Window).postMessage(message, "*");
    };
    const dark = () => document.documentElement.dataset.theme !== "light";
    const THEME_VARS = ["--bg", "--surface", "--surface-alt", "--stroke", "--ink", "--muted", "--faint", "--accent", "--accent-on", "--info", "--good", "--wait", "--bad", "--signal"];
    const cssVars = (): Record<string, string> => {
      const cs = getComputedStyle(document.documentElement);
      const out: Record<string, string> = {};
      for (const name of THEME_VARS) {
        const value = cs.getPropertyValue(name).trim();
        if (value) out[name] = value;
      }
      return out;
    };
    const themeMsg = () => ({ sysmate: 1 as const, type: "theme" as const, dark: dark(), vars: cssVars() });

    const answer = async (request: AddonPageRequest): Promise<unknown> => {
      switch (request.type) {
        case "call": {
          if (typeof request.tool !== "string") throw new Error("Name a tool.");
          const token = "token" in request && typeof request.token === "string" ? request.token : undefined;
          try {
            return (await callAddonTool(id, request.tool, request.args ?? {}, token)).text;
          } catch (failure) {
            // The page's token is gone (Sysmate restarted, or the page sat idle past its hour). Load
            // the page again for a fresh one, at most once a minute so a broken page can't loop.
            if (/Open the add-on page again/.test((failure as Error).message ?? "") && Date.now() - lastReload.current > 60_000) {
              lastReload.current = Date.now();
              setGeneration((value) => value + 1);
            }
            throw failure;
          }
        }
        case "bots":
          return bots.current.map((bot) => ({ id: bot.id, name: bot.name, profileId: bot.profileId }));
        case "ask": {
          if (!bots.current.some((bot) => bot.id === request.botId)) throw new Error("That bot no longer exists.");
          if (typeof request.text !== "string" || !request.text.trim()) throw new Error("Write what the bot should do.");
          const chat = await sendMessage(request.text.slice(0, 16_000), undefined, undefined, { botId: request.botId });
          if (request.open) location.hash = `#/chat/${chat.id}`;
          return { chatId: chat.id };
        }
        case "draft": {
          if (typeof request.text !== "string" || !request.text.trim()) throw new Error("Write what the model should draft.");
          return await draftText(request.text.slice(0, 24_000), request.system, request.botId);
        }
        case "models":
          return await modelContext(typeof request.botId === "string" ? request.botId : undefined);
        case "chat.get": {
          if (typeof request.chatId !== "string") throw new Error("No chat id.");
          return await getChat(request.chatId);
        }
        case "chat.send": {
          if (typeof request.text !== "string" || !request.text.trim()) throw new Error("Write something.");
          const chat = await sendMessage(request.text.slice(0, 16_000), request.chatId || undefined, undefined, { botId: request.botId });
          return { chatId: chat.id };
        }
        case "item":
          return addonItemFromHash();
        case "addon.keys": {
          const addons = await listAddons();
          return addons.find((addon) => addon.id === id)?.keys ?? [];
        }
        case "addon.setKey": {
          if (typeof request.name !== "string" || !request.name.trim()) throw new Error("Name a key.");
          if (typeof request.value !== "string") throw new Error("Provide a key value.");
          const updated = await setAddonKey(id, request.name, request.value);
          return updated.keys ?? [];
        }
        case "open":
          if (typeof request.chatId !== "string" || !/^[\w-]+$/.test(request.chatId)) throw new Error("That chat is not valid.");
          location.hash = `#/chat/${request.chatId}`;
          return null;
        default:
          throw new Error("Sysmate does not know that request.");
      }
    };

    const listen = (event: MessageEvent) => {
      // Sandboxed add-on documents have the opaque origin "null". Check both origin and the
      // exact window, and reply to the captured source so a slow result cannot cross add-ons.
      if (event.origin !== "null" || event.source !== node?.contentWindow || !isRequest(event.data)) return;
      const request = event.data;
      void answer(request)
        .then((result) => reply({ sysmate: 1, id: request.id, ok: true, result }, event.source))
        .catch((failure: unknown) => reply({ sysmate: 1, id: request.id, ok: false, error: (failure as Error).message || "That did not work." }, event.source));
    };
    addEventListener("message", listen);
    const theme = new MutationObserver(() => reply(themeMsg()));
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-palette"] });
    // The page hears which item to open once it has loaded, and again whenever the link
    // changes while it is showing, so an Open from Today lands on the ticket itself.
    let lastItem: string | null = null;
    const sendItem = () => {
      const item = addonItemFromHash();
      if (item && item !== lastItem) reply({ sysmate: 1, type: "item", ref: item });
      lastItem = item;
    };
    const loaded = () => {
      reply(themeMsg());
      lastItem = null;
      sendItem();
    };
    node?.addEventListener("load", loaded);
    addEventListener("hashchange", sendItem);
    return () => {
      removeEventListener("hashchange", sendItem);
      removeEventListener("message", listen);
      theme.disconnect();
      node?.removeEventListener("load", loaded);
    };
  }, [id, generation]);

  if (!id) return <div class="panel-empty">That add-on page does not exist.</div>;
  return (
    <section class="addon-page">
      {failed && <p class="field-error" role="alert">The add-on page could not be loaded. Check that the add-on is switched on.</p>}
      <iframe
        ref={frame}
        key={`${id}-${generation}`}
        class="addon-frame"
        title="Add-on page"
        src={`/v1/addons/${id}/page?profile=${encodeURIComponent(workspace.activeProfile)}`}
        // No allow-same-origin: the page gets an opaque origin, apart from Sysmate's session.
        sandbox="allow-scripts"
        referrerpolicy="no-referrer"
        onError={() => setFailed(true)}
      />
    </section>
  );
}
