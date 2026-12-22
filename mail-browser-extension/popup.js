const el = id => document.getElementById(id);
const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
const panels = Array.from(document.querySelectorAll('[role="tabpanel"]'));
const CONNECTION_ACTION_IDS = ["login", "retry", "disconnect", "disconnect-confirm-button", "disconnect-cancel"];
const COPY_BUTTON_IDS = ["copy-ishod", "copy-vtraker"];
let busy = false;
let recoverable = null;
let threadsState = freshThreadsState();

function freshThreadsState() {
  return {status: "idle", items: [], refreshedAt: null};
}

el("extension").textContent = chrome.runtime.id;
el("origin").textContent = location.origin;
el("redirect").textContent =
  chrome.identity?.getRedirectURL?.("auth") ?? "Ошибка: identity.getRedirectURL недоступен";
el("address-ishod").textContent = SpektrApp.SERVICE_ADDRESSES.ishod;
el("address-vtraker").textContent = SpektrApp.SERVICE_ADDRESSES.vtraker;
el("disconnect-confirm-text").textContent = SpektrApp.DISCONNECT_CONFIRM_TEXT;

function selectTab(name) {
  document.body.dataset.tab = name;
  tabs.forEach(tab => {
    const active = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(active));
    tab.classList.toggle("is-active", active);
    tab.tabIndex = active ? 0 : -1;
  });
  const threadsActive = name === "threads";
  // Служебные адреса остаются в потоке как невидимый ограничитель высоты окна,
  // чтобы вкладка «Ветки» не растягивала popup на весь браузер.
  el("panel-threads").hidden = !threadsActive;
  el("panel-addresses").hidden = false;
  el("panel-addresses").setAttribute("aria-hidden", String(threadsActive));
  el("panel-addresses").style.visibility = threadsActive ? "hidden" : "";
  el("panel-addresses").style.pointerEvents = threadsActive ? "none" : "";
  ensureTabLoaded(name);
}

function renderThreads() {
  const view = SpektrApp.threadsView(threadsState, {actionsDisabled: busy});
  const status = el("threads-status");
  status.textContent = view.statusText;
  status.hidden = !view.statusText;
  const feedback = el("threads-feedback");
  feedback.textContent = view.refreshFeedback;
  feedback.hidden = !view.refreshFeedback;
  const refresh = el("refresh-threads");
  refresh.textContent = view.refreshLabel;
  refresh.disabled = view.refreshDisabled;
  const list = el("threads-list");
  list.replaceChildren();
  if (!view.listVisible) return;
  for (const item of view.items) {
    const li = document.createElement("li");
    li.className = "item";
    const subject = document.createElement("div");
    subject.className = "item-subject";
    subject.textContent = item.subject;
    li.append(subject);
    for (const text of [
      `${item.mode} · ${item.status}`, item.count, item.created, item.lastActivity,
    ]) {
      const meta = document.createElement("div");
      meta.className = "item-meta";
      meta.textContent = text;
      li.append(meta);
    }
    list.append(li);
  }
}

function syncControls() {
  CONNECTION_ACTION_IDS.forEach(id => { el(id).disabled = busy; });
  COPY_BUTTON_IDS.forEach(id => { el(id).disabled = busy; });
  renderThreads();
}

function hideDisconnectConfirm() {
  el("disconnect-confirm").hidden = true;
}

function show(result, options = {}) {
  const view = SpektrApp.connectionView(result, options);
  document.body.dataset.state = view.state;
  hideDisconnectConfirm();
  el("status").textContent = view.title;
  el("note").textContent = view.note;
  el("login").hidden = !view.showLogin;
  el("retry").hidden = !view.showRetry;
  el("connected-view").hidden = !view.showConnected;
  el("disconnect").hidden = !view.showDisconnect;
  el("disconnect").textContent = view.disconnectLabel;
  if (view.profile) {
    el("fio").textContent = view.profile.fio;
    el("fio").hidden = !view.profile.fio;
    el("email").textContent = view.profile.email;
    el("poll").textContent = view.profile.poll;
    el("poll-error").hidden = !view.profile.hasPollError;
  } else {
    el("fio").textContent = "";
    el("fio").hidden = true;
    el("email").textContent = "";
    el("poll").textContent = "";
    el("poll-error").hidden = true;
  }
  if (!view.showConnected) {
    el("copy-status").textContent = "";
    el("copy-status").className = "section-status";
  }
  syncControls();
}

