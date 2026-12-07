const KIND = "ados-task-reminder";

function notificationId(taskId) {
  let hash = 2166136261;
  for (let index = 0; index < taskId.length; index += 1) {
    hash = Math.imul(hash ^ taskId.charCodeAt(index), 16777619);
  }
  return (hash >>> 1) || 1;
}

export async function scheduleLocalReminders(plugin, tasks, now = Date.now()) {
  const { notifications: existing } = await plugin.getPending();
  const occupied = new Set(existing.filter((item) => item.extra?.kind !== KIND).map((item) => item.id));
  const desired = [];
  for (const task of [...tasks].sort((a, b) => a.id.localeCompare(b.id))) {
    if (task.completed || !task.dueAt) continue;
    const due = new Date(task.dueAt);
    if (!Number.isFinite(due.getTime()) || due.getTime() <= now) continue;
    let id = notificationId(task.id);
    while (occupied.has(id)) id = id === 2147483647 ? 1 : id + 1;
    occupied.add(id);
    desired.push({
      id,
      title: "ADOS reminder",
      body: task.title,
      largeIcon: "ados_notification",
      schedule: { at: due, allowWhileIdle: true },
      extra: { kind: KIND, taskId: task.id }
    });
  }
  if (desired.length) await plugin.schedule({ notifications: desired });
  const wanted = new Set(desired.map((item) => item.id));
  const stale = existing.filter((item) => item.extra?.kind === KIND && !wanted.has(item.id));
  if (stale.length) await plugin.cancel({ notifications: stale.map(({ id }) => ({ id })) });
  return desired.length;
}
