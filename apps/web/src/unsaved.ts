import { useEffect } from "preact/hooks";

/**
 * While an editor holds unsaved work, closing the tab asks the browser's own question, and moving
 * to another page of Sysmate (a hash route change) asks first. Saying no puts the address back
 * without telling the rest of the app, so the editor and its draft stay open.
 */
export function useUnsavedGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const route = (event: HashChangeEvent) => {
      if (window.confirm("Discard your unsaved changes?")) return;
      event.stopImmediatePropagation();
      history.replaceState(history.state, "", event.oldURL);
    };
    addEventListener("beforeunload", warn);
    // Capture runs before the app's own hashchange listeners on window.
    addEventListener("hashchange", route, true);
    return () => {
      removeEventListener("beforeunload", warn);
      removeEventListener("hashchange", route, true);
    };
  }, [dirty]);
}
