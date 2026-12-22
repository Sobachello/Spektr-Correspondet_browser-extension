// Карточка статуса открытого письма в веб-интерфейсе Яндекс.Почты.
(() => {
  const HOST_ID = "spektr-opened-root";
  const BRAND = "Спектр-Корреспондент";
  let root = null;
  let card = null;
  let brandNode = null;
  let stateNode = null;
  let subtitleNode = null;
  let noteNode = null;
  let button = null;
  let currentKey = "";
  let checkedTarget = null;
  let lastView = null;
  let registering = false;
  let requestSeq = 0;
  let scheduleTimer = null;
  let pollTimer = null;
  let pollLeft = 0;
  const busyDelays = [500, 1000, 2000, 4000, 8000, 10000];

  function parsedLocation() {
    const uid = new URLSearchParams(location.search).get("uid") || "";
    const match = location.hash.match(/#\/?message\/([0-9]+)(?:$|[/?])/);
    const message = match ? match[1] : "";
    if (!/^[0-9]{1,32}$/.test(uid) || !/^[0-9]{1,32}$/.test(message)) return null;
    return {uid, yandexMessageId: message, key: `${uid}:${message}`};
  }

  function ensurePanel() {
    if (root && root.isConnected) return;
    root = document.createElement("div");
    root.id = HOST_ID;
    root.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;";
    const shadow = root.attachShadow({mode: "open"});
    shadow.innerHTML = `
      <style>
        :host { all: initial; }
        .card {
          display: flex; flex-direction: column; align-items: center; gap: 6px;
          box-sizing: border-box; width: max-content; max-width: min(340px, calc(100vw - 32px));
          padding: 16px 20px; border: 1px solid #1f2328; border-radius: 12px;
          background: #fff; color: #1f2328; text-align: center;
          box-shadow: 0 4px 16px rgba(0, 0, 0, .18); font: 14px/1.4 Arial, sans-serif;
        }
        .status { display: flex; flex-direction: column; align-items: center; gap: 4px; }
        .brand { color: #5f6670; font-size: 12px; font-weight: 600; }
        .state { color: #1f2328; font-size: 16px; font-weight: 700; }
        .card[data-tone="success"] .state {
          color: #04704d; font-size: 22px; line-height: 1.2; letter-spacing: .02em;
          text-transform: uppercase;
        }
        .subtitle { color: #1f2328; font-size: 15px; font-weight: 600; }
        .note { color: #5f6670; font-size: 12px; }
        .card[data-tone="warning"] .state { color: #8a4b00; }
        .card[data-tone="error"] .state { color: #a42b31; }
        button {
          margin-top: 8px; border: 0; border-radius: 8px; padding: 8px 16px;
          background: #2b6cff; color: #fff; font: 600 13px/1.2 Arial, sans-serif;
          cursor: pointer; white-space: nowrap;
        }
        button:disabled { opacity: .65; cursor: default; }
        button:focus-visible { outline: 2px solid #1854b5; outline-offset: 2px; }
      </style>
      <div class="card" data-tone="neutral">
        <div class="status" role="status" aria-live="polite">
          <span class="brand"></span>
          <span class="state"></span>
          <span class="subtitle"></span>
          <span class="note"></span>
        </div>
        <button type="button"></button>
      </div>`;
    card = shadow.querySelector(".card");
    brandNode = shadow.querySelector(".brand");
    stateNode = shadow.querySelector(".state");
    subtitleNode = shadow.querySelector(".subtitle");
    noteNode = shadow.querySelector(".note");
    button = shadow.querySelector("button");
    button.addEventListener("click", event => {
      if (event.currentTarget === button && !button.disabled && checkedTarget) {
        registerOpened(checkedTarget);
      }
    });
    (document.body || document.documentElement).append(root);
  }

  function hidePanel() {
    if (root) root.remove();
    root = null;
    card = null;
    brandNode = null;
    stateNode = null;
    subtitleNode = null;
    noteNode = null;
    button = null;
    lastView = null;
    checkedTarget = null;
    clearTimeout(pollTimer);
    pollTimer = null;
    pollLeft = 0;
  }

  function draw() {
    if (!lastView) return;
    ensurePanel();
    const view = SpektrApp.openedView(lastView, {busy: registering});
    card.dataset.tone = view.tone;
    brandNode.hidden = !view.brandVisible;
    brandNode.textContent = view.brandVisible ? BRAND : "";
    stateNode.textContent = view.label;
    subtitleNode.hidden = !view.subtitle;
    subtitleNode.textContent = view.subtitle;
    noteNode.hidden = !view.note;
    noteNode.textContent = view.note;
    button.hidden = !view.showAction;
    button.textContent = view.actionLabel;
    button.disabled = view.disabled || registering;
  }

  function setFailure(note) {
    checkedTarget = null;
    ensurePanel();
    lastView = null;
    card.dataset.tone = "error";
    brandNode.hidden = false;
    brandNode.textContent = BRAND;
    stateNode.textContent = "Не удалось проверить";
    subtitleNode.hidden = true;
    subtitleNode.textContent = "";
    noteNode.hidden = false;
    noteNode.textContent = note;
    button.hidden = true;
    button.disabled = true;
  }

  async function ask(action, target) {
    return await chrome.runtime.sendMessage({
      action, uid: target.uid, yandexMessageId: target.yandexMessageId,
    });
  }

  function handleTransport(response, target) {
    if (["login", "disabled", "pending"].includes(response?.state)) {
      hidePanel();
      return false;
    }
    if (response?.state === "opened") {
      lastView = response.opened;
      checkedTarget = lastView.state === "untracked" ? target : null;
      return true;
    }
    if (response?.state === "retry") {
      setFailure("Воркер уже выполняется — откройте письмо снова через минуту");
    } else if (response?.reason === "invalid_open_message") {
      setFailure("Не удалось определить письмо в адресе страницы");
    } else {
      setFailure("Проверьте подключение и откройте письмо снова");
    }
    return false;
  }

  function setPolling(target, reconciling = false) {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!reconciling && !["pending", "sending", "retry_pending"].includes(lastView.state)) return;
    if (pollLeft <= 0) return;
    pollTimer = setTimeout(() => {
      pollLeft -= 1;
      refresh(target, 0, reconciling);
    }, 5000);
  }

  function isCurrent(target) {
    return currentKey === target.key && parsedLocation()?.key === target.key;
  }

  async function refresh(target, attempt = 0, reconciling = false) {
    if (!isCurrent(target)) return;
    clearTimeout(pollTimer);
    checkedTarget = null;
    lastView = {state: "loading", branch: false};
    draw();
    const seq = ++requestSeq;
    let response;
    try {
      response = await ask("openedStatus", target);
    } catch {
      response = {state: "error", reason: "server"};
    }
    if (seq !== requestSeq || !isCurrent(target)) return;
    if (response?.state === "busy") {
      if (attempt >= busyDelays.length) {
        setFailure("Расширение занято. Откройте письмо снова");
        return;
      }
      pollTimer = setTimeout(() => refresh(target, attempt + 1, reconciling), busyDelays[attempt]);
      return;
    }
    // После потери ответа POST проверяем только GET. Запись может появиться позже.
    if (reconciling && response?.opened?.state === "untracked") {
      setFailure(pollLeft ? "Проверяем результат направления…"
        : "Передача не подтверждена. Откройте письмо снова для проверки");
      setPolling(target, true);
      return;
    }
    if (!handleTransport(response, target)) return;
    draw();
    setPolling(target);
  }

  async function registerOpened(target) {
    if (registering || lastView?.state !== "untracked" || !isCurrent(target)) return;
    checkedTarget = null;
    registering = true;
    pollLeft = 6;
    draw();
    const seq = ++requestSeq;
    let response;
    try {
      response = await ask("openedRegister", target);
    } catch {
      response = {state: "error", reason: "server"};
    }
    if (seq !== requestSeq || !isCurrent(target)) return;
    registering = false;
    if (response?.state === "busy") {
      refresh(target);
      return;
    }
    if (!response || (response.state === "error" && response.reason === "server")) {
      setFailure("Ответ не получен. Проверяем статус…");
      pollTimer = setTimeout(() => refresh(target, 0, true), 1500);
      return;
    }
    if (!handleTransport(response, target)) return;
    draw();
    setPolling(target);
  }

  function schedule(delay = 250) {
    const target = parsedLocation();
    const key = target?.key ?? "";
    if (key === currentKey) return;
    currentKey = key;
    requestSeq += 1;
    registering = false;
    clearTimeout(scheduleTimer);
    hidePanel();
    if (target) scheduleTimer = setTimeout(() => refresh(target), delay);
  }

  const observer = new MutationObserver(() => schedule());
  window.addEventListener("hashchange", () => schedule(50));
  window.addEventListener("popstate", () => schedule(50));
  schedule(250);
  observer.observe(document.documentElement, {childList: true, subtree: true});
})();
