// Only this adapter may translate editable calendar requests into host actions.
const identity = /^[A-Za-z0-9_.-]{1,160}$/;
const timestamp =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function identifier(value, name) {
  if (typeof value !== "string" || !identity.test(value))
    throw Error(`Select a valid ${name}`);
  return value;
}
function instant(value) {
  if (
    typeof value !== "string" ||
    !timestamp.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    throw Error("Choose a start time with an explicit timezone offset");
  const [year, month, day, hour, minute, second] = value
    .match(/\d+/g)
    .slice(0, 6)
    .map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const offset = value.match(/[+-](\d{2}):(\d{2})$/);
  const utc = Date.parse(value);
  if (
    year < 1970 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > days ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    (offset && (Number(offset[1]) > 23 || Number(offset[2]) > 59)) ||
    value.endsWith("-00:00") ||
    utc < 0 ||
    utc > 253402300799999
  )
    throw Error("Choose a valid calendar date and time");
  return value;
}

export function scheduleParams({ method, url, data = {} }) {
  const pathname = url.pathname;
  if (method === "GET" && pathname === "/api/native/schedules") {
    const params = { action: "list" };
    for (const field of ["from", "to"])
      if (url.searchParams.has(field))
        params[field] = instant(url.searchParams.get(field));
    if (
      params.from &&
      params.to &&
      Date.parse(params.from) >= Date.parse(params.to)
    )
      throw Error("The calendar range must end after it starts");
    return params;
  }
  if (method === "GET" && pathname.startsWith("/api/native/schedules/"))
    return {
      action: "show",
      id: identifier(
        pathname.slice("/api/native/schedules/".length),
        "schedule",
      ),
    };
  if (method !== "POST" || pathname !== "/api/native/schedules") return null;
  if (!data || !["add", "move", "cancel"].includes(data.action))
    throw Error("Select a scheduling action");
  if (
    typeof data.revision !== "string" ||
    !/^[A-Za-z0-9_.-]{1,160}$/.test(data.revision)
  )
    throw Error("Refresh the calendar before changing a schedule");
  const params = { action: data.action, revision: data.revision };
  if (data.action === "add")
    params.task = identifier(data.task, "work contract");
  else params.id = identifier(data.id, "schedule");
  if (data.action !== "cancel") params.at = instant(data.at);
  return params;
}

const SERIES_ACTIONS = [
  "add",
  "update",
  "pause",
  "resume",
  "skip",
  "move",
  "cancel",
];

function boundedString(value, name, max = 200) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw Error(`Enter a valid ${name}`);
  return value.trim();
}

export function scheduleSeriesParams({ method, url, data = {} }) {
  const pathname = url.pathname;
  if (method === "GET" && pathname === "/api/native/schedule-series") {
    const params = { action: "list" };
    for (const field of ["from", "to"])
      if (url.searchParams.has(field))
        params[field] = instant(url.searchParams.get(field));
    if (
      params.from &&
      params.to &&
      Date.parse(params.from) >= Date.parse(params.to)
    )
      throw Error("The calendar range must end after it starts");
    return params;
  }
  if (method === "GET" && pathname.startsWith("/api/native/schedule-series/"))
    return {
      action: "show",
      id: identifier(
        pathname.slice("/api/native/schedule-series/".length),
        "schedule series",
      ),
    };
  if (method !== "POST" || pathname !== "/api/native/schedule-series")
    return null;
  if (!data || !SERIES_ACTIONS.includes(data.action))
    throw Error("Select a recurring series action");
  if (
    typeof data.revision !== "string" ||
    !/^[A-Za-z0-9_.-]{1,160}$/.test(data.revision)
  )
    throw Error("Refresh the calendar before changing a recurring series");
  const params = { action: data.action, revision: data.revision };
  if (data.action === "add") {
    params.task = identifier(data.task, "work contract");
  } else {
    params.id = identifier(data.id, "schedule series");
  }
  if (data.action === "move") {
    params.at = instant(data.at);
  } else if (data.at !== undefined && data.at !== null && data.at !== "") {
    params.at = instant(data.at);
  }
  if (
    data.occurrence !== undefined &&
    data.occurrence !== null &&
    data.occurrence !== ""
  ) {
    params.occurrence = instant(data.occurrence);
  }
  if (data.cadence !== undefined && data.cadence !== null && data.cadence !== "")
    params.cadence = boundedString(data.cadence, "cadence", 64);
  if (data.cron !== undefined && data.cron !== null && data.cron !== "")
    params.cron = boundedString(data.cron, "cron expression", 120);
  if (data.rrule !== undefined && data.rrule !== null && data.rrule !== "")
    params.rrule = boundedString(data.rrule, "recurrence rule", 240);
  if (
    data.timezone !== undefined &&
    data.timezone !== null &&
    data.timezone !== ""
  )
    params.timezone = boundedString(data.timezone, "timezone", 80);
  if (data.title !== undefined && data.title !== null && data.title !== "")
    params.title = boundedString(data.title, "series title", 200);
  if (data.label !== undefined && data.label !== null && data.label !== "")
    params.label = boundedString(data.label, "series label", 200);
  return params;
}

