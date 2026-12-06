"use strict";

const STORAGE_KEY = "daylight.tasks.v1";
const ACTIVE_ACCOUNT_KEY = "ados.sync.active-account.v1";
const ACCOUNT_STORAGE_PREFIX = "ados.sync.account.v1.";
const THEME_STORAGE_KEY = "daylight.theme.v1";
const GOOGLE_ACCOUNT_KEY = "daylight.google.email.v1";
const GOOGLE_DELETE_QUEUE_KEY = "daylight.google.delete-queue.v1";
const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
const THEMES = ["garden", "lavender", "sunrise", "sky", "dark"];
let today = new Date();
let todayKey = toDateKey(today);
const remindedTasks = new Set();
let activeAccountId = localStorage.getItem(ACTIVE_ACCOUNT_KEY) || "";
let tasks = loadTasks();
let savedTaskView = structuredClone(tasks);
const pendingTaskSaves = [];
let taskSavePromise = null;
let warnedAboutTabSafety = false;
let selectedDate = todayKey;
let visibleMonth = new Date(today.getFullYear(), today.getMonth(), 1);
let googleAccountEmail = loadGoogleAccountEmail();
let googleAccessToken = null;
let googleTokenExpiresAt = 0;
let googleTokenTimer = 0;
let googleNativeAuthInitialization = null;
let googleEvents = [];
let googleSyncTimer = null;
let googleSyncPromise = null;
let googleDeleteQueue = loadGoogleDeleteQueue();

const taskForm = document.querySelector("#task-form");
const taskTitleInput = document.querySelector("#task-title");
const taskDateInput = document.querySelector("#task-date");
const taskTimeInput = document.querySelector("#task-time");
const taskCategoryInput = document.querySelector("#task-category");
const toastRegion = document.querySelector("#toast-region");
const themeSelect = document.querySelector("#theme-select");
const installButton = document.querySelector("#install-button");
const calendarImportInput = document.querySelector("#calendar-import-file");
const calendarImportButton = document.querySelector("#calendar-import-button");
const calendarExportButton = document.querySelector("#calendar-export");
const googleConnectButton = document.querySelector("#google-connect");
const googleSyncButton = document.querySelector("#google-sync");
const googleDisconnectButton = document.querySelector("#google-disconnect");
const googleConnectionStatus = document.querySelector("#google-connection-status");
let installPrompt = null;

function toDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function loadTasks() {
  try {
    const stored = activeAccountId
      ? readAccount(activeAccountId).tasks
      : JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((task) =>
      task &&
      typeof task.id === "string" &&
      typeof task.title === "string" &&
      typeof task.completed === "boolean" &&
      typeof task.date === "string"
    );
  } catch (error) {
    console.error("Could not load saved tasks.", error);
    if (activeAccountId) throw error;
    return [];
  }
}

function readAccount(accountId) {
  const raw = localStorage.getItem(`${ACCOUNT_STORAGE_PREFIX}${accountId}`);
  if (!raw) throw new Error("The saved account task data is missing.");
  const record = JSON.parse(raw);
  if (record.accountId !== accountId || !Array.isArray(record.tasks) || !record.journal) {
    throw new Error("The saved account task data is invalid.");
  }
  return record;
}

function mergeTaskChanges(before, after, latest) {
  const previous = new Map(before.map((task) => [task.id, task]));
  const desired = new Map(after.map((task) => [task.id, task]));
  const merged = new Map(latest.map((task) => [task.id, structuredClone(task)]));
  let conflicts = 0;
  const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const preserveCopy = (task) => {
    const copy = structuredClone(task);
    copy.id = crypto.randomUUID();
    delete copy.googleEventId;
    delete copy.googleAccountEmail;
    merged.set(copy.id, copy);
    conflicts += 1;
  };
  for (const [id, old] of previous) {
    if (desired.has(id)) continue;
    const remote = merged.get(id);
    if (remote && !equal(remote, old)) conflicts += 1;
    else merged.delete(id);
  }
  for (const [id, local] of desired) {
    const old = previous.get(id);
    const remote = merged.get(id);
    if (!old) {
      if (!remote) merged.set(id, structuredClone(local));
      else if (!equal(remote, local)) preserveCopy(local);
      continue;
    }
    if (equal(old, local)) continue;
    if (!remote) {
      preserveCopy(local);
      continue;
    }
    const keys = new Set([...Object.keys(old), ...Object.keys(local)]);
    const changed = [...keys].filter((key) => key !== "id" &&
      (Object.hasOwn(old, key) !== Object.hasOwn(local, key) || !equal(old[key], local[key])));
    if (changed.some((key) =>
      (Object.hasOwn(old, key) !== Object.hasOwn(remote, key) || !equal(old[key], remote[key])) &&
      (Object.hasOwn(local, key) !== Object.hasOwn(remote, key) || !equal(local[key], remote[key])))) {
      preserveCopy(local);
      continue;
    }
    for (const key of changed) {
      if (Object.hasOwn(local, key)) remote[key] = structuredClone(local[key]);
      else delete remote[key];
    }
  }
  return { tasks: [...merged.values()], conflicts };
}

function withTaskLock(callback) {
  if (!navigator.locks) throw new Error("This browser cannot safely coordinate task changes between tabs.");
  return navigator.locks.request("ados-task-data", callback);
}

function drainTaskSaves() {
  if (taskSavePromise) return taskSavePromise;
  taskSavePromise = (async () => {
    await Promise.resolve();
    try {
      while (pendingTaskSaves.length) {
        const save = pendingTaskSaves[0];
        await withTaskLock(() => {
          const record = save.accountId ? readAccount(save.accountId) : null;
          const latest = record ? record.tasks : JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
          if (!Array.isArray(latest)) throw new Error("The saved task data is invalid.");
          const result = mergeTaskChanges(save.before, save.after, latest);
          if (record) {
            record.tasks = result.tasks;
            localStorage.setItem(`${ACCOUNT_STORAGE_PREFIX}${save.accountId}`, JSON.stringify(record));
          } else {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(result.tasks));
          }
          if (save.deletedTask && !result.tasks.some((task) => task.id === save.deletedTask.id)) {
            queueGoogleDeletion(save.deletedTask);
          }
          pendingTaskSaves.shift();
          if (!pendingTaskSaves.length && activeAccountId === save.accountId) {
            tasks = structuredClone(result.tasks);
            savedTaskView = structuredClone(tasks);
            render();
          }
          if (result.conflicts) {
            showToast("Task changes need review", "Changes from another tab were kept. Conflicting edits were saved as separate tasks.");
          }
          window.dispatchEvent(new Event("ados:tasks-changed"));
        });
      }
    } finally {
      taskSavePromise = null;
    }
  })();
  taskSavePromise.catch((error) => {
    console.error("Could not save tasks on this device.", error);
    showToast("Your changes couldn’t be saved", `${error.message} Your changes remain open here; try another edit to retry.`);
  });
  return taskSavePromise;
}

