import { Icon } from "./icon";

/** The one step a new install still needs. Shown until any model is ready. */
export function ConnectAi() {
  return (
    <div class="connect-ai" role="status">
      <span class="connect-ai-icon"><Icon name="models" /></span>
      <span class="connect-ai-copy">
        <strong>Connect an AI to get started</strong>
        <small>Add an API key, sign in to Claude or Codex, or use a model on your own machine.</small>
      </span>
      <a id="connect-ai" class="button button-primary button-small" href="#/settings/models">Connect an AI</a>
    </div>
  );
}
