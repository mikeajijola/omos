import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

// Isolate the adapter's on-disk state for this test process.
mkdirSync("/tmp/opencode", { recursive: true });
process.env.STATE_DIR = mkdtempSync(join("/tmp/opencode", "omos-bot-test-"));

const require = createRequire(import.meta.url);
const bot = require("./telegram-bot.cjs");

function assertValidTelegramHtml(html) {
  const stack = [];
  const tagRe = /<\/?([a-zA-Z]+)(?:\s[^>]*)?>/g;
  const allowed = new Set([
    "b",
    "strong",
    "i",
    "em",
    "u",
    "ins",
    "s",
    "strike",
    "del",
    "code",
    "pre",
    "blockquote",
    "a",
    "tg-spoiler",
    "span",
  ]);
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const full = m[0];
    const tag = m[1].toLowerCase();
    assert.ok(allowed.has(tag), `Disallowed tag <${tag}> in:\n${html}`);
    if (full.startsWith("</")) {
      const top = stack.pop();
      assert.equal(top, tag, `Mismatched closing </${tag}> (expected </${top}>) in:\n${html}`);
    } else {
      stack.push(tag);
    }
  }
  assert.equal(stack.length, 0, `Unclosed tags ${JSON.stringify(stack)} in:\n${html}`);
}

test("headings, inline formatting, snake_case preservation, and links", () => {
  const md = [
    "## Summary",
    "",
    "### Ways to fix it",
    "",
    "Use **bold**, *italic*, _also italic_, ***both***, ~~old~~, and `OPENCODE_API_URL`.",
    "Keep `snake_case_name` and my_var_name intact!",
    "See [OpenCode Docs](https://opencode.ai/docs?a=1&b=2) and [Wiki](https://en.wikipedia.org/wiki/Foo_(bar)).",
  ].join("\n");
  const html = bot.markdownToTelegramHtml(md);
  assertValidTelegramHtml(html);
  assert.match(html, /<b><u>Summary<\/u><\/b>/);
  assert.match(html, /<b>Ways to fix it<\/b>/);
  assert.match(html, /<b>bold<\/b>/);
  assert.match(html, /<i>italic<\/i>/);
  assert.match(html, /<i>also italic<\/i>/);
  assert.match(html, /<b><i>both<\/i><\/b>/);
  assert.match(html, /<s>old<\/s>/);
  assert.match(html, /<code>OPENCODE_API_URL<\/code>/);
  assert.match(html, /my_var_name/);
  assert.doesNotMatch(html, /my<i>var<\/i>name/);
  assert.match(html, /<a href="https:\/\/opencode\.ai\/docs\?a=1&amp;b=2">OpenCode Docs<\/a>/);
  assert.match(html, /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)">Wiki<\/a>/);
});

test("fenced code blocks and unclosed streaming fences", () => {
  const md =
    "Run:\n```sh\nif [ \"$a\" < 5 ] && echo '**not bold**'; then\n  curl -sS http://neo:9010/mcp\nfi\n```";
  const html = bot.markdownToTelegramHtml(md);
  assertValidTelegramHtml(html);
  assert.match(html, /<pre><code class="language-sh">/);
  assert.match(html, /&lt; 5 \] &amp;&amp; echo '\*\*not bold\*\*'/);
  assert.doesNotMatch(html, /<b>not bold<\/b>/);

  const streaming = "Streaming:\n```js\nconst x = 1 < 2;\nconsole.log(x);";
  const sHtml = bot.markdownToTelegramHtml(streaming);
  assertValidTelegramHtml(sHtml);
  assert.match(sHtml, /<pre><code class="language-js">const x = 1 &lt; 2;/);
});

test("narrow tables render as <pre> and wide tables render as mobile cards", () => {
  const narrow = [
    "| Service | Port |",
    "| --- | ---: |",
    "| opencode | 4096 |",
    "| neo | 9010 |",
  ].join("\n");
  const nHtml = bot.markdownToTelegramHtml(narrow);
  assertValidTelegramHtml(nHtml);
  assert.match(nHtml, /<pre>Service\s+\|\s+Port/);

  const wide = [
    "| Component | Status | Description of what it actually does on mobile |",
    "| --- | --- | --- |",
    "| `telegram-bot` | Active | Streams real-time SSE events and renders clean HTML |",
    "| `browseros-neo` | Pending | Needs host header proxy rewrite for MCP connections |",
  ].join("\n");
  const wHtml = bot.markdownToTelegramHtml(wide);
  assertValidTelegramHtml(wHtml);
  assert.match(wHtml, /• <b><code>telegram-bot<\/code><\/b> · <i>Status:<\/i> Active/);
});

test("large message and huge code block splitting preserves valid HTML", () => {
  const bigCode = Array.from(
    { length: 180 },
    (_, i) => `const line_${i} = "value <${i}> & more text here";`
  ).join("\n");
  const md = `# Report\n\nIntro paragraph.\n\n\`\`\`js\n${bigCode}\n\`\`\`\n\nClosing remarks.`;
  const chunks = bot.renderTelegramHtmlChunks(md, {
    maxLen: 3900,
    prefixHtml: "",
    suffixHtml: "\n\n<blockquote expandable>✓ $ npm test</blockquote>",
  });
  assert.ok(chunks.length >= 2);
  for (const ch of chunks) {
    assert.ok(ch.length <= 3950);
    assertValidTelegramHtml(ch);
  }
  assert.ok(chunks[chunks.length - 1].endsWith("<blockquote expandable>✓ $ npm test</blockquote>"));
});

test("multi-step turn extraction and live preview rendering", () => {
  const now = Date.now();
  const msgsDesc = [
    {
      type: "assistant",
      time: { created: now + 5000 },
      content: [{ type: "text", text: "Final **answer** here." }],
    },
    ...Array.from({ length: 12 }, (_, i) => ({
      type: "assistant",
      time: { created: now + 100 + i * 100 },
      content: [
        {
          type: "tool",
          name: "shell",
          state: { status: "completed", input: { command: `echo step_${12 - i}` } },
        },
      ],
    })),
    { type: "user", time: { created: now }, content: [] },
  ];
  const extracted = bot.extractAssistantReply(msgsDesc, now);
  assert.equal(extracted.text, "Final **answer** here.");
  assert.equal(extracted.toolSteps.length, 12);
  const preview = bot.buildLivePreviewHtml("ses_abcdef123456", extracted);
  assertValidTelegramHtml(preview);
  assert.match(preview, /<b>answer<\/b>/);
  assert.doesNotMatch(preview, /ses_abcdef/);
});

test("Neo auth tokens, cookies, basic auth, and Telegram web_app keyboard", () => {
  process.env.OPENCODE_PASSWORD = "test-secret-password";
  process.env.NEO_PUBLIC_URL = "https://workspace.example.com/neo/";

  const token = bot.mintNeoToken(123456);
  const verified = bot.verifyHmacToken(token);
  assert.equal(verified?.k, "t");
  assert.equal(verified?.u, 123456);
  assert.equal(bot.verifyHmacToken(token + "x"), null);

  // Token login request sets neo_auth cookie and redirects to /neo/vnc.html
  let status = 0;
  let headers = {};
  bot.handleNeoAuthRequest(
    { method: "GET", url: `/neo/?t=${encodeURIComponent(token)}`, headers: {} },
    {
      writeHead(code, hdrs) {
        status = code;
        headers = hdrs;
      },
      end() {},
    }
  );
  assert.equal(status, 302);
  assert.equal(
    headers.Location,
    "/neo/vnc.html?autoconnect=1&resize=scale&reconnect=1&reconnect_delay=1000&path=neo/websockify"
  );
  assert.match(headers["Set-Cookie"], /^neo_auth=[^;]+; Path=\/; HttpOnly; Secure; SameSite=Lax/);

  // Replaying the same single-use token is rejected with 403
  let replayStatus = 0;
  bot.handleNeoAuthRequest(
    { method: "GET", url: `/neo/?t=${encodeURIComponent(token)}`, headers: {} },
    {
      writeHead(code) {
        replayStatus = code;
      },
      end() {},
    }
  );
  assert.equal(replayStatus, 403);

  const cookiePair = headers["Set-Cookie"].split(";")[0];

  // Subsequent /auth-check with cookie succeeds
  let authStatus = 0;
  bot.handleNeoAuthRequest(
    { method: "GET", url: "/auth-check", headers: { cookie: cookiePair } },
    {
      writeHead(code) {
        authStatus = code;
      },
      end() {},
    }
  );
  assert.equal(authStatus, 200);

  // Unauthenticated /auth-check returns 403 (no public Basic Auth prompt)
  let unauthStatus = 0;
  bot.handleNeoAuthRequest(
    { method: "GET", url: "/auth-check", headers: {} },
    {
      writeHead(code) {
        unauthStatus = code;
      },
      end() {},
    }
  );
  assert.equal(unauthStatus, 403);

  // Revoking sessions invalidates existing cookie immediately
  bot.revokeAllNeoSessions();
  let revokedStatus = 0;
  bot.handleNeoAuthRequest(
    { method: "GET", url: "/auth-check", headers: { cookie: cookiePair } },
    {
      writeHead(code) {
        revokedStatus = code;
      },
      end() {},
    }
  );
  assert.equal(revokedStatus, 403);

  // Private chat gets web_app + external URL; group gets URL only
  const privKb = bot.buildNeoKeyboard(123456, 123456);
  assert.ok(privKb.inline_keyboard[0][0].web_app.url.includes("?t="));
  assert.ok(privKb.inline_keyboard[1][0].url.includes("?t="));

  const grpKb = bot.buildNeoKeyboard(-100999, 123456);
  assert.ok(grpKb.inline_keyboard[0][0].url.includes("?t="));
  assert.equal(grpKb.inline_keyboard[0][0].web_app, undefined);

  assert.equal(bot.shouldAttachNeoButton("Please sign in via /neo to continue."), true);
  assert.equal(bot.shouldAttachNeoButton("All unit tests passed!"), false);
});

test("inbound Telegram photo and image document payload building", () => {
  // Picks largest photo resolution from msg.photo array
  const photoMeta = bot.extractTelegramImageMeta({
    message_id: 42,
    photo: [
      { file_id: "small_id", file_unique_id: "u1", width: 90, height: 90, file_size: 1200 },
      { file_id: "large_id", file_unique_id: "u3", width: 1280, height: 960, file_size: 84000 },
      { file_id: "med_id", file_unique_id: "u2", width: 320, height: 240, file_size: 12000 },
    ],
  });
  assert.equal(photoMeta.fileId, "large_id");
  assert.equal(photoMeta.isPhoto, true);
  assert.equal(photoMeta.name, "photo-u3.jpg");

  // Supports image/* documents and ignores non-image documents
  const imgDocMeta = bot.extractTelegramImageMeta({
    message_id: 43,
    document: {
      file_id: "doc_png",
      file_unique_id: "d1",
      file_name: "diagram.png",
      mime_type: "image/png",
    },
  });
  assert.deepEqual(imgDocMeta, {
    fileId: "doc_png",
    mime: "image/png",
    name: "diagram.png",
    isPhoto: false,
  });

  const pdfDocMeta = bot.extractTelegramImageMeta({
    message_id: 44,
    document: {
      file_id: "doc_pdf",
      file_name: "report.pdf",
      mime_type: "application/pdf",
    },
  });
  assert.equal(pdfDocMeta, null);

  // MIME inference and PromptInput.FileAttachment encoding
  assert.equal(bot.inferImageMime("photos/file_7.webp", "", "application/octet-stream"), "image/webp");
  assert.equal(bot.inferImageMime("documents/img", "image/png", ""), "image/png");

  const sampleBuf = Buffer.from("hello-png-bytes");
  const attachment = bot.buildPromptFileAttachment({
    buffer: sampleBuf,
    mime: "image/png",
    name: "diagram.png",
  });
  assert.deepEqual(attachment, {
    uri: `data:image/png;base64,${sampleBuf.toString("base64")}`,
    source: { type: "inline" },
    name: "diagram.png",
  });
  // Ensure strict PromptInput.FileAttachment keys (additionalProperties: false)
  assert.deepEqual(Object.keys(attachment).sort(), ["name", "source", "uri"]);

  // Default prompt text when caption is absent vs custom caption
  const noCaptionBody = bot.buildPromptRequestBody("", [attachment]);
  assert.equal(noCaptionBody.text, "Please look at this image.");
  assert.equal(noCaptionBody.files.length, 1);

  const withCaptionBody = bot.buildPromptRequestBody("  Explain this chart  ", [attachment]);
  assert.equal(withCaptionBody.text, "Explain this chart");
  assert.equal(withCaptionBody.files.length, 1);
});

