import { useEffect, useMemo, useRef, useState } from "react";
import { getCountries, getCountryCallingCode, type CountryCode } from "libphonenumber-js";
import { normalizeEmail, normalizePhone } from "@shared/contact";
import { ApiError } from "./api";
import { useChat } from "./store";

type Channel = "phone" | "email";
type Purpose = "signup" | "login" | "link";

const regions = new Intl.DisplayNames(["en"], { type: "region" });

function countries(): { iso: CountryCode; label: string }[] {
  return getCountries()
    .map((iso) => {
      try {
        const calling = getCountryCallingCode(iso);
        const name = regions.of(iso) || iso;
        return { iso, label: `+${calling} ${name}` };
      } catch {
        return null;
      }
    })
    .filter((item): item is { iso: CountryCode; label: string } => Boolean(item))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function OtpBoxes({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = Array.from({ length: 6 }, (_, index) => value[index] ?? "");

  function write(index: number, raw: string) {
    const numbers = raw.replace(/\D/g, "");
    if (!numbers) {
      const next = `${value.slice(0, index)}${value.slice(index + 1)}`;
      onChange(next);
      return;
    }
    const merged = `${value.slice(0, index)}${numbers}${value.slice(index + numbers.length)}`.replace(/\D/g, "").slice(0, 6);
    onChange(merged);
    const focusAt = Math.min(index + numbers.length, 5);
    refs.current[focusAt]?.focus();
  }

  return (
    <div className="otp-boxes" role="group" aria-label="6-digit code">
      {digits.map((digit, index) => (
        <input
          key={index}
          ref={(node) => {
            refs.current[index] = node;
          }}
          data-testid={`otp-digit-${index}`}
          inputMode="numeric"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={`Digit ${index + 1}`}
          maxLength={index === 0 ? 6 : 1}
          value={digit}
          onChange={(event) => write(index, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Backspace" && !digit && index > 0) refs.current[index - 1]?.focus();
          }}
          onPaste={(event) => {
            event.preventDefault();
            write(index, event.clipboardData.getData("text"));
          }}
        />
      ))}
    </div>
  );
}

function useCountdown(until: number) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (until <= Date.now()) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [until]);
  return Math.max(0, until - now);
}

