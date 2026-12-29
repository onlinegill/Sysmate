import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { changePassword, getBootstrap, getSession, signIn, type BootstrapInfo } from "./api";
import { Icon } from "./icon";
import { Shell } from "./shell";
import { restoreTheme } from "./theme";
import "./styles/tokens.css";
/* Style layers, in load order:
   tokens (frozen) → primitive (shared parts) → one sheet per surface. */
import "./styles/primitive.css";
import "./styles/shell.css";
import "./styles/chat.css";
import "./styles/bots.css";
import "./styles/tools.css";
import "./styles/day.css";
import "./styles/settings.css";
import "@fontsource-variable/inter/wght.css";
import "./styles/home.css";
import "./styles/finish.css";
import "./styles/polish.css";
import "./styles/orchard.css";
import "./styles/studio.css";
import "./styles/backgrounds.css";

/**
 * The bootstrap call also hands this tab the token sign-in needs. If it is briefly
 * unreachable the login form would otherwise sit there refusing every attempt.
 */
function loadBootstrap(ready: (info: BootstrapInfo) => void) {
  const attempt = (retry: boolean) =>
    getBootstrap()
      .then(ready)
      .catch(() => {
        if (retry) setTimeout(() => attempt(false), 2000);
        else ready({ needsSetup: false });
      });
  attempt(true);
}

function LoginScreen({ onSignedIn }: { onSignedIn: (password: string) => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [bootstrap, setBootstrap] = useState<BootstrapInfo>();

  useEffect(() => loadBootstrap(setBootstrap), []);

  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await signIn(username.trim(), password);
      setPassword("");
      onSignedIn(password);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="login-screen">
      <div class="login-glow login-glow-one" />
      <div class="login-glow login-glow-two" />
      <div class="login-card">
        <div class="brand login-brand">
          <span class="brand-mark">
            <Icon name="sysmate" />
          </span>
          <span class="brand-name">
            Sysmate<span class="brand-period">.</span>
          </span>
        </div>
        <div class="login-symbol">
          <Icon name="lock" class="icon-lg" />
        </div>
        <h1>Welcome back.</h1>
        <p class="login-description">
          Sign in to access your Linux workspace. Your sessions and files stay on your host.
        </p>
        {bootstrap?.needsSetup && (
          <div class="login-bootstrap">
            <p class="field-help">
              First-time sign-in. Use the temporary password from the installer, then set your own.
            </p>
          </div>
        )}
        <form onSubmit={submit}>
          <label class="field-label" for="login-username">
            Username
          </label>
          <input
            id="login-username"
            type="text"
            name="username"
            placeholder="Leave blank to sign in as the owner"
            autocomplete="username"
            value={username}
            onInput={(event) => setUsername(event.currentTarget.value)}
          />
          <label class="field-label" for="login-password">
            Password
          </label>
          <input
            id="login-password"
            type="password"
            name="password"
            placeholder="Enter your password"
            autocomplete="current-password"
            required
            value={password}
            onInput={(event) => setPassword(event.currentTarget.value)}
          />
          {error && (
            <p class="field-error" role="alert">
              {error}
            </p>
          )}
          <button class="button button-primary login-submit" type="submit" disabled={busy}>
            <span>{busy ? "Unlocking…" : "Unlock workspace"}</span>
            <Icon name="arrow" />
          </button>
        </form>
        <p class="login-foot">
          <Icon name="lock" /> Private, same-origin connection
        </p>
      </div>
    </div>
  );
}

function SetPasswordScreen({ initialCurrent, onDone }: { initialCurrent?: string; onDone: () => void }) {
  const [current, setCurrent] = useState(initialCurrent ?? "");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (event: Event) => {
    event.preventDefault();
    if (next !== again) {
      setError("New passwords do not match.");
      return;
    }
    if (next.length < 16) {
      setError("Use at least 16 characters.");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await changePassword(current, next);
      onDone();
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="login-screen">
      <div class="login-glow login-glow-one" />
      <div class="login-glow login-glow-two" />
      <div class="login-card">
        <div class="brand login-brand">
          <span class="brand-mark">
            <Icon name="sysmate" />
          </span>
          <span class="brand-name">
            Sysmate<span class="brand-period">.</span>
          </span>
        </div>
        <div class="login-symbol">
          <Icon name="lock" class="icon-lg" />
        </div>
        <h1>Set your password</h1>
        <p class="login-description">
          Choose a password you will remember. It replaces the temporary one.
        </p>
        <form onSubmit={submit}>
          <label class="field-label" for="set-current-password">Current password</label>
          <input id="set-current-password" class="dialog-input" type="password" autocomplete="current-password" value={current} onInput={(event) => setCurrent(event.currentTarget.value)} />
          <label class="field-label" for="set-new-password">New password</label>
          <input id="set-new-password" class="dialog-input" type="password" autocomplete="new-password" placeholder="At least 16 characters" value={next} onInput={(event) => setNext(event.currentTarget.value)} />
          <label class="field-label" for="set-new-password-again">Repeat new password</label>
          <input id="set-new-password-again" class="dialog-input" type="password" autocomplete="new-password" value={again} onInput={(event) => setAgain(event.currentTarget.value)} />
          {error && (
            <p class="field-error" role="alert">{error}</p>
          )}
          <button class="button button-primary login-submit" type="submit" disabled={busy || !current || !next || !again}>
            <span>{busy ? "Saving…" : "Set password"}</span>
            <Icon name="arrow" />
          </button>
        </form>
      </div>
    </div>
  );
}

function App() {
  const [signedIn, setSignedIn] = useState<boolean>();
  const [bootstrap, setBootstrap] = useState<BootstrapInfo>();
  const [enteredPassword, setEnteredPassword] = useState<string>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    getSession()
      .then((session) => setSignedIn(session.signedIn))
      .catch((failure: Error) => setError(failure.message));
    loadBootstrap(setBootstrap);
  }, []);

  const handleSignedIn = async (password: string) => {
    setEnteredPassword(password);
    setBootstrap(await getBootstrap());
    setSignedIn(true);
  };

  if (error) {
    return (
      <div class="login-screen">
        <p class="field-error" role="alert">
          {error}
        </p>
      </div>
    );
  }
  if (signedIn === undefined || bootstrap === undefined) return null;
  if (signedIn && bootstrap.needsSetup && bootstrap.forceChange) {
    return <SetPasswordScreen initialCurrent={enteredPassword} onDone={() => setBootstrap({ needsSetup: false, forceChange: true })} />;
  }
  return signedIn ? (
    <Shell onSignedOut={() => setSignedIn(false)} />
  ) : (
    <LoginScreen onSignedIn={handleSignedIn} />
  );
}

restoreTheme();
render(<App />, document.getElementById("app") as HTMLElement);
