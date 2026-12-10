import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
const root = path.resolve(import.meta.dirname, "..");
await fs.mkdir(path.join(root, ".cache"), { recursive: true });
const temporary = await fs.mkdtemp(path.join(root, ".cache/calendar-"));
after(() => fs.rm(temporary, { recursive: true, force: true }));
const output = await build({
  entryPoints: [path.join(root, "template/src/lib/schedule.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const target = path.join(temporary, "calendar.mjs");
await fs.writeFile(target, output.outputFiles[0].text);
const {
  calendarRange,
  dateKey,
  localTimeValue,
  scheduleInstant,
  scheduleInstants,
  moveAnchor,
  schedulesByDay,
  editableSchedule,
} = await import(pathToFileURL(target));
const publications = await build({
  entryPoints: [path.join(root, "template/src/lib/published-results.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const publicationsTarget = path.join(temporary, "published-results.mjs");
await fs.writeFile(publicationsTarget, publications.outputFiles[0].text);
const {
  publishedResults,
  boundedPublicationReferences,
  mergePublishedResults,
  publishedResultsUrl,
} = await import(pathToFileURL(publicationsTarget));

test("calendar distinguishes retained candidates, published answers and bounded publication references", () => {
  const published = {
    id: "published-1",
    data: {
      task: "task-1",
      status: "published",
      summary: "Independently verified answer",
      receipt: "acceptances/publication-1.json",
    },
  };
  const bounded = {
    id: "large-publication",
    complete: false,
    source_path: "acceptances/large-publication.json",
    revision: "revision-1",
  };
  const records = [
    {
      id: "paused-1",
      data: {
        task: "task-1",
        status: "paused",
        summary: "Unverified candidate",
      },
      source_path: "history/task-1/paused.json",
    },
    published,
    {
      ...published,
      id: "foreign",
      data: { ...published.data, task: "task-2" },
    },
    {
      ...published,
      id: "missing-receipt",
      data: { ...published.data, receipt: undefined },
    },
    {
      ...published,
      id: "wrong-receipt",
      data: { ...published.data, receipt: "history/task-1/candidate.json" },
    },
    bounded,
    {
      id: "large-paused",
      complete: false,
      source_path: "history/task-1/large-paused.json",
    },
  ];
  assert.deepEqual(publishedResults(records, "task-1"), [published]);
  assert.deepEqual(boundedPublicationReferences(records), [bounded]);
  assert.deepEqual(publishedResults(records, "task-3"), []);
});

test("result pagination retains the first revision and deduplicates overlapping publication rows", () => {
  const first = {
    id: "one",
    data: {
      task: "task",
      status: "published",
      summary: "One",
      receipt: "acceptances/one.json",
    },
  };
  const second = {
    id: "two",
    data: {
      task: "task",
      status: "published",
      summary: "Two",
      receipt: "acceptances/two.json",
    },
  };
  assert.equal(
    publishedResultsUrl(0),
    "/api/native/records?entity=omos_result&offset=0",
  );
  assert.equal(
    publishedResultsUrl(32, "revision-1"),
    "/api/native/records?entity=omos_result&offset=32&revision=revision-1",
  );
  assert.deepEqual(mergePublishedResults([first], [first, second]), [
    first,
    second,
  ]);
});

test("month and week ranges include Monday boundaries and leap days", () => {
  const range = calendarRange(new Date(2028, 1, 29), "month");
  assert.equal(dateKey(range.start), "2028-01-31");
  assert.equal(dateKey(range.end), "2028-03-13");
  assert.equal(range.days.length, 42);
  assert.ok(range.days.some((day) => dateKey(day) === "2028-02-29"));
  const week = calendarRange(new Date(2026, 9, 25), "week");
  assert.equal(dateKey(week.start), "2026-10-19");
  assert.equal(dateKey(week.end), "2026-10-26");
  assert.equal(week.days.length, 7);
  const agenda = calendarRange(new Date(2028, 1, 29), "agenda");
  assert.equal(agenda.days.length, 29);
  assert.equal(
    dateKey(moveAnchor(new Date(2026, 0, 31), "month", 1)),
    "2026-02-01",
  );
});

test("calendar serializes local inputs and groups UTC instants across timezone and daylight changes", () => {
  const original = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    assert.equal(
      scheduleInstant("2026-03-07T09:00"),
      "2026-03-07T14:00:00.000Z",
    );
    assert.equal(
      scheduleInstant("2026-03-09T09:00"),
      "2026-03-09T13:00:00.000Z",
    );
    assert.throws(() => scheduleInstant("2026-03-08T02:30"), /clock change/);
    assert.deepEqual(scheduleInstants("2026-11-01T01:30"), [
      Date.parse("2026-11-01T05:30:00Z"),
      Date.parse("2026-11-01T06:30:00Z"),
    ]);
    assert.equal(
      scheduleInstant("2026-11-01T01:30", "later"),
      "2026-11-01T06:30:00.000Z",
    );
    assert.equal(
      localTimeValue(Date.parse("2026-03-09T13:00:00Z")),
      "2026-03-09T09:00",
    );
    const range = calendarRange(new Date(2026, 2, 8), "week");
    assert.equal(range.days.length, 7);
    assert.equal((range.end - range.start) / 3600000, 167);
    const schedules = [
      { id: "late", at_ms: Date.parse("2026-03-09T01:00:00Z") },
      { id: "early", at_ms: Date.parse("2026-03-08T23:00:00Z") },
    ];
    const grouped = schedulesByDay(schedules);
    assert.deepEqual([...grouped.keys()], ["2026-03-08"]);
    assert.deepEqual(
      grouped.get("2026-03-08").map((item) => item.id),
      ["early", "late"],
    );
    assert.deepEqual(
      schedules.map((item) => item.id),
      ["late", "early"],
    );
  } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
});

test("unfinished waiting and failed schedules can be continued without editing final or running starts", () => {
  for (const state of ["scheduled", "overdue", "waiting", "failed"])
    assert.equal(editableSchedule({ state }), true);
  for (const state of ["running", "completed", "cancelled"])
    assert.equal(editableSchedule({ state }), false);
});
