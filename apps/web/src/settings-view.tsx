import type { BackupInfo, Bot, ConnectorStatus, EmailStatus, HeartbeatStatus, ImapStatus, McpServerInfo, McpServerInput, SavedLogin, Skill, ProviderStatus, SettingKey, TelegramStatus, ThemeId, AddonInfo, DiscretionKind, DiscretionRule, PermissionHistoryEntry, Profile, UserSummary } from "@sysmate/contracts";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import {
  changePassword, createBackup, deleteBackup, emailDisconnect, emailSave, emailStatus, emailTest, fetchLocalModels, fetchProviderModels, setProviderModel, deleteLogin, deleteSkill, heartbeatRun, heartbeatSave, heartbeatStatus, listLogins, listSkills, saveLogin, saveSkill, imapDisconnect, imapSave, imapStatus, imapTest, googleAuthUrl, googleDisconnect, googleStatus,
  listBackups, listProviders, removeProviderKey, restoreBackup, saveProviderKey, setLocalKey, setLocalModel, setLocalUrl, setSetting, telegramConnect, telegramDisconnect,
  telegramApproveGroup, telegramGroupCode, telegramPair, telegramRevokeGroup, telegramSetBot, telegramStatus, telegramUnpair, testProvider, type GoogleStatus,
  deleteMcpServer, listMcpServers, reconnectMcpServer, saveMcpServer, listAddons, setAddonEnabled, setAddonKey, setAddonProfiles, setMcpProfiles,
  createUser, deleteUser, listProfiles, listUsers, listUserServers, resetUserPassword, updateUser,
  deleteDiscretion, listDiscretion, listPermissions, saveDiscretion,
  configureConnector, connectorAuthUrl, disconnectConnector, forgetConnector, listConnectors, saveBot,
} from "./api";
import jsQR from "jsqr";
import { CHANGELOG } from "./changelog";
import { BotFace } from "./bot-face";
import { Icon, type IconName } from "./icon";
import { speak, speechInputSupported } from "./voice";
import { applyBackground, applyFontScale, applyTheme, BACKGROUNDS, LIGHT_THEMES, THEMES } from "./theme";
import type { Workspace } from "./workspace";

const PAGES: { id: string; title: string; icon: IconName; tint: string }[] = [
  { id: "shortcuts", title: "Shortcuts", icon: "keyboard", tint: "#6c89f0" },
  { id: "appearance", title: "Appearance", icon: "paint", tint: "#ee6aa5" },
  { id: "notifications", title: "Notifications", icon: "bell", tint: "#ef8f4d" },
  { id: "agents", title: "Agents", icon: "bot", tint: "#a86cf0" },
  { id: "models", title: "Models", icon: "models", tint: "#46b7e0" },
  { id: "accounts", title: "Accounts", icon: "accounts", tint: "#4c9aff" },
  { id: "summarizer", title: "Summarizer", icon: "summarizer", tint: "#3ec8b8" },
  { id: "connectors", title: "Connectors", icon: "plug", tint: "#e8a33d" },
  { id: "logins", title: "Saved logins", icon: "lock", tint: "#36b37e" },
  { id: "permissions", title: "Permissions", icon: "lock", tint: "#7c6cf0" },
  { id: "voice", title: "Voice", icon: "voice", tint: "#ee6aa5" },
  { id: "mcp", title: "MCP servers", icon: "mcp", tint: "#46b7e0" },
  { id: "addons", title: "Add-ons", icon: "skills", tint: "#e8a33d" },
  { id: "skills", title: "Skills", icon: "skills", tint: "#3ec8b8" },
  { id: "heartbeat", title: "Heartbeat", icon: "heartbeat", tint: "#ef8f4d" },
  { id: "backup", title: "Backup", icon: "backup", tint: "#4c9aff" },
  { id: "changelog", title: "Change log", icon: "clock", tint: "#7c6cf0" },
];

const pageFromHash = () => {
  const id = /^#\/settings\/([\w-]+)$/.exec(location.hash)?.[1];
  return PAGES.some((page) => page.id === id) ? (id as string) : "appearance";
};

type PageProps = { workspace: Workspace };

/** Runs an action, reporting its result in the place the owner just acted. */
function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string }>();
  const run = useCallback(async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    setMessage(undefined);
    try {
      await action();
      if (done) setMessage({ error: false, text: done });
    } catch (failure) {
      setMessage({ error: true, text: (failure as Error).message });
    } finally {
      setBusy(false);
    }
  }, []);
  const notice = message && (
    <p class={message.error ? "field-error" : "field-help settings-ok"} role={message.error ? "alert" : "status"}>{message.text}</p>
  );
  return { busy, run, notice };
}

function useSetting(workspace: Workspace, key: SettingKey) {
  const save = async (value: string) => {
    try {
      workspace.setSettings(await setSetting(key, value));
    } catch (failure) {
      workspace.fail(failure);
    }
  };
  return [workspace.settings?.[key] ?? "", save] as const;
}

function Section({ title, hint, action, bare, children }: {
  title: string;
  hint?: string;
  action?: ComponentChildren;
  bare?: boolean;
  children: ComponentChildren;
}) {
  return (
    <section class="settings-section">
      <header class="settings-section-head">
        <div>
          <h3>{title}</h3>
          {hint && <p>{hint}</p>}
        </div>
        {action && <div class="settings-section-action">{action}</div>}
      </header>
      <div class={bare ? "settings-group settings-group-bare" : "settings-group"}>{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ComponentChildren }) {
  return (
    <label class="settings-row">
      <span><strong>{label}</strong>{hint && <small>{hint}</small>}</span>
      {children}
    </label>
  );
}

function Toggle({ workspace, setting, label, hint, disabled }: PageProps & { setting: SettingKey; label: string; hint?: string; disabled?: boolean }) {
  const [value, save] = useSetting(workspace, setting);
  return (
    <Row label={label} hint={hint}>
      <input type="checkbox" name={setting} role="switch" checked={value === "on"} disabled={disabled} onChange={(event) => save(event.currentTarget.checked ? "on" : "off")} />
    </Row>
  );
}

function Choice({ workspace, setting, label, hint, options, onSaved }: PageProps & {
  setting: SettingKey; label: string; hint?: string; options: [string, string][]; onSaved?: (value: string) => void;
}) {
  const [value, save] = useSetting(workspace, setting);
  return (
    <Row label={label} hint={hint}>
      <select class="dialog-input" name={setting} value={value} onChange={(event) => { const next = event.currentTarget.value; void save(next); onSaved?.(next); }}>
        {options.map(([id, title]) => <option key={id} value={id}>{title}</option>)}
      </select>
    </Row>
  );
}

function Text({ workspace, setting, label, hint, placeholder }: PageProps & {
  setting: SettingKey; label: string; hint?: string; placeholder?: string;
}) {
  const [value, save] = useSetting(workspace, setting);
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Row label={label} hint={hint}>
      <input
        class="dialog-input"
        name={setting}
        maxLength={80}
        spellcheck={false}
        value={draft}
        placeholder={placeholder}
        onInput={(event) => setDraft(event.currentTarget.value)}
        onBlur={() => { if (draft.trim() !== value) void save(draft.trim()); }}
      />
    </Row>
  );
}

function Shortcuts() {
  const rows: [string, string][] = [
    ["Ctrl K", "Search sessions"], ["Enter", "Send a message"], ["Shift Enter", "New line in a message"],
    ["Ctrl S", "Save the open file"], ["Ctrl Shift M", "Start or stop dictation"], ["Esc", "Close a menu or the sidebar"],
  ];
  return (
    <Section title="Keyboard shortcuts">
      {rows.map(([keys, action]) => <div key={keys} class="settings-row"><span><strong>{action}</strong></span><kbd>{keys}</kbd></div>)}
    </Section>
  );
}

// Violet Dark has no palette of its own, so a preview on a light page needs its colors.
const VIOLET_DARK = { "--bg": "#10121b", "--side": "#161926", "--surface": "#1d2030", "--ink": "#e2e8fb", "--accent": "#ac9cf4", "--stroke": "rgba(226,232,251,.12)" };
const TEXT_SIZES: [string, string, string][] = [["small", "Small", "13px"], ["default", "Default", "16px"], ["large", "Large", "20px"]];

function ThemePreview({ id }: { id: ThemeId }) {
  return (
    <span class="theme-preview" data-theme={LIGHT_THEMES.has(id) ? "light" : "dark"} data-palette={id === "dark" || id === "light" ? undefined : id} style={id === "dark" ? VIOLET_DARK : undefined} aria-hidden="true">
      <span class="theme-preview-side"><i /><i /><i /></span>
      <span class="theme-preview-main">
        <span class="theme-preview-bubble"><i /><i /></span>
        <span class="theme-preview-reply" />
        <span class="theme-preview-input"><b /></span>
      </span>
    </span>
  );
}

function Appearance({ workspace }: PageProps) {
  const [theme, saveTheme] = useSetting(workspace, "sysmate.appearance.theme");
  const [size, saveSize] = useSetting(workspace, "sysmate.appearance.fontScale");
  const [bg, saveBg] = useSetting(workspace, "sysmate.appearance.background");
  const groups: [string, ThemeId[]][] = [
    ["Light", THEMES.filter((item) => LIGHT_THEMES.has(item.id)).map((item) => item.id)],
    ["Dark", THEMES.filter((item) => !LIGHT_THEMES.has(item.id)).map((item) => item.id)],
  ];
  const nameOf = (id: ThemeId) => THEMES.find((item) => item.id === id)?.name ?? id;
  return (
    <>
      <Section title="Theme" bare>
        {groups.map(([title, ids]) => (
          <div key={title}>
            <p class="appearance-subtitle">{title}</p>
            <div class="theme-grid">
              {ids.map((id) => (
                <label key={id} class={id === theme ? "theme-choice selected" : "theme-choice"}>
                  <input type="radio" name="sysmate.appearance.theme" value={id} checked={id === theme} onChange={() => { void saveTheme(id); applyTheme(id); }} />
                  <ThemePreview id={id} />
                  <span class="theme-choice-name">{nameOf(id)}{id === theme && <Icon name="check" />}</span>
                </label>
              ))}
            </div>
          </div>
        ))}
      </Section>
      <Section title="Text size" bare>
        <div class="size-choices">
          {TEXT_SIZES.map(([id, title, sample]) => (
            <label key={id} class={id === size ? "size-choice selected" : "size-choice"}>
              <input type="radio" name="sysmate.appearance.fontScale" value={id} checked={id === size} onChange={() => { void saveSize(id); applyFontScale(id); }} />
              <span style={{ fontSize: sample }}>Aa</span>
              <small>{title}</small>
            </label>
          ))}
        </div>
      </Section>
      <Section title="Background" bare>
        <div class="bg-grid">
          {BACKGROUNDS.map((item) => (
            <label key={item.id} class={item.id === bg ? "bg-choice selected" : "bg-choice"}>
              <input type="radio" name="sysmate.appearance.background" value={item.id} checked={item.id === bg} onChange={() => { void saveBg(item.id); applyBackground(item.id); }} />
              <span class="bg-swatch" style={{ background: item.swatch }} />
              <span class="theme-choice-name">{item.name}{item.id === bg && <Icon name="check" />}</span>
            </label>
          ))}
        </div>
        <p class="field-help">A soft wash behind the workspace. Surfaces stay readable on any theme.</p>
      </Section>
    </>
  );
}

