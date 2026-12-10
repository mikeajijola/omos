import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const root = path.resolve(import.meta.dirname, "..");
await fs.mkdir(path.join(root, ".cache"), { recursive: true });
const temporary = await fs.mkdtemp(path.join(root, ".cache/markdown-"));
after(() => fs.rm(temporary, { recursive: true, force: true }));
async function load(file) {
  const output = await build({
    entryPoints: [path.join(root, "template", file)],
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    packages: "external",
    loader: { ".css": "empty" },
  });
  const target = path.join(temporary, path.basename(file) + ".mjs");
  await fs.writeFile(target, output.outputFiles[0].text);
  return import(pathToFileURL(target));
}
const { MessageResponse } = await load(
  "src/components/ai-elements/message.tsx",
);
const { streamTextBatcher } = await load("src/lib/chat/stream-text.ts");
export const markdownSample = `# Runtime report

A **strong** result with *emphasis*, ~~old text~~, \`inline code\`, and a [reference](https://example.com).

## Lists and quotes

1. First
2. Second
   - Nested item

- [x] Verified
- [ ] Pending

> A quote with **emphasis**.
>
> > A nested quote.

## Table

| Capability | Status |
| :--- | ---: |
| Browser | Ready |
| Chat | Streaming |

## Code

\`\`\`typescript
const literal = "**keep this literal**";
console.log(literal);
\`\`\`

Term
: **First definition**
: Second definition

A footnote reference[^note].

[^note]: A retained footnote.

---

The final paragraph.
`;
const render = (text, streaming = false) =>
  renderToStaticMarkup(
    React.createElement(MessageResponse, { children: text, streaming }),
  );

test("chat renders the CLI's prose, structured blocks, definitions and footnotes", () => {
  const html = render(markdownSample);
  for (const pattern of [
    /<h1\b/,
    /<h2\b/,
    /data-streamdown="strong">strong<\/span>/,
    /<em[^>]*>emphasis<\/em>/,
    /<del\b/,
    /<ol\b/,
    /<ul\b/,
    /type="checkbox"/,
    /<blockquote\b/,
    /<table\b/,
    /<pre\b/,
    /<dl\b/,
    /<dt[^>]*>Term<\/dt>/,
    /<dd[^>]*><span[^>]*data-streamdown="strong">First definition/,
    /data-footnotes/,
    /<hr\b/,
  ])
    assert.match(html, pattern);
  assert.match(html, /\*\*keep this literal\*\*/);
  assert.doesNotMatch(html, /<strong[^>]*>keep this literal/);
});

test("streamed incomplete Markdown settles to the original literal content", () => {
  assert.match(
    render("Text **unfinished", true),
    /data-streamdown="strong">unfinished/,
  );
  assert.doesNotMatch(
    render("Text **unfinished", false),
    /data-streamdown="strong"/,
  );
  assert.match(render("Text **unfinished", false), /\*\*unfinished/);
  for (const text of [
    "Term\n: ",
    "Term\n:missing separator",
    "```text\nTerm\n: literal\n```",
    "`Term: literal`",
  ])
    assert.doesNotMatch(render(text), /<dl\b/);
  assert.doesNotMatch(
    render("```html\n<script>alert(1)</script>\n```"),
    /<script>/,
  );
});

test("fragment batching preserves Unicode, replacement boundaries and session cancellation", () => {
  const calls = [],
    scheduled = new Set();
  const batch = streamTextBatcher(
    (id, value) => calls.push([id, value]),
    (fn) => {
      scheduled.add(fn);
      return () => scheduled.delete(fn);
    },
  );
  batch.push("first", "Hello ");
  batch.push("first", "🌱");
  batch.push("first", " **stream**");
  assert.equal(calls.length, 0);
  assert.equal(scheduled.size, 1);
  batch.flush();
  assert.deepEqual(calls, [["first", "Hello 🌱 **stream**"]]);
  assert.equal(scheduled.size, 0);
  batch.push("first", "before replacement");
  batch.flush();
  batch.push("second", "new session");
  batch.cancel();
  assert.deepEqual(calls.at(-1), ["first", "before replacement"]);
  assert.equal(scheduled.size, 0);
});

test("Gemini-style bullet lists, numbered lists, headings and bold render with intact CSS list/bold/margin rules", async () => {
  const geminiMarkdown = [
    "Here is how I can help today:",
    "* **Contract Review:** Flag indemnity and termination risks.",
    "* **Legal Research:** Locate UK statutes and case law.",
    "",
    "### Next Steps",
    "1. **Upload files** to My Uploads.",
    "2. **Ask a question** in chat.",
  ].join("\n");

  const html = render(geminiMarkdown, false);
  assert.match(html, /<ul\b[^>]*data-streamdown="unordered-list"/);
  assert.match(html, /<ol\b[^>]*data-streamdown="ordered-list"/);
  assert.match(html, /<li\b[^>]*data-streamdown="list-item"/);
  assert.match(html, /<h3\b[^>]*>Next Steps<\/h3>/);
  assert.match(html, /data-streamdown="strong">Contract Review:<\/span>/);
  assert.match(html, /data-streamdown="strong">Upload files<\/span>/);

  const css = await fs.readFile(
    path.join(root, "template/src/components/ai-elements/message.css"),
    "utf8",
  );
  assert.match(css, /\.markdown-response ul[\s\S]*list-style-type:\s*disc;/);
  assert.match(css, /\.markdown-response ol[\s\S]*list-style-type:\s*decimal;/);
  assert.match(
    css,
    /\.markdown-response strong,\s*\.markdown-response b,\s*\.markdown-response \[data-streamdown="strong"\][\s\S]*font-weight:\s*(?:600|700);/,
  );
  assert.match(
    css,
    /\.markdown-response > \[dir\]:first-child > :first-child/,
  );
  assert.doesNotMatch(
    css,
    /\.markdown-response > \[dir\] > :first-child/,
    "must not strip vertical margins from every Streamdown block wrapper",
  );
});