export async function scheduleBridge(native, request) {
  const params = scheduleParams(request);
  if (params) {
    try {
      return await native.request("schedule", params);
    } catch (error) {
      const messages = {
        WorkspaceRevisionChanged:
          "The calendar changed. Refresh it, then reopen the schedule to review its latest start time.",
        TaskAlreadyScheduled:
          "This work already has a scheduled or unfinished start. Move that start to continue it.",
        TaskIsReadOnly:
          "This work is being published or has finished. Choose an unfinished work contract.",
        CannotScheduleChildTask:
          "Schedule the parent work contract to continue delegated work.",
        ScheduleIsRunning:
          "This work has started. Continue it through your conversation.",
        ScheduleIsFinal:
          "This schedule has finished or was cancelled. Create a new scheduled start.",
        InvalidScheduleTime: "Choose a valid start time from 1970 onwards.",
      };
      if (messages[error.code]) error.message = messages[error.code];
      throw error;
    }
  }

  const seriesParams = scheduleSeriesParams(request);
  if (!seriesParams) return null;
  try {
    return await native.request("schedule-series", seriesParams);
  } catch (error) {
    const code = String(error?.code || "");
    const msg = String(error?.message || "");
    const unsupported =
      code === "UnsupportedUiMethod" ||
      code === "MethodNotFound" ||
      code === "UnsupportedMethod" ||
      /UnsupportedUiMethod|UnsupportedMethod|MethodNotFound/i.test(msg);
    if (unsupported && request.method === "GET") {
      if (request.url?.pathname === "/api/native/schedule-series") {
        return {
          version: "omos.schedule-series/v1",
          revision: "",
          series: [],
          supported: false,
        };
      }
      if (request.url?.pathname?.startsWith("/api/native/schedule-series/")) {
        return {
          version: "omos.schedule-series/v1",
          revision: "",
          series: null,
          supported: false,
        };
      }
    }
    const messages = {
      WorkspaceRevisionChanged:
        "The calendar changed. Refresh it, then reopen the recurring series.",
      SeriesNotFound: "This recurring series no longer exists.",
      SeriesIsFinal:
        "This recurring series has ended or was cancelled. Create a new series.",
      TaskIsReadOnly:
        "This work is being published or has finished. Choose an unfinished work contract.",
      InvalidScheduleTime: "Choose a valid start time from 1970 onwards.",
      InvalidCron: "Choose a valid recurrence schedule.",
      UnsupportedUiMethod:
        "Recurring work series are not enabled on this workspace host yet.",
      MethodNotFound:
        "Recurring work series are not enabled on this workspace host yet.",
      UnsupportedMethod:
        "Recurring work series are not enabled on this workspace host yet.",
    };
    if (messages[error.code]) error.message = messages[error.code];
    throw error;
  }
}