function Notifications({ workspace }: PageProps) {
  const [permission, setPermission] = useState(typeof Notification === "undefined" ? "denied" : Notification.permission);
  const enabled = workspace.settings?.["sysmate.notifications.enabled"] === "on";
  return (
    <>
      <Section title="Work completion">
        <Toggle workspace={workspace} setting="sysmate.notifications.enabled" label="Notify when work finishes" hint="Only when Sysmate's tab is in the background." />
        <Toggle workspace={workspace} setting="sysmate.notifications.bots" label="Bots" disabled={!enabled} />
        <Toggle workspace={workspace} setting="sysmate.notifications.sessions" label="Sessions" disabled={!enabled} />
        <Toggle workspace={workspace} setting="sysmate.notifications.sound" label="Play a sound" disabled={!enabled} />
      </Section>
      <Section title="Browser permission">
        <div class="settings-row">
          <span><strong>{permission === "granted" ? "Allowed" : permission === "denied" ? "Blocked in this browser" : "Not allowed yet"}</strong></span>
          {permission === "default" && <button class="button button-soft button-small" type="button" onClick={async () => setPermission(await Notification.requestPermission())}>Allow notifications</button>}
        </div>
      </Section>
    </>
  );
}

function Agents({ workspace }: PageProps) {
  const [names, saveNames] = useSetting(workspace, "sysmate.agents.customNames");
  const custom = workspace.settings?.["sysmate.agents.namingMode"] === "custom";
  return (
    <>
      <Section title="Naming">
        <Choice workspace={workspace} setting="sysmate.agents.namingMode" label="New bot names" options={[["sysmate", "Sysmate roster"], ["custom", "Custom roster"]]} />
        {custom && (
          <Row label="Names" hint="Separated by commas.">
            <input id="custom-names" class="dialog-input" key={names} defaultValue={names} maxLength={2000} onBlur={(event) => saveNames(event.currentTarget.value)} />
          </Row>
        )}
      </Section>
      <Section title="Default view">
        <Choice workspace={workspace} setting="sysmate.agents.defaultView" label="New session opens" options={[["chat", "Chat"], ["terminal", "Terminal"]]} />
      </Section>
      <Section title="Memory">
        <Toggle workspace={workspace} setting="sysmate.memory.recall" label="Use saved memory in chats" hint="Matching notes are added to what the model sees." />
        <Toggle
          workspace={workspace}
          setting="sysmate.memory.consolidation"
          label="Tidy repeated memory once a day"
          hint="Notes that say the same thing get folded into the fullest one. Nothing is thrown out: the folded wording stays in the tidy-up log."
        />
      </Section>
      <Section title="Browser">
        <Choice
          workspace={workspace}
          setting="sysmate.browser.agentApproval"
          label="When a bot controls the browser"
          hint="Without asking, a web page could trick a bot into clicking or typing something you didn't intend. Bots can't type into password fields, and the browser reaches public sites only, either way."
          options={[["ask", "Ask to approve each action"], ["auto", "Let it work without asking"]]}
        />
      </Section>
      <Section title="Default permissions">
        <Choice
          workspace={workspace}
          setting="sysmate.agents.permission"
          label="API and local models"
          hint="Read only removes every tool that writes, runs commands or reaches the network."
          options={[["ask", "Ask to approve"], ["readOnly", "Read only"]]}
        />
        <Choice workspace={workspace} setting="sysmate.agents.permission.claude" label="Claude Code" options={[["ask", "Ask to approve"], ["readOnly", "Read only"]]} />
        <Choice workspace={workspace} setting="sysmate.agents.permission.codex" label="Codex" options={[["ask", "Ask to approve"], ["readOnly", "Read only"]]} />
      </Section>
    </>
  );
}

function ProviderRow({ provider, onChanged }: { provider: ProviderStatus; onChanged: () => void }) {
  const [key, setKey] = useState("");
  const [providerModels, setProviderModels] = useState<string[]>();
  const [chosenModel, setChosenModel] = useState(provider.model ?? "");
  const [customModel, setCustomModel] = useState(false);
  const { busy, run, notice } = useAction();
  return (
    <div class="settings-block provider-block" data-provider={provider.id}>
      <div class="settings-row provider-row">
        <span>
          <strong>{provider.label}</strong>
          <small>{provider.ready ? (provider.model ? `Ready · ${provider.model}` : "Ready") : "No key saved"}</small>
        </span>
        {provider.ready ? (
          <span class="settings-actions">
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => void run(async () => {
              const found = await fetchProviderModels(provider.id);
              setProviderModels(found);
              setChosenModel(provider.model && found.includes(provider.model) ? provider.model : (found[0] ?? ""));
              setCustomModel(false);
            }, "Fetched models.")}>Models</button>
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { const { models } = await testProvider(provider.id); return models; }, "Key accepted.")}>Test</button>
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { await removeProviderKey(provider.id); onChanged(); })}>Remove</button>
          </span>
        ) : (
          <form class="settings-actions provider-key-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { await saveProviderKey(provider.id, key); setKey(""); onChanged(); }); }}>
            <input class="dialog-input provider-key-input" type="password" autocomplete="off" aria-label={`${provider.label} API key`} placeholder="Paste API key…" value={key} onInput={(event) => setKey(event.currentTarget.value)} />
            <button class="button button-soft button-small" type="submit" disabled={busy || !key}>Save</button>
          </form>
        )}
      </div>
      {provider.ready && providerModels !== undefined && (
        <div class="settings-inline" style="padding-top: 0;">
          {!customModel ? (
            <select class="dialog-input" aria-label={`${provider.label} model`} value={chosenModel} onChange={(event) => {
              if (event.currentTarget.value === "__custom__") {
                setCustomModel(true);
                setChosenModel("");
              } else {
                setChosenModel(event.currentTarget.value);
              }
            }}>
              {providerModels.map((m) => <option key={m} value={m}>{m}</option>)}
              <option value="__custom__">Custom model name...</option>
            </select>
          ) : (
            <input class="dialog-input" type="text" aria-label={`${provider.label} custom model name`} placeholder="Model name (e.g. deepseek-chat)" value={chosenModel} onInput={(event) => setChosenModel(event.currentTarget.value)} />
          )}
          <button class="button button-soft button-small" type="button" disabled={busy || !chosenModel.trim()} onClick={() => run(async () => {
            await setProviderModel(provider.id, chosenModel.trim());
            setProviderModels(undefined);
            onChanged();
          }, "Model saved.")}>Save</button>
          {customModel && (
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => {
              setCustomModel(false);
              setChosenModel(providerModels[0] ?? "");
            }}>List</button>
          )}
          {provider.model && (
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => {
              await setProviderModel(provider.id, "");
              setProviderModels(undefined);
              onChanged();
            }, "Model reset.")}>Clear</button>
          )}
        </div>
      )}
      {notice}
    </div>
  );
}

function useProviders() {
  const [providers, setProviders] = useState<ProviderStatus[]>();
  const refresh = useCallback(() => listProviders().then(setProviders), []);
  useEffect(() => void refresh().catch(() => setProviders([])), [refresh]);
  return { providers, refresh };
}

function Models({ workspace }: PageProps) {
  const { providers, refresh } = useProviders();
  const local = providers?.find((item) => item.id === "local");
  const [url, setUrl] = useState<string>();
  const [key, setKey] = useState("");
  const [localModels, setLocalModels] = useState<string[]>();
  const [chosenModel, setChosenModel] = useState("");
  const { busy, run, notice } = useAction();
  const changed = () => { void refresh(); void workspace.refreshModels(); };
  return (
    <>
      <Section title="Local model server">
        <div class="settings-inline">
          <input id="local-url" class="dialog-input" aria-label="Local model address" placeholder="http://127.0.0.1:8080/v1" value={url ?? local?.baseUrl ?? ""} onInput={(event) => setUrl(event.currentTarget.value)} />
          <input id="local-key" class="dialog-input" type="password" autocomplete="off" aria-label="Local API key" placeholder={local?.hasKey ? "API key saved" : "Optional API key"} value={key} onInput={(event) => setKey(event.currentTarget.value)} />
          <button id="fetch-models" class="button button-soft button-small" type="button" disabled={busy} onClick={() => void run(async () => { if (url !== undefined) await setLocalUrl(url); if (key) { await setLocalKey(key); setKey(""); } const found = await fetchLocalModels(); changed(); setLocalModels(found); setChosenModel(found[0] ?? ""); }, "Fetched models.")}>Fetch</button>
          {local?.hasKey && <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { await setLocalKey(""); changed(); }, "Key removed.")}>Clear key</button>}
        </div>
        {localModels !== undefined && (
          <div class="settings-inline" style="padding-top: 0;">
            <select id="local-model-pick" class="dialog-input" aria-label="Local model" value={chosenModel} onChange={(event) => setChosenModel(event.currentTarget.value)}>
              {localModels.map((model) => <option key={model} value={model}>{model}</option>)}
            </select>
            <button id="save-local-model" class="button button-soft button-small" type="button" disabled={busy || !chosenModel} onClick={() => run(async () => { await setLocalModel(chosenModel); setLocalModels(undefined); changed(); }, "Model saved.")}>Save model</button>
          </div>
        )}
        {notice}
        <p class="field-help">Current: {local?.model ?? "none"} · Available: {workspace.models.models.join(", ") || "none"}</p>
      </Section>
      <Section title="API providers">
        {providers?.filter((item) => item.kind === "api").map((provider) => <ProviderRow key={provider.id} provider={provider} onChanged={changed} />)}
        <p class="field-help">These work with Sysmate's tools and approvals. Messages go to each provider's servers. Keys are stored encrypted on this host and never shown again.</p>
      </Section>
      <DraftModelSetting workspace={workspace} />
      <SearchBoxSetting workspace={workspace} />
    </>
  );
}

