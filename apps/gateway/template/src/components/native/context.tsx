import { useEffect, useState } from "react";
import { hostFetch } from "../../bridge/client";
import { FileView } from "./file-view";

type MemoryEntry = {
  path: string;
  technical?: boolean;
};

type SkillEntry =
  | {
      name: string;
      path: string;
      files?: { path: string }[];
    }
  | {
      name?: string;
      path: string;
      files?: { path: string }[];
    };

type ContextPayload = {
  revision?: string;
  memory?: MemoryEntry[];
  skills?: SkillEntry[];
};

function normalizeSkill(entry: SkillEntry): {
  name: string;
  path: string;
  files: { path: string }[];
} {
  const path = String(entry?.path || "");
  const fallbackName = path.startsWith("skills/")
    ? path.slice("skills/".length).split("/")[0] || path
    : path || "Unnamed skill";
  const name = String(entry?.name || fallbackName);
  const files =
    Array.isArray(entry?.files) && entry.files.length > 0
      ? entry.files
          .filter((f) => typeof f?.path === "string" && f.path.length > 0)
          .map((f) => ({ path: f.path }))
      : path
        ? [{ path }]
        : [];
  return { name, path: path || `skills/${name}`, files };
}

export function Context() {
  const [data, setData] = useState<ContextPayload | null>(null),
    [error, setError] = useState(""),
    [query, setQuery] = useState(""),
    [showTechnical, setShowTechnical] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    hostFetch("/api/native/context", { signal: controller.signal })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok) throw Error(d.error);
        setData(d);
      })
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message);
      });
    return () => controller.abort();
  }, []);

  const normalizedQuery = query.trim().toLowerCase();
  const matches = (value: unknown) =>
    !normalizedQuery ||
    String(value ?? "")
      .toLowerCase()
      .includes(normalizedQuery);

  const memoryItems = (data?.memory || []).filter((item) => {
    if (!item?.path) return false;
    if (!showTechnical && item.technical) return false;
    return matches(item.path);
  });
  const technicalCount = (data?.memory || []).filter(
    (item) => item?.technical,
  ).length;

  const skillItems = (data?.skills || [])
    .map(normalizeSkill)
    .filter(
      (skill) =>
        matches(skill.name) ||
        matches(skill.path) ||
        skill.files.some((f) => matches(f.path)),
    );

  return (
    <div
      className="admin-page"
      data-ui-source="ui/src/components/native/context.tsx"
    >
      <div className="admin-topline">YOUR WORKSPACE</div>
      <header className="admin-heading">
        <div>
          <h1>Context</h1>
          <p>Memory and skills available to your agent.</p>
        </div>
        <div className="admin-search">
          <input
            type="search"
            aria-label="Filter memory and skills"
            placeholder="Filter memory and skills…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
      </header>
      {error && <p role="alert">{error}</p>}
      <div className="admin-overview-grid">
        <section className="admin-panel">
          <div className="admin-panel-heading">
            <h2>Memory</h2>
            {technicalCount > 0 && (
              <label className="workspace-inline-toggle">
                <input
                  type="checkbox"
                  checked={showTechnical}
                  onChange={(event) => setShowTechnical(event.target.checked)}
                />
                <span>Show technical ({technicalCount})</span>
              </label>
            )}
          </div>
          {!data ? (
            <p>Loading…</p>
          ) : memoryItems.length === 0 ? (
            <p>
              {normalizedQuery
                ? "No memory files match your filter."
                : "No memory saved yet. Ask your agent to add what it should remember."}
            </p>
          ) : (
            memoryItems.map((file) => (
              <details className="workspace-context-file" key={file.path}>
                <summary>{file.path}</summary>
                <OpenFile path={file.path} />
              </details>
            ))
          )}
        </section>

        <section className="admin-panel">
          <div className="admin-panel-heading">
            <h2>Skills</h2>
          </div>
          {!data ? (
            <p>Loading…</p>
          ) : skillItems.length === 0 ? (
            <p>
              {normalizedQuery
                ? "No skills match your filter."
                : "No skills saved yet. Ask your agent to add what it should remember."}
            </p>
          ) : (
            skillItems.map((skill) => (
              <details className="workspace-context-file" key={skill.path}>
                <summary>
                  <strong>{skill.name}</strong>
                  {skill.files.length > 1 && (
                    <small> · {skill.files.length} files</small>
                  )}
                </summary>
                {skill.files.length === 1 ? (
                  <OpenFile path={skill.files[0].path} />
                ) : (
                  <div className="workspace-skill-files">
                    {skill.files.map((file) => (
                      <details
                        className="workspace-context-file"
                        key={file.path}
                      >
                        <summary>{file.path}</summary>
                        <OpenFile path={file.path} />
                      </details>
                    ))}
                  </div>
                )}
              </details>
            ))
          )}
        </section>
      </div>
    </div>
  );
}

function OpenFile({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  return open ? (
    <FileView path={path} />
  ) : (
    <button onClick={() => setOpen(true)}>Read file</button>
  );
}
