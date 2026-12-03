import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../addon/content/scripts/chatgpt.js", import.meta.url), "utf8");

test("the conversation picker expands a plan catalog and persists the selected request model", () => {
  const prefs = new Map();
  const catalog = Array.from({length: 8}, (_, i) => ({slug: `gpt-${i}`, displayName: `Model ${i}`}));
  const Zotero = {Prefs: {get: k => prefs.get(k), set: (k,v) => prefs.set(k,v)}};
  const env = { Zotero, ZoteroAssistantChatGPT: {cachedModels: () => catalog, labelFor: () => "",
    status: () => ({sharing: true})} };
  const main = readFileSync(new URL("../addon/content/scripts/main.js", import.meta.url), "utf8");
  vm.runInNewContext(main, env);
  const api = Zotero.ZoteroAssistant;
  const plan = api.addProfile("chatgpt");
  const choices = api.modelChoices().filter(choice => choice.id === plan.id);
  assert.equal(choices.length, 8);
  api.selectModel(plan.id, choices[5].slug);
  assert.equal(api.getChatPrefs().model, "gpt-5");
  assert.equal(api.getChatPrefs().wire, "responses");
  assert.throws(() => api.selectModel(plan.id, "unlisted"));
  vm.runInNewContext(main, env);
  assert.equal(Zotero.ZoteroAssistant.getChatPrefs().model, "gpt-5");
});

// Only Zotero/XPCOM boundaries are simulated. signIn generates every OAuth
// parameter, parses the HTTP callback and builds the exchange request itself.
function fixture({ returning = false, changeState = false } = {}) {
  const files = new Map();
  const client = "mock-issued-client";
  if (returning) files.set("/mock/zassistant/chatgpt.json", JSON.stringify({
    hostId: "urn:uuid:00000000-0000-4000-8000-000000000001", clientId: client,
    email: "mock@example.invalid", idToken: "mock-id-hint",
  }));
  const file = (path) => ({
    path,
    append(name) { this.path += "/" + name; },
    get leafName() { return this.path.split("/").pop(); },
    get parent() { return file(this.path.slice(0, this.path.lastIndexOf("/"))); },
    clone() { return file(this.path); },
    exists() { return files.has(this.path); },
    create() { files.set(this.path, ""); },
    remove() { files.delete(this.path); },
    moveTo(_, name) {
      const target = this.parent;
      target.append(name);
      files.set(target.path, files.get(this.path));
      files.delete(this.path);
    },
  });
  let handler;
  const result = {};
  const socket = {
    port: 43219,
    init(port, loopback) { assert.equal(port, -1); assert.equal(loopback, true); },
    asyncListen(listener) { handler = listener; },
    close() { result.closed = true; },
  };
  const context = {
    crypto: webcrypto, URLSearchParams, TextEncoder, btoa, atob, setTimeout, clearTimeout,
    Components: {
      classes: {
        "@mozilla.org/network/server-socket;1": { createInstance: () => socket },
        "@mozilla.org/thread-manager;1": { getService: (iid) => {
          assert.ok(iid === context.Components.interfaces.nsIThreadManager);
          return { mainThread: {} };
        } },
        "@mozilla.org/scriptableinputstream;1": {
          createInstance: () => ({
            init(input) { this.input = input; }, read() { return this.input.raw; },
          }),
        },
      },
      interfaces: {
        nsIFile: { DIRECTORY_TYPE: 1 }, nsIThreadManager: Symbol(), nsIAsyncInputStream: Symbol(),
      },
    },
    Zotero: {
      DataDirectory: { dir: "/mock" }, getMainWindow: () => ({}),
      File: {
        pathToFile: file, getContents: (path) => files.get(path),
        putContentsAsync: async (path, data) => files.set(path, data),
      },
      launchURL(url) {
        result.auth = new URL(url);
        const params = new URLSearchParams({
          state: changeState ? "mismatch" : result.auth.searchParams.get("state"),
          code: "mock-code",
        });
        if (!returning) params.set("client_id", client);
        const input = {
          raw: `GET /auth/callback?${params} HTTP/1.1\r\nHost: localhost\r\n\r\n`,
          available() { return this.raw.length; },
          asyncWait(reader) { queueMicrotask(() => reader.onInputStreamReady(this)); },
        };
        handler.onSocketAccepted(socket, {
          openInputStream: () => ({
            QueryInterface(iid) {
              assert.ok(iid === context.Components.interfaces.nsIAsyncInputStream);
              return input;
            },
          }),
          openOutputStream: () => ({ write() {}, close() {} }),
        });
      },
      HTTP: { request: async (method, endpoint, options) => {
        result.exchange = { method, endpoint, params: new URLSearchParams(options.body) };
        return { response: {} }; // Deliberately stop before processing any identity.
      } },
    },
  };
  vm.runInNewContext(source, context);
  return { signIn: () => context.ZoteroAssistantChatGPT.signIn(), result, client };
}

for (const returning of [false, true]) {
  test(`signIn uses S256 derived from the exchanged verifier (${returning ? "returning" : "new"} client)`, async () => {
    const { signIn, result, client } = fixture({ returning });
    await assert.rejects(signIn(), /did not return an access token/);
    const { auth, exchange } = result;
    assert.equal(auth.origin, "https://auth.openai.com");
    assert.equal(auth.pathname, "/api/accounts/authorize");
    const p = auth.searchParams;
    assert.equal(p.get("client_id"), returning ? client : "dynamic_agent_client");
    assert.equal(p.get("agent_name_hint"), returning ? null : "Zassistant");
    assert.equal(p.has("id_token_hint"), returning);
    assert.equal(p.has("login_hint"), returning);
    assert.equal(p.get("response_type"), "code");
    assert.equal(p.get("redirect_uri"), "http://127.0.0.1:43219/auth/callback");
    assert.equal(p.get("resource"), "https://api.openai.com/v1");
    assert.ok(/^urn:uuid:[0-9a-f-]{36}$/.test(p.get("ext_agent_host_id")));
    assert.ok(["openid", "profile", "email", "offline_access", "resource.invoke", "chatgpt.tokens.use.direct"]
      .every(scope => p.get("scope").split(" ").includes(scope)));
    assert.ok(["state", "nonce"].every(key => /^[A-Za-z0-9_-]{32}$/.test(p.get(key))));
    assert.ok(p.get("state") !== p.get("nonce"));
    assert.equal(p.get("code_challenge_method"), "S256");
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(p.get("code_challenge")), "expected unpadded SHA-256");
    assert.equal(exchange.method, "POST");
    assert.equal(exchange.endpoint, "https://auth.openai.com/api/accounts/oauth/token");
    assert.equal(exchange.params.get("client_id"), client);
    assert.equal(exchange.params.get("grant_type"), "authorization_code");
    assert.equal(exchange.params.get("code"), "mock-code");
    assert.equal(exchange.params.get("redirect_uri"), p.get("redirect_uri"));
    assert.equal(exchange.params.get("resource"), p.get("resource"));
    const verifier = exchange.params.get("code_verifier");
    assert.ok(typeof verifier === "string" && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier));
    assert.ok(!p.has("code_verifier"));
    assert.ok(createHash("sha256").update(verifier, "ascii").digest("base64url") === p.get("code_challenge"),
      "authorization challenge does not match exchanged verifier");
    assert.ok(result.closed);
  });
}

test("a callback with mismatched state never exchanges the authorization code", async () => {
  const { signIn, result } = fixture({ changeState: true });
  await assert.rejects(signIn(), /did not match this attempt/);
  assert.ok(!result.exchange);
});