function DraftModelSetting({ workspace }: PageProps) {
  const [value, save] = useSetting(workspace, "sysmate.draft.model");
  const models = workspace.models.models;
  const options: [string, string][] = [["", "Same as selected bot"], ...models.map((m): [string, string] => [m, m])];
  if (value && !models.includes(value)) options.push([value, value]);
  return (
    <Section title="Write reply & drafting">
      <Row label="Drafting model" hint="Used by Write reply, Fix grammar, More formal, and Shorter in Tickets and Email (fast, no tools). Hand to bot still uses each bot's own model.">
        <select id="draft-model" class="dialog-input" aria-label="Drafting model" value={value} onChange={(event) => void save(event.currentTarget.value)}>
          {options.map(([val, label]) => <option key={val} value={val}>{label}</option>)}
        </select>
      </Row>
    </Section>
  );
}

function SearchBoxSetting({ workspace }: PageProps) {
  const [value, save] = useSetting(workspace, "sysmate.search.url");
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Section title="Web search">
      <Row label="Search address" hint="Your own SearXNG search box, so bots can search the web without a third-party key. Leave empty to switch search off.">
        <input
          id="search-url"
          class="dialog-input"
          name="sysmate.search.url"
          maxLength={2048}
          spellcheck={false}
          autocomplete="off"
          placeholder="http://127.0.0.1:8888"
          value={draft}
          onInput={(event) => setDraft(event.currentTarget.value)}
          onBlur={() => { if (draft.trim() !== value) void save(draft.trim()); }}
        />
      </Row>
    </Section>
  );
}

function ChangePasswordForm() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const { busy, run, notice } = useAction();
  return (
    <form
      class="settings-grid password-grid"
      onSubmit={(event) => {
        event.preventDefault();
        void run(
          async () => {
            await changePassword(current, next);
            setCurrent("");
            setNext("");
          },
          "Password changed.",
        );
      }}
    >
      <input class="dialog-input" type="password" autocomplete="current-password" aria-label="Current password" placeholder="Current password" value={current} onInput={(event) => setCurrent(event.currentTarget.value)} />
      <input class="dialog-input" type="password" autocomplete="new-password" aria-label="New password" placeholder="New password (16+ characters)" value={next} onInput={(event) => setNext(event.currentTarget.value)} />
      <button class="button button-soft button-small" type="submit" disabled={busy || !current || !next}>Change password</button>
      {notice}
    </form>
  );
}

function UsersSection() {
  const [users, setUsers] = useState<UserSummary[]>();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [servers, setServers] = useState<string[]>([]);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [resetFor, setResetFor] = useState<string>();
  const [newPassword, setNewPassword] = useState("");
  const [editEmail, setEditEmail] = useState("");
  const { busy, run, notice } = useAction();

  const load = useCallback(async () => {
    setUsers(await listUsers());
    setProfiles((await listProfiles()).profiles);
    setServers(await listUserServers().catch(() => []));
  }, []);
  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const replace = (updated: UserSummary) =>
    setUsers((current) => current?.map((user) => (user.id === updated.id ? updated : user)));

  const flip = (list: string[], id: string) =>
    list.includes(id) ? list.filter((item) => item !== id) : [...list, id];

  return (
    <Section title="Users">
      {users === undefined && <p class="empty-small">Checking…</p>}
      {users?.map((user) => (
        <div key={user.id} class={`settings-row user-row${user.role === "owner" ? " owner-row" : ""}`}>
          <div class="user-identity">
            <strong>{user.displayName}</strong>
            <small>
              @{user.username} ·{" "}
              {user.role === "owner" ? "Owner — every profile, plus Settings" : user.disabled ? "Disabled" : "Member"}
              {user.email ? ` · ${user.email}` : ""}
            </small>
          </div>
          {user.role !== "owner" && (
            <div class="user-picks">
              <div class="pick-line">
                <span class="pick-label">Profiles</span>
                {profiles.map((profile) => (
                  <label key={profile.id} class="profile-pick">
                    <input
                      type="checkbox"
                      checked={user.profiles.includes(profile.id)}
                      disabled={busy}
                      onChange={() =>
                        void run(async () => replace(await updateUser(user.id, { profiles: flip(user.profiles, profile.id) })))
                      }
                    />
                    {profile.name}
                  </label>
                ))}
              </div>
              {servers.length > 0 && (
                <div class="pick-line">
                  <span class="pick-label">Servers</span>
                  {servers.map((srv) => (
                    <label key={srv} class="profile-pick">
                      <input
                        type="checkbox"
                        checked={(user.servers ?? []).includes(srv)}
                        disabled={busy}
                        onChange={() =>
                          void run(async () => replace(await updateUser(user.id, { servers: flip(user.servers ?? [], srv) })))
                        }
                      />
                      {srv}
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}
          {user.role !== "owner" && (
            <div class="user-actions">
              <button class="button button-soft button-small" type="button" disabled={busy}
                onClick={() => void run(async () => replace(await updateUser(user.id, { disabled: !user.disabled })), user.disabled ? "Enabled." : "Disabled — their sessions are signed out.")}>
                {user.disabled ? "Enable" : "Disable"}
              </button>
              <button class="button button-soft button-small" type="button" disabled={busy}
                onClick={() => { const open = resetFor === user.id; setResetFor(open ? undefined : user.id); setNewPassword(""); setEditEmail(open ? "" : (user.email ?? "")); }}>
                Reset password
              </button>
              <button class="button button-soft button-small" type="button" disabled={busy}
                onClick={() => {
                  if (window.confirm(`Delete the account @${user.username}?`))
                    void run(async () => { await deleteUser(user.id); await load(); }, "Deleted.");
                }}>
                Delete
              </button>
            </div>
          )}
          {resetFor === user.id && (
            <div class="user-reset">
              <input class="dialog-input" type="password" autocomplete="off" data-lpignore="true" aria-label={`New password for ${user.username}`} placeholder={`New password (16+ chars${newPassword ? ` · ${newPassword.length}` : ""})`} value={newPassword} onInput={(event) => setNewPassword(event.currentTarget.value)} />
              <button class="button button-soft button-small" type="button" disabled={busy || newPassword.length < 16}
                onClick={() => void run(async () => { await resetUserPassword(user.id, newPassword); setResetFor(undefined); setNewPassword(""); }, "Password reset.")}>
                Set password
              </button>
              <input class="dialog-input" type="email" autocomplete="off" aria-label={`Email for ${user.username}`} placeholder="Email (optional)" value={editEmail} onInput={(event) => setEditEmail(event.currentTarget.value)} />
              <button class="button button-soft button-small" type="button" disabled={busy}
                onClick={() => void run(async () => { replace(await updateUser(user.id, { email: editEmail.trim() || undefined })); setResetFor(undefined); setEditEmail(""); }, "Email saved.")}>
                Save email
              </button>
            </div>
          )}
        </div>
      ))}
      <div class="settings-row">
        <span>
          <strong>New user</strong>
          <small>They sign in with their own username and password, and only see the profiles you tick.</small>
        </span>
      </div>
      <form
        class="settings-grid user-grid"
        onSubmit={(event) => {
          event.preventDefault();
          void run(
            async () => {
              await createUser({ username, displayName, password, profiles: picked, email: email.trim() || undefined });
              setUsername("");
              setDisplayName("");
              setPassword("");
              setEmail("");
              setPicked([]);
              await load();
            },
            "User created.",
          );
        }}
      >
        <input class="dialog-input" type="text" autocomplete="off" aria-label="Username" placeholder="Username" value={username} onInput={(event) => setUsername(event.currentTarget.value)} />
        <input class="dialog-input" type="text" autocomplete="off" aria-label="Display name" placeholder="Display name" value={displayName} onInput={(event) => setDisplayName(event.currentTarget.value)} />
        <input class="dialog-input" type="email" autocomplete="off" aria-label="Email" placeholder="Email (optional)" value={email} onInput={(event) => setEmail(event.currentTarget.value)} />
        <input class="dialog-input" type="password" autocomplete="new-password" aria-label="Password" placeholder="Password (16+ characters)" value={password} onInput={(event) => setPassword(event.currentTarget.value)} />
        <span class="profile-picks">
          {profiles.map((profile) => (
            <label key={profile.id} class="profile-pick">
              <input type="checkbox" checked={picked.includes(profile.id)} onChange={() => setPicked(flip(picked, profile.id))} /> {profile.name}
            </label>
          ))}
        </span>
        <button class="button button-soft button-small" type="submit" disabled={busy || !username || !password}>Create user</button>
      </form>
      {notice}
    </Section>
  );
}

function Accounts() {
  const { providers } = useProviders();
  return (
    <>
      <Section title="Provider accounts">
        {providers === undefined && <p class="empty-small">Checking…</p>}
        {providers?.filter((item) => item.kind === "cli").map((provider) => (
          <div key={provider.id} class="settings-row" data-account={provider.id}>
            <span>
              <strong>{provider.label}</strong>
              <small>{!provider.installed ? "Not installed" : provider.ready ? "Signed in" : `Not signed in. Run ${provider.signInCommand} in a terminal.`}</small>
            </span>
            {provider.installed && !provider.ready && <a class="button button-soft button-small" href="#/terminal/new">Open terminal</a>}
          </div>
        ))}
      </Section>
      <Section title="Workspace password">
        <ChangePasswordForm />
        <p class="field-help">If you forget your password, reset it from the host: docker compose exec sysmate sysmate-passwd NEWPASSWORD</p>
      </Section>
      <UsersSection />
    </>
  );
}

function Summarizer({ workspace }: PageProps) {
  return (
    <Section title="Summarizer">
      <Toggle workspace={workspace} setting="sysmate.summarizer.titles" label="Generate concise work titles" hint="Uses your local model only. When off, a chat's title comes from your first message." />
    </Section>
  );
}

function Telegram({ workspace }: PageProps) {
  const [status, setStatus] = useState<TelegramStatus>();
  const [token, setToken] = useState("");
  const { busy, run, notice } = useAction();
  useEffect(() => { telegramStatus().then(setStatus).catch(workspace.fail); }, [workspace.fail]);
  const act = (action: () => Promise<TelegramStatus>) => run(async () => setStatus(await action()));
  return (
    <Section title="Telegram bot">
      {!status?.connected ? (
        <form class="settings-inline" onSubmit={(event) => { event.preventDefault(); void run(async () => { setStatus(await telegramConnect(token)); setToken(""); }); }}>
          <input id="telegram-token" class="dialog-input" type="password" autocomplete="off" aria-label="Telegram bot token" placeholder="Bot token from @BotFather" value={token} onInput={(event) => setToken(event.currentTarget.value)} />
          <button class="button button-soft button-small" type="submit" disabled={busy || !token}>Connect Telegram</button>
        </form>
      ) : (
        <>
          <div class="settings-row"><span><strong>@{status.username}</strong><small>{status.paired ? "Paired with your chat" : "Not paired yet"}</small></span>
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => act(telegramDisconnect)}>Disconnect</button></div>
          {status.error && <p class="field-error" role="alert">{status.error}</p>}
          {status.paired ? (
            <div class="settings-row"><span><strong>Your chat</strong></span>
              <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => act(telegramUnpair)}>Unpair</button></div>
          ) : (
            <div class="settings-row">
              <span><strong>Pair your chat</strong><small>{status.pairingCode ? `Send this to your bot within 10 minutes: /pair ${status.pairingCode}` : "Only your paired chat can talk to Sysmate."}</small></span>
              <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => act(telegramPair)}>Generate pairing code</button>
            </div>
          )}
          <Row label="Answer as bot">
            <select class="dialog-input" value={status.botId ?? ""} onChange={(event) => { const id = event.currentTarget.value; void act(() => telegramSetBot(id)); }}>
              <option value="">Sysmate</option>
              {workspace.bots.map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </select>
          </Row>
          <Toggle workspace={workspace} setting="sysmate.telegram.approvals" label="Approve from Telegram" hint="Anyone holding your paired phone could then allow commands." />
          {status.group ? (
            <div class="settings-row" id="telegram-group">
              <span><strong>Approved group {status.group.id}</strong><small>Only sender {status.group.senderId} may instruct Sysmate. Other members are ignored.</small></span>
              <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => act(telegramRevokeGroup)}>Revoke</button>
            </div>
          ) : (
            <div class="settings-row" id="telegram-group">
              <span><strong>Group access</strong><small>{status.groupCode ? `Add your bot to the group, then send there within 10 minutes: /pair ${status.groupCode}` : "For ordinary messages, disable group privacy in BotFather (/setprivacy)."}</small></span>
              <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => act(telegramGroupCode)}>Generate group code</button>
            </div>
          )}
          {status.pendingGroup && (
            <div class="settings-row" id="telegram-pending-group">
              <span><strong>Group {status.pendingGroup.id} is asking</strong><small>Sender {status.pendingGroup.senderId}</small></span>
              <button class="button button-primary button-small" type="button" disabled={busy} onClick={() => act(telegramApproveGroup)}>Approve</button>
            </div>
          )}
        </>
      )}
      {notice}
    </Section>
  );
}

function Email({ workspace }: PageProps) {
  const [form, setForm] = useState<EmailStatus>();
  const [password, setPassword] = useState("");
  const { busy, run, notice } = useAction();
  useEffect(() => { emailStatus().then(setForm).catch(workspace.fail); }, [workspace.fail]);
  if (!form) return null;
  const field = (key: "host" | "username" | "from", label: string) => (
    <Row label={label}><input class="dialog-input" name={`email-${key}`} value={form[key]} onInput={(event) => setForm({ ...form, [key]: event.currentTarget.value })} /></Row>
  );
  return (
    <Section title="Outgoing mail (SMTP)">
      {field("host", "Server")}
      <Row label="Port"><input class="dialog-input" name="email-port" type="number" value={form.port} onInput={(event) => setForm({ ...form, port: Number(event.currentTarget.value) })} /></Row>
      <Row label="Use implicit TLS" hint="Usually port 465. Other ports must offer STARTTLS."><input type="checkbox" name="email-tls" checked={form.implicitTls} onChange={(event) => setForm({ ...form, implicitTls: event.currentTarget.checked })} /></Row>
      {field("username", "Username")}
      {field("from", "From address")}
      <Row label="Password or app password"><input class="dialog-input" name="email-password" type="password" autocomplete="off" placeholder={form.configured ? "Saved" : ""} value={password} onInput={(event) => setPassword(event.currentTarget.value)} /></Row>
      <div class="settings-actions">
        <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { setForm(await emailSave({ ...form, password })); setPassword(""); }, "Saved.")}>Save</button>
        {form.configured && <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(emailTest, "Connected.")}>Test connection</button>}
        {form.configured && <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => setForm(await emailDisconnect()))}>Disconnect</button>}
      </div>
      {notice}
    </Section>
  );
}