function saveTasks({ deletedTask } = {}) {
  rollOverTasks();
  if (!navigator.locks && !activeAccountId) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
      if (deletedTask) queueGoogleDeletion(deletedTask);
      savedTaskView = structuredClone(tasks);
      window.dispatchEvent(new Event("ados:tasks-changed"));
      if (!warnedAboutTabSafety) {
        warnedAboutTabSafety = true;
        showToast("Use one ADOS tab", "This browser cannot safely coordinate edits between tabs.");
      }
    } catch (error) {
      console.error("Could not save tasks on this device.", error);
      showToast("Your changes couldn’t be saved", "Check your browser’s storage settings and try again.");
    }
    return;
  }
  pendingTaskSaves.push({
    accountId: activeAccountId,
    before: savedTaskView,
    after: structuredClone(tasks),
    deletedTask: deletedTask && structuredClone(deletedTask)
  });
  savedTaskView = structuredClone(tasks);
  void drainTaskSaves();
}

window.ADOSAccountStore = Object.freeze({
  activeAccountId: () => localStorage.getItem(ACTIVE_ACCOUNT_KEY) || "",
  localTasks: () => structuredClone(tasks),
  withLock: withTaskLock,
  flush: () => pendingTaskSaves.length ? drainTaskSaves() : Promise.resolve(),
  read(accountId) {
    const raw = localStorage.getItem(`${ACCOUNT_STORAGE_PREFIX}${accountId}`);
    return raw ? readAccount(accountId) : null;
  },
  activate(record) {
    if (pendingTaskSaves.length) throw new Error("Finish saving local changes before switching accounts.");
    const key = `${ACCOUNT_STORAGE_PREFIX}${record.accountId}`;
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify(record));
    const saved = readAccount(record.accountId);
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, record.accountId);
    activeAccountId = record.accountId;
    tasks = saved.tasks;
    savedTaskView = structuredClone(tasks);
    if (rollOverTasks()) saveTasks();
    render();
    window.dispatchEvent(new Event("ados:tasks-changed"));
  },
  write(record, updateView = false) {
    if (record.accountId !== activeAccountId) throw new Error("The active account changed during synchronization.");
    localStorage.setItem(`${ACCOUNT_STORAGE_PREFIX}${record.accountId}`, JSON.stringify(record));
    if (updateView && !pendingTaskSaves.length) {
      tasks = structuredClone(record.tasks);
      savedTaskView = structuredClone(tasks);
      if (rollOverTasks()) saveTasks();
      render();
      window.dispatchEvent(new Event("ados:tasks-changed"));
    }
  }
});

window.addEventListener("storage", (event) => {
  const key = activeAccountId ? `${ACCOUNT_STORAGE_PREFIX}${activeAccountId}` : STORAGE_KEY;
  if (event.key !== key || pendingTaskSaves.length) return;
  try {
    tasks = loadTasks();
    savedTaskView = structuredClone(tasks);
    render();
    window.dispatchEvent(new Event("ados:tasks-changed"));
  } catch (error) {
    console.error("Could not load task changes from another tab.", error);
    showToast("Couldn’t load task changes", "Your current view was kept. Check your browser’s storage settings.");
  }
});

window.addEventListener("beforeunload", (event) => {
  if (!pendingTaskSaves.length) return;
  event.preventDefault();
  event.returnValue = "";
});

function rollOverTasks() {
  let changed = false;
  for (const task of tasks) {
    if (!task.completed && /^\d{4}-\d{2}-\d{2}$/.test(task.date) && task.date < todayKey) {
      task.date = todayKey;
      remindedTasks.delete(task.id);
      changed = true;
    }
  }
  return changed;
}

window.ADOSGetTasks = () => tasks.map((task) => ({
  id: task.id,
  title: task.title,
  date: task.date,
  time: task.time,
  completed: task.completed
}));

window.addEventListener("ados:push-reminder", (event) => {
  const taskId = event.detail?.taskId;
  if (typeof taskId !== "string") return;
  const task = tasks.find((item) => item.id === taskId);
  if (!task) return;

  event.preventDefault();
  if (remindedTasks.has(taskId)) return;
  remindedTasks.add(taskId);
  showToast("A gentle reminder", task.title);
});

function loadGoogleAccountEmail() {
  try {
    return localStorage.getItem(GOOGLE_ACCOUNT_KEY) || "";
  } catch (error) {
    console.error("Could not load the linked Google account.", error);
    return "";
  }
}

function saveGoogleAccountEmail(email) {
  try {
    if (email) localStorage.setItem(GOOGLE_ACCOUNT_KEY, email);
    else localStorage.removeItem(GOOGLE_ACCOUNT_KEY);
  } catch (error) {
    console.error("Could not save the linked Google account.", error);
    showToast("Account preference wasn’t saved", "Reconnect to Google after reopening the app.");
  }
}

