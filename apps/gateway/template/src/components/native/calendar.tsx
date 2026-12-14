import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Building2,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Moon,
  Plus,
  Repeat,
  Sparkles,
  X,
} from "lucide-react";
import { hostFetch, Link } from "../../bridge/client";
import {
  buildUnifiedCalendarItems,
  calendarRange,
  dateKey,
  editableSchedule,
  formatCheckinCadence,
  localTimeValue,
  moveAnchor,
  scheduleInstant,
  scheduleInstants,
  unifiedItemsByDay,
  type CalendarItemKind,
  type CalendarView,
  type CheckinCadence,
  type CheckinListResponse,
  type CheckinOccurrence,
  type CheckinPreferences,
  type CheckinRecord,
  type Schedule,
  type ScheduleSeries,
  type ScheduleSeriesSnapshot,
  type ScheduleSnapshot,
  type UnifiedCalendarItem,
} from "../../lib/schedule";
import { FileView } from "./file-view";
import { MessageResponse } from "../ai-elements/message";
import {
  boundedPublicationReferences,
  mergePublishedResults,
  publishedResults,
  publishedResultsUrl,
  type PublishedResult,
  type ResultRecord,
} from "../../lib/published-results";
import "./calendar.css";

interface WorkContract {
  id: string;
  kind: string;
  title: string;
  content: {
    intent: string;
    status: string;
    schedulable?: boolean;
    contractVersion?: number;
    conversationId?: string;
    amendments?: string[];
    steps?: { label: string }[];
    evidencePaths?: string[];
  };
}
interface Editor {
  schedule?: Schedule;
  revision: string;
  task: string;
  time: string;
  occurrence: "earlier" | "later";
}

type CheckinPreset =
  | "2h"
  | "today_4pm"
  | "tomorrow_9am"
  | "weekdays_9am"
  | "custom_time"
  | "custom_cron";

interface CheckinDraft {
  title: string;
  message: string;
  topic: string;
  preset: CheckinPreset;
  cadence: CheckinCadence;
  time: string;
  wallTime: string;
  cron: string;
  channel: "telegram" | "web";
  urgent: boolean;
}

type Selection =
  | { kind: "work_contract"; id: string }
  | { kind: "recurring_series"; id: string }
  | { kind: "checkin"; id: string }
  | null;

async function read<T>(url: string, options: RequestInit = {}): Promise<T> {
  const response = await hostFetch(url, options);
  const result = await response.json();
  if (!response.ok)
    throw Object.assign(
      Error(result.error || "Unable to update the calendar"),
      {
        status: response.status,
      },
    );
  return result;
}
const dateFormat = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const timeFormat = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const fullDay = new Intl.DateTimeFormat(undefined, {
  weekday: "long",
  month: "long",
  day: "numeric",
});
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const DEFAULT_PREFERENCES: CheckinPreferences = {
  timezone,
  defaultChannel: "telegram",
  autoCheckinsEnabled: true,
  personalQuietHours: {
    enabled: true,
    start: "22:00",
    end: "07:30",
  },
  companyWorkHours: {
    enabled: true,
    days: [1, 2, 3, 4, 5],
    start: "09:00",
    end: "18:00",
  },
  mutedTopics: [],
};

function kindBadgeLabel(item: UnifiedCalendarItem): string {
  switch (item.kind) {
    case "work_contract":
      return "Work Contract";
    case "recurring_series":
      return "Recurring Series";
    case "scheduled_checkin":
      return "Scheduled Check-In";
    case "auto_checkin":
      return "Auto Check-In";
  }
}

function defaultCheckinDraft(date?: Date, defaultChannel: "telegram" | "web" = "telegram"): CheckinDraft {
  const proposed = date
    ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 9, 0)
    : new Date(Date.now() + 2 * 3600000);
  return {
    title: "",
    message: "",
    topic: "",
    preset: date ? "custom_time" : "2h",
    cadence: "once",
    time: localTimeValue(proposed.getTime()),
    wallTime: "09:00",
    cron: "0 9 * * 1-5",
    channel: defaultChannel,
    urgent: false,
  };
}