function Google({ workspace }: PageProps) {
  const [status, setStatus] = useState<GoogleStatus>();
  const { busy, run, notice } = useAction();
  useEffect(() => { googleStatus().then(setStatus).catch(workspace.fail); }, [workspace.fail]);
  if (!status) return null;
  return (
    <Section title="Google (Calendar & Gmail)">
      {!status.configured ? (
        <p class="field-help">Google is not configured on this server yet. Set SYSMATE_GOOGLE_CLIENT_ID, SYSMATE_GOOGLE_CLIENT_SECRET and SYSMATE_GOOGLE_REDIRECT_URI on the host.</p>
      ) : status.connected ? (
        <div class="settings-row">
          <span><strong>{status.email ?? "Connected"}</strong><small>Calendar + Gmail</small></span>
          <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => setStatus(await googleDisconnect()))}>Disconnect</button>
        </div>
      ) : (
        <div class="settings-row">
          <span><small>Connect your Google account to use the calendar and Gmail tools.</small></span>
          <button id="google-connect" class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { const { url } = await googleAuthUrl(); window.open(url, "_blank", "noopener"); })}>Connect with Google</button>
        </div>
      )}
      {notice}
    </Section>
  );
}

function Imap({ workspace }: PageProps) {
  const [form, setForm] = useState<ImapStatus>();
  const [password, setPassword] = useState("");
  const { busy, run, notice } = useAction();
  useEffect(() => { imapStatus().then(setForm).catch(workspace.fail); }, [workspace.fail]);
  if (!form) return null;
  const toggleBot = (id: string, on: boolean) => {
    const current = form.allowedBots ?? [];
    setForm({ ...form, allowedBots: on ? [...new Set([...current, id])] : current.filter((b) => b !== id) });
  };
  return (
    <Section title="Inbox (IMAP)">
      <Row label="Server"><input class="dialog-input" name="imap-host" placeholder="imap.example.com" value={form.host} onInput={(event) => setForm({ ...form, host: event.currentTarget.value })} /></Row>
      <Row label="Port" hint="Encrypted IMAP, usually 993."><input class="dialog-input" name="imap-port" type="number" value={form.port} onInput={(event) => setForm({ ...form, port: Number(event.currentTarget.value) })} /></Row>
      <Row label="Username"><input class="dialog-input" name="imap-username" value={form.username} onInput={(event) => setForm({ ...form, username: event.currentTarget.value })} /></Row>
      <Row label="Password or app password"><input class="dialog-input" name="imap-password" type="password" autocomplete="off" placeholder={form.configured ? "Saved" : ""} value={password} onInput={(event) => setPassword(event.currentTarget.value)} /></Row>
      <Row label="Bots with inbox access" hint="Only these bots can list/read the inbox. Leave all unticked for every bot.">
        <div class="settings-inline" style="gap: 6px; flex-wrap: wrap;">
          {workspace.bots.map((bot) => (
            <label key={bot.id} class="check" style="white-space: nowrap;">
              <input type="checkbox" checked={(form.allowedBots ?? []).includes(bot.id)} onChange={(event) => toggleBot(bot.id, event.currentTarget.checked)} />
              <span>{bot.name}</span>
            </label>
          ))}
        </div>
      </Row>
      <div class="settings-actions">
        <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { setForm(await imapSave({ ...form, password })); setPassword(""); }, "Saved.")}>Save</button>
        {form.configured && <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(imapTest, "Connected.")}>Test connection</button>}
        {form.configured && <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => setForm(await imapDisconnect()))}>Disconnect</button>}
      </div>
      {notice}
    </Section>
  );
}

type ConnectorState = { telegram?: TelegramStatus; email?: EmailStatus; imap?: ImapStatus; google?: GoogleStatus };

