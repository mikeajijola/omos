import { EventEmitter } from "node:events";
import { SessionService } from "./gateway/session-service.mjs";
import { companyOperation } from "./company-projection.mjs";

const failure = (message) =>
  Object.assign(Error(message), { status: 409, code: message });

export function scopeInputRequests(requests, generation, offset) {
  return requests.map((request) => ({
    ...request,
    requestId: generation + ":" + offset + ":" + request.requestId,
  }));
}

// Partial selections are unsent form state. Only a complete decision is sent
// to the native service, which owns the command and its delivery outcome.
export function createCompanyInput() {
  const drafts = new Map();
  const reducer = new SessionService(new EventEmitter());
  return {
    pending(client, view, requests) {
      return requests.filter((request) => {
        const [generation, offset, , index] = request.requestId
          .split(":")
          .map(Number);
        if (!Number.isInteger(index)) return true;
        const draft = drafts.get(
          JSON.stringify([client.identity, view, generation, offset]),
        );
        return (
          !draft ||
          draft.expires <= Date.now() ||
          draft.answers[index] === undefined
        );
      });
    },
    async answer(client, view, input, signal) {
      const match = /^([1-9]\d*):(\d+):([1-9]\d*)(?::([0-3]))?$/.exec(
        String(input.requestId),
      );
      if (!match || match[0].length > 80)
        throw failure("Invalid company input request");
      const [generation, offset, requestId, index] = match
        .slice(1)
        .map((part) => (part === undefined ? undefined : Number(part)));
      if (
        ![generation, offset, requestId].every(Number.isSafeInteger) ||
        typeof view !== "string"
      )
        throw failure("Invalid company input request");
      const call = (request) => companyOperation(client, request, signal);
      const current = await call({ action: "status", view });
      if (
        current.publication ||
        !current.execution?.runtime ||
        current.execution.generation !== generation
      )
        throw failure("This company input request is no longer active");
      const page = await call({
        action: "status",
        view,
        entity: "omos_company_activity",
        record_id: String(generation),
        offset,
        limit: 1,
      });
      const event = page.events?.[0];
      if (
        page.view !== view ||
        page.generation !== generation ||
        event?.offset !== offset ||
        event.data?.type !== "input_required" ||
        event.data.request_id !== requestId
      )
        throw failure("This company input request is no longer active");
      const recorded = await call({
        action: "status",
        view,
        entity: "omos_company_task_input",
        record_id: String(generation),
        offset,
      });
      if (recorded.state !== "unanswered")
        throw failure("This company input decision is already recorded");
      const command = {
        version: "omos.company-task-control/v1",
        mode: "input",
        event_offset: offset,
        request_id: requestId,
      };
      if (event.data.kind === "approval") {
        if (
          index !== undefined ||
          !["approve", "deny"].includes(input.optionId)
        )
          throw failure("Choose an approval decision");
        command.approved = input.optionId === "approve";
      } else {
        const questions = event.data.questions;
        if (!Array.isArray(questions) || !questions[index])
          throw failure("Invalid company question");
        const options = questions[index].options ?? [];
        const answer =
          input.optionId !== undefined
            ? options.find((_, i) => String(i) === input.optionId)?.label
            : input.text;
        if (
          typeof answer !== "string" ||
          !answer.trim() ||
          Buffer.byteLength(answer) > 16384
        )
          throw failure("Choose an answer or enter a value");
        for (const [key, draft] of drafts)
          if (draft.expires <= Date.now()) drafts.delete(key);
        const key = JSON.stringify([client.identity, view, generation, offset]);
        let draft = drafts.get(key);
        if (!draft) {
          if (drafts.size >= 64)
            throw failure("Company input form capacity reached");
          draft = {
            answers: Array.from({ length: questions.length }),
            expires: Date.now() + 120000,
          };
          drafts.set(key, draft);
        }
        draft.answers[index] = answer;
        if (!draft.answers.every((value) => typeof value === "string"))
          return {
            draft: true,
            pendingRequests: scopeInputRequests(
              reducer
                .inputRequests(null, event.data)
                .filter((_, i) => draft.answers[i] === undefined),
              generation,
              offset,
            ),
          };
        command.answers = draft.answers;
        if (
          command.answers.reduce(
            (total, value) => total + Buffer.byteLength(value),
            0,
          ) > 16384
        )
          throw failure("Company input answers exceed the request limit");
        drafts.delete(key);
      }
      const outcome = await call({
        action: "execute_task",
        view,
        revision: current.revision,
        execution: {
          runtime: current.execution.runtime,
          generation,
        },
        content: JSON.stringify(command),
      });
      if (outcome.state !== "pending")
        throw failure("Company input outcome requires inspection");
      return { draft: false, pendingRequests: [] };
    },
    async amend(client, view, text, signal) {
      if (
        typeof text !== "string" ||
        !text.trim() ||
        Buffer.byteLength(text) > 16384
      )
        throw failure("Enter a company task update within 16 KiB");
      const continuing = text.trim().toLowerCase() === "continue";
      const context = await client.call("company_context", {}, signal);
      if (
        context.isError ||
        (!continuing &&
          JSON.parse(context.content[0].text).company.features
            ?.task_amendments !== true)
      )
        throw failure(
          "The company workspace must adopt the task amendment contract",
        );
      const current = await companyOperation(
        client,
        { action: "status", view },
        signal,
      );
      const outcome = await companyOperation(
        client,
        {
          action: "execute_task",
          view,
          revision: current.revision,
          ...(!continuing && current.execution?.runtime
            ? {
                execution: {
                  runtime: current.execution.runtime,
                  generation: current.execution.generation,
                },
              }
            : {}),
          ...(continuing
            ? {}
            : {
                content: JSON.stringify({
                  version: "omos.company-task-amend/v1",
                  text,
                }),
              }),
        },
        signal,
      );
      if (
        continuing
          ? !outcome.job && !outcome.verification
          : outcome.state !== "planning"
      )
        throw failure("Company task update requires inspection");
      return outcome;
    },
    async cancel(client, view, signal) {
      const current = await companyOperation(
        client,
        { action: "status", view },
        signal,
      );
      const outcome = await companyOperation(
        client,
        {
          action: "execute_task",
          view,
          revision: current.revision,
          ...(current.execution?.runtime
            ? {
                execution: {
                  runtime: current.execution.runtime,
                  generation: current.execution.generation,
                },
              }
            : {}),
          content: JSON.stringify({
            version: "omos.company-task-control/v1",
            mode: "cancel",
          }),
        },
        signal,
      );
      if (outcome.state !== "cancelled")
        throw failure("Company cancellation requires inspection");
      return outcome;
    },
  };
}
