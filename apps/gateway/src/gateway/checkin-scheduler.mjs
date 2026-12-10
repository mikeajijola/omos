import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";

export const DEFAULT_ACTOR_ID = "local-owner";

export const DEFAULT_PERSONAL_QUIET_HOURS = Object.freeze({
  enabled: true,
  start: "22:00",
  end: "07:30",
});

export const DEFAULT_COMPANY_WORK_HOURS = Object.freeze({
  enabled: true,
  days: Object.freeze([1, 2, 3, 4, 5]), // Mon-Fri (0=Sun..6=Sat)
  start: "09:00",
  end: "18:00",
});

// Exponential backoff steps for autonomous "just happens" check-ins:
// 20 min -> 2 hours -> next morning 09:00 (and repeats next morning 09:00 thereafter).
export const DEFAULT_AUTO_BACKOFF_STEPS = Object.freeze([
  { kind: "minutes", minutes: 20 },
  { kind: "minutes", minutes: 120 },
  { kind: "next_morning", hour: 9, minute: 0 },
]);

export const SCHEDULE_CHECKIN_TOOL_SPEC = Object.freeze({
  name: "schedule_checkin",
  description:
    "Create, move, update, snooze, pause, resume, mute, cancel, or list local-first proactive check-ins ('Get Back to Me'). Every check-in is created privately in scope='local' by default; nothing ever auto-promotes to the company fleet.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["action"],
    properties: {
      action: {
        type: "string",
        enum: [
          "create",
          "move",
          "update",
          "snooze",
          "pause",
          "resume",
          "mute",
          "cancel",
          "list",
        ],
        description: "Check-in operation to perform.",
      },
      id: {
        type: "string",
        description: "Check-in ID (required for move/update/snooze/pause/resume/mute/cancel).",
      },
      title: {
        type: "string",
        description: "Short human-readable title for the check-in.",
      },
      message: {
        type: "string",
        description: "Concise follow-up prompt or status context.",
      },
      topic: {
        type: "string",
        description: "Optional topic tag (used for one-tap mute_topic).",
      },
      at: {
        type: "string",
        description: "ISO-8601 timestamp with timezone for one-shot or first run.",
      },
      inMinutes: {
        type: "number",
        description: "Schedule N minutes from now.",
      },
      cadence: {
        type: "string",
        enum: ["once", "daily", "weekdays", "weekly", "interval", "cron"],
        description: "Recurrence cadence (defaults to 'once').",
      },
      time: {
        type: "string",
        description: "Local wall-clock time HH:MM for daily/weekdays/weekly cadences.",
      },
      dayOfWeek: {
        type: "integer",
        minimum: 0,
        maximum: 6,
        description: "Day of week (0=Sun..6=Sat) for weekly cadence.",
      },
      intervalMinutes: {
        type: "number",
        minimum: 1,
        description: "Interval in minutes for cadence='interval'.",
      },
      cron: {
        type: "string",
        description: "5-field cron expression (min hour dom month dow) for cadence='cron'.",
      },
      taskId: {
        type: "string",
        description: "Optional linked work contract / task ID.",
      },
      conversationId: {
        type: "string",
        description: "Optional linked conversation ID.",
      },
      urgent: {
        type: "boolean",
        description:
          "True for urgent human blockers (2FA, CAPTCHA, approval) that must break through quiet/work hours.",
      },
      onlyIfChanged: {
        type: "boolean",
        description: "When true, stay silent if state hash has not changed since last delivery.",
      },
      channel: {
        type: "string",
        enum: ["telegram", "whatsapp", "slack", "web"],
        description: "Preferred delivery channel.",
      },
      snoozePreset: {
        type: "string",
        enum: ["2h", "tomorrow_9am", "custom"],
        description: "Preset for action='snooze'.",
      },
    },
  },
});

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};
const CRON_MONTH_NAMES = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};
const CRON_DOW_NAMES = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

function makeError(message, status = 400, code = "CheckinError") {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function resolveTimezone(tz) {
  const candidate =
    typeof tz === "string" && tz.trim()
      ? tz.trim()
      : Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(0);
    return candidate;
  } catch {
    return "UTC";
  }
}

function getFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: resolveTimezone(timeZone),
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getZonedParts(ms, timeZone = "UTC") {
  const fmt = getFormatter(timeZone);
  const parts = fmt.formatToParts(new Date(ms));
  const out = {};
  for (const p of parts) {
    if (p.type !== "literal") out[p.type] = p.value;
  }
  const rawHour = Number(out.hour);
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    weekday: WEEKDAY_MAP[out.weekday] ?? 0,
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(out.minute),
  };
}

// Convert a wall-clock local date/time in `timeZone` to epoch ms.
export function zonedWallTimeToMs({ year, month, day, hour, minute }, timeZone = "UTC") {
  const tz = resolveTimezone(timeZone);
  // Initial guess treating wall clock as UTC.
  let guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  // Two-pass refinement handles arbitrary offsets and DST transitions accurately.
  for (let i = 0; i < 3; i++) {
    const actual = getZonedParts(guess, tz);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
      0,
    );
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseHHMM(value, fallback = null) {
  if (typeof value !== "string") return fallback;
  const m = HHMM_RE.exec(value.trim());
  if (!m) return fallback;
  return {
    raw: `${m[1]}:${m[2]}`,
    hour: Number(m[1]),
    minute: Number(m[2]),
    totalMinutes: Number(m[1]) * 60 + Number(m[2]),
  };
}

function hashState(payload) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(payload ?? ""))
    .digest("hex")
    .slice(0, 16);
}

// ---------- 5-field Cron Parser ----------