function loadGoogleDeleteQueue() {
  try {
    const stored = JSON.parse(localStorage.getItem(GOOGLE_DELETE_QUEUE_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((item) =>
      item &&
      typeof item.eventId === "string" &&
      typeof item.accountEmail === "string"
    );
  } catch (error) {
    console.error("Could not load pending Google Calendar deletions.", error);
    return [];
  }
}

function saveGoogleDeleteQueue() {
  try {
    localStorage.setItem(GOOGLE_DELETE_QUEUE_KEY, JSON.stringify(googleDeleteQueue));
  } catch (error) {
    console.error("Could not save pending Google Calendar deletions.", error);
    showToast("Calendar deletion couldn’t be queued", "Reconnect and remove the old event from Google Calendar manually.");
  }
}

function loadTheme() {
  try {
    const savedTheme = localStorage.getItem(THEME_STORAGE_KEY);
    return THEMES.includes(savedTheme) ? savedTheme : "garden";
  } catch (error) {
    console.error("Could not load the saved color theme.", error);
    return "garden";
  }
}

function applyTheme(theme) {
  const selectedTheme = THEMES.includes(theme) ? theme : "garden";
  document.body.dataset.theme = selectedTheme;
  themeSelect.value = selectedTheme;
  const themeColors = {
    garden: "#f8f4e9",
    lavender: "#f6f1fc",
    sunrise: "#fbf2e4",
    sky: "#edf7fb",
    dark: "#18131e"
  };
  document.querySelector('meta[name="theme-color"]').content = themeColors[selectedTheme];
  try {
    localStorage.setItem(THEME_STORAGE_KEY, selectedTheme);
  } catch (error) {
    console.error("Could not save the selected color theme.", error);
    showToast("Theme couldn’t be saved", "Your chosen colors will reset when you close this app.");
  }
}

function formatDate(dateKey, options = { weekday: "long", month: "long", day: "numeric" }) {
  if (!dateKey) return "No date";
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, options);
}

function sortTasks(list) {
  return [...list].sort((a, b) => {
    if (a.date !== b.date) return (a.date || "9999").localeCompare(b.date || "9999");
    if (a.time && b.time) return a.time.localeCompare(b.time);
    if (a.time) return -1;
    if (b.time) return 1;
    return a.createdAt - b.createdAt;
  });
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function createTaskCard(task, showDate = false) {
  const categoryClass = task.category.toLowerCase();
  const timeLabel = task.time ? `◷ ${escapeHtml(formatTime(task.time))}` : "";
  const dateLabel = showDate && task.date ? `<span class="task-date">${escapeHtml(formatDate(task.date, { month: "short", day: "numeric" }))}</span>` : "";
  const meta = [timeLabel, `<span class="category-tag ${categoryClass}">${escapeHtml(task.category)}</span>`, dateLabel].filter(Boolean).join("");
  return `
    <article class="task-card${task.completed ? " completed" : ""}">
      <input class="task-check" type="checkbox" data-action="toggle" data-id="${escapeHtml(task.id)}" aria-label="${task.completed ? "Mark incomplete" : "Mark complete"}: ${escapeHtml(task.title)}" ${task.completed ? "checked" : ""}>
      <div class="task-main">
        <p class="task-title">${escapeHtml(task.title)}</p>
        <div class="task-meta">${meta}</div>
      </div>
      <button class="delete-task" type="button" data-action="delete" data-id="${escapeHtml(task.id)}" aria-label="Delete: ${escapeHtml(task.title)}">×</button>
    </article>`;
}

function renderList(container, list, emptyTitle, emptyMessage, showDate = false) {
  container.innerHTML = list.length
    ? sortTasks(list).map((task) => createTaskCard(task, showDate)).join("")
    : `<div class="empty-state"><span class="empty-icon" aria-hidden="true">✦</span><strong>${emptyTitle}</strong>${emptyMessage}</div>`;
}

function googleEventDate(event) {
  if (event.start?.date) return event.start.date;
  return event.start?.dateTime ? toDateKey(new Date(event.start.dateTime)) : "";
}

function googleEventTime(event) {
  if (!event.start?.dateTime) return "";
  const start = new Date(event.start.dateTime);
  return `${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
}

function renderGoogleEventsForSelectedDate() {
  const group = document.querySelector("#google-events-group");
  const list = document.querySelector("#google-event-list");
  group.classList.toggle("hidden", !googleAccountEmail);
  if (!googleAccountEmail) return;

  const eventsForDate = googleEvents.filter((event) => googleEventDate(event) === selectedDate);
  list.innerHTML = eventsForDate.length
    ? eventsForDate.map((event) => {
      const title = event.summary || "Untitled event";
      const time = googleEventTime(event);
      return `
        <article class="task-card google-event-card">
          <span class="google-event-symbol" aria-hidden="true">◷</span>
          <div class="task-main">
            <p class="task-title">${escapeHtml(title)}</p>
            <div class="task-meta">${time ? `<span>${escapeHtml(formatTime(time))}</span>` : ""}<span class="category-tag">Google Calendar</span></div>
          </div>
        </article>`;
    }).join("")
    : `<div class="empty-state">No Google events on this day.</div>`;
}

function render() {
  const todayTasks = tasks.filter((task) => task.date === todayKey);
  const todayOpen = todayTasks.filter((task) => !task.completed);
  const completedToday = todayTasks.filter((task) => task.completed).length;
  const percent = todayTasks.length ? Math.round((completedToday / todayTasks.length) * 100) : 0;
  document.querySelector("#progress-count").textContent = `${completedToday} of ${todayTasks.length} done`;
  document.querySelector("#progress-number").textContent = `${percent}%`;
  document.querySelector("#progress-ring").style.background = `conic-gradient(var(--accent-mark) ${percent}%, var(--progress-track) ${percent}%)`;
  document.querySelector("#today-task-count").textContent = `${todayOpen.length} ${todayOpen.length === 1 ? "task" : "tasks"}`;
  renderList(document.querySelector("#today-task-list"), sortTasks(todayOpen), "A little breathing room.", "No tasks for today. Add something small whenever you're ready.");

  const selectedTasks = tasks.filter((task) => task.date === selectedDate && !task.completed);
  document.querySelector("#selected-date-heading").textContent = formatDate(selectedDate);
  renderList(document.querySelector("#planner-task-list"), selectedTasks, "A clear day.", "Nothing planned here yet.");
  renderGoogleEventsForSelectedDate();
  renderCalendar();

  const openTasks = tasks.filter((task) => !task.completed);
  const completedTasks = tasks.filter((task) => task.completed);
  document.querySelector("#all-task-count").textContent = `${openTasks.length} ${openTasks.length === 1 ? "task" : "tasks"}`;
  renderList(document.querySelector("#all-task-list"), openTasks, "Your list is clear.", "Add a task above in Today when something comes to mind.", true);
  renderList(document.querySelector("#completed-task-list"), sortTasks(completedTasks).reverse(), "Nothing checked off just yet.", "That’s okay—start wherever you are.", true);
}

function renderCalendar() {
  const year = visibleMonth.getFullYear();
  const month = visibleMonth.getMonth();
  document.querySelector("#calendar-month").textContent = visibleMonth.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const firstDay = new Date(year, month, 1);
  const start = new Date(year, month, 1 - firstDay.getDay());
  const days = document.querySelector("#calendar-days");
  const taskDates = new Set(tasks.filter((task) => !task.completed && task.date).map((task) => task.date));
  googleEvents.forEach((event) => {
    const date = googleEventDate(event);
    if (date) taskDates.add(date);
  });
  const cells = [];

  for (let index = 0; index < 42; index += 1) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + index);
    const dateKey = toDateKey(date);
    const classes = ["calendar-day"];
    if (date.getMonth() !== month) classes.push("outside-month");
    if (dateKey === todayKey) classes.push("is-today");
    if (dateKey === selectedDate) classes.push("selected");
    if (taskDates.has(dateKey)) classes.push("has-tasks");
    cells.push(`<button type="button" class="${classes.join(" ")}" data-date="${dateKey}" aria-label="${escapeHtml(formatDate(dateKey))}${taskDates.has(dateKey) ? ", has tasks" : ""}"${dateKey === selectedDate ? ' aria-pressed="true"' : ""}>${date.getDate()}</button>`);
  }
  days.innerHTML = cells.join("");
}

function formatTime(time) {
  const [hour, minute] = time.split(":").map(Number);
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function parseIcsEvents(text) {
  const unfoldedLines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\n[ \t]/g, "");
  const events = [];
  let event = null;

  for (const line of unfoldedLines.split("\n")) {
    if (!event) {
      if (line.trim().toUpperCase() === "BEGIN:VEVENT") event = [];
      continue;
    }
    if (line.trim().toUpperCase() === "END:VEVENT") {
      events.push(event);
      event = null;
      continue;
    }

    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const [propertyName, ...parameterParts] = line.slice(0, separator).split(";");
    const parameters = {};
    for (const parameter of parameterParts) {
      const equals = parameter.indexOf("=");
      if (equals > 0) {
        parameters[parameter.slice(0, equals).toUpperCase()] = parameter.slice(equals + 1).replace(/^"|"$/g, "");
      }
    }
    event.push({
      name: propertyName.toUpperCase(),
      parameters,
      value: line.slice(separator + 1)
    });
  }
  return events;
}

function getIcsProperty(event, name) {
  return event.find((property) => property.name === name);
}

function unescapeIcsText(value) {
  return value
    .replace(/\\[nN]/g, "\n")
    .replace(/\\([,;\\])/g, "$1");
}

function validateDateParts(year, month, day, hour = 0, minute = 0, second = 0) {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    throw new Error("The calendar event contains an invalid date or time.");
  }
}

function zonedDateTimeToUtc(parts, timeZone) {
  const expected = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  let timestamp = expected;

  for (let attempt = 0; attempt < 4; attempt += 1) {
    const formatted = Object.fromEntries(
      formatter.formatToParts(new Date(timestamp))
        .filter((part) => part.type !== "literal")
        .map((part) => [part.type, Number(part.value)])
    );
    const represented = Date.UTC(
      formatted.year,
      formatted.month - 1,
      formatted.day,
      formatted.hour,
      formatted.minute,
      formatted.second
    );
    const difference = expected - represented;
    if (difference === 0) break;
    timestamp += difference;
  }

  const instant = new Date(timestamp);
  const localParts = Object.fromEntries(
    formatter.formatToParts(instant)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)])
  );
  if (
    localParts.year !== parts.year ||
    localParts.month !== parts.month ||
    localParts.day !== parts.day ||
    localParts.hour !== parts.hour ||
    localParts.minute !== parts.minute
  ) {
    throw new Error("The event time does not exist in its stated time zone.");
  }
  return instant;
}

function parseIcsStart(property) {
  const value = property.value.trim();
  const dateMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (dateMatch) {
    const [, yearText, monthText, dayText] = dateMatch;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    validateDateParts(year, month, day);
    return { date: `${yearText}-${monthText}-${dayText}`, time: "" };
  }

  const timeMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(value);
  if (!timeMatch) throw new Error("The event has an unsupported start date.");

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, isUtc] = timeMatch;
  const parts = {
    year: Number(yearText),
    month: Number(monthText),
    day: Number(dayText),
    hour: Number(hourText),
    minute: Number(minuteText),
    second: Number(secondText || "0")
  };
  validateDateParts(parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second);

  let instant;
  const timeZone = property.parameters.TZID;
  if (isUtc) {
    instant = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
  } else if (timeZone) {
    instant = zonedDateTimeToUtc(parts, timeZone);
  } else {
    instant = new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  }

  return {
    date: toDateKey(instant),
    time: `${String(instant.getHours()).padStart(2, "0")}:${String(instant.getMinutes()).padStart(2, "0")}`
  };
}

function importCalendarText(text) {
  const events = parseIcsEvents(text);
  const existingUids = new Set(tasks.map((task) => task.externalUid).filter(Boolean));
  const existingIds = new Set(tasks.map((task) => task.id));
  let imported = 0;
  let duplicates = 0;
  let skipped = 0;

  for (const event of events) {
    const uid = getIcsProperty(event, "UID")?.value.trim();
    const sourceId = getIcsProperty(event, "X-DAYLIGHT-TASK-ID")?.value.trim();
    const status = getIcsProperty(event, "STATUS")?.value.trim().toUpperCase();
    if (
      !uid || uid.length > 1024 ||
      status === "CANCELLED" ||
      getIcsProperty(event, "RRULE") ||
      getIcsProperty(event, "RDATE") ||
      getIcsProperty(event, "EXDATE") ||
      getIcsProperty(event, "RECURRENCE-ID")
    ) {
      skipped += 1;
      continue;
    }
    if (existingUids.has(uid) || (sourceId && existingIds.has(sourceId))) {
      duplicates += 1;
      continue;
    }

    const summary = getIcsProperty(event, "SUMMARY");
    const start = getIcsProperty(event, "DTSTART");
    if (!summary || !start) {
      skipped += 1;
      continue;
    }

    try {
      const title = unescapeIcsText(summary.value).trim();
      const { date, time } = parseIcsStart(start);
      if (!title || title.length > 120) {
        skipped += 1;
        continue;
      }
      const categoryText = unescapeIcsText(getIcsProperty(event, "CATEGORIES")?.value || "")
        .split(",")[0]
        .trim();
      const category = ["Personal", "Work", "Home", "Health"].find(
        (option) => option.toLowerCase() === categoryText.toLowerCase()
      ) || "Personal";
      tasks.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        title,
        date,
        time,
        category,
        completed: false,
        createdAt: Date.now(),
        externalUid: uid
      });
      existingUids.add(uid);
      imported += 1;
    } catch (error) {
      console.warn("Skipped an unsupported calendar event.", error);
      skipped += 1;
    }
  }

  return { eventCount: events.length, imported, duplicates, skipped };
}

function escapeIcsText(value) {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,");
}

function foldIcsLine(line) {
  const encoder = new TextEncoder();
  const folded = [];
  let current = "";
  let byteLength = 0;

  for (const character of line) {
    const characterLength = encoder.encode(character).length;
    if (byteLength + characterLength > 75 && current) {
      folded.push(current);
      current = ` ${character}`;
      byteLength = 1 + characterLength;
    } else {
      current += character;
      byteLength += characterLength;
    }
  }
  folded.push(current);
  return folded.join("\r\n");
}

function formatIcsDate(date) {
  return `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`;
}

function formatIcsUtc(date) {
  return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}T${String(date.getUTCHours()).padStart(2, "0")}${String(date.getUTCMinutes()).padStart(2, "0")}${String(date.getUTCSeconds()).padStart(2, "0")}Z`;
}

function createCalendarFile() {
  const exportableTasks = sortTasks(tasks.filter((task) => !task.completed && /^\d{4}-\d{2}-\d{2}$/.test(task.date)));
  if (!exportableTasks.length) {
    showToast("Nothing to export yet", "Add an unfinished task with a date first.");
    return;
  }

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//ADOS//Task Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:ADOS tasks"
  ];

  for (const task of exportableTasks) {
    const escapedTitle = escapeIcsText(task.title);
    const category = escapeIcsText(task.category);
    lines.push(
      "BEGIN:VEVENT",
      `UID:${task.id}@daylight.local`,
      `X-DAYLIGHT-TASK-ID:${task.id}`,
      `DTSTAMP:${formatIcsUtc(new Date())}`,
      `SUMMARY:${escapedTitle}`,
      `CATEGORIES:${category}`,
      `DESCRIPTION:${escapeIcsText(`ADOS task (${task.category})`)}`
    );

    if (task.time) {
      const [year, month, day] = task.date.split("-").map(Number);
      const [hour, minute] = task.time.split(":").map(Number);
      const start = new Date(year, month - 1, day, hour, minute);
      lines.push(
        `DTSTART:${formatIcsUtc(start)}`,
        `DTEND:${formatIcsUtc(new Date(start.getTime() + 30 * 60 * 1000))}`,
        "BEGIN:VALARM",
        "TRIGGER:PT0S",
        "ACTION:DISPLAY",
        `DESCRIPTION:${escapedTitle}`,
        "END:VALARM"
      );
    } else {
      const [year, month, day] = task.date.split("-").map(Number);
      const nextDay = new Date(year, month - 1, day + 1);
      lines.push(
        `DTSTART;VALUE=DATE:${task.date.replace(/-/g, "")}`,
        `DTEND;VALUE=DATE:${formatIcsDate(nextDay)}`
      );
    }
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");

  const calendarText = `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
  const file = new Blob([calendarText], { type: "text/calendar;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const download = document.createElement("a");
  download.href = url;
  download.download = `ados-tasks-${todayKey}.ics`;
  download.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast("Calendar file ready", `${exportableTasks.length} unfinished dated ${exportableTasks.length === 1 ? "task" : "tasks"} exported.`);
}

function getGoogleClientId() {
  const clientId = typeof window.DAYLIGHT_GOOGLE_CLIENT_ID === "string"
    ? window.DAYLIGHT_GOOGLE_CLIENT_ID.trim()
    : "";
  return clientId && !clientId.startsWith("YOUR_") ? clientId : "";
}

function getAndroidGoogleClientId() {
  const clientId = typeof window.DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID === "string"
    ? window.DAYLIGHT_GOOGLE_ANDROID_CLIENT_ID.trim()
    : "";
  return clientId && !clientId.startsWith("YOUR_") ? clientId : getGoogleClientId();
}

function isNativeApp() {
  return Boolean(window.Capacitor?.isNativePlatform?.());
}

function getActiveGoogleClientId() {
  return isNativeApp() ? getAndroidGoogleClientId() : getGoogleClientId();
}

function setGoogleStatus(message) {
  googleConnectionStatus.textContent = message;
}

function updateGoogleConnectionUI() {
  const configured = Boolean(getActiveGoogleClientId());
  const tokenAvailable = Boolean(googleAccessToken && googleTokenExpiresAt > Date.now() + 30_000);
  googleConnectButton.textContent = googleAccountEmail ? "Reconnect Google" : "Connect Google";
  googleSyncButton.disabled = !googleAccountEmail;
  googleDisconnectButton.hidden = !googleAccountEmail;

  if (!configured) {
    setGoogleStatus(isNativeApp()
      ? "Add an Android Web OAuth client ID to google-calendar-config.js to enable sign-in."
      : "Add your Google OAuth client ID to google-calendar-config.js to enable sign-in.");
  } else if (tokenAvailable) {
    setGoogleStatus(`Connected as ${googleAccountEmail}. Sync is active for this app session.`);
  } else if (googleAccountEmail) {
    setGoogleStatus(`Google account remembered: ${googleAccountEmail}. Reconnect to sync this session.`);
  } else {
    setGoogleStatus("Sign in with Google to sync dated ADOS tasks and show your calendar events here.");
  }
}

function getValidGoogleToken() {
  if (googleAccessToken && googleTokenExpiresAt > Date.now() + 30_000) return googleAccessToken;
  if (googleAccessToken) {
    googleAccessToken = null;
    googleTokenExpiresAt = 0;
    updateGoogleConnectionUI();
  }
  return null;
}

async function initializeNativeGoogleSignIn(clientId) {
  const googleSignIn = window.ADOSGoogleSignIn;
  if (!googleSignIn) throw new Error("Native Google sign-in isn’t available in this app build.");

  if (!googleNativeAuthInitialization) {
    googleNativeAuthInitialization = googleSignIn.initialize({
      clientId,
      scopes: [GOOGLE_CALENDAR_SCOPE]
    }).catch((error) => {
      googleNativeAuthInitialization = null;
      throw error;
    });
  }
  await googleNativeAuthInitialization;
  return { googleSignIn };
}

async function requestGoogleAccessToken(prompt) {
  const clientId = getActiveGoogleClientId();
  if (!clientId) throw new Error("Set up a Google OAuth client ID first.");

  if (isNativeApp()) {
    setGoogleStatus("Preparing Google sign-in…");
    const { googleSignIn } = await initializeNativeGoogleSignIn(clientId);
    setGoogleStatus("Waiting for Google account or Calendar authorization…");
    const response = await googleSignIn.signIn();
    if (typeof response?.accessToken !== "string" || !response.accessToken) {
      throw new Error("Google sign-in did not provide Calendar access. Reconnect and allow Calendar access.");
    }
    return {
      accessToken: response.accessToken,
      expiresAt: Date.now() + 55 * 60 * 1000
    };
  }

  return new Promise((resolve, reject) => {
    const oauth = window.google?.accounts?.oauth2;
    if (!oauth) {
      reject(new Error("Google sign-in is still loading. Check your connection and try again."));
      return;
    }

    try {
      const tokenClient = oauth.initTokenClient({
        client_id: clientId,
        scope: `openid email ${GOOGLE_CALENDAR_SCOPE}`,
        include_granted_scopes: true,
        callback: (response) => {
          if (response.error) {
            reject(new Error(response.error_description || response.error));
            return;
          }
          if (!response.access_token || !oauth.hasGrantedAllScopes(response, GOOGLE_CALENDAR_SCOPE)) {
            reject(new Error("Google Calendar permission wasn’t granted."));
            return;
          }
          resolve({
            accessToken: response.access_token,
            expiresAt: Date.now() + Number(response.expires_in || 3600) * 1000
          });
        },
        error_callback: (error) => {
          reject(new Error(error.message || "Google sign-in could not be opened."));
        }
      });
      tokenClient.requestAccessToken({ prompt });
    } catch (error) {
      reject(error);
    }
  });
}

async function getGoogleAccountEmail(accessToken) {
  const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  const profile = await response.json();
  if (!response.ok || typeof profile.email !== "string" || !profile.email) {
    throw new Error("Google sign-in succeeded, but the account email couldn’t be read.");
  }
  return profile.email;
}

async function googleApiRequest(path, { method = "GET", body } = {}) {
  const accessToken = getValidGoogleToken();
  if (!accessToken) throw new Error("Reconnect to Google to continue syncing.");
  const response = await fetch(`https://www.googleapis.com/calendar/v3/${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `Google Calendar returned ${response.status}.`);
    error.status = response.status;
    if (response.status === 401) {
      googleAccessToken = null;
      googleTokenExpiresAt = 0;
      updateGoogleConnectionUI();
    }
    throw error;
  }
  return payload;
}

function getGoogleSyncWindow() {
  let firstMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1);
  let afterLastMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 2, 1);

  for (const task of tasks) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(task.date)) continue;
    const [year, month] = task.date.split("-").map(Number);
    const taskMonth = new Date(year, month - 1, 1);
    if (taskMonth < firstMonth) firstMonth = taskMonth;
    const nextTaskMonth = new Date(year, month, 1);
    if (nextTaskMonth > afterLastMonth) afterLastMonth = nextTaskMonth;
  }
  return { timeMin: firstMonth.toISOString(), timeMax: afterLastMonth.toISOString() };
}

