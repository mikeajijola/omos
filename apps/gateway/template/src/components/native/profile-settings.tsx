import { useRef, useState } from "react";
import { hostFetch } from "../../bridge/client";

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
}: {
  avatarUrl: string | null;
}) {
  const [avatarUrl, setAvatarUrl] = useState(initialPhoto);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);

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

  return (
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
              {saving ? "Saving…" : avatarUrl ? "Change photo" : "Upload photo"}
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
  );
}