function parseCronField(field, min, max, nameMap = null, wrapSevenToZero = false) {
  const raw = String(field || "").trim().toUpperCase();
  if (!raw) throw makeError("Empty cron field", 400, "InvalidCron");
  const values = new Set();

  const parseAtom = (token) => {
    if (nameMap && Object.hasOwn(nameMap, token)) return nameMap[token];
    if (!/^\d+$/.test(token)) {
      throw makeError(`Invalid cron value "${token}"`, 400, "InvalidCron");
    }
    let num = Number(token);
    if (wrapSevenToZero && num === 7) num = 0;
    if (num < min || num > max) {
      throw makeError(
        `Cron value ${num} out of range [${min}, ${max}]`,
        400,
        "InvalidCron",
      );
    }
    return num;
  };

  for (const segment of raw.split(",")) {
    const [rangePart, stepPart, extra] = segment.split("/");
    if (extra !== undefined) {
      throw makeError(`Invalid cron segment "${segment}"`, 400, "InvalidCron");
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) <= 0) {
        throw makeError(`Invalid cron step "${stepPart}"`, 400, "InvalidCron");
      }
      step = Number(stepPart);
    }

    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(wrapSevenToZero && v === 7 ? 0 : v);
      }
      continue;
    }

    if (rangePart.includes("-")) {
      const [startStr, endStr, extraDash] = rangePart.split("-");
      if (extraDash !== undefined) {
        throw makeError(`Invalid cron range "${rangePart}"`, 400, "InvalidCron");
      }
      const start = parseAtom(startStr);
      let end = parseAtom(endStr);
      if (wrapSevenToZero && endStr === "7") end = 7;
      if (start > end) {
        throw makeError(`Cron range start > end in "${rangePart}"`, 400, "InvalidCron");
      }
      for (let v = start; v <= end; v += step) {
        values.add(wrapSevenToZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const single = parseAtom(rangePart);
    if (stepPart !== undefined) {
      for (let v = single; v <= max; v += step) {
        values.add(wrapSevenToZero && v === 7 ? 0 : v);
      }
    } else {
      values.add(single);
    }
  }

  if (values.size === 0) {
    throw makeError(`Cron field "${field}" matched no values`, 400, "InvalidCron");
  }
  return values;
}

export function parseCronExpression(expr) {
  if (typeof expr !== "string" || !expr.trim()) {
    throw makeError("Cron expression is required", 400, "InvalidCron");
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw makeError(
      "Cron expression must have 5 fields (minute hour day-of-month month day-of-week)",
      400,
      "InvalidCron",
    );
  }
  const [minF, hourF, domF, monthF, dowF] = fields;
  return {
    expression: fields.join(" "),
    minutes: parseCronField(minF, 0, 59),
    hours: parseCronField(hourF, 0, 23),
    doms: parseCronField(domF, 1, 31),
    months: parseCronField(monthF, 1, 12, CRON_MONTH_NAMES),
    dows: parseCronField(dowF, 0, 7, CRON_DOW_NAMES, true),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
}

function cronMatchesParts(parsed, parts) {
  if (!parsed.months.has(parts.month)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.minutes.has(parts.minute)) return false;
  const domMatch = parsed.doms.has(parts.day);
  const dowMatch = parsed.dows.has(parts.weekday);
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return dowMatch;
  if (parsed.dowWildcard) return domMatch;
  // Standard Vixie cron: if both DOM and DOW are restricted, either match fires.
  return domMatch || dowMatch;
}

export function nextCronRunMs(expr, afterMs, timeZone = "UTC") {
  const parsed = typeof expr === "string" ? parseCronExpression(expr) : expr;
  const tz = resolveTimezone(timeZone);
  // Start at the next whole minute strictly after afterMs.
  let cursor = Math.floor(afterMs / 60000) * 60000 + 60000;
  // Search up to 366 days ahead (using day/hour skipping for speed).
  const limit = cursor + 366 * 24 * 60 * 60 * 1000;
  while (cursor <= limit) {
    const parts = getZonedParts(cursor, tz);
    if (!parsed.months.has(parts.month)) {
      const nextMonth = parts.month === 12 ? 1 : parts.month + 1;
      const nextYear = parts.month === 12 ? parts.year + 1 : parts.year;
      cursor = zonedWallTimeToMs(
        { year: nextYear, month: nextMonth, day: 1, hour: 0, minute: 0 },
        tz,
      );
      continue;
    }
    const dayMatches =
      (parsed.domWildcard && parsed.dowWildcard) ||
      (parsed.domWildcard ? parsed.dows.has(parts.weekday) : false) ||
      (parsed.dowWildcard ? parsed.doms.has(parts.day) : false) ||
      (!parsed.domWildcard &&
        !parsed.dowWildcard &&
        (parsed.doms.has(parts.day) || parsed.dows.has(parts.weekday)));
    if (!dayMatches) {
      const nextDayDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
      cursor = zonedWallTimeToMs(
        {
          year: nextDayDate.getUTCFullYear(),
          month: nextDayDate.getUTCMonth() + 1,
          day: nextDayDate.getUTCDate(),
          hour: 0,
          minute: 0,
        },
        tz,
      );
      continue;
    }
    if (!parsed.hours.has(parts.hour)) {
      // Jump to start of next hour.
      const nextHourMs = cursor + (60 - parts.minute) * 60000;
      cursor = nextHourMs;
      continue;
    }
    if (cronMatchesParts(parsed, parts)) {
      return cursor;
    }
    cursor += 60000;
  }
  return null;
}

// ---------- Window / Quiet Hours / Work Hours Gate ----------

function isInQuietHours(parts, quietHours) {
  if (!quietHours || quietHours.enabled === false) return false;
  const start = parseHHMM(quietHours.start);
  const end = parseHHMM(quietHours.end);
  if (!start || !end || start.totalMinutes === end.totalMinutes) return false;
  const cur = parts.hour * 60 + parts.minute;
  if (start.totalMinutes < end.totalMinutes) {
    return cur >= start.totalMinutes && cur < end.totalMinutes;
  }
  // Overnight quiet window (e.g., 22:00 - 07:30)
  return cur >= start.totalMinutes || cur < end.totalMinutes;
}

function nextQuietHoursEndMs(nowMs, quietHours, timeZone) {
  const tz = resolveTimezone(timeZone);
  const end = parseHHMM(quietHours?.end) || { hour: 7, minute: 30, totalMinutes: 450 };
  const parts = getZonedParts(nowMs, tz);
  const cur = parts.hour * 60 + parts.minute;
  let targetYear = parts.year;
  let targetMonth = parts.month;
  let targetDay = parts.day;
  if (cur >= end.totalMinutes) {
    const nextDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
    targetYear = nextDate.getUTCFullYear();
    targetMonth = nextDate.getUTCMonth() + 1;
    targetDay = nextDate.getUTCDate();
  }
  return zonedWallTimeToMs(
    {
      year: targetYear,
      month: targetMonth,
      day: targetDay,
      hour: end.hour,
      minute: end.minute,
    },
    tz,
  );
}

function isInCompanyWorkHours(parts, workHours) {
  if (!workHours || workHours.enabled === false) return true;
  const days = Array.isArray(workHours.days) && workHours.days.length
    ? workHours.days
    : DEFAULT_COMPANY_WORK_HOURS.days;
  if (!days.includes(parts.weekday)) return false;
  const start = parseHHMM(workHours.start) || { totalMinutes: 9 * 60 };
  const end = parseHHMM(workHours.end) || { totalMinutes: 18 * 60 };
  const cur = parts.hour * 60 + parts.minute;
  return cur >= start.totalMinutes && cur < end.totalMinutes;
}

function nextCompanyWorkWindowMs(nowMs, workHours, timeZone) {
  const tz = resolveTimezone(timeZone);
  const days = Array.isArray(workHours?.days) && workHours.days.length
    ? workHours.days
    : DEFAULT_COMPANY_WORK_HOURS.days;
  const start = parseHHMM(workHours?.start) || { hour: 9, minute: 0, totalMinutes: 540 };
  const parts = getZonedParts(nowMs, tz);
  const cur = parts.hour * 60 + parts.minute;

  for (let offset = 0; offset <= 8; offset++) {
    const candidate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset));
    const y = candidate.getUTCFullYear();
    const m = candidate.getUTCMonth() + 1;
    const d = candidate.getUTCDate();
    const openMs = zonedWallTimeToMs(
      { year: y, month: m, day: d, hour: start.hour, minute: start.minute },
      tz,
    );
    const openParts = getZonedParts(openMs, tz);
    if (!days.includes(openParts.weekday)) continue;
    if (offset === 0 && cur >= start.totalMinutes) continue;
    if (openMs > nowMs) return openMs;
  }
  return nowMs + 60 * 60 * 1000;
}

export function nextMorningAtMs(nowMs, hour = 9, minute = 0, timeZone = "UTC") {
  const tz = resolveTimezone(timeZone);
  const parts = getZonedParts(nowMs, tz);
  const nextDate = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + 1));
  return zonedWallTimeToMs(
    {
      year: nextDate.getUTCFullYear(),
      month: nextDate.getUTCMonth() + 1,
      day: nextDate.getUTCDate(),
      hour,
      minute,
    },
    tz,
  );
}

