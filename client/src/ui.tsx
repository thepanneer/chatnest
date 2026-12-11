import { useEffect, useMemo, useRef, useState } from "react";
import { keyFingerprint, safetyNumber } from "@shared/crypto";
import type { UserSearchHit } from "@shared/types";
import { api } from "./api";
import { UserAvatar } from "./avatar-view";
import { CallProvider, useCall } from "./calls";
import { EMOJI } from "./emoji";
import { dayLabel, deliveryStatus, formatLastSeen, formatTime } from "./format";
import { LockIcon, NestMark } from "./mark";
import { ContactDialog, ProfileDialog } from "./profile";
import { OtpAuth } from "./otp-auth";
import { useChat, type Conv, type Msg } from "./store";

export function App() {
  const { state } = useChat();
  if (!globalThis.crypto?.subtle) {
    return (
      <main className="gate">
        <NestMark size={56} />
        <h1>ChatNest needs a secure page</h1>
        <p>Open this app on localhost or HTTPS so your browser can encrypt messages.</p>
      </main>
    );
  }
  if (state.booting) {
    return (
      <main className="gate" data-testid="boot">
        <NestMark size={56} />
        <p>Opening the nest…</p>
      </main>
    );
  }
  if (!state.me) return <AuthScreen />;
  if (state.keyStatus !== "ready") return <KeyGate />;
  return <Shell />;
}