function ManagedConnectors({ workspace }: PageProps) {
  const [items, setItems] = useState<ConnectorStatus[]>([]);
  const [draft, setDraft] = useState<Record<string, { clientId: string; clientSecret: string }>>({});
  const { busy, run, notice } = useAction();
  const refresh = useCallback(() => {
    listConnectors().then(setItems).catch(workspace.fail);
  }, [workspace.fail]);
  useEffect(refresh, [refresh]);
  const field = (id: string, key: "clientId" | "clientSecret") => draft[id]?.[key] ?? "";
  const setField = (id: string, key: "clientId" | "clientSecret", value: string) => {
    setDraft((current) => {
      const entry = current[id] ?? { clientId: "", clientSecret: "" };
      return { ...current, [id]: { ...entry, [key]: value } };
    });
  };
  const replace = (next: ConnectorStatus) => setItems((current) => current.map((item) => (item.id === next.id ? next : item)));
  if (items.length === 0) return null;
  return (
    <>
      <p class="connector-intro">Sign-in for these happens on the other company's own site. Sysmate keeps the keys you give it and the token that site hands back.</p>
      {items.map((item) => (
        <Section key={item.id} title={item.label} hint={item.blurb}>
          {item.connected ? (
            <div class="settings-row">
              <span><strong>{item.account ?? "Connected"}</strong><small>Signed in to {item.label}</small></span>
              <button id={`connector-${item.id}-disconnect`} class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => replace(await disconnectConnector(item.id)), "Disconnected.")}>Disconnect</button>
            </div>
          ) : (
            <>
              {item.configured && (
                <div class="settings-row">
                  <span><small>Set up on this server. Sign in to let Sysmate read from it.</small></span>
                  <button id={`connector-${item.id}-connect`} class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => {
                    const { url } = await connectorAuthUrl(item.id);
                    window.open(url, "_blank", "noopener");
                  }, "Opening sign-in…")}>Connect with {item.label}</button>
                </div>
              )}
              <Row label="Client id" hint="From the app you make on the service's own site.">
                <input class="dialog-input" name={`${item.id}-client-id`} autoComplete="off" spellcheck={false} placeholder={item.configured ? "Saved" : ""} value={field(item.id, "clientId")} onInput={(event) => setField(item.id, "clientId", event.currentTarget.value)} />
              </Row>
              <Row label="Client secret">
                <input class="dialog-input" name={`${item.id}-client-secret`} type="password" autoComplete="off" placeholder={item.configured ? "Saved" : ""} value={field(item.id, "clientSecret")} onInput={(event) => setField(item.id, "clientSecret", event.currentTarget.value)} />
              </Row>
              <div class="settings-actions">
                <button id={`connector-${item.id}-save`} class="button button-primary button-small" type="button" disabled={busy} onClick={() => run(async () => {
                  const saved = await configureConnector(item.id, field(item.id, "clientId").trim(), field(item.id, "clientSecret").trim());
                  replace(saved);
                  setField(item.id, "clientSecret", "");
                }, "Saved.")}>Save keys</button>
                {item.configured && <button id={`connector-${item.id}-forget`} class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => replace(await forgetConnector(item.id)), "Removed.")}>Remove keys</button>}
              </div>
            </>
          )}
          {notice}
        </Section>
      ))}
    </>
  );
}

function Connectors({ workspace }: PageProps) {
  const [open, setOpen] = useState<string>();
  const [state, setState] = useState<ConnectorState>({});
  const dialog = useRef<HTMLDialogElement>(null);
  const refresh = () => {
    void Promise.all([telegramStatus(), emailStatus(), imapStatus(), googleStatus()])
      .then(([telegram, email, imap, google]) => setState({ telegram, email, imap, google }))
      .catch(workspace.fail);
  };
  useEffect(refresh, [workspace.fail]);
  useEffect(() => { if (open) dialog.current?.showModal(); }, [open]);
  const cards: { id: string; name: string; text: string; icon: IconName; tint: string; connected: boolean; detail?: string; form: ComponentChildren }[] = [
    { id: "telegram", name: "Telegram", text: "Talk to your bots and approve actions from your phone.", icon: "send", tint: "#2aabee", connected: Boolean(state.telegram?.connected), detail: state.telegram?.username ? `@${state.telegram.username}` : undefined, form: <Telegram workspace={workspace} /> },
    { id: "imap", name: "IMAP", text: "Let bots list and read your inbox, one approval at a time.", icon: "mail", tint: "#e0813a", connected: Boolean(state.imap?.configured), detail: state.imap?.username, form: <Imap workspace={workspace} /> },
    { id: "smtp", name: "SMTP", text: "Let bots send mail you have approved word for word.", icon: "send", tint: "#7a6cf0", connected: Boolean(state.email?.configured), detail: state.email?.from, form: <Email workspace={workspace} /> },
    { id: "google", name: "Google", text: "Calendar and Gmail tools for your bots.", icon: "calendar", tint: "#34a853", connected: Boolean(state.google?.connected), detail: state.google?.email, form: <Google workspace={workspace} /> },
  ];
  const shown = cards.find((card) => card.id === open);
  return (
    <>
      <p class="connector-intro">Connect once. Every bot you allow can use it.</p>
      <div class="connector-grid">
        {cards.map((card) => (
          <article key={card.id} id={`connector-${card.id}`} class="connector-card">
            <span class="connector-icon" style={{ "--tint": card.tint }}><Icon name={card.icon} /></span>
            <h3>{card.name}</h3>
            <p>{card.text}</p>
            <div class="connector-foot">
              <span class={card.connected ? "connector-state on" : "connector-state"}>{card.connected ? card.detail || "Connected" : "Not connected"}</span>
              <button class={card.connected ? "button button-soft button-small" : "button button-primary button-small"} type="button" onClick={() => setOpen(card.id)}>{card.connected ? "Manage" : "Connect"}</button>
            </div>
          </article>
        ))}
      </div>
      <ManagedConnectors workspace={workspace} />
      {shown && (
        <dialog ref={dialog} class="app-dialog connector-dialog" aria-labelledby={`connector-${shown.id}-title`} onClose={() => { setOpen(undefined); refresh(); }}>
          <div class="connector-dialog-head">
            <h2 id={`connector-${shown.id}-title`}>{shown.name}</h2>
            <button class="icon-button" type="button" aria-label="Close" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
          </div>
          {shown.form}
        </dialog>
      )}
    </>
  );
}

function Voice({ workspace }: PageProps) {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const canListen = speechInputSupported();
  useEffect(() => {
    if (!("speechSynthesis" in window)) return undefined;
    const load = () => setVoices(speechSynthesis.getVoices());
    load();
    speechSynthesis.addEventListener("voiceschanged", load);
    return () => speechSynthesis.removeEventListener("voiceschanged", load);
  }, []);
  return (
    <>
      <p class="connector-intro">Dictation and reading replies run in this browser. Dictation may send your speech to your browser's maker. Sysmate's own clips and pictures are made by your model provider.</p>
      <Section title="Speaking to Sysmate">
        {canListen ? <Toggle workspace={workspace} setting="sysmate.voice.input" label="Dictate messages" hint="Shows a microphone in the chat box. Ctrl Shift M starts and stops it." /> : <p class="field-help">This browser has no speech recognition. Chrome, Edge and Safari do.</p>}
      </Section>
      <Section title="Sysmate speaking">
        <Toggle workspace={workspace} setting="sysmate.voice.replies" label="Read replies aloud" />
        {voices.length > 0 && <Choice workspace={workspace} setting="sysmate.voice.name" label="Voice" options={[["", "Browser default"], ...voices.map((voice): [string, string] => [voice.name, voice.name])]} />}
        <div class="settings-actions"><button id="voice-test" class="button button-soft button-small" type="button" onClick={() => speak("This is how replies will sound.", workspace.settings?.["sysmate.voice.name"])}>Test voice</button></div>
      </Section>
      <Section title="Sysmate's own voice">
        <Toggle workspace={workspace} setting="sysmate.voice.engine" label="Make audio clips" hint="Sysmate speaks using Kitten-TTS-2 Pico (or your configured model provider) and keeps the clip, so Telegram and other browsers can play it too." />
        <Text workspace={workspace} setting="sysmate.voice.model" label="Speech model" placeholder="kitten-tts-2-pico" hint="Left blank uses kitten-tts-2-pico." />
        <Text workspace={workspace} setting="sysmate.voice.speech" label="Speech voice" placeholder="Anna" hint="Left blank uses Anna." />
      </Section>
      <Section title="Pictures">
        <Toggle workspace={workspace} setting="sysmate.images.enabled" label="Draw pictures" hint="Sysmate makes pictures through your model provider and keeps them in Made by Sysmate." />
        <Text workspace={workspace} setting="sysmate.images.model" label="Picture model" placeholder="gpt-image-1" hint="Left blank uses gpt-image-1." />
        <Text workspace={workspace} setting="sysmate.vision.model" label="Vision model" placeholder="Left blank uses the default model" hint="A model on your own server that can read pictures. Bots and watches use it to look at a page. Left blank uses the default model." />
      </Section>
    </>
  );
}

/** Which spaces a tool may be used in. Outside them its page, tools and skill do not exist. */
function SpacePicks({ name, workspace, chosen, disabled, onChange }: {
  name: string; workspace: Workspace; chosen: string[]; disabled: boolean; onChange: (profiles: string[]) => void;
}) {
  return (
    <span class="space-picks" role="group" aria-label={`Spaces that can use ${name}`}>
      <small>Use in</small>
      {workspace.profiles.map((profile) => (
        <label key={profile.id} class="profile-pick">
          <input type="checkbox" checked={chosen.includes(profile.id)} disabled={disabled}
            onChange={() => onChange(chosen.includes(profile.id) ? chosen.filter((id) => id !== profile.id) : [...chosen, profile.id])} />
          {profile.name}
        </label>
      ))}
    </span>
  );
}

