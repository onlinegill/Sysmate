import { useEffect, useRef, useState } from "preact/hooks";
import { selectProfile, setSetting } from "./api";
import { Icon } from "./icon";
import type { Workspace } from "./workspace";

const SPACES = [
  {
    id: "personal", icon: "home" as const, title: "Personal",
    text: "Your own chats, notes and reminders.",
    tools: ["Documents, notes and reminders", "Watches and daily routines", "Any MCP server you add"],
  },
  {
    id: "work", icon: "cpu" as const, title: "Work",
    text: "Tickets, devices and client systems.",
    tools: ["Tickets and HaloPSA", "NinjaOne, Action1, Level and Breeze", "Microsoft 365, UniFi and Cloudflare"],
  },
];

/** Shown to the owner once, at first sign-in: what the two spaces are for and where tools are switched on. */
export function Welcome({ workspace }: { workspace: Workspace }) {
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const ids = new Set(workspace.profiles.map((profile) => profile.id));
  const show = workspace.settings?.["sysmate.welcome.seen"] === "off" && ids.has("personal") && ids.has("work");
  useEffect(() => { if (show) heading.current?.focus(); }, [show]);
  if (!show) return null;

  const finish = async (hash: string, profile?: string) => {
    setBusy(true);
    try {
      workspace.setSettings(await setSetting("sysmate.welcome.seen", "on"));
      location.hash = hash;
      if (profile && profile !== workspace.activeProfile) {
        await selectProfile(profile);
        location.reload();
      }
    } catch (failure) {
      workspace.fail(failure as Error);
      setBusy(false);
    }
  };

  return (
    <div class="welcome-backdrop">
      <section id="welcome" class="welcome" role="dialog" aria-modal="true" aria-labelledby="welcome-title"
        onKeyDown={(event) => { if (event.key === "Escape" && !busy) void finish("#/home"); }}>
        <h1 id="welcome-title" ref={heading} tabIndex={-1}>Welcome to Sysmate</h1>
        <p>You have two separate spaces. Each keeps its own chats, bots, files and saved logins, and its own tools.</p>
        <div class="welcome-spaces">
          {SPACES.map((space) => (
            <div key={space.id} class="welcome-space">
              <strong><Icon name={space.icon} /> {space.title}</strong>
              <p>{space.text}</p>
              <ul>{space.tools.map((tool) => <li key={tool}><Icon name="check" /> {tool}</li>)}</ul>
              <button id={`welcome-${space.id}`} class="button button-soft button-small" type="button" disabled={busy}
                onClick={() => void finish("#/settings/addons", space.id)}>
                Choose {space.title} tools
              </button>
            </div>
          ))}
        </div>
        <p class="welcome-note">
          Everything starts switched off. Turn tools on under <b>Settings → Add-ons</b> and <b>MCP servers</b>, and pick
          Personal, Work or both for each one. Switch spaces any time at the top of the sidebar.
        </p>
        <div class="welcome-actions">
          <button id="welcome-later" class="button button-soft" type="button" disabled={busy} onClick={() => void finish("#/home")}>Look around first</button>
          <button id="welcome-ai" class="button button-primary" type="button" disabled={busy} onClick={() => void finish(workspace.needsModel ? "#/settings/models" : "#/home")}>
            {workspace.needsModel ? "Start: connect an AI" : "Start"}
          </button>
        </div>
      </section>
    </div>
  );
}
