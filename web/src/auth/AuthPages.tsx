import { useEffect, useRef, useState, type FormEvent } from "react";
import { AccountError } from "../api/account";
import { FoodImage } from "../components/FoodImage";
import { TextField } from "../components/FormFields";
import { navigate, routeHref, type Route } from "../router";
import { useAuth } from "./AuthContext";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validate(mode: "signin" | "signup", email: string, password: string) {
  const errors: { email?: string; password?: string } = {};
  const trimmed = email.trim();
  if (!trimmed) errors.email = "Enter your email address.";
  else if (trimmed.length > 254 || !EMAIL.test(trimmed)) errors.email = "Enter a valid email address, like name@example.com.";
  if (!password) errors.password = "Enter your password.";
  else if (mode === "signup" && password.length < 8) errors.password = "Use at least 8 characters.";
  else if (password.length > 128) errors.password = "Use no more than 128 characters.";
  return errors;
}

function failureMessage(error: unknown, mode: "signin" | "signup"): string {
  if (!(error instanceof AccountError)) return "Something went wrong. Try again.";
  switch (error.kind) {
    case "invalid_credentials":
      // One message for a wrong password and an unknown email, as the server gives one status for both.
      return "The email or password is incorrect.";
    case "email_taken":
      return "An account with this email already exists. Try signing in instead.";
    case "rate_limited":
      return error.retryAfterSeconds
        ? `Too many attempts. Try again in about ${error.retryAfterSeconds < 90 ? `${error.retryAfterSeconds} seconds` : `${Math.ceil(error.retryAfterSeconds / 60)} minutes`}.`
        : "Too many attempts. Wait a little, then try again.";
    case "network":
      return "We couldn’t reach the server. Check your connection and try again.";
    case "forbidden":
      return "The request was blocked. Reload the page and try again.";
    case "invalid":
      return mode === "signup" ? "Those details weren’t accepted. Check the email and use 8 to 128 characters for the password." : "Those details weren’t accepted. Check them and try again.";
    default:
      return "Something went wrong on our side. Try again in a moment.";
  }
}

export function AuthPage({ mode }: { mode: "signin" | "signup" }) {
  const auth = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [errors, setErrors] = useState<{ email?: string; password?: string }>({});
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const finished = useRef(false);
  const signup = mode === "signup";

  useEffect(() => document.getElementById("auth-title")?.focus({ preventScroll: true }), []);

  // Someone already signed in has nothing to do here.
  useEffect(() => {
    if (auth.status === "authenticated" && !finished.current) navigate({ name: "home" });
  }, [auth.status]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const found = validate(mode, email, password);
    setErrors(found);
    setFailure("");
    if (found.email || found.password) {
      // Focus waits for the invalid flags to render.
      setTimeout(() => form.current?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus());
      return;
    }
    setBusy(true);
    try {
      await (signup ? auth.signUp : auth.signIn)(email.trim().toLowerCase(), password);
      finished.current = true;
      const next: Route = signup ? { name: "profile" } : (auth.returnTo.current ?? { name: "home" });
      auth.returnTo.current = null;
      navigate(next);
    } catch (error) {
      setFailure(failureMessage(error, mode));
      setPassword("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page auth-page">
      <aside className="auth-editorial" aria-label="About Twiggy Genie">
        <p className="eyebrow">AI concierge for every meal</p>
        <p className="auth-headline">Dining, beautifully decided</p>
        <p>Tell Genie what you’re in the mood for. Your food settings and budget are applied every time, and nothing is ordered until you confirm.</p>
        <figure className="auth-photo">
          <FoodImage photo="paneer-tikka" sizes="(min-width: 900px) 24rem, 0px" />
          <figcaption>Paneer tikka</figcaption>
        </figure>
      </aside>
      <section className="auth-card" aria-labelledby="auth-title">
        <h1 id="auth-title" tabIndex={-1}>{signup ? "Create your account" : "Welcome back"}</h1>
        <p className="auth-lead">{signup ? "Save your food preferences so every menu starts from what you can eat." : "Sign in to see and change your profile and food preferences."}</p>

        {auth.expired && !failure && (
          <p className="form-alert" role="alert">
            Your session has expired. Sign in again to continue.
          </p>
        )}
        {failure && (
          <p className="form-alert" role="alert">
            {failure}
          </p>
        )}

        <form ref={form} onSubmit={submit} noValidate>
          <TextField label="Email" type="email" name="email" autoComplete="email" inputMode="email" maxLength={254} value={email} onChange={setEmail} error={errors.email} />
          <TextField
            label="Password"
            type={show ? "text" : "password"}
            name="password"
            autoComplete={signup ? "new-password" : "current-password"}
            maxLength={128}
            value={password}
            onChange={setPassword}
            error={errors.password}
            hint={signup ? "8 to 128 characters." : undefined}
            action={
              <button type="button" className="button button-quiet small" aria-pressed={show} onClick={() => setShow((value) => !value)}>
                {show ? "Hide" : "Show"}
                <span className="visually-hidden"> password</span>
              </button>
            }
          />
          <button type="submit" className="button wide" disabled={busy}>
            {busy ? (signup ? "Creating account…" : "Signing in…") : signup ? "Create account" : "Sign in"}
          </button>
        </form>

        <p className="auth-switch">
          {signup ? "Already have an account? " : "New here? "}
          <a href={routeHref({ name: signup ? "signin" : "signup" })}>{signup ? "Sign in" : "Create an account"}</a>
        </p>
        <p className="auth-switch">
          <a href="#/">Keep browsing without an account</a>
        </p>
      </section>
    </div>
  );
}
