import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import {
  CheckinScheduler,
  SCHEDULE_CHECKIN_TOOL_SPEC,
  parseCronExpression,
  nextCronRunMs,
  evaluateDeliveryGate,
} from "../src/gateway/checkin-scheduler.mjs";
import {
  scheduleBridge,
  scheduleSeriesParams,
} from "../src/schedule-bridge.mjs";

const tempDirs = [];
async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omos-checkins-"));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createClock(iso) {
  let current = Date.parse(iso);
  return {
    now: () => current,
    set: (nextIso) => {
      current = typeof nextIso === "number" ? nextIso : Date.parse(nextIso);
    },
    advanceMinutes: (mins) => {
      current += mins * 60_000;
    },
  };
}

async function invokeHttp(scheduler, { method = "GET", path: reqPath, body = null, actorId = "local-owner", isAdmin = false }) {
  const payload = body !== null ? JSON.stringify(body) : "";
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.url = reqPath;
  req.headers = { "content-type": "application/json" };

  let status = 200;
  let headers = {};
  let rawBody = "";
  const res = {
    destroyed: false,
    writableEnded: false,
    writeHead(s, h) {
      status = s;
      headers = h;
    },
    end(chunk = "") {
      rawBody += chunk;
      this.writableEnded = true;
    },
  };
  const url = new URL(reqPath, "http://workspace.invalid");
  const handled = await scheduler.handleCheckinRequest(req, res, {
    url,
    actorId,
    isAdmin,
  });
  return {
    handled,
    status,
    headers,
    body: rawBody ? JSON.parse(rawBody) : null,
  };
}

test("local-first invariant, strict actor partitioning, and atomic persistence", async () => {
  const dir = await makeTempDir();
  const clock = createClock("2026-12-01T10:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // Default creation MUST be scope="local"
  const aliceChk = scheduler.createCheckin({
    actorId: "alice",
    title: "Private dentist reminder",
    inMinutes: 30,
  });
  assert.equal(aliceChk.scope, "local");
  assert.equal(aliceChk.actorId, "alice");
  assert.equal(aliceChk.source, "explicit");

  // Direct creation with scope="company" is rejected by Local-First invariant
  assert.throws(
    () =>
      scheduler.createCheckin({
        actorId: "alice",
        scope: "company",
        title: "Attempted bypass",
        inMinutes: 10,
      }),
    (err) => err.code === "LocalFirstViolation",
  );

  // Strict actor isolation
  assert.equal(scheduler.getCheckin(aliceChk.id, { actorId: "bob" }), null);
  assert.equal(scheduler.listCheckins({ actorId: "bob" }).checkins.length, 0);
  assert.throws(
    () => scheduler.snoozeCheckin(aliceChk.id, { preset: "2h", actorId: "bob" }),
    (err) => err.status === 403,
  );

  // Atomic persistence survives restart
  const reloaded = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });
  const fetched = reloaded.getCheckin(aliceChk.id, { actorId: "alice" });
  assert.equal(fetched.title, "Private dentist reminder");
  assert.equal(fetched.scope, "local");
});

