import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { SecretStore } from "../src/secrets.js";
import { SkillStore } from "../src/skills.js";
import { Vault, generateTotp, loginsKey, parseTotpInput } from "../src/vault.js";

describe("Saved logins", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-vault-"));
  const secrets = new SecretStore(root, "vault.enc");
  const vault = new Vault(secrets);
  after(() => rmSync(root, { recursive: true, force: true }));

  test("passwords are encrypted and never listed", () => {
    const logins = vault.save("personal", { site: "shop.example.com/login", username: "ann", password: "hunter22-secret" });
    assert.equal(logins[0]?.origin, "https://shop.example.com");
    assert.equal(JSON.stringify(logins).includes("hunter22-secret"), false);
    assert.equal(readFileSync(join(root, "vault.enc"), "utf8").includes("hunter22-secret"), false);
  });

  test("only the exact site gets a login", () => {
    assert.equal(vault.forOrigin("personal", "https://shop.example.com")?.username, "ann");
    for (const other of ["https://evil.shop.example.com", "https://shop.example.com.evil.test", "http://shop.example.com"]) {
      assert.equal(vault.forOrigin("personal", other), undefined);
    }
  });

  test("an apex login never fills its www origin", () => {
    assert.equal(vault.forOrigin("personal", "https://www.shop.example.com"), undefined);
  });

  test("a www login fills only its exact www origin", () => {
    secrets.set(loginsKey("tmp"), JSON.stringify([{ id: "x", origin: "https://www.other.example.com", username: "ced", password: "ced-secret" }]));
    assert.equal(vault.forOrigin("tmp", "https://www.other.example.com")?.username, "ced");
    assert.equal(vault.forOrigin("tmp", "https://other.example.com"), undefined);
    assert.equal(vault.forOrigin("tmp", "https://www.other.example.com:444"), undefined);
  });

  test("plain http sites are refused", () => {
    assert.throws(() => vault.save("personal", { site: "http://shop.example.com", username: "a", password: "b" }), /https/);
  });

  test("editing keeps the password, and delete removes it", () => {
    const [login] = vault.list("personal");
    vault.save("personal", { id: login?.id, site: "shop.example.com", username: "bob", password: "" });
    assert.equal(vault.forOrigin("personal", "https://shop.example.com")?.password, "hunter22-secret");
    assert.deepEqual(vault.delete("personal", login?.id), []);
  });
  test("profiles keep logins in separate keys and isolate exact origins", () => {
    assert.equal(loginsKey("personal"), "logins");
    assert.equal(loginsKey("work"), "logins:work");
    const legacy = [{ id: "legacy", origin: "https://personal.example.com", username: "ann", password: "personal-secret" }];
    secrets.set("logins", JSON.stringify(legacy));
    assert.deepEqual(vault.list("personal"), [{ id: "legacy", origin: "https://personal.example.com", username: "ann" }]);
    assert.deepEqual(vault.list("work"), []);
    assert.equal(vault.forOrigin("work", legacy[0]!.origin), undefined);
    assert.equal(secrets.get("logins:work"), undefined);

    vault.save("work", { site: "work.example.com", username: "bob", password: "work-secret" });
    assert.equal(vault.forOrigin("personal", "https://work.example.com"), undefined);
    assert.equal(vault.forOrigin("work", "https://work.example.com")?.username, "bob");
    assert.deepEqual(JSON.parse(secrets.get("logins")!), legacy);
    assert.equal(JSON.stringify(JSON.parse(secrets.get("logins:work")!)).includes("personal-secret"), false);
    assert.equal(secrets.get("logins")?.includes("work-secret"), false);
  });

  test("saving and deleting in one profile leaves the other unchanged", () => {
    const personalBefore = secrets.get("logins");
    const workBefore = secrets.get("logins:work");
    const [personal] = vault.save("personal", { site: "shared.example.com", username: "ann", password: "shared-secret" }).filter((login) => login.origin === "https://shared.example.com");
    assert.equal(vault.forOrigin("work", "https://shared.example.com"), undefined);
    assert.equal(secrets.get("logins:work"), workBefore);
    vault.delete("personal", personal!.id);
    assert.equal(secrets.get("logins:work"), workBefore);
    assert.equal(secrets.get("logins"), personalBefore);

    const [work] = vault.list("work");
    vault.delete("work", work!.id);
    assert.equal(secrets.get("logins"), personalBefore);
    assert.deepEqual(vault.list("work"), []);
  });
});

describe("Skills", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-skills-"));
  const skills = new SkillStore(() => root);
  after(() => rmSync(root, { recursive: true, force: true }));

  test("a skill is a folder with SKILL.md, found by name", () => {
    const saved = skills.save("p", { name: "Weekly Report", description: "For Friday notes", body: "1. Collect\n" });
    assert.equal(saved.id, "weekly-report");
    assert.match(readFileSync(join(root, "skills/weekly-report/SKILL.md"), "utf8"), /^---\nname: Weekly Report\n/);
    assert.equal(skills.find("p", "weekly report")?.body, "1. Collect\n");
    assert.equal(skills.list("p")[0]?.description, "For Friday notes");
  });

  test("a path cannot escape the skills folder", () => {
    assert.throws(() => skills.delete("p", "../.."), /does not exist/);
    assert.throws(() => skills.save("p", { id: "../x", name: "x", description: "", body: "y" }), /letters/);
  });
});

describe("TOTP 2FA", () => {
  const root = mkdtempSync(join(tmpdir(), "sysmate-totp-"));
  const vault = new Vault(new SecretStore(root, "vault.enc"));
  after(() => rmSync(root, { recursive: true, force: true }));

  test("parses otpauth:// URI and matches RFC 6238 SHA-1 vector", () => {
    const cfg = parseTotpInput("otpauth://totp/ExampleApp:test@example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8&period=30");
    assert.equal(generateTotp(cfg, 59_000).code, "94287082");
  });

  test("saves Base32 secret without exposing it in list() and isolates by origin", () => {
    const [saved] = vault.save("work", {
      site: "https://login.example.com",
      username: "agent@example.com",
      password: "pw",
      totp: "JBSWY3DPEHPK3PXP",
    });
    assert.ok(saved, "the save returned one record");
    assert.equal(saved.hasTotp, true);
    assert.equal("totp" in saved, false);
    const code = vault.totpForOrigin("work", "https://login.example.com");
    assert.ok(code && /^\d{6}$/.test(code.code));
    assert.equal(vault.totpForOrigin("work", "https://evil-example.com"), undefined);
  });

  test("rejects invalid Base32 secrets", () => {
    assert.throws(() => parseTotpInput("not-valid-1098!"), /Base32|otpauth/);
  });
});