async function listGoogleEvents() {
  const { timeMin, timeMax } = getGoogleSyncWindow();
  const events = [];
  let pageToken = "";

  do {
    const query = new URLSearchParams({
      maxResults: "2500",
      orderBy: "startTime",
      singleEvents: "true",
      timeMin,
      timeMax
    });
    if (pageToken) query.set("pageToken", pageToken);
    const result = await googleApiRequest(`calendars/primary/events?${query}`);
    events.push(...(result.items || []));
    pageToken = result.nextPageToken || "";
  } while (pageToken);

  return events;
}

function googleEventBody(task) {
  const privateProperties = {
    daylightTaskId: task.id,
    daylightCategory: task.category,
    daylightCompleted: String(task.completed)
  };
  const body = {
    summary: task.title,
    description: `ADOS task · ${task.category}${task.completed ? " · Completed" : ""}`,
    transparency: task.completed ? "transparent" : "opaque",
    extendedProperties: { private: privateProperties },
    reminders: task.time
      ? { useDefault: false, overrides: [{ method: "popup", minutes: 0 }] }
      : { useDefault: true }
  };

  if (task.time) {
    const [year, month, day] = task.date.split("-").map(Number);
    const [hour, minute] = task.time.split(":").map(Number);
    const start = new Date(year, month - 1, day, hour, minute);
    const end = new Date(start.getTime() + 30 * 60 * 1000);
    const localDateTime = (date) => `${toDateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:00`;
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    body.start = { dateTime: localDateTime(start), timeZone };
    body.end = { dateTime: localDateTime(end), timeZone };
  } else {
    const [year, month, day] = task.date.split("-").map(Number);
    body.start = { date: task.date };
    body.end = { date: toDateKey(new Date(year, month - 1, day + 1)) };
  }
  return body;
}

