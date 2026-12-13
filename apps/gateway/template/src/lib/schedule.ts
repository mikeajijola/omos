export type ScheduleState =
  | "scheduled"
  | "overdue"
  | "running"
  | "waiting"
  | "failed"
  | "cancelled"
  | "completed";
export interface Schedule {
  id: string;
  task: string;
  at_ms: number;
  state: ScheduleState;
  contract_version: number;
  objective: string;
  task_state: string;
  started_ms?: number | null;
  finished_ms?: number | null;
  reason?: string | null;
  execution_contract_version?: number;
  branch?: string;
  definition?: {
    id: string;
    version: number;
    objective: string;
    obligations: { id: string; description: string }[];
  };
  amendments?: string[];
  history: {
    at_ms: number;
    kind: string;
    scheduled_ms: number;
    contract_version: number;
    reason?: string;
  }[];
}
export interface ScheduleSnapshot {
  version: "omos.schedule/v1";
  workspace: string;
  revision: string;
  schedules: Schedule[];
}
export type CalendarView = "month" | "week" | "agenda";

export function dateKey(value: Date | number) {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function addDays(value: Date, days: number) {
  return new Date(
    value.getFullYear(),
    value.getMonth(),
    value.getDate() + days,
  );
}
export function calendarRange(anchor: Date, view: CalendarView) {
  const first = new Date(
    anchor.getFullYear(),
    anchor.getMonth(),
    view === "week" ? anchor.getDate() : 1,
  );
  const start =
    view === "agenda" ? first : addDays(first, -((first.getDay() + 6) % 7));
  const end =
    view === "agenda"
      ? new Date(first.getFullYear(), first.getMonth() + 1, 1)
      : addDays(start, view === "week" ? 7 : 42);
  const days: Date[] = [];
  for (let day = start; day < end; day = addDays(day, 1)) days.push(day);
  return { start, end, days };
}
export function moveAnchor(
  anchor: Date,
  view: CalendarView,
  direction: number,
) {
  return view === "week"
    ? addDays(anchor, direction * 7)
    : new Date(anchor.getFullYear(), anchor.getMonth() + direction, 1);
}
export function localTimeValue(instant: number) {
  const date = new Date(instant);
  return `${dateKey(date)}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}
export function scheduleInstants(value: string) {
  const date = new Date(value);
  if (
    !Number.isFinite(date.getTime()) ||
    localTimeValue(date.getTime()) !== value
  )
    return [];
  const base = date.getTime();
  const offsets = [-86400000, 0, 86400000].map((delta) =>
    new Date(base + delta).getTimezoneOffset(),
  );
  return [
    ...new Set(
      offsets.map(
        (offset) => base + (offset - date.getTimezoneOffset()) * 60000,
      ),
    ),
  ]
    .filter((instant) => localTimeValue(instant) === value)
    .sort((a, b) => a - b);
}
export function scheduleInstant(
  value: string,
  occurrence: "earlier" | "later" = "earlier",
) {
  const choices = scheduleInstants(value);
  if (!choices.length)
    throw Error(
      "Choose a valid local date and time. This time may be skipped by a clock change.",
    );
  return new Date(
    choices[occurrence === "later" ? choices.length - 1 : 0],
  ).toISOString();
}
export function schedulesByDay(schedules: Schedule[]) {
  const grouped = new Map<string, Schedule[]>();
  for (const schedule of [...schedules].sort(
    (a, b) => a.at_ms - b.at_ms || a.id.localeCompare(b.id),
  )) {
    const key = dateKey(schedule.at_ms);
    grouped.set(key, [...(grouped.get(key) || []), schedule]);
  }
  return grouped;
}
export function editableSchedule(schedule: Schedule) {
  return ["scheduled", "overdue", "waiting", "failed"].includes(schedule.state);
}

// ---------- Native Recurring Series ----------

export type ScheduleSeriesState = "active" | "paused" | "cancelled" | "completed";

export interface ScheduleSeriesOccurrence {
  at_ms: number;
  at?: string;
  state?: string;
  skipped?: boolean;
}

export interface ScheduleSeries {
  id: string;
  task?: string;
  title?: string;
  objective?: string;
  cadence?: string;
  cron?: string;
  rrule?: string;
  timezone?: string;
  state: ScheduleSeriesState;
  next_at_ms?: number | null;
  occurrences?: ScheduleSeriesOccurrence[];
  reason?: string | null;
}

export interface ScheduleSeriesSnapshot {
  version?: string;
  revision?: string;
  series: ScheduleSeries[];
  supported?: boolean;
}

// ---------- Proactive Check-Ins (Local-First -> Explicit Ascension) ----------

export type CheckinScope = "local" | "company";
export type CheckinSource = "explicit" | "auto";
export type CheckinStatus =
  | "active"
  | "paused"
  | "muted"
  | "cancelled"
  | "completed";
export type CheckinCadence =
  | "once"
  | "daily"
  | "weekdays"
  | "weekly"
  | "interval"
  | "cron";

export interface CheckinHistoryEntry {
  at: string;
  kind: string;
  detail?: string;
}

export interface CheckinRecord {
  id: string;
  actorId: string;
  scope: CheckinScope;
  source: CheckinSource;
  status: CheckinStatus;
  title: string;
  message: string;
  topic: string | null;
  taskId: string | null;
  conversationId: string | null;
  cadence: CheckinCadence;
  time: string | null;
  dayOfWeek: number | null;
  intervalMinutes: number | null;
  cron: string | null;
  timezone: string;
  channel: "telegram" | "web";
  channelTarget: string | null;
  urgent: boolean;
  onlyIfChanged: boolean;
  backoffStep: number | null;
  nextRunAt: string | null;
  nextRunAtMs: number | null;
  heldUntil: string | null;
  heldReason: string | null;
  latestSummary: string;
  lastDeliveredAt: string | null;
  deliveryCount: number;
  suppressedCount: number;
  teamRole: string | null;
  targetChannel: string | null;
  ascendedAt: string | null;
  ascendedBy: string | null;
  reassignedFrom: string | null;
  reassignedAt: string | null;
  createdAt: string;
  updatedAt: string;
  history: CheckinHistoryEntry[];
}

export interface CheckinOccurrence {
  occurrenceId: string;
  checkinId: string;
  at_ms: number;
  at: string;
  projected: boolean;
  checkin: CheckinRecord;
}

export interface CheckinPreferences {
  timezone: string;
  defaultChannel: "telegram" | "web";
  autoCheckinsEnabled: boolean;
  personalQuietHours: {
    enabled: boolean;
    start: string;
    end: string;
  };
  companyWorkHours: {
    enabled: boolean;
    days: number[];
    start: string;
    end: string;
  };
  mutedTopics: string[];
}

export interface CheckinListResponse {
  checkins: CheckinRecord[];
  occurrences: CheckinOccurrence[];
  preferences: CheckinPreferences;
}

// ---------- Unified Calendar Items ----------

export type CalendarItemKind =
  | "work_contract"
  | "recurring_series"
  | "scheduled_checkin"
  | "auto_checkin";

export interface UnifiedCalendarItem {
  key: string;
  kind: CalendarItemKind;
  id: string;
  at_ms: number;
  title: string;
  state: string;
  projected?: boolean;
  scope?: CheckinScope;
  urgent?: boolean;
  cadenceLabel?: string;
  schedule?: Schedule;
  series?: ScheduleSeries;
  checkin?: CheckinRecord;
}

export function formatCheckinCadence(checkin: CheckinRecord): string {
  switch (checkin.cadence) {
    case "once":
      return checkin.source === "auto" ? "Auto backoff" : "One-shot";
    case "daily":
      return `Daily ${checkin.time || "09:00"}`;
    case "weekdays":
      return `Weekdays ${checkin.time || "09:00"}`;
    case "weekly":
      return `Weekly ${checkin.time || "09:00"}`;
    case "interval":
      return `Every ${checkin.intervalMinutes || 60}m`;
    case "cron":
      return checkin.cron ? `Cron (${checkin.cron})` : "Cron";
    default:
      return checkin.cadence;
  }
}

export function buildUnifiedCalendarItems({
  schedules = [],
  series = [],
  checkins = [],
  occurrences = [],
  fromMs,
  toMs,
}: {
  schedules?: Schedule[];
  series?: ScheduleSeries[];
  checkins?: CheckinRecord[];
  occurrences?: CheckinOccurrence[];
  fromMs?: number;
  toMs?: number;
}): UnifiedCalendarItem[] {
  const items: UnifiedCalendarItem[] = [];

  for (const schedule of schedules) {
    items.push({
      key: `schedule:${schedule.id}`,
      kind: "work_contract",
      id: schedule.id,
      at_ms: schedule.at_ms,
      title: schedule.objective,
      state: schedule.state,
      schedule,
    });
  }

  for (const entry of series) {
    const label = entry.title || entry.objective || entry.task || entry.id;
    const cadenceLabel = entry.cron
      ? `Cron (${entry.cron})`
      : entry.cadence || entry.rrule || "Recurring";
    if (Array.isArray(entry.occurrences) && entry.occurrences.length > 0) {
      for (const occ of entry.occurrences) {
        if (occ.skipped) continue;
        if (fromMs !== undefined && occ.at_ms < fromMs) continue;
        if (toMs !== undefined && occ.at_ms >= toMs) continue;
        items.push({
          key: `series:${entry.id}@${occ.at_ms}`,
          kind: "recurring_series",
          id: entry.id,
          at_ms: occ.at_ms,
          title: label,
          state: occ.state || entry.state,
          cadenceLabel,
          series: entry,
        });
      }
    } else if (typeof entry.next_at_ms === "number" && Number.isFinite(entry.next_at_ms)) {
      if (
        (fromMs === undefined || entry.next_at_ms >= fromMs) &&
        (toMs === undefined || entry.next_at_ms < toMs)
      ) {
        items.push({
          key: `series:${entry.id}@${entry.next_at_ms}`,
          kind: "recurring_series",
          id: entry.id,
          at_ms: entry.next_at_ms,
          title: label,
          state: entry.state,
          cadenceLabel,
          series: entry,
        });
      }
    }
  }

  if (occurrences.length > 0) {
    for (const occ of occurrences) {
      const c = occ.checkin;
      items.push({
        key: `checkin:${occ.occurrenceId}`,
        kind: c.source === "auto" ? "auto_checkin" : "scheduled_checkin",
        id: c.id,
        at_ms: occ.at_ms,
        title: c.title,
        state: c.heldReason ? "held" : c.status,
        projected: occ.projected,
        scope: c.scope,
        urgent: c.urgent,
        cadenceLabel: formatCheckinCadence(c),
        checkin: c,
      });
    }
  } else {
    for (const c of checkins) {
      if (c.status === "cancelled" || c.nextRunAtMs === null) continue;
      if (fromMs !== undefined && c.nextRunAtMs < fromMs) continue;
      if (toMs !== undefined && c.nextRunAtMs >= toMs) continue;
      items.push({
        key: `checkin:${c.id}@${c.nextRunAtMs}`,
        kind: c.source === "auto" ? "auto_checkin" : "scheduled_checkin",
        id: c.id,
        at_ms: c.nextRunAtMs,
        title: c.title,
        state: c.heldReason ? "held" : c.status,
        scope: c.scope,
        urgent: c.urgent,
        cadenceLabel: formatCheckinCadence(c),
        checkin: c,
      });
    }
  }

  return items.sort(
    (a, b) => a.at_ms - b.at_ms || a.key.localeCompare(b.key),
  );
}

export function unifiedItemsByDay(items: UnifiedCalendarItem[]) {
  const grouped = new Map<string, UnifiedCalendarItem[]>();
  for (const item of [...items].sort(
    (a, b) => a.at_ms - b.at_ms || a.key.localeCompare(b.key),
  )) {
    const key = dateKey(item.at_ms);
    grouped.set(key, [...(grouped.get(key) || []), item]);
  }
  return grouped;
}