test("outbound assistant and tool image part extraction", () => {
  const now = Date.now();
  const pngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const mediaUri = "/api/experimental/media/0123456789abcdef0123456789abcdef";

  const msgsDesc = [
    {
      type: "assistant",
      time: { created: now + 300 },
      content: [
        { type: "text", text: "Here is the **rendered** output." },
        { type: "image", data: pngB64, mime: "image/png", name: "inline.png", caption: "Inline chart" },
        { type: "file", uri: `data:image/jpeg;base64,/9j/4AAQ`, name: "from-data-uri.jpg" },
        { type: "file", uri: "https://cdn.example.com/report.pdf", mime: "application/pdf", name: "report.pdf" },
      ],
    },
    {
      type: "assistant",
      time: { created: now + 100 },
      content: [
        {
          type: "tool",
          name: "screenshot",
          state: {
            status: "completed",
            input: {},
            content: [
              { type: "text", text: "Captured screenshot" },
              { type: "file", uri: mediaUri, mime: "image/png", name: "page.png" },
              // Duplicate of same mediaUri should be deduplicated
              { type: "file", uri: mediaUri, mime: "image/png", name: "page.png" },
            ],
          },
        },
      ],
    },
    { type: "user", time: { created: now }, content: [] },
  ];

  const extracted = bot.extractAssistantReply(msgsDesc, now);
  assert.equal(extracted.text, "Here is the **rendered** output.");
  assert.equal(extracted.images.length, 3);
  assert.deepEqual(extracted.images[0], {
    kind: "url",
    url: mediaUri,
    mime: "image/png",
    name: "page.png",
  });
  assert.deepEqual(extracted.images[1], {
    kind: "base64",
    data: pngB64,
    mime: "image/png",
    name: "inline.png",
    caption: "Inline chart",
  });
  assert.deepEqual(extracted.images[2], {
    kind: "base64",
    data: "/9j/4AAQ",
    mime: "image/jpeg",
    name: "from-data-uri.jpg",
  });

  // Also test image_url and Anthropic-style source shapes
  assert.deepEqual(
    bot.extractImageFromPart({ type: "image", image_url: { url: "https://example.com/pic.webp" } }),
    { kind: "url", url: "https://example.com/pic.webp", mime: "image/png" }
  );
  assert.deepEqual(
    bot.extractImageFromPart({
      type: "image",
      source: { type: "base64", media_type: "image/webp", data: "UklGRg==" },
    }),
    { kind: "base64", data: "UklGRg==", mime: "image/webp" }
  );
});

test("sub-worker tool step formatting, chronological merging, and collapsible dropdown", () => {
  const now = 1_794_745_000_000;

  // 1. Formatting with worker/explore agent prefixes
  const workerShell = {
    id: "t1",
    name: "shell",
    status: "completed",
    detail: "npm test",
    agent: "worker",
    sessionID: "ses_child1",
    createdAt: now + 300,
  };
  const workerEdit = {
    id: "t2",
    name: "edit",
    status: "running",
    detail: "telegram-bot.cjs",
    agent: "worker",
    sessionID: "ses_child1",
    createdAt: now + 200,
  };
  const exploreGrep = {
    id: "t3",
    name: "grep",
    status: "error",
    detail: "handleSseFrame",
    agent: "explore",
    sessionID: "ses_child2",
    createdAt: now + 250,
  };

  assert.equal(bot.formatToolStepPlain(workerShell), "✓ [worker] $ npm test");
  assert.equal(bot.formatToolStepPlain(workerEdit), "▸ [worker] edit telegram-bot.cjs");
  assert.equal(bot.formatToolStepPlain(exploreGrep), "✗ [explore] grep handleSseFrame");

  assert.equal(bot.formatToolStepHtml(workerShell), "✓ [worker] <code>$ npm test</code>");
  assert.equal(bot.formatToolStepHtml(workerEdit), "▸ [worker] <code>edit telegram-bot.cjs</code>");
  assertValidTelegramHtml(bot.formatToolStepHtml(workerShell));
  assertValidTelegramHtml(bot.formatToolStepHtml(workerEdit));

  // 2. Extracting child tool steps from descendant messages (ignoring older turns)
  const childMsgsDesc = [
    {
      type: "assistant",
      agent: "worker",
      time: { created: now + 300 },
      content: [
        {
          type: "tool",
          id: "c_shell",
          name: "shell",
          time: { created: now + 310 },
          state: { status: "completed", input: { command: "npm test" } },
        },
      ],
    },
    {
      type: "assistant",
      agent: "worker",
      time: { created: now + 200 },
      content: [
        {
          type: "tool",
          id: "c_edit",
          name: "edit",
          time: { created: now + 210 },
          state: { status: "running", input: { path: "telegram-bot.cjs" } },
        },
      ],
    },
    { type: "user", time: { created: now + 150 }, content: [] },
    // Older turn message should be excluded by sinceTime
    {
      type: "assistant",
      agent: "worker",
      time: { created: now - 20_000 },
      content: [
        {
          type: "tool",
          id: "c_old",
          name: "read",
          time: { created: now - 19_000 },
          state: { status: "completed", input: { path: "old.txt" } },
        },
      ],
    },
  ];
  const childSteps = bot.extractChildToolSteps(childMsgsDesc, now, {
    sessionID: "ses_child1",
    agent: "worker",
  });
  assert.equal(childSteps.length, 2);
  assert.equal(bot.formatToolStepPlain(childSteps[0]), "▸ [worker] edit telegram-bot.cjs");
  assert.equal(bot.formatToolStepPlain(childSteps[1]), "✓ [worker] $ npm test");

  // 3. Merging parent and child steps chronologically, dropping redundant subagent call
  const parentMsgsDesc = [
    {
      type: "assistant",
      agent: "chief",
      time: { created: now + 400 },
      content: [
        {
          type: "tool",
          id: "p_sub2",
          name: "subagent",
          time: { created: now + 410 },
          state: {
            status: "completed",
            input: { agent: "explore", description: "Check logs" },
            metadata: { sessionID: "ses_child_empty" },
          },
        },
        { type: "text", text: "All sorted and tests passed." },
      ],
    },
    {
      type: "assistant",
      agent: "chief",
      time: { created: now + 50 },
      content: [
        {
          type: "tool",
          id: "p_read",
          name: "read",
          time: { created: now + 60 },
          state: { status: "completed", input: { path: "chief-memory.md" } },
        },
        {
          type: "tool",
          id: "p_sub1",
          name: "subagent",
          time: { created: now + 100 },
          state: {
            status: "completed",
            input: { agent: "worker", description: "Update bot" },
            metadata: { sessionID: "ses_child1" },
          },
        },
      ],
    },
    { type: "user", time: { created: now }, content: [] },
  ];
  const parentExt = bot.extractAssistantReply(parentMsgsDesc, now);
  const merged = bot.mergeToolSteps(parentExt.toolSteps, childSteps);

  assert.deepEqual(merged.map(bot.formatToolStepPlain), [
    "✓ read chief-memory.md",
    "▸ [worker] edit telegram-bot.cjs",
    "✓ [worker] $ npm test",
    "✓ subagent Check logs",
  ]);

  // 4. Live preview and final collapsed <blockquote expandable> dropdown preserve clean body
  const liveHtml = bot.buildLivePreviewHtml("ses_parent", {
    text: parentExt.text,
    thinking: "",
    toolsUsed: [],
    toolSteps: merged,
    showToolTraces: true,
  });
  assertValidTelegramHtml(liveHtml);
  assert.match(liveHtml, /\[worker\] <code>edit telegram-bot\.cjs<\/code>/);
  assert.match(liveHtml, /All sorted and tests passed\./);

  // 4b. When showToolTraces is false (default), raw tool traces are suppressed while calm human status & answer text stay visible
  const cleanWorkingHtml = bot.buildLivePreviewHtml("ses_parent", {
    text: "",
    thinking: "",
    toolsUsed: ["workspace_content", "glob_files", "read_file", "mcp_browseros-neo_run"],
    toolSteps: merged,
    showToolTraces: false,
    startedAt: Date.now() - 12_000,
  });
  assertValidTelegramHtml(cleanWorkingHtml);
  assert.match(cleanWorkingHtml, /<i>Updating workspace documents\.\.\.<\/i>/);
  assert.doesNotMatch(cleanWorkingHtml, /▸|workspace_content|glob_files|read_file|mcp_browseros-neo_run|telegram-bot\.cjs|\[worker\]|\(\d+s\)/);

  const cleanStreamingHtml = bot.buildLivePreviewHtml("ses_parent", {
    text: parentExt.text,
    thinking: "",
    toolsUsed: [],
    toolSteps: merged,
    showToolTraces: false,
  });
  assertValidTelegramHtml(cleanStreamingHtml);
  assert.match(cleanStreamingHtml, /<i>Updating workspace documents\.\.\.<\/i>/);
  assert.match(cleanStreamingHtml, /All sorted and tests passed\./);
  assert.doesNotMatch(cleanStreamingHtml, /▸|\[worker\]|telegram-bot\.cjs|chief-memory\.md/);

  const suffixHtml = bot.buildToolTraceBlockquote(merged, 1200);
  const finalChunks = bot.renderTelegramHtmlChunks(parentExt.text, {
    maxLen: 3900,
    prefixHtml: "",
    suffixHtml,
  });
  assert.equal(finalChunks.length, 1);
  assertValidTelegramHtml(finalChunks[0]);
  assert.equal(
    finalChunks[0],
    [
      "All sorted and tests passed.",
      "",
      "<blockquote expandable>✓ read chief-memory.md",
      "▸ [worker] edit telegram-bot.cjs",
      "✓ [worker] $ npm test",
      "✓ subagent Check logs</blockquote>",
    ].join("\n")
  );
});

