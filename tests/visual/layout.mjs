// Structural elements compared between LinuxWeb and Sysmate. Rows that hold synthetic
// baseline data are left out, or compared by position and width only.
export const SHARED = [
  ".sidebar", ".surface-switch", ".sidebar-search-wrap",
  ".main-nav", ".sidebar-bottom", ".topbar",
  ".breadcrumb-current", "#new-session-button", ".main-content",
];
export const VIEW_SELECTORS = {
  home: [".home-head h1", ".home-ask-action", ".stat-strip", ".home-columns"],
  chat: [".conversation-main", ".chat-header", ".chat-model-select", ".chat-work-panel", ".chat-composer", ".work-launch-item", "#chat-subtitle", "#chat-title", ".chat-empty", ".chat-empty h2"],
  activity: [".view-title-row", ".view-title-row h1", ".activity-library-surface"],
  bots: [".view-title-row", ".view-title-row h1", ".directory-detail", ".directory-detail p"],
  teams: [".view-title-row", ".view-title-row h1", ".directory-detail"],
  terminal: [".view-title-row", ".session-picker", ".terminal-panel", ".terminal-toolbar", ".terminal-composer", "#terminal-input"],
  files: [".view-title-row", ".file-browser", ".editor-panel", ".editor-toolbar", ".file-list-head", "#editor-name", "#editor-location", ".editor-empty"],
};
export const NO_HEIGHT = [".home-columns"];
// "Sysmate" and "Otto" differ in width, which moves the words after them. The model menu
// shows the real model's name where the baseline shows "Host default".
export const NAME_DEPENDENT = [".breadcrumb-current", ".chat-model-select"];
// The Activity intro sentence is shorter without "daemon", which narrows its text block.
export const NO_WIDTH = { activity: [".view-title-row h1"], bots: [".view-title-row h1"] };
// The baseline has synthetic session and file rows. A fresh Sysmate has neither. Sessions now
// exist, and the chat test covers real rows. Recheck files in M3.
export const DATA_DEPENDENT = {
  "home-desktop": [".main-content", ".page-footer"],
  "home-mobile": [".main-content", ".page-footer"],
  "files-mobile": [
    ".main-content", ".page-footer", ".file-browser", ".editor-panel", ".editor-toolbar",
    "#editor-name", "#editor-location", ".editor-empty",
  ],
};
// The owner removed the left list on Bots and Teams, so the detail panel fills the page.
export const WIDER_DIRECTORY = [".directory-detail", ".directory-detail p"];
// The owner removed the Conversations panel, so these fill its space. Compare height and style.
export const WIDER_WITHOUT_RAIL = [
  ".conversation-main", ".chat-header", ".chat-model-select", ".chat-composer", ".chat-empty", ".chat-empty h2", "#chat-title", "#chat-subtitle",
];
export const VIEWS = Object.keys(VIEW_SELECTORS);
export const SIZES = { desktop: { width: 1440, height: 799 }, mobile: { width: 390, height: 844 } };
export const STYLES = ["backgroundColor", "color", "fontSize", "fontWeight", "borderRadius", "fontFamily"];

export const measure = (page, view) =>
  page.evaluate(
    ({ selectors, styles }) =>
      Object.fromEntries(
        selectors.flatMap((selector) => {
          const element = [...document.querySelectorAll(selector)].find(
            (candidate) => candidate.getClientRects().length > 0,
          );
          if (!element) return [[selector, null]];
          const box = element.getBoundingClientRect();
          const computed = getComputedStyle(element);
          return [[selector, {
            x: Math.round(box.x), y: Math.round(box.y),
            w: Math.round(box.width), h: Math.round(box.height),
            ...Object.fromEntries(styles.map((name) => [name, computed[name]])),
          }]];
        }),
      ),
    { selectors: [...SHARED, ...VIEW_SELECTORS[view]], styles: STYLES },
  );