function Addons({ workspace }: PageProps) {
  const [addons, setAddons] = useState<AddonInfo[]>([]);
  const { busy, run, notice } = useAction();
  const refresh = () => listAddons().then(setAddons).then(workspace.refreshTools).catch(workspace.fail);
  useEffect(() => void refresh(), [workspace.fail]);
  const toggle = async (addon: AddonInfo) => {
    await setAddonEnabled(addon.id, !addon.enabled);
    await refresh();
  };
  // What the owner is typing for each key, by "<addon>/<KEY>". Cleared once saved: a saved key is never shown again.
  const [typed, setTyped] = useState<Record<string, string>>({});
  // Track which enabled add-ons have their key form manually expanded/collapsed.
  const [openForms, setOpenForms] = useState<Record<string, boolean>>({});
  const saveKey = async (addon: AddonInfo, name: string, value: string) => {
    await setAddonKey(addon.id, name, value);
    setTyped((state) => ({ ...state, [`${addon.id}/${name}`]: "" }));
    await refresh();
  };
  return (
    <>
      <p class="connector-intro">An add-on is a folder that brings a tool and the know-how to use it. Add-ons stay off by default — turn one on to configure its API keys and expose its tools to your bots. Under each one, pick whether Personal, Work or both can use it.</p>
      {addons.length > 0 ? (
        <div class="settings-group">
          {addons.map((addon) => {
            const keys = addon.keys ?? [];
            const savedCount = keys.filter((k) => k.set).length;
            const showForm = addon.enabled && keys.length > 0 && (openForms[addon.id] ?? savedCount === 0);
            const renderKeyRow = (key: NonNullable<AddonInfo["keys"]>[number]) => {
              const slot = `${addon.id}/${key.name}`;
              const inputId = `addon-key-${addon.id}-${key.name}`;
              const value = typed[slot] ?? "";
              return (
                <div key={slot} class="settings-row addon-key" data-key-set={key.set ? "yes" : "no"}>
                  <span>
                    <label for={inputId}><strong>{key.label}</strong></label>
                    <small>
                      {key.set ? "Saved, encrypted on this host. Type a new one to replace it." : "Not set yet."}
                      {key.hint ? ` ${key.hint}` : ""}
                    </small>
                  </span>
                  <span class="settings-actions">
                    <input id={inputId} class="dialog-input" type="password" autoComplete="new-password" spellcheck={false}
                      placeholder={key.set ? "••••••••  (saved)" : key.name} value={value}
                      onInput={(event) => setTyped((state) => ({ ...state, [slot]: event.currentTarget.value }))} />
                    <button class="button button-soft button-small" type="button" disabled={busy || !value.trim()}
                      onClick={() => run(() => saveKey(addon, key.name, value), key.set ? `${key.label} replaced.` : `${key.label} saved.`)}>
                      {key.set ? "Replace" : "Save"}
                    </button>
                    {key.set && (
                      <button class="button button-soft button-small" type="button" disabled={busy}
                        onClick={() => confirm(`Remove the saved ${key.label}? ${addon.name} stops working until a new one is saved.`) && run(() => saveKey(addon, key.name, ""), `${key.label} removed.`)}>
                        Remove
                      </button>
                    )}
                  </span>
                </div>
              );
            };
            return (
              <div key={addon.id}>
                <div class="settings-row" data-addon={addon.enabled ? "on" : "off"}>
                  <span>
                    <strong><i class={addon.enabled ? "state-dot on" : "state-dot"} /> {addon.name}</strong>
                    <small>
                      {addon.description}
                      {addon.enabled && addon.provides.length > 0 ? ` — ${addon.provides.join(", ")}` : ""}
                      {addon.enabled && keys.length > 0 ? ` (${savedCount}/${keys.length} saved)` : ""}
                    </small>
                    <SpacePicks name={addon.name} workspace={workspace} chosen={addon.profiles} disabled={busy}
                      onChange={(profiles) => void run(async () => { await setAddonProfiles(addon.id, profiles); await refresh(); }, `${addon.name}: saved.`)} />
                  </span>
                  <span class="settings-actions">
                    {addon.enabled && addon.page && addon.profiles.includes(workspace.activeProfile) && (
                      <a class="button button-primary button-small" href={`#/addon/${addon.id}`}>Open {addon.page.title}</a>
                    )}
                    {addon.enabled && keys.length > 0 && (
                      <button
                        class="button button-soft button-small"
                        type="button"
                        aria-expanded={showForm}
                        onClick={() => setOpenForms((state) => ({ ...state, [addon.id]: !showForm }))}
                      >
                        {showForm ? "Hide keys" : "Configure"}
                      </button>
                    )}
                    <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(() => toggle(addon), addon.enabled ? "Turned off." : "Turned on.")}>{addon.enabled ? "Turn off" : "Turn on"}</button>
                  </span>
                </div>
                {showForm && keys.map(renderKeyRow)}
              </div>
            );
          })}
        </div>
      ) : <p class="empty-small">No add-ons found. Put a folder with an addon.json in the add-ons folder.</p>}
      {notice}
    </>
  );
}

function McpServers({ workspace }: PageProps) {
  const [servers, setServers] = useState<McpServerInfo[]>([]);
  const [draft, setDraft] = useState<McpServerInput & { argLine?: string }>();
  const { busy, run, notice } = useAction();
  const refresh = () => listMcpServers().then(setServers).then(workspace.refreshTools).catch(workspace.fail);
  useEffect(() => void refresh(), [workspace.fail]);
  const change = (fields: Partial<NonNullable<typeof draft>>) => setDraft({ ...draft, ...fields });
  const http = draft?.transport !== "stdio";
  const save = async () => {
    if (!draft) return;
    const { argLine, ...input } = draft;
    const saved = await saveMcpServer({ ...input, args: (argLine ?? "").split(/\s+/).filter(Boolean) });
    setDraft(undefined);
    await refresh();
    if (saved.error) throw new Error(saved.error);
  };
  return (
    <>
      <p class="connector-intro">Give your bots tools from other apps. Pick whether Personal, Work or both can use each server, and which bot gets which tool under Bots. Every call asks you first.</p>
      {draft && (
        <form id="mcp-form" class="skill-form" onSubmit={(event) => { event.preventDefault(); void run(save, "Connected."); }}>
          <input id="mcp-name" class="dialog-input" aria-label="Server name" placeholder="Name" required maxLength={60} value={draft.name} onInput={(event) => change({ name: event.currentTarget.value })} />
          <select id="mcp-transport" class="dialog-input" aria-label="Connection type" value={draft.transport} onChange={(event) => change({ transport: event.currentTarget.value as "http" | "stdio" })}>
            <option value="http">Remote server (HTTP)</option>
            <option value="stdio">Local command</option>
          </select>
          {http ? (
            <input id="mcp-url" class="dialog-input" aria-label="Server address" placeholder="https://example.com/mcp" required spellcheck={false} value={draft.url ?? ""} onInput={(event) => change({ url: event.currentTarget.value })} />
          ) : (
            <>
              <input id="mcp-command" class="dialog-input" aria-label="Command" placeholder="npx" required spellcheck={false} value={draft.command ?? ""} onInput={(event) => change({ command: event.currentTarget.value })} />
              <input id="mcp-args" class="dialog-input" aria-label="Arguments" placeholder="-y @modelcontextprotocol/server-filesystem /projects" spellcheck={false} value={draft.argLine ?? ""} onInput={(event) => change({ argLine: event.currentTarget.value })} />
              <p class="field-help">The command runs inside Sysmate as its own user. Only add servers you trust.</p>
            </>
          )}
          <textarea id="mcp-secret" class="dialog-input" aria-label={http ? "Headers" : "Environment"} rows={2} spellcheck={false} autocomplete="off" placeholder={draft.id ? "Leave empty to keep what is saved" : http ? "Authorization: Bearer your-key" : "API_KEY=your-key"} value={draft.secret ?? ""} onInput={(event) => change({ secret: event.currentTarget.value })} />
          <div class="settings-actions">
            <button id="mcp-save" class="button button-primary button-small" type="submit" disabled={busy}>Save and connect</button>
            <button class="button button-soft button-small" type="button" onClick={() => setDraft(undefined)}>Cancel</button>
          </div>
        </form>
      )}
      {notice}
      <Section
        title="Servers"
        action={<button id="new-mcp" class="button button-primary button-small" type="button" onClick={() => setDraft({ transport: "http", name: "", url: "" })}><Icon name="plus" /> Add server</button>}
      >
        {servers.length > 0
          ? servers.map((server) => (
            <div key={server.id} class="settings-row" data-mcp={server.status}>
              <span>
                <strong><i class={server.status === "connected" ? "state-dot on" : "state-dot"} /> {server.name}</strong>
                <small>{server.status === "connected" ? `${server.tools.length} ${server.tools.length === 1 ? "tool" : "tools"}: ${server.tools.slice(0, 6).join(", ")}${server.tools.length > 6 ? "…" : ""}` : server.error ?? "Off"}</small>
                {!server.id.startsWith("addon-") && (
                  <SpacePicks name={server.name} workspace={workspace} chosen={server.profiles ?? []} disabled={busy}
                    onChange={(profiles) => void run(async () => { await setMcpProfiles(server.id, profiles); await refresh(); }, `${server.name}: saved.`)} />
                )}
              </span>
              <span class="settings-actions">
                <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => { const next = await reconnectMcpServer(server.id); await refresh(); if (next.error) throw new Error(next.error); }, "Connected.")}>Reconnect</button>
                <button class="button button-soft button-small" type="button" onClick={() => setDraft({ id: server.id, name: server.name, transport: server.transport, url: server.url ?? "", command: server.command ?? "", argLine: server.args.join(" ") })}>Edit</button>
                <button class="icon-button danger" type="button" aria-label={`Delete ${server.name}`} title="Delete" disabled={busy} onClick={() => run(async () => { setServers(await deleteMcpServer(server.id)); await workspace.refreshTools(); })}><Icon name="trash" /></button>
              </span>
            </div>
          ))
          : <p class="empty-small">No MCP servers yet.</p>}
      </Section>
    </>
  );
}