function googleEventMatchesTask(event, task) {
  const expected = googleEventBody(task);
  const privateProperties = event.extendedProperties?.private || {};
  const startsMatch = task.time
    ? Boolean(event.start?.dateTime && Date.parse(event.start.dateTime) === Date.parse(expected.start.dateTime))
    : event.start?.date === expected.start.date;
  const endsMatch = task.time
    ? Boolean(event.end?.dateTime && Date.parse(event.end.dateTime) === Date.parse(expected.end.dateTime))
    : event.end?.date === expected.end.date;
  return event.summary === expected.summary &&
    event.description === expected.description &&
    startsMatch &&
    endsMatch &&
    event.transparency === expected.transparency &&
    privateProperties.daylightTaskId === task.id &&
    privateProperties.daylightCategory === task.category &&
    privateProperties.daylightCompleted === String(task.completed);
}

function queueGoogleDeletion(task) {
  if (!task.googleEventId || !task.googleAccountEmail) return;
  const alreadyQueued = googleDeleteQueue.some((item) =>
    item.eventId === task.googleEventId && item.accountEmail === task.googleAccountEmail
  );
  if (alreadyQueued) return;
  googleDeleteQueue.push({ eventId: task.googleEventId, accountEmail: task.googleAccountEmail });
  saveGoogleDeleteQueue();
}