test("SSE routing links child session events to parent active run", () => {
  const parentId = "ses_parent_sse";
  const childId = "ses_child_sse";
  let refreshes = 0;
  let updates = 0;
  let doneCalls = 0;
  const childSessions = new Map();

  bot.activeRunsBySession.set(parentId, {
    sessionID: parentId,
    childSessions,
    registerChildSession: (cid, meta) => {
      childSessions.set(cid, { id: cid, ...meta });
      bot.childToParentSession.set(cid, parentId);
    },
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    needsRefresh: false,
    scheduleUpdate: () => {
      updates += 1;
    },
    markDone: () => {
      doneCalls += 1;
    },
  });

  try {
    // 1. session.created links child -> parent and triggers refresh
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.created",
        created: 1000,
        data: { sessionID: childId, parentID: parentId, agent: "worker", title: "Run checks" },
      })}`
    );
    assert.equal(bot.childToParentSession.get(childId), parentId);
    assert.equal(childSessions.get(childId)?.agent, "worker");
    assert.equal(updates, 1);

    // 2. Child tool call triggers parent refresh
    bot.activeRunsBySession.get(parentId).needsRefresh = false;
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.tool.called",
        data: { sessionID: childId, assistantMessageID: "m1", id: "tc1", input: {}, executed: false },
      })}`
    );
    if (bot.activeRunsBySession.get(parentId).needsRefresh) refreshes += 1;
    assert.equal(refreshes, 1);
    assert.equal(updates, 2);

    // 3. Child idle refreshes parent but does NOT mark parent done
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.idle",
        data: { sessionID: childId },
      })}`
    );
    assert.equal(doneCalls, 0);
    assert.equal(updates, 3);

    // 4. Child text deltas do NOT leak into parent main body
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.text.delta",
        data: { sessionID: childId, assistantMessageID: "m1", delta: "internal worker prose" },
      })}`
    );
    assert.equal(bot.activeRunsBySession.get(parentId).textOrder.length, 0);

    // 5. Parent idle marks parent done
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.idle",
        data: { sessionID: parentId },
      })}`
    );
    assert.equal(doneCalls, 1);
  } finally {
    bot.activeRunsBySession.delete(parentId);
    bot.childToParentSession.delete(childId);
  }
});

test("background turn tracking starts for mapped parent session and ignores child or unmapped sessions", async () => {
  const parentId = "ses_bg_parent";
  const childId = "ses_bg_child";
  const childWithParentField = "ses_bg_child_inline";
  const unmappedId = "ses_bg_unmapped";

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      tgCalls.push({ method, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 900 + tgCalls.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes(`/api/session/${encodeURIComponent(parentId)}/message`)) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "msg_bg_reply",
              type: "assistant",
              time: { created: Date.now() },
              content: [
                {
                  type: "tool",
                  id: "t_bg",
                  name: "shell",
                  time: { created: Date.now() },
                  state: { status: "completed", input: { command: "echo done" } },
                },
                { type: "text", text: "Subagent finished! **Ready** to proceed." },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  bot.scopeBySession.set(parentId, { chatId: 555111, threadId: 77, userId: 555111 });
  bot.setToolTracesEnabled(555111, true);
  bot.childToParentSession.set(childId, parentId);

  try {
    // 1. Child session execution.started (known via childToParentSession) must NOT start background tracking
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.started",
        data: { sessionID: childId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.has(childId), false);
    assert.equal(bot.activeRunsBySession.has(parentId), false);

    // 2. Child session execution.started (known via data.parentID) must NOT start background tracking
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.started",
        data: { sessionID: childWithParentField, parentID: parentId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.has(childWithParentField), false);
    assert.equal(bot.childToParentSession.get(childWithParentField), parentId);

    // 3. Unmapped session must NOT start background tracking
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.started",
        data: { sessionID: unmappedId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.has(unmappedId), false);

    // 4. Mapped parent session without active foreground run starts background tracking
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.started",
        created: Date.now(),
        data: { sessionID: parentId },
      })}`
    );
    const bgRun = bot.activeRunsBySession.get(parentId);
    assert.ok(bgRun);
    assert.equal(bgRun.isBackground, true);

    // 5. Duplicate session.execution.started or text delta reuses same background run
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.started",
        data: { sessionID: parentId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.get(parentId), bgRun);

    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.text.delta",
        data: { sessionID: parentId, assistantMessageID: "m_bg", delta: "Subagent finished!" },
      })}`
    );
    assert.equal(bgRun.textByMsg.get("m_bg"), "Subagent finished!");

    // 6. Child idle while parent background run is active must NOT end parent background run
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.idle",
        data: { sessionID: childId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.has(parentId), true);

    // 7. Parent completion event stops tracking and delivers formatted reply to Telegram
    bot.handleSseFrame(
      `data: ${JSON.stringify({
        type: "session.execution.succeeded",
        data: { sessionID: parentId },
      })}`
    );
    assert.equal(bot.activeRunsBySession.has(parentId), false);

    // Wait briefly for async delivery microtasks
    await new Promise((r) => setTimeout(r, 30));
    const sendCalls = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].body.chat_id, 555111);
    assert.equal(sendCalls[0].body.message_thread_id, 77);
    assert.match(sendCalls[0].body.text, /Subagent finished! <b>Ready<\/b> to proceed\./);
    assert.match(sendCalls[0].body.text, /<blockquote expandable>✓ \$ echo done<\/blockquote>/);
  } finally {
    globalThis.fetch = origFetch;
    bot.activeRunsBySession.get(parentId)?.markDone?.();
    bot.activeRunsBySession.delete(parentId);
    bot.scopeBySession.delete(parentId);
    delete bot.state.showToolTracesByScope["555111"];
    bot.childToParentSession.delete(childId);
    bot.childToParentSession.delete(childWithParentField);
  }
});

test("gateway SSE events fold into the final Telegram reply text", async () => {
  const origFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      sent.push({ method, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 1000 + sent.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    // Child-session / session-info lookups return empty during delivery.
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const runTurn = async (sessionID, events) => {
    const chatId = 777000 + Math.floor(Math.random() * 100000);
    const runCtx = {
      sessionID,
      textByMsg: new Map(),
      textOrder: [],
      thinkingByMsg: new Map(),
      thinkingOrder: [],
      cachedToolSteps: [],
      needsRefresh: false,
      scheduleUpdate: () => {},
      markDone: () => {},
    };
    bot.activeRunsBySession.set(sessionID, runCtx);
    bot.scopeBySession.set(sessionID, { chatId, threadId: undefined, userId: chatId });
    try {
      for (const evt of events) bot.handleGatewayEvent(sessionID, evt);

      const folded = [...bot.transcript(sessionID)]
        .reverse()
        .flatMap((m) => (m.role === "assistant" ? m.content : []))
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("");
      assert.equal(folded, "Hello there", "adapter transcript should hold the folded answer");

      await bot.deliverTurnResult({
        chatId,
        threadId: undefined,
        sessionID,
        userId: chatId,
        statusMsg: null,
        startedAt: Date.now() - 1000,
        anchorMessageId: null,
        runCtx,
        skipIfEmpty: false,
      });
    } finally {
      bot.activeRunsBySession.delete(sessionID);
      bot.scopeBySession.delete(sessionID);
    }
  };

  try {
    // 1. Representative gateway envelope sequence (routes.eventStream /
    //    session-service.envelope): session, message.replace, text, status, complete.
    await runTurn("gw-reply-5events", [
      { type: "session", data: { conversationId: "gw-reply-5events" } },
      { type: "message.replace", data: { text: "" } },
      { type: "text", data: { text: "Hello there" } },
      { type: "status", data: { label: "Thinking" } },
      {
        type: "complete",
        data: {
          conversationId: "gw-reply-5events",
          message: { id: "m1", role: "assistant", text: "Hello there" },
        },
      },
    ]);

    // 2. Terminal-event-only answer (no text delta) - the original bug case.
    await runTurn("gw-reply-complete-only", [
      { type: "session", data: { conversationId: "gw-reply-complete-only" } },
      { type: "message.replace", data: { text: "" } },
      {
        type: "complete",
        data: {
          conversationId: "gw-reply-complete-only",
          message: { id: "m2", role: "assistant", text: "Hello there" },
        },
      },
    ]);

    const sendCalls = sent.filter((c) => c.method === "sendMessage");
    assert.equal(sendCalls.length, 2);
    for (const call of sendCalls) {
      assert.match(call.body.text, /Hello there/);
      assert.doesNotMatch(call.body.text, /no text output|Completed \(no text/);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- Synthetic envelope-shape tests (NOT live captures) ----
// These model the gateway envelope contract only. The authoritative regression
// tests use verbatim frames from the live gateway and are at the end of this file.

const LIVE_ANSWER = "Hello! How can I help you today?";
const liveCompleteEvent = (nativeId) => ({
  type: "complete",
  data: {
    conversationId: nativeId,
    message: {
      id: "assistant-699344b3-5ca9-4094-9095-07c56df01299",
      role: "assistant",
      text: LIVE_ANSWER,
      components: [],
      createdAt: "2026-11-16T18:03:22.460Z",
    },
  },
});

test("LIVE SHAPE: streamed text deltas plus terminal complete deliver the real omos answer", async () => {
  const nativeId = "m3mDdFDURtAm";
  const localId = "gw-live-stream";
  const events = [
    { type: "session", data: { conversationId: nativeId } },
    { type: "message.replace", data: { text: "" } },
    { type: "text", data: { text: "Hello" } },
    { type: "text", data: { text: "! How can I help you today?\n" } },
    { type: "status", data: { label: "[notice]" } },
    { type: "status", data: { label: "Checking work contract..." } },
    liveCompleteEvent(nativeId),
  ];

  assert.equal(bot.gatewayEnvelopeText(events[events.length - 1].data), LIVE_ANSWER);

  const origFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes("api.telegram.org")) {
      sent.push({ method: String(url).split("/").pop(), body: opts.body ? JSON.parse(opts.body) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 7000 + sent.length } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const chatId = 9000000001;
  const updates = [];
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    needsRefresh: false,
    scheduleUpdate: () => updates.push([...runCtx.textByMsg.values()].join("")),
    markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  bot.scopeBySession.set(localId, { chatId, threadId: undefined, userId: chatId });
  try {
    for (const evt of events) bot.handleGatewayEvent(localId, evt);

    // Incremental deltas streamed into the run accumulator and drove live previews.
    assert.ok(updates.length >= 2, "text deltas should drive throttled live-preview updates");
    assert.equal(runCtx.textByMsg.get("default"), LIVE_ANSWER);
    const preview = bot.buildLivePreviewHtml(localId, { text: runCtx.textByMsg.get("default") });
    assert.match(preview, /How can I help you today\?/);

    // Durable transcript holds the authoritative full answer.
    const folded = bot.transcript(localId)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    assert.equal(folded, LIVE_ANSWER);

    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID: localId,
      userId: chatId,
      statusMsg: null,
      startedAt: Date.now() - 5000,
      anchorMessageId: null,
      runCtx,
      skipIfEmpty: false,
    });
    const replies = sent.filter((c) => c.method === "sendMessage");
    assert.equal(replies.length, 1);
    assert.match(replies[0].body.text, /Hello! How can I help you today\?/);
    assert.doesNotMatch(replies[0].body.text, /Done\./);
  } finally {
    globalThis.fetch = origFetch;
    bot.activeRunsBySession.delete(localId);
    bot.scopeBySession.delete(localId);
  }
});

test("LIVE SHAPE: complete-only answer (no text delta) still delivers the real text", async () => {
  const nativeId = "fcwObp_4goIu";
  const localId = "gw-live-complete-only";
  const origFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).includes("api.telegram.org")) {
      sent.push({ method: String(url).split("/").pop(), body: opts.body ? JSON.parse(opts.body) : {} });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 8000 + sent.length } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const chatId = 6107551880;
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    needsRefresh: false,
    scheduleUpdate: () => {},
    markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  bot.scopeBySession.set(localId, { chatId, threadId: undefined, userId: chatId });
  try {
    bot.handleGatewayEvent(localId, { type: "session", data: { conversationId: nativeId } });
    bot.handleGatewayEvent(localId, { type: "message.replace", data: { text: "" } });
    bot.handleGatewayEvent(localId, liveCompleteEvent(nativeId));

    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID: localId,
      userId: chatId,
      statusMsg: null,
      startedAt: Date.now() - 5000,
      anchorMessageId: null,
      runCtx,
      skipIfEmpty: false,
    });
    const replies = sent.filter((c) => c.method === "sendMessage");
    assert.equal(replies.length, 1);
    assert.match(replies[0].body.text, /Hello! How can I help you today\?/);
    assert.doesNotMatch(replies[0].body.text, /Done\./);
  } finally {
    globalThis.fetch = origFetch;
    bot.activeRunsBySession.delete(localId);
    bot.scopeBySession.delete(localId);
  }
});

test("LIVE SHAPE: SessionNotFound error is not fabricated into a chat reply", async () => {
  const localId = "gw-live-session-not-found";
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    needsRefresh: false,
    scheduleUpdate: () => {},
    markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  try {
    bot.handleGatewayEvent(localId, {
      type: "session",
      data: { conversationId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
    });
    bot.handleGatewayEvent(localId, { type: "error", data: { message: "SessionNotFound" } });
    const folded = bot.transcript(localId)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    assert.equal(folded, "");
  } finally {
    bot.activeRunsBySession.delete(localId);
  }
});

test("native session id learned from SSE is reused for prompts (never the synthetic local id)", async () => {
  const nativeId = "m3mDdFDURtAm";
  const origFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, opts = {}) => {
    bodies.push(opts.body ? JSON.parse(opts.body) : {});
    return new Response(JSON.stringify({ turn: "turn-" + (bodies.length), session: null }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const session = (await bot.ocFetch("/api/session", {
      method: "POST",
      body: JSON.stringify({}),
    })).data;
    const localId = session.id;

    // Before the native has spoken, the prompt omits `session` entirely so the
    // native creates a real session instead of rejecting a synthetic UUID.
    await bot.ocFetch(`/api/session/${encodeURIComponent(localId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "Hi" }),
    });
    const firstPrompt = bodies[bodies.length - 1];
    assert.equal(firstPrompt.text, "Hi");
    assert.equal(Object.hasOwn(firstPrompt, "session"), false);
    assert.notEqual(firstPrompt.session, localId);

    // Live `session` + `complete` envelopes teach the adapter the native id.
    bot.handleGatewayEvent(localId, { type: "session", data: { conversationId: nativeId } });
    bot.handleGatewayEvent(localId, liveCompleteEvent(nativeId));
    assert.equal(bot.getRealSessionId(localId), nativeId);

    // The next prompt reuses the real native id, so the native keeps context.
    await bot.ocFetch(`/api/session/${encodeURIComponent(localId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "Hello world" }),
    });
    const secondPrompt = bodies[bodies.length - 1];
    assert.equal(secondPrompt.session, nativeId);
    assert.notEqual(secondPrompt.session, localId);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---- REAL live captures from omos-neo-sandbox (2026-11-16), verbatim SSE frames ----
// Re-captured after setting OMOS_CONTRACT_REVIEW=0 in the gateway ui-host process.
// These are the exact data: frames from curl -N /api/host/events?turn=<turn>.
const REAL_CAPTURE_HELLO_FRAMES = [
  {"type":"session","data":{"conversationId":"lOTo7IpA7IYH"}},
  {"type":"session","data":{"conversationId":"lOTo7IpA7IYH"}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"text","data":{"text":"Hello! How can I help you today?"}},
  {"type":"complete","data":{"conversationId":"lOTo7IpA7IYH","message":{"id":"assistant-d59dc912-a029-43fa-afbb-881be5432f4b","role":"assistant","text":"Hello! How can I help you today?","components":[],"createdAt":"2026-11-16T21:18:50.245Z"}}},
];
const REAL_CAPTURE_WHAT_FRAMES = [
  {"type":"session","data":{"conversationId":"nzsrtyzqjVSa"}},
  {"type":"session","data":{"conversationId":"nzsrtyzqjVSa"}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"glob_files","id":"call_3422464774349371350","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_3422464774349371350","status":"running","data":{"path":null,"action":null,"progress":"Matching **/*"}}},
  {"type":"status","data":{"label":"Matching **/*"}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_3422464774349371350","status":"completed","data":{"path":null,"action":null,"progress":"Matching **/*","summary":"Matching **/*"}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349373013","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349373013","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349373013","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349369810","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349369810","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_3422464774349369810","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217619","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217619","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217619","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194219458","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194219458","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194219458","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217201","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217201","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_17774950478194217201","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"read_file","id":"call_17774950478194219040","status":"running","data":{"path":"outside-ir35-linkedin-20261114/campaign.json","action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"read_file","id":"call_17774950478194219040","status":"running","data":{"path":"outside-ir35-linkedin-20261114/campaign.json","action":null,"progress":"Reading outside-ir35-linkedin-20261114/campaign.json"}}},
  {"type":"status","data":{"label":"Reading outside-ir35-linkedin-20261114/campaign.json"}},
  {"type":"component.update","data":{"type":"tool","title":"read_file","id":"call_17774950478194219040","status":"completed","data":{"path":"outside-ir35-linkedin-20261114/campaign.json","action":null,"progress":"Reading outside-ir35-linkedin-20261114/campaign.json","summary":"Reading outside-ir35-linkedin-20261114/campaign.json"}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"glob_files","id":"call_10208122213270321650","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_10208122213270321650","status":"running","data":{"path":null,"action":null,"progress":"Matching *"}}},
  {"type":"status","data":{"label":"Matching *"}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_10208122213270321650","status":"completed","data":{"path":null,"action":null,"progress":"Matching *","summary":"Matching *"}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270322509","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270322509","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270322509","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270319272","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270319272","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_10208122213270319272","status":"failed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Failed: Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"read_tool_result","id":"call_10208122213270320131","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"read_tool_result","id":"call_10208122213270320131","status":"running","data":{"path":null,"action":null,"progress":"Reading tool result"}}},
  {"type":"status","data":{"label":"Reading tool result"}},
  {"type":"component.update","data":{"type":"tool","title":"read_tool_result","id":"call_10208122213270320131","status":"completed","data":{"path":null,"action":null,"progress":"Reading tool result","summary":"Reading tool result"}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809890000","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809890000","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809890000","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889907","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889907","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889907","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889814","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889814","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889814","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"component","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889721","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889721","status":"running","data":{"path":null,"action":null,"progress":"Retrieving workspace content "}}},
  {"type":"status","data":{"label":"Retrieving workspace content"}},
  {"type":"component.update","data":{"type":"tool","title":"workspace_content","id":"call_15666552996809889721","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"glob_files","id":"call_9971907104656667459","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_9971907104656667459","status":"running","data":{"path":null,"action":null,"progress":"Matching *.*"}}},
  {"type":"status","data":{"label":"Matching *.*"}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_9971907104656667459","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.*","summary":"Matching *.*"}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"component","data":{"type":"tool","title":"glob_files","id":"call_15904208072429363853","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_15904208072429363853","status":"running","data":{"path":null,"action":null,"progress":"Matching *.json"}}},
  {"type":"status","data":{"label":"Matching *.json"}},
  {"type":"component","data":{"type":"tool","title":"glob_files","id":"call_15904208072429364392","status":"running","data":{"path":null,"action":null}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_15904208072429364392","status":"running","data":{"path":null,"action":null,"progress":"Matching *.csv"}}},
  {"type":"status","data":{"label":"Matching *.csv"}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_15904208072429363853","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.json","summary":"Matching *.json"}}},
  {"type":"component.update","data":{"type":"tool","title":"glob_files","id":"call_15904208072429364392","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.csv","summary":"Matching *.csv"}}},
  {"type":"message.replace","data":{"text":""}},
  {"type":"text","data":{"text":"Nothing is currently running in the background (`background host` reports `running: false"}},
  {"type":"text","data":{"text":"`). Here is the current state of the workspace and task queue:\n\n### 1. Workspace Files\n- **`outside-ir35"}},
  {"type":"text","data":{"text":"-linkedin-20261114/`**: Contains a UK outside-IR35 LinkedIn job-application campaign:\n  "}},
  {"type":"text","data":{"text":"- `campaign.json` shows `\"target\": 100`, `\"status\": \"active\"`, and `\"submitted_verified\": 36"}},
  {"type":"text","data":{"text":"`.\n  - Supporting files: `application-profile.json`, `clearance-user-confirmed.json`, `dedupe-index.json`,"}},
  {"type":"text","data":{"text":" `experience.json`, `master-career.json`, `review-log.json`, and `submitted.csv`."}},
  {"type":"text","data":{"text":"\n  - Per-application subdirectories (`linkedin-<id>/`) contain tailored CVs (`.html`/`.pdf`), `cover.txt`,"}},
  {"type":"text","data":{"text":" and `confirmation.png` receipts.\n- **`omos/`**: Contains the workspace state database (`omos.fossil`, `omos.fossil-"}},
  {"type":"text","data":{"text":"shm`, `omos.fossil-wal`).\n\n### 2. Contracts & Attention Queue\n- **13 items"}},
  {"type":"text","data":{"text":" in `attention`** (none currently marked `actionable: true`):\n  - **2 blocked task-state items**,"}},
  {"type":"text","data":{"text":" including `07d9528f...` (*\"From the campaign data, list the company and role for each of"}},
  {"type":"text","data":{"text":" the three most recently submitted applications.\"*), which has no verified completion publication yet, and `85c0f118...`.\n"}},
  {"type":"text","data":{"text":"  - **11 waiting background contracts**, stopped before verified publication or paused on governance/lock conditions (`The worker stopped before verified publication.`,"}},
  {"type":"text","data":{"text":" `workspace_governance_pending`, `WorkspaceBusy`). Notable retained ones include:\n    - `6ae12b9c..."}},
  {"type":"text","data":{"text":"` (*\"Apply for 100 outside or inside or outside ir35 jobs on linkedin that match my profile\"*) — "}},
  {"type":"text","data":{"text":"`waiting`\n    - `bda94382...` (`$mercor-odin-review`) — `waiting` / blocked needing"}},
  {"type":"text","data":{"text":" input\n- **Recent sessions**: Mostly short check-ins (`\"Hello....\"`, `\"What is going on?\"`)"}},
  {"type":"text","data":{"text":" and several recent queries asking for the last 3 submitted applications from `campaign.json` / `submitted.csv"}},
  {"type":"text","data":{"text":"` (some still listed as `active` or `paused` contracts).\n\nLet me know what you'd like to do—e"}},
  {"type":"text","data":{"text":".g., inspect the campaign progress, check the latest submitted applications, review a specific contract, or start a new task."}},
  {"type":"complete","data":{"conversationId":"nzsrtyzqjVSa","message":{"id":"assistant-93a46c6a-564c-4cea-99d6-3fd81fb542aa","role":"assistant","text":"Nothing is currently running in the background (background host reports running: false). Here is the current state of the workspace and task queue:\n\n### 1. Workspace Files\n- outside-ir35-linkedin-20261114/: Contains a UK outside-IR35 LinkedIn job-application campaign:\n  - campaign.json shows \"target\": 100, \"status\": \"active\", and \"submitted_verified\": 36.\n  - Supporting files: application-profile.json, clearance-user-confirmed.json, dedupe-index.json, experience.json, master-career.json, review-log.json, and submitted.csv.\n  - Per-application subdirectories (linkedin-<id>/) contain tailored CVs (.html/.pdf), cover.txt, and confirmation.png receipts.\n- omos/: Contains the workspace state database (omos.fossil, omos.fossil-shm, omos.fossil-wal).\n\n### 2. Contracts & Attention Queue\n- 13 items in attention (none currently marked actionable: true):\n  - 2 blocked task-state items, including 07d9528f... (\"From the campaign data, list the company and role for each of the three most recently submitted applications.\"), which has no verified completion publication yet, and 85c0f118....\n  - 11 waiting background contracts, stopped before verified publication or paused on governance/lock conditions (The worker stopped before verified publication., workspace_governance_pending, WorkspaceBusy). Notable retained ones include:\n    - 6ae12b9c... (\"Apply for 100 outside or inside or outside ir35 jobs on linkedin that match my profile\") — waiting\n    - bda94382... ($mercor-odin-review) — waiting / blocked needing input\n- Recent sessions: Mostly short check-ins (\"Hello....\", \"What is going on?\") and several recent queries asking for the last 3 submitted applications from campaign.json / submitted.csv (some still listed as active or paused contracts).\n\nLet me know what you'd like to do—e.g., inspect the campaign progress, check the latest submitted applications, review a specific contract, or start a new task.","components":[{"type":"tool","title":"glob_files","id":"call_3422464774349371350","status":"completed","data":{"path":null,"action":null,"progress":"Matching **/*","summary":"Matching **/*"}},{"type":"tool","title":"workspace_content","id":"call_3422464774349373013","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_3422464774349369810","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_17774950478194217619","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_17774950478194219458","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_17774950478194217201","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"read_file","id":"call_17774950478194219040","status":"completed","data":{"path":"outside-ir35-linkedin-20261114/campaign.json","action":null,"progress":"Reading outside-ir35-linkedin-20261114/campaign.json","summary":"Reading outside-ir35-linkedin-20261114/campaign.json"}},{"type":"tool","title":"glob_files","id":"call_10208122213270321650","status":"completed","data":{"path":null,"action":null,"progress":"Matching *","summary":"Matching *"}},{"type":"tool","title":"workspace_content","id":"call_10208122213270322509","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_10208122213270319272","status":"failed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Failed: Retrieving workspace content "}},{"type":"tool","title":"read_tool_result","id":"call_10208122213270320131","status":"completed","data":{"path":null,"action":null,"progress":"Reading tool result","summary":"Reading tool result"}},{"type":"tool","title":"workspace_content","id":"call_15666552996809890000","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_15666552996809889907","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_15666552996809889814","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"workspace_content","id":"call_15666552996809889721","status":"completed","data":{"path":null,"action":null,"progress":"Retrieving workspace content ","summary":"Retrieving workspace content "}},{"type":"tool","title":"glob_files","id":"call_9971907104656667459","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.*","summary":"Matching *.*"}},{"type":"tool","title":"glob_files","id":"call_15904208072429363853","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.json","summary":"Matching *.json"}},{"type":"tool","title":"glob_files","id":"call_15904208072429364392","status":"completed","data":{"path":null,"action":null,"progress":"Matching *.csv","summary":"Matching *.csv"}}],"createdAt":"2026-11-16T21:19:40.864Z"}}},
];

