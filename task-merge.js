"use strict";

function mergeTaskChanges(before, after, latest) {
  const previous = new Map(before.map((task) => [task.id, task]));
  const desired = new Map(after.map((task) => [task.id, task]));
  const merged = new Map(latest.map((task) => [task.id, structuredClone(task)]));
  let conflicts = 0;
  const equal = (a, b) => {
    if (Object.is(a, b)) return true;
    if (Array.isArray(a) || Array.isArray(b)) {
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
        a.every((value, index) => equal(value, b[index]));
    }
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length &&
      keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
  };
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

