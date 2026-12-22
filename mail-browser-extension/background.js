// Вход продолжается в service worker, даже когда окно расширения закрылось.
const store = chrome.storage.local;
const ACTIONS = new Set([
  "profile", "login", "disconnect", "inbox", "threads", "registerIncoming",
]);
const OPENED_ACTIONS = new Set(["openedStatus", "openedRegister"]);
const OPENED_STATES = new Set([
  "tracked", "pending", "sending", "unconfirmed", "untracked",
  "unsupported", "foreign_account", "invalid_message", "failed", "retry_pending",
  "skipped", "addressed",
]);
let running = false;
let openedRunning = false;

function gateway() {
  const hosts = chrome.runtime.getManifest().host_permissions;
  if (hosts?.length !== 1 || !/^https:\/\/[a-z0-9.-]+\/\*$/.test(hosts[0])) {
    throw new Error("build");
  }
  return hosts[0].slice(0, -2);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalString(value) {
  return value === null || typeof value === "string";
}

function optionalTimestamp(value) {
  return value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));
}

function inboxItem(row) {
  if (!isObject(row) || !nonEmptyString(row.message_id)
      || !optionalString(row.from_addr) || !optionalString(row.subject)
      || !optionalTimestamp(row.message_date) || !optionalTimestamp(row.seen_at)) {
    throw new Error("response");
  }
  return {
    messageId: row.message_id,
    fromAddr: row.from_addr,
    subject: row.subject,
    messageDate: row.message_date,
    seenAt: row.seen_at,
  };
}

function threadItem(row) {
  if (!isObject(row) || !nonEmptyString(row.thread_id)
      || !nonEmptyString(row.mode) || !nonEmptyString(row.status)
      || !optionalString(row.subject) || typeof row.dup_info !== "boolean"
      || !Number.isInteger(row.message_count) || row.message_count < 0
      || !optionalTimestamp(row.created_at) || !optionalTimestamp(row.last_activity_at)) {
    throw new Error("response");
  }
  return {
    threadId: row.thread_id,
    mode: row.mode,
    status: row.status,
    subject: row.subject,
    dupInfo: row.dup_info,
    messageCount: row.message_count,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
  };
}

async function fetchJson(path, token, {method = "GET", body, timeout = 25000} = {}) {
  const headers = {Authorization: `Bearer ${token}`};
  const init = {
    method, credentials: "omit", cache: "no-store", redirect: "error", headers,
    signal: AbortSignal.timeout(timeout),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(gateway() + path, init);
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("response");
  }
  if (!isObject(data)) throw new Error("response");
  return {response, data};
}

async function authFailure(response, data) {
  if (response.status === 401) {
    await store.remove("token");
    await store.remove("uiMode");
    return {state: "login", reason: "expired"};
  }
  if (response.status === 403) return {state: "login", reason: "denied"};
  if (response.status === 409 && data.error === "disconnect_pending") {
    return {state: "pending"};
  }
  return null;
}

async function apiProfile(token) {
  const {response, data} = await fetchJson("/ext/me", token);
  const failure = await authFailure(response, data);
  if (failure) return failure;
  if (!response.ok) throw new Error("server");
  if (data.status !== "active" || !nonEmptyString(data.email)
      || !optionalString(data.fio) || !optionalTimestamp(data.last_poll_at)
      || typeof data.has_error !== "boolean"
      || !["popup", "embedded"].includes(data.ui_mode)) {
    throw new Error("response");
  }
  await store.set({uiMode: data.ui_mode});
  return {
    state: "connected", email: data.email, fio: data.fio ?? "",
    lastPoll: data.last_poll_at, hasError: data.has_error, uiMode: data.ui_mode,
  };
}

async function apiInbox(token) {
  const {response, data} = await fetchJson("/ext/inbox/recent", token);
  const failure = await authFailure(response, data);
  if (failure) return failure;
  if (!response.ok) throw new Error("server");
  if (!Array.isArray(data.items)) throw new Error("response");
  return {state: "connected", items: data.items.map(inboxItem)};
}

async function apiThreads(token) {
  const {response, data} = await fetchJson("/ext/threads", token);
  const failure = await authFailure(response, data);
  if (failure) return failure;
  if (!response.ok) throw new Error("server");
  if (!Array.isArray(data.items)) throw new Error("response");
  return {state: "connected", items: data.items.map(threadItem)};
}

async function apiRegister(token, messageId) {
  if (!nonEmptyString(messageId)) {
    return {state: "error", reason: "invalid_registration"};
  }
  const {response, data} = await fetchJson("/ext/threads", token, {
    method: "POST", body: {message_id: messageId, dup_info: false},
  });
  const failure = await authFailure(response, data);
  if (failure) return failure;
  if (response.status === 400 && data.error === "invalid_registration") {
    return {state: "error", reason: "invalid_registration"};
  }
  if (response.status === 404 && data.error === "message_not_found") {
    return {state: "error", reason: "message_not_found"};
  }
  if (response.status === 409 && data.error === "thread_conflict") {
    return {state: "error", reason: "thread_conflict"};
  }
  if (!response.ok) throw new Error("server");
  if (!nonEmptyString(data.thread_id)) throw new Error("response");
  return {state: "connected", threadId: data.thread_id};
}

