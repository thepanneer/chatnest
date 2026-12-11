import { useEffect, useState } from "react";
import { colorFor, initials } from "./format";
import { useChat } from "./store";

export function UserAvatar({
  userId,
  name,
  avatarUpdatedAt = null,
  online = false,
  size = 46,
}: {
  userId?: string | null;
  name: string;
  avatarUpdatedAt?: number | null;
  online?: boolean;
  size?: number;
}) {
  const { state } = useChat();
  const known = userId && Object.prototype.hasOwnProperty.call(state.avatarRev, userId) ? state.avatarRev[userId] : undefined;
  const rev = known !== undefined ? known : avatarUpdatedAt;
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [userId, rev]);
  const show = Boolean(userId && rev && !broken);
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, fontSize: Math.max(12, Math.round(size * 0.36)), background: colorFor(name) }}
      data-online={online ? "true" : "false"}
      data-testid="user-avatar"
      data-user={userId || ""}
      data-name={name}
    >
      {show ? (
        <img src={`/api/users/${userId}/avatar?v=${rev}`} alt="" onError={() => setBroken(true)} />
      ) : (
        initials(name)
      )}
      {online && <i className="presence-dot" />}
    </span>
  );
}
