import { useEffect, useRef, useState } from "react";
import { Lock } from "lucide-react";
import { hostFetch } from "../../bridge/client";
import { FileView } from "./file-view";
import type { PersonalMemoryItem } from "./contracts-page";

async function squarePhoto(file: File) {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type))
    throw Error("Choose a PNG, JPEG or WebP photo.");
  if (file.size > 10 * 1024 * 1024)
    throw Error("Choose a photo smaller than 10 MB.");
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 256;
    const context = canvas.getContext("2d");
    if (!context) throw Error("Your browser could not prepare this photo.");
    const side = Math.min(image.width, image.height);
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 256, 256);
    context.drawImage(
      image,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      256,
      256,
    );
    return canvas.toDataURL("image/jpeg", 0.9).split(",")[1];
  } finally {
    image.close();
  }
}

export function ProfileSettings({
  avatarUrl: initialPhoto,
  initialMemory = null,
}: {
  avatarUrl: string | null;
  initialMemory?: PersonalMemoryItem[] | null;
}) {
  const [avatarUrl, setAvatarUrl] = useState(initialPhoto);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [memoryItems, setMemoryItems] = useState<PersonalMemoryItem[] | null>(
    initialMemory,
  );
  const [memoryError, setMemoryError] = useState("");
  const [showTechnical, setShowTechnical] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initialMemory !== null) return;
    const controller = new AbortController();
    hostFetch("/api/contracts", { signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(
            payload?.error || "Could not load remembered preferences.",
          );
        }
        const items = Array.isArray(payload?.personalMemory)
          ? (payload.personalMemory as PersonalMemoryItem[])
          : [];
        setMemoryItems(items);
      })
      .catch((cause) => {
        if (cause?.name !== "AbortError") {
          setMemoryError(
            cause instanceof Error
              ? cause.message
              : "Could not load remembered preferences.",
          );
          setMemoryItems([]);
        }
      });
    return () => controller.abort();
  }, [initialMemory]);

  async function save(file: File | null) {
    if (saving) return;
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const content = file ? await squarePhoto(file) : null;
      const response = await hostFetch("/api/profile/photo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content }),
      });
      const data = await response.json();
      if (!response.ok) throw Error(data.error || "Could not save your photo.");
      setAvatarUrl(data.avatarUrl);
      dispatchEvent(new Event("omniseed:profile-updated"));
      setMessage(file ? "Profile photo saved." : "Profile photo removed.");
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not save your photo.",
      );
    } finally {
      setSaving(false);
      if (input.current) input.current.value = "";
    }
  }

  const allMemory = memoryItems ?? [];
  const technicalCount = allMemory.filter((item) => item?.technical).length;
  const visibleMemory = allMemory.filter(
    (item) => item?.path && (showTechnical || !item.technical),
  );

  return (
    <div className="profile-settings-stack">
      <section className="admin-panel" aria-labelledby="profile-heading">
        <h2 id="profile-heading">Profile</h2>
        <div className="profile-photo-row">
          <div className="profile-photo-preview">
            {avatarUrl ? (
              <img src={avatarUrl} alt="Your profile photo" />
            ) : (
              <span>W</span>
            )}
          </div>
          <div>
            <h3>Profile photo</h3>
            <p>
              Choose a PNG, JPEG or WebP image. Photos are cropped to a square.
            </p>
            <p>Your photo is saved with your local profile on this host.</p>
            <div className="profile-photo-actions" aria-busy={saving}>
              <input
                ref={input}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                aria-label="Choose profile photo"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void save(file);
                }}
              />
              <button
                className="workspace-button"
                disabled={saving}
                onClick={() => input.current?.click()}
              >
                {saving
                  ? "Saving..."
                  : avatarUrl
                    ? "Change photo"
                    : "Upload photo"}
              </button>
              {avatarUrl && (
                <button
                  className="workspace-button"
                  disabled={saving}
                  onClick={() => void save(null)}
                >
                  Remove photo
                </button>
              )}
            </div>
            <p role="status">{message}</p>
            {error && <p role="alert">{error}</p>}
          </div>
        </div>
      </section>

      <section
        className="admin-panel profile-memory-panel"
        aria-label="What your assistant remembers"
      >
        <details className="profile-memory-details">
          <summary className="profile-memory-summary">
            <div className="profile-memory-summary-title">
              <strong>What your assistant remembers</strong>
              <span className="profile-memory-pill">
                <Lock size={11} aria-hidden="true" />
                Private to you
              </span>
            </div>
            <span className="profile-memory-count">
              {memoryItems === null
                ? "Loading..."
                : `${visibleMemory.length} ${visibleMemory.length === 1 ? "note" : "notes"}`}
            </span>
          </summary>

          <div className="profile-memory-body">
            <div className="profile-memory-toolbar">
              <p className="profile-memory-privacy">
                Private notes and preferences saved only for your account.
                Admins and other employees cannot access them.
              </p>
              {technicalCount > 0 && (
                <label className="workspace-inline-toggle">
                  <input
                    type="checkbox"
                    checked={showTechnical}
                    onChange={(event) =>
                      setShowTechnical(event.target.checked)
                    }
                  />
                  <span>Show technical ({technicalCount})</span>
                </label>
              )}
            </div>

            {memoryError && <p role="alert">{memoryError}</p>}

            {memoryItems === null ? (
              <p className="profile-memory-empty">Loading remembered notes...</p>
            ) : visibleMemory.length === 0 ? (
              <p className="profile-memory-empty">
                Nothing saved yet. Tell your assistant any preferences you want
                it to remember for future conversations.
              </p>
            ) : (
              <div className="profile-memory-list">
                {visibleMemory.map((item) => (
                  <details
                    className="workspace-context-file profile-memory-item"
                    key={item.path}
                  >
                    <summary>{item.title || item.path}</summary>
                    {item.content ? (
                      <pre className="profile-memory-content">
                        {item.content}
                      </pre>
                    ) : (
                      <FileView path={item.path} />
                    )}
                  </details>
                ))}
              </div>
            )}
          </div>
        </details>
      </section>
    </div>
  );
}