async function apiDisconnect(token) {
  const {response, data} = await fetchJson("/ext/auth/disconnect", token, {method: "POST"});
  const failure = await authFailure(response, data);
  if (failure) return failure;
  if (!response.ok) throw new Error("server");
  if (data.status !== "revoked") throw new Error("response");
  await store.remove("token");
  await store.remove("uiMode");
  return {state: "login", reason: "revoked"};
}

async function authorize() {
  const url = gateway() + "/ext/auth/login";
  const result = await chrome.identity.launchWebAuthFlow({url, interactive: true});
  if (!result || result.split("#")[0] !== chrome.identity.getRedirectURL("auth")) {
    throw new Error("callback");
  }
  const tokens = new URL(result).hash.slice(1);
  const values = new URLSearchParams(tokens).getAll("token");
  if (values.length !== 1 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(values[0])) {
    throw new Error("callback");
  }
  await store.set({token: values[0]});
  return values[0];
}

async function run(action, message) {
  if (running) return {state: "busy"};
  running = true;
  let phase = "storage";
  try {
    await store.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
    gateway();
    let {token, loginFailed} = await store.get(["token", "loginFailed"]);
    if (action === "login") {
      phase = "login";
      token = await authorize();
      await store.remove("loginFailed");
    }
    if (!token) return {state: "login", reason: loginFailed ? "failed" : null};
    phase = "server";
    if (action === "login" || action === "profile") return await apiProfile(token);
    if (action === "disconnect") return await apiDisconnect(token);
    if (action === "inbox") return await apiInbox(token);
    if (action === "threads") return await apiThreads(token);
    if (action === "registerIncoming") return await apiRegister(token, message?.messageId);
    throw new Error("action");
  } catch (error) {
    if (phase === "login") {
      await store.set({loginFailed: true});
      return {state: "login", reason: "failed"};
    }
    return {state: "error", reason: error.message === "build" ? "build" : phase};
  } finally {
    running = false;
  }
}

function isMailPage(sender) {
  const url = sender?.url || sender?.tab?.url;
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "mail.360.yandex.ru";
  } catch {
    return false;
  }
}

async function runOpened(action, message) {
  if (openedRunning) return {state: "busy"};
  openedRunning = true;
  try {
    await store.setAccessLevel({accessLevel: "TRUSTED_CONTEXTS"});
    gateway();
    const {uid, yandexMessageId} = message ?? {};
    if (typeof uid !== "string" || typeof yandexMessageId !== "string"
        || !/^[0-9]{1,32}$/.test(uid) || !/^[0-9]{1,32}$/.test(yandexMessageId)) {
      return {state: "error", reason: "invalid_open_message"};
    }
    let {token, uiMode} = await store.get(["token", "uiMode"]);
    if (!token) return {state: "login"};
    if (uiMode !== "embedded") {
      const profile = await apiProfile(token);
      if (profile.state !== "connected") return profile;
      uiMode = profile.uiMode;
    }
    if (uiMode !== "embedded") return {state: "disabled"};
    const query = new URLSearchParams({uid, yandex_message_id: yandexMessageId});
    const {response, data} = action === "openedStatus"
      ? await fetchJson("/ext/opened?" + query.toString(), token, {timeout: 20000})
      : await fetchJson("/ext/opened", token, {
        // MV3 может остановить service worker после 30 с ожидания ответа fetch.
        method: "POST", body: {uid, yandex_message_id: yandexMessageId}, timeout: 25000,
      });
    if (response.status === 409 && data.error === "embedded_disabled") {
      await store.set({uiMode: "popup"});
      return {state: "disabled"};
    }
    const failure = await authFailure(response, data);
    if (failure) return failure;
    if (response.status === 409 && data.error === "worker_busy") {
      return {state: "retry", reason: "worker_busy"};
    }
    if (response.status === 400 && data.error === "invalid_open_message") {
      return {state: "error", reason: "invalid_open_message"};
    }
    if (response.status === 503 && data.error === "mail_token_expired") {
      return {state: "error", reason: "mail_token_expired"};
    }
    if (!response.ok) throw new Error("server");
    if (!isObject(data) || !OPENED_STATES.has(data.state)
        || (data.branch !== undefined && typeof data.branch !== "boolean")) {
      throw new Error("response");
    }
    return {state: "opened", opened: {state: data.state, branch: data.branch === true}};
  } catch {
    return {state: "error", reason: "server"};
  } finally {
    openedRunning = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  const action = message?.action;
  if (OPENED_ACTIONS.has(action) && isMailPage(sender)) {
    runOpened(action, message).then(respond, () => respond({state: "error", reason: "server"}));
    return true;
  }
  if (sender.url !== chrome.runtime.getURL("popup.html") || !ACTIONS.has(action)) return false;
  run(action, message).then(respond, () => respond({state: "error", reason: "storage"}));
  return true;
});
