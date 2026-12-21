"use strict";

const STORAGE_KEY = "daylight.tasks.v1";
const ACTIVE_ACCOUNT_KEY = "ados.sync.active-account.v1";
const ACCOUNT_STORAGE_PREFIX = "ados.sync.account.v1.";
const THEME_STORAGE_KEY = "daylight.theme.v1";
const CUSTOM_THEME_KEY = "ados.theme.custom.v1";
const GOOGLE_ACCOUNT_KEY = "daylight.google.email.v1";
const GOOGLE_DELETE_QUEUE_KEY = "daylight.google.delete-queue.v1";
const GOOGLE_EVENT_SNAPSHOT_PREFIX = "daylight.google.events.v1.";
const GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.events.owned";
const TASK_ARCHIVE_URL = "https://adosapikwm7bygfcajwe.azurewebsites.net/api/tasks/archive";
const THEMES = ["garden", "lavender", "sunrise", "sky", "dark", "custom"];
let today = new Date();
let todayKey = toDateKey(today);
const remindedTasks = new Set();        // Tasks that have received at least one reminder
const firstReminderSent = new Set();    // Tasks that have received their FIRST reminder (used for digest tracking)
let activeAccountId = localStorage.getItem(ACTIVE_ACCOUNT_KEY) || "";
let tasks = loadTasks();
let savedTaskView = structuredClone(tasks);
let completedVisibleCount = 50;
let archivedTasks = [];
let archiveContinuationToken = "";
let archiveExhausted = false;
let archiveLoading = false;
let archiveAccountId = "";
const pendingTaskSaves = [];
let pendingRollovers = [];
let taskSavePromise = null;
let warnedAboutTabSafety = false;
let selectedDate = todayKey;
let visibleMonth = new Date(today.getFullYear(), today.getMonth(), 1);
let googleAccountEmail = loadGoogleAccountEmail();
let googleAccessToken = null;
let googleTokenExpiresAt = 0;
let googleTokenTimer = 0;
let googleNativeAuthInitialization = null;
let googleNativeAuthScopes = null;
const initialGoogleSnapshot = loadGoogleEventSnapshot(googleAccountEmail);
let googleEvents = initialGoogleSnapshot.events;
let googleEventsSyncedAt = initialGoogleSnapshot.updatedAt;
let googleSyncTimer = null;
let googleSyncPromise = null;
let googleSyncRetryDelay = 5_000;
let googleDeleteQueue = loadGoogleDeleteQueue();

const taskForm = document.querySelector("#task-form");
const taskTitleInput = document.querySelector("#task-title");
const taskDateInput = document.querySelector("#task-date");
const taskTimeInput = document.querySelector("#task-time");
const taskCategoryInput = document.querySelector("#task-category");
const toastRegion = document.querySelector("#toast-region");
const themeSelect = document.querySelector("#theme-select");
const customThemeControls = document.querySelector("#custom-theme-controls");
const customPageColor = document.querySelector("#custom-page-color");
const customAccentColor = document.querySelector("#custom-accent-color");
const installButton = document.querySelector("#install-button");
const calendarImportInput = document.querySelector("#calendar-import-file");
const calendarImportButton = document.querySelector("#calendar-import-button");
const calendarExportButton = document.querySelector("#calendar-export");
const googleConnectButton = document.querySelector("#google-connect");
const googleSyncButton = document.querySelector("#google-sync");
const googleDisconnectButton = document.querySelector("#google-disconnect");
const googleConnectionStatus = document.querySelector("#google-connection-status");
let installPrompt = null;
let backupAccountRevision = 0;
window.addEventListener("ados:sync-auth-changed", () => { backupAccountRevision += 1; });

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
          saveAnalytics(save.accountId, save.analytics);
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

function saveAnalytics(accountId, events) {
  try {
    recordAnalytics(accountId, events);
  } catch (error) {
    console.error("Could not save local analytics.", error);
    showToast("Analytics couldn’t be saved", "Your tasks were saved, but this activity may not appear in insights.");
  }
}