export function normalizePreferences(raw = {}, fallbackTimezone = null) {
  const timezone = resolveTimezone(raw?.timezone || fallbackTimezone);
  const pq = raw?.personalQuietHours || {};
  const startQ = parseHHMM(pq.start)?.raw || DEFAULT_PERSONAL_QUIET_HOURS.start;
  const endQ = parseHHMM(pq.end)?.raw || DEFAULT_PERSONAL_QUIET_HOURS.end;

  const cw = raw?.companyWorkHours || {};
  const startW = parseHHMM(cw.start)?.raw || DEFAULT_COMPANY_WORK_HOURS.start;
  const endW = parseHHMM(cw.end)?.raw || DEFAULT_COMPANY_WORK_HOURS.end;
  const daysW = Array.isArray(cw.days)
    ? [...new Set(cw.days.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort(
        (a, b) => a - b,
      )
    : [...DEFAULT_COMPANY_WORK_HOURS.days];

  const VALID_CHECKIN_CHANNELS = new Set(["web", "telegram", "whatsapp", "slack"]);
  const defaultChannel = VALID_CHECKIN_CHANNELS.has(raw?.defaultChannel)
    ? raw.defaultChannel
    : "telegram";

  const mutedTopics = Array.isArray(raw?.mutedTopics)
    ? [...new Set(raw.mutedTopics.map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
    : [];

  return {
    timezone,
    defaultChannel,
    autoCheckinsEnabled:
      typeof raw?.autoCheckinsEnabled === "boolean" ? raw.autoCheckinsEnabled : true,
    personalQuietHours: {
      enabled:
        typeof pq.enabled === "boolean"
          ? pq.enabled
          : DEFAULT_PERSONAL_QUIET_HOURS.enabled,
      start: startQ,
      end: endQ,
    },
    companyWorkHours: {
      enabled:
        typeof cw.enabled === "boolean"
          ? cw.enabled
          : DEFAULT_COMPANY_WORK_HOURS.enabled,
      days: daysW.length ? daysW : [...DEFAULT_COMPANY_WORK_HOURS.days],
      start: startW,
      end: endW,
    },
    mutedTopics,
    ...(typeof raw?.updatedAt === "string" && raw.updatedAt
      ? { updatedAt: raw.updatedAt }
      : {}),
  };
}

export function evaluateDeliveryGate({ checkin, prefs, nowMs = Date.now() }) {
  if (!checkin) return { allow: false, reason: "missing_checkin" };
  if (checkin.status !== "active") {
    return { allow: false, reason: `status_${checkin.status}` };
  }
  const normalizedPrefs = normalizePreferences(prefs);
  const topicNorm = checkin.topic ? String(checkin.topic).trim().toLowerCase() : "";
  if (topicNorm && normalizedPrefs.mutedTopics.includes(topicNorm) && !checkin.urgent) {
    return { allow: false, reason: "topic_muted" };
  }

  // Worth-Interrupting Gate: nothing changed since last check-in -> STAY SILENT.
  const requireChange =
    checkin.onlyIfChanged === true || checkin.source === "auto";
  if (
    requireChange &&
    !checkin.urgent &&
    checkin.lastDeliveredStateHash &&
    checkin.latestStateHash &&
    checkin.latestStateHash === checkin.lastDeliveredStateHash
  ) {
    return { allow: false, reason: "no_change" };
  }

  // Urgent blockers (2FA, CAPTCHA, human approval) break through quiet/work hours immediately!
  if (checkin.urgent === true) {
    return { allow: true, reason: "urgent_breakthrough" };
  }

  const tz = resolveTimezone(checkin.timezone || normalizedPrefs.timezone);
  const parts = getZonedParts(nowMs, tz);

  if (checkin.scope === "company") {
    const workHours = checkin.companyWorkHours || normalizedPrefs.companyWorkHours;
    if (!isInCompanyWorkHours(parts, workHours)) {
      return {
        allow: false,
        reason: "outside_work_hours",
        deferUntilMs: nextCompanyWorkWindowMs(nowMs, workHours, tz),
      };
    }
    return { allow: true, reason: "ok" };
  }

  // Default local scope respects personal quiet hours.
  if (isInQuietHours(parts, normalizedPrefs.personalQuietHours)) {
    return {
      allow: false,
      reason: "quiet_hours",
      deferUntilMs: nextQuietHoursEndMs(nowMs, normalizedPrefs.personalQuietHours, tz),
    };
  }
  return { allow: true, reason: "ok" };
}

function computeNextRecurrenceMs(checkin, afterMs, timeZone) {
  const tz = resolveTimezone(checkin.timezone || timeZone);
  const cadence = checkin.cadence || "once";
  if (cadence === "once") return null;

  if (cadence === "interval") {
    const mins = Number(checkin.intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1) return null;
    return afterMs + Math.round(mins * 60000);
  }

  if (cadence === "cron") {
    if (!checkin.cron) return null;
    return nextCronRunMs(checkin.cron, afterMs, tz);
  }

  if (cadence === "daily") {
    const t = parseHHMM(checkin.time) || { hour: 9, minute: 0 };
    return nextCronRunMs(`${t.minute} ${t.hour} * * *`, afterMs, tz);
  }

  if (cadence === "weekdays") {
    const t = parseHHMM(checkin.time) || { hour: 9, minute: 0 };
    return nextCronRunMs(`${t.minute} ${t.hour} * * 1-5`, afterMs, tz);
  }

  if (cadence === "weekly") {
    const t = parseHHMM(checkin.time) || { hour: 9, minute: 0 };
    const dow =
      Number.isInteger(checkin.dayOfWeek) && checkin.dayOfWeek >= 0 && checkin.dayOfWeek <= 6
        ? checkin.dayOfWeek
        : getZonedParts(afterMs, tz).weekday;
    return nextCronRunMs(`${t.minute} ${t.hour} * * ${dow}`, afterMs, tz);
  }

  return null;
}

function computeBackoffNextMs(stepIndex, nowMs, timeZone) {
  const idx = Math.min(
    Math.max(0, Number(stepIndex) || 0),
    DEFAULT_AUTO_BACKOFF_STEPS.length - 1,
  );
  const step = DEFAULT_AUTO_BACKOFF_STEPS[idx];
  if (step.kind === "minutes") {
    return nowMs + step.minutes * 60000;
  }
  return nextMorningAtMs(nowMs, step.hour, step.minute, timeZone);
}

function formatDigestMessage(items) {
  if (items.length === 1) {
    const item = items[0];
    const prefix = item.urgent ? "[Urgent] " : "";
    const detail =
      item.summary && item.summary !== item.title ? `\n${item.summary}` : "";
    return `${prefix}${item.title}${detail}`;
  }
  const lines = items.map((item) => {
    const tag = item.urgent ? "[Urgent] " : item.source === "auto" ? "[Auto] " : "";
    const detail =
      item.summary && item.summary !== item.title ? `: ${item.summary}` : "";
    return `• ${tag}${item.title}${detail}`;
  });
  return `${items.length} updates ready:\n${lines.join("\n")}`;
}

function cloneRecord(value) {
  return value ? JSON.parse(JSON.stringify(value)) : value;
}

// ---------- CheckinScheduler ----------

export class CheckinScheduler extends EventEmitter {
  constructor({
    stateDir,
    now = () => Date.now(),
    defaultTimezone = null,
    tickIntervalMs = 15_000,
    persistDebounceMs = 50,
  } = {}) {
    super();
    this.stateDir = stateDir || null;
    this.filePath = stateDir ? path.join(stateDir, "checkins.json") : null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.defaultTimezone = resolveTimezone(defaultTimezone);
    this.tickIntervalMs = tickIntervalMs;
    this._persistDebounceMs =
      Number.isFinite(persistDebounceMs) && persistDebounceMs >= 0
        ? persistDebounceMs
        : 50;
    this._persistDirty = false;
    this._persistTimer = null;
    this._persistInFlight = null;
    this._persistWindowStart = 0;
    this._persistSyncWritesInWindow = 0;
    this._timer = null;
    this._store = this._loadStore();
  }

  _emptyStore() {
    return {
      version: 1,
      checkins: {},
      preferences: {},
      deliveries: {},
      companyMetrics: {
        deliveredCount: 0,
        ackedCount: 0,
        heldOutsideWorkHoursCount: 0,
        urgentBreakthroughCount: 0,
        suppressedNoChangeCount: 0,
        latencyTotalMs: 0,
        latencySamples: 0,
      },
    };
  }

  _loadStore() {
    if (!this.filePath) return this._emptyStore();
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      const base = this._emptyStore();
      return {
        version: 1,
        checkins:
          parsed?.checkins && typeof parsed.checkins === "object"
            ? parsed.checkins
            : {},
        preferences:
          parsed?.preferences && typeof parsed.preferences === "object"
            ? parsed.preferences
            : {},
        deliveries:
          parsed?.deliveries && typeof parsed.deliveries === "object"
            ? parsed.deliveries
            : {},
        companyMetrics: {
          ...base.companyMetrics,
          ...(parsed?.companyMetrics && typeof parsed.companyMetrics === "object"
            ? parsed.companyMetrics
            : {}),
        },
      };
    } catch {
      return this._emptyStore();
    }
  }

  _writeStoreSync({ compact = false } = {}) {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
    const serialized = compact
      ? JSON.stringify(this._store)
      : JSON.stringify(this._store, null, 2);
    fs.writeFileSync(tmp, serialized, "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  async _flushPersistAsync() {
    if (!this._persistDirty || !this.filePath) return;
    if (this._persistInFlight) return this._persistInFlight;
    this._persistDirty = false;
    const serialized = JSON.stringify(this._store);
    const run = (async () => {
      await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
      await fsp.writeFile(tmp, serialized, "utf8");
      await fsp.rename(tmp, this.filePath);
    })()
      .catch(() => {
        this._persistDirty = true;
      })
      .finally(() => {
        if (this._persistInFlight === run) this._persistInFlight = null;
        if (this._persistDirty && !this._persistTimer) {
          this._persistTimer = setTimeout(() => {
            this._persistTimer = null;
            void this._flushPersistAsync();
          }, this._persistDebounceMs);
          this._persistTimer.unref?.();
        }
      });
    this._persistInFlight = run;
    return run;
  }

  _persist({ immediate = false } = {}) {
    if (!this.filePath) return;
    const itemCount =
      Object.keys(this._store.checkins).length +
      Object.keys(this._store.deliveries).length;
    if (immediate) {
      if (this._persistTimer) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      this._persistDirty = false;
      this._writeStoreSync({ compact: itemCount >= 25 });
      return;
    }
    const now = Date.now();
    if (now - this._persistWindowStart >= Math.max(this._persistDebounceMs, 50)) {
      this._persistWindowStart = now;
      this._persistSyncWritesInWindow = 0;
    }
    if (
      !this._persistTimer &&
      !this._persistInFlight &&
      this._persistSyncWritesInWindow < 6 &&
      itemCount < 25
    ) {
      this._persistDirty = false;
      this._persistSyncWritesInWindow += 1;
      this._writeStoreSync({ compact: false });
      return;
    }
    this._persistDirty = true;
    if (!this._persistTimer) {
      this._persistTimer = setTimeout(() => {
        this._persistTimer = null;
        void this._flushPersistAsync();
      }, this._persistDebounceMs);
      this._persistTimer.unref?.();
    }
  }

  flushSync() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (!this._persistDirty || !this.filePath) return;
    this._persistDirty = false;
    this._writeStoreSync({ compact: true });
  }

  async flush() {
    if (this._persistTimer) {
      clearTimeout(this._persistTimer);
      this._persistTimer = null;
    }
    if (this._persistInFlight) {
      await this._persistInFlight;
    }
    while (this._persistDirty) {
      await this._flushPersistAsync();
    }
  }

  start(intervalMs = this.tickIntervalMs) {
    if (this._timer) return;
    const period = Math.max(250, Number(intervalMs) || 15_000);
    this._timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        this.emit("error", err);
      }
    }, period);
    this._timer.unref?.();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.flushSync();
  }

  close() {
    this.stop();
  }

  // ---------- Preferences ----------

  getPreferences(actorId = DEFAULT_ACTOR_ID) {
    const key = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const saved = this._store.preferences[key] || {};
    return normalizePreferences(saved, this.defaultTimezone);
  }

  updatePreferences(actorId = DEFAULT_ACTOR_ID, patch = {}) {
    const key = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const current = this.getPreferences(key);
    const merged = {
      ...current,
      ...(patch.timezone !== undefined ? { timezone: patch.timezone } : {}),
      ...(patch.defaultChannel !== undefined
        ? { defaultChannel: patch.defaultChannel }
        : {}),
      ...(patch.autoCheckinsEnabled !== undefined
        ? { autoCheckinsEnabled: Boolean(patch.autoCheckinsEnabled) }
        : {}),
      personalQuietHours: {
        ...current.personalQuietHours,
        ...(patch.personalQuietHours && typeof patch.personalQuietHours === "object"
          ? patch.personalQuietHours
          : {}),
      },
      companyWorkHours: {
        ...current.companyWorkHours,
        ...(patch.companyWorkHours && typeof patch.companyWorkHours === "object"
          ? patch.companyWorkHours
          : {}),
      },
      mutedTopics: Array.isArray(patch.mutedTopics)
        ? patch.mutedTopics
        : current.mutedTopics,
      updatedAt: new Date(this.now()).toISOString(),
    };
    const normalized = normalizePreferences(merged, this.defaultTimezone);
    this._store.preferences[key] = normalized;
    this._persist();
    return cloneRecord(normalized);
  }

  muteTopic(actorId = DEFAULT_ACTOR_ID, topic) {
    const clean = String(topic || "").trim().toLowerCase();
    if (!clean) throw makeError("Topic is required", 400, "InvalidTopic");
    const prefs = this.getPreferences(actorId);
    if (!prefs.mutedTopics.includes(clean)) {
      prefs.mutedTopics.push(clean);
      return this.updatePreferences(actorId, { mutedTopics: prefs.mutedTopics });
    }
    return prefs;
  }

  // ---------- CRUD & Local-First Creation ----------

  createCheckin({
    actorId = DEFAULT_ACTOR_ID,
    scope,
    source = "explicit",
    title,
    message = "",
    topic = null,
    at = null,
    inMinutes = null,
    cadence = null,
    time = null,
    dayOfWeek = null,
    intervalMinutes = null,
    cron = null,
    taskId = null,
    conversationId = null,
    urgent = false,
    onlyIfChanged = null,
    channel = null,
    channelTarget = null,
    timezone = null,
    stateHash = null,
  } = {}) {
    // LOCAL-FIRST INVARIANT: nothing ever creates directly into scope="company".
    if (scope !== undefined && scope !== null && scope !== "local") {
      throw makeError(
        "Local-first invariant: every check-in must be created with scope='local' and explicitly ascended to the company fleet.",
        400,
        "LocalFirstViolation",
      );
    }

    const owner = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const prefs = this.getPreferences(owner);
    const tz = resolveTimezone(timezone || prefs.timezone);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    const cleanTitle = String(title || message || "Follow-up check-in").trim();
    if (!cleanTitle) {
      throw makeError("Check-in title or message is required", 400, "InvalidCheckin");
    }

    // Determine cadence
    let resolvedCadence = cadence ? String(cadence).trim().toLowerCase() : null;
    if (!resolvedCadence) {
      if (cron) resolvedCadence = "cron";
      else if (intervalMinutes) resolvedCadence = "interval";
      else resolvedCadence = "once";
    }
    const validCadences = ["once", "daily", "weekdays", "weekly", "interval", "cron"];
    if (!validCadences.includes(resolvedCadence)) {
      throw makeError(
        `Unsupported cadence "${resolvedCadence}"`,
        400,
        "InvalidCadence",
      );
    }

    let normalizedCron = null;
    if (resolvedCadence === "cron") {
      normalizedCron = parseCronExpression(cron).expression;
    }

    let normalizedInterval = null;
    if (resolvedCadence === "interval") {
      const n = Number(intervalMinutes);
      if (!Number.isFinite(n) || n < 1) {
        throw makeError("intervalMinutes must be >= 1", 400, "InvalidCadence");
      }
      normalizedInterval = Math.round(n);
    }

    let normalizedTime = parseHHMM(time)?.raw || null;
    let resolvedDayOfWeek =
      dayOfWeek !== null && dayOfWeek !== undefined ? Number(dayOfWeek) : null;

    // Resolve first nextRunAtMs
    let nextRunAtMs = null;
    if (at !== null && at !== undefined && at !== "") {
      const parsed = typeof at === "number" ? at : Date.parse(String(at));
      if (!Number.isFinite(parsed)) {
        throw makeError("Invalid check-in timestamp", 400, "InvalidTimestamp");
      }
      nextRunAtMs = parsed;
      if (!normalizedTime && ["daily", "weekdays", "weekly"].includes(resolvedCadence)) {
        const parts = getZonedParts(parsed, tz);
        normalizedTime = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
        if (resolvedCadence === "weekly" && resolvedDayOfWeek === null) {
          resolvedDayOfWeek = parts.weekday;
        }
      }
    } else if (inMinutes !== null && inMinutes !== undefined) {
      const mins = Number(inMinutes);
      if (!Number.isFinite(mins) || mins < 0) {
        throw makeError("inMinutes must be a non-negative number", 400, "InvalidTimestamp");
      }
      nextRunAtMs = nowMs + Math.round(mins * 60000);
    } else if (resolvedCadence !== "once") {
      if (!normalizedTime && ["daily", "weekdays", "weekly"].includes(resolvedCadence)) {
        normalizedTime = "09:00";
      }
      nextRunAtMs = computeNextRecurrenceMs(
        {
          cadence: resolvedCadence,
          time: normalizedTime,
          dayOfWeek: resolvedDayOfWeek,
          intervalMinutes: normalizedInterval,
          cron: normalizedCron,
          timezone: tz,
        },
        nowMs,
        tz,
      );
    } else {
      // Default one-shot if neither `at` nor `inMinutes` provided: +60 minutes
      nextRunAtMs = nowMs + 60 * 60000;
    }

    const id = `chk_${crypto.randomBytes(8).toString("hex")}`;
    const cleanSource = source === "auto" ? "auto" : "explicit";
    const initialSummary = String(message || "").trim() || cleanTitle;
    const initialStateHash =
      stateHash || hashState({ title: cleanTitle, summary: initialSummary });

    const record = {
      id,
      actorId: owner,
      scope: "local",
      source: cleanSource,
      status: "active",
      title: cleanTitle,
      message: String(message || "").trim(),
      topic: topic ? String(topic).trim() : null,
      taskId: taskId ? String(taskId).trim() : null,
      conversationId: conversationId ? String(conversationId).trim() : null,
      cadence: resolvedCadence,
      time: normalizedTime,
      dayOfWeek: resolvedDayOfWeek,
      intervalMinutes: normalizedInterval,
      cron: normalizedCron,
      timezone: tz,
      channel:
        ["web", "telegram", "whatsapp", "slack"].includes(channel)
          ? channel
          : prefs.defaultChannel,
      channelTarget: channelTarget ? String(channelTarget).trim() : null,
      urgent: Boolean(urgent),
      onlyIfChanged:
        typeof onlyIfChanged === "boolean"
          ? onlyIfChanged
          : cleanSource === "auto",
      backoffStep: cleanSource === "auto" ? 0 : null,
      nextRunAt: nextRunAtMs !== null ? new Date(nextRunAtMs).toISOString() : null,
      nextRunAtMs,
      heldUntil: null,
      heldReason: null,
      latestSummary: initialSummary,
      latestStateHash: initialStateHash,
      lastDeliveredAt: null,
      lastDeliveredStateHash: null,
      deliveryCount: 0,
      suppressedCount: 0,
      // Company ascension metadata (null while scope === "local")
      teamRole: null,
      targetChannel: null,
      ascendedAt: null,
      ascendedBy: null,
      reassignedFrom: null,
      reassignedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      history: [
        {
          at: nowIso,
          kind: "created",
          detail:
            cleanSource === "auto"
              ? "Auto check-in scheduled"
              : "Scheduled locally",
        },
      ],
    };

    this._store.checkins[id] = record;
    this._persist();
    return cloneRecord(record);
  }

  getCheckin(id, { actorId = null, isAdmin = false } = {}) {
    const record = this._store.checkins[id];
    if (!record) return null;
    if (actorId && record.actorId !== actorId) {
      if (record.scope === "local") return null;
      if (!isAdmin) return null;
    }
    return cloneRecord(record);
  }

  _requireOwnedCheckin(id, actorId = null) {
    const record = this._store.checkins[id];
    if (!record) throw makeError("Check-in not found", 404, "CheckinNotFound");
    if (actorId && record.actorId !== actorId) {
      throw makeError("Check-in belongs to another actor", 403, "Forbidden");
    }
    return record;
  }

  updateCheckin(id, patch = {}, { actorId = null } = {}) {
    const record = this._requireOwnedCheckin(id, actorId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();

    if (patch.scope !== undefined && patch.scope !== record.scope) {
      throw makeError(
        "Use ascendCheckin() or demoteCheckin() to change check-in scope.",
        400,
        "ScopeChangeRequiresAscension",
      );
    }

    const tz = resolveTimezone(patch.timezone || record.timezone);
    if (patch.timezone !== undefined) record.timezone = tz;
    if (typeof patch.title === "string" && patch.title.trim()) {
      record.title = patch.title.trim();
    }
    if (typeof patch.message === "string") {
      record.message = patch.message.trim();
      if (record.message) record.latestSummary = record.message;
    }
    if (patch.topic !== undefined) {
      record.topic = patch.topic ? String(patch.topic).trim() : null;
    }
    if (patch.urgent !== undefined) record.urgent = Boolean(patch.urgent);
    if (patch.onlyIfChanged !== undefined) {
      record.onlyIfChanged = Boolean(patch.onlyIfChanged);
    }
    if (["telegram", "whatsapp", "slack", "web"].includes(patch.channel)) {
      record.channel = patch.channel;
    }
    if (patch.channelTarget !== undefined) {
      record.channelTarget = patch.channelTarget
        ? String(patch.channelTarget).trim()
        : null;
    }
    if (patch.cadence !== undefined) {
      const valid = ["once", "daily", "weekdays", "weekly", "interval", "cron"];
      if (!valid.includes(patch.cadence)) {
        throw makeError(`Unsupported cadence "${patch.cadence}"`, 400, "InvalidCadence");
      }
      record.cadence = patch.cadence;
    }
    if (patch.cron !== undefined && patch.cron !== null) {
      record.cron = parseCronExpression(patch.cron).expression;
      record.cadence = "cron";
    }
    if (patch.intervalMinutes !== undefined && patch.intervalMinutes !== null) {
      const n = Number(patch.intervalMinutes);
      if (!Number.isFinite(n) || n < 1) {
        throw makeError("intervalMinutes must be >= 1", 400, "InvalidCadence");
      }
      record.intervalMinutes = Math.round(n);
      record.cadence = "interval";
    }
    if (patch.time !== undefined && patch.time !== null) {
      const parsedTime = parseHHMM(patch.time);
      if (!parsedTime) throw makeError("Invalid HH:MM time", 400, "InvalidTime");
      record.time = parsedTime.raw;
    }
    if (patch.dayOfWeek !== undefined && patch.dayOfWeek !== null) {
      record.dayOfWeek = Number(patch.dayOfWeek);
    }

    if (patch.at !== undefined && patch.at !== null) {
      const ms = typeof patch.at === "number" ? patch.at : Date.parse(String(patch.at));
      if (!Number.isFinite(ms)) {
        throw makeError("Invalid timestamp", 400, "InvalidTimestamp");
      }
      record.nextRunAtMs = ms;
      record.nextRunAt = new Date(ms).toISOString();
      record.heldUntil = null;
      record.heldReason = null;
      if (record.status === "completed") record.status = "active";
    } else if (patch.inMinutes !== undefined && patch.inMinutes !== null) {
      const mins = Number(patch.inMinutes);
      if (!Number.isFinite(mins) || mins < 0) {
        throw makeError("inMinutes must be >= 0", 400, "InvalidTimestamp");
      }
      record.nextRunAtMs = nowMs + Math.round(mins * 60000);
      record.nextRunAt = new Date(record.nextRunAtMs).toISOString();
      record.heldUntil = null;
      record.heldReason = null;
    }

    if (patch.status !== undefined) {
      const validStatuses = ["active", "paused", "muted", "cancelled", "completed"];
      if (!validStatuses.includes(patch.status)) {
        throw makeError(`Invalid status "${patch.status}"`, 400, "InvalidStatus");
      }
      record.status = patch.status;
      if (patch.status === "active" && (!record.nextRunAtMs || record.nextRunAtMs <= nowMs)) {
        const next =
          computeNextRecurrenceMs(record, nowMs, tz) ?? nowMs + 60 * 60000;
        record.nextRunAtMs = next;
        record.nextRunAt = new Date(next).toISOString();
      }
      if (patch.status === "cancelled") {
        record.nextRunAtMs = null;
        record.nextRunAt = null;
      }
    }

    if (patch.summary !== undefined || patch.stateHash !== undefined) {
      if (typeof patch.summary === "string") {
        record.latestSummary = patch.summary.trim() || record.latestSummary;
      }
      record.latestStateHash =
        patch.stateHash ||
        hashState({ title: record.title, summary: record.latestSummary });
    }

    record.updatedAt = nowIso;
    record.history.push({
      at: nowIso,
      kind: patch.status ? `status_${patch.status}` : "updated",
      detail: patch.at ? `Moved to ${record.nextRunAt}` : "Check-in updated",
    });
    if (record.history.length > 50) record.history = record.history.slice(-50);
    this._persist();
    return cloneRecord(record);
  }

  snoozeCheckin(id, { preset = "2h", at = null, actorId = null } = {}) {
    const record = this._requireOwnedCheckin(id, actorId);
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const prefs = this.getPreferences(record.actorId);
    const tz = resolveTimezone(record.timezone || prefs.timezone);

    let targetMs;
    if (preset === "2h" || preset === "snooze_2h") {
      targetMs = nowMs + 2 * 60 * 60 * 1000;
    } else if (preset === "tomorrow_9am") {
      targetMs = nextMorningAtMs(nowMs, 9, 0, tz);
    } else if (preset === "custom" && at) {
      const parsed = typeof at === "number" ? at : Date.parse(String(at));
      if (!Number.isFinite(parsed)) {
        throw makeError("Valid custom snooze timestamp is required", 400, "InvalidTimestamp");
      }
      targetMs = parsed;
    } else {
      throw makeError(
        `Unsupported snooze preset "${preset}". Use "2h", "tomorrow_9am", or "custom".`,
        400,
        "InvalidSnoozePreset",
      );
    }

    record.status = "active";
    record.nextRunAtMs = targetMs;
    record.nextRunAt = new Date(targetMs).toISOString();
    record.heldUntil = null;
    record.heldReason = null;
    record.updatedAt = nowIso;
    record.history.push({
      at: nowIso,
      kind: "snoozed",
      detail: `Snoozed (${preset}) until ${record.nextRunAt}`,
    });
    this._persist();
    return cloneRecord(record);
  }

  cancelCheckin(id, { actorId = null } = {}) {
    return this.updateCheckin(id, { status: "cancelled" }, { actorId });
  }

  // ---------- Explicit Ascension & Demotion (Local -> Company Fleet) ----------

  ascendCheckin(
    id,
    { actorId = null, targetChannel = null, teamRole = null, promotedBy = null } = {},
  ) {
    const record = this._requireOwnedCheckin(id, actorId);
    const cleanRole = String(teamRole || "").trim();
    if (!cleanRole) {
      throw makeError(
        "teamRole is required when ascending a check-in to the company fleet.",
        400,
        "TeamRoleRequired",
      );
    }
    const cleanTargetChannel = String(targetChannel || record.channel || "telegram").trim();
    const nowIso = new Date(this.now()).toISOString();

    record.scope = "company";
    record.teamRole = cleanRole;
    record.targetChannel = cleanTargetChannel;
    record.ascendedAt = nowIso;
    record.ascendedBy = String(promotedBy || actorId || record.actorId);
    record.updatedAt = nowIso;
    record.history.push({
      at: nowIso,
      kind: "ascended",
      detail: `Ascended to company fleet (role=${cleanRole}, channel=${cleanTargetChannel})`,
    });
    this._persist();
    return cloneRecord(record);
  }

  demoteCheckin(id, { actorId = null } = {}) {
    const record = this._requireOwnedCheckin(id, actorId);
    const nowIso = new Date(this.now()).toISOString();
    record.scope = "local";
    record.teamRole = null;
    record.targetChannel = null;
    record.ascendedAt = null;
    record.ascendedBy = null;
    record.updatedAt = nowIso;
    record.history.push({
      at: nowIso,
      kind: "demoted",
      detail: "Returned to private local workspace",
    });
    this._persist();
    return cloneRecord(record);
  }

  reassignCompanyCheckins(fromActorId, toActorId, { reassignedBy = "admin" } = {}) {
    const from = String(fromActorId || "").trim();
    const to = String(toActorId || "").trim();
    if (!from || !to) {
      throw makeError("fromActorId and toActorId are required", 400, "InvalidReassignment");
    }
    if (from === to) {
      throw makeError("fromActorId and toActorId must differ", 400, "InvalidReassignment");
    }
    const nowIso = new Date(this.now()).toISOString();
    const reassignedIds = [];

    // Strictly reassign ONLY scope === "company" check-ins; NEVER touch scope === "local"!
    for (const record of Object.values(this._store.checkins)) {
      if (record.scope === "company" && record.actorId === from) {
        record.actorId = to;
        record.reassignedFrom = from;
        record.reassignedAt = nowIso;
        record.updatedAt = nowIso;
        record.history.push({
          at: nowIso,
          kind: "reassigned",
          detail: `Reassigned from ${from} to ${to} by ${reassignedBy}`,
        });
        reassignedIds.push(record.id);
      }
    }

    // Reassign pending company deliveries too (never personal local ones).
    for (const dlv of Object.values(this._store.deliveries)) {
      if (dlv.scope === "company" && dlv.actorId === from && dlv.status === "pending") {
        dlv.actorId = to;
      }
    }

    if (reassignedIds.length > 0) {
      this._persist();
    }
    return {
      fromActorId: from,
      toActorId: to,
      reassignedCount: reassignedIds.length,
      reassignedIds,
    };
  }

  // Admin metadata-only summary enforcing Owner Privacy Lockout:
  // Inspects ONLY scope === "company" check-ins and deliveries.
  // ZERO personal check-in titles, messages, IDs, or counts ever appear here!
  getAdminMetadataSummary() {
    const nowMs = this.now();
    const companyCheckins = Object.values(this._store.checkins).filter(
      (c) => c.scope === "company",
    );
    const companyDeliveries = Object.values(this._store.deliveries).filter(
      (d) => d.scope === "company",
    );

    const byTeamRole = {};
    const byChannel = {};
    let activeCount = 0;
    let pausedCount = 0;
    let dueCount = 0;
    let heldOutsideWorkHoursCount = 0;

    for (const c of companyCheckins) {
      if (c.status === "active") {
        activeCount++;
        if (c.nextRunAtMs !== null && c.nextRunAtMs <= nowMs) dueCount++;
      } else if (c.status === "paused") {
        pausedCount++;
      }
      if (c.heldReason === "outside_work_hours") {
        heldOutsideWorkHoursCount++;
      }
      const roleKey = c.teamRole || "unassigned";
      byTeamRole[roleKey] = (byTeamRole[roleKey] || 0) + 1;
      const chKey = c.targetChannel || c.channel || "telegram";
      byChannel[chKey] = (byChannel[chKey] || 0) + 1;
    }

    let pendingDeliveries = 0;
    let ackedDeliveries = 0;
    let urgentDeliveries = 0;
    for (const d of companyDeliveries) {
      if (d.status === "pending") pendingDeliveries++;
      if (d.status === "acked") ackedDeliveries++;
      if (d.urgent) urgentDeliveries++;
    }

    const m = this._store.companyMetrics;
    const avgDeliveryLatencyMs =
      m.latencySamples > 0 ? Math.round(m.latencyTotalMs / m.latencySamples) : 0;

    return {
      scope: "company",
      privacyBoundary: "company_fleet_metadata_only",
      totalCompanyCheckins: companyCheckins.length,
      activeCount,
      pausedCount,
      dueCount,
      heldOutsideWorkHoursCount,
      byTeamRole,
      byChannel,
      deliveries: {
        total: companyDeliveries.length,
        pending: pendingDeliveries,
        acked: ackedDeliveries,
        deliveredTotal: m.deliveredCount,
        urgentCount: urgentDeliveries,
        urgentBreakthroughTotal: m.urgentBreakthroughCount,
        avgDeliveryLatencyMs,
      },
      suppressedNoChangeCount: m.suppressedNoChangeCount,
    };
  }

  // ---------- AI Tool Dispatcher (`schedule_checkin`) ----------

  invokeScheduleCheckinTool(actorId = DEFAULT_ACTOR_ID, input = {}) {
    const action = String(input?.action || "create").trim().toLowerCase();
    switch (action) {
      case "create":
        return {
          ok: true,
          action: "create",
          checkin: this.createCheckin({ ...input, actorId, source: "explicit" }),
        };
      case "move":
      case "update":
        if (!input.id) throw makeError("id is required", 400, "InvalidCheckin");
        return {
          ok: true,
          action,
          checkin: this.updateCheckin(input.id, input, { actorId }),
        };
      case "snooze":
        if (!input.id) throw makeError("id is required", 400, "InvalidCheckin");
        return {
          ok: true,
          action: "snooze",
          checkin: this.snoozeCheckin(input.id, {
            preset: input.snoozePreset || input.preset || "2h",
            at: input.at || null,
            actorId,
          }),
        };
      case "pause":
        if (!input.id) throw makeError("id is required", 400, "InvalidCheckin");
        return {
          ok: true,
          action: "pause",
          checkin: this.updateCheckin(input.id, { status: "paused" }, { actorId }),
        };
      case "resume":
        if (!input.id) throw makeError("id is required", 400, "InvalidCheckin");
        return {
          ok: true,
          action: "resume",
          checkin: this.updateCheckin(input.id, { status: "active" }, { actorId }),
        };
      case "mute":
        if (input.id) {
          return {
            ok: true,
            action: "mute",
            checkin: this.updateCheckin(input.id, { status: "muted" }, { actorId }),
          };
        }
        if (input.topic) {
          return {
            ok: true,
            action: "mute",
            preferences: this.muteTopic(actorId, input.topic),
          };
        }
        throw makeError("id or topic is required for mute", 400, "InvalidCheckin");
      case "cancel":
        if (!input.id) throw makeError("id is required", 400, "InvalidCheckin");
        return {
          ok: true,
          action: "cancel",
          checkin: this.cancelCheckin(input.id, { actorId }),
        };
      case "list":
        return {
          ok: true,
          action: "list",
          ...this.listCheckins({ actorId, scope: input.scope || "all" }),
        };
      default:
        throw makeError(`Unknown schedule_checkin action "${action}"`, 400, "InvalidAction");
    }
  }

  // ---------- Autonomous "Just Happens" Work Event Watcher ----------

  recordWorkEvent({
    actorId = DEFAULT_ACTOR_ID,
    kind,
    taskId,
    title = "",
    summary = "",
    urgent = undefined,
    stateHash = null,
    conversationId = null,
    topic = null,
    channel = null,
    channelTarget = null,
  } = {}) {
    const owner = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const validKinds = [
      "task_started",
      "task_completed",
      "blocker_waiting",
      "promise_made",
      "task_progress",
    ];
    if (!validKinds.includes(kind)) {
      throw makeError(`Unsupported work event kind "${kind}"`, 400, "InvalidWorkEvent");
    }
    const prefs = this.getPreferences(owner);
    const isUrgentEvent =
      kind === "blocker_waiting" ? urgent !== false : Boolean(urgent);

    if (!prefs.autoCheckinsEnabled && !isUrgentEvent) {
      return { ignored: true, reason: "auto_checkins_disabled", checkin: null, deliveries: [] };
    }

    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const cleanTaskId = taskId ? String(taskId).trim() : `work_${crypto.randomBytes(6).toString("hex")}`;

    // Locate existing active auto check-in for this actor & task
    let existing = Object.values(this._store.checkins).find(
      (c) =>
        c.actorId === owner &&
        c.source === "auto" &&
        c.taskId === cleanTaskId &&
        c.status === "active",
    );

    const effectiveTitle =
      String(title || existing?.title || `Work update: ${cleanTaskId}`).trim();
    const effectiveSummary =
      String(summary || "").trim() || effectiveTitle;
    const nextHash =
      stateHash ||
      hashState({ kind, taskId: cleanTaskId, summary: effectiveSummary });

    if (kind === "task_started" || kind === "promise_made") {
      const firstBackoffMs = computeBackoffNextMs(0, nowMs, prefs.timezone);
      if (!existing) {
        const created = this.createCheckin({
          actorId: owner,
          source: "auto",
          title: effectiveTitle,
          message: effectiveSummary,
          topic: topic || cleanTaskId,
          taskId: cleanTaskId,
          conversationId,
          at: new Date(firstBackoffMs).toISOString(),
          urgent: isUrgentEvent,
          onlyIfChanged: true,
          channel: channel || prefs.defaultChannel,
          channelTarget,
          stateHash: nextHash,
        });
        return { ignored: false, checkin: created, deliveries: [] };
      }
      existing.title = effectiveTitle;
      existing.latestSummary = effectiveSummary;
      existing.latestStateHash = nextHash;
      existing.backoffStep = 0;
      existing.nextRunAtMs = firstBackoffMs;
      existing.nextRunAt = new Date(firstBackoffMs).toISOString();
      existing.updatedAt = nowIso;
      this._persist();
      return { ignored: false, checkin: cloneRecord(existing), deliveries: [] };
    }

    if (kind === "task_progress") {
      if (!existing) {
        const firstBackoffMs = computeBackoffNextMs(0, nowMs, prefs.timezone);
        const created = this.createCheckin({
          actorId: owner,
          source: "auto",
          title: effectiveTitle,
          message: effectiveSummary,
          topic: topic || cleanTaskId,
          taskId: cleanTaskId,
          conversationId,
          at: new Date(firstBackoffMs).toISOString(),
          urgent: isUrgentEvent,
          onlyIfChanged: true,
          channel: channel || prefs.defaultChannel,
          channelTarget,
          stateHash: nextHash,
        });
        return { ignored: false, checkin: created, deliveries: [] };
      }
      existing.latestSummary = effectiveSummary;
      existing.latestStateHash = nextHash;
      existing.updatedAt = nowIso;
      existing.history.push({
        at: nowIso,
        kind: "progress",
        detail: effectiveSummary.slice(0, 140),
      });
      this._persist();
      return { ignored: false, checkin: cloneRecord(existing), deliveries: [] };
    }

    if (kind === "blocker_waiting") {
      if (!existing) {
        const created = this.createCheckin({
          actorId: owner,
          source: "auto",
          title: effectiveTitle,
          message: effectiveSummary,
          topic: topic || cleanTaskId,
          taskId: cleanTaskId,
          conversationId,
          at: nowIso,
          urgent: isUrgentEvent,
          onlyIfChanged: false,
          channel: channel || prefs.defaultChannel,
          channelTarget,
          stateHash: nextHash,
        });
        existing = this._store.checkins[created.id];
      } else {
        existing.title = effectiveTitle;
        existing.latestSummary = effectiveSummary;
        existing.latestStateHash = nextHash;
        existing.urgent = isUrgentEvent;
        existing.nextRunAtMs = nowMs;
        existing.nextRunAt = nowIso;
        existing.heldUntil = null;
        existing.heldReason = null;
        existing.updatedAt = nowIso;
        existing.history.push({
          at: nowIso,
          kind: "blocker_waiting",
          detail: effectiveSummary.slice(0, 140),
        });
        this._persist();
      }
      const deliveries = this.tick(nowMs);
      return {
        ignored: false,
        checkin: cloneRecord(this._store.checkins[existing.id]),
        deliveries,
      };
    }

    // kind === "task_completed":
    // Cancel stale backoff timers and queue immediate completion delivery (subject to quiet hours).
    if (!existing) {
      const created = this.createCheckin({
        actorId: owner,
        source: "auto",
        title: effectiveTitle,
        message: effectiveSummary,
        topic: topic || cleanTaskId,
        taskId: cleanTaskId,
        conversationId,
        at: nowIso,
        urgent: isUrgentEvent,
        onlyIfChanged: false,
        channel: channel || prefs.defaultChannel,
        channelTarget,
        stateHash: nextHash,
      });
      existing = this._store.checkins[created.id];
    } else {
      existing.title = effectiveTitle;
      existing.latestSummary = effectiveSummary;
      existing.latestStateHash = nextHash;
      existing.urgent = isUrgentEvent;
      existing.nextRunAtMs = nowMs;
      existing.nextRunAt = nowIso;
      existing.heldUntil = null;
      existing.heldReason = null;
      existing.updatedAt = nowIso;
      existing.history.push({
        at: nowIso,
        kind: "task_completed",
        detail: "Task completed early; stale backoff cancelled",
      });
    }
    // Mark as final completion so once delivered (now or after quiet hours) it closes cleanly.
    existing._completeOnDelivery = true;
    // Cancel any other stale auto backoff timers for the same taskId.
    for (const other of Object.values(this._store.checkins)) {
      if (
        other.id !== existing.id &&
        other.actorId === owner &&
        other.source === "auto" &&
        other.taskId === cleanTaskId &&
        other.status === "active"
      ) {
        other.status = "cancelled";
        other.nextRunAtMs = null;
        other.nextRunAt = null;
        other.updatedAt = nowIso;
      }
    }
    this._persist();

    const deliveries = this.tick(nowMs);
    return {
      ignored: false,
      checkin: cloneRecord(this._store.checkins[existing.id]),
      deliveries,
    };
  }

  // ---------- Query & Recurring Projection ----------

  listCheckins({
    actorId = DEFAULT_ACTOR_ID,
    scope = "all",
    from = null,
    to = null,
    includeCancelled = false,
  } = {}) {
    const owner = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const fromMs = from ? Date.parse(String(from)) : null;
    const toMs = to ? Date.parse(String(to)) : null;
    const prefs = this.getPreferences(owner);

    const checkins = Object.values(this._store.checkins)
      .filter((c) => {
        if (!includeCancelled && c.status === "cancelled") return false;
        if (scope === "local") {
          return c.scope === "local" && c.actorId === owner;
        }
        if (scope === "company") {
          return c.scope === "company" && c.actorId === owner;
        }
        // scope === "all": actor's own local + actor's assigned company check-ins
        return c.actorId === owner;
      })
      .sort((a, b) => (a.nextRunAtMs ?? Infinity) - (b.nextRunAtMs ?? Infinity))
      .map(cloneRecord);

    const occurrences = [];
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
      for (const c of checkins) {
        if (c.status === "cancelled" || c.status === "completed") {
          if (c.lastDeliveredAt) {
            const deliveredMs = Date.parse(c.lastDeliveredAt);
            if (deliveredMs >= fromMs && deliveredMs < toMs) {
              occurrences.push({
                occurrenceId: `${c.id}@${deliveredMs}`,
                checkinId: c.id,
                at_ms: deliveredMs,
                at: new Date(deliveredMs).toISOString(),
                projected: false,
                checkin: c,
              });
            }
          }
          continue;
        }

        if (c.nextRunAtMs !== null) {
          if (c.nextRunAtMs >= fromMs && c.nextRunAtMs < toMs) {
            occurrences.push({
              occurrenceId: `${c.id}@${c.nextRunAtMs}`,
              checkinId: c.id,
              at_ms: c.nextRunAtMs,
              at: new Date(c.nextRunAtMs).toISOString(),
              projected: false,
              checkin: c,
            });
          }

          if (c.cadence && c.cadence !== "once" && c.status === "active") {
            let cursor = Math.max(c.nextRunAtMs, fromMs - 1);
            let count = 0;
            while (count < 120) {
              const nextMs = computeNextRecurrenceMs(c, cursor, prefs.timezone);
              if (nextMs === null || nextMs >= toMs) break;
              if (nextMs >= fromMs && nextMs !== c.nextRunAtMs) {
                occurrences.push({
                  occurrenceId: `${c.id}@${nextMs}`,
                  checkinId: c.id,
                  at_ms: nextMs,
                  at: new Date(nextMs).toISOString(),
                  projected: true,
                  checkin: c,
                });
              }
              cursor = nextMs;
              count++;
            }
          }
        }
      }
      occurrences.sort(
        (a, b) => a.at_ms - b.at_ms || a.checkinId.localeCompare(b.checkinId),
      );
    }

    return {
      checkins,
      occurrences,
      preferences: prefs,
    };
  }

  // ---------- Background Evaluation Tick & Bundled Delivery ----------

  tick(nowMs = this.now()) {
    const nowIso = new Date(nowMs).toISOString();
    const readyByGroup = new Map();
    let mutated = false;

    const dueCheckins = Object.values(this._store.checkins)
      .filter(
        (c) =>
          c.status === "active" &&
          c.nextRunAtMs !== null &&
          c.nextRunAtMs <= nowMs,
      )
      .sort((a, b) => a.nextRunAtMs - b.nextRunAtMs || a.id.localeCompare(b.id));

    for (const c of dueCheckins) {
      const prefs = this.getPreferences(c.actorId);
      const tz = resolveTimezone(c.timezone || prefs.timezone);
      const gate = evaluateDeliveryGate({ checkin: c, prefs, nowMs });

      if (!gate.allow) {
        if (gate.reason === "no_change") {
          // Worth-Interrupting Gate: NOTHING CHANGED -> STAY SILENT and reschedule quietly.
          c.suppressedCount = (c.suppressedCount || 0) + 1;
          if (c.scope === "company") {
            this._store.companyMetrics.suppressedNoChangeCount++;
          }
          if (c.source === "auto") {
            c.backoffStep = (c.backoffStep ?? 0) + 1;
            const nextMs = computeBackoffNextMs(c.backoffStep, nowMs, tz);
            c.nextRunAtMs = nextMs;
            c.nextRunAt = new Date(nextMs).toISOString();
          } else {
            const nextMs = computeNextRecurrenceMs(c, nowMs, tz);
            c.nextRunAtMs = nextMs;
            c.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null;
            if (nextMs === null) c.status = "completed";
          }
          c.updatedAt = nowIso;
          c.history.push({
            at: nowIso,
            kind: "suppressed_no_change",
            detail: "Nothing changed since last check-in; stayed silent",
          });
          mutated = true;
          continue;
        }

        if (
          (gate.reason === "quiet_hours" || gate.reason === "outside_work_hours") &&
          Number.isFinite(gate.deferUntilMs)
        ) {
          c.heldUntil = new Date(gate.deferUntilMs).toISOString();
          c.heldReason = gate.reason;
          c.nextRunAtMs = gate.deferUntilMs;
          c.nextRunAt = c.heldUntil;
          c.updatedAt = nowIso;
          if (c.scope === "company" && gate.reason === "outside_work_hours") {
            this._store.companyMetrics.heldOutsideWorkHoursCount++;
          }
          c.history.push({
            at: nowIso,
            kind: "held",
            detail: `Held (${gate.reason}) until ${c.heldUntil}`,
          });
          mutated = true;
          continue;
        }

        if (gate.reason === "topic_muted") {
          const nextMs = computeNextRecurrenceMs(c, nowMs, tz);
          c.nextRunAtMs = nextMs;
          c.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null;
          if (nextMs === null) c.status = "muted";
          c.updatedAt = nowIso;
          mutated = true;
          continue;
        }
        continue;
      }

      const effectiveChannel =
        c.scope === "company" && c.targetChannel
          ? c.targetChannel
          : c.channel || prefs.defaultChannel;
      const groupKey = `${c.actorId}::${effectiveChannel}::${c.scope}`;
      if (!readyByGroup.has(groupKey)) {
        readyByGroup.set(groupKey, {
          actorId: c.actorId,
          channel: effectiveChannel,
          channelTarget: c.channelTarget || null,
          scope: c.scope,
          items: [],
        });
      }
      readyByGroup.get(groupKey).items.push({ checkin: c, gate, tz });
    }

    const createdDeliveries = [];
    for (const group of readyByGroup.values()) {
      const items = group.items.map(({ checkin }) => ({
        checkinId: checkin.id,
        title: checkin.title,
        summary: checkin.latestSummary || checkin.message || checkin.title,
        source: checkin.source,
        topic: checkin.topic || null,
        taskId: checkin.taskId || null,
        conversationId: checkin.conversationId || null,
        urgent: Boolean(checkin.urgent),
        teamRole: checkin.teamRole || null,
      }));
      const urgent = items.some((i) => i.urgent);
      const earliestScheduledMs = Math.min(
        ...group.items.map(({ checkin }) => checkin.nextRunAtMs ?? nowMs),
      );
      const deliveryId = `dlv_${crypto.randomBytes(8).toString("hex")}`;
      const channelTarget =
        group.items.find(({ checkin }) => checkin.channelTarget)?.checkin
          .channelTarget || null;

      const delivery = {
        id: deliveryId,
        actorId: group.actorId,
        channel: group.channel,
        channelTarget,
        scope: group.scope,
        urgent,
        bundledCount: items.length,
        checkinIds: items.map((i) => i.checkinId),
        items,
        title:
          items.length === 1
            ? items[0].title
            : `${items.length} Check-In Updates`,
        message: formatDigestMessage(items),
        actions: [
          { id: "snooze_2h", label: "Snooze 2h" },
          { id: "tomorrow_9am", label: "Tomorrow 9am" },
          { id: "mute_topic", label: "Mute" },
        ],
        status: "pending",
        createdAt: nowIso,
        scheduledFor: new Date(earliestScheduledMs).toISOString(),
        ackedAt: null,
      };

      this._store.deliveries[deliveryId] = delivery;
      createdDeliveries.push(cloneRecord(delivery));
      mutated = true;

      if (group.scope === "company") {
        this._store.companyMetrics.deliveredCount += items.length;
        if (urgent) this._store.companyMetrics.urgentBreakthroughCount++;
        const latency = Math.max(0, nowMs - earliestScheduledMs);
        this._store.companyMetrics.latencyTotalMs += latency;
        this._store.companyMetrics.latencySamples++;
      }

      // Advance every check-in included in this bundled brief
      for (const { checkin: c, tz } of group.items) {
        c.lastDeliveredAt = nowIso;
        c.lastDeliveredStateHash = c.latestStateHash;
        c.deliveryCount = (c.deliveryCount || 0) + 1;
        c.heldUntil = null;
        c.heldReason = null;

        if (c._completeOnDelivery) {
          delete c._completeOnDelivery;
          c.status = "completed";
          c.nextRunAtMs = null;
          c.nextRunAt = null;
        } else if (c.source === "auto" && c.cadence === "once") {
          // Advance auto backoff: [20m, 120m, next morning 09:00]
          c.backoffStep = (c.backoffStep ?? 0) + 1;
          const nextMs = computeBackoffNextMs(c.backoffStep, nowMs, tz);
          c.nextRunAtMs = nextMs;
          c.nextRunAt = new Date(nextMs).toISOString();
          // After delivering an urgent blocker once, reset urgent flag so routine backoff obeys quiet hours
          if (c.urgent) c.urgent = false;
        } else if (c.cadence && c.cadence !== "once") {
          const nextMs = computeNextRecurrenceMs(c, nowMs, tz);
          c.nextRunAtMs = nextMs;
          c.nextRunAt = nextMs !== null ? new Date(nextMs).toISOString() : null;
          if (nextMs === null) c.status = "completed";
        } else {
          c.status = "completed";
          c.nextRunAtMs = null;
          c.nextRunAt = null;
        }

        c.updatedAt = nowIso;
        c.history.push({
          at: nowIso,
          kind: "delivered",
          detail: `Delivered via ${group.channel} (delivery=${deliveryId})`,
        });
      }
    }

    if (mutated) {
      this._persist();
    }

    for (const dlv of createdDeliveries) {
      this.emit("delivery", dlv);
    }

    return createdDeliveries;
  }

  // ---------- Channel-Agnostic Delivery Pull & Ack ----------

  listDeliveries({
    channel = null,
    actorId = null,
    includeAcked = false,
  } = {}) {
    return Object.values(this._store.deliveries)
      .filter((d) => {
        if (!includeAcked && d.status !== "pending") return false;
        if (channel && d.channel !== channel) return false;
        if (actorId && d.actorId !== actorId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
      .map(cloneRecord);
  }

  ackDelivery(deliveryId, { action = null, actorId = null } = {}) {
    const dlv = this._store.deliveries[deliveryId];
    if (!dlv) throw makeError("Delivery not found", 404, "DeliveryNotFound");
    if (actorId && dlv.actorId !== actorId) {
      throw makeError("Delivery belongs to another actor", 403, "Forbidden");
    }
    const nowIso = new Date(this.now()).toISOString();
    if (dlv.status !== "acked") {
      dlv.status = "acked";
      dlv.ackedAt = nowIso;
      if (dlv.scope === "company") {
        this._store.companyMetrics.ackedCount++;
      }
    }

    // Optional inline action on ack (snooze_2h / tomorrow_9am / mute_topic)
    if (action === "snooze_2h" || action === "tomorrow_9am") {
      for (const cid of dlv.checkinIds || []) {
        if (this._store.checkins[cid]) {
          this.snoozeCheckin(cid, {
            preset: action === "snooze_2h" ? "2h" : "tomorrow_9am",
            actorId: dlv.actorId,
          });
        }
      }
    } else if (action === "mute_topic") {
      for (const item of dlv.items || []) {
        if (item.topic) this.muteTopic(dlv.actorId, item.topic);
        if (this._store.checkins[item.checkinId]) {
          this.updateCheckin(
            item.checkinId,
            { status: "muted" },
            { actorId: dlv.actorId },
          );
        }
      }
    }

    this._persist();
    return cloneRecord(dlv);
  }

  // ---------- Channel-Agnostic HTTP Router ----------

  async handleCheckinRequest(
    req,
    res,
    {
      url,
      method: methodOverride = null,
      actorId = DEFAULT_ACTOR_ID,
      isAdmin = false,
      allowActorOverride = false,
      readBody = null,
    } = {},
  ) {
    const parsedUrl =
      url instanceof URL
        ? url
        : new URL(req.url || "/", "http://localhost");
    const pathname = parsedUrl.pathname;
    if (!pathname.startsWith("/api/checkins")) return false;

    const method = String(methodOverride || req.method || "GET").toUpperCase();
    const sendJson = (status, data) => {
      if (res.destroyed || res.writableEnded) return true;
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(JSON.stringify(data));
      return true;
    };

    const parseJsonBody = async () => {
      if (typeof readBody === "function") return (await readBody(req)) || {};
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) throw makeError("Request is too large", 413);
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      return raw ? JSON.parse(raw) : {};
    };

    const ownActorId = String(actorId || DEFAULT_ACTOR_ID).trim() || DEFAULT_ACTOR_ID;
    const queryActorId = (parsedUrl.searchParams.get("actorId") || "").trim();
    const canOverrideActor = Boolean(allowActorOverride);
    const effectiveActorId =
      canOverrideActor && queryActorId ? queryActorId : ownActorId;

    const rejectCrossActorAttempt = (requestedActorId, actionLabel) => {
      const requested =
        typeof requestedActorId === "string" ? requestedActorId.trim() : "";
      if (!canOverrideActor && requested && requested !== ownActorId) {
        return sendJson(403, {
          error: `Owner Privacy Lockout: cannot ${actionLabel} another actor's personal check-ins or preferences`,
          code: "OwnerPrivacyLockout",
        });
      }
      return false;
    };

    try {
      // Admin-only metadata health summary (Owner Privacy Lockout enforced)
      if (pathname === "/api/checkins/admin/health") {
        if (method !== "GET") {
          return sendJson(405, { error: "Method not allowed" });
        }
        if (!isAdmin) {
          return sendJson(403, {
            error: "Admin role required for fleet check-in health",
          });
        }
        return sendJson(200, this.getAdminMetadataSummary());
      }

      // Actor preferences (strictly scoped to effectiveActorId under Owner Privacy Lockout)
      if (pathname === "/api/checkins/preferences") {
        if (method === "GET") {
          if (rejectCrossActorAttempt(queryActorId, "read")) return true;
          return sendJson(200, {
            actorId: effectiveActorId,
            preferences: this.getPreferences(effectiveActorId),
          });
        }
        if (method === "PUT" || method === "PATCH") {
          const body = await parseJsonBody();
          if (rejectCrossActorAttempt(queryActorId, "modify")) return true;
          if (rejectCrossActorAttempt(body?.actorId, "modify")) return true;
          const targetActor =
            canOverrideActor && typeof body?.actorId === "string" && body.actorId.trim()
              ? body.actorId.trim()
              : effectiveActorId;
          return sendJson(200, {
            actorId: targetActor,
            preferences: this.updatePreferences(targetActor, body),
          });
        }
        return sendJson(405, { error: "Method not allowed" });
      }

      // Delivery pull queue
      if (pathname === "/api/checkins/deliveries") {
        if (method !== "GET") {
          return sendJson(405, { error: "Method not allowed" });
        }
        // Flush any due items on pull so channels stay responsive even between ticks.
        this.tick();
        const channel = parsedUrl.searchParams.get("channel") || null;
        const includeAcked = parsedUrl.searchParams.get("includeAcked") === "1";
        if (rejectCrossActorAttempt(queryActorId, "read")) return true;
        const filterActor = canOverrideActor ? queryActorId || null : effectiveActorId;
        return sendJson(200, {
          deliveries: this.listDeliveries({
            channel,
            actorId: filterActor,
            includeAcked,
          }),
        });
      }

      // Delivery acknowledge
      const ackMatch = /^\/api\/checkins\/deliveries\/([^/]+)\/ack$/.exec(pathname);
      if (ackMatch) {
        if (method !== "POST") {
          return sendJson(405, { error: "Method not allowed" });
        }
        const deliveryId = decodeURIComponent(ackMatch[1]);
        const body = await parseJsonBody();
        const delivery = this.ackDelivery(deliveryId, {
          action: body.action || null,
          actorId: canOverrideActor ? null : effectiveActorId,
        });
        return sendJson(200, { ok: true, delivery });
      }

      // Base collection: GET /api/checkins, POST /api/checkins
      if (pathname === "/api/checkins") {
        if (method === "GET") {
          if (rejectCrossActorAttempt(queryActorId, "read")) return true;
          const from = parsedUrl.searchParams.get("from") || null;
          const to = parsedUrl.searchParams.get("to") || null;
          const scope = parsedUrl.searchParams.get("scope") || "all";
          const includeCancelled =
            parsedUrl.searchParams.get("includeCancelled") === "1";
          return sendJson(
            200,
            this.listCheckins({
              actorId: effectiveActorId,
              scope,
              from,
              to,
              includeCancelled,
            }),
          );
        }
        if (method === "POST") {
          const body = await parseJsonBody();
          if (rejectCrossActorAttempt(queryActorId, "create")) return true;
          if (rejectCrossActorAttempt(body?.actorId, "create")) return true;
          const targetActor =
            canOverrideActor && typeof body?.actorId === "string" && body.actorId.trim()
              ? body.actorId.trim()
              : effectiveActorId;
          if (body.action && body.action !== "create") {
            const result = this.invokeScheduleCheckinTool(targetActor, body);
            return sendJson(200, result);
          }
          const checkin = this.createCheckin({
            ...body,
            actorId: targetActor,
            source: body.source === "auto" ? "auto" : "explicit",
          });
          return sendJson(201, { ok: true, checkin });
        }
        return sendJson(405, { error: "Method not allowed" });
      }

      // Check-in actions: snooze, complete, cancel, ascend, demote
      // Owner Privacy Lockout: ALWAYS scope mutations to effectiveActorId (never actorId: null).
      const actionMatch = /^\/api\/checkins\/([^/]+)\/(snooze|complete|cancel|ascend|demote)$/.exec(
        pathname,
      );
      if (actionMatch) {
        if (method !== "POST") {
          return sendJson(405, { error: "Method not allowed" });
        }
        const id = decodeURIComponent(actionMatch[1]);
        const action = actionMatch[2];
        const body = await parseJsonBody();
        if (rejectCrossActorAttempt(queryActorId, "modify")) return true;
        if (rejectCrossActorAttempt(body?.actorId, "modify")) return true;
        const mutationActorId =
          canOverrideActor && typeof body?.actorId === "string" && body.actorId.trim()
            ? body.actorId.trim()
            : effectiveActorId;
        if (action === "snooze") {
          const checkin = this.snoozeCheckin(id, {
            preset: body.preset || body.snoozePreset || "2h",
            at: body.at || null,
            actorId: mutationActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
        if (action === "complete") {
          const checkin = this.updateCheckin(
            id,
            { status: "completed" },
            { actorId: mutationActorId },
          );
          return sendJson(200, { ok: true, checkin });
        }
        if (action === "cancel") {
          const checkin = this.cancelCheckin(id, {
            actorId: mutationActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
        if (action === "ascend") {
          const checkin = this.ascendCheckin(id, {
            actorId: mutationActorId,
            targetChannel: body.targetChannel || null,
            teamRole: body.teamRole || "",
            promotedBy: body.promotedBy || mutationActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
        if (action === "demote") {
          const checkin = this.demoteCheckin(id, {
            actorId: mutationActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
      }

      // Single check-in: GET / PUT / PATCH / DELETE /api/checkins/:id
      // Owner Privacy Lockout: ALWAYS scope personal check-in reads & mutations to effectiveActorId.
      const itemMatch = /^\/api\/checkins\/([^/]+)$/.exec(pathname);
      if (itemMatch) {
        const id = decodeURIComponent(itemMatch[1]);
        if (rejectCrossActorAttempt(queryActorId, "access")) return true;
        if (method === "GET") {
          const checkin = this.getCheckin(id, {
            actorId: effectiveActorId,
            isAdmin: false,
          });
          if (!checkin) {
            return sendJson(404, { error: "Check-in not found" });
          }
          return sendJson(200, { checkin });
        }
        if (method === "PATCH" || method === "PUT") {
          const body = await parseJsonBody();
          if (rejectCrossActorAttempt(body?.actorId, "modify")) return true;
          const mutationActorId =
            canOverrideActor && typeof body?.actorId === "string" && body.actorId.trim()
              ? body.actorId.trim()
              : effectiveActorId;
          const checkin = this.updateCheckin(id, body, {
            actorId: mutationActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
        if (method === "DELETE") {
          const checkin = this.cancelCheckin(id, {
            actorId: effectiveActorId,
          });
          return sendJson(200, { ok: true, checkin });
        }
        return sendJson(405, { error: "Method not allowed" });
      }

      return sendJson(404, { error: "Unknown check-ins endpoint" });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 400;
      return sendJson(status, {
        error: error?.message || String(error),
        ...(error?.code ? { code: error.code } : {}),
      });
    }
  }
}

export function createCheckinScheduler(options = {}) {
  return new CheckinScheduler(options);
}