async function processGoogleDeleteQueue() {
  const retained = [];
  let firstError = null;
  for (const item of googleDeleteQueue) {
    if (item.accountEmail !== googleAccountEmail) {
      retained.push(item);
      continue;
    }
    try {
      await googleApiRequest(`calendars/primary/events/${encodeURIComponent(item.eventId)}`, { method: "DELETE" });
    } catch (error) {
      if (error.status !== 404) {
        retained.push(item);
        firstError ||= error;
      }
    }
  }
  googleDeleteQueue = retained;
  saveGoogleDeleteQueue();
  if (firstError) throw firstError;
}

async function syncGoogleCalendar({ quiet = false } = {}) {
  if (!getValidGoogleToken()) {
    updateGoogleConnectionUI();
    if (!quiet) showToast("Reconnect to Google", "Sign in again before syncing your calendar.");
    return;
  }
  if (googleSyncPromise) return googleSyncPromise;

  googleSyncPromise = (async () => {
    setGoogleStatus(`Syncing ${googleAccountEmail}…`);
    googleSyncButton.disabled = true;
    try {
      await window.ADOSAccountStore.flush();
      await processGoogleDeleteQueue();
      const events = await listGoogleEvents();
      const localTaskIds = new Set(tasks.map((task) => task.id));
      const managedEvents = new Map();
      for (const event of events) {
        const taskId = event.extendedProperties?.private?.daylightTaskId;
        if (taskId) managedEvents.set(taskId, event);
      }

      let tasksChanged = false;
      for (const task of tasks) {
        if (!task.date) continue;
        const matchesAccount = !task.googleAccountEmail || task.googleAccountEmail === googleAccountEmail;
        let event = matchesAccount
          ? managedEvents.get(task.id) || events.find((item) => item.id === task.googleEventId)
          : null;
        if (!event && matchesAccount && task.googleEventId) {
          try {
            event = await googleApiRequest(`calendars/primary/events/${encodeURIComponent(task.googleEventId)}`);
          } catch (error) {
            if (error.status !== 404 && error.status !== 410) throw error;
          }
          if (event?.status === "cancelled") event = null;
        }
        const body = googleEventBody(task);

        if (event) {
          if (!googleEventMatchesTask(event, task)) {
            await googleApiRequest(`calendars/primary/events/${encodeURIComponent(event.id)}`, {
              method: "PATCH",
              body
            });
          }
          if (task.googleEventId !== event.id || task.googleAccountEmail !== googleAccountEmail) {
            task.googleEventId = event.id;
            task.googleAccountEmail = googleAccountEmail;
            tasksChanged = true;
          }
        } else {
          const created = await googleApiRequest("calendars/primary/events", { method: "POST", body });
          if (!created?.id) throw new Error("Google Calendar didn’t return an event ID.");
          task.googleEventId = created.id;
          task.googleAccountEmail = googleAccountEmail;
          tasksChanged = true;
        }
      }
      if (tasksChanged) saveTasks();

      const managedEventIds = new Set(tasks
        .filter((task) => task.googleAccountEmail === googleAccountEmail && task.googleEventId)
        .map((task) => task.googleEventId));
      googleEvents = events.filter((event) => {
        if (event.status === "cancelled" || managedEventIds.has(event.id)) return false;
        const taskId = event.extendedProperties?.private?.daylightTaskId;
        return !taskId || !localTaskIds.has(taskId);
      });
      render();
      setGoogleStatus(`Synced ${googleAccountEmail}. ADOS tasks go to Google; Google-only events are read-only here.`);
      if (!quiet) showToast("Google Calendar synced", `${tasks.filter((task) => task.date).length} dated ${tasks.filter((task) => task.date).length === 1 ? "task" : "tasks"} checked.`);
    } catch (error) {
      console.error("Google Calendar sync failed.", error);
      setGoogleStatus(error.status === 401
        ? "Google session expired. Reconnect to resume syncing."
        : `Google sync failed: ${error.message}`);
      showToast("Google Calendar sync failed", error.message);
    } finally {
      googleSyncPromise = null;
      googleSyncButton.disabled = !googleAccountEmail;
    }
  })();
  return googleSyncPromise;
}