test("REAL CAPTURE: Hello.... turn frames fold to the conversational answer, not Done.", async () => {
  const complete = REAL_CAPTURE_HELLO_FRAMES.find((f) => f.type === "complete");
  const expected = complete.data.message.text;
  assert.equal(expected, "Hello! How can I help you today?");
  assert.ok(!REAL_CAPTURE_HELLO_FRAMES.some((f) => f.type === "input" || f.type === "error"));

  const localId = "real-capture-hello";
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(), textOrder: [], thinkingByMsg: new Map(), thinkingOrder: [],
    cachedToolSteps: [], needsRefresh: false, scheduleUpdate: () => {}, markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  try {
    for (const evt of REAL_CAPTURE_HELLO_FRAMES) bot.handleGatewayEvent(localId, evt);
    const folded = bot.transcript(localId)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content).filter((p) => p.type === "text").map((p) => p.text).join("");
    assert.equal(folded, expected);
    assert.equal(runCtx.textByMsg.get("default"), expected);

    const origFetch = globalThis.fetch;
    const sent = [];
    globalThis.fetch = async (url, opts = {}) => {
      if (String(url).includes("api.telegram.org")) {
        sent.push({ method: String(url).split("/").pop(), body: opts.body ? JSON.parse(opts.body) : {} });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 9000 + sent.length } }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    };
    try {
      await bot.deliverTurnResult({
        chatId: 9000000001, threadId: undefined, sessionID: localId, userId: 9000000001,
        statusMsg: null, startedAt: Date.now() - 10000, anchorMessageId: null, runCtx, skipIfEmpty: false,
      });
    } finally { globalThis.fetch = origFetch; }
    const replies = sent.filter((c) => c.method === "sendMessage");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].body.text, expected);
    assert.doesNotMatch(replies[0].body.text, /Done\./);
  } finally { bot.activeRunsBySession.delete(localId); }
});