test("explicit one-shot, recurring cadences, 5-field cron, and schedule_checkin AI tool", async () => {
  const dir = await makeTempDir();
  // Tue Dec 1 2026 08:00 UTC
  const clock = createClock("2026-12-01T08:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  assert.equal(SCHEDULE_CHECKIN_TOOL_SPEC.name, "schedule_checkin");
  assert.ok(SCHEDULE_CHECKIN_TOOL_SPEC.inputSchema.properties.cron);

  // 5-field cron parsing: 0 9 * * 1-5 (Mon-Fri 09:00 UTC)
  const parsed = parseCronExpression("0 9 * * 1-5");
  assert.ok(parsed.dows.has(1) && parsed.dows.has(5) && !parsed.dows.has(0));

  const nextTue = nextCronRunMs("0 9 * * 1-5", Date.parse("2026-12-01T08:00:00Z"), "UTC");
  assert.equal(new Date(nextTue).toISOString(), "2026-12-01T09:00:00.000Z");
  // Friday 09:00 -> skips weekend -> Monday 09:00
  const nextMon = nextCronRunMs("0 9 * * 1-5", Date.parse("2026-12-04T09:00:00Z"), "UTC");
  assert.equal(new Date(nextMon).toISOString(), "2026-12-07T09:00:00.000Z");

  // Create via AI tool
  const createdRes = scheduler.invokeScheduleCheckinTool("alice", {
    action: "create",
    title: "Morning brief",
    cadence: "cron",
    cron: "0 9 * * 1-5",
  });
  assert.equal(createdRes.ok, true);
  assert.equal(createdRes.checkin.scope, "local");
  assert.equal(createdRes.checkin.nextRunAt, "2026-12-01T09:00:00.000Z");

  // Projected occurrences across a full week (Tue..Fri + Mon = 5 weekday occurrences)
  const listed = scheduler.listCheckins({
    actorId: "alice",
    from: "2026-12-01T00:00:00Z",
    to: "2026-12-08T00:00:00Z",
  });
  assert.equal(listed.occurrences.length, 5);
  assert.equal(listed.occurrences[0].projected, false);
  assert.equal(listed.occurrences[1].projected, true);

  // Pause -> Resume -> Move -> Cancel via AI tool
  const paused = scheduler.invokeScheduleCheckinTool("alice", {
    action: "pause",
    id: createdRes.checkin.id,
  });
  assert.equal(paused.checkin.status, "paused");

  const resumed = scheduler.invokeScheduleCheckinTool("alice", {
    action: "resume",
    id: createdRes.checkin.id,
  });
  assert.equal(resumed.checkin.status, "active");

  const moved = scheduler.invokeScheduleCheckinTool("alice", {
    action: "move",
    id: createdRes.checkin.id,
    at: "2026-12-01T11:30:00Z",
  });
  assert.equal(moved.checkin.nextRunAt, "2026-12-01T11:30:00.000Z");

  const cancelled = scheduler.invokeScheduleCheckinTool("alice", {
    action: "cancel",
    id: createdRes.checkin.id,
  });
  assert.equal(cancelled.checkin.status, "cancelled");
});

test("autonomous 'just happens' backoff [20m, 120m, next morning 09:00], nothing-changed silence gate, and early completion", async () => {
  const dir = await makeTempDir();
  // Tue Dec 1 2026 10:00 UTC
  const clock = createClock("2026-12-01T10:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // 1. Long-running work starts -> auto check-in scheduled at +20m (10:20)
  const started = scheduler.recordWorkEvent({
    actorId: "mike",
    kind: "task_started",
    taskId: "deploy-prod",
    title: "Production DB migration",
    summary: "Starting schema migration batch 1/3",
  });
  assert.equal(started.checkin.scope, "local");
  assert.equal(started.checkin.source, "auto");
  assert.equal(started.checkin.nextRunAt, "2026-12-01T10:20:00.000Z");

  // 2. At 10:20 -> first check-in delivers, backs off +120m to 12:20
  clock.set("2026-12-01T10:20:00Z");
  const firstBatch = scheduler.tick();
  assert.equal(firstBatch.length, 1);
  assert.equal(firstBatch[0].items[0].source, "auto");
  let chk = scheduler.getCheckin(started.checkin.id, { actorId: "mike" });
  assert.equal(chk.backoffStep, 1);
  assert.equal(chk.nextRunAt, "2026-12-01T12:20:00.000Z");

  // 3. At 12:20 -> NOTHING CHANGED -> Worth-Interrupting Gate enforces SILENCE!
  // Quietly advances backoff to next morning 09:00 (2026-12-02T09:00:00Z)
  clock.set("2026-12-01T12:20:00Z");
  const silentBatch = scheduler.tick();
  assert.equal(silentBatch.length, 0);
  chk = scheduler.getCheckin(started.checkin.id, { actorId: "mike" });
  assert.equal(chk.suppressedCount, 1);
  assert.equal(chk.backoffStep, 2);
  assert.equal(chk.nextRunAt, "2026-12-02T09:00:00.000Z");

  // 4. Meaningful progress arrives -> next tick when due delivers the new summary
  clock.set("2026-12-01T13:00:00Z");
  scheduler.recordWorkEvent({
    actorId: "mike",
    kind: "task_progress",
    taskId: "deploy-prod",
    summary: "Batch 2/3 completed, 180k rows migrated",
  });

  // 5. Task finishes early at 13:15 -> immediately delivers completion and closes stale backoff timer!
  clock.set("2026-12-01T13:15:00Z");
  const completed = scheduler.recordWorkEvent({
    actorId: "mike",
    kind: "task_completed",
    taskId: "deploy-prod",
    title: "Production DB migration",
    summary: "All 3 batches migrated with zero errors",
  });
  assert.equal(completed.deliveries.length, 1);
  assert.match(completed.deliveries[0].message, /All 3 batches migrated/);
  chk = scheduler.getCheckin(started.checkin.id, { actorId: "mike" });
  assert.equal(chk.status, "completed");
  assert.equal(chk.nextRunAt, null);
});

test("personal quiet hours hold routine updates until morning while urgent blockers break through immediately", async () => {
  const dir = await makeTempDir();
  // Tue Dec 1 2026 23:00 UTC (inside default 22:00-07:30 quiet hours)
  const clock = createClock("2026-12-01T23:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // Routine check-in due at 23:00 -> held until 07:30 next morning
  const routine = scheduler.createCheckin({
    actorId: "mike",
    title: "Check LinkedIn inbox",
    at: "2026-12-01T23:00:00Z",
  });
  const heldBatch = scheduler.tick();
  assert.equal(heldBatch.length, 0);
  const afterHold = scheduler.getCheckin(routine.id, { actorId: "mike" });
  assert.equal(afterHold.heldReason, "quiet_hours");
  assert.equal(afterHold.nextRunAt, "2026-12-02T07:30:00.000Z");

  // Urgent human blocker (2FA / CAPTCHA) at 23:05 -> breaks through quiet hours immediately!
  clock.set("2026-12-01T23:05:00Z");
  const blocker = scheduler.recordWorkEvent({
    actorId: "mike",
    kind: "blocker_waiting",
    taskId: "okta-signin",
    title: "Okta 2FA needed",
    summary: "Approve push notification on phone",
    urgent: true,
  });
  assert.equal(blocker.deliveries.length, 1);
  assert.equal(blocker.deliveries[0].urgent, true);
  assert.match(blocker.deliveries[0].message, /\[Urgent\] Okta 2FA needed/);

  // Next morning at 07:30 -> routine check-in delivers cleanly
  clock.set("2026-12-02T07:30:00Z");
  const morningBatch = scheduler.tick();
  assert.equal(morningBatch.length, 1);
  assert.equal(morningBatch[0].items[0].title, "Check LinkedIn inbox");
});

test("bundles multiple due routine check-ins into one concise digest with one-tap actions", async () => {
  const dir = await makeTempDir();
  const clock = createClock("2026-12-01T14:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  const emitted = [];
  scheduler.on("delivery", (dlv) => emitted.push(dlv));

  const c1 = scheduler.createCheckin({
    actorId: "mike",
    title: "Recruiter replies",
    topic: "hiring",
    at: "2026-12-01T14:00:00Z",
  });
  const c2 = scheduler.createCheckin({
    actorId: "mike",
    title: "Client demo status",
    topic: "demos",
    at: "2026-12-01T14:00:00Z",
  });
  const c3 = scheduler.createCheckin({
    actorId: "mike",
    title: "Invoice follow-up",
    topic: "finance",
    at: "2026-12-01T14:00:00Z",
  });

  const deliveries = scheduler.tick();
  assert.equal(deliveries.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(deliveries[0].bundledCount, 3);
  assert.deepEqual(
    deliveries[0].checkinIds.sort(),
    [c1.id, c2.id, c3.id].sort(),
  );
  assert.deepEqual(
    deliveries[0].actions.map((a) => a.id),
    ["snooze_2h", "tomorrow_9am", "mute_topic"],
  );

  // Ack with one-tap snooze_2h snoozes all bundled check-ins +2 hours
  const acked = scheduler.ackDelivery(deliveries[0].id, {
    action: "snooze_2h",
    actorId: "mike",
  });
  assert.equal(acked.status, "acked");
  assert.equal(
    scheduler.getCheckin(c1.id, { actorId: "mike" }).nextRunAt,
    "2026-12-01T16:00:00.000Z",
  );

  // Tomorrow 9am snooze preset
  const snoozedMorning = scheduler.snoozeCheckin(c2.id, {
    preset: "tomorrow_9am",
    actorId: "mike",
  });
  assert.equal(snoozedMorning.nextRunAt, "2026-12-02T09:00:00.000Z");
});

test("explicit ascension to company fleet, company work hours, offboarding reassignment, and admin privacy lockout", async () => {
  const dir = await makeTempDir();
  // Saturday Dec 5 2026 11:00 UTC (outside Mon-Fri 09:00-18:00 company work hours)
  const clock = createClock("2026-12-05T11:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // Alice creates a private local check-in AND a work check-in she ascends to company fleet
  const personal = scheduler.createCheckin({
    actorId: "alice",
    title: "Secret Personal Medical Appointment",
    message: "Highly confidential personal note",
    at: "2026-12-05T11:00:00Z",
  });
  const opsCheckin = scheduler.createCheckin({
    actorId: "alice",
    title: "Weekly SLA audit",
    cadence: "weekdays",
    time: "09:00",
    at: "2026-12-05T11:00:00Z",
  });

  // Explicit ascension requires teamRole
  assert.throws(
    () => scheduler.ascendCheckin(opsCheckin.id, { actorId: "alice" }),
    (err) => err.code === "TeamRoleRequired",
  );

  const ascended = scheduler.ascendCheckin(opsCheckin.id, {
    actorId: "alice",
    teamRole: "sre-oncall",
    targetChannel: "telegram",
    promotedBy: "alice",
  });
  assert.equal(ascended.scope, "company");
  assert.equal(ascended.teamRole, "sre-oncall");
  assert.equal(ascended.targetChannel, "telegram");

  // Saturday 11:00: personal local check-in DELIVERS (outside quiet hours),
  // but ascended company check-in is HELD until Monday 09:00 (outside Mon-Fri 09:00-18:00)!
  const satDeliveries = scheduler.tick();
  assert.equal(satDeliveries.length, 1);
  assert.equal(satDeliveries[0].scope, "local");
  assert.equal(satDeliveries[0].items[0].checkinId, personal.id);

  const heldCompany = scheduler.getCheckin(opsCheckin.id, { actorId: "alice" });
  assert.equal(heldCompany.heldReason, "outside_work_hours");
  assert.equal(heldCompany.nextRunAt, "2026-12-07T09:00:00.000Z"); // Monday 09:00 UTC

  // Offboarding reassignment: reassign Alice -> Bob moves ONLY company check-ins, NEVER touches personal local items!
  const reassigned = scheduler.reassignCompanyCheckins("alice", "bob", {
    reassignedBy: "fleet-admin",
  });
  assert.equal(reassigned.reassignedCount, 1);
  assert.deepEqual(reassigned.reassignedIds, [opsCheckin.id]);
  assert.equal(scheduler.getCheckin(opsCheckin.id, { actorId: "bob" }).actorId, "bob");
  assert.equal(scheduler.getCheckin(personal.id, { actorId: "alice" }).actorId, "alice");
  assert.equal(scheduler.getCheckin(personal.id, { actorId: "bob" }), null);

  // Monday 09:00 UTC: Bob receives the reassigned company check-in
  clock.set("2026-12-07T09:00:00Z");
  const monDeliveries = scheduler.tick();
  assert.equal(monDeliveries.length, 1);
  assert.equal(monDeliveries[0].actorId, "bob");
  assert.equal(monDeliveries[0].scope, "company");

  // Owner Privacy Lockout: admin metadata summary exposes ONLY aggregate company metrics
  const summary = scheduler.getAdminMetadataSummary();
  const serialized = JSON.stringify(summary);
  assert.equal(summary.scope, "company");
  assert.equal(summary.totalCompanyCheckins, 1);
  assert.equal(summary.byTeamRole["sre-oncall"], 1);
  assert.equal(summary.deliveries.deliveredTotal, 1);
  assert.ok(!serialized.includes("Secret Personal Medical Appointment"));
  assert.ok(!serialized.includes("Highly confidential personal note"));
  assert.ok(!serialized.includes(personal.id));
  assert.ok(!serialized.includes("Weekly SLA audit")); // metadata only, no titles!

  // Demote back to local
  const demoted = scheduler.demoteCheckin(opsCheckin.id, { actorId: "bob" });
  assert.equal(demoted.scope, "local");
  assert.equal(demoted.teamRole, null);
});

test("HTTP router serves full /api/checkins contract and enforces 403 admin lockout", async () => {
  const dir = await makeTempDir();
  const clock = createClock("2026-12-01T15:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // Create check-in via POST /api/checkins
  const createRes = await invokeHttp(scheduler, {
    method: "POST",
    path: "/api/checkins",
    actorId: "mike",
    body: {
      title: "Check recruiter replies",
      inMinutes: 0,
      channel: "telegram",
    },
  });
  assert.equal(createRes.handled, true);
  assert.equal(createRes.status, 201);
  const id = createRes.body.checkin.id;

  // GET /api/checkins
  const listRes = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins?from=2026-12-01T00:00:00Z&to=2026-12-02T00:00:00Z&scope=all",
    actorId: "mike",
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.checkins.length, 1);
  assert.equal(listRes.body.occurrences.length, 1);

  // Pull pending deliveries -> auto-ticks due check-in
  const dlvRes = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins/deliveries?channel=telegram",
    actorId: "mike",
  });
  assert.equal(dlvRes.status, 200);
  assert.equal(dlvRes.body.deliveries.length, 1);
  const deliveryId = dlvRes.body.deliveries[0].id;

  // Ack delivery
  const ackRes = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/deliveries/${deliveryId}/ack`,
    actorId: "mike",
    body: {},
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.body.delivery.status, "acked");

  // Snooze check-in
  const snoozeRes = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/${id}/snooze`,
    actorId: "mike",
    body: { preset: "2h" },
  });
  assert.equal(snoozeRes.status, 200);
  assert.equal(snoozeRes.body.checkin.nextRunAt, "2026-12-01T17:00:00.000Z");

  // PATCH pause
  const patchRes = await invokeHttp(scheduler, {
    method: "PATCH",
    path: `/api/checkins/${id}`,
    actorId: "mike",
    body: { status: "paused" },
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.checkin.status, "paused");

  // Ascend via HTTP
  const ascendRes = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/${id}/ascend`,
    actorId: "mike",
    body: { teamRole: "recruiting", targetChannel: "telegram" },
  });
  assert.equal(ascendRes.status, 200);
  assert.equal(ascendRes.body.checkin.scope, "company");

  // Preferences GET/PUT
  const putPrefs = await invokeHttp(scheduler, {
    method: "PUT",
    path: "/api/checkins/preferences",
    actorId: "mike",
    body: {
      personalQuietHours: { enabled: true, start: "21:30", end: "07:00" },
      autoCheckinsEnabled: false,
    },
  });
  assert.equal(putPrefs.status, 200);
  assert.equal(putPrefs.body.preferences.personalQuietHours.start, "21:30");
  assert.equal(putPrefs.body.preferences.autoCheckinsEnabled, false);

  // Admin health endpoint: 403 for non-admin, 200 for admin
  const nonAdminHealth = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins/admin/health",
    actorId: "mike",
    isAdmin: false,
  });
  assert.equal(nonAdminHealth.status, 403);

  const adminHealth = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins/admin/health",
    actorId: "admin",
    isAdmin: true,
  });
  assert.equal(adminHealth.status, 200);
  assert.equal(adminHealth.body.totalCompanyCheckins, 1);

  // DELETE cancel
  const delRes = await invokeHttp(scheduler, {
    method: "DELETE",
    path: `/api/checkins/${id}`,
    actorId: "mike",
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.checkin.status, "cancelled");
});

test("Owner Privacy Lockout: owner/admin on Employee origin cannot read, mutate, cancel, snooze, or alter another employee's check-ins or preferences", async () => {
  const dir = await makeTempDir();
  const clock = createClock("2026-12-01T15:00:00Z");
  const scheduler = new CheckinScheduler({
    stateDir: dir,
    now: clock.now,
    defaultTimezone: "UTC",
  });

  // Steve creates a personal check-in and sets personal quiet hours
  const steveCreate = await invokeHttp(scheduler, {
    method: "POST",
    path: "/api/checkins",
    actorId: "alex-chen",
    isAdmin: false,
    body: {
      title: "Steve private legal memo",
      inMinutes: 30,
      channel: "telegram",
    },
  });
  assert.equal(steveCreate.status, 201);
  const steveCheckinId = steveCreate.body.checkin.id;

  const stevePrefs = await invokeHttp(scheduler, {
    method: "PUT",
    path: "/api/checkins/preferences",
    actorId: "alex-chen",
    isAdmin: false,
    body: {
      personalQuietHours: { enabled: true, start: "22:00", end: "08:00" },
    },
  });
  assert.equal(stevePrefs.status, 200);

  // Owner (isAdmin: true, employee origin) tries every cross-actor attack on Steve
  const ownerDelete = await invokeHttp(scheduler, {
    method: "DELETE",
    path: `/api/checkins/${steveCheckinId}`,
    actorId: "mike-ajijola",
    isAdmin: true,
  });
  assert.equal(ownerDelete.status, 403);

  const ownerPatch = await invokeHttp(scheduler, {
    method: "PATCH",
    path: `/api/checkins/${steveCheckinId}`,
    actorId: "mike-ajijola",
    isAdmin: true,
    body: { status: "paused" },
  });
  assert.equal(ownerPatch.status, 403);

  const ownerPut = await invokeHttp(scheduler, {
    method: "PUT",
    path: `/api/checkins/${steveCheckinId}`,
    actorId: "mike-ajijola",
    isAdmin: true,
    body: { title: "Hijacked" },
  });
  assert.equal(ownerPut.status, 403);

  const ownerSnooze = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/${steveCheckinId}/snooze`,
    actorId: "mike-ajijola",
    isAdmin: true,
    body: { preset: "2h" },
  });
  assert.equal(ownerSnooze.status, 403);

  const ownerComplete = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/${steveCheckinId}/complete`,
    actorId: "mike-ajijola",
    isAdmin: true,
    body: {},
  });
  assert.equal(ownerComplete.status, 403);

  const ownerCancel = await invokeHttp(scheduler, {
    method: "POST",
    path: `/api/checkins/${steveCheckinId}/cancel`,
    actorId: "mike-ajijola",
    isAdmin: true,
    body: {},
  });
  assert.equal(ownerCancel.status, 403);

  const ownerGetItem = await invokeHttp(scheduler, {
    method: "GET",
    path: `/api/checkins/${steveCheckinId}`,
    actorId: "mike-ajijola",
    isAdmin: true,
  });
  assert.equal(ownerGetItem.status, 404);

  const ownerQueryList = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins?actorId=alex-chen",
    actorId: "mike-ajijola",
    isAdmin: true,
  });
  assert.equal(ownerQueryList.status, 403);

  const ownerGetPrefs = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins/preferences?actorId=alex-chen",
    actorId: "mike-ajijola",
    isAdmin: true,
  });
  assert.equal(ownerGetPrefs.status, 403);

  const ownerPutPrefsBody = await invokeHttp(scheduler, {
    method: "PUT",
    path: "/api/checkins/preferences",
    actorId: "mike-ajijola",
    isAdmin: true,
    body: {
      actorId: "alex-chen",
      personalQuietHours: { enabled: false, start: "00:00", end: "00:00" },
    },
  });
  assert.equal(ownerPutPrefsBody.status, 403);

  const ownerCreateForSteve = await invokeHttp(scheduler, {
    method: "POST",
    path: "/api/checkins",
    actorId: "mike-ajijola",
    isAdmin: true,
    body: { actorId: "alex-chen", title: "Injected", inMinutes: 10 },
  });
  assert.equal(ownerCreateForSteve.status, 403);

  // Verify Steve's check-in and quiet hours are completely untouched
  const steveVerify = await invokeHttp(scheduler, {
    method: "GET",
    path: `/api/checkins/${steveCheckinId}`,
    actorId: "alex-chen",
    isAdmin: false,
  });
  assert.equal(steveVerify.status, 200);
  assert.equal(steveVerify.body.checkin.status, "active");
  assert.equal(steveVerify.body.checkin.title, "Steve private legal memo");

  const steveVerifyPrefs = await invokeHttp(scheduler, {
    method: "GET",
    path: "/api/checkins/preferences",
    actorId: "alex-chen",
    isAdmin: false,
  });
  assert.equal(steveVerifyPrefs.status, 200);
  assert.equal(steveVerifyPrefs.body.preferences.personalQuietHours.start, "22:00");
  assert.equal(steveVerifyPrefs.body.preferences.personalQuietHours.enabled, true);
});

test("schedule-bridge forwards /api/native/schedule-series cleanly with revision fence", async () => {
  const calls = [];
  const native = {
    request: async (...args) => {
      calls.push(args);
      return { revision: "rev-2", series: [] };
    },
  };
  const makeReq = (method, p, data) => ({
    method,
    url: new URL(p, "http://workspace.invalid"),
    data,
  });

  // GET list & show
  assert.deepEqual(
    scheduleSeriesParams(
      makeReq(
        "GET",
        "/api/native/schedule-series?from=2026-12-01T00:00:00Z&to=2026-12-31T00:00:00Z",
      ),
    ),
    {
      action: "list",
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-31T00:00:00Z",
    },
  );
  assert.deepEqual(
    scheduleSeriesParams(makeReq("GET", "/api/native/schedule-series/series-1")),
    { action: "show", id: "series-1" },
  );

  // POST add forwards only typed fields
  await scheduleBridge(
    native,
    makeReq("POST", "/api/native/schedule-series", {
      action: "add",
      task: "work-1",
      revision: "rev-1",
      cron: "0 9 * * 1-5",
      timezone: "Europe/London",
      command: "rm -rf /", // stripped!
    }),
  );
  assert.deepEqual(calls[0], [
    "schedule-series",
    {
      action: "add",
      revision: "rev-1",
      task: "work-1",
      cron: "0 9 * * 1-5",
      timezone: "Europe/London",
    },
  ]);

  // POST pause/resume/skip/move/cancel
  for (const action of ["pause", "resume", "skip", "cancel"]) {
    assert.deepEqual(
      scheduleSeriesParams(
        makeReq("POST", "/api/native/schedule-series", {
          action,
          id: "series-1",
          revision: "rev-1",
        }),
      ),
      { action, id: "series-1", revision: "rev-1" },
    );
  }
  assert.deepEqual(
    scheduleSeriesParams(
      makeReq("POST", "/api/native/schedule-series", {
        action: "move",
        id: "series-1",
        revision: "rev-1",
        at: "2026-12-10T09:00:00Z",
      }),
    ),
    {
      action: "move",
      id: "series-1",
      revision: "rev-1",
      at: "2026-12-10T09:00:00Z",
    },
  );

  // Rejects unfenced mutation
  await assert.rejects(
    scheduleBridge(
      native,
      makeReq("POST", "/api/native/schedule-series", {
        action: "pause",
        id: "series-1",
      }),
    ),
  );
});
