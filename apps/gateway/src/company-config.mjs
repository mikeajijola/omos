import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCompanyBridge } from "./company-bridge.mjs";

async function privateFile(filename, maximum) {
  if (typeof filename !== "string" || !path.isAbsolute(filename))
    throw Error("AbsoluteCompanyConfigurationRequired");
  for (let parent = path.dirname(filename); ; parent = path.dirname(parent)) {
    const info = await fs.lstat(parent);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw Error("UnsafeCompanyConfigurationPath");
    if (parent === path.dirname(parent)) break;
  }
  const handle = await fs.open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (info.mode & 0o777) !== 0o600 ||
      (process.getuid && info.uid !== process.getuid()) ||
      info.size > maximum
    )
      throw Error("UnsafeCompanyConfigurationFile");
    const buffer = Buffer.alloc(maximum + 1);
    try {
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(
          buffer,
          offset,
          buffer.length - offset,
          offset,
        );
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > maximum) throw Error("CompanyConfigurationTooLarge");
      return Buffer.from(buffer.subarray(0, offset));
    } finally {
      buffer.fill(0);
    }
  } finally {
    await handle.close();
  }
}

// Operator configuration and keys live outside the editable company repository.
// This module never opens the owner API or starts a local agent runtime.
export async function loadCompanyBridge(filename, { companion } = {}) {
  const bytes = await privateFile(filename, 65536);
  let config;
  try {
    config = JSON.parse(bytes.toString("utf8"));
  } finally {
    bytes.fill(0);
  }
  if (
    !config ||
    config.version !== "omos.company-ui/v1" ||
    Object.keys(config).some(
      (field) =>
        !["version", "origin", "key_file", "principals", "session_ms"].includes(
          field,
        ),
    ) ||
    !Array.isArray(config.principals) ||
    !config.principals.length ||
    config.principals.length > 64
  )
    throw Error("InvalidCompanyUiConfiguration");
  for (const principal of config.principals) {
    if (
      !principal ||
      Object.keys(principal).some(
        (field) =>
          ![
            "id",
            "label",
            "token_sha256",
            "client_file",
            "presentation_client_file",
            "home",
          ].includes(field),
      ) ||
      !path.isAbsolute(principal.client_file ?? "") ||
      !path.isAbsolute(principal.home ?? "") ||
      (principal.presentation_client_file !== undefined &&
        !path.isAbsolute(principal.presentation_client_file))
    )
      throw Error("InvalidCompanyUiPrincipal");
  }
  if (typeof companion !== "string" || !path.isAbsolute(companion))
    throw Error("AbsoluteCompanyCompanionRequired");
  const { createCompanyClient } = await import(pathToFileURL(companion));
  if (typeof createCompanyClient !== "function")
    throw Error("CompanyCompanionUnavailable");
  const key = await privateFile(config.key_file, 32);
  try {
    if (key.length !== 32) throw Error("InvalidCompanyUiKey");
    return createCompanyBridge({
      origin: config.origin,
      key,
      sessionMs: config.session_ms,
      principals: config.principals,
      createClient: async (principal) => {
        const selected = await createCompanyClient(principal.client_file, {
          home: principal.home,
        });
        if (!principal.presentation_client_file) return selected;
        let presentation;
        try {
          presentation = await createCompanyClient(
            principal.presentation_client_file,
            { home: principal.home },
          );
          return Object.freeze({
            ...selected,
            presentation,
            close() {
              selected.close();
              presentation.close();
            },
          });
        } catch (error) {
          selected.close();
          presentation?.close();
          throw error;
        }
      },
    });
  } finally {
    key.fill(0);
  }
}