function AuthScreen() {
  const { state, store } = useChat();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [otp, setOtp] = useState(false);
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setLocalError(null);
    if (mode === "register") {
      if (password !== confirm) {
        setLocalError("Those passwords don't match.");
        return;
      }
      await store.register({ username, displayName, password });
      return;
    }
    await store.login({ username, password });
  }

  const error = localError || state.authError;

  return (
    <main className="auth" data-testid="auth-screen">
      <section className="brand">
        <div className="brand-top">
          <NestMark size={52} />
          <p className="wordmark">ChatNest</p>
        </div>
        <div>
          <h1>Private conversations, kept close.</h1>
          <p className="lede">
            A messenger that encrypts on your device. The server only relays ciphertext — it can't read what you send.
          </p>
          <ul className="brand-points">
            <li>One-to-one and group chats</li>
            <li>Typing, receipts, and last seen</li>
            <li>Photos, emoji, and search</li>
            <li>Safety numbers you can compare</li>
          </ul>
        </div>
        <div className="brand-demo" data-testid="brand-demo" aria-hidden="true">
          <div className="demo-bubble in">The trail notes stay between us.</div>
          <div className="demo-bubble out">I'll bring the map.</div>
        </div>
      </section>
      <section className="auth-panel">
        <div className="auth-toolbar">
          <button type="button" className="icon-button" data-testid="theme-toggle" onClick={() => store.toggleTheme()} aria-label="Toggle color theme">
            {state.theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
        {otp ? (
          <OtpAuth onUsePassword={() => { setOtp(false); store.clearAuth(); }} />
        ) : (
        <form className="auth-card" onSubmit={submit}>
          <h2>{mode === "login" ? "Welcome back" : "Create your nest"}</h2>
          <p className="muted">
            {mode === "login"
              ? "Log in with the username you chose. Your encryption key stays in this browser."
              : "Pick a username people can search. Your private key is generated here and never uploaded."}
          </p>
          {mode === "register" && (
            <label>
              Display name
              <input
                data-testid="register-display"
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                autoComplete="nickname"
                maxLength={40}
                required
              />
            </label>
          )}
          <label>
            Username
            <input
              data-testid={mode === "login" ? "login-username" : "register-username"}
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              minLength={3}
              maxLength={20}
              required
            />
          </label>
          <label>
            Password
            <input
              data-testid={mode === "login" ? "login-password" : "register-password"}
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              minLength={8}
              maxLength={72}
              required
            />
          </label>
          {mode === "register" && (
            <label>
              Confirm password
              <input
                data-testid="register-confirm"
                type="password"
                value={confirm}
                onChange={(event) => setConfirm(event.target.value)}
                autoComplete="new-password"
                minLength={8}
                maxLength={72}
                required
              />
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <button className="btn-primary" type="submit" data-testid={mode === "login" ? "login-submit" : "register-submit"} disabled={state.busy}>
            {state.busy ? "Please wait…" : mode === "login" ? "Log in" : "Create account"}
          </button>
          <button
            type="button"
            className="text-button"
            data-testid="auth-switch"
            onClick={() => {
              setMode(mode === "login" ? "register" : "login");
              setLocalError(null);
            }}
          >
            {mode === "login" ? "New here? Create a nest" : "Already have a nest? Log in"}
          </button>
          <button type="button" className="text-button" data-testid="otp-open" onClick={() => setOtp(true)}>
            Use phone or email
          </button>
        </form>
        )}
      </section>
    </main>
  );
}

function KeyGate() {
  const { state, store } = useChat();
  const missing = state.keyStatus === "missing";
  return (
    <main className="gate" data-testid={missing ? "key-missing" : "key-mismatch"}>
      <NestMark size={56} />
      <h1>{missing ? "This browser doesn't have your key" : "This browser's key doesn't match"}</h1>
      <p>
        {missing
          ? "ChatNest can't read your encrypted history without the private key that was created on the device you signed up with. You can create a new key here. Older messages will stay unreadable, and your contacts should compare safety numbers again."
          : "The encryption key stored in this browser is different from the key published for your account. Publishing this browser's key lets you send new messages. Compare safety numbers with your contacts — a change can also mean someone swapped the key."}
      </p>
      <div className="row-actions">
        {missing ? (
          <button type="button" className="btn-primary" data-testid="generate-key" disabled={state.busy} onClick={() => store.generateNewKey()}>
            Create a new key
          </button>
        ) : (
          <button type="button" className="btn-primary" data-testid="publish-key" disabled={state.busy} onClick={() => store.publishLocalKey()}>
            Use this browser's key
          </button>
        )}
        <button type="button" className="btn-ghost" onClick={() => store.logout()}>
          Log out
        </button>
      </div>
    </main>
  );
}

function Shell() {
  const { state, store } = useChat();
  return (
    <CallProvider>
      <div className="shell" data-testid="app-ready" data-pane={state.mobilePane} data-connected={state.connected ? "true" : "false"} data-theme={state.theme}>
        <Sidebar />
        <Thread />
        {state.notice && (
          <div className="toast" role="status" data-testid="notice">
            <span>{state.notice}</span>
            <button type="button" onClick={() => store.dismissNotice()} aria-label="Dismiss notice">
              Close
            </button>
          </div>
        )}
      </div>
    </CallProvider>
  );
}

function Sidebar() {
  const { state, store } = useChat();
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<UserSearchHit[]>([]);
  const [groupOpen, setGroupOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const me = state.me!;

  useEffect(() => {
    const handle = window.setTimeout(() => {
      const cleaned = query.toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (cleaned.length < 2) {
        setPeople([]);
        return;
      }
      void api<{ users: UserSearchHit[] }>(`/api/users/search?q=${encodeURIComponent(cleaned)}`)
        .then((result) => {
          store.rememberAvatars(result.users);
          setPeople(result.users);
        })
        .catch(() => setPeople([]));
    }, 180);
    return () => window.clearTimeout(handle);
  }, [query, store]);

  const chats = state.conversations.filter((conv) => {
    if (!query.trim()) return true;
    return chatTitle(conv, me.id).toLowerCase().includes(query.trim().toLowerCase());
  });

  return (
    <aside className="pane list-pane">
      <header className="list-header">
        <div className="brand-inline">
          <NestMark size={36} />
          <div>
            <strong className="wordmark small">ChatNest</strong>
            <p className="muted tiny">{me.displayName}</p>
          </div>
        </div>
        <div className="header-actions">
          <button type="button" className="icon-button profile-button" data-testid="profile-button" onClick={() => setProfileOpen(true)} aria-label="Profile">
            <UserAvatar userId={me.id} name={me.displayName} avatarUpdatedAt={state.avatarRev[me.id] ?? null} size={28} />
          </button>
          <button type="button" className="icon-button" data-testid="theme-toggle" onClick={() => store.toggleTheme()} aria-label="Toggle color theme">
            {state.theme === "dark" ? "Light" : "Dark"}
          </button>
          <button type="button" className="icon-button" data-testid="logout" onClick={() => store.logout()}>
            Log out
          </button>
        </div>
      </header>
      <div className="search-wrap">
        <input
          data-testid="user-search"
          placeholder="Search chats or usernames"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search chats or usernames"
        />
      </div>
      <div className="new-actions">
        <button type="button" className="btn-ghost" data-testid="new-chat" onClick={() => document.querySelector<HTMLInputElement>("[data-testid=user-search]")?.focus()}>
          New chat
        </button>
        <button type="button" className="btn-ghost" data-testid="new-group" onClick={() => setGroupOpen(true)}>
          New group
        </button>
      </div>
      {!state.connected && <p className="connection">Reconnecting…</p>}
      <div className="chat-list" data-testid="chat-list">
        {people.length > 0 && <p className="section-label">People</p>}
        {people.map((person) => (
          <button
            key={person.id}
            type="button"
            className="person-row"
            data-testid="user-result"
            data-username={person.username}
            onClick={() => {
              setQuery("");
              setPeople([]);
              void store.startDirect(person.username);
            }}
          >
            <UserAvatar userId={person.id} name={person.displayName} avatarUpdatedAt={person.avatarUpdatedAt} />
            <span>
              <strong>{person.displayName}</strong>
              <small>@{person.username}</small>
            </span>
          </button>
        ))}
        {chats.length === 0 && people.length === 0 && (
          <p className="empty-copy">No chats yet. Search a username to start one. Messages are encrypted on this device.</p>
        )}
        {chats.map((conv) => {
          const title = chatTitle(conv, me.id);
          const typing = (state.typing[conv.id] || []).filter((item) => item.until > Date.now());
          const active = state.activeId === conv.id;
          return (
            <button
              key={conv.id}
              type="button"
              className={active ? "chat-row active" : "chat-row"}
              data-testid="chat-row"
              data-name={title}
              aria-current={active ? "true" : undefined}
              onClick={() => void store.openConversation(conv.id)}
            >
              <UserAvatar
                userId={conv.type === "direct" ? peerOf(conv, me.id)?.id : null}
                name={title}
                avatarUpdatedAt={conv.type === "direct" ? peerOf(conv, me.id)?.avatarUpdatedAt : null}
                online={conv.type === "direct" ? peerOf(conv, me.id)?.online : false}
              />
              <span className="chat-copy">
                <span className="chat-top">
                  <strong>{title}</strong>
                  <time>{conv.lastMessage ? formatTime(conv.lastMessage.createdAt) : ""}</time>
                </span>
                <span className="chat-bottom">
                  {typing.length > 0 ? (
                    <em data-testid="row-typing">typing…</em>
                  ) : (
                    <span className="preview">{conv.preview || "No messages yet"}</span>
                  )}
                  {conv.unread > 0 && (
                    <span className="unread" data-testid="unread">
                      {conv.unread}
                    </span>
                  )}
                </span>
              </span>
            </button>
          );
        })}
      </div>
      {groupOpen && <GroupDialog onClose={() => setGroupOpen(false)} />}
      {profileOpen && <ProfileDialog onClose={() => setProfileOpen(false)} />}
    </aside>
  );
}

function Thread() {
  const { state, store } = useChat();
  const { startCall, phase } = useCall();
  const me = state.me!;
  const conv = state.conversations.find((item) => item.id === state.activeId) || null;
  const bottomRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [safetyOpen, setSafetyOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const stickRef = useRef(true);

  const messages = conv ? state.messages[conv.id] || [] : [];
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return messages;
    return messages.filter((message) => {
      const haystack = `${message.text} ${message.caption} ${message.fileName || ""}`.toLowerCase();
      return haystack.includes(query);
    });
  }, [messages, search]);

  useEffect(() => {
    if (!stickRef.current) return;
    bottomRef.current?.scrollIntoView({ block: "end" });
  }, [conv?.id, visible.length, state.loadingMessages]);

  useEffect(() => {
    setSearch("");
    setSearchOpen(false);
    setSafetyOpen(false);
    setContactOpen(false);
    setInfoOpen(false);
    stickRef.current = true;
  }, [conv?.id]);

  const typingNames = (conv ? state.typing[conv.id] || [] : [])
    .filter((item) => item.until > Date.now())
    .map((item) => conv?.members.find((member) => member.id === item.userId)?.displayName || "Someone");

  return (
    <section className="pane thread-pane" data-testid="conversation">
      {!conv ? (
        <div className="empty-thread" data-testid="empty-state">
          <NestMark size={64} />
          <h2>Pick a chat</h2>
          <p>Or search for someone by username. Messages never leave your devices in the clear.</p>
        </div>
      ) : (
        <>
          <header className="thread-header">
            <button type="button" className="back" data-testid="back" onClick={() => store.showList()}>
              Chats
            </button>
            <button
              type="button"
              className="who"
              data-testid={conv.type === "direct" ? "open-contact" : "open-group"}
              onClick={() => (conv.type === "group" ? setInfoOpen(true) : setContactOpen(true))}
            >
              <UserAvatar
                userId={conv.type === "direct" ? peerOf(conv, me.id)?.id : null}
                name={chatTitle(conv, me.id)}
                avatarUpdatedAt={conv.type === "direct" ? peerOf(conv, me.id)?.avatarUpdatedAt : null}
                online={conv.type === "direct" ? peerOf(conv, me.id)?.online : false}
                size={40}
              />
              <span>
                <strong>{chatTitle(conv, me.id)}</strong>
                <small data-testid={typingNames.length ? "typing-indicator" : "presence-status"}>
                  {statusLine(conv, me.id, typingNames)}
                </small>
              </span>
            </button>
            <div className="header-actions">
              {conv.type === "direct" && (
                <button
                  type="button"
                  className="icon-button"
                  data-testid="call-button"
                  aria-label="Voice call"
                  disabled={phase !== "idle"}
                  onClick={() => startCall(conv.id)}
                >
                  Call
                </button>
              )}
              {conv.type === "group" && (
                <button type="button" className="icon-button" data-testid="group-info-button" onClick={() => setInfoOpen(true)}>
                  People
                </button>
              )}
              <button
                type="button"
                className="icon-button"
                data-testid="chat-search-toggle"
                aria-label="Search in chat"
                onClick={() => setSearchOpen((open) => !open)}
              >
                Search
              </button>
            </div>
          </header>
          {searchOpen && (
            <div className="chat-search">
              <input
                data-testid="chat-search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search this chat"
                aria-label="Search this chat"
                autoFocus
              />
              <span className="muted tiny">{search.trim() ? `${visible.length} found` : "Loaded messages only"}</span>
            </div>
          )}
          <button type="button" className="lock-banner" data-testid="encryption-banner" onClick={() => setSafetyOpen(true)}>
            <LockIcon />
            <span>End-to-end encrypted. ChatNest's servers store only ciphertext. Verify safety number.</span>
          </button>
          <div
            className="thread"
            ref={scrollerRef}
            onScroll={() => {
              const el = scrollerRef.current;
              if (!el) return;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
            }}
          >
            {state.hasMore[conv.id] && (
              <button type="button" className="text-button" data-testid="load-older" onClick={() => void store.loadOlder()}>
                Load older messages
              </button>
            )}
            {state.loadingMessages && messages.length === 0 && <p className="muted center">Decrypting…</p>}
            {visible.map((message, index) => {
              const previous = visible[index - 1];
              const showDay = !previous || dayLabel(previous.createdAt) !== dayLabel(message.createdAt);
              if (message.type === "call") {
                return (
                  <div key={message.id}>
                    {showDay && <div className="day-chip">{dayLabel(message.createdAt)}</div>}
                    <p className="call-log" data-testid="call-log">
                      {message.text}
                    </p>
                  </div>
                );
              }
              return (
                <div key={message.id}>
                  {showDay && <div className="day-chip">{dayLabel(message.createdAt)}</div>}
                  <MessageBubble message={message} conv={conv} mine={message.senderId === me.id} query={search.trim()} />
                </div>
              );
            })}
            <div ref={bottomRef} />
          </div>
          <Composer />
          {contactOpen && conv.type === "direct" && <ContactDialog conv={conv} onClose={() => setContactOpen(false)} />}
          {safetyOpen && <SafetyDialog conv={conv} onClose={() => setSafetyOpen(false)} />}
          {infoOpen && conv.type === "group" && (
            <GroupInfoDialog
              conv={conv}
              onClose={() => setInfoOpen(false)}
              onVerify={() => {
                setInfoOpen(false);
                setSafetyOpen(true);
              }}
            />
          )}
        </>
      )}
    </section>
  );
}

function MessageBubble({ message, conv, mine, query }: { message: Msg; conv: Conv; mine: boolean; query: string }) {
  const { state, store } = useChat();
  const sender = conv.members.find((member) => member.id === message.senderId);
  const status = mine ? deliveryStatus(message, state.me!.id, conv.members.map((member) => member.id)) : "incoming";
  return (
    <article className={mine ? "msg out" : "msg in"} data-testid="message" data-outgoing={mine ? "true" : "false"} data-status={status}>
      {!mine && conv.type === "group" && (
        <UserAvatar userId={sender?.id} name={sender?.displayName || "Member"} avatarUpdatedAt={sender?.avatarUpdatedAt ?? null} size={28} />
      )}
      <div className={message.failedDecrypt ? "bubble failed" : "bubble"}>
        {!mine && conv.type === "group" && <p className="sender">{sender?.displayName || "Member"}</p>}
        {message.type === "image" && message.imageUrl && (
          <a href={message.imageUrl} target="_blank" rel="noreferrer">
            <img data-testid="message-image" src={message.imageUrl} alt={message.fileName || "Shared image"} />
          </a>
        )}
        {message.type === "image" && message.caption && <p className="bubble-text"><Highlight text={message.caption} query={query} /></p>}
        {message.type !== "image" && (
          <p className="bubble-text">
            <Highlight text={message.text} query={query} />
          </p>
        )}
        <p className="meta">
          <time dateTime={new Date(message.createdAt).toISOString()}>{formatTime(message.createdAt)}</time>
          {mine && <Ticks status={status} />}
          {message.failed && (
            <button type="button" className="text-button tiny-button" onClick={() => store.retryMessage(message.id)}>
              Retry
            </button>
          )}
        </p>
      </div>
    </article>
  );
}

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let index = 0;
  while (index < text.length) {
    const at = lower.indexOf(needle, index);
    if (at < 0) {
      parts.push(text.slice(index));
      break;
    }
    if (at > index) parts.push(text.slice(index, at));
    parts.push(<mark key={at}>{text.slice(at, at + query.length)}</mark>);
    index = at + query.length;
  }
  return <>{parts}</>;
}

function Ticks({ status }: { status: string }) {
  if (status === "pending") {
    return (
      <span className="tick" data-testid="tick" data-status="pending" title="Sending" aria-label="Sending">
        …
      </span>
    );
  }
  if (status === "failed") {
    return (
      <span className="tick failed" data-testid="tick" data-status="failed" title="Not sent" aria-label="Not sent">
        !
      </span>
    );
  }
  const read = status === "read";
  const delivered = status === "delivered" || read;
  const label = read ? "Read" : delivered ? "Delivered" : "Sent";
  return (
    <span className={read ? "tick read" : "tick"} data-testid="tick" data-status={status} title={label} aria-label={label}>
      <svg viewBox="0 0 18 12" width="18" height="12" aria-hidden="true">
        <path d="M1 6.5 L4.2 10 L11 1.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        {delivered && (
          <path d="M6 6.5 L9.2 10 L16 1.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        )}
      </svg>
    </span>
  );
}

function Composer() {
  const { store } = useChat();
  const [text, setText] = useState("");
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [pending, setPending] = useState<{ url: string; bytes: Uint8Array; name: string } | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => {
    if (pending) URL.revokeObjectURL(pending.url);
  }, [pending]);

  function send() {
    if (pending) {
      store.sendImage(pending.bytes, pending.name, text);
      URL.revokeObjectURL(pending.url);
      setPending(null);
      setText("");
      store.setTyping(false);
      return;
    }
    if (!text.trim()) return;
    store.sendText(text);
    setText("");
    store.setTyping(false);
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: file.type || "application/octet-stream" }));
    setPending((current) => {
      if (current) URL.revokeObjectURL(current.url);
      return { url, bytes, name: file.name };
    });
  }

  function insertEmoji(emoji: string) {
    const field = inputRef.current;
    if (!field) {
      setText((value) => value + emoji);
      return;
    }
    const start = field.selectionStart ?? text.length;
    const end = field.selectionEnd ?? text.length;
    const next = text.slice(0, start) + emoji + text.slice(end);
    setText(next);
    store.setTyping(next.trim().length > 0);
    requestAnimationFrame(() => {
      field.focus();
      const cursor = start + emoji.length;
      field.setSelectionRange(cursor, cursor);
    });
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {pending && (
        <div className="image-preview" data-testid="image-preview">
          <img src={pending.url} alt="" />
          <button
            type="button"
            data-testid="image-cancel"
            onClick={() => {
              URL.revokeObjectURL(pending.url);
              setPending(null);
            }}
          >
            Remove
          </button>
        </div>
      )}
      <div className="composer-row">
        <button type="button" className="icon-button" data-testid="emoji-button" aria-label="Insert emoji" onClick={() => setEmojiOpen((open) => !open)}>
          Emoji
        </button>
        <button type="button" className="icon-button" aria-label="Attach image" onClick={() => fileRef.current?.click()}>
          Photo
        </button>
        <input
          ref={fileRef}
          data-testid="image-input"
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          hidden
          onChange={(event) => {
            void onFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <textarea
          ref={inputRef}
          data-testid="message-input"
          rows={1}
          placeholder={pending ? "Add a caption" : "Message"}
          value={text}
          aria-label="Message"
          onChange={(event) => {
            setText(event.target.value);
            store.setTyping(event.target.value.trim().length > 0);
          }}
          onBlur={() => store.setTyping(false)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              send();
            }
          }}
        />
        <button className="send" type="submit" data-testid="send-button" aria-label="Send" disabled={!text.trim() && !pending}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M4 12 L20 4 L14 20 L11 13 Z" fill="currentColor" />
          </svg>
        </button>
      </div>
      {emojiOpen && (
        <div className="emoji-picker" data-testid="emoji-picker">
          {EMOJI.map((group) => (
            <div key={group.label}>
              <p>{group.label}</p>
              <div className="emoji-grid">
                {group.items.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    data-testid="emoji-item"
                    data-emoji={emoji}
                    onClick={() => {
                      insertEmoji(emoji);
                      setEmojiOpen(false);
                    }}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </form>
  );
}

function SafetyDialog({ conv, onClose }: { conv: Conv; onClose: () => void }) {
  const { state } = useChat();
  const me = state.me!;
  const [number, setNumber] = useState("");
  const [prints, setPrints] = useState<{ id: string; name: string; username: string; fingerprint: string }[]>([]);
  useEscape(onClose);
  useEffect(() => {
    let cancel = false;
    void (async () => {
      const peer = peerOf(conv, me.id);
      if (conv.type === "direct" && peer?.publicKey) {
        const value = await safetyNumber(me.publicKey, peer.publicKey);
        if (!cancel) setNumber(value);
      }
      const rows = await Promise.all(
        conv.members.map(async (member) => ({
          id: member.id,
          name: member.id === me.id ? `${member.displayName} (you)` : member.displayName,
          username: member.username,
          fingerprint: member.publicKey ? await keyFingerprint(member.id === me.id ? me.publicKey : member.publicKey) : "No key",
        })),
      );
      if (!cancel) setPrints(rows);
    })();
    return () => {
      cancel = true;
    };
  }, [conv, me.id, me.publicKey]);

  const groups = number.split(" ");
  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="safety-title"
        data-testid="safety-modal"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="modal-head">
          <LockIcon />
          <h2 id="safety-title">{conv.type === "direct" ? "Safety number" : "Encryption keys"}</h2>
          <button type="button" data-testid="close-modal" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>
        {conv.type === "direct" ? (
          <>
            <p>
              Compare this number with {peerOf(conv, me.id)?.displayName || "your contact"} on a call or in person. If the
              numbers differ, someone may be intercepting this chat.
            </p>
            <div className="safety-grid" data-testid="safety-number">
              {groups.map((group, index) => (
                <span key={`${group}-${index}`}>{group}</span>
              ))}
            </div>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => void navigator.clipboard?.writeText(number)}
            >
              Copy safety number
            </button>
          </>
        ) : (
          <p>
            Each group message uses a fresh key, wrapped separately for every member. Compare these fingerprints out of
            band. A new member can't read messages sent before they joined.
          </p>
        )}
        <ul className="fingerprints">
          {prints.map((row) => (
            <li key={row.id}>
              <strong>
                {row.name} <span>@{row.username}</span>
              </strong>
              <code>{row.fingerprint}</code>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function GroupDialog({ onClose }: { onClose: () => void }) {
  const { store } = useChat();
  const [name, setName] = useState("");
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<UserSearchHit[]>([]);
  const [picked, setPicked] = useState<UserSearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEscape(onClose);
  useEffect(() => {
    const handle = window.setTimeout(() => {
      const cleaned = query.toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (cleaned.length < 2) {
        setPeople([]);
        return;
      }
      void api<{ users: UserSearchHit[] }>(`/api/users/search?q=${encodeURIComponent(cleaned)}`)
        .then((result) => {
          store.rememberAvatars(result.users);
          setPeople(result.users);
        })
        .catch(() => setPeople([]));
    }, 180);
    return () => window.clearTimeout(handle);
  }, [query, store]);

  async function create() {
    setError(null);
    if (!name.trim() || picked.length === 0) {
      setError("Name the group and add at least one person.");
      return;
    }
    setBusy(true);
    try {
      await store.createGroup(name.trim(), picked.map((person) => person.username));
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the group");
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="group-title" data-testid="group-dialog" onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-head">
          <h2 id="group-title">New group</h2>
          <button type="button" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>
        <label>
          Group name
          <input data-testid="group-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={40} />
        </label>
        <label>
          Add people
          <input data-testid="group-search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search by username" />
        </label>
        <div className="chips">
          {picked.map((person) => (
            <button key={person.id} type="button" onClick={() => setPicked(picked.filter((item) => item.id !== person.id))}>
              {person.displayName} ×
            </button>
          ))}
        </div>
        <div className="pick-list">
          {people.map((person) => {
            const selected = picked.some((item) => item.id === person.id);
            return (
              <button
                key={person.id}
                type="button"
                data-testid="group-member-toggle"
                data-username={person.username}
                onClick={() =>
                  setPicked(selected ? picked.filter((item) => item.id !== person.id) : [...picked, person])
                }
              >
                <UserAvatar userId={person.id} name={person.displayName} avatarUpdatedAt={person.avatarUpdatedAt} size={22} />
                {selected ? "Added" : "Add"} {person.displayName} @{person.username}
              </button>
            );
          })}
        </div>
        {error && <p className="form-error">{error}</p>}
        <button type="button" className="btn-primary" data-testid="group-create" disabled={busy} onClick={() => void create()}>
          {busy ? "Creating…" : "Create group"}
        </button>
      </div>
    </div>
  );
}

function GroupInfoDialog({ conv, onClose, onVerify }: { conv: Conv; onClose: () => void; onVerify: () => void }) {
  const { state, store } = useChat();
  const [query, setQuery] = useState("");
  const [people, setPeople] = useState<UserSearchHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const me = state.me!;
  const admin = conv.members.find((member) => member.id === me.id)?.role === "admin";
  useEscape(onClose);
  useEffect(() => {
    const handle = window.setTimeout(() => {
      const cleaned = query.toLowerCase().replace(/[^a-z0-9_]/g, "");
      if (cleaned.length < 2) {
        setPeople([]);
        return;
      }
      void api<{ users: UserSearchHit[] }>(`/api/users/search?q=${encodeURIComponent(cleaned)}`)
        .then((result) => {
          store.rememberAvatars(result.users);
          setPeople(result.users.filter((person) => !conv.members.some((member) => member.id === person.id)));
        })
        .catch(() => setPeople([]));
    }, 180);
    return () => window.clearTimeout(handle);
  }, [query, conv.members]);

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="info-title" data-testid="group-info" onMouseDown={(event) => event.stopPropagation()}>
        <header className="modal-head">
          <h2 id="info-title">{conv.name}</h2>
          <button type="button" onClick={onClose} aria-label="Close">
            Close
          </button>
        </header>
        <ul className="member-list">
          {conv.members.map((member) => (
            <li key={member.id}>
              <UserAvatar userId={member.id} name={member.displayName} avatarUpdatedAt={member.avatarUpdatedAt} online={member.online} size={36} />
              <span>
                <strong>{member.displayName}</strong>
                <small>
                  @{member.username}
                  {member.role === "admin" ? " · admin" : ""}
                  {member.online ? " · online" : ""}
                </small>
              </span>
            </li>
          ))}
        </ul>
        {admin && (
          <>
            <label>
              Add someone
              <input data-testid="add-member-input" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Username" />
            </label>
            <div className="pick-list">
              {people.map((person) => (
                <button
                  key={person.id}
                  type="button"
                  data-testid="add-member-result"
                  data-username={person.username}
                  onClick={() => {
                    void store
                      .addMember(conv.id, person.username)
                      .then(() => {
                        setQuery("");
                        setPeople([]);
                      })
                      .catch((err: Error) => setError(err.message));
                  }}
                >
                  <UserAvatar userId={person.id} name={person.displayName} avatarUpdatedAt={person.avatarUpdatedAt} size={22} />
                  Add {person.displayName}
                </button>
              ))}
            </div>
          </>
        )}
        {error && <p className="form-error">{error}</p>}
        <button type="button" className="btn-ghost" onClick={onVerify}>
          Verify keys
        </button>
      </div>
    </div>
  );
}

function useEscape(onClose: () => void) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
}

function chatTitle(conv: Conv, myId: string): string {
  if (conv.type === "group") return conv.name || "Group";
  return peerOf(conv, myId)?.displayName || "Chat";
}

function peerOf(conv: Conv, myId: string) {
  return conv.members.find((member) => member.id !== myId) || null;
}

function statusLine(conv: Conv, myId: string, typingNames: string[]): string {
  if (typingNames.length === 1) return `${typingNames[0]} is typing`;
  if (typingNames.length > 1) return `${typingNames.slice(0, 2).join(" and ")} are typing`;
  if (conv.type === "group") {
    const names = conv.members.filter((member) => member.id !== myId).map((member) => member.displayName);
    return names.join(", ") || `${conv.members.length} members`;
  }
  const other = peerOf(conv, myId);
  if (!other) return "";
  return formatLastSeen(other.lastSeen, other.online);
}