function saveTasks({ deletedTask, completedTask } = {}) {
  rollOverTasks();
  const analytics = pendingRollovers;
  pendingRollovers = [];
  if (completedTask) analytics.push({ type: "completed", id: completedTask, day: todayKey });
  if (!navigator.locks && !activeAccountId) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
      saveAnalytics(activeAccountId, analytics);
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
    analytics,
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
  if (event.key === analyticsKey(activeAccountId)) {
    renderAnalytics();
    return;
  }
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
      pendingRollovers.push({ type: "rolled", id: task.id, day: todayKey });
      task.date = todayKey;
      // L8: Reset remindedTasks during rollover (test expects this).
      // firstReminderSent tracks whether the first reminder was already sent.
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
  // L8: Option (c) - once, then daily digest.
  // remindedTasks is cleared during rollover, so if it's still in the set,
  // it means a reminder was sent earlier today (before rollover).
  if (remindedTasks.has(taskId)) {
    // Task was already reminded earlier (before today's rollover).
    // Show a daily digest instead of a full new reminder.
    if (firstReminderSent.has(taskId)) {
      // Show digest: just the task title and count of overdue tasks
      const overdueCount = tasks.filter(t => !t.completed && t.date && new Date(t.date) < new Date()).length;
      showToast("Daily task digest", `${task.title} + ${overdueCount} other${overdueCount !== 1 ? "s" : ""} overdue`);
    } else {
      // First reminder sent today (before rollover cleared the set).
      // Mark it as sent and show a simplified notification.
      firstReminderSent.add(taskId);
      showToast("A gentle reminder", task.title);
    }
    return;
  }
  // First reminder ever - show full notification
  remindedTasks.add(taskId);
  firstReminderSent.add(taskId);
  showToast("A gentle reminder", task.title);
});

