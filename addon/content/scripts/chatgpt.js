var ZoteroAssistantChatGPT = (function () {
  var AUTH = "https://auth.openai.com";
  var RESOURCE = "https://api.openai.com/v1";
  var SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
  var APP_NAME = "Zassistant";
  var jwksCache = null;
  var modelsCache = [];
  var pending = null;

  function cryptoApi() {
    if (globalThis.crypto && globalThis.crypto.subtle) return globalThis.crypto;
    var win = Zotero.getMainWindow();
    if (!win || !win.crypto || !win.crypto.subtle) throw new Error("This Zotero build cannot sign in with ChatGPT.");
    return win.crypto;
  }

  function encodeText(value) {
    var win = Zotero.getMainWindow();
    var Encoder = globalThis.TextEncoder || (win && win.TextEncoder);
    return new Encoder().encode(value);
  }

  function bytesToBase64Url(bytes) {
    var binary = "";
    for (var i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function base64UrlToBytes(value) {
    var padded = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
    while (padded.length % 4) padded += "=";
    var binary = atob(padded);
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function decodeJson(segment) {
    var bytes = base64UrlToBytes(segment);
    var Decoder = globalThis.TextDecoder || Zotero.getMainWindow().TextDecoder;
    return JSON.parse(new Decoder().decode(bytes));
  }

  function randomUrl(bytes) {
    var buffer = new Uint8Array(bytes);
    cryptoApi().getRandomValues(buffer);
    return bytesToBase64Url(buffer);
  }

  function hostId() {
    var bytes = new Uint8Array(16);
    cryptoApi().getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = "";
    for (var i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
    return (
      "urn:uuid:" +
      hex.slice(0, 8) +
      "-" +
      hex.slice(8, 12) +
      "-" +
      hex.slice(12, 16) +
      "-" +
      hex.slice(16, 20) +
      "-" +
      hex.slice(20)
    );
  }

  function storeFile() {
    var dir = Zotero.File.pathToFile(Zotero.DataDirectory.dir);
    dir.append("zassistant");
    if (!dir.exists()) dir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o700);
    dir.append("chatgpt.json");
    return dir;
  }

  function readRecord() {
    try {
      var file = storeFile();
      if (!file.exists()) return {};
      var parsed = JSON.parse(Zotero.File.getContents(file.path, "UTF-8") || "{}");
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      return {};
    }
  }

  async function writeRecord(record) {
    var file = storeFile();
    var temp = file.parent.clone();
    temp.append("chatgpt.json.tmp");
    await Zotero.File.putContentsAsync(temp.path, JSON.stringify(record));
    try {
      temp.permissions = 0o600;
    } catch (error) {}
    if (file.exists()) file.remove(false);
    temp.moveTo(null, file.leafName);
    try {
      file.permissions = 0o600;
    } catch (error) {}
  }

  async function record() {
    var current = readRecord();
    if (!current.hostId) {
      current.hostId = hostId();
      await writeRecord(current);
    }
    return current;
  }

  function status() {
    var current = readRecord();
    var scopes = current.scopes || [];
    return {
      signedIn: !!(current.accessToken && current.subject),
      email: current.email || "",
      name: current.name || "",
      sharing: !!(current.accessToken && scopes.indexOf("chatgpt.tokens.use.direct") !== -1),
    };
  }

  function labelFor(slug) {
    var found = modelsCache.find(function (model) {
      return model.slug === slug;
    });
    return found ? found.displayName : "";
  }

  async function tokenRequest(body) {
    var xhr;
    try {
      xhr = await Zotero.HTTP.request("POST", AUTH + "/api/accounts/oauth/token", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body,
        responseType: "json",
        timeout: 30000,
      });
    } catch (error) {
      var failed = error && (error.xmlhttp || error.xhr);
      var detail = "";
      try {
        detail = (failed && failed.response && failed.response.error_description) || "";
      } catch (ignored) {}
      throw new Error(detail || "ChatGPT did not accept the sign-in. Try again.");
    }
    var data = xhr.response || {};
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch (error) {
        data = {};
      }
    }
    if (!data.access_token) throw new Error("ChatGPT did not return an access token.");
    return data;
  }

  async function jwks() {
    if (jwksCache) return jwksCache;
    var win = Zotero.getMainWindow();
    var config = await win.fetch(AUTH + "/.well-known/openid-configuration");
    if (!config.ok) throw new Error("Could not read ChatGPT's sign-in configuration.");
    var metadata = await config.json();
    var keys = await win.fetch(metadata.jwks_uri);
    if (!keys.ok) throw new Error("Could not read ChatGPT's signing keys.");
    jwksCache = await keys.json();
    return jwksCache;
  }

  async function verifyIdentity(token, audience, nonce) {
    var parts = String(token || "").split(".");
    if (parts.length !== 3) throw new Error("ChatGPT did not return a verifiable identity.");
    var header = decodeJson(parts[0]);
    var payload = decodeJson(parts[1]);
    if (payload.iss !== AUTH) throw new Error("ChatGPT returned an identity from an unexpected issuer.");
    var aud = payload.aud;
    var audOk = aud === audience || (Array.isArray(aud) && aud.indexOf(audience) !== -1);
    if (!audOk) throw new Error("ChatGPT returned an identity for a different app.");
    if (payload.nonce !== nonce) throw new Error("ChatGPT sign-in did not match this attempt. Try again.");
    if (Number(payload.exp) * 1000 < Date.now()) throw new Error("ChatGPT sign-in expired. Try again.");
    var published = await jwks();
    var candidates = (published.keys || []).filter(function (key) {
      return !header.kid || key.kid === header.kid;
    });
    var signed = encodeText(parts[0] + "." + parts[1]);
    var signature = base64UrlToBytes(parts[2]);
    var verified = false;
    for (var i = 0; i < candidates.length; i += 1) {
      var jwk = candidates[i];
      var algorithm =
        jwk.kty === "EC"
          ? { name: "ECDSA", namedCurve: "P-256" }
          : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
      var verifyAs = jwk.kty === "EC" ? { name: "ECDSA", hash: "SHA-256" } : algorithm;
      try {
        var key = await cryptoApi().subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
        if (await cryptoApi().subtle.verify(verifyAs, key, signature, signed)) {
          verified = true;
          break;
        }
      } catch (error) {}
    }
    if (!verified) throw new Error("ChatGPT's identity signature could not be verified.");
    return payload;
  }

  function readHttp(transport) {
    return new Promise(function (resolve, reject) {
      var input = transport.openInputStream(0, 0, 0).QueryInterface(Components.interfaces.nsIAsyncInputStream);
      var scriptable = Components.classes["@mozilla.org/scriptableinputstream;1"].createInstance(
        Components.interfaces.nsIScriptableInputStream,
      );
      scriptable.init(input);
      var raw = "";
      var thread = Components.classes["@mozilla.org/thread-manager;1"].getService(
        Components.interfaces.nsIThreadManager,
      ).mainThread;
      function wait() {
        input.asyncWait(
          {
            onInputStreamReady: function () {
              try {
                var available = input.available();
                if (available) raw += scriptable.read(available);
              } catch (error) {
                reject(error);
                return;
              }
              if (raw.indexOf("\r\n\r\n") === -1 && raw.length < 8192) {
                wait();
                return;
              }
              var line = (raw.split("\r\n")[0] || "");
              var match = /^GET\s+(\S+)/.exec(line);
              var path = match ? match[1] : "/";
              var query = path.indexOf("?") === -1 ? "" : path.slice(path.indexOf("?") + 1);
              resolve(query);
            },
          },
          0,
          0,
          thread,
        );
      }
      wait();
    });
  }

  function replyHttp(transport, message) {
    var output = transport.openOutputStream(0, 0, 0);
    var body =
      "<!doctype html><meta charset=\"utf-8\"><title>Zassistant</title><p style=\"font:16px -apple-system,BlinkMacSystemFont,sans-serif;padding:24px\">" +
      String(message)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;") +
      "</p>";
    var raw =
      "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: " +
      body.length +
      "\r\nConnection: close\r\n\r\n" +
      body;
    output.write(raw, raw.length);
    try {
      output.close();
    } catch (error) {}
  }

  function listenForCallback() {
    var socket = Components.classes["@mozilla.org/network/server-socket;1"].createInstance(
      Components.interfaces.nsIServerSocket,
    );
    socket.init(-1, true, 4);
    var settled = false;
    var promise = new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        fail(new Error("ChatGPT sign-in timed out. Try again."));
      }, 180000);
      function succeed(value) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch (error) {}
        resolve(value);
      }
      function fail(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch (ignored) {}
        reject(error);
      }
      socket.asyncListen({
        onSocketAccepted: function (_server, transport) {
          readHttp(transport).then(
            function (query) {
              var params = new URLSearchParams(query);
              var cancelled = params.get("error") === "access_denied";
              replyHttp(
                transport,
                cancelled
                  ? "ChatGPT sign-in was cancelled. You can close this window."
                  : "ChatGPT is connected. You can close this window and return to Zotero.",
              );
              succeed(params);
            },
            function (error) {
              fail(error);
            },
          );
        },
        onStopListening: function () {},
      });
    });
    return { port: socket.port, promise: promise };
  }

  async function applyToken(current, data, identity) {
    var scopes = String(data.scope || "")
      .split(/\s+/)
      .filter(Boolean);
    current.email = identity.email || current.email || "";
    current.name = identity.name || current.name || "";
    current.subject = identity.sub;
    current.issuer = identity.iss;
    current.idToken = data.id_token || current.idToken || "";
    current.accessToken = data.access_token;
    current.refreshToken = data.refresh_token || current.refreshToken || "";
    current.expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    current.scopes = scopes.length ? scopes : current.scopes || [];
    current.savedAt = new Date().toISOString();
    await writeRecord(current);
    return current;
  }

  async function signIn() {
    if (pending) return pending;
    pending = signInOnce().finally(function () {
      pending = null;
    });
    return pending;
  }

  async function signInOnce() {
    var current = await record();
    var returning = current.clientId && current.clientId !== "dynamic_agent_client";
    var state = randomUrl(24);
    var nonce = randomUrl(24);
    var verifier = randomUrl(48);
    var digest = await cryptoApi().subtle.digest("SHA-256", encodeText(verifier));
    var challenge = bytesToBase64Url(new Uint8Array(digest));
    var listener = listenForCallback();
    var redirect = "http://127.0.0.1:" + listener.port + "/auth/callback";
    var query = new URLSearchParams({
      client_id: returning ? current.clientId : "dynamic_agent_client",
      ext_agent_host_id: current.hostId,
      response_type: "code",
      redirect_uri: redirect,
      scope: SCOPE,
      resource: RESOURCE,
      state: state,
      nonce: nonce,
      code_challenge_method: "S256",
      code_challenge: challenge,
    });
    if (!returning) query.set("agent_name_hint", APP_NAME);
    if (returning && current.idToken) query.set("id_token_hint", current.idToken);
    if (returning && current.email) query.set("login_hint", current.email);
    Zotero.launchURL(AUTH + "/api/accounts/authorize?" + query.toString());
    var params = await listener.promise;
    if (params.get("state") !== state) throw new Error("ChatGPT sign-in did not match this attempt. Try again.");
    if (params.get("error")) {
      throw new Error(
        params.get("error") === "access_denied"
          ? "ChatGPT sign-in was cancelled, or plan usage was not allowed."
          : "ChatGPT sign-in failed (" + params.get("error") + ").",
      );
    }
    var issued = params.get("client_id") || (returning ? current.clientId : "");
    if (!issued || issued === "dynamic_agent_client") throw new Error("ChatGPT did not finish registering Zassistant.");
    if (returning && params.get("client_id") && params.get("client_id") !== current.clientId) {
      throw new Error("ChatGPT returned a different app registration. Sign out and try again.");
    }
    current.clientId = issued;
    await writeRecord(current);
    var data = await tokenRequest(
      new URLSearchParams({
        grant_type: "authorization_code",
        client_id: issued,
        code: params.get("code") || "",
        code_verifier: verifier,
        redirect_uri: redirect,
        resource: RESOURCE,
      }).toString(),
    );
    if (typeof data.id_token !== "string") throw new Error("ChatGPT did not return a verifiable identity.");
    var identity = await verifyIdentity(data.id_token, issued, nonce);
    if (returning && current.subject && identity.sub !== current.subject) {
      throw new Error("This sign-in belongs to a different ChatGPT account. Sign out first to switch accounts.");
    }
    await applyToken(current, data, identity);
    modelsCache = [];
    var info = status();
    ZoteroAssistantUtil.log("chatgpt sign-in, sharing " + (info.sharing ? "on" : "off"));
    if (!info.sharing) {
      throw new Error("Signed in, but ChatGPT plan usage was not allowed. Sign in again and allow it.");
    }
    return info;
  }

  async function refresh(current) {
    if (!current.refreshToken || !current.clientId) throw new Error("Sign in with ChatGPT again.");
    var data = await tokenRequest(
      new URLSearchParams({
        grant_type: "refresh_token",
        client_id: current.clientId,
        refresh_token: current.refreshToken,
      }).toString(),
    );
    return applyToken(current, data, {
      sub: current.subject,
      email: current.email,
      name: current.name,
      iss: AUTH,
    });
  }

  async function accessToken(options) {
    var current = await record();
    if (!current.accessToken) throw new Error("Sign in with ChatGPT before sending.");
    var fresh = current.expiresAt && current.expiresAt - Date.now() > 120000;
    if (fresh && !(options && options.force)) return current.accessToken;
    current = await refresh(current);
    return current.accessToken;
  }

  async function signOut() {
    var current = await record();
    var host = current.hostId;
    await writeRecord({ hostId: host });
    modelsCache = [];
    ZoteroAssistantUtil.log("chatgpt signed out");
  }

  async function listModels() {
    var token = await accessToken();
    var win = Zotero.getMainWindow();
    var response = await win.fetch(RESOURCE + "/models", { headers: { Authorization: "Bearer " + token } });
    if (response.status === 401) {
      token = await accessToken({ force: true });
      response = await win.fetch(RESOURCE + "/models", { headers: { Authorization: "Bearer " + token } });
    }
    if (!response.ok) throw new Error("Could not list ChatGPT models (" + response.status + ").");
    var json = await response.json();
    var list = json.models || json.data || [];
    modelsCache = list
      .filter(function (model) {
        return !model.visibility || model.visibility === "list";
      })
      .map(function (model) {
        return {
          slug: model.slug || model.id || "",
          displayName: model.display_name || model.id || model.slug || "",
        };
      })
      .filter(function (model) {
        return model.slug;
      });
    ZoteroAssistantUtil.log("chatgpt models " + modelsCache.length);
    return modelsCache.slice();
  }

  return {
    status: status,
    signIn: signIn,
    signOut: signOut,
    accessToken: accessToken,
    listModels: listModels,
    cachedModels: function () { return modelsCache.slice(); },
    labelFor: labelFor,
  };
})();
