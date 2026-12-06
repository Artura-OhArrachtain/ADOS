"use strict";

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

