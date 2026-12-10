import { httpError } from "../crypto.mjs";
import { createLocalEnvelopeBackend } from "./local-envelope.mjs";
import { createOpenBaoBackend } from "./openbao.mjs";

export const SUPPORTED_BACKENDS = Object.freeze(["local-envelope", "openbao"]);

/**
 * Pluggable platform-agnostic vault backend factory.
 * Selects by `config.backend` or `process.env.VAULT_BACKEND` (`local-envelope` default | `openbao`).
 */
export async function createVaultBackend(config = {}) {
  const backendName = String(
    config.backend || process.env.VAULT_BACKEND || "local-envelope",
  )
    .trim()
    .toLowerCase();

  switch (backendName) {
    case "local-envelope":
      return createLocalEnvelopeBackend(config);
    case "openbao":
      return createOpenBaoBackend(config);
    default:
      throw httpError(
        500,
        `Unsupported VAULT_BACKEND "${backendName}". Expected one of: ${SUPPORTED_BACKENDS.join(", ")}`,
        "UNSUPPORTED_BACKEND",
      );
  }
}

export { createLocalEnvelopeBackend, createOpenBaoBackend };
