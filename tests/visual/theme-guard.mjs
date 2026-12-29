// The suites change the theme to test it. Put the owner's choice back, even when a test fails.
const call = (page, method, params) => page.evaluate(async ([name, input]) => {
  const session = await (await fetch("/v1/auth/session")).json();
  const response = await fetch("/v1/rpc", {
    method: "POST",
    headers: { "content-type": "application/json", "x-sysmate-csrf": session.csrfToken },
    body: JSON.stringify({ method: name, params: input }),
  });
  return response.json();
}, [method, params]);

export async function keepTheme(page) {
  const KEY = "sysmate.appearance.theme";
  const reply = await call(page, "settings.get", {});
  const value = (reply.result ?? reply)[KEY];
  const restore = () => call(page, "settings.set", { key: KEY, value });
  process.once("uncaughtException", async (failure) => {
    console.error(failure);
    await restore().catch(() => undefined);
    process.exit(1);
  });
  return restore;
}