function resetLists() {
  threadsState = freshThreadsState();
  renderThreads();
}

function handleConnectionResult(result) {
  const state = result?.state;
  if (state === "connected" || state === "pending") recoverable = result;
  if (state === "login") recoverable = null;
  resetLists();
}

function ensureTabLoaded(name) {
  if (busy) return;
  if (document.body.dataset.state !== "connected") return;
  if (document.body.dataset.tab !== name) return;
  if (name === "threads" && threadsState.status === "idle") loadThreads();
}

async function connectionRequest(action, {initial = false} = {}) {
  if (busy) return;
  busy = true;
  show({state: initial ? "loading" : "busy"});
  try {
    const result = await chrome.runtime.sendMessage({action});
    if (action === "disconnect" && result?.state === "error" && recoverable) {
      show(recoverable, {note: SpektrApp.errorNote(result.reason)});
    } else {
      handleConnectionResult(result);
      show(result);
    }
  } catch {
    if (action === "disconnect" && recoverable) {
      show(recoverable, {note: SpektrApp.errorNote("server")});
    } else {
      const failure = {state: "error", reason: "server"};
      handleConnectionResult(failure);
      show(failure);
    }
  } finally {
    busy = false;
    syncControls();
    ensureTabLoaded(document.body.dataset.tab);
  }
}

async function loadThreads({manual = false} = {}) {
  if (busy) return;
  if (document.body.dataset.state !== "connected") return;
  busy = true;
  threadsState = {...freshThreadsState(), status: "loading"};
  syncControls();
  let result;
  try {
    result = await chrome.runtime.sendMessage({action: "threads"});
  } catch {
    result = {state: "error", reason: "server"};
  }
  try {
    if (result?.state === "connected" && Array.isArray(result.items)) {
      threadsState = {
        ...freshThreadsState(),
        status: result.items.length ? "ready" : "empty",
        items: result.items,
        refreshedAt: manual ? new Date().toISOString() : null,
      };
    } else if (result?.state === "login" || result?.state === "pending") {
      handleConnectionResult(result);
      show(result);
    } else {
      threadsState = {...freshThreadsState(), status: "error"};
    }
  } finally {
    busy = false;
    syncControls();
  }
}

async function copyAddress(kind) {
  const address = SpektrApp.SERVICE_ADDRESSES[kind];
  if (!address) return;
  const status = el("copy-status");
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      throw new Error("clipboard");
    }
    await navigator.clipboard.writeText(address);
    status.textContent = SpektrApp.COPY_MESSAGES.ok;
    status.className = "section-status success";
  } catch {
    status.textContent = SpektrApp.COPY_MESSAGES.error;
    status.className = "section-status error";
  }
}

function disconnectClick() {
  const action = SpektrApp.disconnectAction(document.body.dataset.state);
  if (action === "confirm") {
    el("disconnect-confirm").hidden = false;
    el("disconnect-confirm-button").focus();
    return;
  }
  if (action === "request") connectionRequest("disconnect");
}

function cancelDisconnect() {
  hideDisconnectConfirm();
  el("disconnect").focus();
}

tabs.forEach(tab => {
  tab.addEventListener("click", () => selectTab(tab.dataset.tab));
  tab.addEventListener("keydown", event => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = tabs.indexOf(tab);
    const step = event.key === "ArrowRight" ? 1 : tabs.length - 1;
    const next = tabs[(index + step) % tabs.length];
    selectTab(next.dataset.tab);
    next.focus();
  });
});

el("login").onclick = () => connectionRequest("login");
el("retry").onclick = () => connectionRequest("profile");
el("disconnect").onclick = disconnectClick;
el("disconnect-confirm-button").onclick = () => connectionRequest("disconnect");
el("disconnect-cancel").onclick = cancelDisconnect;
el("refresh-threads").onclick = () => loadThreads({manual: true});
el("copy-ishod").onclick = () => copyAddress("ishod");
el("copy-vtraker").onclick = () => copyAddress("vtraker");

selectTab(document.body.dataset.tab);
connectionRequest("profile", {initial: true});
