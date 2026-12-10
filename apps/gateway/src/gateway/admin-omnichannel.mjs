import {
  resolveChannelGreeting,
  resolveWelcomeHeadline,
  resolveWelcomeSubtext,
} from "./branding-store.mjs";

const ADMIN_FLEET_ROLES = new Set(["owner", "admin", "org_admin"]);

const PRIVACY_LOCKOUT_VERBS = new Set([
  "read-chat",
  "readchat",
  "chat-history",
  "chathistory",
  "chats",
  "messages",
  "transcript",
  "transcripts",
  "vault",
  "passwords",
  "password",
  "secrets",
  "secret",
  "credentials",
  "credential",
  "uploads",
  "upload",
  "documents",
  "document",
  "files",
  "private-drafts",
  "privatedrafts",
  "drafts",
  "browser-cookies",
  "cookies",
  "impersonate",
  "spy",
  "inspect-workspace",
  "read-memory",
  "memory",
  "private",
]);

const BRAND_FIELD_ALIASES = Object.freeze({
  company: "companyName",
  companyname: "companyName",
  "company-name": "companyName",
  company_name: "companyName",
  assistant: "assistantName",
  assistantname: "assistantName",
  "assistant-name": "assistantName",
  assistant_name: "assistantName",
  tagline: "tagline",
  accent: "accentColor",
  accentcolor: "accentColor",
  "accent-color": "accentColor",
  accent_color: "accentColor",
  color: "accentColor",
  surface: "surfaceColor",
  surfacecolor: "surfaceColor",
  "surface-color": "surfaceColor",
  surface_color: "surfaceColor",
  headline: "welcomeHeadline",
  welcomeheadline: "welcomeHeadline",
  "welcome-headline": "welcomeHeadline",
  welcome_headline: "welcomeHeadline",
  subtext: "welcomeSubtext",
  welcomesubtext: "welcomeSubtext",
  "welcome-subtext": "welcomeSubtext",
  welcome_subtext: "welcomeSubtext",
  greeting: "channelGreeting",
  channelgreeting: "channelGreeting",
  "channel-greeting": "channelGreeting",
  channel_greeting: "channelGreeting",
  support: "supportEmail",
  supportemail: "supportEmail",
  "support-email": "supportEmail",
  support_email: "supportEmail",
  email: "supportEmail",
  logo: "logoUrl",
  logourl: "logoUrl",
  "logo-url": "logoUrl",
  logo_url: "logoUrl",
  favicon: "faviconUrl",
  faviconurl: "faviconUrl",
  "favicon-url": "faviconUrl",
  favicon_url: "faviconUrl",
});

function formatUsd(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) return "$0.00";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  return `$${num.toFixed(2)}`;
}

function slugifyActorId(name, actors) {
  let base = String(name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 44);
  if (base.length < 2) {
    base = `emp-${base || "user"}`;
  }
  if (!actors || typeof actors.getActor !== "function") return base;
  if (!actors.getActor(base)) return base;
  for (let i = 2; i <= 999; i++) {
    const candidate = `${base.slice(0, 40)}-${i}`;
    if (!actors.getActor(candidate)) return candidate;
  }
  return `${base.slice(0, 36)}-${Date.now().toString(36)}`;
}

function resolvePublicOriginBase(deps = {}) {
  const raw =
    deps.publicOrigin ||
    deps.env?.OMOS_UI_PUBLIC_ORIGIN ||
    deps.env?.OMOS_GATEWAY_PUBLIC_ORIGIN ||
    (deps.publicHost ? `https://${deps.publicHost}` : null) ||
    (deps.env?.OMOS_PUBLIC_HOST ? `https://${deps.env.OMOS_PUBLIC_HOST}` : null);
  if (!raw || typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function buildWelcomeInviteUrl(token, deps = {}) {
  const origin = resolvePublicOriginBase(deps);
  const encoded = encodeURIComponent(token);
  return origin
    ? `${origin}/welcome?invite=${encoded}`
    : `/welcome?invite=${encoded}`;
}

async function collectPendingProposals(sessions, companyControlPlane = null) {
  const seen = new Set();
  const pending = [];
  if (
    companyControlPlane &&
    typeof companyControlPlane.listPendingProposals === "function"
  ) {
    try {
      const companyPending = await companyControlPlane.listPendingProposals();
      for (const item of companyPending || []) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        pending.push(item);
      }
    } catch {}
  }
  if (!sessions || typeof sessions.listProposals !== "function") return pending;
  const repoIds = new Set(["default"]);
  if (sessions.repos?.repos instanceof Map) {
    for (const id of sessions.repos.repos.keys()) {
      repoIds.add(id);
    }
  }
  if (typeof sessions.repos?.listRepoIds === "function") {
    try {
      for (const id of sessions.repos.listRepoIds()) {
        repoIds.add(id);
      }
    } catch {}
  }
  for (const repoId of repoIds) {
    try {
      const list = sessions.listProposals(repoId, { status: "pending" }) || [];
      for (const item of list) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        pending.push({ ...item, repoId: item.repoId || repoId });
      }
    } catch {}
  }
  return pending;
}

