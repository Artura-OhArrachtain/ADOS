export interface Task {
  id: string;
  title: string;
  date: string;
  time: string;
  category: string;
  completed: boolean;
  createdAt: number;
  completedAt?: number;
  externalUid?: string;
  googleEventId?: string;
  googleAccountEmail?: string;
  repeatUntil?: string; // Task repeats until this date (inclusive), format: YYYY-MM-DD
  repeatType?: "daily" | "weekly" | "monthly"; // Repeat frequency
}

export interface Backup {
  format: "ados-backup";
  version: 1;
  tasks: Task[];
  pal: { items: unknown[]; notebooks: unknown[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isTask(value: unknown): value is Task {
  if (!isRecord(value)) return false;
  const allowed = ["id", "title", "date", "time", "category", "completed", "createdAt",
    "completedAt", "externalUid", "googleEventId", "googleAccountEmail", "repeatUntil", "repeatType"];
  if (Object.keys(value).some((key) => !allowed.includes(key)) ||
      typeof value.id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value.id) ||
      typeof value.title !== "string" || !value.title.trim() || value.title.length > 120 ||
      typeof value.date !== "string" ||
      typeof value.time !== "string" || !/^(?:|(?:[01]\d|2[0-3]):[0-5]\d)$/.test(value.time) ||
      typeof value.category !== "string" || !["Personal", "Work", "Home", "Health"].includes(value.category) ||
      typeof value.completed !== "boolean" ||
      typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt) || value.createdAt < 0) return false;
  if (Object.hasOwn(value, "completedAt") &&
      (typeof value.completedAt !== "number" || !Number.isSafeInteger(value.completedAt) || value.completedAt < 0)) return false;
  if (value.date && !isDateKey(value.date)) return false;
  if (Object.hasOwn(value, "repeatUntil") && !isDateKey(value.repeatUntil)) return false;
  if (Object.hasOwn(value, "repeatType") &&
      (typeof value.repeatType !== "string" || !["daily", "weekly", "monthly"].includes(value.repeatType))) return false;
  for (const key of ["externalUid", "googleEventId", "googleAccountEmail"]) {
    if (Object.hasOwn(value, key) && (typeof value[key] !== "string" || value[key].length > 1024)) return false;
  }
  return true;
}

export function parseBackup(text: string): Backup {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The backup is not valid JSON.");
  }
  if (!isRecord(value) || Object.keys(value).some((key) => !["format", "version", "tasks", "pal"].includes(key)) ||
      value.format !== "ados-backup" || value.version !== 1 || !Array.isArray(value.tasks) ||
      !isRecord(value.pal) || Object.keys(value.pal).some((key) => !["items", "notebooks"].includes(key)) ||
      !Array.isArray(value.pal.items) || !Array.isArray(value.pal.notebooks)) {
    throw new Error("This is not a supported ADOS backup.");
  }
  const ids = new Set<string>();
  const tasks: Task[] = [];
  for (const task of value.tasks) {
    if (!isTask(task) || ids.has(task.id)) throw new Error("The backup contains invalid or duplicate tasks.");
    ids.add(task.id);
    tasks.push(task);
  }
  return { format: "ados-backup", version: 1, tasks, pal: { items: value.pal.items, notebooks: value.pal.notebooks } };
}

export function mergeTasks(existing: Task[], incoming: Task[]): { tasks: Task[]; imported: number; skipped: number } {
  const ids = new Set(existing.map((task) => task.id));
  const additions = incoming.filter((task) => !ids.has(task.id));
  return { tasks: [...existing, ...additions], imported: additions.length, skipped: incoming.length - additions.length };
}
