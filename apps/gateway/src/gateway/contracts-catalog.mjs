import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  resolveActorHomePaths,
  toCompanySafeActorIdentity,
} from "./actor-workspace.mjs";

const execFileAsync = promisify(execFile);

export const STARTER_CAPABILITY_IDS = new Set([
  "general_task",
  "coding_task",
  "job_application",
]);

const MAX_PLAYBOOK_BYTES = 128 * 1024;
const MAX_MEMORY_PREVIEW_BYTES = 16 * 1024;

function resolveFossilBin(env = process.env) {
  const candidates = [
    env?.OMOS_FOSSIL_BIN,
    "/usr/local/bin/fossil",
    "/usr/bin/fossil",
    "fossil",
  ].filter((p) => typeof p === "string" && p.trim());
  for (const candidate of candidates) {
    if (candidate === "fossil") return candidate;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }
  return "fossil";
}

async function runFossil(args, { fossilBin, env = process.env } = {}) {
  const { stdout } = await execFileAsync(fossilBin, args, {
    env: {
      PATH: env?.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: env?.HOME || os.homedir(),
    },
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  return String(stdout || "");
}

async function fossilLs(repoPath, revision, opts) {
  if (!repoPath || !fs.existsSync(repoPath)) return [];
  try {
    const out = await runFossil(["ls", "-r", revision, "-R", repoPath], opts);
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function fossilCat(repoPath, revision, relPath, opts) {
  if (!repoPath || !relPath || !fs.existsSync(repoPath)) return null;
  try {
    return await runFossil(
      ["cat", relPath, "-r", revision, "-R", repoPath],
      opts,
    );
  } catch {
    return null;
  }
}

async function fossilBranchRevision(repoPath, branch, opts) {
  if (!repoPath || !fs.existsSync(repoPath)) return "";
  try {
    const out = await runFossil(
      [
        "timeline",
        "ancestors",
        branch,
        "--type",
        "ci",
        "--limit",
        "1",
        "--format",
        "%H",
        "--quiet",
        "-R",
        repoPath,
      ],
      opts,
    );
    const first = out.split(/\r?\n/)[0]?.trim() || "";
    return /^[0-9a-f]{40,64}$/i.test(first) ? first : "";
  } catch {
    return "";
  }
}

async function fossilPathRevision(repoPath, branch, relPath, opts) {
  if (!repoPath || !relPath || !fs.existsSync(repoPath)) return "";
  try {
    const out = await runFossil(
      [
        "timeline",
        "ancestors",
        branch,
        "--path",
        relPath,
        "--type",
        "ci",
        "--limit",
        "1",
        "--format",
        "%H",
        "--quiet",
        "-R",
        repoPath,
      ],
      opts,
    );
    const first = out.split(/\r?\n/)[0]?.trim() || "";
    return /^[0-9a-f]{40,64}$/i.test(first) ? first : "";
  } catch {
    return "";
  }
}

export function normalizeContractSlug(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function titleCaseContractId(raw) {
  const cleaned = String(raw || "")
    .replace(/\.md$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Untitled Contract";
  return cleaned
    .split(" ")
    .map((word) => {
      if (/^[A-Z0-9]{2,5}$/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function parseFrontmatter(markdown) {
  const raw = String(markdown || "");
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { meta: {}, body: raw };
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    let value = line.slice(idx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1).trim();
    }
    if (key && value) meta[key] = value;
  }
  return { meta, body: raw.slice(match[0].length) };
}

export function extractMarkdownTitle(markdown) {
  const { meta, body } = parseFrontmatter(markdown);
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    const h1 = trimmed.match(/^#\s+(.+)$/);
    if (h1) {
      return h1[1]
        .replace(/[*_`]+/g, "")
        .replace(/\s+#+\s*$/, "")
        .trim();
    }
  }
  if (typeof meta.title === "string" && meta.title.trim()) {
    return meta.title.trim();
  }
  return "";
}

export function extractMarkdownDescription(markdown) {
  const { meta, body } = parseFrontmatter(markdown);
  if (typeof meta.description === "string" && meta.description.trim()) {
    return meta.description.trim().replace(/\s+/g, " ").slice(0, 220);
  }
  let inCode = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode || !line) continue;
    if (
      line.startsWith("#") ||
      line.startsWith("---") ||
      line.startsWith("***") ||
      line.startsWith("|") ||
      /^[-*+]\s+/.test(line) ||
      /^\d+\.\s+/.test(line) ||
      line.startsWith(">")
    ) {
      continue;
    }
    const clean = line
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length >= 12) return clean.slice(0, 220);
  }
  return "";
}

function chooseContractTitle({ id, name, rubricMarkdown }) {
  const h1 = extractMarkdownTitle(rubricMarkdown);
  if (h1) return h1;
  const cleanName = typeof name === "string" ? name.trim() : "";
  if (
    cleanName &&
    cleanName !== id &&
    !/^[a-z0-9_-]+$/.test(cleanName)
  ) {
    return cleanName;
  }
  return titleCaseContractId(cleanName || id);
}

function chooseContractDescription({ description, rubricMarkdown }) {
  const explicit = typeof description === "string"
    ? description.trim().replace(/\s+/g, " ")
    : "";
  if (explicit) return explicit.slice(0, 220);
  return extractMarkdownDescription(rubricMarkdown);
}

function resolveActorDisplayName(rawActorId, actorMint) {
  const clean = typeof rawActorId === "string" ? rawActorId.trim() : "";
  if (!clean) return { displayName: "Company", actorId: null };
  if (actorMint && typeof actorMint.getActor === "function") {
    try {
      const direct = actorMint.getActor(clean);
      if (direct?.name) {
        return {
          displayName: String(direct.name).trim() || direct.actorId || clean,
          actorId: direct.actorId || clean,
        };
      }
    } catch {}
  }
  if (actorMint && typeof actorMint.listActors === "function") {
    try {
      const lower = clean.toLowerCase();
      const actors = actorMint.listActors() || [];
      for (const actor of actors) {
        if (!actor?.actorId) continue;
        if (
          actor.actorId.toLowerCase() === lower ||
          toCompanySafeActorIdentity(actor.actorId).toLowerCase() === lower
        ) {
          return {
            displayName: String(actor.name || actor.actorId).trim(),
            actorId: actor.actorId,
          };
        }
      }
    } catch {}
  }
  return { displayName: clean, actorId: clean };
}

function toIsoTimestamp(value) {
  if (!value) return null;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

async function readTextFileSafe(filePath, maxBytes = MAX_PLAYBOOK_BYTES) {
  try {
    const stat = await fsp.lstat(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return "";
    const buf = await fsp.readFile(filePath);
    return buf.subarray(0, maxBytes).toString("utf8");
  } catch {
    return "";
  }
}

async function listSkillMarkdownFilesOnDisk(skillsDir) {
  const results = [];
  if (!skillsDir) return results;
  let entries;
  try {
    entries = await fsp.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      const slug = entry.name;
      const skillMd = path.join(skillsDir, slug, "SKILL.md");
      if (fs.existsSync(skillMd)) {
        results.push({
          slug,
          relPath: `skills/${slug}/SKILL.md`,
          absPath: skillMd,
        });
        continue;
      }
      try {
        const subEntries = await fsp.readdir(path.join(skillsDir, slug), {
          withFileTypes: true,
        });
        const firstMd = subEntries.find(
          (e) =>
            e.isFile() &&
            !e.isSymbolicLink() &&
            e.name.toLowerCase().endsWith(".md"),
        );
        if (firstMd) {
          results.push({
            slug,
            relPath: `skills/${slug}/${firstMd.name}`,
            absPath: path.join(skillsDir, slug, firstMd.name),
          });
        }
      } catch {}
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      const slug = entry.name.replace(/\.md$/i, "");
      results.push({
        slug,
        relPath: `skills/${entry.name}`,
        absPath: path.join(skillsDir, entry.name),
      });
    }
  }
  return results;
}

function matchSkillPathForCapability({
  capId,
  realisationId,
  resourceSkillPaths,
  availableSkillFiles,
}) {
  if (resourceSkillPaths.length > 0) {
    return resourceSkillPaths[0];
  }
  const candidates = new Set();
  const addVariants = (raw) => {
    const norm = normalizeContractSlug(raw);
    if (!norm) return;
    candidates.add(norm);
    candidates.add(norm.replace(/_specialist$/, ""));
    candidates.add(norm.replace(/_skill$/, ""));
    candidates.add(norm.replace(/_contract$/, ""));
  };
  addVariants(capId);
  addVariants(realisationId);

  for (const relPath of availableSkillFiles) {
    if (!relPath.startsWith("skills/")) continue;
    const rest = relPath.slice("skills/".length);
    const slug = rest.includes("/")
      ? rest.split("/")[0]
      : rest.replace(/\.md$/i, "");
    const normSlug = normalizeContractSlug(slug);
    if (candidates.has(normSlug)) {
      return relPath;
    }
  }
  return null;
}

async function readCompanyContracts({
  homeDir,
  companyControlPlane = null,
  actorMint = null,
  env = process.env,
}) {
  const fxDir = path.join(homeDir, ".fx");
  const catalogPath =
    companyControlPlane?.catalogPath ||
    path.join(fxDir, "company-capabilities.json");
  const companyRepoPath =
    companyControlPlane?.companyRepoPath ||
    env?.OMOS_COMPANY_FOSSIL_PATH ||
    path.join(fxDir, "instances", "company.fossil");
  const fossilOpts = { fossilBin: resolveFossilBin(env), env };

  const byId = new Map();
  const companyNormSlugs = new Set();
  let defaultTrunkRevision = "";
  let defaultSyncedAt = null;
  let catalogFiles = [];

  // 1. Read company-capabilities.json snapshot if present.
  if (fs.existsSync(catalogPath)) {
    try {
      const parsed = JSON.parse(await fsp.readFile(catalogPath, "utf8"));
      if (typeof parsed?.trunkRevision === "string") {
        defaultTrunkRevision = parsed.trunkRevision.trim();
      }
      defaultSyncedAt = toIsoTimestamp(parsed?.syncedAt);
      if (Array.isArray(parsed?.files)) {
        catalogFiles = parsed.files.filter((f) => typeof f === "string");
      }
      const caps = Array.isArray(parsed?.capabilities)
        ? parsed.capabilities
        : [];
      for (const cap of caps) {
        const id = typeof cap?.id === "string" ? cap.id.trim() : "";
        if (!id || STARTER_CAPABILITY_IDS.has(id)) continue;
        const firstReal = Array.isArray(cap.realisations)
          ? cap.realisations[0]
          : null;
        byId.set(id, {
          id,
          name: cap.name || "",
          description: cap.description || "",
          realisationId:
            (typeof cap.realisationId === "string" && cap.realisationId) ||
            (typeof firstReal?.id === "string" ? firstReal.id : ""),
          contributedByRaw:
            cap.contributedBy || cap.actorId || cap.requestedBy || "",
          approvedAt: toIsoTimestamp(cap.approvedAt) || defaultSyncedAt,
          trunkRevision: cap.trunkRevision || defaultTrunkRevision,
          skillPaths: Array.isArray(cap.files)
            ? cap.files.filter((f) => typeof f === "string" && f.startsWith("skills/"))
            : [],
          rubricMarkdown:
            typeof cap.rubricMarkdown === "string" ? cap.rubricMarkdown : "",
        });
      }
    } catch {}
  }

  // 2. Merge company.fossil trunk (omniform/company.json + records/omos_capability_promotion/*.json + skills/).
  let trunkSkillFiles = [];
  if (fs.existsSync(companyRepoPath)) {
    const [trunkFiles, trunkRev, rawCompanyDef] = await Promise.all([
      fossilLs(companyRepoPath, "trunk", fossilOpts),
      fossilBranchRevision(companyRepoPath, "trunk", fossilOpts),
      fossilCat(companyRepoPath, "trunk", "omniform/company.json", fossilOpts),
    ]);
    if (trunkRev) defaultTrunkRevision = trunkRev;
    trunkSkillFiles = trunkFiles.filter((f) => f.startsWith("skills/"));

    // Read optional decisions & omos-company views/approvals for contributor + approval timestamps.
    const taskMetaByTaskId = new Map();
    if (
      companyControlPlane &&
      typeof companyControlPlane._loadDecisions === "function"
    ) {
      try {
        const decisions = companyControlPlane._loadDecisions() || {};
        for (const [taskId, meta] of Object.entries(decisions)) {
          if (meta && typeof meta === "object") {
            taskMetaByTaskId.set(taskId, {
              approvedAt: toIsoTimestamp(meta.decidedAt),
              decidedBy: meta.decidedBy || null,
            });
          }
        }
      } catch {}
    }
    const companyBranchFiles = await fossilLs(
      companyRepoPath,
      "omos-company",
      fossilOpts,
    );
    const viewFiles = companyBranchFiles.filter(
      (f) => f.startsWith("company/views/") && f.endsWith(".json"),
    );
    for (const vp of viewFiles) {
      try {
        const rawView = await fossilCat(
          companyRepoPath,
          "omos-company",
          vp,
          fossilOpts,
        );
        const view = JSON.parse(rawView || "null");
        if (view?.task) {
          const prev = taskMetaByTaskId.get(view.task) || {};
          taskMetaByTaskId.set(view.task, {
            ...prev,
            actor: view.actor || prev.actor || "",
            createdAt: toIsoTimestamp(view.created_at_ms) || prev.createdAt,
          });
        }
      } catch {}
    }
    const approvalFiles = companyBranchFiles.filter(
      (f) => f.startsWith("company/approvals/") && f.endsWith(".json"),
    );
    for (const ap of approvalFiles) {
      try {
        const rawApp = await fossilCat(
          companyRepoPath,
          "omos-company",
          ap,
          fossilOpts,
        );
        const appRecord = JSON.parse(rawApp || "null");
        const decision =
          typeof appRecord?.payload === "string"
            ? JSON.parse(appRecord.payload)
            : appRecord;
        const taskId = path.posix.basename(ap, ".json");
        if (taskId && decision?.approved === true) {
          const prev = taskMetaByTaskId.get(taskId) || {};
          taskMetaByTaskId.set(taskId, {
            ...prev,
            approvedAt:
              toIsoTimestamp(decision.decided_ms) || prev.approvedAt || null,
          });
        }
      } catch {}
    }

    // Read records/omos_capability_promotion/*.json on trunk.
    const promoMetaByCapId = new Map();
    const promotedCapIds = new Set();
    const promoRecords = trunkFiles.filter(
      (f) =>
        f.startsWith("records/omos_capability_promotion/") &&
        f.endsWith(".json"),
    );
    for (const recPath of promoRecords) {
      try {
        const rawRec = await fossilCat(
          companyRepoPath,
          "trunk",
          recPath,
          fossilOpts,
        );
        const rec = JSON.parse(rawRec || "null");
        const caps = Array.isArray(rec?.data?.capabilities)
          ? rec.data.capabilities
          : Array.isArray(rec?.capabilities)
            ? rec.capabilities
            : [];
        const pathRev =
          (await fossilPathRevision(
            companyRepoPath,
            "trunk",
            recPath,
            fossilOpts,
          )) ||
          rec?.data?.trunk_revision ||
          defaultTrunkRevision;
        const taskMeta = rec?.task ? taskMetaByTaskId.get(rec.task) : null;
        const actorRaw =
          rec?.data?.contributed_by ||
          rec?.data?.requested_by ||
          rec?.data?.actor ||
          rec?.actor ||
          taskMeta?.actor ||
          "";
        const approvedAt =
          toIsoTimestamp(rec?.data?.approved_at) ||
          toIsoTimestamp(rec?.data?.decided_at) ||
          taskMeta?.approvedAt ||
          toIsoTimestamp(rec?.created_at_ms) ||
          defaultSyncedAt;
        const promoFiles = Array.isArray(rec?.data?.files)
          ? rec.data.files.filter(
              (f) => typeof f === "string" && f.startsWith("skills/"),
            )
          : [];
        for (const c of caps) {
          const id = typeof c === "string" ? c.trim() : "";
          if (!id || STARTER_CAPABILITY_IDS.has(id)) continue;
          promotedCapIds.add(id);
          promoMetaByCapId.set(id, {
            actorRaw,
            approvedAt,
            trunkRevision: pathRev,
            files: promoFiles,
          });
        }
      } catch {}
    }

    // Merge omniform/company.json spec.
    if (rawCompanyDef) {
      try {
        const companyDef = JSON.parse(rawCompanyDef);
        const spec = companyDef?.spec || {};
        const caps = Array.isArray(spec.capabilities) ? spec.capabilities : [];
        const reals = Array.isArray(spec.realisations) ? spec.realisations : [];
        const skillResources = Array.isArray(spec.resources?.skills)
          ? spec.resources.skills
          : [];
        const skillResById = new Map();
        for (const res of skillResources) {
          if (!res?.id) continue;
          const loc = res.path || res.location || res.file || "";
          if (typeof loc === "string" && loc.trim()) {
            skillResById.set(res.id, loc.trim());
          }
        }

        for (const cap of caps) {
          const id = typeof cap?.id === "string" ? cap.id.trim() : "";
          if (!id || STARTER_CAPABILITY_IDS.has(id)) continue;
          const capReals = reals.filter((r) => r?.capability === id);
          const primaryReal = capReals[0] || null;
          const resourceSkillPaths = [];
          for (const real of capReals) {
            for (const part of real?.participants || []) {
              const loc = part?.resource ? skillResById.get(part.resource) : "";
              if (loc) resourceSkillPaths.push(loc);
            }
          }
          const promoMeta = promoMetaByCapId.get(id) || null;
          const existing = byId.get(id) || {
            id,
            name: "",
            description: "",
            realisationId: "",
            contributedByRaw: "",
            approvedAt: null,
            trunkRevision: "",
            skillPaths: [],
            rubricMarkdown: "",
          };
          byId.set(id, {
            id,
            name: cap.name || existing.name || "",
            description: cap.description || existing.description || "",
            realisationId:
              primaryReal?.id || existing.realisationId || "",
            contributedByRaw:
              promoMeta?.actorRaw ||
              cap.contributedBy ||
              existing.contributedByRaw ||
              "",
            approvedAt:
              promoMeta?.approvedAt ||
              existing.approvedAt ||
              defaultSyncedAt,
            trunkRevision:
              promoMeta?.trunkRevision ||
              existing.trunkRevision ||
              defaultTrunkRevision,
            skillPaths: [
              ...resourceSkillPaths,
              ...(promoMeta?.files || []),
              ...existing.skillPaths,
            ],
            rubricMarkdown: existing.rubricMarkdown || "",
          });
        }
      } catch {}
    }

    // Ensure promoted records without omniform entry are still surfaced.
    for (const [id, promoMeta] of promoMetaByCapId.entries()) {
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        name: "",
        description: "",
        realisationId: "",
        contributedByRaw: promoMeta.actorRaw || "",
        approvedAt: promoMeta.approvedAt || defaultSyncedAt,
        trunkRevision: promoMeta.trunkRevision || defaultTrunkRevision,
        skillPaths: promoMeta.files || [],
        rubricMarkdown: "",
      });
    }
  }

  // 3. Resolve playbook markdown for each company contract.
  const diskSkills = await listSkillMarkdownFilesOnDisk(
    path.join(fxDir, "skills"),
  );
  const allSkillPaths = [
    ...new Set([
      ...trunkSkillFiles,
      ...catalogFiles.filter((f) => f.startsWith("skills/")),
      ...diskSkills.map((s) => s.relPath),
    ]),
  ];

  const contracts = [];
  for (const entry of byId.values()) {
    if (STARTER_CAPABILITY_IDS.has(entry.id)) continue;
    let rubricMarkdown = entry.rubricMarkdown || "";
    const matchedSkillPath = matchSkillPathForCapability({
      capId: entry.id,
      realisationId: entry.realisationId,
      resourceSkillPaths: entry.skillPaths,
      availableSkillFiles: allSkillPaths,
    });
    if (!rubricMarkdown && matchedSkillPath) {
      if (fs.existsSync(companyRepoPath)) {
        const fromFossil = await fossilCat(
          companyRepoPath,
          "trunk",
          matchedSkillPath,
          fossilOpts,
        );
        if (fromFossil) rubricMarkdown = fromFossil.slice(0, MAX_PLAYBOOK_BYTES);
      }
      if (!rubricMarkdown) {
        const onDisk = path.resolve(fxDir, matchedSkillPath);
        if (onDisk.startsWith(fxDir + path.sep)) {
          rubricMarkdown = await readTextFileSafe(onDisk);
        }
      }
    }

    const contributor = resolveActorDisplayName(
      entry.contributedByRaw,
      actorMint,
    );
    const title = chooseContractTitle({
      id: entry.id,
      name: entry.name,
      rubricMarkdown,
    });
    const description = chooseContractDescription({
      description: entry.description,
      rubricMarkdown,
    });

    companyNormSlugs.add(normalizeContractSlug(entry.id));
    if (entry.realisationId) {
      companyNormSlugs.add(normalizeContractSlug(entry.realisationId));
      companyNormSlugs.add(
        normalizeContractSlug(entry.realisationId).replace(/_specialist$/, ""),
      );
    }
    if (matchedSkillPath && matchedSkillPath.startsWith("skills/")) {
      const rest = matchedSkillPath.slice("skills/".length);
      const slug = rest.includes("/")
        ? rest.split("/")[0]
        : rest.replace(/\.md$/i, "");
      if (slug) companyNormSlugs.add(normalizeContractSlug(slug));
    }

    contracts.push({
      id: entry.id,
      title,
      description,
      realisationId: entry.realisationId || "",
      contributedBy: contributor.displayName,
      contributedByActorId: contributor.actorId,
      approvedAt: entry.approvedAt || null,
      trunkRevision: entry.trunkRevision || defaultTrunkRevision || "",
      scope: "company",
      rubricMarkdown,
    });
  }

  // Also record any synced company skill slugs from catalogFiles so they never show up as local drafts.
  for (const rel of [...trunkSkillFiles, ...catalogFiles]) {
    if (!rel.startsWith("skills/")) continue;
    const rest = rel.slice("skills/".length);
    const slug = rest.includes("/")
      ? rest.split("/")[0]
      : rest.replace(/\.md$/i, "");
    if (slug) companyNormSlugs.add(normalizeContractSlug(slug));
  }

  contracts.sort((a, b) => {
    const tA = a.approvedAt ? Date.parse(a.approvedAt) : 0;
    const tB = b.approvedAt ? Date.parse(b.approvedAt) : 0;
    if (tB !== tA) return tB - tA;
    return a.title.localeCompare(b.title);
  });

  return { contracts, companyNormSlugs };
}

function resolveIsolatedPersonalRepoPath(actorPaths, companyRepoPath) {
  let candidate = actorPaths.personalFossilPath;
  if (fs.existsSync(actorPaths.workspaceBindingPath)) {
    try {
      const binding = JSON.parse(
        fs.readFileSync(actorPaths.workspaceBindingPath, "utf8"),
      );
      if (typeof binding?.repository === "string" && binding.repository.trim()) {
        const bound = path.resolve(binding.repository.trim());
        // Defense in depth: scoped employees may ONLY read repositories inside their own actor home.
        if (
          !actorPaths.scoped ||
          bound.startsWith(actorPaths.homeDir + path.sep)
        ) {
          candidate = bound;
        }
      }
    } catch {}
  }
  if (!candidate || candidate === companyRepoPath) return null;
  return fs.existsSync(candidate) ? candidate : null;
}

async function readLocalDrafts({
  homeDir,
  scopedActorId,
  companyRepoPath,
  companyNormSlugs,
  env = process.env,
}) {
  const actorPaths = resolveActorHomePaths({
    actorId: scopedActorId,
    baseHomeDir: homeDir,
  });
  const fossilOpts = { fossilBin: resolveFossilBin(env), env };
  const draftsByNorm = new Map();

  const isExcluded = (rawId) => {
    const clean = String(rawId || "").trim();
    const norm = normalizeContractSlug(clean);
    if (!norm) return true;
    if (STARTER_CAPABILITY_IDS.has(clean) || STARTER_CAPABILITY_IDS.has(norm)) {
      return true;
    }
    if (companyNormSlugs.has(norm)) return true;
    return false;
  };

  const personalRepoPath = resolveIsolatedPersonalRepoPath(
    actorPaths,
    companyRepoPath,
  );
  let personalTrunkFiles = [];

  // 1. Read locally distilled capabilities & skill playbooks from THIS actor's personal.fossil.
  if (personalRepoPath) {
    personalTrunkFiles = await fossilLs(personalRepoPath, "trunk", fossilOpts);
    const personalSkillFiles = personalTrunkFiles.filter((f) =>
      f.startsWith("skills/"),
    );
    const rawPersonalDef = await fossilCat(
      personalRepoPath,
      "trunk",
      "omniform/company.json",
      fossilOpts,
    );
    if (rawPersonalDef) {
      try {
        const personalDef = JSON.parse(rawPersonalDef);
        const spec = personalDef?.spec || {};
        const caps = Array.isArray(spec.capabilities) ? spec.capabilities : [];
        const reals = Array.isArray(spec.realisations) ? spec.realisations : [];
        const skillResources = Array.isArray(spec.resources?.skills)
          ? spec.resources.skills
          : [];
        const skillResById = new Map();
        for (const res of skillResources) {
          if (!res?.id) continue;
          const loc = res.path || res.location || res.file || "";
          if (typeof loc === "string" && loc.trim()) {
            skillResById.set(res.id, loc.trim());
          }
        }

        for (const cap of caps) {
          const id = typeof cap?.id === "string" ? cap.id.trim() : "";
          if (!id || isExcluded(id)) continue;
          const norm = normalizeContractSlug(id);
          if (draftsByNorm.has(norm)) continue;

          const capReals = reals.filter((r) => r?.capability === id);
          const primaryReal = capReals[0] || null;
          const resourceSkillPaths = [];
          for (const real of capReals) {
            for (const part of real?.participants || []) {
              const loc = part?.resource ? skillResById.get(part.resource) : "";
              if (loc) resourceSkillPaths.push(loc);
            }
          }
          const matchedSkill = matchSkillPathForCapability({
            capId: id,
            realisationId: primaryReal?.id || "",
            resourceSkillPaths,
            availableSkillFiles: personalSkillFiles,
          });
          let rubricMarkdown = "";
          if (matchedSkill) {
            const fromFossil = await fossilCat(
              personalRepoPath,
              "trunk",
              matchedSkill,
              fossilOpts,
            );
            if (fromFossil) {
              rubricMarkdown = fromFossil.slice(0, MAX_PLAYBOOK_BYTES);
            } else {
              const onDisk = path.resolve(actorPaths.fxDir, matchedSkill);
              if (onDisk.startsWith(actorPaths.fxDir + path.sep)) {
                rubricMarkdown = await readTextFileSafe(onDisk);
              }
            }
          }

          draftsByNorm.set(norm, {
            id,
            title: chooseContractTitle({
              id,
              name: cap.name,
              rubricMarkdown,
            }),
            description: chooseContractDescription({
              description: cap.description,
              rubricMarkdown,
            }),
            scope: "local",
            canPromote: true,
            rubricMarkdown,
          });
        }
      } catch {}
    }

    // Any standalone skills/<slug>/SKILL.md in THIS actor's personal.fossil trunk.
    for (const relPath of personalSkillFiles) {
      if (!relPath.toLowerCase().endsWith(".md")) continue;
      const rest = relPath.slice("skills/".length);
      const slug = rest.includes("/")
        ? rest.split("/")[0]
        : rest.replace(/\.md$/i, "");
      if (!slug || isExcluded(slug)) continue;
      const norm = normalizeContractSlug(slug);
      if (draftsByNorm.has(norm)) continue;
      const rubricMarkdown =
        (await fossilCat(personalRepoPath, "trunk", relPath, fossilOpts)) || "";
      draftsByNorm.set(norm, {
        id: slug,
        title: chooseContractTitle({ id: slug, name: "", rubricMarkdown }),
        description: chooseContractDescription({
          description: "",
          rubricMarkdown,
        }),
        scope: "local",
        canPromote: true,
        rubricMarkdown: rubricMarkdown.slice(0, MAX_PLAYBOOK_BYTES),
      });
    }
  }

  // 2. Also scan THIS actor's isolated ~/.fx/skills/ directory on disk.
  const baseHostSkillsDir = path.join(homeDir, ".fx", "skills");
  const diskSkills = await listSkillMarkdownFilesOnDisk(actorPaths.skillsDir);
  for (const item of diskSkills) {
    if (isExcluded(item.slug)) continue;
    const norm = normalizeContractSlug(item.slug);
    if (draftsByNorm.has(norm)) continue;
    const rubricMarkdown = await readTextFileSafe(item.absPath);
    if (!rubricMarkdown.trim()) continue;
    // If scoped employee and the file is an identical unmodified copy of a host-level
    // skill mirrored during actor workspace provisioning, do not treat owner host skills as this employee's draft.
    if (actorPaths.scoped) {
      const hostCopyPath = path.resolve(
        baseHostSkillsDir,
        item.relPath.slice("skills/".length),
      );
      if (
        hostCopyPath.startsWith(baseHostSkillsDir + path.sep) &&
        fs.existsSync(hostCopyPath)
      ) {
        const hostContent = await readTextFileSafe(hostCopyPath);
        if (hostContent === rubricMarkdown) continue;
      }
    }
    draftsByNorm.set(norm, {
      id: item.slug,
      title: chooseContractTitle({
        id: item.slug,
        name: "",
        rubricMarkdown,
      }),
      description: chooseContractDescription({
        description: "",
        rubricMarkdown,
      }),
      scope: "local",
      canPromote: true,
      rubricMarkdown,
    });
  }

  const drafts = [...draftsByNorm.values()].sort((a, b) =>
    a.title.localeCompare(b.title),
  );
  return { drafts, personalRepoPath, personalTrunkFiles };
}

async function readScopedPersonalMemory({
  requestActor,
  projectDir,
  personalRepoPath,
  personalTrunkFiles,
  listPersonalMemoryFiles,
  readPersonalMemoryFile,
  nativeFiles = [],
  env = process.env,
}) {
  const fossilOpts = { fossilBin: resolveFossilBin(env), env };
  const targetActorId =
    requestActor?.isScopedEmployee && requestActor?.actorId
      ? requestActor.actorId
      : "local-owner";

  const byPath = new Map();

  // 1. Actor's private personal-context/<actorId>/memory/ directory.
  if (typeof listPersonalMemoryFiles === "function") {
    try {
      const entries = await listPersonalMemoryFiles(projectDir, targetActorId);
      for (const entry of entries || []) {
        if (!entry?.path || byPath.has(entry.path)) continue;
        let content = "";
        let bytes = 0;
        if (typeof readPersonalMemoryFile === "function") {
          try {
            const file = await readPersonalMemoryFile(
              projectDir,
              targetActorId,
              entry.path,
              0,
            );
            content = String(file?.content || "").slice(
              0,
              MAX_MEMORY_PREVIEW_BYTES,
            );
            bytes = Number(file?.bytes || Buffer.byteLength(content, "utf8"));
          } catch {}
        }
        byPath.set(entry.path, {
          path: entry.path,
          title: path.posix.basename(entry.path),
          technical: Boolean(entry.technical),
          content,
          bytes,
          scope: "personal",
        });
      }
    } catch {}
  }

  // 2. Actor's own isolated personal.fossil trunk memory/ files.
  if (personalRepoPath && Array.isArray(personalTrunkFiles)) {
    const memoryFiles = personalTrunkFiles
      .filter((f) => f.startsWith("memory/"))
      .slice(0, 128);
    for (const relPath of memoryFiles) {
      if (byPath.has(relPath)) continue;
      const raw =
        (await fossilCat(personalRepoPath, "trunk", relPath, fossilOpts)) || "";
      byPath.set(relPath, {
        path: relPath,
        title: path.posix.basename(relPath),
        technical: relPath.endsWith("-manifest.json"),
        content: raw.slice(0, MAX_MEMORY_PREVIEW_BYTES),
        bytes: Buffer.byteLength(raw, "utf8"),
        scope: "personal",
      });
    }
  }

  // 3. For local-owner only, include memory/ files surfaced from native fossil.status snapshot.
  if (!requestActor?.isScopedEmployee && Array.isArray(nativeFiles)) {
    for (const relPath of nativeFiles
      .filter((f) => typeof f === "string" && f.startsWith("memory/"))
      .slice(0, 128)) {
      if (byPath.has(relPath)) continue;
      byPath.set(relPath, {
        path: relPath,
        title: path.posix.basename(relPath),
        technical: relPath.endsWith("-manifest.json"),
        content: "",
        bytes: 0,
        scope: "personal",
      });
    }
  }

  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

export async function buildActorContractsPayload({
  requestActor,
  projectDir,
  homeDir = null,
  companyControlPlane = null,
  actorMint = null,
  listPersonalMemoryFiles = null,
  readPersonalMemoryFile = null,
  nativeFiles = [],
  env = process.env,
}) {
  const resolvedHome = path.resolve(
    homeDir || companyControlPlane?.homeDir || env?.HOME || os.homedir(),
  );
  const companyRepoPath =
    companyControlPlane?.companyRepoPath ||
    env?.OMOS_COMPANY_FOSSIL_PATH ||
    path.join(resolvedHome, ".fx", "instances", "company.fossil");
  const scopedActorId =
    requestActor?.isScopedEmployee && requestActor?.actorId
      ? requestActor.actorId
      : null;

  const { contracts: companyContracts, companyNormSlugs } =
    await readCompanyContracts({
      homeDir: resolvedHome,
      companyControlPlane,
      actorMint,
      env,
    });

  const { drafts: localDrafts, personalRepoPath, personalTrunkFiles } =
    await readLocalDrafts({
      homeDir: resolvedHome,
      scopedActorId,
      companyRepoPath,
      companyNormSlugs,
      env,
    });

  const personalMemory = await readScopedPersonalMemory({
    requestActor,
    projectDir,
    personalRepoPath,
    personalTrunkFiles,
    listPersonalMemoryFiles,
    readPersonalMemoryFile,
    nativeFiles,
    env,
  });

  return {
    actorId: scopedActorId || "local-owner",
    companyContracts,
    localDrafts,
    personalMemory,
  };
}