export function Calendar() {
  const [view, setView] = useState<CalendarView>("month");
  const [anchor, setAnchor] = useState(() => new Date());
  const [snapshot, setSnapshot] = useState<ScheduleSnapshot | null>(null);
  const [seriesSnapshot, setSeriesSnapshot] =
    useState<ScheduleSeriesSnapshot | null>(null);
  const [checkins, setCheckins] = useState<CheckinRecord[]>([]);
  const [checkinOccurrences, setCheckinOccurrences] = useState<
    CheckinOccurrence[]
  >([]);
  const [preferences, setPreferences] =
    useState<CheckinPreferences>(DEFAULT_PREFERENCES);
  const [contracts, setContracts] = useState<WorkContract[]>([]);
  const [selection, setSelection] = useState<Selection>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [checkinModal, setCheckinModal] = useState<CheckinDraft | null>(null);
  const [quietModal, setQuietModal] = useState<CheckinPreferences | null>(null);
  const [ascendOpen, setAscendOpen] = useState(false);
  const [ascendRole, setAscendRole] = useState("operations");
  const [ascendChannel, setAscendChannel] = useState("telegram");
  const [error, setError] = useState("");
  const [mutationError, setMutationError] = useState("");
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const details = useRef<HTMLElement>(null);
  const seriesSupportedRef = useRef(true);

  useEffect(() => {
    if (selection) {
      details.current?.scrollIntoView({ block: "start" });
      details.current?.focus({ preventScroll: true });
    }
    setAscendOpen(false);
  }, [selection]);

  const range = useMemo(() => calendarRange(anchor, view), [anchor, view]);
  const from = range.start.toISOString(),
    to = range.end.toISOString();

  useEffect(() => {
    const controller = new AbortController();
    let inFlight = false;
    setLoading(true);
    setSnapshot(null);
    async function load() {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const rangeQuery = new URLSearchParams({ from, to });
        const checkinQuery = new URLSearchParams({ from, to, scope: "all" });
        const [next, work, nextSeries, nextCheckins] = await Promise.all([
          read<ScheduleSnapshot>(`/api/native/schedules?${rangeQuery}`, {
            signal: controller.signal,
          }),
          read<{ nodes: WorkContract[] }>("/api/work", {
            signal: controller.signal,
          }),
          seriesSupportedRef.current
            ? read<ScheduleSeriesSnapshot>(
                `/api/native/schedule-series?${rangeQuery}`,
                { signal: controller.signal },
              ).catch(() => null)
            : Promise.resolve<ScheduleSeriesSnapshot>({
                series: [],
                supported: false,
              }),
          read<CheckinListResponse>(`/api/checkins?${checkinQuery}`, {
            signal: controller.signal,
          }).catch(() => null),
        ]);
        if (!controller.signal.aborted) {
          setSnapshot(next);
          setContracts(work.nodes.filter((item) => item.kind === "work"));
          if (nextSeries?.supported === false) {
            seriesSupportedRef.current = false;
          }
          setSeriesSnapshot(nextSeries);
          if (nextCheckins) {
            setCheckins(nextCheckins.checkins || []);
            setCheckinOccurrences(nextCheckins.occurrences || []);
            if (nextCheckins.preferences) {
              setPreferences(nextCheckins.preferences);
            }
          }
          setError("");
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "Unable to load the calendar",
          );
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    const timer = setInterval(() => void load(), 10000);
    const visible = () => {
      if (document.visibilityState === "visible") void load();
    };
    addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    addEventListener("omos:host-event", visible);
    return () => {
      controller.abort();
      clearInterval(timer);
      removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      removeEventListener("omos:host-event", visible);
    };
  }, [from, to, refresh]);

  const schedules = snapshot?.schedules || [];
  const series = seriesSnapshot?.series || [];

  const unifiedItems = useMemo(
    () =>
      buildUnifiedCalendarItems({
        schedules,
        series,
        checkins,
        occurrences: checkinOccurrences,
        fromMs: range.start.getTime(),
        toMs: range.end.getTime(),
      }),
    [schedules, series, checkins, checkinOccurrences, range.start, range.end],
  );

  const grouped = useMemo(() => unifiedItemsByDay(unifiedItems), [unifiedItems]);

  const activeSchedule =
    selection?.kind === "work_contract"
      ? schedules.find((item) => item.id === selection.id)
      : undefined;
  const activeSeries =
    selection?.kind === "recurring_series"
      ? series.find((item) => item.id === selection.id)
      : undefined;
  const activeCheckin =
    selection?.kind === "checkin"
      ? checkins.find((item) => item.id === selection.id)
      : undefined;

  const contract = contracts.find((item) => item.id === activeSchedule?.task);
  const eligible = contracts.filter(
    (item) =>
      item.content.schedulable ??
      !["completed", "publishing", "needs_attention"].includes(
        item.content.status,
      ),
  );

  function selectItem(item: UnifiedCalendarItem) {
    setMutationError("");
    if (item.kind === "work_contract") {
      setSelection({ kind: "work_contract", id: item.id });
    } else if (item.kind === "recurring_series") {
      setSelection({ kind: "recurring_series", id: item.id });
    } else {
      setSelection({ kind: "checkin", id: item.id });
    }
  }

  function isSelected(item: UnifiedCalendarItem): boolean {
    if (!selection) return false;
    if (item.kind === "work_contract") {
      return selection.kind === "work_contract" && selection.id === item.id;
    }
    if (item.kind === "recurring_series") {
      return selection.kind === "recurring_series" && selection.id === item.id;
    }
    return selection.kind === "checkin" && selection.id === item.id;
  }

  function openEditor(schedule?: Schedule, date?: Date) {
    if (!snapshot) return;
    setMutationError("");
    const proposed = date
      ? new Date(date.getFullYear(), date.getMonth(), date.getDate(), 9)
      : new Date(Date.now() + 3600000);
    const time = localTimeValue(schedule?.at_ms ?? proposed.getTime());
    const choices = scheduleInstants(time);
    setEditor({
      schedule,
      revision: snapshot.revision,
      task: schedule?.task || eligible[0]?.id || "",
      time,
      occurrence:
        schedule &&
        choices.length > 1 &&
        Math.floor(schedule.at_ms / 60000) === choices.at(-1)! / 60000
          ? "later"
          : "earlier",
    });
  }

  async function mutate(action: "add" | "move" | "cancel", draft?: Editor) {
    if (!snapshot || pending) return;
    setPending(true);
    setMutationError("");
    try {
      await read<ScheduleSnapshot>("/api/native/schedules", {
        method: "POST",
        body: JSON.stringify({
          action,
          revision: draft?.revision || snapshot.revision,
          ...(action === "add"
            ? { task: draft?.task }
            : { id: draft?.schedule?.id || activeSchedule?.id }),
          ...(action === "cancel"
            ? {}
            : { at: scheduleInstant(draft!.time, draft!.occurrence) }),
        }),
      });
      setEditor(null);
      setNotice(
        action === "cancel"
          ? "Scheduled start cancelled."
          : action === "move"
            ? "Scheduled start moved."
            : "Work scheduled.",
      );
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error
          ? cause.message
          : "Unable to change this schedule",
      );
    } finally {
      setPending(false);
    }
  }

  async function mutateSeries(action: "pause" | "resume" | "skip" | "cancel") {
    if (!activeSeries || pending) return;
    setPending(true);
    setMutationError("");
    try {
      await read<ScheduleSeriesSnapshot>("/api/native/schedule-series", {
        method: "POST",
        body: JSON.stringify({
          action,
          id: activeSeries.id,
          revision: seriesSnapshot?.revision || snapshot?.revision || "0",
        }),
      });
      setNotice(`Recurring series ${action}d.`);
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error
          ? cause.message
          : "Unable to update recurring series",
      );
    } finally {
      setPending(false);
    }
  }

  async function submitCheckin(draft: CheckinDraft) {
    if (pending) return;
    setPending(true);
    setMutationError("");
    try {
      const payload: Record<string, unknown> = {
        title: draft.title.trim(),
        message: draft.message.trim(),
        ...(draft.topic.trim() ? { topic: draft.topic.trim() } : {}),
        channel: draft.channel,
        urgent: draft.urgent,
        timezone,
      };
      const now = new Date();
      if (draft.preset === "2h") {
        payload.cadence = "once";
        payload.inMinutes = 120;
      } else if (draft.preset === "today_4pm") {
        const target = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate(),
          16,
          0,
          0,
          0,
        );
        if (target.getTime() <= now.getTime()) {
          target.setDate(target.getDate() + 1);
        }
        payload.cadence = "once";
        payload.at = target.toISOString();
      } else if (draft.preset === "tomorrow_9am") {
        const target = new Date(
          now.getFullYear(),
          now.getMonth(),
          now.getDate() + 1,
          9,
          0,
          0,
          0,
        );
        payload.cadence = "once";
        payload.at = target.toISOString();
      } else if (draft.preset === "weekdays_9am") {
        payload.cadence = "weekdays";
        payload.time = draft.wallTime || "09:00";
      } else if (draft.preset === "custom_cron") {
        payload.cadence = "cron";
        payload.cron = draft.cron.trim();
      } else {
        payload.cadence = draft.cadence;
        if (draft.cadence === "once") {
          payload.at = scheduleInstant(draft.time, "earlier");
        } else if (draft.cadence === "cron") {
          payload.cron = draft.cron.trim();
        } else {
          payload.time = draft.wallTime || "09:00";
        }
      }

      const res = await read<{ checkin: CheckinRecord }>("/api/checkins", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setCheckinModal(null);
      setNotice("Check-in scheduled privately in your workspace.");
      if (res?.checkin?.id) {
        setSelection({ kind: "checkin", id: res.checkin.id });
      }
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error
          ? cause.message
          : "Unable to create check-in",
      );
    } finally {
      setPending(false);
    }
  }

  async function savePreferences(nextPrefs: CheckinPreferences) {
    if (pending) return;
    setPending(true);
    setMutationError("");
    try {
      const res = await read<{ preferences: CheckinPreferences }>(
        "/api/checkins/preferences",
        {
          method: "PUT",
          body: JSON.stringify({
            timezone: nextPrefs.timezone || timezone,
            defaultChannel: nextPrefs.defaultChannel,
            autoCheckinsEnabled: nextPrefs.autoCheckinsEnabled,
            personalQuietHours: nextPrefs.personalQuietHours,
          }),
        },
      );
      if (res?.preferences) setPreferences(res.preferences);
      setQuietModal(null);
      setNotice("Quiet hours & check-in preferences updated.");
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error
          ? cause.message
          : "Unable to save preferences",
      );
    } finally {
      setPending(false);
    }
  }

  async function snoozeCheckin(id: string, preset: "2h" | "tomorrow_9am") {
    if (pending) return;
    setPending(true);
    setMutationError("");
    try {
      await read(`/api/checkins/${encodeURIComponent(id)}/snooze`, {
        method: "POST",
        body: JSON.stringify({ preset }),
      });
      setNotice(
        preset === "2h"
          ? "Check-in snoozed for 2 hours."
          : "Check-in snoozed until tomorrow at 9:00 AM.",
      );
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error ? cause.message : "Unable to snooze check-in",
      );
    } finally {
      setPending(false);
    }
  }

  async function toggleCheckinPause(checkin: CheckinRecord) {
    if (pending) return;
    setPending(true);
    setMutationError("");
    const nextStatus = checkin.status === "paused" ? "active" : "paused";
    try {
      await read(`/api/checkins/${encodeURIComponent(checkin.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ status: nextStatus }),
      });
      setNotice(
        nextStatus === "paused" ? "Check-in paused." : "Check-in resumed.",
      );
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error ? cause.message : "Unable to update check-in",
      );
    } finally {
      setPending(false);
    }
  }

  async function ascendActiveCheckin() {
    if (!activeCheckin || pending) return;
    setPending(true);
    setMutationError("");
    try {
      await read(
        `/api/checkins/${encodeURIComponent(activeCheckin.id)}/ascend`,
        {
          method: "POST",
          body: JSON.stringify({
            teamRole: ascendRole.trim() || "operations",
            targetChannel: ascendChannel.trim() || "telegram",
          }),
        },
      );
      setAscendOpen(false);
      setNotice("Check-in ascended to the Company Fleet.");
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error
          ? cause.message
          : "Unable to ascend check-in",
      );
    } finally {
      setPending(false);
    }
  }

  async function cancelCheckin(id: string) {
    if (pending) return;
    setPending(true);
    setMutationError("");
    try {
      await read(`/api/checkins/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      setSelection(null);
      setNotice("Check-in cancelled.");
      setRefresh((value) => value + 1);
    } catch (cause) {
      setMutationError(
        cause instanceof Error ? cause.message : "Unable to cancel check-in",
      );
    } finally {
      setPending(false);
    }
  }

  const heading =
    view === "week"
      ? `${range.start.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${range.days[6].toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`
      : anchor.toLocaleDateString(undefined, {
          month: "long",
          year: "numeric",
        });

  const quietSummary = preferences.personalQuietHours.enabled
    ? `Quiet ${preferences.personalQuietHours.start}–${preferences.personalQuietHours.end}`
    : "Quiet Hours Off";

  return (
    <div
      className="admin-page calendar-page"
      data-ui-source="ui/src/components/native/calendar.tsx"
    >
      <div className="admin-topline">
        <span>
          <CalendarDays size={15} /> YOUR WORKSPACE
        </span>
      </div>
      <header className="admin-heading">
        <div>
          <h1>Calendar</h1>
          <p>
            Work contracts, recurring series, and proactive check-ins in{" "}
            {timezone}.
          </p>
        </div>
        <div className="calendar-header-actions">
          <button
            className="workspace-button calendar-secondary"
            disabled={pending}
            onClick={() => {
              setMutationError("");
              setQuietModal(preferences);
            }}
            title="Configure personal quiet hours and automatic check-ins"
          >
            <Moon size={14} /> {quietSummary}
          </button>
          <button
            className="workspace-button calendar-accent"
            disabled={pending}
            onClick={() => {
              setMutationError("");
              setCheckinModal(
                defaultCheckinDraft(undefined, preferences.defaultChannel),
              );
            }}
          >
            <Bell size={14} /> + Get Back to Me
          </button>
          <button
            className="workspace-button calendar-primary"
            disabled={!snapshot || !eligible.length || pending}
            onClick={() => openEditor()}
          >
            <Plus size={15} /> Schedule work
          </button>
        </div>
      </header>
      <div className="calendar-toolbar">
        <div className="calendar-date-controls">
          <button
            aria-label="Previous period"
            onClick={() => setAnchor(moveAnchor(anchor, view, -1))}
          >
            <ChevronLeft size={17} />
          </button>
          <button onClick={() => setAnchor(new Date())}>Today</button>
          <button
            aria-label="Next period"
            onClick={() => setAnchor(moveAnchor(anchor, view, 1))}
          >
            <ChevronRight size={17} />
          </button>
          <h2 aria-live="polite">{heading}</h2>
        </div>
        <div className="calendar-legend" aria-label="Calendar item types">
          <span className="calendar-pill calendar-pill-work_contract">
            Work Contract
          </span>
          <span className="calendar-pill calendar-pill-recurring_series">
            Recurring Series
          </span>
          <span className="calendar-pill calendar-pill-scheduled_checkin">
            Scheduled Check-In
          </span>
          <span className="calendar-pill calendar-pill-auto_checkin">
            Auto Check-In
          </span>
        </div>
        <div className="calendar-views" role="group" aria-label="Calendar view">
          {(["month", "week", "agenda"] as const).map((item) => (
            <button
              key={item}
              aria-pressed={view === item}
              onClick={() => setView(item)}
            >
              {item[0].toUpperCase() + item.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {error && (
        <div className="calendar-error" role="alert">
          {error}{" "}
          <button
            className="workspace-button"
            onClick={() => setRefresh((value) => value + 1)}
          >
            Refresh
          </button>
        </div>
      )}
      <p className="calendar-notice" role="status">
        {loading
          ? "Loading calendar…"
          : notice ||
            (unifiedItems.length
              ? `${unifiedItems.length} ${unifiedItems.length === 1 ? "item" : "items"} in this view`
              : "Nothing scheduled in this period.")}
      </p>
      {!loading &&
        snapshot &&
        !eligible.length &&
        !unifiedItems.length && (
          <p className="calendar-empty">
            Schedule a personal follow-up with <strong>+ Get Back to Me</strong>{" "}
            or create a work contract in your conversation.{" "}
            <Link href="/work">View work</Link>
          </p>
        )}
      {view === "agenda" ? (
        <div className="calendar-agenda">
          {Array.from(grouped, ([day, items]) => (
            <section key={day}>
              <h3>{fullDay.format(new Date(items[0].at_ms))}</h3>
              {items.map((item) => (
                <CalendarEventCard
                  key={item.key}
                  item={item}
                  selected={isSelected(item)}
                  onSelect={() => selectItem(item)}
                />
              ))}
            </section>
          ))}
        </div>
      ) : (
        <div className="calendar-scroll">
          <div
            className={`calendar-grid calendar-${view}`}
            aria-label={`${view} calendar`}
          >
            {range.days.slice(0, 7).map((day) => (
              <div className="calendar-weekday" key={dateKey(day)}>
                {day.toLocaleDateString(undefined, { weekday: "short" })}
              </div>
            ))}
            {range.days.map((day) => (
              <section
                className={`calendar-day ${day.getMonth() !== anchor.getMonth() && view === "month" ? "calendar-outside" : ""} ${dateKey(day) === dateKey(new Date()) ? "calendar-today" : ""}`}
                key={dateKey(day)}
                aria-label={fullDay.format(day)}
              >
                <div className="calendar-day-heading">
                  <time dateTime={dateKey(day)}>{day.getDate()}</time>
                  <button
                    disabled={pending}
                    aria-label={`Add check-in or schedule on ${fullDay.format(day)}`}
                    onClick={() => {
                      if (snapshot && eligible.length) {
                        openEditor(undefined, day);
                      } else {
                        setCheckinModal(
                          defaultCheckinDraft(day, preferences.defaultChannel),
                        );
                      }
                    }}
                  >
                    <Plus size={14} />
                  </button>
                </div>
                {(grouped.get(dateKey(day)) || []).map((item) => (
                  <CalendarEventCard
                    key={item.key}
                    item={item}
                    selected={isSelected(item)}
                    onSelect={() => selectItem(item)}
                  />
                ))}
              </section>
            ))}
          </div>
        </div>
      )}

      {/* Work Contract Detail Panel */}
      {activeSchedule && (
        <section
          ref={details}
          tabIndex={-1}
          className="admin-panel calendar-details"
          aria-label="Scheduled work details"
        >
          <div className="calendar-detail-heading">
            <div>
              <div className="calendar-detail-badges">
                <span className="calendar-pill calendar-pill-work_contract">
                  Work Contract
                </span>
                <StatusBadge state={activeSchedule.state} />
              </div>
              <h2>{activeSchedule.objective}</h2>
              <Link href={`/work/${encodeURIComponent(activeSchedule.task)}`}>
                Open work contract
              </Link>
            </div>
            <button
              className="calendar-close"
              aria-label="Close scheduled work details"
              onClick={() => setSelection(null)}
            >
              <X size={18} />
            </button>
          </div>
          {contract?.content.conversationId && (
            <p className="calendar-conversation">
              <Link
                href={`/chat/${encodeURIComponent(contract.content.conversationId)}`}
              >
                {activeSchedule.state === "waiting"
                  ? "Continue in conversation"
                  : "Open conversation"}
              </Link>
            </p>
          )}
          <dl className="calendar-facts">
            <div>
              <dt>Scheduled start</dt>
              <dd>{dateFormat.format(activeSchedule.at_ms)}</dd>
            </div>
            <div>
              <dt>Contract version</dt>
              <dd>
                {activeSchedule.definition?.version ??
                  activeSchedule.contract_version}
              </dd>
              {activeSchedule.execution_contract_version != null &&
                activeSchedule.execution_contract_version !==
                  activeSchedule.contract_version && (
                  <dd>
                    Last start used v{activeSchedule.execution_contract_version}
                  </dd>
                )}
            </div>
            <div>
              <dt>Actual start</dt>
              <dd>
                {activeSchedule.started_ms != null
                  ? dateFormat.format(activeSchedule.started_ms)
                  : "Has not started"}
              </dd>
            </div>
            <div>
              <dt>Actual finish</dt>
              <dd>
                {activeSchedule.finished_ms != null
                  ? dateFormat.format(activeSchedule.finished_ms)
                  : "Has not finished"}
              </dd>
            </div>
          </dl>
          {activeSchedule.reason && (
            <p className="calendar-reason">{activeSchedule.reason}</p>
          )}
          {mutationError && !editor && (
            <p className="calendar-error" role="alert">
              {mutationError}
            </p>
          )}
          {editableSchedule(activeSchedule) && (
            <div className="calendar-actions">
              <button
                className="workspace-button"
                disabled={
                  pending ||
                  ["accepted", "publication_pending", "conflict"].includes(
                    activeSchedule.task_state,
                  )
                }
                onClick={() => openEditor(activeSchedule)}
              >
                {["waiting", "failed"].includes(activeSchedule.state)
                  ? "Schedule continuation"
                  : "Move start"}
              </button>
              <button
                className="workspace-button"
                disabled={pending}
                onClick={() => void mutate("cancel")}
              >
                Cancel scheduled start
              </button>
            </div>
          )}
          <div className="calendar-contract">
            <h3>Current requirements</h3>
            <p>
              {activeSchedule.definition?.objective ||
                contract?.content.intent ||
                activeSchedule.objective}
            </p>
            <ul>
              {activeSchedule.definition
                ? activeSchedule.definition.obligations.map((obligation) => (
                    <li key={obligation.id}>{obligation.description}</li>
                  ))
                : contract?.content.steps?.map((step, index) => (
                    <li key={index}>{step.label}</li>
                  ))}
            </ul>
            {!!(activeSchedule.amendments || contract?.content.amendments)
              ?.length && (
              <details>
                <summary>User updates to this contract</summary>
                <ol>
                  {(
                    activeSchedule.amendments || contract?.content.amendments
                  )?.map((update, index) => (
                    <li key={index}>{update}</li>
                  ))}
                </ol>
              </details>
            )}
            {contract && (
              <RetainedFiles
                title="Published evidence"
                paths={contract.content.evidencePaths || []}
              />
            )}
            <PublishedResults
              key={activeSchedule.task}
              task={activeSchedule.task}
              state={activeSchedule.state}
            />
          </div>
          <details className="calendar-history">
            <summary>Schedule history</summary>
            <ol>
              {activeSchedule.history?.map((entry, index) => (
                <li key={index}>
                  <strong>{entry.kind.replaceAll("_", " ")}</strong> ·{" "}
                  {dateFormat.format(entry.at_ms)}
                  <small>
                    Scheduled for {dateFormat.format(entry.scheduled_ms)} ·
                    Contract v{entry.contract_version}
                  </small>
                  {entry.reason && <small>{entry.reason}</small>}
                </li>
              ))}
            </ol>
          </details>
        </section>
      )}

      {/* Recurring Series Detail Panel */}
      {activeSeries && (
        <section
          ref={details}
          tabIndex={-1}
          className="admin-panel calendar-details"
          aria-label="Recurring series details"
        >
          <div className="calendar-detail-heading">
            <div>
              <div className="calendar-detail-badges">
                <span className="calendar-pill calendar-pill-recurring_series">
                  <Repeat size={11} /> Recurring Series
                </span>
                <StatusBadge state={activeSeries.state} />
              </div>
              <h2>
                {activeSeries.title ||
                  activeSeries.objective ||
                  activeSeries.id}
              </h2>
              {activeSeries.task && (
                <Link href={`/work/${encodeURIComponent(activeSeries.task)}`}>
                  Open work contract
                </Link>
              )}
            </div>
            <button
              className="calendar-close"
              aria-label="Close recurring series details"
              onClick={() => setSelection(null)}
            >
              <X size={18} />
            </button>
          </div>
          <dl className="calendar-facts">
            <div>
              <dt>Cadence</dt>
              <dd>
                {activeSeries.cron ||
                  activeSeries.cadence ||
                  activeSeries.rrule ||
                  "Recurring"}
              </dd>
            </div>
            <div>
              <dt>Next run</dt>
              <dd>
                {activeSeries.next_at_ms
                  ? dateFormat.format(activeSeries.next_at_ms)
                  : "None scheduled"}
              </dd>
            </div>
            <div>
              <dt>Timezone</dt>
              <dd>{activeSeries.timezone || timezone}</dd>
            </div>
            <div>
              <dt>Status</dt>
              <dd>{activeSeries.state}</dd>
            </div>
          </dl>
          {activeSeries.reason && (
            <p className="calendar-reason">{activeSeries.reason}</p>
          )}
          {mutationError && (
            <p className="calendar-error" role="alert">
              {mutationError}
            </p>
          )}
          {activeSeries.state !== "cancelled" &&
            activeSeries.state !== "completed" && (
              <div className="calendar-actions">
                <button
                  className="workspace-button"
                  disabled={pending}
                  onClick={() =>
                    void mutateSeries(
                      activeSeries.state === "paused" ? "resume" : "pause",
                    )
                  }
                >
                  {activeSeries.state === "paused"
                    ? "Resume series"
                    : "Pause series"}
                </button>
                <button
                  className="workspace-button"
                  disabled={pending}
                  onClick={() => void mutateSeries("skip")}
                >
                  Skip next
                </button>
                <button
                  className="workspace-button"
                  disabled={pending}
                  onClick={() => void mutateSeries("cancel")}
                >
                  Cancel series
                </button>
              </div>
            )}
        </section>
      )}

      {/* Check-In Detail Panel (Scheduled & Auto) */}
      {activeCheckin && (
        <section
          ref={details}
          tabIndex={-1}
          className="admin-panel calendar-details"
          aria-label="Check-in details"
        >
          <div className="calendar-detail-heading">
            <div>
              <div className="calendar-detail-badges">
                <span
                  className={`calendar-pill calendar-pill-${activeCheckin.source === "auto" ? "auto_checkin" : "scheduled_checkin"}`}
                >
                  {activeCheckin.source === "auto" ? (
                    <>
                      <Sparkles size={11} /> Auto Check-In
                    </>
                  ) : (
                    <>
                      <Bell size={11} /> Scheduled Check-In
                    </>
                  )}
                </span>
                <span
                  className={`calendar-scope-badge calendar-scope-${activeCheckin.scope}`}
                >
                  {activeCheckin.scope === "company" ? (
                    <>
                      <Building2 size={11} /> Company Fleet
                      {activeCheckin.teamRole
                        ? ` · ${activeCheckin.teamRole}`
                        : ""}
                    </>
                  ) : (
                    "Local · Private"
                  )}
                </span>
                {activeCheckin.urgent && (
                  <span className="calendar-urgent-badge">Urgent</span>
                )}
                <StatusBadge
                  state={
                    activeCheckin.heldReason ? "held" : activeCheckin.status
                  }
                />
              </div>
              <h2>{activeCheckin.title}</h2>
              {activeCheckin.taskId && (
                <Link
                  href={`/work/${encodeURIComponent(activeCheckin.taskId)}`}
                >
                  Linked work: {activeCheckin.taskId}
                </Link>
              )}
            </div>
            <button
              className="calendar-close"
              aria-label="Close check-in details"
              onClick={() => setSelection(null)}
            >
              <X size={18} />
            </button>
          </div>
          {activeCheckin.latestSummary &&
            activeCheckin.latestSummary !== activeCheckin.title && (
              <p className="calendar-reason">{activeCheckin.latestSummary}</p>
            )}
          <dl className="calendar-facts">
            <div>
              <dt>Next check-in</dt>
              <dd>
                {activeCheckin.nextRunAtMs
                  ? dateFormat.format(activeCheckin.nextRunAtMs)
                  : "None scheduled"}
              </dd>
            </div>
            <div>
              <dt>Cadence</dt>
              <dd>{formatCheckinCadence(activeCheckin)}</dd>
            </div>
            <div>
              <dt>Channel</dt>
              <dd>
                {activeCheckin.scope === "company" &&
                activeCheckin.targetChannel
                  ? activeCheckin.targetChannel
                  : activeCheckin.channel}
              </dd>
            </div>
            <div>
              <dt>Deliveries</dt>
              <dd>
                {activeCheckin.deliveryCount} sent
                {activeCheckin.suppressedCount > 0
                  ? ` · ${activeCheckin.suppressedCount} silent (unchanged)`
                  : ""}
              </dd>
            </div>
          </dl>
          {activeCheckin.heldUntil && (
            <p className="calendar-editor-hint">
              Held ({activeCheckin.heldReason?.replaceAll("_", " ")}) until{" "}
              {dateFormat.format(Date.parse(activeCheckin.heldUntil))}.
            </p>
          )}
          {mutationError && !checkinModal && !quietModal && (
            <p className="calendar-error" role="alert">
              {mutationError}
            </p>
          )}
          {activeCheckin.status !== "cancelled" && (
            <div className="calendar-actions calendar-actions-wrap">
              <button
                className="workspace-button"
                disabled={pending}
                onClick={() => void snoozeCheckin(activeCheckin.id, "2h")}
              >
                <Clock size={13} /> Snooze 2h
              </button>
              <button
                className="workspace-button"
                disabled={pending}
                onClick={() =>
                  void snoozeCheckin(activeCheckin.id, "tomorrow_9am")
                }
              >
                Tomorrow 9am
              </button>
              <button
                className="workspace-button"
                disabled={pending}
                onClick={() => void toggleCheckinPause(activeCheckin)}
              >
                {activeCheckin.status === "paused" ? "Resume" : "Pause"}
              </button>
              {activeCheckin.scope === "local" && (
                <button
                  className="workspace-button calendar-ascend-trigger"
                  disabled={pending}
                  onClick={() => setAscendOpen((open) => !open)}
                >
                  <Building2 size={13} /> Ascend to Company Fleet
                </button>
              )}
              <button
                className="workspace-button calendar-danger-btn"
                disabled={pending}
                onClick={() => void cancelCheckin(activeCheckin.id)}
              >
                Cancel
              </button>
            </div>
          )}

          {ascendOpen && activeCheckin.scope === "local" && (
            <div className="calendar-ascend-box">
              <h3>Ascend to Company Fleet</h3>
              <p>
                Promoting this check-in moves it from your private local
                workspace into the shared Company Fleet. Once ascended, it obeys
                company work hours (Mon–Fri 09:00–18:00), supports offboarding
                reassignment, and reports aggregate delivery health to Fleet
                Admin (your other local check-ins remain strictly private).
              </p>
              <div className="calendar-ascend-fields">
                <label>
                  Team role
                  <input
                    type="text"
                    value={ascendRole}
                    onChange={(event) => setAscendRole(event.target.value)}
                    placeholder="e.g. operations, sales, engineering"
                  />
                </label>
                <label>
                  Target channel
                  <select
                    value={ascendChannel}
                    onChange={(event) => setAscendChannel(event.target.value)}
                  >
                    <option value="telegram">Telegram</option>
                    <option value="web">Web</option>
                    <option value="slack">Slack</option>
                  </select>
                </label>
              </div>
              <div className="calendar-actions">
                <button
                  className="workspace-button"
                  disabled={pending}
                  onClick={() => setAscendOpen(false)}
                >
                  Keep Local
                </button>
                <button
                  className="workspace-button calendar-primary"
                  disabled={pending || !ascendRole.trim()}
                  onClick={() => void ascendActiveCheckin()}
                >
                  {pending ? "Ascending…" : "Confirm Ascension"}
                </button>
              </div>
            </div>
          )}

          {activeCheckin.history?.length > 0 && (
            <details className="calendar-history">
              <summary>Check-in history</summary>
              <ol>
                {activeCheckin.history.map((entry, index) => (
                  <li key={index}>
                    <strong>{entry.kind.replaceAll("_", " ")}</strong> ·{" "}
                    {dateFormat.format(Date.parse(entry.at))}
                    {entry.detail && <small>{entry.detail}</small>}
                  </li>
                ))}
              </ol>
            </details>
          )}
        </section>
      )}

      {editor && (
        <ScheduleEditor
          editor={editor}
          contracts={eligible}
          pending={pending}
          error={mutationError}
          onChange={setEditor}
          onClose={() => {
            if (!pending) setEditor(null);
          }}
          onSubmit={() => void mutate(editor.schedule ? "move" : "add", editor)}
        />
      )}

      {checkinModal && (
        <CheckinModal
          draft={checkinModal}
          pending={pending}
          error={mutationError}
          onChange={setCheckinModal}
          onClose={() => {
            if (!pending) setCheckinModal(null);
          }}
          onSubmit={() => void submitCheckin(checkinModal)}
        />
      )}

      {quietModal && (
        <QuietHoursModal
          prefs={quietModal}
          pending={pending}
          error={mutationError}
          onChange={setQuietModal}
          onClose={() => {
            if (!pending) setQuietModal(null);
          }}
          onSubmit={() => void savePreferences(quietModal)}
        />
      )}
    </div>
  );
}

function StatusBadge({ state }: { state: string }) {
  return (
    <span className={`calendar-status calendar-state-${state}`}>
      {state.replaceAll("_", " ")}
    </span>
  );
}

function CalendarEventCard({
  item,
  selected,
  onSelect,
}: {
  item: UnifiedCalendarItem;
  selected: boolean;
  onSelect: () => void;
}) {
  const kindClass = `calendar-kind-${item.kind}`;
  const stateClass = `calendar-event-${item.state}`;
  const kindLabel = kindBadgeLabel(item);
  return (
    <button
      className={`calendar-event ${kindClass} ${stateClass} ${item.projected ? "calendar-event-projected" : ""}`}
      aria-pressed={selected}
      onClick={onSelect}
      title={`${item.title} · ${kindLabel} · ${item.state}`}
    >
      <span>
        <time dateTime={new Date(item.at_ms).toISOString()}>
          {timeFormat.format(item.at_ms)}
        </time>
        <span className={`calendar-chip calendar-chip-${item.kind}`}>
          {kindLabel}
        </span>
        {item.scope === "company" && (
          <span className="calendar-chip calendar-chip-company">Company</span>
        )}
        {item.urgent && (
          <span className="calendar-chip calendar-chip-urgent">Urgent</span>
        )}
        {item.kind === "work_contract" && <StatusBadge state={item.state} />}
      </span>
      <strong>{item.title}</strong>
    </button>
  );
}

function RetainedFiles({ title, paths }: { title: string; paths: string[] }) {
  const [opened, setOpened] = useState<string | null>(null);
  return paths.length > 0 ? (
    <details>
      <summary>
        {title} ({paths.length})
      </summary>
      {paths.map((path) => (
        <div className="calendar-file" key={path}>
          {opened === path ? (
            <FileView path={path} />
          ) : (
            <button
              className="workspace-button"
              onClick={() => setOpened(path)}
            >
              {path}
            </button>
          )}
        </div>
      ))}
    </details>
  ) : null;
}

function PublishedResults({ task, state }: { task: string; state: string }) {
  const [records, setRecords] = useState<PublishedResult[]>([]);
  const [next, setNext] = useState<number | null>(0);
  const [opened, setOpened] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [bounded, setBounded] = useState(false);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const cursor = useRef<{ next: number | null; revision?: string }>({
    next: 0,
  });
  async function load() {
    if (cursor.current.next === null || request.current) return;
    const epoch = generation.current;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await read<{
        revision: string;
        data: { records: ResultRecord[]; next_offset: number | null };
      }>(publishedResultsUrl(cursor.current.next, cursor.current.revision), {
        signal: controller.signal,
      });
      if (epoch !== generation.current || controller.signal.aborted) return;
      cursor.current = {
        next: response.data.next_offset,
        revision: response.revision,
      };
      setRecords((previous) =>
        mergePublishedResults(
          previous,
          publishedResults(response.data.records, task),
        ),
      );
      if (boundedPublicationReferences(response.data.records).length)
        setBounded(true);
      setNext(response.data.next_offset);
    } catch (cause) {
      if (epoch !== generation.current || controller.signal.aborted) return;
      if ((cause as { status?: number }).status === 409) {
        cursor.current = { next: 0 };
        setRecords([]);
        setNext(0);
        setBounded(false);
      }
      setError(
        cause instanceof Error
          ? cause.message
          : "Unable to load published results",
      );
    } finally {
      if (epoch === generation.current) {
        request.current = null;
        setBusy(false);
      }
    }
  }
  useEffect(() => {
    generation.current++;
    request.current?.abort();
    request.current = null;
    cursor.current = { next: 0 };
    setRecords([]);
    setNext(0);
    setBounded(false);
    setError("");
    setBusy(false);
    if (opened) void load();
    return () => {
      generation.current++;
      request.current?.abort();
      request.current = null;
    };
  }, [opened, state, task]);
  return (
    <details
      onToggle={(event) => {
        if (event.currentTarget.open && !opened) {
          setOpened(true);
        }
      }}
    >
      <summary>Published results</summary>
      {records.map((record) => (
        <article className="calendar-result" key={record.id}>
          <MessageResponse>{record.data.summary}</MessageResponse>
          <RetainedFiles
            title="Publication receipt"
            paths={[record.data.receipt]}
          />
        </article>
      ))}
      {opened && !busy && !records.length && !error && !bounded && (
        <p>
          {next === null
            ? "No published result yet."
            : "No result for this task in this page."}
        </p>
      )}
      {opened && bounded && (
        <p>
          Some publication summaries exceed this view's page limit. Their
          retained receipts require inspection before associating them with this
          work.
        </p>
      )}
      {error && (
        <p role="alert" className="calendar-error">
          {error}
        </p>
      )}
      {opened && next !== null && (
        <button
          className="workspace-button"
          disabled={busy}
          onClick={() => void load()}
        >
          {busy ? "Loading…" : error ? "Retry" : "Load more results"}
        </button>
      )}
    </details>
  );
}

function ScheduleEditor({
  editor,
  contracts,
  pending,
  error,
  onChange,
  onClose,
  onSubmit,
}: {
  editor: Editor;
  contracts: WorkContract[];
  pending: boolean;
  error: string;
  onChange: (editor: Editor) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const choices = scheduleInstants(editor.time);
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  return (
    <dialog
      className="calendar-editor"
      ref={dialog}
      aria-labelledby="schedule-editor-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <header>
          <h2 id="schedule-editor-title">
            {editor.schedule ? "Move scheduled start" : "Schedule work"}
          </h2>
          <button
            type="button"
            className="calendar-close"
            aria-label="Close schedule editor"
            disabled={pending}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        {editor.schedule ? (
          <p>{editor.schedule.objective}</p>
        ) : (
          <label>
            Work contract
            <select
              required
              value={editor.task}
              onChange={(event) =>
                onChange({ ...editor, task: event.target.value })
              }
            >
              {contracts.map((contract) => (
                <option value={contract.id} key={contract.id}>
                  {contract.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          Start time
          <input
            type="datetime-local"
            required
            value={editor.time}
            onChange={(event) =>
              onChange({
                ...editor,
                time: event.target.value,
                occurrence: "earlier",
              })
            }
          />
        </label>
        {choices.length > 1 && (
          <label>
            Clock change
            <select
              value={editor.occurrence}
              onChange={(event) =>
                onChange({
                  ...editor,
                  occurrence: event.target.value as "earlier" | "later",
                })
              }
            >
              <option value="earlier">
                First{" "}
                {new Date(choices[0]).toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                  timeZoneName: "short",
                })}
              </option>
              <option value="later">
                Second{" "}
                {new Date(choices.at(-1)!).toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                  timeZoneName: "short",
                })}
              </option>
            </select>
          </label>
        )}
        <p className="calendar-editor-hint">
          {timezone}. The workspace host starts this work when available and
          keeps unfinished work ready to continue.
        </p>
        {error && (
          <p className="calendar-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button
            type="button"
            className="workspace-button"
            disabled={pending}
            onClick={onClose}
          >
            Close
          </button>
          <button
            type="submit"
            className="workspace-button calendar-primary"
            disabled={pending || !editor.task}
          >
            {pending
              ? "Saving…"
              : editor.schedule
                ? "Move start"
                : "Schedule work"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function CheckinModal({
  draft,
  pending,
  error,
  onChange,
  onClose,
  onSubmit,
}: {
  draft: CheckinDraft;
  pending: boolean;
  error: string;
  onChange: (draft: CheckinDraft) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);

  const presets: { id: CheckinPreset; label: string }[] = [
    { id: "2h", label: "In 2 hours" },
    { id: "today_4pm", label: "Today 4:00 PM" },
    { id: "tomorrow_9am", label: "Tomorrow 9:00 AM" },
    { id: "weekdays_9am", label: "Weekdays 9:00 AM" },
    { id: "custom_time", label: "Custom date & time" },
    { id: "custom_cron", label: "Custom cron" },
  ];

  return (
    <dialog
      className="calendar-editor"
      ref={dialog}
      aria-labelledby="checkin-modal-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <header>
          <h2 id="checkin-modal-title">Get Back to Me</h2>
          <button
            type="button"
            className="calendar-close"
            aria-label="Close check-in dialog"
            disabled={pending}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <label>
          What should I check back on?
          <input
            type="text"
            required
            placeholder="e.g. Review client replies, Prepare weekly status brief"
            value={draft.title}
            onChange={(event) =>
              onChange({ ...draft, title: event.target.value })
            }
          />
        </label>

        <div className="calendar-presets" role="group" aria-label="When">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="calendar-preset-btn"
              aria-pressed={draft.preset === preset.id}
              onClick={() =>
                onChange({
                  ...draft,
                  preset: preset.id,
                  cadence:
                    preset.id === "weekdays_9am"
                      ? "weekdays"
                      : preset.id === "custom_cron"
                        ? "cron"
                        : "once",
                })
              }
            >
              {preset.label}
            </button>
          ))}
        </div>

        {draft.preset === "weekdays_9am" && (
          <label>
            Weekday time ({timezone})
            <input
              type="time"
              required
              value={draft.wallTime}
              onChange={(event) =>
                onChange({ ...draft, wallTime: event.target.value })
              }
            />
          </label>
        )}

        {draft.preset === "custom_time" && (
          <>
            <label>
              Cadence
              <select
                value={draft.cadence}
                onChange={(event) =>
                  onChange({
                    ...draft,
                    cadence: event.target.value as CheckinCadence,
                  })
                }
              >
                <option value="once">One-shot</option>
                <option value="daily">Daily</option>
                <option value="weekdays">Weekdays (Mon–Fri)</option>
                <option value="weekly">Weekly</option>
              </select>
            </label>
            {draft.cadence === "once" ? (
              <label>
                Date &amp; time
                <input
                  type="datetime-local"
                  required
                  value={draft.time}
                  onChange={(event) =>
                    onChange({ ...draft, time: event.target.value })
                  }
                />
              </label>
            ) : (
              <label>
                Time of day ({timezone})
                <input
                  type="time"
                  required
                  value={draft.wallTime}
                  onChange={(event) =>
                    onChange({ ...draft, wallTime: event.target.value })
                  }
                />
              </label>
            )}
          </>
        )}

        {draft.preset === "custom_cron" && (
          <label>
            5-field cron expression (min hour dom month dow)
            <input
              type="text"
              required
              placeholder="0 9 * * 1-5"
              value={draft.cron}
              onChange={(event) =>
                onChange({ ...draft, cron: event.target.value })
              }
            />
          </label>
        )}

        <label>
          Notes / context (optional)
          <input
            type="text"
            placeholder="Extra detail to include in the check-in brief"
            value={draft.message}
            onChange={(event) =>
              onChange({ ...draft, message: event.target.value })
            }
          />
        </label>

        <div className="calendar-modal-row">
          <label>
            Delivery channel
            <select
              value={draft.channel}
              onChange={(event) =>
                onChange({
                  ...draft,
                  channel: event.target.value as "telegram" | "web",
                })
              }
            >
              <option value="telegram">Telegram</option>
              <option value="web">Web</option>
            </select>
          </label>
          <label>
            Topic tag (optional)
            <input
              type="text"
              placeholder="e.g. hiring"
              value={draft.topic}
              onChange={(event) =>
                onChange({ ...draft, topic: event.target.value })
              }
            />
          </label>
        </div>

        <label className="calendar-checkbox">
          <input
            type="checkbox"
            checked={draft.urgent}
            onChange={(event) =>
              onChange({ ...draft, urgent: event.target.checked })
            }
          />
          <span>
            Urgent blocker (break through quiet hours for 2FA, CAPTCHA, or
            time-sensitive approval)
          </span>
        </label>

        <p className="calendar-editor-hint">
          Local-first by default: saved privately to your personal workspace.
          You can explicitly ascend it to the Company Fleet later if needed.
        </p>

        {error && (
          <p className="calendar-error" role="alert">
            {error}
          </p>
        )}

        <footer>
          <button
            type="button"
            className="workspace-button"
            disabled={pending}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="workspace-button calendar-primary"
            disabled={pending || !draft.title.trim()}
          >
            {pending ? "Scheduling…" : "Schedule Check-In"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}

function QuietHoursModal({
  prefs,
  pending,
  error,
  onChange,
  onClose,
  onSubmit,
}: {
  prefs: CheckinPreferences;
  pending: boolean;
  error: string;
  onChange: (prefs: CheckinPreferences) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);

  return (
    <dialog
      className="calendar-editor"
      ref={dialog}
      aria-labelledby="quiet-modal-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <header>
          <h2 id="quiet-modal-title">Quiet Hours &amp; Auto Check-Ins</h2>
          <button
            type="button"
            className="calendar-close"
            aria-label="Close quiet hours dialog"
            disabled={pending}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>

        <label className="calendar-checkbox">
          <input
            type="checkbox"
            checked={prefs.personalQuietHours.enabled}
            onChange={(event) =>
              onChange({
                ...prefs,
                personalQuietHours: {
                  ...prefs.personalQuietHours,
                  enabled: event.target.checked,
                },
              })
            }
          />
          <span>
            Enable personal quiet hours (routine check-ins wait until morning;
            urgent blockers still break through)
          </span>
        </label>

        {prefs.personalQuietHours.enabled && (
          <div className="calendar-modal-row">
            <label>
              Quiet start
              <input
                type="time"
                value={prefs.personalQuietHours.start}
                onChange={(event) =>
                  onChange({
                    ...prefs,
                    personalQuietHours: {
                      ...prefs.personalQuietHours,
                      start: event.target.value,
                    },
                  })
                }
              />
            </label>
            <label>
              Quiet end
              <input
                type="time"
                value={prefs.personalQuietHours.end}
                onChange={(event) =>
                  onChange({
                    ...prefs,
                    personalQuietHours: {
                      ...prefs.personalQuietHours,
                      end: event.target.value,
                    },
                  })
                }
              />
            </label>
          </div>
        )}

        <label className="calendar-checkbox">
          <input
            type="checkbox"
            checked={prefs.autoCheckinsEnabled}
            onChange={(event) =>
              onChange({
                ...prefs,
                autoCheckinsEnabled: event.target.checked,
              })
            }
          />
          <span>
            Enable Auto Check-Ins (&ldquo;just happens&rdquo; silent backoff on
            long-running work, staying quiet when nothing changed)
          </span>
        </label>

        <label>
          Default delivery channel
          <select
            value={prefs.defaultChannel}
            onChange={(event) =>
              onChange({
                ...prefs,
                defaultChannel: event.target.value as "telegram" | "web",
              })
            }
          >
            <option value="telegram">Telegram</option>
            <option value="web">Web</option>
          </select>
        </label>

        <p className="calendar-editor-hint">
          Timezone: {prefs.timezone || timezone}. Multiple due updates bundle
          into one concise brief.
        </p>

        {error && (
          <p className="calendar-error" role="alert">
            {error}
          </p>
        )}

        <footer>
          <button
            type="button"
            className="workspace-button"
            disabled={pending}
            onClick={onClose}
          >
            Close
          </button>
          <button
            type="submit"
            className="workspace-button calendar-primary"
            disabled={pending}
          >
            {pending ? "Saving…" : "Save Preferences"}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
