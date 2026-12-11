import { useEffect, useState } from "react";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { safetyNumber } from "@shared/crypto";
import { renderSquareAvatar } from "./avatar";
import { OtpLink } from "./otp-auth";
import { useChat, type Conv } from "./store";
import { UserAvatar } from "./avatar-view";

function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

export function ProfileDialog({ onClose }: { onClose: () => void }) {
  const { state, store } = useChat();
  const me = state.me!;
  const [preview, setPreview] = useState<string | null>(null);
  const [pending, setPending] = useState<{ bytes: Uint8Array; mime: "image/webp" | "image/jpeg" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<"phone" | "email" | null>(null);
  const rev = state.avatarRev[me.id];
  useEscape(onClose);

  useEffect(() => {
    return () => {
      if (preview) URL.revokeObjectURL(preview);
    };
  }, [preview]);

  async function onFile(file: File | undefined) {
    setError(null);
    if (!file) return;
    try {
      const rendered = await renderSquareAvatar(file);
      setPending(rendered);
      setPreview((current) => {
        if (current) URL.revokeObjectURL(current);
        const copy = new Uint8Array(rendered.bytes.byteLength);
        copy.set(rendered.bytes);
        return URL.createObjectURL(new Blob([copy.buffer], { type: rendered.mime }));
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't read that image");
    }
  }

  async function save() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      await store.setAvatar(pending.bytes, pending.mime);
      setPending(null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save that photo");
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await store.clearAvatar();
      setPending(null);
      setPreview((current) => {
        if (current) URL.revokeObjectURL(current);
        return null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't remove that photo");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-title"
        data-testid="profile-dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="profile-title">Profile</h2>
          <button type="button" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>
        <div className="profile-photo">
          {preview ? (
            <img src={preview} alt="" width={160} height={160} data-testid="avatar-preview" />
          ) : (
            <UserAvatar userId={me.id} name={me.displayName} avatarUpdatedAt={rev ?? null} size={160} />
          )}
        </div>
        <p className="muted center">
          {me.displayName} <span>@{me.username}</span>
        </p>
        <div className="contact-lines">
          <p data-testid="profile-phone">{me.phone ? parsePhoneNumberFromString(me.phone)?.formatInternational() || me.phone : "No phone number"}</p>
          <button type="button" className="text-button" data-testid="profile-phone-add" onClick={() => setLink(link === "phone" ? null : "phone")}>
            {me.phone ? "Change phone" : "Add phone"}
          </button>
          <p data-testid="profile-email">{me.email || "No email"}</p>
          <button type="button" className="text-button" data-testid="profile-email-add" onClick={() => setLink(link === "email" ? null : "email")}>
            {me.email ? "Change email" : "Add email"}
          </button>
        </div>
        {link && <OtpLink channel={link} onDone={() => setLink(null)} />}
        <p className="muted tiny center">Photos are cropped to a square and saved at 256×256.</p>
        <label className="btn-ghost file-label">
          Choose photo
          <input
            data-testid="avatar-file"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/*"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              void onFile(file);
            }}
          />
        </label>
        {error && <p className="form-error">{error}</p>}
        <div className="row-actions">
          <button type="button" className="btn-primary" data-testid="avatar-save" disabled={!pending || busy} onClick={() => void save()}>
            {busy ? "Saving…" : "Save photo"}
          </button>
          <button type="button" className="btn-ghost" data-testid="avatar-remove" disabled={busy || !rev} onClick={() => void remove()}>
            Remove
          </button>
        </div>
      </div>
    </div>
  );
}

export function ContactDialog({ conv, onClose }: { conv: Conv; onClose: () => void }) {
  const { state } = useChat();
  const me = state.me!;
  const peer = conv.members.find((member) => member.id !== me.id) || null;
  const [number, setNumber] = useState("");
  const [lightbox, setLightbox] = useState(false);
  useEscape(() => {
    if (lightbox) setLightbox(false);
    else onClose();
  });

  useEffect(() => {
    let cancel = false;
    if (!peer?.publicKey) return;
    void safetyNumber(me.publicKey, peer.publicKey).then((value) => {
      if (!cancel) setNumber(value);
    });
    return () => {
      cancel = true;
    };
  }, [me.publicKey, peer?.publicKey]);

  if (!peer) return null;
  const rev = peer.id in state.avatarRev ? state.avatarRev[peer.id] : peer.avatarUpdatedAt;
  const groups = number.split(" ").filter(Boolean);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal profile-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="contact-title"
        data-testid="contact-info"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <h2 id="contact-title">Contact</h2>
          <button type="button" data-testid="close-contact" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>
        <button
          type="button"
          className="avatar-button"
          data-testid="contact-avatar"
          disabled={!rev}
          onClick={() => {
            if (rev) setLightbox(true);
          }}
          aria-label={rev ? "View photo" : peer.displayName}
        >
          <UserAvatar userId={peer.id} name={peer.displayName} avatarUpdatedAt={peer.avatarUpdatedAt} size={160} />
        </button>
        <p className="contact-name">
          <strong>{peer.displayName}</strong>
          <span>@{peer.username}</span>
        </p>
        <p className="muted tiny">Safety number</p>
        <div className="safety-grid" data-testid="contact-safety">
          {groups.map((group, index) => (
            <span key={`${group}-${index}`}>{group}</span>
          ))}
        </div>
        <p className="muted tiny">Compare this number with {peer.displayName} on a call or in person.</p>
      </div>
      {lightbox && rev && (
        <div
          className="lightbox"
          data-testid="avatar-lightbox"
          onMouseDown={(event) => {
            event.stopPropagation();
            setLightbox(false);
          }}
        >
          <img src={`/api/users/${peer.id}/avatar?v=${rev}`} alt={peer.displayName} />
        </div>
      )}
    </div>
  );
}