function Skills({ workspace }: PageProps) {
  const [skills, setSkills] = useState<Skill[]>([]);
  const [draft, setDraft] = useState<Partial<Skill>>();
  const { busy, run, notice } = useAction();
  const refresh = () => listSkills().then(setSkills).catch(workspace.fail);
  useEffect(() => void refresh(), [workspace.fail]);

  const profileBots = workspace.bots.filter((bot) => bot.profileId === workspace.activeProfile);

  const toggleBotSkill = async (bot: Bot, enable: boolean) => {
    const nextTools = enable
      ? [...new Set([...bot.tools, "skill_read"])]
      : bot.tools.filter((tool) => tool !== "skill_read");
    await saveBot({
      id: bot.id,
      name: bot.name,
      jobTitle: bot.jobTitle,
      signature: bot.signature,
      instructions: bot.instructions,
      model: bot.model,
      tools: nextTools,
      icon: bot.icon,
      color: bot.color,
      alwaysAllow: bot.alwaysAllow,
    });
  };

  return (
    <>
      <p class="connector-intro">
        Reusable steps your bots can read and follow when a task calls for them. Bots with skill access check these automatically when your request matches a skill's description.
      </p>
      {draft && (
        <form id="skill-form" class="skill-form" onSubmit={(event) => { event.preventDefault(); void run(async () => { await saveSkill(draft); setDraft(undefined); await refresh(); }, "Saved."); }}>
          <input id="skill-name" class="dialog-input" aria-label="Skill name" placeholder="Name" required disabled={Boolean(draft.id)} value={draft.name} onInput={(event) => setDraft({ ...draft, name: event.currentTarget.value })} />
          <input id="skill-description" class="dialog-input" aria-label="When to use it" placeholder="When to use it, in one line (bots read this to decide when to use this skill)" value={draft.description} onInput={(event) => setDraft({ ...draft, description: event.currentTarget.value })} />
          <textarea id="skill-body" class="dialog-input" aria-label="Steps" rows={9} placeholder="The steps, in Markdown" required value={draft.body} onInput={(event) => setDraft({ ...draft, body: event.currentTarget.value })} />
          <div class="settings-actions">
            <button class="button button-primary button-small" type="submit" disabled={busy}>Save skill</button>
            <button class="button button-soft button-small" type="button" onClick={() => setDraft(undefined)}>Cancel</button>
          </div>
        </form>
      )}
      {notice}
      <Section
        title="Skills"
        action={<button id="new-skill" class="button button-primary button-small" type="button" onClick={() => setDraft({ name: "", description: "", body: "" })}><Icon name="plus" /> New skill</button>}
      >
        {skills.length > 0
          ? skills.map((skill) => (
            <div key={skill.id} class="settings-row" data-skill={skill.id}>
              <span><strong>{skill.name}</strong><small>{skill.description}</small></span>
              <span class="settings-actions">
                <button class="button button-soft button-small" type="button" onClick={() => setDraft(skill)}>Edit</button>
                <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => setSkills(await deleteSkill(skill.id)))}>Delete</button>
              </span>
            </div>
          ))
          : <p class="empty-small">No skills saved yet.</p>}
      </Section>

      <Section title="Bot access" hint="Choose which bots can read and run your skills. When enabled, the bot automatically checks your saved skills whenever a task calls for them.">
        {profileBots.length > 0
          ? profileBots.map((bot) => {
            const hasSkills = bot.tools.includes("skill_read");
            return (
              <label key={bot.id} class="settings-row bot-access">
                <span class="bot-access-id">
                  <BotFace icon={bot.icon} color={bot.color} size={28} />
                  <span>
                    <strong>{bot.name}</strong>
                    <small>{bot.jobTitle || (hasSkills ? "Can read and execute skills" : "No skill access")}</small>
                  </span>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`Allow ${bot.name} to read skills`}
                  checked={hasSkills}
                  disabled={busy}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    void run(
                      () => toggleBotSkill(bot, checked),
                      checked ? `Enabled skills for ${bot.name}.` : `Disabled skills for ${bot.name}.`,
                    );
                  }}
                />
              </label>
            );
          })
          : <p class="empty-small">No bots created yet. Add one in <a href="#/bots">Bots</a>.</p>}
      </Section>
    </>
  );
}

function Heartbeat({ workspace }: PageProps) {
  const [status, setStatus] = useState<HeartbeatStatus>();
  const [checks, setChecks] = useState("");
  const { busy, run, notice } = useAction();
  useEffect(() => { heartbeatStatus().then((next) => { setStatus(next); setChecks(next.checks); }).catch(workspace.fail); }, [workspace.fail]);
  if (!status) return null;
  const save = async () => setStatus(await heartbeatSave(checks));
  return (
    <>
      <p class="connector-intro">Sysmate reads this list on a schedule and only speaks up when something is wrong.</p>
      <Section title="Schedule">
        <Toggle workspace={workspace} setting="sysmate.heartbeat.enabled" label="Run the heartbeat" />
        <Choice workspace={workspace} setting="sysmate.heartbeat.minutes" label="How often" options={[["15", "Every 15 minutes"], ["30", "Every 30 minutes"], ["60", "Every hour"], ["240", "Every 4 hours"], ["1440", "Once a day"]]} />
      </Section>
      <Section title="What to check" bare>
        <textarea id="heartbeat-checks" class="dialog-input heartbeat-checks" aria-label="HEARTBEAT.md" rows={9} spellcheck={false} value={checks} onInput={(event) => setChecks(event.currentTarget.value)} />
        <div class="settings-actions">
          <button id="heartbeat-save" class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(save, "Saved.")}>Save</button>
          <button id="heartbeat-run" class="button button-primary button-small" type="button" disabled={busy || status.running} onClick={() => run(async () => { await save(); setStatus(await heartbeatRun()); })}>{busy ? "Checking…" : "Run now"}</button>
        </div>
        {notice}
      </Section>
      {status.runs.length > 0 && (
        <Section title="Recent checks">
          {status.runs.map((item) => (
            <div key={item.id} class="settings-row" data-heartbeat={item.ok ? "ok" : "problem"}>
              <span><strong class={item.ok ? "settings-ok" : ""}>{item.summary}</strong><small>{new Date(item.createdAt).toLocaleString()}</small></span>
              {item.chatId && <a class="button button-soft button-small" href={`#/chat/${item.chatId}`}>Open</a>}
            </div>
          ))}
        </Section>
      )}
    </>
  );
}

async function decodeQrImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  try {
    for (const maxSide of [1400, 900, Math.max(bitmap.width, bitmap.height)]) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) continue;
      ctx.drawImage(bitmap, 0, 0, width, height);
      const image = ctx.getImageData(0, 0, width, height);
      const hit = jsQR(image.data, width, height, { inversionAttempts: "attemptBoth" });
      if (hit?.data) return hit.data.trim();
    }
    throw new Error("Could not find a QR code in that image. Try cropping closer to the QR code.");
  } finally {
    bitmap.close();
  }
}

function SavedLogins({ workspace }: PageProps) {
  const [logins, setLogins] = useState<SavedLogin[]>([]);
  const [form, setForm] = useState({ site: "", username: "", password: "", totp: "" });
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const qrUpload = useRef<HTMLInputElement>(null);
  const { busy, run, notice } = useAction();
  useEffect(() => { listLogins().then(setLogins).catch(workspace.fail); }, [workspace.fail]);
  useEffect(() => {
    if (!scanning) return;
    let active = true;
    let stream: MediaStream | undefined;
    let timer: number | undefined;
    const stop = () => {
      active = false;
      if (timer !== undefined) window.clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Camera access is not available in this browser.");
        }
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (!active) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        await video.play();
        const canvas = document.createElement("canvas");
        timer = window.setInterval(() => {
          if (!active || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const hit = jsQR(frame.data, canvas.width, canvas.height, { inversionAttempts: "attemptBoth" });
          if (hit?.data) {
            setForm((prev) => ({ ...prev, totp: hit.data.trim() }));
            setScanning(false);
            stop();
          }
        }, 200);
      } catch (error) {
        workspace.fail(error);
        setScanning(false);
        stop();
      }
    })();
    return stop;
  }, [scanning, workspace]);
  const field = (key: keyof typeof form, label: string, type: string, required = true, placeholder?: string) => (
    <Row label={label}><input class="dialog-input" name={`login-${key}`} type={type} autocomplete="off" required={required} placeholder={placeholder} value={form[key]} onInput={(event) => setForm({ ...form, [key]: event.currentTarget.value })} /></Row>
  );
  return (
    <>
      <p class="connector-intro">Encrypted on this host. A bot can ask to use a login (and optional 2FA code) on its exact site, with your approval, and never sees the password or 2FA secret.</p>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => { setLogins(await saveLogin({ ...form, totp: form.totp.trim() || undefined })); setForm({ site: "", username: "", password: "", totp: "" }); }, "Saved."); }}>
        <Section title="Add a login">
          <div class="settings-form">
            {field("site", "Site", "text")}
            {field("username", "Username", "text")}
            {field("password", "Password", "password")}
            {field("totp", "2FA secret (optional)", "password", false, "Base32 secret, otpauth:// URI, or scan/upload QR below")}
          </div>
          {scanning && (
            <div style={{ margin: "0.5rem 0" }}>
              <video ref={videoRef} playsInline muted style={{ width: "100%", maxWidth: "320px", borderRadius: "8px", border: "1px solid var(--border)" }} />
            </div>
          )}
          <div class="settings-actions">
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => setScanning((v) => !v)}>
              {scanning ? "Cancel camera" : "Scan with camera"}
            </button>
            <input
              ref={qrUpload}
              type="file"
              accept="image/*"
              hidden
              disabled={busy}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (!file) return;
                void run(async () => {
                  const decoded = await decodeQrImage(file);
                  setForm((prev) => ({ ...prev, totp: decoded }));
                }, "QR code loaded — click Save login.");
              }}
            />
            <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => qrUpload.current?.click()}>
              Upload QR photo
            </button>
            <button class="button button-primary button-small" type="submit" disabled={busy}>Save login</button>
          </div>
          {notice}
        </Section>
      </form>
      {logins.length > 0 && (
        <Section title="Saved">
          {logins.map((login) => (
            <div key={login.id} class="settings-row" data-login={login.origin}>
              <span><strong>{login.origin.replace("https://", "")}</strong><small>{login.username}{login.hasTotp ? " · 2FA" : ""}</small></span>
              <button class="button button-soft button-small" type="button" disabled={busy} onClick={() => run(async () => setLogins(await deleteLogin(login.id)))}>Delete</button>
            </div>
          ))}
        </Section>
      )}
    </>
  );
}

const KIND_LABELS: Record<DiscretionKind, string> = { never_share: "Never share", fine_to_share: "Fine to share" };

const OUTCOME_LABELS: Record<string, string> = {
  approved: "Approved",
  denied: "Denied",
  expired: "No answer",
  auto: "Auto-approved",
  blocked: "Kept back",
};

const DECIDER_LABELS: Record<string, string> = { owner: "you", telegram: "Telegram", system: "Sysmate" };