export function OtpAuth({ onUsePassword }: { onUsePassword: () => void }) {
  const { state, store } = useChat();
  const options = useMemo(countries, []);
  const [channel, setChannel] = useState<Channel>("phone");
  const [purpose, setPurpose] = useState<Purpose>("login");
  const [country, setCountry] = useState<CountryCode>("US");
  const [national, setNational] = useState("");
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [step, setStep] = useState<"entry" | "code">("entry");
  const [code, setCode] = useState("");
  const [demo, setDemo] = useState(false);
  const [demoCode, setDemoCode] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [localError, setLocalError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const remaining = useCountdown(resendAt);
  const target = channel === "email" ? normalizeEmail(email) : normalizePhone(national, country);

  function resetCode() {
    setStep("entry");
    setCode("");
    setDemo(false);
    setDemoCode(null);
    setLocalError(null);
  }

  async function send() {
    setLocalError(null);
    if (!target) {
      setLocalError(channel === "email" ? "Enter a valid email address." : "Enter a valid phone number.");
      return;
    }
    if (purpose === "signup" && (!displayName.trim() || username.trim().length < 3)) {
      setLocalError("Add a display name and a username.");
      return;
    }
    setSending(true);
    try {
      const result = await store.sendOtp({ channel, target, purpose });
      setDemo(result.demo);
      setDemoCode(result.demoCode ?? null);
      setResendAt(Date.now() + result.retryAfterMs);
      setStep("code");
      setCode("");
    } catch (error) {
      setLocalError(error instanceof ApiError ? error.message : "Couldn't send a code.");
    } finally {
      setSending(false);
    }
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (!target || code.length !== 6) return;
    setLocalError(null);
    try {
      if (purpose === "signup") await store.registerWithOtp({ channel, target, code, username, displayName });
      else await store.loginWithOtp({ channel, target, code });
    } catch {
      setLocalError(null);
    }
  }

  const error = localError || state.authError;
  const seconds = Math.ceil(remaining / 1000);

  return (
    <form className="auth-card" onSubmit={verify} data-testid="otp-auth">
      <h2>{purpose === "signup" ? "Create your nest" : "Welcome back"}</h2>
      <p className="muted">{step === "entry" ? "Choose phone or email. We'll send a 6-digit code." : `Enter the code sent to ${channel === "email" ? email : target}.`}</p>
      {step === "entry" ? (
        <>
          <div className="channel-toggle" role="group" aria-label="Code channel">
            <button type="button" data-testid="otp-channel-phone" aria-pressed={channel === "phone"} onClick={() => { setChannel("phone"); setLocalError(null); }}>
              Phone
            </button>
            <button type="button" data-testid="otp-channel-email" aria-pressed={channel === "email"} onClick={() => { setChannel("email"); setLocalError(null); }}>
              Email
            </button>
          </div>
          <div className="channel-toggle" role="group" aria-label="Account action">
            <button type="button" data-testid="otp-purpose-login" aria-pressed={purpose === "login"} onClick={() => setPurpose("login")}>
              Log in
            </button>
            <button type="button" data-testid="otp-purpose-signup" aria-pressed={purpose === "signup"} onClick={() => setPurpose("signup")}>
              Create account
            </button>
          </div>
          {purpose === "signup" && (
            <>
              <label>
                Display name
                <input data-testid="otp-display" value={displayName} onChange={(event) => setDisplayName(event.target.value)} autoComplete="nickname" maxLength={40} required />
              </label>
              <label>
                Username
                <input data-testid="otp-username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} minLength={3} maxLength={20} required />
              </label>
            </>
          )}
          {channel === "phone" ? (
            <div className="phone-row">
              <label>
                Country
                <select data-testid="phone-country" value={country} onChange={(event) => setCountry(event.target.value as CountryCode)} aria-label="Country code">
                  {options.map((option) => (
                    <option key={option.iso} value={option.iso}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Phone number
                <input data-testid="phone-national" value={national} onChange={(event) => setNational(event.target.value)} inputMode="tel" autoComplete="tel" placeholder="415 555 0100" required />
              </label>
            </div>
          ) : (
            <label>
              Email
              <input data-testid="email-address" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" autoCapitalize="none" spellCheck={false} required />
            </label>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn-primary" type="button" data-testid="otp-send" disabled={sending} onClick={() => void send()}>
            {sending ? "Sending…" : "Send code"}
          </button>
        </>
      ) : (
        <>
          {demo && (
            <div className="demo-banner" data-testid="demo-banner" role="status">
              Demo mode: {channel === "phone" ? "SMS" : "email"} is not configured. Your code is <strong data-testid="demo-code">{demoCode}</strong>.
            </div>
          )}
          {purpose === "signup" && (
            <>
              <label>
                Display name
                <input data-testid="otp-display" value={displayName} onChange={(event) => setDisplayName(event.target.value)} maxLength={40} required />
              </label>
              <label>
                Username
                <input data-testid="otp-username" value={username} onChange={(event) => setUsername(event.target.value)} autoCapitalize="none" spellCheck={false} minLength={3} maxLength={20} required />
              </label>
            </>
          )}
          <OtpBoxes value={code} onChange={setCode} />
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="btn-primary" type="submit" data-testid="otp-verify" disabled={state.busy || code.length !== 6}>
            {state.busy ? "Please wait…" : purpose === "signup" ? "Create account" : "Log in"}
          </button>
          <div className="row-actions">
            <button type="button" className="text-button" data-testid="otp-resend" disabled={seconds > 0 || sending} onClick={() => void send()}>
              {seconds > 0 ? `Resend in 0:${String(seconds).padStart(2, "0")}` : "Resend code"}
            </button>
            <button type="button" className="text-button" data-testid="otp-change" onClick={resetCode}>
              {channel === "phone" ? "Change number" : "Change email"}
            </button>
          </div>
        </>
      )}
      <button type="button" className="text-button" data-testid="otp-use-password" onClick={onUsePassword}>
        Use username and password
      </button>
    </form>
  );
}

export function OtpLink({ channel, onDone }: { channel: Channel; onDone: () => void }) {
  const { store } = useChat();
  const options = useMemo(countries, []);
  const [country, setCountry] = useState<CountryCode>("US");
  const [national, setNational] = useState("");
  const [email, setEmail] = useState("");
  const [step, setStep] = useState<"entry" | "code">("entry");
  const [code, setCode] = useState("");
  const [demo, setDemo] = useState(false);
  const [demoCode, setDemoCode] = useState<string | null>(null);
  const [resendAt, setResendAt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remaining = useCountdown(resendAt);
  const target = channel === "email" ? normalizeEmail(email) : normalizePhone(national, country);
  const seconds = Math.ceil(remaining / 1000);

  async function send() {
    setError(null);
    if (!target) {
      setError(channel === "email" ? "Enter a valid email address." : "Enter a valid phone number.");
      return;
    }
    setBusy(true);
    try {
      const result = await store.sendOtp({ channel, target, purpose: "link" });
      if (result.alreadyVerified) {
        onDone();
        return;
      }
      setDemo(result.demo);
      setDemoCode(result.demoCode ?? null);
      setResendAt(Date.now() + result.retryAfterMs);
      setStep("code");
      setCode("");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't send a code.");
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (!target || code.length !== 6) return;
    setBusy(true);
    setError(null);
    try {
      await store.linkWithOtp({ channel, target, code });
      onDone();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Couldn't save that.");
      setBusy(false);
    }
  }

  return (
    <form className="link-otp" onSubmit={verify} data-testid={`link-${channel}`}>
      {step === "entry" ? (
        <>
          {channel === "phone" ? (
            <div className="phone-row">
              <label>
                Country
                <select data-testid="link-phone-country" value={country} onChange={(event) => setCountry(event.target.value as CountryCode)}>
                  {options.map((option) => (
                    <option key={option.iso} value={option.iso}>{option.label}</option>
                  ))}
                </select>
              </label>
              <label>
                Phone number
                <input data-testid="link-phone-national" value={national} onChange={(event) => setNational(event.target.value)} inputMode="tel" autoComplete="tel" />
              </label>
            </div>
          ) : (
            <label>
              Email
              <input data-testid="link-email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" />
            </label>
          )}
          <button type="button" className="btn-primary" data-testid={`link-${channel}-send`} disabled={busy} onClick={() => void send()}>
            {busy ? "Sending…" : "Send code"}
          </button>
        </>
      ) : (
        <>
          {demo && (
            <div className="demo-banner" data-testid="demo-banner">
              Demo mode: {channel === "phone" ? "SMS" : "email"} is not configured. Your code is <strong data-testid="demo-code">{demoCode}</strong>.
            </div>
          )}
          <OtpBoxes value={code} onChange={setCode} />
          <button className="btn-primary" type="submit" data-testid={`link-${channel}-verify`} disabled={busy || code.length !== 6}>
            Verify
          </button>
          <button type="button" className="text-button" disabled={seconds > 0 || busy} onClick={() => void send()}>
            {seconds > 0 ? `Resend in 0:${String(seconds).padStart(2, "0")}` : "Resend code"}
          </button>
        </>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
    </form>
  );
}