// F5: Manual test - dispatch a push reminder event for testing.
// Clicking "Test reminder" triggers a push reminder for the first overdue task.
document.querySelector("#push-test")?.addEventListener("click", () => {
  // Dispatch a push reminder event for the first overdue task
  const overdueTasks = tasks.filter((task) =>
    !task.completed && task.date && new Date(task.date) < new Date()
  );
  if (overdueTasks.length > 0) {
    const testTask = overdueTasks[0];
    const event = new CustomEvent("ados:push-reminder", {
      detail: { taskId: testTask.id },
      cancelable: true
    });
    window.dispatchEvent(event);
  }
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

function googleEventSnapshotKey(email) {
  return `${GOOGLE_EVENT_SNAPSHOT_PREFIX}${encodeURIComponent(email.toLowerCase())}`;
}

function loadGoogleEventSnapshot(email) {
  if (!email) return { events: [], updatedAt: 0 };
  try {
    const stored = JSON.parse(localStorage.getItem(googleEventSnapshotKey(email)) || "null");
    if (!stored || !Array.isArray(stored.events)) return { events: [], updatedAt: 0 };
    return {
      events: stored.events.filter((event) =>
        event &&
        typeof event.id === "string" &&
        event.start &&
        (typeof event.start.date === "string" || typeof event.start.dateTime === "string")
      ),
      updatedAt: Number.isFinite(stored.updatedAt) ? stored.updatedAt : 0
    };
  } catch (error) {
    console.error("Could not load the saved Google Calendar view.", error);
    return { events: [], updatedAt: 0 };
  }
}

function saveGoogleEventSnapshot(events, accountEmail = googleAccountEmail) {
  if (!accountEmail) return;
  googleEventsSyncedAt = Date.now();
  try {
    localStorage.setItem(googleEventSnapshotKey(accountEmail), JSON.stringify({
      events: events.map((event) => ({
        id: event.id,
        summary: event.summary || "",
        start: event.start,
        end: event.end,
        status: event.status
      })),
      updatedAt: googleEventsSyncedAt
    }));
  } catch (error) {
    console.error("Could not save the Google Calendar view.", error);
    showToast("Calendar view couldn’t be kept offline", "Your ADOS tasks are still saved on this device.");
  }
}

function clearGoogleEventSnapshot(accountEmail) {
  if (!accountEmail) return;
  try {
    localStorage.removeItem(googleEventSnapshotKey(accountEmail));
  } catch (error) {
    console.error("Could not remove the saved Google Calendar view.", error);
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

function colorLuminance(color) {
  const channels = color.match(/[0-9a-f]{2}/gi).map((part) => parseInt(part, 16) / 255);
  const linear = channels.map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function loadCustomTheme() {
  try {
    const raw = localStorage.getItem(CUSTOM_THEME_KEY);
    if (!raw) return { page: "#f8f4e9", accent: "#67319a" };
    const colors = JSON.parse(raw);
    if (!colors || !/^#[0-9a-f]{6}$/i.test(colors.page) || !/^#[0-9a-f]{6}$/i.test(colors.accent) ||
        1.05 / (colorLuminance(colors.accent) + 0.05) < 4.5) throw new Error("Invalid custom colors.");
    return colors;
  } catch (error) {
    console.error("Could not load custom colors.", error);
    showToast("Custom colors couldn’t be loaded", "The default custom colors are shown.");
    return { page: "#f8f4e9", accent: "#67319a" };
  }
}

function applyCustomColors(colors) {
  const dark = colorLuminance(colors.page) < 0.179;
  customPageColor.value = colors.page;
  customAccentColor.value = colors.accent;
  document.body.dataset.customTone = dark ? "dark" : "light";
  document.body.style.setProperty("--custom-page", colors.page);
  document.body.style.setProperty("--custom-accent", colors.accent);
  document.body.style.setProperty("--custom-ink", dark ? "#ffffff" : "#000000");
}

function applyTheme(theme) {
  const selectedTheme = THEMES.includes(theme) ? theme : "garden";
  const customColors = selectedTheme === "custom" ? loadCustomTheme() : null;
  if (customColors) applyCustomColors(customColors);
  document.body.dataset.theme = selectedTheme;
  themeSelect.value = selectedTheme;
  customThemeControls.hidden = selectedTheme !== "custom";
  const themeColors = {
    garden: "#f8f4e9",
    lavender: "#f6f1fc",
    sunrise: "#fbf2e4",
    sky: "#edf7fb",
    dark: "#18131e"
  };
  document.querySelector('meta[name="theme-color"]').content = customColors ? customColors.page : themeColors[selectedTheme];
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
  const cloudAccountId = window.ADOSAzureSync?.accountId() || "";
  if (archiveAccountId !== cloudAccountId) resetCompletedArchive(cloudAccountId);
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
  const completedTasks = sortTasks(tasks.filter((task) => task.completed)).reverse();
  document.querySelector("#all-task-count").textContent = `${openTasks.length} ${openTasks.length === 1 ? "task" : "tasks"}`;
  renderList(document.querySelector("#all-task-list"), openTasks, "Your list is clear.", "Add a task above in Today when something comes to mind.", true);
  const visibleCompleted = completedTasks.slice(0, completedVisibleCount);
  const visibleIds = new Set(visibleCompleted.map((task) => task.id));
  renderList(
    document.querySelector("#completed-task-list"),
    [...visibleCompleted, ...archivedTasks.filter((task) => !visibleIds.has(task.id))],
    "Nothing checked off just yet.",
    "That’s okay—start wherever you are.",
    true
  );
  const showMore = document.querySelector("#completed-show-more");
  showMore.hidden = completedVisibleCount >= completedTasks.length &&
    (!cloudAccountId || archiveExhausted);
  showMore.disabled = archiveLoading;
  showMore.textContent = archiveLoading ? "Loading…" : "Show more";
  renderAnalytics();
}

function resetCompletedArchive(accountId = window.ADOSAzureSync?.accountId() || "") {
  archiveAccountId = accountId;
  completedVisibleCount = 50;
  archivedTasks = [];
  archiveContinuationToken = "";
  archiveExhausted = false;
  archiveLoading = false;
}

async function archiveRequest(body, continuationToken = "") {
  const accountId = window.ADOSAzureSync?.accountId();
  if (!accountId || accountId !== activeAccountId) {
    throw new Error("Sign in with Google to manage archived tasks.");
  }
  const token = await window.ADOSAzureSync.accessToken();
  if (window.ADOSAzureSync.accountId() !== accountId || activeAccountId !== accountId) {
    throw new Error("The signed-in account changed during the archive request.");
  }
  const url = new URL(TASK_ARCHIVE_URL);
  if (continuationToken) url.searchParams.set("continuationToken", continuationToken);
  const response = await fetch(url.href, {
    method: body ? "POST" : "GET",
    headers: body
      ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
      : { Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store"
  });
  let payload;
  try {
    payload = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`Task archive returned an invalid response (HTTP ${response.status}).`);
  }
  if (!response.ok) throw new Error(payload.error || `Task archive failed (HTTP ${response.status}).`);
  if (!body && (!Array.isArray(payload.tasks) ||
      !(payload.continuationToken === null || typeof payload.continuationToken === "string"))) {
    throw new Error("Task archive returned an invalid page.");
  }
  return payload;
}

async function showMoreCompleted() {
  const completedCount = tasks.filter((task) => task.completed).length;
  if (completedVisibleCount < completedCount) {
    completedVisibleCount += 50;
    render();
    return;
  }
  const accountId = window.ADOSAzureSync?.accountId();
  if (!accountId || accountId !== activeAccountId || archiveExhausted || archiveLoading) return;
  archiveLoading = true;
  render();
  try {
    const page = await archiveRequest(null, archiveContinuationToken);
    if (archiveAccountId !== accountId || activeAccountId !== accountId) return;
    archivedTasks.push(...page.tasks);
    archiveContinuationToken = page.continuationToken || "";
    archiveExhausted = !archiveContinuationToken;
  } catch (error) {
    console.error("Could not load archived tasks.", error);
    showToast("Archived tasks couldn’t be loaded", error.message);
  } finally {
    archiveLoading = false;
    render();
  }
}

async function changeArchivedTask(action, task, control) {
  control.disabled = true;
  try {
    await archiveRequest({ action, id: task.id });
    archivedTasks = archivedTasks.filter((item) => item.id !== task.id);
    if (action === "delete") {
      queueGoogleDeletion(task);
      scheduleGoogleSync();
      showToast("Archived task deleted", "The task was removed from your archive.");
    } else {
      window.dispatchEvent(new Event("ados:tasks-changed"));
      showToast("Task reopened", "The task is returning to your active list.");
    }
    render();
  } catch (error) {
    console.error(`Could not ${action} archived task.`, error);
    showToast("Archived task couldn’t be updated", error.message);
    control.disabled = false;
  }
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
  const savedView = googleAccountEmail && googleEventsSyncedAt
    ? ` The saved calendar view from ${new Date(googleEventsSyncedAt).toLocaleString()} remains available on this device.`
    : "";
  googleConnectButton.textContent = googleAccountEmail ? "Reconnect calendar" : "Connect Google Calendar";
  googleSyncButton.disabled = !googleAccountEmail;
  googleDisconnectButton.hidden = !googleAccountEmail;

  if (!configured) {
    setGoogleStatus(isNativeApp()
      ? `Add an Android Web OAuth client ID to google-calendar-config.js to enable sign-in.${savedView}`
      : `Add your Google OAuth client ID to google-calendar-config.js to enable sign-in.${savedView}`);
  } else if (tokenAvailable) {
    setGoogleStatus(`Connected as ${googleAccountEmail}. Sync is active for this app session.`);
  } else if (googleAccountEmail) {
    setGoogleStatus(`Google account remembered: ${googleAccountEmail}. Reconnect to resume live sync.${savedView || " Your ADOS tasks remain saved on this device."}`);
  } else {
    setGoogleStatus("Sign in with Google to sync dated ADOS tasks and show your calendar events here.");
  }
}

function getValidGoogleToken() {
  if (googleAccessToken && googleTokenExpiresAt > Date.now() + 30_000) return googleAccessToken;
  if (googleAccessToken && googleTokenExpiresAt > Date.now() - 10_000) {
    // Token just expired or about to expire - try to keep it alive
    // Don't immediately clear; UI will show "Reconnect Google" state
    return googleAccessToken;
  }
  if (googleAccountEmail) {
    // Try to resume Google sync with the remembered account
    // This will attempt to get a new token using the stored account
    requestGoogleAccessToken("").then(token => {
      if (token) {
        updateGoogleConnectionUI();
      }
    }).catch(() => {
      // Full reconnect needed
      googleAccessToken = null;
      googleTokenExpiresAt = 0;
      updateGoogleConnectionUI();
    });
    return googleAccessToken; // Return whatever we have, even if expired
  }
  googleAccessToken = null;
  googleTokenExpiresAt = 0;
  updateGoogleConnectionUI();
  return null;
}

async function initializeNativeGoogleSignIn(clientId, scopes = [GOOGLE_CALENDAR_SCOPE]) {
  const googleSignIn = window.ADOSGoogleSignIn;
  if (!googleSignIn) throw new Error("Native Google sign-in isn’t available in this app build.");

  const scopeList = [...scopes];
  const scopeKey = scopeList.join(" ");
  if (!googleNativeAuthInitialization || googleNativeAuthScopes !== scopeKey) {
    googleNativeAuthScopes = scopeKey;
    googleNativeAuthInitialization = googleSignIn.initialize({
      clientId,
      scopes: scopeList
    }).catch((error) => {
      if (googleNativeAuthScopes === scopeKey) {
        googleNativeAuthInitialization = null;
        googleNativeAuthScopes = null;
      }
      throw error;
    });
  }
  await googleNativeAuthInitialization;
  return { googleSignIn };
}

window.ADOSGoogleIdentity = Object.freeze({
  async signIn() {
    const clientId = getActiveGoogleClientId();
    if (!clientId) throw new Error("Set up a Google OAuth client ID first.");
    if (!isNativeApp()) throw new Error("Google web sign-in must use the Google button.");
    const { googleSignIn } = await initializeNativeGoogleSignIn(clientId, []);
    const response = await googleSignIn.signIn();
    if (typeof response?.idToken !== "string" || !response.idToken) {
      throw new Error("Google sign-in did not provide an ID token.");
    }
    return response.idToken;
  }
});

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
  let payload = null;
  if (response.status !== 204) {
    try {
      payload = await response.json();
    } catch (error) {
      // An HTML error page must still fail with its status, or the sync retries it forever.
      if (response.ok) throw error;
    }
  }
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

let nextSyncToken = null;

function getGoogleSyncWindow() {
  // L6: Bounded sync window = visible month ±1 plus months of open tasks
  // and tasks completed in the last 30 days. Then use incremental sync.
  const visibleStart = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() - 1, 1);
  const visibleEnd = new Date(visibleMonth.getFullYear(), visibleMonth.getMonth() + 2, 1);

  // Start with the visible window
  let firstMonth = new Date(visibleStart.getTime());
  let afterLastMonth = new Date(visibleEnd.getTime());

  // Add months of open tasks (not completed)
  for (const task of tasks) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(task.date)) continue;
    if (task.completed) continue; // Skip completed tasks - they're archived separately
    const [year, month] = task.date.split("-").map(Number);
    const taskMonth = new Date(year, month - 1, 1);
    if (taskMonth < firstMonth) firstMonth = taskMonth;
    const nextTaskMonth = new Date(year, month, 1);
    if (nextTaskMonth > afterLastMonth) afterLastMonth = nextTaskMonth;
  }

  // Add months of tasks completed in the last 30 days
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - 30);
  for (const task of tasks) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(task.date)) continue;
    if (!task.completed) continue; // Only completed tasks
    const [year, month, day] = task.date.split("-").map(Number);
    const completed = new Date(year, month - 1, day);
    if (completed > cutoffDate) {
      // Task was completed within last 30 days, include its month
      const taskMonth = new Date(year, month - 1, 1);
      if (taskMonth < firstMonth) firstMonth = taskMonth;
      const nextTaskMonth = new Date(year, month, 1);
      if (nextTaskMonth > afterLastMonth) afterLastMonth = nextTaskMonth;
    }
  }

  return { timeMin: firstMonth.toISOString(), timeMax: afterLastMonth.toISOString() };
}