async function findProposalRepoId(sessions, proposalId) {
  const all = await collectPendingProposals(sessions, null);
  const found = all.find((p) => p.id === proposalId);
  if (found?.repoId) return found.repoId;
  if (sessions?.repos?.repos instanceof Map) {
    for (const repoId of sessions.repos.repos.keys()) {
      try {
        const list = sessions.listProposals(repoId) || [];
        if (list.some((p) => p.id === proposalId)) return repoId;
      } catch {}
    }
  }
  return "default";
}

function formatActorChannels(actor) {
  const list = [];
  if (actor?.channels?.telegramId) list.push(`tg:${actor.channels.telegramId}`);
  if (actor?.channels?.whatsappId) list.push(`wa:${actor.channels.whatsappId}`);
  if (actor?.channels?.slackId) list.push(`slack:${actor.channels.slackId}`);
  if (actor?.channels?.email) list.push(actor.channels.email);
  return list.length ? list.join(", ") : "none";
}

function normalizeRootCommand(rawToken) {
  // Strip optional Telegram @botusername suffix (e.g. /fleet@OmniSeedBot -> /fleet)
  return rawToken.toLowerCase().replace(/@[a-z0-9_]+$/i, "");
}

function isPrivacyLockoutAttempt(tokens) {
  for (const tok of tokens) {
    const clean = String(tok || "")
      .trim()
      .toLowerCase()
      .replace(/^\/+/, "");
    if (PRIVACY_LOCKOUT_VERBS.has(clean)) return true;
  }
  return false;
}

function renderHelpText() {
  return [
    "Fleet Admin Commands:",
    "/fleet or /fleet status - Live company fleet summary",
    "/fleet people [query] - List minted employees",
    "/fleet mint <Name> | <JobRole> [| member|admin] - Mint employee and generate 24h invite link",
    "/fleet invite <actorId> - Generate a fresh 24h invite link",
    "/fleet offboard <actorId> - Instant revocation and browser teardown",
    "/fleet cap <actorId> <amount|off> - Set or clear monthly USD AI spend cap",
    "/fleet spend - Monthly AI spend total and per-employee breakdown",
    "/fleet wake <actorId> - Wake an employee browser surface",
    "/fleet sleep <actorId> - Sleep an employee browser surface",
    "/fleet approvals - List pending governance proposals",
    "/fleet approve <proposalId> - Approve a pending proposal",
    "/fleet reject <proposalId> - Reject a pending proposal",
    "/brand - Show current company branding",
    "/brand set <field> <value> - Update company, assistant, tagline, accent, surface, headline, subtext, greeting, support, or logo",
    "/brand reset - Reset branding to defaults",
  ].join("\n");
}

function renderBrandingSummary(branding) {
  return [
    `Company Branding (${branding.companyName}):`,
    `Company: ${branding.companyName}`,
    `Assistant: ${branding.assistantName}`,
    `Tagline: ${branding.tagline || "(none)"}`,
    `Accent: ${branding.accentColor}`,
    `Surface: ${branding.surfaceColor}`,
    `Headline: ${resolveWelcomeHeadline(branding)}`,
    `Subtext: ${resolveWelcomeSubtext(branding)}`,
    `Channel Greeting: ${resolveChannelGreeting(branding)}`,
    `Support Email: ${branding.supportEmail || "(none)"}`,
    `Logo URL: ${branding.logoUrl || "(default icon)"}`,
    `Updated By: ${branding.updatedBy || "system"}`,
  ].join("\n");
}

function unauthorizedResult() {
  return {
    ok: false,
    status: 403,
    error: "Admin access required.",
    text: "Admin access required.",
    data: null,
    brandingChanged: false,
  };
}

