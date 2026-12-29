// Real backup and restore in the pack: a bot added after the backup is gone afterwards.
import assert from "node:assert/strict";

const URL = process.env.SYSMATE_URL ?? "http://127.0.0.1:19790/";
const origin = URL.replace(/\/$/, "");
let cookie = "";
let csrf = "";
const signIn = async () => {
  const response = await fetch(`${origin}/v1/auth/login`, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ password: process.env.SYSMATE_TEST_PASSWORD }),
  });
  assert.equal(response.status, 200);
  cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  csrf = (await response.json()).csrfToken;
};
const rpc = async (method, params = {}) => {
  const response = await fetch(`${origin}/v1/rpc`, {
    method: "POST", headers: { "content-type": "application/json", origin, cookie, "x-sysmate-csrf": csrf },
    body: JSON.stringify({ method, params }),
  });
  const reply = await response.json();
  if (reply.error) throw new Error(`${method}: ${JSON.stringify(reply.error)}`);
  return reply.result;
};
const names = async () => (await rpc("bot.list")).map((bot) => bot.name);
const tag = Date.now();

await signIn();
await rpc("bot.save", { name: `Kept ${tag}`, jobTitle: "", instructions: "", model: null, tools: [] });
const backup = await rpc("backup.create");
await rpc("bot.save", { name: `Dropped ${tag}`, jobTitle: "", instructions: "", model: null, tools: [] });
assert.ok((await names()).includes(`Dropped ${tag}`));
await rpc("backup.restore", { name: backup.name });
await new Promise((resolve) => setTimeout(resolve, 3000));

const deadline = Date.now() + 90_000;
let after;
while (Date.now() < deadline && !after) {
  try {
    await signIn();
    after = await names();
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
assert.ok(after, "the service came back");
assert.ok(after.includes(`Kept ${tag}`), "data from the backup is back");
assert.ok(!after.includes(`Dropped ${tag}`), "later data is gone");
console.log("Restore flow passed");