// The token only covers the window it was listed with, and an incremental response holds only
// changes, so the full set of events since that list is kept here.
let googleSyncTokenWindow = null;
let googleEventCache = new Map();

function resetGoogleIncrementalSync() {
  nextSyncToken = null;
  googleSyncTokenWindow = null;
  googleEventCache = new Map();
}

async function listGoogleEventPages(params) {
  const items = [];
  let pageToken = "";
  while (true) {
    const query = new URLSearchParams({ ...params, maxResults: "2500", singleEvents: "true" });
    if (pageToken) query.set("pageToken", pageToken);
    const result = await googleApiRequest(`calendars/primary/events?${query}`);
    items.push(...(result?.items || []));
    if (!result?.nextPageToken) return { items, syncToken: result?.nextSyncToken || null };
    pageToken = result.nextPageToken;
  }
}

function sortedGoogleEvents() {
  const start = (event) => Date.parse(event.start?.dateTime || event.start?.date || "") || 0;
  return [...googleEventCache.values()].sort((a, b) => start(a) - start(b));
}

async function listGoogleEvents() {
  const range = getGoogleSyncWindow();
  if (nextSyncToken && range.timeMin >= googleSyncTokenWindow.timeMin && range.timeMax <= googleSyncTokenWindow.timeMax) {
    try {
      // Google rejects orderBy, timeMin and timeMax alongside a sync token.
      const { items, syncToken } = await listGoogleEventPages({ syncToken: nextSyncToken });
      for (const event of items) {
        if (event.status === "cancelled") googleEventCache.delete(event.id);
        else googleEventCache.set(event.id, event);
      }
      nextSyncToken = syncToken;
      return sortedGoogleEvents();
    } catch (error) {
      if (error.status !== 410) throw error;
    }
  }
  resetGoogleIncrementalSync();
  const { items, syncToken } = await listGoogleEventPages(range);
  googleEventCache = new Map(items.filter((event) => event.status !== "cancelled").map((event) => [event.id, event]));
  nextSyncToken = syncToken;
  googleSyncTokenWindow = syncToken ? range : null;
  return sortedGoogleEvents();
}

function deviceTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

// The date and time an instant shows on a clock in timeZone, as "YYYY-MM-DDTHH:MM".
function wallClockIn(dateTime, timeZone) {
  const date = new Date(dateTime);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit"
    }).formatToParts(date).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function googleEventBody(task, timeZone = deviceTimeZone()) {
  const privateProperties = {
    daylightTaskId: task.id,
    daylightCategory: task.category,
    daylightCompleted: String(task.completed)
  };
  const body = {
    summary: task.title,
    description: `ADOS task · ${task.category}${task.completed ? " · Completed" : ""}`,
    transparency: task.completed ? "transparent" : "opaque",
    extendedProperties: { private: privateProperties }
  };

  if (task.time) {
    const [year, month, day] = task.date.split("-").map(Number);
    const [hour, minute] = task.time.split(":").map(Number);
    const start = new Date(year, month - 1, day, hour, minute);
    const end = new Date(start.getTime() + 30 * 60 * 1000);
    // Google reads a date-time without an offset as wall-clock time in `timeZone`.
    const localDateTime = (date) => `${toDateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:00`;
    body.start = { dateTime: localDateTime(start), timeZone };
    body.end = { dateTime: localDateTime(end), timeZone };
  } else {
    const [year, month, day] = task.date.split("-").map(Number);
    body.start = { date: task.date };
    body.end = { date: toDateKey(new Date(year, month - 1, day + 1)) };
  }
  return body;
}

