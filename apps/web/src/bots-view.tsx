import type { Bot, Team, ToolInfo } from "@sysmate/contracts";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { deleteBot, deleteTeam, duplicateBot, saveBot, saveTeam } from "./api";
import { BOT_COLORS, BOT_FACES, BotFace, faceLabel } from "./bot-face";
import { Icon } from "./icon";
import { TemplateBar } from "./templates";
import type { Workspace } from "./workspace";

const idFromHash = (view: string) => new RegExp(`^#/${view}/([\\w-]+)$`).exec(location.hash)?.[1];

function useSelectedId(view: string) {
  const [selected, setSelected] = useState(() => idFromHash(view));
  useEffect(() => {
    const update = () => setSelected(idFromHash(view));
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, [view]);
  return selected;
}

function ConfirmDelete({ name, text, onConfirm, onClose }: { name: string; text: string; onConfirm: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return (
    <dialog ref={dialog} class="app-dialog" aria-labelledby="delete-entity-title" onClose={onClose}>
      <h2 id="delete-entity-title">Delete {name}?</h2>
      <p class="dialog-description">{text}</p>
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={onClose}>Cancel</button>
        <button type="button" class="button button-primary" onClick={() => { onConfirm(); onClose(); }}>Delete</button>
      </div>
    </dialog>
  );
}

const SYSMATE_ROSTER = ["Ada", "Bram", "Cleo", "Dara", "Emil", "Faye", "Gus", "Hana", "Ivo", "Juno"];


/** The next unused name, from the roster chosen in Settings. */
function suggestName({ settings, bots }: Workspace) {
  const custom = settings?.["sysmate.agents.customNames"].split(",").map((name) => name.trim()).filter(Boolean) ?? [];
  const roster = settings?.["sysmate.agents.namingMode"] === "custom" ? custom : SYSMATE_ROSTER;
  return roster.find((name) => !bots.some((bot) => bot.name === name)) ?? "";
}

function EditorDialog({ children, titleId, onClose }: { children: ComponentChildren; titleId: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return <dialog ref={dialog} class="app-dialog editor-dialog" aria-labelledby={titleId} onClose={onClose}>{children}</dialog>;
}

/** Built-in tools by name: the groups a person thinks in, not the order they were written. */
const TOOL_GROUPS: [RegExp, string][] = [
  [/^files_/, "Files"],
  [/^spreadsheet_/, "Files"],
  [/^(create_note|note_)/, "Notes"],
  [/^terminal_/, "Terminal"],
  [/^(web_fetch|browser_read|connector_fetch)$/, "Web"],
  [/^browser_/, "Browser"],
  [/^(email_|gmail_|calendar_)/, "Email & calendar"],
  [/^memory_/, "Memory"],
  [/^(goal_|propose_ideas)/, "Goals & ideas"],
  [/^home_/, "Home & to-dos"],
  [/^routine_/, "Automations"],
  [/^skill_/, "Skills"],
  [/^(speak|image_)/, "Voice & images"],
];
const groupOf = (tool: ToolInfo) => tool.group ?? TOOL_GROUPS.find(([pattern]) => pattern.test(tool.name))?.[1] ?? "Other";

type ToolItem = { key: string; label: string; description: string; names: string[]; asks: boolean };
type ToolGroup = { title: string; addon: boolean; items: ToolItem[] };
type ToolFilterTab = "all" | "builtin" | "addons" | "readonly" | "selected";

const TOOL_PREFIX_RE = /^(?:mcp_[a-z0-9-]+_)?(?:m365|tickets?|ticket|cloudflare|unifi|ninjaone|action1|halopsa|level|breeze|gws|custom_api)_/i;

function friendlyToolLabel(tool: ToolInfo): string {
  const raw = tool.title || tool.name;
  if (!/^[a-z0-9_.-]+$/i.test(raw)) return raw;
  const stripped = raw.replace(TOOL_PREFIX_RE, "");
  const clean = (stripped || raw).replace(/[_.-]+/g, " ").trim();
  return clean.replace(/^./, (first) => first.toUpperCase());
}

/** The bot editor's tool list: grouped, filtered, searchable, with one-click read-only presets. */
function ToolPicker({ tools, selected, onChange, browserTools }: {
  tools: ToolInfo[];
  selected: string[];
  onChange: (next: string[]) => void;
  browserTools: string[];
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<ToolFilterTab>("all");
  // Start collapsed so large MSP toolsets stay easy to scan; open any group with one click or search.
  const [open, setOpen] = useState<Set<string>>(() => new Set());

  const groups: ToolGroup[] = [];
  const add = (title: string, addon: boolean, item: ToolItem) => {
    let group = groups.find((entry) => entry.title === title);
    if (!group) groups.push((group = { title, addon, items: [] }));
    group.items.push(item);
  };
  for (const tool of tools) {
    if (browserTools.includes(tool.name)) continue;
    add(groupOf(tool), Boolean(tool.group), {
      key: tool.name,
      label: friendlyToolLabel(tool),
      description: tool.description,
      names: [tool.name],
      asks: tool.needsApproval,
    });
  }
  // Browser control is one choice: a bot that can open pages gets the clicks to use them too.
  if (browserTools.length) {
    add("Browser", false, {
      key: "browser-control", label: "Control the browser",
      description: "See, click, type and move through pages in your visible browser.", names: browserTools, asks: true,
    });
  }
  // Built-in groups in the order above, then the add-ons/integrations alphabetically.
  const order = TOOL_GROUPS.map(([, title]) => title);
  groups.sort((a, b) => Number(a.addon) - Number(b.addon) || (order.indexOf(a.title) + 1 || 99) - (order.indexOf(b.title) + 1 || 99) || a.title.localeCompare(b.title));

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const isOn = (item: ToolItem) => item.names.every((name) => selected.includes(name));
  const matches = (group: ToolGroup, item: ToolItem) => {
    if (tab === "builtin" && group.addon) return false;
    if (tab === "addons" && !group.addon) return false;
    if (tab === "readonly" && item.asks) return false;
    if (tab === "selected" && !item.names.some((name) => selected.includes(name))) return false;
    const text = `${item.label} ${item.description} ${item.names.join(" ")} ${group.title}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const shown = groups
    .map((group) => ({ ...group, items: group.items.filter((item) => matches(group, item)) }))
    .filter((group) => group.items.length);
  const visibleNames = shown.flatMap((group) => group.items.flatMap((item) => item.names));
  const set = (names: string[], on: boolean) =>
    onChange(on ? [...new Set([...selected, ...names])] : selected.filter((name) => !names.includes(name)));
  const filtering = words.length > 0 || tab === "selected";
  const pickedCount = groups.reduce((count, group) => count + group.items.filter(isOn).length, 0);
  const allShownOpen = shown.length > 0 && shown.every((group) => open.has(group.title));
  const toggleOpen = (title: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(title)) next.delete(title);
    else next.add(title);
    return next;
  });

  const builtinGroups = shown.filter((group) => !group.addon);
  const addonGroups = shown.filter((group) => group.addon);

  const renderGroup = (group: ToolGroup) => {
    const names = group.items.flatMap((item) => item.names);
    const readOnlyNames = group.items.filter((item) => !item.asks).flatMap((item) => item.names);
    const hasMixedSafety = readOnlyNames.length > 0 && readOnlyNames.length < names.length;
    const readOnlyAllOn = readOnlyNames.length > 0 && readOnlyNames.every((name) => selected.includes(name));
    const picked = group.items.filter(isOn).length;
    const expanded = filtering || open.has(group.title);
    return (
      <section key={group.title} class={picked > 0 ? "tool-group tool-group-active" : "tool-group"}>
        <div class="tool-group-head">
          <input
            type="checkbox"
            aria-label={`All ${group.title} tools`}
            checked={picked === group.items.length}
            ref={(node) => { if (node) node.indeterminate = picked > 0 && picked < group.items.length; }}
            onChange={(event) => set(names, event.currentTarget.checked)}
          />
          <button type="button" class="tool-group-toggle" aria-expanded={expanded} onClick={() => toggleOpen(group.title)}>
            <span class="tool-group-name">{group.title}</span>
            <span class="tool-group-count">{picked} / {group.items.length}</span>
            <Icon name="chevron" />
          </button>
          {hasMixedSafety && (
            <button
              type="button"
              class={readOnlyAllOn ? "button button-small button-soft tool-readonly-btn selected" : "button button-small button-soft tool-readonly-btn"}
              title={`Toggle only the ${readOnlyNames.length} read-only tools in ${group.title}`}
              onClick={() => set(readOnlyNames, !readOnlyAllOn)}
            >
              Read-only
            </button>
          )}
        </div>
        {expanded && (
          <div class="tool-group-body">
            {group.items.map((item) => (
              <label key={item.key} class="team-member-choice" title={item.description || item.key}>
                <input type="checkbox" name={item.key} checked={isOn(item)} onChange={(event) => set(item.names, event.currentTarget.checked)} />
                <span>{item.label}</span>
                {item.asks ? <small class="tool-asks">asks</small> : <small class="tool-safe">read</small>}
              </label>
            ))}
          </div>
        )}
      </section>
    );
  };

  const tabs: [ToolFilterTab, string][] = [
    ["all", "All"],
    ["builtin", "Built-in"],
    ["addons", "Integrations"],
    ["readonly", "Read-only"],
    ["selected", `Selected (${pickedCount})`],
  ];

  return (
    <div class="tool-picker">
      <div class="tool-picker-bar">
        <label class="tool-search">
          <Icon name="search" />
          <span class="sr-only">Find a tool</span>
          <input type="search" placeholder="Search tools or integrations (e.g. tickets, unifi, dns, users)" value={query} onInput={(event) => setQuery(event.currentTarget.value)} />
        </label>
        <button type="button" class="button button-small button-soft" disabled={!shown.length} onClick={() => setOpen(allShownOpen ? new Set() : new Set(shown.map((g) => g.title)))}>
          {allShownOpen ? "Collapse" : "Expand"}
        </button>
        <button type="button" class="button button-small button-soft" disabled={!visibleNames.length} onClick={() => set(visibleNames, !visibleNames.every((name) => selected.includes(name)))}>
          {visibleNames.length && visibleNames.every((name) => selected.includes(name)) ? (filtering || tab !== "all" ? "Clear these" : "Clear all") : (filtering || tab !== "all" ? "Pick these" : "Pick all")}
        </button>
      </div>
      <div class="tool-filter-tabs" role="tablist" aria-label="Filter tools">
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            class={tab === id ? "button button-small button-soft selected" : "button button-small button-soft"}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {shown.length === 0 && <p class="field-help">{tools.length ? "No tool matches that filter." : "No tools are available yet."}</p>}
      {builtinGroups.length > 0 && addonGroups.length > 0 && <div class="tool-section-label">Built-in workspace tools</div>}
      {builtinGroups.map(renderGroup)}
      {addonGroups.length > 0 && <div class="tool-section-label">Integrations &amp; add-ons</div>}
      {addonGroups.map(renderGroup)}
    </div>
  );
}

const RECENT_CHATS = 6;

function BotEditor({ bot, workspace, onDone }: { bot?: Bot; workspace: Workspace; onDone: (saved?: Bot) => void }) {
  const [name, setName] = useState(bot?.name ?? suggestName(workspace));
  const [jobTitle, setJobTitle] = useState(bot?.jobTitle ?? "");
  const [signature, setSignature] = useState(bot?.signature ?? "");
  const [instructions, setInstructions] = useState(bot?.instructions ?? "");
  const [model, setModel] = useState(bot?.model ?? "");
  const [tools, setTools] = useState(bot?.tools ?? []);
  const [alwaysAllow, setAlwaysAllow] = useState(bot?.alwaysAllow ?? false);
  const [icon, setIcon] = useState(bot && BOT_FACES.includes(bot.icon) ? bot.icon : "nova");
  const [color, setColor] = useState(bot?.color ?? "violet");
  const [error, setError] = useState<string>();
  const browserTools = workspace.tools.map((tool) => tool.name).filter((name) => name.startsWith("browser_") && name !== "browser_read");

  const submit = async (event: Event) => {
    event.preventDefault();
    try {
      onDone(await saveBot({ id: bot?.id, name, jobTitle, signature, instructions, model: model || null, tools, icon, color, alwaysAllow }));
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  return (
    <form class="directory-form" onSubmit={submit}>
      <h2 id="bot-editor-title">{bot ? `Edit ${bot.name}` : "Add a bot"}</h2>
      <h3 class="editor-section-title">Identity</h3>
      <label class="field-label" for="bot-name">Name</label>
      <input id="bot-name" class="dialog-input" required maxLength={96} value={name} onInput={(event) => setName(event.currentTarget.value)} />
      <label class="field-label">Icon & color</label>
      <div class="bot-avatar-pickers">
        <div class="bot-icon-picker">
          {BOT_FACES.map((face) => (
            <button
              key={face}
              type="button"
              class={`bot-icon-choice ${icon === face ? "selected" : ""}`}
              aria-label={faceLabel(face)}
              aria-pressed={icon === face}
              title={faceLabel(face)}
              onClick={() => setIcon(face)}
            >
              <BotFace icon={face} color={color} size={40} />
            </button>
          ))}
        </div>
        <div class="bot-color-picker">
          {Object.entries(BOT_COLORS).map(([id, value]) => (
            <button
              key={id}
              type="button"
              class={`bot-color-choice ${color === id ? "selected" : ""}`}
              style={{ background: value }}
              aria-label={`Color ${id}`}
              title={id}
              onClick={() => setColor(id)}
            />
          ))}
        </div>
      </div>
      <label class="field-label" for="bot-job">Job title</label>
      <input id="bot-job" class="dialog-input" maxLength={96} placeholder="Research assistant" value={jobTitle} onInput={(event) => setJobTitle(event.currentTarget.value)} />
      <label class="field-label" for="bot-signature">Reply signature</label>
      <textarea id="bot-signature" class="dialog-input" rows={5} maxLength={2000} placeholder="Name, role, company and contact details, one line each. Leave blank to sign with the bot's name only." value={signature} onInput={(event) => setSignature(event.currentTarget.value)} />
      <p class="field-help">Added to the end of public ticket replies this bot signs. Blank signs with the bot's name alone. Private notes are never signed.</p>
      <h3 class="editor-section-title">Directions</h3>
      <label class="field-label" for="bot-instructions">Instructions</label>
      <textarea id="bot-instructions" class="dialog-input" rows={6} maxLength={16_000} placeholder="How this bot should work." value={instructions} onInput={(event) => setInstructions(event.currentTarget.value)} />
      <label class="field-label" for="bot-model">Model</label>
      <select id="bot-model" class="dialog-input" value={model} onChange={(event) => setModel(event.currentTarget.value)}>
        <option value="">Use the chat's model</option>
        {workspace.models.models.map((item) => <option key={item} value={item}>{item}</option>)}
      </select>
      <h3 class="editor-section-title">Tools</h3>
      <ToolPicker tools={workspace.tools} selected={tools} onChange={setTools} browserTools={browserTools} />
      <p class="field-help">Every action a bot takes goes through these tools and your approvals.</p>
      <label class="team-member-choice always-allow-choice">
        <input id="bot-always-allow" type="checkbox" checked={alwaysAllow} onChange={(event) => setAlwaysAllow(event.currentTarget.checked)} />
        <span>Always allow tool calls</span>
      </label>
      <p class="field-help">This bot's tools run without asking, in any chat and in automations. Secret files and saved sign-ins still ask. Only turn it on for a bot you trust with its tools.</p>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">Save bot</button>
      </div>
    </form>
  );
}

function TeamEditor({ team, workspace, onDone }: { team?: Team; workspace: Workspace; onDone: (saved?: Team) => void }) {
  const [name, setName] = useState(team?.name ?? "");
  const [description, setDescription] = useState(team?.description ?? "");
  const [botIds, setBotIds] = useState(team?.botIds ?? []);
  const [error, setError] = useState<string>();

  const submit = async (event: Event) => {
    event.preventDefault();
    try {
      onDone(await saveTeam({ id: team?.id, name, description, botIds }));
    } catch (failure) {
      setError((failure as Error).message);
    }
  };

  return (
    <form class="directory-form" onSubmit={submit}>
      <h2 id="team-editor-title">{team ? `Edit ${team.name}` : "New team"}</h2>
      <h3 class="editor-section-title">Details</h3>
      <label class="field-label" for="team-name">Name</label>
      <input id="team-name" class="dialog-input" required maxLength={96} value={name} onInput={(event) => setName(event.currentTarget.value)} />
      <label class="field-label" for="team-description">Description</label>
      <input id="team-description" class="dialog-input" maxLength={500} value={description} onInput={(event) => setDescription(event.currentTarget.value)} />
      <h3 class="editor-section-title">Members</h3>
      <fieldset class="team-member-choices">
        {workspace.bots.length === 0 && <p class="empty-small">Add a bot first.</p>}
        {workspace.bots.map((bot) => (
          <label key={bot.id} class="team-member-choice">
            <input
              type="checkbox"
              name={bot.name}
              checked={botIds.includes(bot.id)}
              onChange={(event) =>
                setBotIds(event.currentTarget.checked ? [...botIds, bot.id] : botIds.filter((id) => id !== bot.id))
              }
            />
            <span>{bot.name}</span>
          </label>
        ))}
      </fieldset>
      {error && <p class="field-error" role="alert">{error}</p>}
      <div class="dialog-actions">
        <button type="button" class="button button-soft" onClick={() => onDone()}>Cancel</button>
        <button type="submit" class="button button-primary">Save team</button>
      </div>
    </form>
  );
}

function DirectoryPage(props: {
  id: string;
  title: string;
  text: string;
  action: string;
  actionId: string;
  onAdd: () => void;
  extra?: ComponentChildren;
  children: ComponentChildren;
}) {
  return (
    <section id={props.id} class="view directory-view">
      <div class="view-title-row">
        <div>
          <h1>{props.title}</h1>
          <p>{props.text}</p>
        </div>
        <div class="directory-title-actions">
          {props.extra}
          <button id={props.actionId} class="button button-soft" type="button" onClick={props.onAdd}><Icon name="plus" /> {props.action}</button>
        </div>
      </div>
      {props.children}
    </section>
  );
}

function RosterList({ items, emptyTitle, emptyText, emptyIcon, emptyAction, onAdd, onEdit }: {
  items: { id: string; name: string; note: string; href: string; icon?: string; color?: string }[];
  emptyTitle: string;
  emptyText: string;
  emptyIcon: "bot" | "users";
  emptyAction: string;
  onAdd: () => void;
  onEdit?: (id: string) => void;
}) {
  if (items.length === 0) return (
    <div class="directory-empty">
      <span class="directory-empty-mark"><Icon name={emptyIcon} /></span>
      <div class="directory-empty-copy">
        <h2>{emptyTitle}</h2>
        <p>{emptyText}</p>
      </div>
      <button id="empty-roster-action" class="button button-primary" type="button" onClick={onAdd}><Icon name="plus" /> {emptyAction}</button>
    </div>
  );
  return (
    <>
      {items.map((item) => (
        <div key={item.id} class="directory-row">
          <a class="directory-row-main" href={item.href}>
            {item.icon ? (
              <BotFace icon={item.icon} color={item.color} size={48} />
            ) : (
              <span class="row-avatar" aria-hidden="true">{item.name.slice(0, 1).toUpperCase()}</span>
            )}
            <span class="directory-row-name">{item.name}</span>
            {item.note && <small class="routine-state">{item.note}</small>}
          </a>
          {onEdit && (
            <button class="icon-button" type="button" data-action="edit-bot" aria-label={`Edit ${item.name}`} title="Edit" onClick={() => onEdit(item.id)}><Icon name="edit" /></button>
          )}
        </div>
      ))}
    </>
  );
}

export function BotsView({ workspace }: { workspace: Workspace }) {
  const selectedId = useSelectedId("bots");
  const [editing, setEditing] = useState<"new" | "edit">();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const bot = workspace.bots.find((item) => item.id === selectedId);
  const [allChats, setAllChats] = useState(false);
  useEffect(() => setAllChats(false), [selectedId]);

  // #/bots/new from the top bar opens the create-bot dialog.
  useEffect(() => {
    if (selectedId === "new") setEditing("new");
  }, [selectedId]);

  const toolTitles = workspace.tools.filter((tool) => bot?.tools.includes(tool.name)).map((tool) => tool.title);

  const finish = (saved?: Bot) => {
    setEditing(undefined);
    if (saved) location.hash = `#/bots/${saved.id}`;
  };

  return (
    <DirectoryPage
      id="bots-view"
      title="Bots"
      text="Saved agents and the conversations they own."
      action="Add a bot"
      actionId="new-bot-button"
      extra={
        <>
          <a id="memory-link" class="button button-soft" href="#/memory">Memory</a>
          <TemplateBar kind="bot" item={bot} onImported={async (data) => {
            const saved = await saveBot(data);
            location.hash = `#/bots/${saved.id}`;
          }} />
        </>
      }
      onAdd={() => setEditing("new")}
    >
      <div id="bot-detail" class="surface directory-detail">
        {bot ? (
          <>
            <a class="text-action directory-back" href="#/bots"><Icon name="back" /> All bots</a>
            <div class="bot-detail-head">
              <BotFace icon={bot.icon} color={bot.color} size={44} />
              <div class="bot-detail-identity">
                <h2>{bot.name}</h2>
                {bot.jobTitle && <small class="bot-model">{bot.jobTitle}</small>}
              </div>
              <div class="bot-detail-actions">
                <button id="edit-bot-head" class="button button-soft button-small" type="button" onClick={() => setEditing("edit")}><Icon name="edit" /> Edit</button>
              </div>
            </div>
            {bot.instructions && <p class="bot-instructions">{bot.instructions}</p>}
            <dl class="bot-facts">
              <div><dt>Model</dt><dd>{bot.model ?? "The chat's model"}</dd></div>
              <div>
                <dt>Tools</dt>
                <dd>{toolTitles.length ? <><b>{toolTitles.length}</b> · {toolTitles.join(", ")}</> : "None"}</dd>
              </div>
              {bot.alwaysAllow && <div><dt>Approvals</dt><dd>Always allows tool calls</dd></div>}
            </dl>
            {workspace.chats.some((chat) => chat.botId === bot.id) && (
              <div class="bot-chats">
                <h3>Conversations <span class="bot-chats-count">{workspace.chats.filter((chat) => chat.botId === bot.id).length}</span></h3>
                {/* The newest few; automations add a chat per run, so the full list can run long. */}
                {workspace.chats.filter((chat) => chat.botId === bot.id).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, allChats ? undefined : RECENT_CHATS).map((chat) => (
                  <a key={chat.id} class="directory-row" href={`#/chat/${chat.id}`}>
                    <span class="directory-row-name">{chat.title}</span>
                    <small class="routine-state">{new Date(chat.updatedAt).toLocaleDateString()}</small>
                  </a>
                ))}
                {!allChats && workspace.chats.filter((chat) => chat.botId === bot.id).length > RECENT_CHATS && (
                  <button type="button" class="text-action bot-chats-more" onClick={() => setAllChats(true)}>
                    Show all {workspace.chats.filter((chat) => chat.botId === bot.id).length}
                  </button>
                )}
              </div>
            )}
            {error && <p class="field-error" role="alert">{error}</p>}
            <div class="directory-actions">
              <a id="start-bot-chat" class="button button-primary" href={`#/chat?bot=${bot.id}&new=1`}>Start a new chat with {bot.name}</a>
              <button
                id="duplicate-bot"
                class="button button-soft"
                type="button"
                onClick={async () => {
                  try {
                    location.hash = `#/bots/${(await duplicateBot(bot.id)).id}`;
                  } catch (failure) {
                    setError((failure as Error).message);
                  }
                }}
              >
                Duplicate
              </button>
              <button id="delete-bot" class="button button-soft" type="button" onClick={() => setDeleting(true)}>Delete</button>
            </div>
          </>
        ) : (
          <RosterList
            items={workspace.bots.map((item) => ({ id: item.id, name: item.name, note: item.jobTitle, href: `#/chat?bot=${item.id}`, icon: item.icon, color: item.color }))}
            emptyTitle="No bots yet"
            emptyText="Create an agent with its own instructions, model and tools. Give it a clear role and let it handle repeatable work."
            emptyIcon="bot"
            emptyAction="Create your first bot"
            onAdd={() => setEditing("new")}
            onEdit={(id) => { location.hash = `#/bots/${id}`; }}
          />
        )}
      </div>
      {editing && (
        <EditorDialog titleId="bot-editor-title" onClose={() => setEditing(undefined)}>
          <BotEditor key={editing} bot={editing === "edit" ? bot : undefined} workspace={workspace} onDone={finish} />
        </EditorDialog>
      )}
      {deleting && bot && (
        <ConfirmDelete
          name={bot.name}
          text="Past conversations stay, and this bot leaves any teams it was in. It can't be undone."
          onConfirm={() => {
            deleteBot(bot.id).then(() => { location.hash = "#/bots"; }).catch((failure: Error) => setError(failure.message));
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </DirectoryPage>
  );
}

export function TeamsView({ workspace }: { workspace: Workspace }) {
  const selectedId = useSelectedId("teams");
  const [editing, setEditing] = useState<"new" | "edit">();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const team = workspace.teams.find((item) => item.id === selectedId);

  const finish = (saved?: Team) => {
    setEditing(undefined);
    if (saved) location.hash = `#/teams/${saved.id}`;
  };

  return (
    <DirectoryPage
      id="teams-view"
      title="Teams"
      text="Organize conversations and connected bots."
      action="New team"
      actionId="new-team-button"
      onAdd={() => setEditing("new")}
    >
      <div id="team-detail" class="surface directory-detail">
        {team ? (
          <>
            <a class="text-action directory-back" href="#/teams"><Icon name="back" /> All teams</a>
            <h2>{team.name}</h2>
            {team.description && <p class="bot-instructions">{team.description}</p>}
            <ul class="team-bot-list">
              {team.botIds.map((id) => {
                const bot = workspace.bots.find((item) => item.id === id);
                return bot && <li key={id}><a class="team-bot-link" href={`#/bots/${id}`}>{bot.name}</a></li>;
              })}
            </ul>
            {error && <p class="field-error" role="alert">{error}</p>}
            <div class="directory-actions">
              {team.botIds.length > 0 && <a id="start-team-chat" class="button button-primary" href={`#/chat?team=${team.id}`}>Start team conversation</a>}
              <button id="edit-team" class="button button-soft" type="button" onClick={() => setEditing("edit")}>Edit</button>
              <button id="delete-team" class="button button-soft" type="button" onClick={() => setDeleting(true)}>Delete</button>
            </div>
          </>
        ) : (
          <RosterList
            items={workspace.teams.map((item) => ({ id: item.id, name: item.name, note: `${item.botIds.length} bots`, href: `#/teams/${item.id}` }))}
            emptyTitle="No teams yet"
            emptyText="Bring related bots together so they can collaborate on a shared task."
            emptyIcon="users"
            emptyAction="Create your first team"
            onAdd={() => setEditing("new")}
          />
        )}
      </div>
      {editing && (
        <EditorDialog titleId="team-editor-title" onClose={() => setEditing(undefined)}>
          <TeamEditor key={editing} team={editing === "edit" ? team : undefined} workspace={workspace} onDone={finish} />
        </EditorDialog>
      )}
      {deleting && team && (
        <ConfirmDelete
          name={team.name}
          text="Past conversations and the bots themselves stay. It can't be undone."
          onConfirm={() => {
            deleteTeam(team.id).then(() => { location.hash = "#/teams"; }).catch((failure: Error) => setError(failure.message));
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </DirectoryPage>
  );
}
