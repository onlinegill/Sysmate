import { AddonView } from "./addon-view";
import { AutomationsView } from "./automations-view";
import { BotsView, TeamsView } from "./bots-view";
import { BrowserView } from "./browser-view";
import { ChatView } from "./chat-view";
import { DashboardsView } from "./dashboards-view";
import { DocumentsView } from "./documents-view";
import { FeedView } from "./feed-view";
import { FilesView } from "./files-view";
import { GoalsView } from "./goals-view";
import { Home } from "./home-view";
import { Icon, type IconName } from "./icon";
import { MemoryView } from "./memory-view";
import { MediaView } from "./media-view";
import { SettingsView } from "./settings-view";
import { ScriptToolsView } from "./script-tools-view";
import { TerminalView } from "./terminal-view";
import type { Workspace } from "./workspace";

export type ViewName =
  | "home" | "chat" | "activity" | "bots" | "teams" | "terminal" | "files" | "browser" | "settings" | "automations" | "memory" | "documents" | "dashboards" | "goals" | "feed" | "media" | "scripts" | "addon";

export const VIEW_LABELS: Record<ViewName, string> = {
  home: "Home",
  chat: "Chat",
  activity: "Activity",
  bots: "Bots",
  teams: "Teams",
  terminal: "Sessions",
  files: "Files",
  browser: "Browser",
  settings: "Settings",
  automations: "Automations",
  memory: "Memory",
  documents: "Documents",
  dashboards: "Dashboards",
  goals: "Goals",
  feed: "Feed",
  media: "Made",
  scripts: "Scripts",
  addon: "Add-on",
};

const SOON = "Not available yet";

export function viewFromHash(): ViewName {
  const name = location.hash.replace("#/", "").split(/[/?]/, 1)[0] ?? "";
  return Object.hasOwn(VIEW_LABELS, name) ? (name as ViewName) : "home";
}

function TitleRow(props: {
  title: string;
  /** The heading's id, for the section's aria-labelledby. */
  id?: string;
  text: string;
  action: string;
  icon?: IconName;
  href?: string;
}) {
  return (
    <div class="view-title-row">
      <div>
        <h1 id={props.id}>{props.title}</h1>
        <p>{props.text}</p>
      </div>
      {props.href ? (
        <a class="button button-soft" href={props.href}>
          <Icon name={props.icon ?? "plus"} />
          {props.action}
        </a>
      ) : (
        <button class="button button-soft" type="button" disabled title={SOON}>
          <Icon name={props.icon ?? "plus"} />
          {props.action}
        </button>
      )}
    </div>
  );
}

const timeLabel = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function ActivityLines({ workspace }: { workspace: Workspace }) {
  if (!workspace.activity.length) {
    return (
      <div class="activity-empty">
        <span class="activity-empty-mark"><Icon name="activity" /></span>
        <div class="activity-empty-copy">
          <strong>Nothing to show yet</strong>
          <p>Actions, replies and tool activity will appear here as your sessions run.</p>
        </div>
        <a class="button button-soft button-small" href="#/chat"><Icon name="chat" /> Start a session</a>
      </div>
    );
  }
  return (
    <>
      {workspace.activity.map((entry) => (
        <a key={entry.id} class="activity-line" href={`#/chat/${entry.chatId}`}>
          <span class="activity-symbol"><Icon name={entry.kind === "reply" ? "chat" : "lock"} /></span>
          <div class="activity-info">
            <strong>{entry.label}</strong>
            <p>{entry.chatTitle}</p>
            <time dateTime={new Date(entry.at).toISOString()}>{timeLabel(entry.at)}</time>
          </div>
        </a>
      ))}
    </>
  );
}

function Activity({ workspace }: { workspace: Workspace }) {
  return (
    <section id="activity-view" class="view activity-library-view" aria-labelledby="activity-title">
      <TitleRow id="activity-title" title="Activity" text="What your sessions have been doing." action="Open sessions" icon="terminal" href="#/terminal" />
      <div class="surface activity-library-surface">
        <div class="surface-heading">
          <div><h2>Recent activity</h2></div>
          {workspace.activity.length > 0 && (
            <button id="clear-activity" type="button" class="button button-soft button-small" onClick={() => void workspace.clearActivity()}>Clear activity</button>
          )}
        </div>
        <div id="activity-library-feed" class="activity-feed"><ActivityLines workspace={workspace} /></div>
      </div>
    </section>
  );
}

export function Views(props: { view: ViewName; online?: boolean; workspace: Workspace }) {
  const { view, online, workspace } = props;
  switch (view) {
    case "home":
      return <Home online={online} workspace={workspace} />;
    case "chat":
      return <ChatView online={online} workspace={workspace} />;
    case "activity":
      return <Activity workspace={workspace} />;
    case "bots":
      return <BotsView workspace={workspace} />;
    case "teams":
      return <TeamsView workspace={workspace} />;
    case "terminal":
      return <TerminalView workspace={workspace} />;
    case "files":
      return <FilesView workspace={workspace} />;
    case "browser":
      return <BrowserView workspace={workspace} />;
    case "settings":
      return <SettingsView workspace={workspace} />;
    case "automations":
      return <AutomationsView workspace={workspace} />;
    case "memory":
      return <MemoryView workspace={workspace} />;
    case "documents":
      return <DocumentsView />;
    case "dashboards":
      return <DashboardsView />;
    case "goals":
      return <GoalsView workspace={workspace} />;
    case "feed":
      return <FeedView workspace={workspace} />;
    case "media":
      return <MediaView workspace={workspace} />;
    case "scripts":
      return <ScriptToolsView workspace={workspace} />;
    case "addon":
      return <AddonView workspace={workspace} />;
  }
}