function privacyLockoutResult() {
  return {
    ok: false,
    status: 403,
    error: "Owner Privacy Lockout is active.",
    text: "Blocked by Owner Privacy Lockout. Admins can mint, schedule, hibernate, audit, and offboard employees, while personal chats, vault passwords, uploads, browser sessions, and private drafts remain inaccessible.",
    data: { blockedBy: "owner_privacy_lockout" },
    brandingChanged: false,
  };
}

function authorizeActor({ actorId, channel, externalId, trustedOwnerFallback, actors }) {
  const cleanChannel = String(channel || "web").trim().toLowerCase() || "web";
  const cleanActorId =
    typeof actorId === "string" && actorId.trim() ? actorId.trim() : null;
  const cleanExternalId =
    externalId !== null && externalId !== undefined && String(externalId).trim()
      ? String(externalId).trim()
      : null;

  if (cleanActorId) {
    if (!actors || typeof actors.getActor !== "function") {
      return { ok: false };
    }
    const actor = actors.getActor(cleanActorId);
    if (!actor || actor.status !== "active") {
      return { ok: false };
    }
    const role = String(actor.fleetRole || "").trim().toLowerCase();
    if (!ADMIN_FLEET_ROLES.has(role)) {
      return { ok: false };
    }
    return { ok: true, actorId: actor.actorId, actor, channel: cleanChannel };
  }

  if (cleanExternalId && actors && typeof actors.findActorByChannel === "function") {
    const actor = actors.findActorByChannel(cleanChannel, cleanExternalId, {
      includeRevoked: true,
    });
    if (!actor || actor.status !== "active") {
      return { ok: false };
    }
    const role = String(actor.fleetRole || "").trim().toLowerCase();
    if (!ADMIN_FLEET_ROLES.has(role)) {
      return { ok: false };
    }
    return { ok: true, actorId: actor.actorId, actor, channel: cleanChannel };
  }

  if (trustedOwnerFallback === true && cleanChannel === "web") {
    return {
      ok: true,
      actorId: "local-owner",
      actor: { actorId: "local-owner", name: "Workspace owner", fleetRole: "owner", status: "active" },
      channel: cleanChannel,
    };
  }

  return { ok: false };
}