test("REAL CAPTURE: What is going on? emits complete (no input/permission) and full answer text", async () => {
  const frames = REAL_CAPTURE_WHAT_FRAMES;
  const complete = frames.find((f) => f.type === "complete");
  const expected = complete.data.message.text;
  assert.ok(expected.length > 500, "answer should be the full workspace summary");
  assert.ok(!frames.some((f) => f.type === "input" || f.type === "error" || f.type === "permission"),
    "a working turn must not stall on a protected question or permission request");
  const deltas = frames.filter((f) => f.type === "text").map((f) => f.data.text).join("");
  assert.ok(deltas.length > 500, "streamed text deltas must be present");
  // Streamed deltas carry the rich Markdown formatting while legacy terminal
  // `complete` frames strip bold/code markers; preserve the richer Markdown
  // whenever both cover the exact same plain text.
  assert.ok(frames.some((f) => f.type === "component"), "tool activity frames must be present");

  const localId = "real-capture-what";
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(), textOrder: [], thinkingByMsg: new Map(), thinkingOrder: [],
    cachedToolSteps: [], needsRefresh: false, scheduleUpdate: () => {}, markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  try {
    for (const evt of frames) bot.handleGatewayEvent(localId, evt);
    const folded = bot.transcript(localId)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content).filter((p) => p.type === "text").map((p) => p.text).join("");
    assert.equal(folded, deltas);
    assert.equal(runCtx.textByMsg.get("default"), deltas);
  } finally { bot.activeRunsBySession.delete(localId); }
});

