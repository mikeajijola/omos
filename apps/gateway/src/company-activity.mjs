import { EventEmitter } from "node:events";
import { SessionService } from "./gateway/session-service.mjs";
import { scopeInputRequests } from "./company-input.mjs";
import { companyOperation } from "./company-projection.mjs";

// Replay the native public events through the personal UI's existing reducer.
// This cache owns delivery state only; Fossil retains the events and outcomes.
export function createCompanyActivity({ client, view, canControl = false }) {
  const sessions = new SessionService(new EventEmitter());
  sessions.accept({ turn: view, data: { type: "session", session_id: view } });
  const turn = sessions.turns.get(view);
  turn.messageId = view + "-answer";
  let supported,
    generation = 1,
    offset = 0,
    revision = null;
  let received = false,
    inputSupported = false,
    pendingInput = null;
  const apply = (data, send, eventOffset) => {
    if (data.type === "turn_start") return;
    if (data.type === "turn_end") {
      pendingInput = null;
      turn.pending = [];
      send("input", { requests: [] });
      send("status", {
        label: data.exit_code
          ? "Native work paused; the task and evidence are retained"
          : "Waiting for independent company verification",
      });
      return;
    }
    if (data.type === "input_required") {
      if (inputSupported) {
        pendingInput = { generation, offset: eventOffset };
        turn.pending = scopeInputRequests(
          sessions.inputRequests(turn, data),
          generation,
          eventOffset,
        );
      }
      send("status", { label: "The native worker is waiting for input" });
      return;
    }
    if (["assistant_started", "assistant_restarted"].includes(data.type)) {
      pendingInput = null;
      turn.pending = [];
      send("input", { requests: [] });
    }
    if (data.type === "error") data = { type: "notice", text: data.code };
    if (data.call_id)
      data = { ...data, call_id: generation + ":" + data.call_id };
    if (data.type === "tool_end")
      data = { ...data, outcome: { kind: data.outcome, summary: data.text } };
    const event = { turn: view, data };
    sessions.accept(event);
    if (turn.tools.length > 256) {
      const retained = new Set(
        turn.tools.filter((tool) => tool.status !== "running").slice(-256),
      );
      turn.tools = turn.tools.filter(
        (tool) => tool.status === "running" || retained.has(tool),
      );
    }
    const envelope = sessions.envelope(turn, event);
    if (envelope) send(envelope.type, envelope.data);
    // Public replay is available from the service, not a second UI journal.
    turn.events.length = 0;
  };
  const refreshInput = async (send, signal) => {
    if (!pendingInput) return;
    const state = await companyOperation(
      client,
      {
        action: "status",
        view,
        entity: "omos_company_task_input",
        record_id: String(pendingInput.generation),
        offset: pendingInput.offset,
      },
      signal,
    );
    if (
      state.version !== "omos.company-task-input-state/v1" ||
      state.view !== view ||
      state.generation !== pendingInput.generation ||
      state.event_offset !== pendingInput.offset
    )
      throw Error("Invalid company input outcome");
    pendingInput.visible = state.state === "unanswered";
    if (state.state === "unanswered") send("input", { requests: turn.pending });
    else {
      send("input", { requests: [] });
      if (["applied", "failed"].includes(state.state)) {
        pendingInput = null;
        turn.pending = [];
      }
      send("status", {
        label:
          state.state === "failed"
            ? "The native worker rejected the answer; work is retained"
            : "Your decision is recorded; waiting for the native worker",
      });
    }
  };
  return {
    async poll(send, signal) {
      if (supported === undefined) {
        const context = await client.call("company_context", {}, signal);
        if (context.isError)
          throw Error("Company activity authority unavailable");
        const features = JSON.parse(context.content[0].text).company.features;
        supported = features?.actor_activity === true;
        inputSupported = features?.task_input === true && canControl;
      }
      if (!supported) return true;
      // A busy task cannot monopolize the bridge. Cursor state resumes on the
      // next poll, and every page checks live signed authority again.
      for (let pageNumber = 0; pageNumber < 16; pageNumber++) {
        const page = await companyOperation(
          client,
          {
            action: "status",
            entity: "omos_company_activity",
            view,
            record_id: String(generation),
            offset,
            limit: 2,
            ...(revision ? { revision } : {}),
          },
          signal,
        );
        if (
          page.version !== "omos.company-activity-page/v1" ||
          page.view !== view ||
          page.generation !== generation ||
          page.authority !== "actor_public_activity_only" ||
          !Array.isArray(page.events) ||
          page.events.length > 2 ||
          !Number.isSafeInteger(page.event_count) ||
          page.event_count < offset ||
          !Number.isSafeInteger(page.resume_offset) ||
          page.resume_offset !== offset + page.events.length ||
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(page.index_revision) ||
          (revision && revision !== page.index_revision)
        )
          throw Error("Invalid company activity page");
        // Initial display uses a bounded tail. Older activity remains paged in
        // Fossil; it is not loaded wholesale before the live view can appear.
        if (!received && offset === 0 && page.event_count > 512) {
          offset = page.event_count - 512;
          revision = page.index_revision;
          received = true;
          continue;
        }
        for (const event of page.events) {
          if (event.offset !== offset++)
            throw Error("Company activity order changed");
          received = true;
          apply(event.data, send, event.offset);
        }
        if (page.next_offset !== null) {
          if (page.next_offset !== offset || offset >= page.event_count)
            throw Error("Invalid company activity cursor");
          revision = page.index_revision;
          continue;
        }
        if (offset !== page.event_count)
          throw Error("Incomplete company activity page");
        if (page.next_generation !== null) {
          if (
            page.next_generation !== generation + 1 ||
            page.next_generation > page.current_generation
          )
            throw Error("Invalid company activity generation");
          generation = page.next_generation;
          received = false;
          offset = 0;
          revision = page.index_revision;
          continue;
        }
        if (revision !== null) {
          // Finish a pinned page sequence, then check the live head once.
          // A replacement may have arrived while the old snapshot was read.
          revision = null;
          continue;
        }
        await refreshInput(send, signal);
        return true;
      }
      await refreshInput(send, signal);
      return false;
    },
    snapshot() {
      return {
        activeText: turn.text,
        activeComponents: turn.tools,
        activeMessageId: turn.messageId,
        pendingRequests: pendingInput?.visible ? turn.pending : [],
      };
    },
    message(text) {
      return {
        id: turn.messageId,
        role: "assistant",
        text,
        components: turn.tools,
      };
    },
  };
}