async function connectGoogle(prompt = "") {
  if (!getActiveGoogleClientId()) {
    updateGoogleConnectionUI();
    showToast(
      "Google sign-in needs setup",
      isNativeApp()
        ? "Add your Android Web OAuth client ID to google-calendar-config.js first."
        : "Add your OAuth client ID to google-calendar-config.js first."
    );
    return;
  }

  googleConnectButton.disabled = true;
  googleSyncButton.disabled = true;
  setGoogleStatus("Opening Google sign-in…");
  try {
    const tokenResponse = await requestGoogleAccessToken(prompt);
    googleAccessToken = tokenResponse.accessToken;
    googleTokenExpiresAt = tokenResponse.expiresAt;
    window.clearTimeout(googleTokenTimer);
    googleTokenTimer = window.setTimeout(() => {
      if (!getValidGoogleToken()) updateGoogleConnectionUI();
    }, Math.max(0, googleTokenExpiresAt - Date.now()));
    googleAccountEmail = await getGoogleAccountEmail(googleAccessToken);
    saveGoogleAccountEmail(googleAccountEmail);
    updateGoogleConnectionUI();
    await syncGoogleCalendar();
  } catch (error) {
    console.error("Could not connect Google Calendar.", error);
    googleAccessToken = null;
    googleTokenExpiresAt = 0;
    setGoogleStatus(error.message);
    showToast("Google connection failed", error.message);
  } finally {
    googleConnectButton.disabled = false;
    googleSyncButton.disabled = !googleAccountEmail;
  }
}

function scheduleGoogleSync() {
  if (!getValidGoogleToken()) {
    if (googleAccountEmail) setGoogleStatus("Changes are saved on this device. Reconnect to send them to Google Calendar.");
    return;
  }
  window.clearTimeout(googleSyncTimer);
  googleSyncTimer = window.setTimeout(async () => {
    if (googleSyncPromise) await googleSyncPromise;
    await syncGoogleCalendar({ quiet: true });
  }, 800);
}

googleConnectButton.addEventListener("click", () => {
  void connectGoogle(googleAccountEmail ? "" : "select_account");
});

googleSyncButton.addEventListener("click", () => {
  if (getValidGoogleToken()) void syncGoogleCalendar();
  else void connectGoogle(googleAccountEmail ? "" : "select_account");
});

googleDisconnectButton.addEventListener("click", async () => {
  const accountEmail = googleAccountEmail;
  let nativeSignOutError = null;
  googleAccessToken = null;
  googleTokenExpiresAt = 0;
  window.clearTimeout(googleTokenTimer);
  googleAccountEmail = "";
  googleEvents = [];
  saveGoogleAccountEmail("");
  if (isNativeApp() && getActiveGoogleClientId() && window.ADOSGoogleSignIn) {
    try {
      const { googleSignIn } = await initializeNativeGoogleSignIn(getActiveGoogleClientId());
      await googleSignIn.signOut();
    } catch (error) {
      console.error("Could not clear the native Google sign-in state.", error);
      nativeSignOutError = error;
    }
  }
  updateGoogleConnectionUI();
  render();
  if (nativeSignOutError) {
    const detail = nativeSignOutError instanceof Error
      ? nativeSignOutError.message
      : "Google sign-in state could not be cleared.";
    showToast("Google sign-out incomplete", `ADOS disconnected locally, but ${detail}`);
    return;
  }
  showToast("Google disconnected", `${accountEmail} was removed from ADOS. Existing Google Calendar events remain in that account.`);
});

function showToast(title, message) {
  const toast = document.createElement("div");
  toast.className = "toast";
  toast.innerHTML = `<strong>${escapeHtml(title)}</strong>${escapeHtml(message)}`;
  toastRegion.append(toast);
  window.setTimeout(() => toast.remove(), 6500);
}