test("permission and interrupt calls translate synthetic session id to real native session id and turn", async () => {
  const nativeId = "J3cPgwXqK5fN";
  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({
      url: String(url),
      method: opts.method || "GET",
      body: opts.body ? JSON.parse(opts.body) : null,
    });
    return new Response(JSON.stringify({ turn: "turn-perm-1", session: nativeId, ok: true, pending: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const created = (await bot.ocFetch("/api/session", {
      method: "POST",
      body: JSON.stringify({}),
    })).data;
    const localId = created.id;
    await bot.ocFetch(`/api/session/${encodeURIComponent(localId)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "Run check" }),
    });
    bot.handleGatewayEvent(localId, { type: "session", data: { conversationId: nativeId } });

    await bot.ocFetch(
      `/api/session/${encodeURIComponent(localId)}/permission/42/reply`,
      { method: "POST", body: JSON.stringify({ decision: "allow" }) }
    );
    const permCall = calls.at(-1);
    assert.match(permCall.url, /\/api\/host\/input$/);
    assert.equal(permCall.body.session, nativeId);
    assert.equal(permCall.body.turn, "turn-perm-1");
    assert.equal(permCall.body.requestId, "42");
    assert.equal(permCall.body.optionId, "approve");

    await bot.ocFetch(
      `/api/session/${encodeURIComponent(localId)}/interrupt`,
      { method: "POST" }
    );
    const cancelCall = calls.at(-1);
    assert.match(cancelCall.url, /\/api\/host\/cancel$/);
    assert.equal(cancelCall.body.session, nativeId);
    assert.equal(cancelCall.body.turn, "turn-perm-1");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("summarizeToolPart formats native omos tool names and progress metadata", () => {
  const step1 = bot.summarizeToolPart({
    id: "c1",
    name: "read_file",
    state: { status: "completed", input: { path: "outside-ir35-linkedin-20261114/campaign.json" } },
  });
  assert.equal(step1.detail, "outside-ir35-linkedin-20261114/campaign.json");

  const step2 = bot.summarizeToolPart({
    id: "c2",
    name: "mcp_browseros-neo_run",
    state: { status: "running", input: { progress: "MCP: mcp_browseros-neo_run" } },
  });
  assert.equal(step2.detail, "MCP: mcp_browseros-neo_run");
});

test("startEventStream stops immediately on terminal complete and caps idle SSE retry spam", async () => {
  const origFetch = globalThis.fetch;
  let sseHits = 0;
  let mode = "complete";

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("/api/host/agent")) {
      return new Response(JSON.stringify({ turn: "turn-sse-cap", session: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (u.includes("/api/host/events")) {
      sseHits++;
      if (mode === "fail") {
        throw new TypeError("fetch failed");
      }
      const frames =
        `data: ${JSON.stringify({ type: "session", data: { conversationId: "native-cap-1" } })}\n\n` +
        `data: ${JSON.stringify({
          type: "complete",
          data: {
            conversationId: "native-cap-1",
            message: { id: "m-cap", role: "assistant", text: "Hi there!" },
          },
        })}\n\n`;
      return new Response(frames, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response("{}", { status: 200 });
  };

  const stopStream = bot.startEventStream({
    baseRetryMs: 10,
    maxRetryMs: 40,
    maxIdleErrors: 3,
  });
  try {
    // 1. Terminal complete frame stops the outer loop after 1 SSE connection.
    const s1 = (await bot.ocFetch("/api/session", { method: "POST", body: "{}" })).data;
    await bot.ocFetch(`/api/session/${encodeURIComponent(s1.id)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "Hi" }),
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sseHits, 1, "completed SSE turn must not reconnect in a loop");

    // 2. Idle session encountering fetch failures backs off and stops at maxIdleErrors.
    sseHits = 0;
    mode = "fail";
    const s2 = (await bot.ocFetch("/api/session", { method: "POST", body: "{}" })).data;
    await bot.ocFetch(`/api/session/${encodeURIComponent(s2.id)}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text: "Test retry cap" }),
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sseHits, 3, "idle session SSE retries must stop at maxIdleErrors");
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("gateway error event with empty assistant text delivers explicit failure notice instead of Done. or silence", async () => {
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      tgCalls.push({
        method: u.split("/").pop(),
        body: opts.body ? JSON.parse(opts.body) : {},
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9500 + tgCalls.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const chatId = 6107551899;
  const localId = "gw-error-invalid-tool-name";
  const runCtx = {
    sessionID: localId,
    textByMsg: new Map(),
    textOrder: [],
    thinkingByMsg: new Map(),
    thinkingOrder: [],
    cachedToolSteps: [],
    turnError: "",
    needsRefresh: false,
    scheduleUpdate: () => {},
    markDone: () => {},
  };
  bot.activeRunsBySession.set(localId, runCtx);
  bot.scopeBySession.set(localId, { chatId, threadId: undefined, userId: chatId });

  try {
    bot.handleGatewayEvent(localId, { type: "session", data: { conversationId: "J3cPgwXqK5fN" } });
    bot.handleGatewayEvent(localId, { type: "status", data: { label: "Resolving this request against the conversation..." } });
    bot.handleGatewayEvent(localId, { type: "error", data: { message: "InvalidToolName" } });

    assert.equal(runCtx.turnError, "InvalidToolName");
    const folded = bot
      .transcript(localId)
      .filter((m) => m.role === "assistant")
      .flatMap((m) => m.content)
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("");
    assert.equal(folded, "", "raw error code must not pollute durable assistant transcript");

    // 1. Foreground turn with an existing Working... placeholder edits it to a visible failure notice.
    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID: localId,
      userId: chatId,
      statusMsg: { message_id: 4242 },
      startedAt: Date.now() - 2000,
      anchorMessageId: null,
      runCtx,
      skipIfEmpty: false,
    });
    const edits = tgCalls.filter((c) => c.method === "editMessageText");
    assert.equal(edits.length, 1);
    assert.equal(edits[0].body.message_id, 4242);
    assert.match(edits[0].body.text, /Request failed/);
    assert.match(edits[0].body.text, /InvalidToolName/);
    assert.doesNotMatch(edits[0].body.text, /^Done\.$/);

    // 2. Background turn with skipIfEmpty: true and no statusMsg still sends the error notice.
    tgCalls.length = 0;
    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID: localId,
      userId: chatId,
      statusMsg: null,
      startedAt: Date.now() - 2000,
      anchorMessageId: null,
      runCtx,
      skipIfEmpty: true,
    });
    const sends = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sends.length, 1);
    assert.match(sends[0].body.text, /Request failed/);
    assert.match(sends[0].body.text, /InvalidToolName/);
  } finally {
    globalThis.fetch = origFetch;
    bot.activeRunsBySession.delete(localId);
    bot.scopeBySession.delete(localId);
  }
});

test("Git-Repo Telegram adapter: concurrent streams + main without per-chat blocking, branch badges, swipe-to-reply replyToTurnId, topic threadId preservation, and /branches", async () => {
  assert.equal(bot.repoIdForScope(9000000001, undefined), "dm:9000000001");
  assert.equal(bot.repoIdForScope(-100555, 88), "topic:-100555:88");
  assert.equal(bot.formatBranchBadgeHtml("main"), "");
  assert.equal(bot.formatBranchBadgeHtml("stream/grant-applications"), "");
  process.env.TELEGRAM_SHOW_BRANCH_HEADERS = "1";
  try {
    assert.equal(
      bot.formatBranchBadgeHtml("stream/grant-applications"),
      "🌿 <code>stream/grant-applications</code>"
    );
  } finally {
    delete process.env.TELEGRAM_SHOW_BRANCH_HEADERS;
  }

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  const agentBodies = [];
  let nextMsgId = 5000;

  // Controllable SSE streams per turnId so we can finish main BEFORE stream/grant-applications finishes!
  const sseControllers = new Map();
  const makeControllableSse = (turnId) =>
    new ReadableStream({
      start(controller) {
        sseControllers.set(turnId, {
          push(evt) {
            controller.enqueue(
              new TextEncoder().encode(`data: ${JSON.stringify(evt)}\n\n`)
            );
          },
          close() {
            controller.close();
          },
        });
      },
    });

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      const body = JSON.parse(opts.body);
      agentBodies.push(body);
      if (body.replyToTurnId === "turn-grant-1") {
        return new Response(
          JSON.stringify({
            turn: "turn-grant-2",
            session: "sess-grant-1",
            repoId: body.repoId,
            branch: "stream/grant-applications",
            branchTitle: "Grant Applications",
            routeReason: "reply_to",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (body.text.includes("What streams")) {
        return new Response(
          JSON.stringify({
            turn: "turn-main-1",
            session: "sess-main",
            repoId: body.repoId,
            branch: "main",
            branchTitle: "Main",
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          turn: "turn-grant-1",
          session: null,
          repoId: body.repoId,
          branch: "stream/grant-applications",
          branchTitle: "Grant Applications",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/events")) {
      const turnId = new URL(u).searchParams.get("turn");
      return new Response(makeControllableSse(turnId), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (u.includes("/api/host/branches")) {
      return new Response(
        JSON.stringify({
          repoId: "topic:-100999:77",
          mainStatus: "idle",
          branches: [
            {
              name: "stream/grant-applications",
              status: "completed",
              turnCount: 2,
              summary: "Drafted UK Innovator grant matrix and saved report.",
            },
            {
              name: "stream/broken-sync",
              status: "failed",
              turnCount: 1,
              error: "InvalidToolName",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ status: "running" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });
  const userId = 777123;
  const chatId = -100999;
  const threadId = 77;
  if (!bot.state.allowedUserIds.includes(userId)) {
    bot.state.allowedUserIds.push(userId);
  }

  try {
    // 1. Fire Message 1 (work stream) AND Message 2 (main check) CONCURRENTLY without awaiting Message 1!
    const p1 = bot.handleUpdate({
      update_id: 1,
      message: {
        message_id: 101,
        from: { id: userId },
        chat: { id: chatId },
        message_thread_id: threadId,
        text: "Research grant applications and write matrix",
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    const p2 = bot.handleUpdate({
      update_id: 2,
      message: {
        message_id: 102,
        from: { id: userId },
        chat: { id: chatId },
        message_thread_id: threadId,
        text: "What streams are running right now?",
      },
    });

    await new Promise((r) => setTimeout(r, 40));

    // Both POST /api/host/agent calls fired concurrently with topic repoId!
    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[0].repoId, "topic:-100999:77");
    assert.equal(agentBodies[1].repoId, "topic:-100999:77");

    // Finish Message 2 (`main`) FIRST while Message 1 (`stream/grant-applications`) is still running!
    const ctlMain = sseControllers.get("turn-main-1");
    assert.ok(ctlMain);
    ctlMain.push({
      type: "session",
      data: { conversationId: "sess-main", turnId: "turn-main-1", branch: "main" },
    });
    ctlMain.push({
      type: "complete",
      data: {
        conversationId: "sess-main",
        turnId: "turn-main-1",
        branch: "main",
        message: { role: "assistant", text: "stream/grant-applications is currently running." },
      },
    });
    ctlMain.close();
    await p2;

    // Now finish Message 1 (`stream/grant-applications`)!
    const ctlGrant1 = sseControllers.get("turn-grant-1");
    assert.ok(ctlGrant1);
    ctlGrant1.push({
      type: "session",
      data: {
        conversationId: "sess-grant-1",
        turnId: "turn-grant-1",
        branch: "stream/grant-applications",
      },
    });
    ctlGrant1.push({
      type: "complete",
      data: {
        conversationId: "sess-grant-1",
        turnId: "turn-grant-1",
        branch: "stream/grant-applications",
        message: { role: "assistant", text: "Grant matrix v1 complete." },
      },
    });
    ctlGrant1.close();
    await p1;

    // Verify status bubbles preserved message_thread_id and omitted redundant DM quote-replies!
    const initialStatuses = tgCalls.filter(
      (c) => c.method === "sendMessage" && /Thinking\.\.\./.test(c.body.text || "")
    );
    assert.equal(initialStatuses.length, 2);
    assert.equal(initialStatuses[0].body.reply_to_message_id, undefined);
    assert.equal(initialStatuses[1].body.reply_to_message_id, undefined);
    assert.equal(initialStatuses[0].body.message_thread_id, 77);
    assert.equal(initialStatuses[1].body.message_thread_id, 77);
    const grantBubbleId = initialStatuses[0].message_id;
    const mainBubbleId = initialStatuses[1].message_id;

    const grantFinalEdit = tgCalls
      .filter((c) => c.method === "editMessageText" && c.body.message_id === grantBubbleId)
      .at(-1);
    const mainFinalEdit = tgCalls
      .filter((c) => c.method === "editMessageText" && c.body.message_id === mainBubbleId)
      .at(-1);
    assert.ok(grantFinalEdit);
    assert.ok(mainFinalEdit);
    assertValidTelegramHtml(grantFinalEdit.body.text);
    assertValidTelegramHtml(mainFinalEdit.body.text);
    assert.doesNotMatch(grantFinalEdit.body.text, /🌿 <code>stream\/grant-applications<\/code>/);
    assert.match(grantFinalEdit.body.text, /Grant matrix v1 complete\./);
    assert.doesNotMatch(mainFinalEdit.body.text, /🌿/);
    assert.match(mainFinalEdit.body.text, /stream\/grant-applications is currently running\./);

    // 2. Swipe-to-Reply to `grantBubbleId` -> deterministic `replyToTurnId: "turn-grant-1"` + `branch: "stream/grant-applications"`!
    const p3 = bot.handleUpdate({
      update_id: 3,
      message: {
        message_id: 103,
        from: { id: userId },
        chat: { id: chatId },
        message_thread_id: threadId,
        reply_to_message: { message_id: grantBubbleId },
        text: "Add Horizon Europe deadlines too",
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(agentBodies.length, 3);
    assert.equal(agentBodies[2].replyToTurnId, "turn-grant-1");
    assert.equal(agentBodies[2].branch, "stream/grant-applications");
    const ctlGrant2 = sseControllers.get("turn-grant-2");
    ctlGrant2.push({
      type: "complete",
      data: {
        conversationId: "sess-grant-1",
        turnId: "turn-grant-2",
        branch: "stream/grant-applications",
        message: { role: "assistant", text: "Added Horizon Europe deadlines." },
      },
    });
    ctlGrant2.close();
    await p3;

    // 3. `/branches` command renders active/completed/failed branches cleanly with zero em dashes!
    await bot.handleUpdate({
      update_id: 4,
      message: {
        message_id: 104,
        from: { id: userId },
        chat: { id: chatId },
        message_thread_id: threadId,
        text: "/branches",
      },
    });
    const branchesMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
    assertValidTelegramHtml(branchesMsg.body.text);
    assert.equal(branchesMsg.body.message_thread_id, 77);
    assert.match(branchesMsg.body.text, /stream\/grant-applications/);
    assert.match(branchesMsg.body.text, /stream\/broken-sync/);
    assert.match(branchesMsg.body.text, /InvalidToolName/);
    assert.equal(branchesMsg.body.text.includes("\u2014"), false);
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("extractTelegramAudioMeta and .oga -> .ogg normalization across voice, audio, video_note, and audio/* document", () => {
  assert.deepEqual(
    bot.extractTelegramAudioMeta({
      message_id: 10,
      voice: { file_id: "v_1", file_unique_id: "uv1", duration: 6, mime_type: "audio/ogg; codecs=opus" },
    }),
    {
      fileId: "v_1",
      mime: "audio/ogg",
      name: "voice-uv1.ogg",
      kind: "voice",
      duration: 6,
    }
  );

  assert.deepEqual(
    bot.extractTelegramAudioMeta({
      message_id: 11,
      audio: { file_id: "a_1", file_unique_id: "ua1", duration: 42 },
    }),
    {
      fileId: "a_1",
      mime: "audio/mpeg",
      name: "audio-ua1.mp3",
      kind: "audio",
      duration: 42,
    }
  );

  assert.deepEqual(
    bot.extractTelegramAudioMeta({
      message_id: 12,
      video_note: { file_id: "vn_1", file_unique_id: "uvn1", duration: 9 },
    }),
    {
      fileId: "vn_1",
      mime: "video/mp4",
      name: "video-note-uvn1.mp4",
      kind: "video_note",
      duration: 9,
    }
  );

  assert.deepEqual(
    bot.extractTelegramAudioMeta({
      message_id: 13,
      document: {
        file_id: "d_aud",
        file_unique_id: "ud1",
        file_name: "telegram-clip.oga",
        mime_type: "audio/oga",
      },
    }),
    {
      fileId: "d_aud",
      mime: "audio/ogg",
      name: "telegram-clip.ogg",
      kind: "document",
      duration: 0,
    }
  );

  assert.equal(
    bot.extractTelegramAudioMeta({
      message_id: 14,
      document: { file_id: "d_pdf", file_name: "cv.pdf", mime_type: "application/pdf" },
    }),
    null
  );

  assert.deepEqual(
    bot.normalizeAudioInput({
      mime: "audio/ogg; codecs=opus",
      filename: "voice_note.oga",
      filePath: "voice/file_99.oga",
    }),
    { mime: "audio/ogg", filename: "voice_note.ogg" }
  );

  assert.equal(
    bot.combineCaptionAndTranscript("Context line", "Spoken request here"),
    "Context line\n\n[Voice note transcript]: Spoken request here"
  );
  assert.equal(bot.combineCaptionAndTranscript("", "Spoken request here"), "Spoken request here");
});

test("transcribeAudioBuffer formats Gemini inline audio/ogg and falls back cleanly to OpenAI with .ogg filename", async () => {
  const origFetch = globalThis.fetch;
  const prevGoogle = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevOpenAI = process.env.OPENAI_API_KEY;

  try {
    process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-gemini-key-secret";
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), opts });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { thought: true, text: "thinking" },
                  { text: "  Draft the outside-IR35 follow-up note.  " },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const sample = Buffer.from("OggS-fake-opus-payload");
    const txt1 = await bot.transcribeAudioBuffer({
      buffer: sample,
      mime: "audio/oga",
      filename: "file_12.oga",
    });
    assert.equal(txt1, "Draft the outside-IR35 follow-up note.");
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /gemini-2\.5-flash:generateContent$/);
    assert.equal(calls[0].url.includes("test-gemini-key-secret"), false);
    assert.equal(calls[0].opts.headers["x-goog-api-key"], "test-gemini-key-secret");
    const parsedGemini = JSON.parse(calls[0].opts.body);
    assert.equal(parsedGemini.contents[0].parts[1].inlineData.mimeType, "audio/ogg");
    assert.equal(parsedGemini.contents[0].parts[1].inlineData.data, sample.toString("base64"));

    // Fallback to OpenAI when Gemini returns 503
    process.env.OPENAI_API_KEY = "test-openai-key-secret";
    const fallbackCalls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      fallbackCalls.push({ url: u, opts });
      if (u.includes("generativelanguage.googleapis.com")) {
        return new Response("overloaded", { status: 503 });
      }
      const form = opts.body;
      const fileEntry = form.get("file");
      fallbackCalls.at(-1).fileName = fileEntry?.name;
      fallbackCalls.at(-1).fileType = fileEntry?.type;
      fallbackCalls.at(-1).model = form.get("model");
      return new Response(JSON.stringify({ text: "OpenAI fallback transcript." }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const txt2 = await bot.transcribeAudioBuffer({
      buffer: sample,
      mime: "audio/ogg; codecs=opus",
      filename: "voice/file_88.oga",
    });
    assert.equal(txt2, "OpenAI fallback transcript.");
    assert.equal(fallbackCalls.length, 2);
    assert.equal(fallbackCalls[1].fileName, "file_88.ogg");
    assert.equal(fallbackCalls[1].fileType, "audio/ogg");
    assert.equal(fallbackCalls[1].model, "gpt-4o-mini-transcribe");
  } finally {
    globalThis.fetch = origFetch;
    if (prevGoogle === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_API_KEY = prevGoogle;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    if (prevOpenAI === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAI;
  }
});

test("omos voice notes: auth guard, stream/... branch fork + swipe-reply replyToTurnId routing, single status bubble, and input_required voice answer", async () => {
  const origFetch = globalThis.fetch;
  const prevGoogle = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-gemini-omos-voice";

  const authUser = 777321;
  const unauthUser = 999888;
  const chatId = -100777;
  const threadId = 42;
  bot.state.allowedUserIds.splice(0, bot.state.allowedUserIds.length, authUser);

  let nextMsgId = 6000;
  let getFileHits = 0;
  let geminiTranscript = "Launch recruiter follow-up stream for outside-IR35 roles";
  const tgCalls = [];
  const agentBodies = [];
  const inputBodies = [];
  const sseControllers = new Map();

  const makeSse = (turnId) =>
    new ReadableStream({
      start(controller) {
        sseControllers.set(turnId, {
          push(evt) {
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(evt)}\n\n`));
          },
          close() {
            controller.close();
          },
        });
      },
    });

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org/file/")) {
      return new Response(Buffer.from("OggS-voice-bytes"), {
        status: 200,
        headers: { "content-type": "audio/ogg" },
      });
    }
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      if (method === "getFile") {
        getFileHits += 1;
        return new Response(
          JSON.stringify({ ok: true, result: { file_path: "voice/file_91.oga" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("generativelanguage.googleapis.com")) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: geminiTranscript }] } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      const body = JSON.parse(opts.body);
      agentBodies.push(body);
      const turnId = body.replyToTurnId ? "turn-voice-2" : "turn-voice-1";
      return new Response(
        JSON.stringify({
          turn: turnId,
          session: "sess-voice-stream",
          repoId: body.repoId,
          branch: "stream/recruiter-followups",
          branchTitle: "Recruiter Followups",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/events")) {
      const turnId = new URL(u).searchParams.get("turn");
      return new Response(makeSse(turnId), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (u.includes("/api/host/input") && (opts.method || "GET") === "POST") {
      inputBodies.push(JSON.parse(opts.body));
      return new Response(JSON.stringify({ ok: true, pending: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "running" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });
  try {
    // 1. Unauthorized voice note is rejected before getFile
    await bot.handleUpdate({
      update_id: 201,
      message: {
        message_id: 301,
        from: { id: unauthUser },
        chat: { id: unauthUser },
        voice: { file_id: "unauth_v", duration: 3 },
      },
    });
    assert.equal(getFileHits, 0);

    // 2. Voice note forks stream/recruiter-followups with single status bubble and branch badge + transcript quote
    tgCalls.length = 0;
    const p1 = bot.handleUpdate({
      update_id: 202,
      message: {
        message_id: 302,
        from: { id: authUser },
        chat: { id: chatId },
        message_thread_id: threadId,
        voice: { file_id: "voice_fork", file_unique_id: "vf1", duration: 6 },
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(agentBodies.length, 1);
    assert.equal(agentBodies[0].repoId, "topic:-100777:42");
    assert.equal(agentBodies[0].text, "Launch recruiter follow-up stream for outside-IR35 roles");

    const sendMsgs1 = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sendMsgs1.length, 1, "only one status bubble created for voice note");
    const branchBubbleId = sendMsgs1[0].message_id;

    const ctl1 = sseControllers.get("turn-voice-1");
    assert.ok(ctl1);
    ctl1.push({
      type: "complete",
      data: {
        conversationId: "sess-voice-stream",
        turnId: "turn-voice-1",
        branch: "stream/recruiter-followups",
        message: { role: "assistant", text: "Prepared 5 recruiter follow-ups." },
      },
    });
    ctl1.close();
    await p1;

    const finalEdit1 = tgCalls
      .filter((c) => c.method === "editMessageText" && c.body.message_id === branchBubbleId)
      .at(-1);
    assert.ok(finalEdit1);
    assertValidTelegramHtml(finalEdit1.body.text);
    assert.doesNotMatch(finalEdit1.body.text, /🌿 <code>stream\/recruiter-followups<\/code>/);
    assert.match(
      finalEdit1.body.text,
      /🎙️ <i>"Launch recruiter follow-up stream for outside-IR35 roles"<\/i>/
    );
    assert.match(finalEdit1.body.text, /Prepared 5 recruiter follow-ups\./);

    // 3. Swipe-reply to branchBubbleId with a voice note + caption preserves replyToTurnId + branch
    tgCalls.length = 0;
    geminiTranscript = "Send the top two drafts first";
    const p2 = bot.handleUpdate({
      update_id: 203,
      message: {
        message_id: 303,
        from: { id: authUser },
        chat: { id: chatId },
        message_thread_id: threadId,
        reply_to_message: { message_id: branchBubbleId },
        caption: "Follow-up instruction:",
        voice: { file_id: "voice_reply", duration: 4 },
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(agentBodies.length, 2);
    assert.equal(agentBodies[1].replyToTurnId, "turn-voice-1");
    assert.equal(agentBodies[1].branch, "stream/recruiter-followups");
    assert.equal(
      agentBodies[1].text,
      "Follow-up instruction:\n\n[Voice note transcript]: Send the top two drafts first"
    );

    const ctl2 = sseControllers.get("turn-voice-2");
    ctl2.push({
      type: "complete",
      data: {
        conversationId: "sess-voice-stream",
        turnId: "turn-voice-2",
        branch: "stream/recruiter-followups",
        message: { role: "assistant", text: "Sent top two drafts." },
      },
    });
    ctl2.close();
    await p2;

    // 4. Voice-note answer to gateway input_required prompt submits via /api/host/input
    tgCalls.length = 0;
    const inputSession = (await bot.ocFetch("/api/session", { method: "POST", body: "{}" })).data.id;
    bot.rememberRealSessionId(inputSession, "sess-native-input");
    bot.scopeBySession.set(inputSession, { chatId, threadId, userId: authUser });
    await bot.notifyGatewayInput(
      inputSession,
      {
        requestId: "req_voice_1",
        kind: "approval",
        prompt: "Approve sending email?",
        options: [
          { id: "approve", label: "Approve" },
          { id: "deny", label: "Deny" },
        ],
      },
      { turnId: "turn-input-1", branch: "stream/recruiter-followups" }
    );
    const promptMsgId = tgCalls.filter((c) => c.method === "sendMessage").at(-1).message_id;

    tgCalls.length = 0;
    geminiTranscript = "Approve.";
    await bot.handleUpdate({
      update_id: 204,
      message: {
        message_id: 304,
        from: { id: authUser },
        chat: { id: chatId },
        message_thread_id: threadId,
        reply_to_message: { message_id: promptMsgId },
        voice: { file_id: "voice_approve", duration: 2 },
      },
    });
    assert.equal(inputBodies.length, 1);
    assert.equal(inputBodies[0].session, "sess-native-input");
    assert.equal(inputBodies[0].requestId, "req_voice_1");
    assert.equal(inputBodies[0].optionId, "approve");
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
    if (prevGoogle === undefined) delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    else process.env.GOOGLE_GENERATIVE_AI_API_KEY = prevGoogle;
  }
});

test("empty, interrupted, and cancelled turns with no assistant text emit honest retry notice instead of bare Done.", async () => {
  const expectedNotice =
    "That request was interrupted before a reply finished. Please send your message again and I will pick right back up.";
  assert.equal(bot.EMPTY_TURN_INTERRUPTED_NOTICE, expectedNotice);

  const origFetch = globalThis.fetch;
  const tgCalls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      tgCalls.push({
        method: u.split("/").pop(),
        body: opts.body ? JSON.parse(opts.body) : {},
      });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 9700 + tgCalls.length } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const chatId = 6107551901;
  const cases = [
    {
      label: "complete with empty text",
      localId: "empty-complete-turn",
      dispatch: (id) =>
        bot.handleGatewayEvent(id, {
          type: "complete",
          data: {
            conversationId: "conv-empty-1",
            message: { role: "assistant", text: "" },
          },
        }),
    },
    {
      label: "interrupted with partial_text: null",
      localId: "interrupted-null-partial-turn",
      dispatch: (id) =>
        bot.handleGatewayEvent(id, {
          type: "interrupted",
          data: {
            conversationId: "conv-int-1",
            partial_text: null,
          },
        }),
    },
    {
      label: "cancelled with partial_text: null",
      localId: "cancelled-null-partial-turn",
      dispatch: (id) =>
        bot.handleGatewayEvent(id, {
          type: "cancelled",
          data: {
            conversationId: "conv-cancel-1",
            partial_text: null,
          },
        }),
    },
    {
      label: "SSE session.execution.interrupted with no text",
      localId: "sse-interrupted-turn",
      dispatch: (id) =>
        bot.handleSseFrame(
          `data: ${JSON.stringify({ type: "session.execution.interrupted", data: { sessionID: id } })}`
        ),
    },
  ];

  try {
    for (const tc of cases) {
      let markedDone = false;
      const runCtx = {
        sessionID: tc.localId,
        textByMsg: new Map(),
        textOrder: [],
        thinkingByMsg: new Map(),
        thinkingOrder: [],
        cachedToolSteps: [],
        turnError: "",
        needsRefresh: false,
        scheduleUpdate: () => {},
        markDone: () => {
          markedDone = true;
        },
      };
      bot.activeRunsBySession.set(tc.localId, runCtx);
      bot.scopeBySession.set(tc.localId, { chatId, threadId: undefined, userId: chatId });

      tgCalls.length = 0;
      tc.dispatch(tc.localId);
      assert.equal(markedDone, true, `${tc.label}: run must terminate cleanly`);

      await bot.deliverTurnResult({
        chatId,
        threadId: undefined,
        sessionID: tc.localId,
        userId: chatId,
        statusMsg: { message_id: 5501 },
        startedAt: Date.now() - 1000,
        anchorMessageId: null,
        runCtx,
        skipIfEmpty: false,
      });

      const edits = tgCalls.filter((c) => c.method === "editMessageText");
      assert.equal(edits.length, 1, `${tc.label}: expected 1 edit`);
      assert.equal(edits[0].body.text, expectedNotice, `${tc.label}: expected honest retry notice`);
      assert.doesNotMatch(edits[0].body.text, /^Done\.$/);

      bot.activeRunsBySession.delete(tc.localId);
      bot.scopeBySession.delete(tc.localId);
    }

    // Normal non-empty reply remains completely untouched
    const normalId = "normal-non-empty-turn";
    const normalRun = {
      sessionID: normalId,
      textByMsg: new Map(),
      textOrder: [],
      thinkingByMsg: new Map(),
      thinkingOrder: [],
      cachedToolSteps: [],
      turnError: "",
      needsRefresh: false,
      scheduleUpdate: () => {},
      markDone: () => {},
    };
    bot.activeRunsBySession.set(normalId, normalRun);
    bot.scopeBySession.set(normalId, { chatId, threadId: undefined, userId: chatId });
    tgCalls.length = 0;
    bot.handleGatewayEvent(normalId, {
      type: "complete",
      data: {
        conversationId: "conv-ok-1",
        message: { role: "assistant", text: "All three filings are up to date." },
      },
    });
    await bot.deliverTurnResult({
      chatId,
      threadId: undefined,
      sessionID: normalId,
      userId: chatId,
      statusMsg: { message_id: 5502 },
      startedAt: Date.now() - 1000,
      anchorMessageId: null,
      runCtx: normalRun,
      skipIfEmpty: false,
    });
    const okEdit = tgCalls.find((c) => c.method === "editMessageText");
    assert.equal(okEdit?.body?.text, "All three filings are up to date.");
    bot.activeRunsBySession.delete(normalId);
    bot.scopeBySession.delete(normalId);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("long-step progress smoothly rotates calm human-readable status after 20s quiet and refreshes typing action", async () => {
  const t0 = 1_700_000_000_000;

  // Deterministic phase progression for a quiet thinking step
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 }),
    "Thinking..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 + 19_900 }),
    "Thinking..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 + 20_000 }),
    "Reviewing your workspace..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 + 40_000 }),
    "Analyzing records..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 + 60_000 }),
    "Preparing your reply..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({ startedAt: t0, lastToolEventAt: t0, now: t0 + 80_000 }),
    "Reviewing your workspace..."
  );

  // Heavy Fossil tool step stays specific for first 20s, then smoothly rotates if quiet >20s
  const fossilSteps = [{ id: "f1", name: "fossil_workspace", status: "running", createdAt: t0 + 1000 }];
  assert.equal(
    bot.describeHumanProgressStatus({
      toolSteps: fossilSteps,
      startedAt: t0,
      lastToolEventAt: t0 + 1000,
      now: t0 + 15_000,
    }),
    "Reviewing company contracts..."
  );
  assert.equal(
    bot.describeHumanProgressStatus({
      toolSteps: fossilSteps,
      startedAt: t0,
      lastToolEventAt: t0 + 1000,
      now: t0 + 22_000,
    }),
    "Reviewing your workspace..."
  );
  // New tool event resets quiet clock back to specific tool label
  assert.equal(
    bot.describeHumanProgressStatus({
      toolSteps: [
        ...fossilSteps,
        { id: "r1", name: "read_file", status: "running", createdAt: t0 + 25_000 },
      ],
      startedAt: t0,
      lastToolEventAt: t0 + 25_000,
      now: t0 + 28_000,
    }),
    "Reading workspace documents..."
  );

  // Live preview HTML renders italicized rotating labels in clean mode
  const preview1 = bot.buildLivePreviewHtml("ses_long_step", {
    text: "",
    toolSteps: [],
    showToolTraces: false,
    startedAt: t0,
    lastToolEventAt: t0,
    now: t0 + 21_000,
  });
  assert.equal(preview1, "<i>Reviewing your workspace...</i>");

  // End-to-end runPromptAndStream rotates live status bubble and keeps typing action active
  const origFetch = globalThis.fetch;
  const tgCalls = [];
  let nextMsgId = 7100;
  let sseController = null;

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes("api.telegram.org")) {
      const method = u.split("/").pop();
      const body = opts.body ? JSON.parse(opts.body) : {};
      const message_id = ++nextMsgId;
      tgCalls.push({ method, body, message_id });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/agent") && (opts.method || "GET") === "POST") {
      return new Response(
        JSON.stringify({
          turn: "turn-long-step-1",
          session: "sess-long-step-1",
          repoId: "dm:6107551902",
          branch: "main",
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/api/host/events")) {
      const stream = new ReadableStream({
        start(controller) {
          sseController = {
            push(evt) {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(evt)}\n\n`));
            },
            close() {
              controller.close();
            },
          };
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ data: [], cursor: { next: null } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const stopStream = bot.startEventStream({ baseRetryMs: 20, maxRetryMs: 50 });
  const chatId = 6107551902;
  const localSess = (await bot.ocFetch("/api/session", { method: "POST", body: "{}" })).data.id;
  try {
    const runPromise = bot.runPromptAndStream(
      chatId,
      undefined,
      801,
      localSess,
      "Analyze all quarterly files",
      chatId,
      [],
      {
        typingIntervalMs: 35,
        progressPollIntervalMs: 25,
        minEditGapMs: 0,
        rotateAfterMs: 45,
        rotateIntervalMs: 45,
      }
    );

    // Wait long enough to pass all 3 rotation phases (45ms, 90ms, 135ms)
    await new Promise((r) => setTimeout(r, 240));
    assert.ok(sseController, "SSE stream must be open during long step");
    sseController.push({
      type: "complete",
      data: {
        conversationId: "sess-long-step-1",
        message: { role: "assistant", text: "Quarterly analysis ready." },
      },
    });
    sseController.close();
    await runPromise;

    const typingCalls = tgCalls.filter(
      (c) => c.method === "sendChatAction" && c.body.action === "typing"
    );
    assert.ok(
      typingCalls.length >= 3,
      `Expected repeated sendChatAction typing refreshes during long step (got ${typingCalls.length})`
    );

    const editTexts = tgCalls
      .filter((c) => c.method === "editMessageText")
      .map((c) => c.body.text);
    assert.ok(
      editTexts.includes("<i>Reviewing your workspace...</i>"),
      `Expected Reviewing your workspace... in edits: ${JSON.stringify(editTexts)}`
    );
    assert.ok(
      editTexts.includes("<i>Analyzing records...</i>"),
      `Expected Analyzing records... in edits: ${JSON.stringify(editTexts)}`
    );
    assert.ok(
      editTexts.includes("<i>Preparing your reply...</i>"),
      `Expected Preparing your reply... in edits: ${JSON.stringify(editTexts)}`
    );
    assert.equal(editTexts.at(-1), "Quarterly analysis ready.");
  } finally {
    stopStream();
    globalThis.fetch = origFetch;
  }
});

test("telegram-bot configures Node DNS result order to ipv4first on startup", async () => {
  const dns = await import("node:dns");
  if (typeof dns.getDefaultResultOrder === "function") {
    assert.equal(dns.getDefaultResultOrder(), "ipv4first");
  }
});

test("stripInternalXmlEnvelopes and sanitizeUserFacingReplyText strip branch_handoff and thread_repo_status XML from outbound replies", () => {
  const leaked = [
    '<branch_handoff repo="dm:123" branch="stream/visa-check">Prior summary [completed]</branch_handoff>',
    '<thread_repo_status repo="dm:123" current_branch="main" trust="private">',
    "Branches (git status):",
    "- stream/visa-check [interrupted] - Interrupted",
    "</thread_repo_status>",
    "",
    "Here is your clean UK Skilled Worker visa summary.",
  ].join("\n");

  const stripped = bot.stripInternalXmlEnvelopes(leaked);
  assert.doesNotMatch(stripped, /<branch_handoff/i);
  assert.doesNotMatch(stripped, /<thread_repo_status/i);
  assert.match(stripped, /Here is your clean UK Skilled Worker visa summary\./);

  const sanitized = bot.sanitizeUserFacingReplyText(leaked);
  assert.equal(sanitized, "Here is your clean UK Skilled Worker visa summary.");
});


