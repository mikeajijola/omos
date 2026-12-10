// Channel-agnostic HTTP primitives shared by the gateway routes and the UI
// adapter so both produce identical response and error shapes.
export function send(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(data));
}

export async function readBody(req, max = 6 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > max) throw Error("Request is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}

// Optimistic-concurrency and lifecycle conflicts keep their historical 409
// status on both the gateway and the UI channel.
const CONFLICT_CODES = [
  "TurnInProgress",
  "WorkspaceRevisionChanged",
  "TaskAlreadyScheduled",
  "ScheduleIsRunning",
  "ScheduleIsFinal",
];

export function errorStatus(error) {
  if (error && Number.isInteger(error.status)) return error.status;
  if (error && CONFLICT_CODES.includes(error.code)) return 409;
  return 400;
}

export function sendError(res, error) {
  if (res.headersSent) {
    res.end();
    return;
  }
  send(res, errorStatus(error), { error: error?.message || String(error) });
}