function checkReminders() {
  refreshDay();
  const now = new Date();
  for (const task of tasks) {
    if (task.completed || !task.date || !task.time || remindedTasks.has(task.id)) continue;
    const due = new Date(`${task.date}T${task.time}`);
    if (due <= now) {
      remindedTasks.add(task.id);
      showToast("A gentle reminder", task.title);
    }
  }
}

function updateTodayLabels() {
  const dateText = today.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  document.querySelector("#topbar-date").textContent = dateText;
  document.querySelector("#today-label").textContent = `${dateText} · One thing at a time.`;
  const hour = today.getHours();
  document.querySelector("#greeting").textContent = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
}

function refreshDay() {
  const now = new Date();
  const currentKey = toDateKey(now);
  if (currentKey === todayKey) return;
  const previousKey = todayKey;
  today = now;
  todayKey = currentKey;
  if (selectedDate === previousKey) {
    selectedDate = currentKey;
    visibleMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  }
  if (taskDateInput.value === previousKey) taskDateInput.value = currentKey;
  updateTodayLabels();
  if (rollOverTasks()) {
    saveTasks();
    scheduleGoogleSync();
  }
  render();
}

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  refreshDay();
  const title = taskTitleInput.value.trim();
  if (!title) {
    taskTitleInput.focus();
    return;
  }
  tasks.push({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title,
    date: taskDateInput.value,
    time: taskTimeInput.value,
    category: taskCategoryInput.value,
    completed: false,
    createdAt: Date.now()
  });
  saveTasks();
  taskForm.reset();
  taskDateInput.value = todayKey;
  render();
  scheduleGoogleSync();
  taskTitleInput.focus();
});

themeSelect.addEventListener("change", () => applyTheme(themeSelect.value));

calendarImportButton.addEventListener("click", () => calendarImportInput.click());

calendarImportInput.addEventListener("change", async () => {
  const files = Array.from(calendarImportInput.files || []);
  if (!files.length) return;

  const totals = { eventCount: 0, imported: 0, duplicates: 0, skipped: 0, unreadable: 0 };
  for (const file of files) {
    try {
      const result = importCalendarText(await file.text());
      totals.eventCount += result.eventCount;
      totals.imported += result.imported;
      totals.duplicates += result.duplicates;
      totals.skipped += result.skipped;
    } catch (error) {
      console.error(`Could not import calendar file "${file.name}".`, error);
      totals.unreadable += 1;
    }
  }

  if (totals.imported) {
    saveTasks();
    render();
    scheduleGoogleSync();
  }
  if (!totals.eventCount && !totals.unreadable) {
    showToast("No calendar events found", "Choose a calendar .ics file and try again.");
  } else {
    const details = [
      `${totals.imported} imported`,
      `${totals.duplicates} already in ADOS`,
      `${totals.skipped} recurring or unsupported`,
      `${totals.unreadable} file(s) unreadable`
    ];
    showToast("Calendar import complete", details.join(" · "));
  }
  calendarImportInput.value = "";
});

calendarExportButton.addEventListener("click", createCalendarFile);

window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
});

installButton.addEventListener("click", async () => {
  if (!installPrompt) {
    const isAppleMobile = /iphone|ipad|ipod/i.test(navigator.userAgent);
    showToast(
      isAppleMobile ? "Add ADOS to your Home Screen" : "Install ADOS",
      isAppleMobile
        ? "Tap Share, then choose Add to Home Screen."
        : "Choose Install app or Add to Home Screen from your browser menu."
    );
    return;
  }

  const prompt = installPrompt;
  installPrompt = null;
  await prompt.prompt();
  const result = await prompt.userChoice;
  if (result.outcome === "accepted") installButton.textContent = "Installing…";
});

window.addEventListener("appinstalled", () => {
  installButton.textContent = "App installed";
  installButton.disabled = true;
});

window.addEventListener("ados:toast", (event) => {
  const { title, message } = event.detail || {};
  if (typeof title === "string" && typeof message === "string") showToast(title, message);
});

if (!isNativeApp() && window.isSecureContext && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./service-worker.js", { type: "module" }).catch((error) => {
    console.error("Could not enable offline app support.", error);
  });
}

document.querySelector("#google-identity-services").addEventListener("error", () => {
  setGoogleStatus("Google sign-in couldn’t load. Check your internet connection and try again.");
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  const viewButton = target.closest("[data-view]");
  if (viewButton instanceof HTMLButtonElement) {
    const view = viewButton.dataset.view;
    document.querySelectorAll(".nav-link, .brand").forEach((button) => {
      button.classList.toggle("active", button === viewButton);
      if (button === viewButton) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    });
    document.querySelectorAll(".page-section").forEach((section) => section.classList.add("hidden"));
    document.querySelector(`#${view}-view`).classList.remove("hidden");
    return;
  }

  const dateButton = target.closest("[data-date]");
  if (dateButton instanceof HTMLButtonElement) {
    selectedDate = dateButton.dataset.date;
    render();
    return;
  }

  if (target.closest("#previous-month")) {
    visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1);
    renderCalendar();
    scheduleGoogleSync();
    return;
  }
  if (target.closest("#next-month")) {
    visibleMonth = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 1, 1);
    renderCalendar();
    scheduleGoogleSync();
    return;
  }
  if (target.closest("#add-to-date")) {
    document.querySelector('[data-view="today"]').click();
    taskDateInput.value = selectedDate;
    taskTitleInput.focus();
  }
});

document.addEventListener("change", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLInputElement) || target.dataset.action !== "toggle") return;
  const task = tasks.find((item) => item.id === target.dataset.id);
  if (!task) return;
  refreshDay();
  task.completed = target.checked;
  saveTasks();
  render();
  scheduleGoogleSync();
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const deleteButton = target.closest('[data-action="delete"]');
  if (!(deleteButton instanceof HTMLButtonElement)) return;
  const task = tasks.find((item) => item.id === deleteButton.dataset.id);
  tasks = tasks.filter((task) => task.id !== deleteButton.dataset.id);
  saveTasks({ deletedTask: task });
  render();
  scheduleGoogleSync();
});

function initialize() {
  updateTodayLabels();
  if (window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true) {
    installButton.textContent = "App installed";
    installButton.disabled = true;
  }
  applyTheme(loadTheme());
  updateGoogleConnectionUI();
  taskDateInput.value = todayKey;
  if (rollOverTasks()) saveTasks();
  render();
  checkReminders();
  window.setInterval(checkReminders, 30_000);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkReminders();
});

initialize();
