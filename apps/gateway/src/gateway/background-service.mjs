import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { tailUtf8 } from "./strings.mjs";

// Delivery caches only. Native Fossil records own status, ownership and results.
export class BackgroundService extends EventEmitter {
  constructor(native) {
    super();
    this.native = native;
    this.workers = new Map();
    this.polling = null;
    this.controls = new Map();
    this.visibleSessions = new Map();
    this.scanOffset = 0;
    this.sessions = new Set();
  }
  async refresh(session) {
    if (session)
      this.visibleSessions.set(session, {
        at: Date.now(),
        digest: createHash("sha256").update(session).digest("hex"),
      });
    if (this.polling) return this.polling;
    this.polling = this.poll().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }
  async poll() {
    for (const [session, visible] of this.visibleSessions)
      if (Date.now() - visible.at > 60000) this.visibleSessions.delete(session);
    let offset = this.scanOffset;
    let pages = 0;
    do {
      const page = await this.native.request("background", {
        action: "list",
        offset,
      });
      for (const item of page.workers || []) {
        const record = item.record;
        if (record.worker_session) this.sessions.add(record.worker_session);
        const visible = [...this.visibleSessions].some(
          ([session, view]) =>
            item.session === session ||
            record.dispatcher_session === view.digest,
        );
        const active = ["starting", "running"].includes(record.state);
        if (!visible && !active && !this.workers.has(record.task)) continue;
        let worker = this.workers.get(record.task);
        if (!worker || worker.record.generation !== record.generation) {
          worker = {
            ...item,
            offset: 0,
            text: "",
            tools: [],
            pending: [],
            error: null,
          };
          this.workers.set(record.task, worker);
        }
        worker.record = record;
        worker.session = item.session;
        if (!record.generation || (!active && !visible)) continue;
        // One bounded page per worker per poll keeps main-chat requests moving.
        const events = await this.native.request("background", {
          action: "events",
          task: record.task,
          generation: record.generation,
          offset: worker.offset,
        });
        for (const event of events.events || []) {
          const data = event.data;
          if (["assistant_started", "assistant_restarted"].includes(data.type))
            worker.text = "";
          if (data.type === "text_delta")
            worker.text = tailUtf8(worker.text, data.text, 65536);
          if (data.type === "tool_start")
            worker.tools.push({
              id: data.call_id,
              name: data.name,
              title: data.name,
              data: { path: data.path, action: data.action },
              status: "running",
            });
          if (data.type === "tool_end") {
            const tool = worker.tools.findLast((t) => t.id === data.call_id);
            if (tool)
              tool.status =
                typeof data.outcome === "string"
                  ? data.outcome
                  : data.outcome?.kind || "finished";
          }
          if (data.type === "tool_progress" || data.type === "command_output")
            worker.progress = tailUtf8("", data.text || "", 16384);
          if (data.type === "input_required") worker.pending = [data];
          if (data.type === "input_resolved")
            worker.pending = worker.pending.filter(
              (input) => input.request_id !== data.request_id,
            );
          if (data.type === "background_outcome") {
            // Replayed outcomes describe history; the queried native record
            // owns the current publication and lifecycle state.
            worker.pending = [];
          }
          if (data.type === "error") worker.error = data.code;
          const delivered = {
            ...event,
            background_task: record.task,
            generation: record.generation,
            parent_session: item.session,
          };
          if (data.type === "validate_ui") worker.validation = delivered;
          else this.native.emit("event", delivered);
          if (
            data.type === "input_resolved" &&
            worker.validation?.data.request_id === data.request_id
          )
            worker.validation = null;
        }
        if (
          record.state === "running" &&
          events.events?.length < 32 &&
          worker.validation &&
          !worker.validation.delivered
        ) {
          worker.validation.delivered = true;
          this.native.emit("event", worker.validation);
        }
        worker.offset = events.next_offset;
        worker.tools = worker.tools.slice(-32);
        settle(worker);
        this.emit("update", worker);
      }
      offset = page.next_offset;
      pages++;
    } while (offset !== null && offset !== undefined && pages < 32);
    this.scanOffset = offset || 0;
    for (const [operation, command] of this.controls) {
      const receipt = await this.native.request("background", {
        action: "receipt",
        task: command.task,
        operation,
      });
      if (receipt.pending) continue;
      const worker = this.workers.get(command.task);
      if (
        receipt.applied === true &&
        worker &&
        worker.record.generation === command.generation
      ) {
        worker.pending = worker.pending.filter(
          (input) => input.request_id !== command.request_id,
        );
      } else if (
        receipt.failure &&
        worker &&
        worker.record.generation === command.generation
      ) {
        worker.error = receipt.failure;
        worker.answers = {};
      }
      this.controls.delete(operation);
    }
    for (const worker of this.workers.values()) {
      settle(worker);
      this.emit("update", worker);
    }
    // Terminal display data can always be reconstructed from the native source.
    for (const [task, worker] of this.workers) {
      if (this.workers.size <= 128) break;
      if (!["starting", "running"].includes(worker.record.state))
        this.workers.delete(task);
    }
    return [...this.workers.values()];
  }
  pendingInputs() {
    return [...this.workers.values()]
      .filter((worker) => worker.record.state === "running")
      .map((worker) => {
        const requests = worker.pending
          .flatMap((input) => {
            if (input.kind === "approval")
              return [
                {
                  requestId: String(input.request_id),
                  kind: "approval",
                  prompt: input.prompt,
                  options: [
                    { id: "approve", label: "Allow once" },
                    { id: "deny", label: "Deny" },
                  ],
                  allowFreeform: false,
                },
              ];
            return (input.questions || []).map((question, index) => ({
              requestId: `${input.request_id}:${index}`,
              kind: "question",
              prompt: question.question,
              options: (question.options || []).map((option, i) => ({
                id: String(i),
                label: option.label,
              })),
              allowFreeform: true,
            }));
          })
          .filter((request) => !worker.answers?.[request.requestId]);
        return {
          task: worker.record.task,
          generation: worker.record.generation,
          session: worker.session,
          requests,
        };
      })
      .filter((item) => item.requests.length);
  }
  async answer(task, generation, requestId, optionId, text) {
    const worker = this.workers.get(task);
    if (!worker || worker.record.generation !== generation)
      throw Error("This worker invocation has changed");
    const request = this.pendingInputs()
      .find((item) => item.task === task)
      ?.requests.find((item) => item.requestId === requestId);
    if (!request) throw Error("This worker input request is no longer active");
    const id = Number(requestId.split(":")[0]);
    if (request.kind === "approval")
      return this.request({
        action: "input",
        task,
        generation,
        request_id: id,
        approved: optionId === "approve",
      });
    const answer =
      optionId !== undefined
        ? request.options.find((option) => option.id === optionId)?.label
        : text;
    if (typeof answer !== "string" || !answer.trim())
      throw Error("Choose an answer or enter a value");
    worker.answers ||= {};
    worker.answers[requestId] = answer;
    const input = worker.pending.find((input) => input.request_id === id);
    const answers = input.questions.map(
      (_, index) => worker.answers[`${id}:${index}`],
    );
    if (answers.every((value) => typeof value === "string"))
      return this.request({
        action: "input",
        task,
        generation,
        request_id: id,
        answers,
      });
  }
  forSession(session) {
    const digest = createHash("sha256").update(session).digest("hex");
    return [...this.workers.values()].filter(
      (worker) =>
        worker.session === session ||
        worker.record.dispatcher_session === digest,
    );
  }
  async request(request) {
    const operation =
      request.operation ||
      createHash("sha256").update(JSON.stringify(request)).digest("hex");
    if (this.controls.size >= 128)
      throw Error(
        "Resolve pending worker controls before sending more requests",
      );
    const reply = await this.native.request("background", {
      ...request,
      operation,
    });
    if (["input", "validation"].includes(request.action))
      this.controls.set(operation, request);
    return reply;
  }
}

function settle(worker) {
  if (worker.record.state !== "running") {
    worker.pending = [];
    worker.validation = null;
  }
  if (worker.record.state === "completed") worker.error = null;
}