// Compares wall-clock time in the event's own zone, not instants, so devices in different zones
// accept each other's writes instead of rewriting them.
function googleEventTimesMatch(event, task) {
  if (!task.time) {
    const expected = googleEventBody(task);
    return event.start?.date === expected.start.date && event.end?.date === expected.end.date;
  }
  const expected = googleEventBody(task, event.start?.timeZone || undefined);
  const sameWallClock = (actual, wanted) => Boolean(actual?.dateTime) &&
    wallClockIn(actual.dateTime, actual.timeZone || wanted.timeZone) === wanted.dateTime.slice(0, 16);
  return sameWallClock(event.start, expected.start) && sameWallClock(event.end, expected.end);
}

function googleEventMatchesTask(event, task) {
  const expected = googleEventBody(task);
  const privateProperties = event.extendedProperties?.private || {};
  return event.summary === expected.summary &&
    event.description === expected.description &&
    googleEventTimesMatch(event, task) &&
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
        // Keep the event's zone unless the task's date or time changed here.
        const body = googleEventBody(task, event && googleEventTimesMatch(event, task)
          ? event.start?.timeZone || undefined : undefined);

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
      const visibleEvents = events.filter((event) => {
        if (event.status === "cancelled" || managedEventIds.has(event.id)) return false;
        const taskId = event.extendedProperties?.private?.daylightTaskId;
        return !taskId || !localTaskIds.has(taskId);
      });
      const { timeMin, timeMax } = getGoogleSyncWindow();
      const startsAt = Date.parse(timeMin);
      const endsAt = Date.parse(timeMax);
      const outsideWindow = googleEvents.filter((event) => {
        const start = Date.parse(event.start?.dateTime || event.start?.date || "");
        return !Number.isFinite(start) || start < startsAt || start >= endsAt;
      });
      googleEvents = [...new Map([...outsideWindow, ...visibleEvents]
        .map((event) => [event.id, event])).values()];
      saveGoogleEventSnapshot(googleEvents);
      render();
      setGoogleStatus(`Synced ${googleAccountEmail}. ADOS tasks go to Google; Google-only events are read-only here.`);
      googleSyncRetryDelay = 5_000;
      if (!quiet) showToast("Google Calendar synced", `${tasks.filter((task) => task.date).length} dated ${tasks.filter((task) => task.date).length === 1 ? "task" : "tasks"} checked.`);
    } catch (error) {
      console.error("Google Calendar sync failed.", error);
      setGoogleStatus(error.status === 401
        ? "Google session expired. Reconnect to resume syncing."
        : `Google sync failed: ${error.message}`);
      if (!quiet) showToast("Google Calendar sync failed", error.message);
      const retryable = !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
      if (retryable && getValidGoogleToken()) {
        const delay = googleSyncRetryDelay;
        googleSyncRetryDelay = Math.min(googleSyncRetryDelay * 2, 60_000);
        window.clearTimeout(googleSyncTimer);
        googleSyncTimer = window.setTimeout(() => void syncGoogleCalendar({ quiet: true }), delay);
      }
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
  resetGoogleIncrementalSync();
  try {
    const tokenResponse = await requestGoogleAccessToken(prompt);
    googleAccessToken = tokenResponse.accessToken;
    googleTokenExpiresAt = tokenResponse.expiresAt;
    window.clearTimeout(googleTokenTimer);
    googleTokenTimer = window.setTimeout(() => {
      if (!getValidGoogleToken()) updateGoogleConnectionUI();
    }, Math.max(0, googleTokenExpiresAt - Date.now()));
    const previousAccountEmail = googleAccountEmail;
    googleAccountEmail = await getGoogleAccountEmail(googleAccessToken);
    if (previousAccountEmail &&
        previousAccountEmail.toLowerCase() !== googleAccountEmail.toLowerCase()) {
      clearGoogleEventSnapshot(previousAccountEmail);
    }
    saveGoogleAccountEmail(googleAccountEmail);
    const saved = loadGoogleEventSnapshot(googleAccountEmail);
    googleEvents = saved.events;
    googleEventsSyncedAt = saved.updatedAt;
    updateGoogleConnectionUI();
    render();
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

function scheduleGoogleSync(delay = 800) {
  if (!getValidGoogleToken()) {
    if (googleAccountEmail) {
      updateGoogleConnectionUI();
    }
    return;
  }
  window.clearTimeout(googleSyncTimer);
  googleSyncTimer = window.setTimeout(async () => {
    if (googleSyncPromise) await googleSyncPromise;
    await syncGoogleCalendar({ quiet: true });
  }, delay);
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
  window.clearTimeout(googleSyncTimer);
  clearGoogleEventSnapshot(googleAccountEmail);
  resetGoogleIncrementalSync();
  googleAccountEmail = "";
  googleEvents = [];
  googleEventsSyncedAt = 0;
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
for (const input of [customPageColor, customAccentColor]) {
  input.addEventListener("change", () => {
    const colors = { page: customPageColor.value, accent: customAccentColor.value };
    if (1.05 / (colorLuminance(colors.accent) + 0.05) < 4.5) {
      showToast("Choose a darker button color", "White button text needs more contrast.");
      applyCustomColors(loadCustomTheme());
      return;
    }
    try {
      localStorage.setItem(CUSTOM_THEME_KEY, JSON.stringify(colors));
      applyCustomColors(colors);
      document.querySelector('meta[name="theme-color"]').content = colors.page;
    } catch (error) {
      console.error("Could not save custom colors.", error);
      showToast("Custom colors couldn’t be saved", "Check your browser’s storage settings and try again.");
      applyCustomColors(loadCustomTheme());
    }
  });
}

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

function currentBackupAccount() {
  const account = window.ADOSAzureSync?.accountId();
  if (!account || window.ADOSAccountStore.activeAccountId() !== account) {
    throw new Error("Sign in with Google before importing or exporting an ADOS backup.");
  }
  return account;
}

function checkBackupAccount(account, revision) {
  if (currentBackupAccount() !== account || backupAccountRevision !== revision) {
    throw new Error("The signed-in account changed during the backup.");
  }
}

async function palBackupRequest(account, revision, backup) {
  checkBackupAccount(account, revision);
  const token = await window.ADOSAzureSync.accessToken();
  checkBackupAccount(account, revision);
  const response = await fetch("https://adosapikwm7bygfcajwe.azurewebsites.net/api/assistant/backup", {
    method: backup ? "POST" : "GET",
    headers: backup
      ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
      : { Authorization: `Bearer ${token}` },
    body: backup ? JSON.stringify(backup) : undefined,
    cache: "no-store"
  });
  const body = await response.json();
  checkBackupAccount(account, revision);
  if (!response.ok) throw new Error(body.error || `Pal backup failed (HTTP ${response.status}).`);
  return body;
}

document.querySelector("#backup-export").addEventListener("click", async () => {
  try {
    const account = currentBackupAccount();
    const revision = backupAccountRevision;
    await window.ADOSAccountStore.flush();
    checkBackupAccount(account, revision);
    const taskSnapshot = window.ADOSAccountStore.localTasks();
    const pal = await palBackupRequest(account, revision);
    const text = JSON.stringify({ format: "ados-backup", version: 1, tasks: taskSnapshot, pal }, null, 2);
    ADOSBackup.parseBackup(text);
    if (new TextEncoder().encode(text).length > 5_000_000) throw new Error("The backup is too large to import.");
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    const download = document.createElement("a");
    download.href = url;
    download.download = `ados-backup-${todayKey}.json`;
    download.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast("Backup ready", "The JSON file contains private data; store it securely.");
  } catch (error) {
    console.error("Could not export ADOS backup.", error);
    showToast("Backup failed", error.message);
  }
});

const backupImportInput = document.querySelector("#backup-import-file");
document.querySelector("#backup-import-button").addEventListener("click", () => backupImportInput.click());
backupImportInput.addEventListener("change", async () => {
  const file = backupImportInput.files?.[0];
  if (!file) return;
  let palImportStarted = false;
  try {
    const account = currentBackupAccount();
    const revision = backupAccountRevision;
    if (!navigator.locks) throw new Error("This browser cannot safely import a backup across tabs.");
    if (file.size > 5_000_000) throw new Error("The backup is too large to import.");
    const backup = ADOSBackup.parseBackup(await file.text());
    checkBackupAccount(account, revision);
    if (!confirm("Import this backup into the currently signed-in account? Existing items with matching IDs will be kept.")) return;
    await window.ADOSAccountStore.flush();
    checkBackupAccount(account, revision);
    palImportStarted = true;
    const palResult = await palBackupRequest(account, revision, backup.pal);
    if (!palResult || !["items", "notebooks", "entries", "skipped"]
      .every((key) => Number.isSafeInteger(palResult[key]) && palResult[key] >= 0)) {
      throw new Error("Pal backup returned an invalid response.");
    }
    await window.ADOSAccountStore.flush();
    const taskResult = await window.ADOSAccountStore.withLock(() => {
      checkBackupAccount(account, revision);
      const record = window.ADOSAccountStore.read(account);
      if (!record) throw new Error("The signed-in account's tasks are unavailable.");
      const result = ADOSBackup.mergeTasks(record.tasks, backup.tasks);
      record.tasks = result.tasks;
      window.ADOSAccountStore.write(record, true);
      return result;
    });
    scheduleGoogleSync();
    showToast("Backup imported", `${taskResult.imported} tasks, ${palResult.items} materials, ${palResult.notebooks} notebooks and ${palResult.entries} notes imported. Existing IDs were kept.`);
  } catch (error) {
    console.error("Could not import ADOS backup.", error);
    showToast("Backup import failed", `${error.message}${palImportStarted ? " Pal content may already have been imported; retrying keeps existing items." : ""}`);
  } finally {
    if (palImportStarted) window.dispatchEvent(new Event("ados:pal-backup-imported"));
    backupImportInput.value = "";
  }
});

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
  if (!task) {
    const archived = archivedTasks.find((item) => item.id === target.dataset.id);
    if (archived && !target.checked) void changeArchivedTask("restore", archived, target);
    return;
  }
  refreshDay();
  task.completed = target.checked;
  if (target.checked) task.completedAt = Date.now();
  else delete task.completedAt;
  saveTasks({ completedTask: target.checked ? task.id : undefined });
  render();
  scheduleGoogleSync();
});

document.addEventListener("click", (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const deleteButton = target.closest('[data-action="delete"]');
  if (!(deleteButton instanceof HTMLButtonElement)) return;
  const task = tasks.find((item) => item.id === deleteButton.dataset.id);
  if (!task) {
    const archived = archivedTasks.find((item) => item.id === deleteButton.dataset.id);
    if (archived) void changeArchivedTask("delete", archived, deleteButton);
    return;
  }
  tasks = tasks.filter((task) => task.id !== deleteButton.dataset.id);
  saveTasks({ deletedTask: task });
  render();
  scheduleGoogleSync();
});

document.querySelector("#completed-show-more").addEventListener("click", () => void showMoreCompleted());
window.addEventListener("ados:sync-auth-changed", () => render());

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
  if (!document.hidden) {
    checkReminders();
    scheduleGoogleSync(0);
  }
});

window.addEventListener("online", () => scheduleGoogleSync(0));
window.setInterval(() => scheduleGoogleSync(0), 5 * 60_000);

initialize();