export async function executeAdminCommand({
  commandText,
  actorId = null,
  channel = "web",
  externalId = null,
  trustedOwnerFallback = false,
  deps = {},
} = {}) {
  const {
    actors = null,
    sandboxes = null,
    surfaces = null,
    aiGateway = null,
    sessions = null,
    checkins = null,
    branding = null,
    companyControlPlane = null,
    revokeActorFlow = null,
  } = deps;

  const auth = authorizeActor({
    actorId,
    channel,
    externalId,
    trustedOwnerFallback,
    actors,
  });
  if (!auth.ok) {
    return unauthorizedResult();
  }

  const rawText = typeof commandText === "string" ? commandText.trim() : "";
  if (!rawText) {
    return {
      ok: false,
      status: 400,
      error: "Command text is required.",
      text: "Enter a command such as /fleet status or /brand. Type /fleet help for the full list.",
      data: null,
      brandingChanged: false,
    };
  }

  const normalizedSpaces = rawText.replace(/\s+/g, " ").trim();
  const firstSpaceIdx = normalizedSpaces.indexOf(" ");
  const rawRoot =
    firstSpaceIdx === -1
      ? normalizedSpaces
      : normalizedSpaces.slice(0, firstSpaceIdx);
  const rootCmd = normalizeRootCommand(rawRoot);
  const restAfterRoot =
    firstSpaceIdx === -1 ? "" : normalizedSpaces.slice(firstSpaceIdx + 1).trim();

  // Check Owner Privacy Lockout on both standalone commands and subcommands.
  const inspectTokens = [rootCmd];
  if (restAfterRoot) {
    const parts = restAfterRoot.split(" ");
    inspectTokens.push(parts[0]);
    if (parts[1]) inspectTokens.push(parts[1]);
  }
  if (isPrivacyLockoutAttempt(inspectTokens)) {
    return privacyLockoutResult();
  }

  if (!["/fleet", "/brand", "/admin"].includes(rootCmd)) {
    return {
      ok: false,
      status: 400,
      error: `Unknown admin command "${rawRoot}".`,
      text: `Unknown admin command "${rawRoot}". Type /fleet help for available commands.`,
      data: null,
      brandingChanged: false,
    };
  }

  // Normalize `/fleet brand ...` into the `/brand` handler.
  let domain = rootCmd === "/brand" ? "brand" : "fleet";
  let rest = restAfterRoot;
  if (rootCmd === "/admin") {
    domain = "fleet";
    rest = restAfterRoot || "status";
  } else if (rootCmd === "/fleet") {
    const firstWord = rest.split(" ")[0]?.toLowerCase() || "";
    if (firstWord === "brand") {
      domain = "brand";
      rest = rest.slice(firstWord.length).trim();
    }
  }

  // --- BRAND COMMANDS ---
  if (domain === "brand") {
    if (!branding) {
      return {
        ok: false,
        status: 503,
        error: "Branding store is not configured.",
        text: "Branding store is not configured.",
        data: null,
        brandingChanged: false,
      };
    }

    if (!rest || rest.toLowerCase() === "show" || rest.toLowerCase() === "status") {
      const payload = branding.getPublicPayload();
      return {
        ok: true,
        status: 200,
        text: renderBrandingSummary(payload.branding),
        data: payload,
        brandingChanged: false,
      };
    }

    const brandTokens = rest.split(" ");
    const sub = brandTokens[0].toLowerCase();

    if (sub === "help") {
      return {
        ok: true,
        status: 200,
        text: renderHelpText(),
        data: { help: true },
        brandingChanged: false,
      };
    }

    if (sub === "reset") {
      const updatedBy = `admin:${auth.channel}:${auth.actorId}`;
      const payload = branding.resetBranding({ updatedBy });
      return {
        ok: true,
        status: 200,
        text: `Company branding reset to defaults (${payload.branding.companyName}, assistant: ${payload.branding.assistantName}).`,
        data: payload,
        brandingChanged: true,
      };
    }

    if (sub === "set") {
      const afterSet = rest.slice(sub.length).trim();
      const fieldSpaceIdx = afterSet.indexOf(" ");
      if (fieldSpaceIdx === -1) {
        return {
          ok: false,
          status: 400,
          error: "Usage: /brand set <field> <value>",
          text: "Usage: /brand set <field> <value>. Example: /brand set company Acme Legal",
          data: null,
          brandingChanged: false,
        };
      }
      const rawField = afterSet.slice(0, fieldSpaceIdx).trim().toLowerCase();
      const rawValue = afterSet.slice(fieldSpaceIdx + 1).trim();
      const mappedField = BRAND_FIELD_ALIASES[rawField];
      if (!mappedField) {
        return {
          ok: false,
          status: 400,
          error: `Unknown branding field "${rawField}".`,
          text: `Unknown branding field "${rawField}". Supported fields: company, assistant, tagline, accent, surface, headline, subtext, greeting, support, logo, favicon.`,
          data: null,
          brandingChanged: false,
        };
      }
      const clearKeyword = ["clear", "none", '""'].includes(rawValue.toLowerCase());
      const value =
        clearKeyword && !["companyName", "assistantName", "accentColor", "surfaceColor"].includes(mappedField)
          ? ""
          : rawValue;
      const updatedBy = `admin:${auth.channel}:${auth.actorId}`;
      try {
        const payload = branding.updateBranding(
          { [mappedField]: value },
          { updatedBy },
        );
        return {
          ok: true,
          status: 200,
          text: `Updated branding ${mappedField} to "${payload.branding[mappedField] || "(cleared)"}" (saved by ${updatedBy}).`,
          data: payload,
          brandingChanged: true,
        };
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 400;
        return {
          ok: false,
          status,
          error: err?.message || "Invalid branding update.",
          text: `Could not update ${mappedField}: ${err?.message || "Invalid value."}`,
          data: null,
          brandingChanged: false,
        };
      }
    }

    return {
      ok: false,
      status: 400,
      error: `Unknown /brand subcommand "${sub}".`,
      text: `Unknown /brand subcommand "${sub}". Try /brand, /brand set <field> <value>, /brand reset, or /brand help.`,
      data: null,
      brandingChanged: false,
    };
  }

  // --- FLEET COMMANDS ---
  const fleetTokens = rest ? rest.split(" ") : [];
  const sub = (fleetTokens[0] || "status").toLowerCase();
  const argRest = rest ? rest.slice(fleetTokens[0].length).trim() : "";

  if (sub === "help") {
    return {
      ok: true,
      status: 200,
      text: renderHelpText(),
      data: { help: true },
      brandingChanged: false,
    };
  }

  if (sub === "status") {
    const allActors = actors ? actors.listActors() : [];
    const activeActors = allActors.filter((a) => a.status === "active");
    const revokedActors = allActors.filter((a) => a.status === "revoked");
    const leases = sandboxes ? sandboxes.listLeases() : [];
    const allSurfaces = surfaces ? surfaces.listSurfaces() : [];
    const browserSurfaces = allSurfaces.filter((s) => s.type === "browser");
    const awakeBrowsers = browserSurfaces.filter(
      (s) => s.awake === true || s.status === "awake",
    );
    const usage = aiGateway ? aiGateway.getUsageSummary() : { totalUsd: 0, requests: 0, totalTokens: 0 };
    const pendingProposals = await collectPendingProposals(
      sessions,
      companyControlPlane,
    );
    const brand = branding ? branding.getBranding() : { companyName: "OmniSeed", assistantName: "OmniSeed" };

    const summary = {
      companyName: brand.companyName,
      assistantName: brand.assistantName,
      activeEmployees: activeActors.length,
      revokedEmployees: revokedActors.length,
      totalEmployees: allActors.length,
      activeSandboxes: leases.length,
      awakeBrowsers: awakeBrowsers.length,
      totalBrowsers: browserSurfaces.length,
      monthlyAiSpendUsd: usage.totalUsd || 0,
      pendingApprovals: pendingProposals.length,
    };

    const text = [
      `Fleet Status (${summary.companyName}):`,
      `Assistant: ${summary.assistantName}`,
      `Employees: ${summary.activeEmployees} active, ${summary.revokedEmployees} revoked`,
      `Active Sandboxes: ${summary.activeSandboxes}`,
      `Browsers: ${summary.awakeBrowsers} awake / ${summary.totalBrowsers} provisioned`,
      `Monthly AI Spend: ${formatUsd(summary.monthlyAiSpendUsd)}`,
      `Pending Approvals: ${summary.pendingApprovals}`,
    ].join("\n");

    return {
      ok: true,
      status: 200,
      text,
      data: summary,
      brandingChanged: false,
    };
  }

  if (sub === "people") {
    if (!actors) {
      return {
        ok: false,
        status: 503,
        error: "Actor mint service is not configured.",
        text: "Actor mint service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const query = argRest.toLowerCase();
    const list = actors.listActors().filter((a) => {
      if (!query) return true;
      return [a.actorId, a.name, a.role, a.fleetRole, a.status, a.email]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(query));
    });
    if (list.length === 0) {
      return {
        ok: true,
        status: 200,
        text: query
          ? `No employees matched "${argRest}".`
          : "No employees are minted yet. Use /fleet mint <Name> | <JobRole> to add one.",
        data: { people: [] },
        brandingChanged: false,
      };
    }
    const lines = [
      `Employees (${list.length}):`,
      ...list.map((a) => {
        const cap =
          a.spendQuotaUsd !== null && a.spendQuotaUsd !== undefined
            ? `${formatUsd(a.spendQuotaUsd)}/mo`
            : "none";
        return `- ${a.actorId} | ${a.name} | ${a.role} | ${a.fleetRole || "member"} | ${a.status} | channels: ${formatActorChannels(a)} | cap: ${cap}`;
      }),
    ];
    return {
      ok: true,
      status: 200,
      text: lines.join("\n"),
      data: { people: list },
      brandingChanged: false,
    };
  }

  if (sub === "mint") {
    if (!actors) {
      return {
        ok: false,
        status: 503,
        error: "Actor mint service is not configured.",
        text: "Actor mint service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const segments = argRest
      .split("|")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (segments.length < 2) {
      return {
        ok: false,
        status: 400,
        error: "Usage: /fleet mint <Name> | <JobRole> [| <member|admin>]",
        text: "Usage: /fleet mint <Name> | <JobRole> [| <member|admin>]",
        data: null,
        brandingChanged: false,
      };
    }
    const name = segments[0];
    const role = segments[1];
    const rawFleetRole = (segments[2] || "member").toLowerCase();
    const mappedFleetRole =
      rawFleetRole === "admin" ? "org_admin" : rawFleetRole;
    const newActorId = slugifyActorId(name, actors);
    try {
      const minted = await actors.mintActor({
        actorId: newActorId,
        name,
        role,
        fleetRole: mappedFleetRole,
      });
      const invite = actors.createInviteToken(newActorId, {
        ttlSeconds: 86400,
        publicOrigin: resolvePublicOriginBase(deps),
      });
      const welcomeInviteUrl = buildWelcomeInviteUrl(invite.token, deps);
      const text = [
        `Minted ${minted.actor.name} (${minted.actor.actorId})`,
        `Role: ${minted.actor.role} (${minted.actor.fleetRole})`,
        `24h Single-Use Invite Link: ${welcomeInviteUrl}`,
      ].join("\n");
      return {
        ok: true,
        status: 201,
        text,
        data: {
          actor: minted.actor,
          invite: {
            ...invite,
            inviteUrl: welcomeInviteUrl,
          },
          inviteUrl: welcomeInviteUrl,
        },
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || "Failed to mint employee.",
        text: `Failed to mint employee: ${err?.message || "Invalid input."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  if (sub === "invite") {
    if (!actors) {
      return {
        ok: false,
        status: 503,
        error: "Actor mint service is not configured.",
        text: "Actor mint service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const targetActorId = fleetTokens[1]?.trim();
    if (!targetActorId) {
      return {
        ok: false,
        status: 400,
        error: "Usage: /fleet invite <actorId>",
        text: "Usage: /fleet invite <actorId>",
        data: null,
        brandingChanged: false,
      };
    }
    try {
      const invite = actors.createInviteToken(targetActorId, {
        ttlSeconds: 86400,
        publicOrigin: resolvePublicOriginBase(deps),
      });
      const welcomeInviteUrl = buildWelcomeInviteUrl(invite.token, deps);
      return {
        ok: true,
        status: 201,
        text: `24h Single-Use Invite Link for ${invite.name} (${invite.actorId}):\n${welcomeInviteUrl}`,
        data: {
          ...invite,
          inviteUrl: welcomeInviteUrl,
        },
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || "Failed to generate invite link.",
        text: `Could not create invite for "${targetActorId}": ${err?.message || "Error."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  if (sub === "offboard") {
    if (!actors) {
      return {
        ok: false,
        status: 503,
        error: "Actor mint service is not configured.",
        text: "Actor mint service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const targetActorId = fleetTokens[1]?.trim();
    if (!targetActorId) {
      return {
        ok: false,
        status: 400,
        error: "Usage: /fleet offboard <actorId>",
        text: "Usage: /fleet offboard <actorId>",
        data: null,
        brandingChanged: false,
      };
    }
    if (auth.actorId && targetActorId === auth.actorId) {
      return {
        ok: false,
        status: 409,
        error: "You cannot offboard your own account.",
        text: "You cannot offboard your own account.",
        data: null,
        brandingChanged: false,
      };
    }
    const reason = `offboarded_via_${auth.channel}_by_${auth.actorId}`;
    try {
      let result;
      if (typeof revokeActorFlow === "function") {
        result = await revokeActorFlow(targetActorId, {
          reason,
          callerActorId: auth.actorId,
        });
      } else {
        result = await actors.revokeActor(targetActorId, {
          reason,
          callerActorId: auth.actorId,
        });
        if (surfaces && surfaces.listSurfaces({ actorId: targetActorId }).length > 0) {
          await surfaces.teardownActorSurfaces(targetActorId, { reason });
        }
        if (sessions && typeof sessions.cancelActorSessions === "function") {
          try {
            await sessions.cancelActorSessions(targetActorId, { reason });
          } catch {}
        }
        if (checkins && typeof checkins.listCheckins === "function") {
          try {
            const listed = checkins.listCheckins({
              actorId: targetActorId,
              scope: "company",
            });
            for (const item of listed?.checkins || []) {
              if (item?.status === "active") {
                try {
                  checkins.updateCheckin(
                    item.id,
                    { status: "paused" },
                    { actorId: targetActorId },
                  );
                } catch {}
              }
            }
          } catch {}
        }
      }
      return {
        ok: true,
        status: 200,
        text: `Offboarded ${targetActorId}. Active grants, sessions, and browser surfaces have been revoked.`,
        data: result,
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || "Offboard failed.",
        text: `Could not offboard "${targetActorId}": ${err?.message || "Error."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  if (sub === "cap") {
    if (!actors) {
      return {
        ok: false,
        status: 503,
        error: "Actor mint service is not configured.",
        text: "Actor mint service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const targetActorId = fleetTokens[1]?.trim();
    const rawAmount = fleetTokens[2]?.trim();
    if (!targetActorId || !rawAmount) {
      return {
        ok: false,
        status: 400,
        error: "Usage: /fleet cap <actorId> <amount|off>",
        text: "Usage: /fleet cap <actorId> <amount|off>",
        data: null,
        brandingChanged: false,
      };
    }
    let spendQuotaUsd;
    if (["off", "none", "clear", "unlimited"].includes(rawAmount.toLowerCase())) {
      spendQuotaUsd = null;
    } else {
      const cleaned = rawAmount.replace(/^\$/, "");
      const num = Number(cleaned);
      if (!Number.isFinite(num) || num <= 0) {
        return {
          ok: false,
          status: 400,
          error: "Spend cap must be a positive USD amount or 'off'.",
          text: "Spend cap must be a positive USD amount (for example 50) or 'off'.",
          data: null,
          brandingChanged: false,
        };
      }
      spendQuotaUsd = num;
    }
    try {
      const updated = await actors.updateActorRole(targetActorId, {
        spendQuotaUsd,
      });
      const label =
        spendQuotaUsd === null
          ? "removed (unlimited)"
          : `${formatUsd(spendQuotaUsd)}/month`;
      return {
        ok: true,
        status: 200,
        text: `Monthly AI spend cap for ${updated.actor.actorId} ${spendQuotaUsd === null ? "cleared" : `set to ${label}`}.`,
        data: updated,
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || "Failed to update spend cap.",
        text: `Could not update cap for "${targetActorId}": ${err?.message || "Error."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  if (sub === "spend") {
    if (!aiGateway) {
      return {
        ok: false,
        status: 503,
        error: "AI Metering Gateway is not configured.",
        text: "AI Metering Gateway is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const summary = aiGateway.getUsageSummary();
    const rows = Object.values(summary.byActor || {}).sort(
      (a, b) => (b.totalUsd || 0) - (a.totalUsd || 0),
    );
    const lines = [
      `Monthly AI Spend (${summary.month || "current"}): ${formatUsd(summary.totalUsd)} (${summary.requests || 0} requests, ${summary.totalTokens || 0} tokens)`,
    ];
    if (rows.length === 0) {
      lines.push("No metered usage recorded yet this month.");
    } else {
      for (const row of rows) {
        const actor = actors ? actors.getActor(row.actorId) : null;
        const capStr =
          actor?.spendQuotaUsd !== null && actor?.spendQuotaUsd !== undefined
            ? ` / cap ${formatUsd(actor.spendQuotaUsd)}`
            : "";
        lines.push(
          `- ${row.actorId}: ${formatUsd(row.totalUsd)}${capStr} (${row.requests || 0} reqs, ${row.totalTokens || 0} tokens)`,
        );
      }
    }
    return {
      ok: true,
      status: 200,
      text: lines.join("\n"),
      data: summary,
      brandingChanged: false,
    };
  }

  if (sub === "wake" || sub === "sleep") {
    if (!surfaces) {
      return {
        ok: false,
        status: 503,
        error: "Surface lifecycle manager is not configured.",
        text: "Surface lifecycle manager is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const targetActorId = fleetTokens[1]?.trim();
    if (!targetActorId) {
      return {
        ok: false,
        status: 400,
        error: `Usage: /fleet ${sub} <actorId>`,
        text: `Usage: /fleet ${sub} <actorId>`,
        data: null,
        brandingChanged: false,
      };
    }
    if (actors) {
      const target = actors.getActor(targetActorId);
      if (!target) {
        return {
          ok: false,
          status: 404,
          error: `Actor "${targetActorId}" not found.`,
          text: `Employee "${targetActorId}" not found.`,
          data: null,
          brandingChanged: false,
        };
      }
      if (sub === "wake" && target.status !== "active") {
        return {
          ok: false,
          status: 409,
          error: `Actor "${targetActorId}" is ${target.status}.`,
          text: `Cannot wake browser for "${targetActorId}" because their status is ${target.status}.`,
          data: null,
          brandingChanged: false,
        };
      }
    }
    try {
      const surface =
        sub === "wake"
          ? await surfaces.wakeSurface(targetActorId, "browser", {
              autoProvision: true,
            })
          : await surfaces.sleepSurface(targetActorId, "browser", {
              reason: `admin_${auth.channel}_sleep`,
            });
      return {
        ok: true,
        status: 200,
        text:
          sub === "wake"
            ? `Browser surface for ${targetActorId} is now awake.`
            : `Browser surface for ${targetActorId} is now sleeping.`,
        data: { surface },
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || `Failed to ${sub} browser surface.`,
        text: `Could not ${sub} browser for "${targetActorId}": ${err?.message || "Error."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  if (sub === "approvals") {
    const pending = await collectPendingProposals(
      sessions,
      companyControlPlane,
    );
    if (pending.length === 0) {
      return {
        ok: true,
        status: 200,
        text: "No pending governance approvals.",
        data: { proposals: [] },
        brandingChanged: false,
      };
    }
    const lines = [
      `Pending Approvals (${pending.length}):`,
      ...pending.map((p) =>
        p.kind === "capability_promotion"
          ? `- ${p.id} | capability:${p.capabilityId || "unknown"} | by ${p.actorId || "employee"} | ${Array.isArray(p.files) ? p.files.length : 0} file(s) | ${p.summary || "Capability promotion"}`
          : `- ${p.id} | ${p.fromTier || "shared"} -> ${p.targetTier || "private"} | ${p.summary || p.action || "Escalation request"}`,
      ),
    ];
    return {
      ok: true,
      status: 200,
      text: lines.join("\n"),
      data: { proposals: pending },
      brandingChanged: false,
    };
  }

  if (sub === "approve" || sub === "reject") {
    const proposalId = fleetTokens[1]?.trim();
    if (!proposalId) {
      return {
        ok: false,
        status: 400,
        error: `Usage: /fleet ${sub} <proposalId>`,
        text: `Usage: /fleet ${sub} <proposalId>`,
        data: null,
        brandingChanged: false,
      };
    }
    const decision = sub === "approve" ? "approved" : "rejected";
    const decidedBy = `admin:${auth.channel}:${auth.actorId}`;
    if (proposalId.startsWith("company:")) {
      if (
        !companyControlPlane ||
        typeof companyControlPlane.decideProposal !== "function"
      ) {
        return {
          ok: false,
          status: 503,
          error: "Company control plane is not configured.",
          text: "Company control plane is not configured.",
          data: null,
          brandingChanged: false,
        };
      }
      try {
        const proposal = await companyControlPlane.decideProposal(
          proposalId,
          decision,
          { decidedBy },
        );
        const revNote = proposal.trunkRevision
          ? ` (published trunk ${proposal.trunkRevision.slice(0, 12)})`
          : "";
        return {
          ok: true,
          status: 200,
          text: `Capability promotion ${proposal.id} (${proposal.capabilityId || "capability"}) marked ${decision}${revNote}.`,
          data: { proposal },
          brandingChanged: false,
        };
      } catch (err) {
        const status = Number.isInteger(err?.status) ? err.status : 400;
        return {
          ok: false,
          status,
          error: err?.message || `Failed to ${sub} company proposal.`,
          text: `Could not ${sub} proposal "${proposalId}": ${err?.message || "Error."}`,
          data: null,
          brandingChanged: false,
        };
      }
    }
    if (!sessions || typeof sessions.decideProposal !== "function") {
      return {
        ok: false,
        status: 503,
        error: "Proposals service is not configured.",
        text: "Proposals service is not configured.",
        data: null,
        brandingChanged: false,
      };
    }
    const repoId = await findProposalRepoId(sessions, proposalId);
    try {
      const proposal = sessions.decideProposal(repoId, proposalId, {
        decision,
        decidedBy,
      });
      return {
        ok: true,
        status: 200,
        text: `Proposal ${proposal.id} marked ${decision}.`,
        data: { proposal },
        brandingChanged: false,
      };
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      return {
        ok: false,
        status,
        error: err?.message || `Failed to ${sub} proposal.`,
        text: `Could not ${sub} proposal "${proposalId}": ${err?.message || "Error."}`,
        data: null,
        brandingChanged: false,
      };
    }
  }

  return {
    ok: false,
    status: 400,
    error: `Unknown /fleet subcommand "${sub}".`,
    text: `Unknown /fleet subcommand "${sub}". Type /fleet help for available commands.`,
    data: null,
    brandingChanged: false,
  };
}
