// Чистая логика окна: состояния, подписи и форматирование без Chrome API.
const SpektrApp = (() => {
  const TITLES = Object.freeze({
    loading: "Проверяем подключение…",
    busy: "Ожидаем ответ…",
    login: "Почта не подключена",
    connected: "Почта подключена",
    pending: "Отключение не завершено",
    error: "Ошибка подключения",
  });

  const REASON_NOTES = Object.freeze({
    expired: "Срок действия подключения истёк. Войдите ещё раз.",
    denied: "Доступ сотрудника отключён. Обратитесь к администратору.",
    revoked: "Интеграция отключена.",
    failed: "Вход не завершён. Проверьте выбранный аккаунт и повторите попытку.",
    server: "Не удалось подтвердить состояние на сервере. Проверьте подключение и повторите запрос.",
    storage: "Браузер не предоставил доступ к хранилищу расширения.",
    build: "Загрузите собранную папку build/mail-browser-extension.",
  });

  const THREAD_STATUS = Object.freeze({
    pending: "Ожидает обработки",
    active: "Отслеживается",
    unresolved: "Не удалось разрешить",
    cancelled: "Регистрация отменена",
  });

  const THREAD_MODE = Object.freeze({
    incoming: "Входящая",
    outgoing: "Исходящая",
  });

  const THREADS_STATUS = Object.freeze({
    loading: "Загружаем ветки…",
    empty: "Отслеживаемых веток пока нет.",
    error: "Не удалось загрузить ветки. Проверьте подключение и повторите запрос.",
  });

  const SERVICE_ADDRESSES = Object.freeze({
    ishod: "ishod@spektr-proekt.ru",
    vtraker: "vtraker@spektr-proekt.ru",
  });

  const COPY_MESSAGES = Object.freeze({
    ok: "Адрес скопирован",
    error: "Не удалось скопировать адрес",
  });

  const DISCONNECT_CONFIRM_TEXT =
    "Опрашивать почту и передавать письма в Трекер больше не будем. Сохранённый доступ к ящику будет удалён.";

  const OPENED_VIEW = Object.freeze({
    loading: {
      label: "Проверяем…", subtitle: "", tone: "neutral",
      note: "", disabled: true,
    },
    tracked: {
      label: "На учёте", subtitle: "У Спектр-Корреспондента", tone: "success",
      note: "Почтовый сервер принял письмо для Трекера", disabled: true,
    },
    addressed: {
      label: "На учёте", subtitle: "У Спектр-Корреспондента", tone: "success",
      note: "Служебный адрес уже указан в получателях", disabled: true,
    },
    skipped: {
      label: "Не направлено", subtitle: "", tone: "warning",
      note: "Пересылка исключена правилами обработки", disabled: true,
    },
    retry_pending: {
      label: "Ожидает повтора", subtitle: "", tone: "warning",
      note: "Временная ошибка передачи. Повтор по расписанию", disabled: true,
    },
    pending: {
      label: "Ожидает обработки", subtitle: "", tone: "neutral",
      note: "Письмо зарегистрировано, передача ожидает обработки", disabled: true,
    },
    sending: {
      label: "Отправляется…", subtitle: "", tone: "neutral",
      note: "Идёт передача письма в Трекер", disabled: true,
    },
    unconfirmed: {
      label: "Передача не подтверждена", subtitle: "", tone: "warning",
      note: "Обратитесь к администратору", disabled: true,
    },
    untracked: {
      label: "Не учтено", subtitle: "", tone: "neutral",
      note: "", disabled: false,
    },
    unsupported: {
      label: "Недоступно", subtitle: "", tone: "neutral",
      note: "Регистрация из этой папки не выполняется", disabled: true,
    },
    foreign_account: {
      label: "Другой ящик", subtitle: "", tone: "warning",
      note: "Открыт ящик, не подключённый в расширении", disabled: true,
    },
    invalid_message: {
      label: "Не определено", subtitle: "", tone: "error",
      note: "Не удалось определить идентификатор письма", disabled: true,
    },
    failed: {
      label: "Ошибка передачи", subtitle: "", tone: "error",
      note: "Регистрация не завершена. Обратитесь к администратору", disabled: true,
    },
  });

  function openedView(view, {busy = false} = {}) {
    const state = view && Object.prototype.hasOwnProperty.call(OPENED_VIEW, view.state)
      ? view.state : "failed";
    const item = OPENED_VIEW[state];
    if (state === "untracked") {
      const soon = Boolean(busy) || Boolean(view.branch);
      return {
        state,
        label: soon ? "Скоро учтём" : "Не учтено",
        subtitle: "",
        brandVisible: true,
        note: view.branch ? "Ответ в отслеживаемой ветке — можно направить сразу" : item.note,
        tone: item.tone,
        actionLabel: busy ? "Направляем…" : "Направить",
        showAction: true,
        disabled: Boolean(busy) || item.disabled,
      };
    }
    return {
      state,
      label: item.label,
      subtitle: item.subtitle,
      brandVisible: item.tone !== "success",
      note: item.note,
      tone: item.tone,
      actionLabel: "",
      showAction: false,
      disabled: item.disabled || Boolean(busy),
    };
  }

  function formatDateTime(value) {
    if (typeof value !== "string" || !value) return "";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return date.toLocaleString("ru-RU");
  }

  function formatLastPoll(value) {
    const formatted = formatDateTime(value);
    return formatted ? `Последний опрос почты: ${formatted}` : "Проверок почты пока не было.";
  }

  function errorNote(reason) {
    return REASON_NOTES[reason] || "";
  }

  function threadStatusLabel(value) {
    return THREAD_STATUS[value] || "Неизвестный статус";
  }

  function threadModeLabel(value) {
    return THREAD_MODE[value] || "Неизвестный режим";
  }

  function disconnectAction(state, {confirmed = false} = {}) {
    if (state === "pending") return "request";
    if (state !== "connected") return "none";
    return confirmed ? "request" : "confirm";
  }

  function connectionView(result, options = {}) {
    const data = result && typeof result === "object" ? result : {state: "error"};
    const state = Object.prototype.hasOwnProperty.call(TITLES, data.state)
      ? data.state : "error";
    const connected = state === "connected";
    return {
      state,
      title: TITLES[state],
      note: typeof options.note === "string" ? options.note : errorNote(data.reason),
      showLogin: state === "login",
      showRetry: state === "error",
      showDisconnect: state === "connected" || state === "pending",
      disconnectLabel: state === "pending" ? "Завершить отключение" : "Отключить интеграцию",
      showConnected: connected,
      profile: connected ? {
        fio: typeof data.fio === "string" ? data.fio : "",
        email: typeof data.email === "string" ? data.email : "",
        poll: formatLastPoll(data.lastPoll),
        hasPollError: Boolean(data.hasError),
      } : null,
    };
  }

  function threadItemView(item) {
    const subject = typeof item.subject === "string" && item.subject.trim()
      ? item.subject : "Без темы";
    const created = formatDateTime(item.createdAt) || "дата не определена";
    const lastActivity = formatDateTime(item.lastActivityAt) || "дата не определена";
    return {
      threadId: item.threadId,
      subject,
      mode: threadModeLabel(item.mode),
      status: threadStatusLabel(item.status),
      count: `Сообщений: ${item.messageCount}`,
      created: `Создана: ${created}`,
      lastActivity: `Активность: ${lastActivity}`,
    };
  }

  function threadsView(state = {}, options = {}) {
    const knownStatuses = ["idle", "loading", "ready", "empty", "error"];
    const requestedStatus = knownStatuses.includes(state.status) ? state.status : "idle";
    const items = Array.isArray(state.items) ? state.items : [];
    const status = requestedStatus === "ready" && items.length === 0 ? "empty" : requestedStatus;
    const actionsDisabled = Boolean(options.actionsDisabled);

    let statusText = "";
    let refreshLabel = "Обновить";
    if (status === "loading") {
      statusText = THREADS_STATUS.loading;
    } else if (status === "empty") {
      statusText = THREADS_STATUS.empty;
    } else if (status === "error") {
      statusText = THREADS_STATUS.error;
      refreshLabel = "Повторить";
    }
    const refreshed = formatDateTime(state.refreshedAt);
    const refreshFeedback = (status === "ready" || status === "empty") && refreshed
      ? `Список веток обновлён: ${refreshed}. Это время загрузки списка, а не опроса почты.`
      : "";
    const listVisible = status === "ready" && items.length > 0;
    return {
      status,
      statusText,
      refreshFeedback,
      refreshLabel,
      refreshDisabled: actionsDisabled || status === "loading",
      listVisible,
      items: listVisible ? items.map(threadItemView) : [],
    };
  }

  return Object.freeze({
    TITLES,
    REASON_NOTES,
    THREAD_STATUS,
    THREAD_MODE,
    THREADS_STATUS,
    SERVICE_ADDRESSES,
    COPY_MESSAGES,
    DISCONNECT_CONFIRM_TEXT,
    OPENED_VIEW,
    openedView,
    formatDateTime,
    formatLastPoll,
    errorNote,
    threadStatusLabel,
    threadModeLabel,
    disconnectAction,
    connectionView,
    threadsView,
  });
})();

if (typeof module !== "undefined" && module.exports) module.exports = SpektrApp;