function Permissions({ workspace }: PageProps) {
  const [rules, setRules] = useState<DiscretionRule[]>([]);
  const [history, setHistory] = useState<PermissionHistoryEntry[]>([]);
  const [draft, setDraft] = useState<Partial<DiscretionRule>>();
  const { busy, run, notice } = useAction();
  const refresh = async () => {
    const [nextRules, nextHistory] = await Promise.all([listDiscretion(), listPermissions()]);
    setRules(nextRules);
    setHistory(nextHistory);
  };
  useEffect(() => void refresh().catch(workspace.fail), [workspace.fail]);
  const chats = workspace.chats;
  const titleOf = (chatId: string | null) => chats.find((chat) => chat.id === chatId)?.title ?? "a chat";

  return (
    <>
      <p class="connector-intro">What your bots may repeat outside Sysmate, and every approval they have asked for.</p>
      <Section
        title="Discretion rules"
        action={
          <button
            id="new-discretion"
            class="button button-primary button-small"
            type="button"
            disabled={!chats.length || busy}
            onClick={() => setDraft({ chatId: chats[0]?.id ?? "", kind: "never_share", pattern: "", note: "" })}
          >
            <Icon name="plus" /> New rule
          </button>
        }
      >
        {draft && (
          <form
            id="discretion-form"
            class="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                await saveDiscretion(draft as DiscretionRule);
                setDraft(undefined);
                await refresh();
              }, "Saved.");
            }}
          >
            <Row label="Chat">
              <select
                id="discretion-chat"
                class="dialog-input"
                value={draft.chatId}
                disabled={busy}
                onChange={(event) => setDraft({ ...draft, chatId: event.currentTarget.value })}
              >
                {chats.map((chat) => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
              </select>
            </Row>
            <Row label="Rule">
              <select
                id="discretion-kind"
                class="dialog-input"
                value={draft.kind}
                disabled={busy}
                onChange={(event) => setDraft({ ...draft, kind: event.currentTarget.value as DiscretionKind })}
              >
                <option value="never_share">Never share this</option>
                <option value="fine_to_share">Fine to share this</option>
              </select>
            </Row>
            <Row label="Word or phrase">
              <input
                id="discretion-pattern"
                class="dialog-input"
                aria-label="Word or phrase"
                placeholder="home address"
                required
                value={draft.pattern}
                onInput={(event) => setDraft({ ...draft, pattern: event.currentTarget.value })}
              />
            </Row>
            <Row label="Note (optional)">
              <input
                id="discretion-note"
                class="dialog-input"
                aria-label="Note"
                placeholder="Why this rule exists"
                value={draft.note}
                onInput={(event) => setDraft({ ...draft, note: event.currentTarget.value })}
              />
            </Row>
            <div class="settings-actions">
              <button class="button button-primary button-small" type="submit" disabled={busy}>Save rule</button>
              <button class="button button-soft button-small" type="button" onClick={() => setDraft(undefined)}>Cancel</button>
            </div>
          </form>
        )}
        {rules.length > 0 ? (
          <>
            {rules.map((rule) => (
              <div key={rule.id} class="settings-row">
                <span>
                  <strong>{KIND_LABELS[rule.kind]} · {rule.pattern}</strong>
                  <small>{titleOf(rule.chatId)}{rule.note ? ` · ${rule.note}` : ""}</small>
                </span>
                <span class="settings-actions">
                  <button class="button button-soft button-small" type="button" onClick={() => setDraft(rule)}>Edit</button>
                  <button
                    class="button button-soft button-small"
                    type="button"
                    disabled={busy}
                    onClick={() => void run(async () => {
                      await deleteDiscretion(rule.id);
                      await refresh();
                    }, "Deleted.")}
                  >
                    Delete
                  </button>
                </span>
              </div>
            ))}
          </>
        ) : (
          <p class="field-help">No rules yet. Sysmate sends what its bots write, and asks when a tool needs approval.</p>
        )}
      </Section>
      {notice}
      <Section title="Approval history">
        {history.length > 0 ? (
          <>
            {history.map((entry) => (
              <div key={entry.id} class="settings-row">
                <span>
                  <strong>{entry.summary}</strong>
                  <small>
                    {OUTCOME_LABELS[entry.outcome] ?? entry.outcome} · {DECIDER_LABELS[entry.decidedBy] ?? entry.decidedBy} · {titleOf(entry.chatId)} ·{" "}
                    {new Date(entry.decidedAt ?? entry.createdAt).toLocaleString()}
                  </small>
                </span>
              </div>
            ))}
          </>
        ) : (
          <p class="field-help">Nothing has been asked yet.</p>
        )}
      </Section>
    </>
  );
}

function Backup() {
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [restoring, setRestoring] = useState<string>();
  const { busy, run, notice } = useAction();
  const refresh = useCallback(() => listBackups().then(setBackups), []);
  useEffect(() => void refresh(), [refresh]);
  return (
    <Section
      title="Backups"
      hint="Your chats, bots, teams, settings and workspace. Keys and tokens are left out, so you enter them again after moving to a new machine."
      action={<button id="create-backup" class="button button-primary button-small" type="button" disabled={busy} onClick={() => run(async () => { await createBackup(); await refresh(); }, "Backup created.")}>Back up</button>}
    >
      {backups.length > 0
        ? backups.map((backup) => (
          <div key={backup.name} class="settings-row" data-backup={backup.name}>
            <span><strong>{new Date(backup.createdAt).toLocaleString()}</strong><small>{(backup.size / 1024).toFixed(0)} KB</small></span>
            <span class="settings-actions">
              <a class="button button-soft button-small" href={`/v1/backups/${backup.name}`} download>Download</a>
              <button class="button button-soft button-small" type="button" disabled={busy} data-action="restore" onClick={() => setRestoring(restoring === backup.name ? undefined : backup.name)}>Restore</button>
              <button class="button button-soft button-small" type="button" disabled={busy} data-action="delete" onClick={() => run(async () => { await deleteBackup(backup.name); await refresh(); })}>Delete</button>
            </span>
          </div>
        ))
        : <p class="empty-small">No backups yet.</p>}
      {restoring && (
        <div class="settings-row" data-restore="confirm">
          <span><strong>Replace everything with this backup?</strong><small>Sysmate restarts, and your current data moves to a before-restore folder on the host.</small></span>
          <button id="confirm-restore" class="button button-primary button-small" type="button" disabled={busy} onClick={() => run(async () => { await restoreBackup(restoring); }, "Restoring. Sysmate is restarting.")}>Restore</button>
        </div>
      )}
      {notice}
    </Section>
  );
}

/** US date and time, like 11/11/2026, 10:09 PM, in this device's time zone. */
const usDateTime = (at: string) =>
  new Date(at).toLocaleString("en-US", { month: "2-digit", day: "2-digit", year: "numeric", hour: "numeric", minute: "2-digit" });

const CHANGES_SHOWN = 40;

function ChangeLog() {
  const [all, setAll] = useState(false);
  const shown = all ? CHANGELOG : CHANGELOG.slice(0, CHANGES_SHOWN);
  return (
    <>
    <Section title="What changed in Sysmate">
      {CHANGELOG.length === 0 && <div class="settings-row"><span>No changes yet.</span></div>}
      {shown.map((entry) => (
        <div key={`${entry.at}${entry.title}`} class="settings-row change-entry">
          <span>
            <time dateTime={entry.at}>{usDateTime(entry.at)}</time>
            <strong>{entry.title}</strong>
            {entry.items.length > 0 && <ul>{entry.items.map((item) => <li key={item}>{item}</li>)}</ul>}
          </span>
        </div>
      ))}
      {!all && CHANGELOG.length > CHANGES_SHOWN && (
        <div class="settings-row">
          <button class="button button-soft button-small" type="button" onClick={() => setAll(true)}>Show all {CHANGELOG.length} changes</button>
        </div>
      )}
    </Section>
    <Section title="About">
      <div class="settings-row">
        <span>
          <strong>From the maker of Print Mate</strong>
          <small>Print management for MSPs, without print servers.</small>
        </span>
        <a class="button button-soft button-small" href="https://printmate.net" target="_blank" rel="noopener noreferrer">Visit printmate.net</a>
      </div>
    </Section>
    </>
  );
}

export function SettingsView({ workspace }: PageProps) {
  const [page, setPage] = useState(pageFromHash);
  useEffect(() => {
    const update = () => setPage(pageFromHash());
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  const title = PAGES.find((item) => item.id === page)?.title;

  return (
    <section id="settings-view" class="view settings-view" aria-labelledby="settings-title">
      <nav class="settings-nav" aria-label="Settings pages">
        {PAGES.map((item) => (
          <a key={item.id} class={item.id === page ? "settings-link active" : "settings-link"} href={`#/settings/${item.id}`} aria-current={item.id === page ? "page" : undefined} style={{ "--icon-tint": item.tint } as Record<string, string>}>
            <Icon name={item.icon} />
            <span>{item.title}</span>
          </a>
        ))}
      </nav>
      <div class="settings-detail">
        <h1 id="settings-title">{title}</h1>
        {page === "shortcuts" && <Shortcuts />}
        {page === "appearance" && <Appearance workspace={workspace} />}
        {page === "notifications" && <Notifications workspace={workspace} />}
        {page === "agents" && <Agents workspace={workspace} />}
        {page === "models" && <Models workspace={workspace} />}
        {page === "accounts" && <Accounts />}
        {page === "summarizer" && <Summarizer workspace={workspace} />}
        {page === "connectors" && <Connectors workspace={workspace} />}
        {page === "logins" && <SavedLogins workspace={workspace} />}
        {page === "permissions" && <Permissions workspace={workspace} />}
        {page === "voice" && <Voice workspace={workspace} />}
        {page === "mcp" && <McpServers workspace={workspace} />}
        {page === "addons" && <Addons workspace={workspace} />}
        {page === "skills" && <Skills workspace={workspace} />}
        {page === "heartbeat" && <Heartbeat workspace={workspace} />}
        {page === "backup" && <Backup />}
        {page === "changelog" && <ChangeLog />}
      </div>
    </section>
  );
}
