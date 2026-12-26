import { useEffect, useState, type FormEvent } from "react";
import { AccountError, canonicalCity, getProfile, saveProfile, type Profile, type ProfilePatch } from "../api/account";
import { useAuth } from "../auth/AuthContext";
import { Choice, ChoiceGroup, SelectField, TextArea, TextField } from "../components/FormFields";
import { ErrorState, LoadingState } from "../components/States";
import { initials } from "../food/dishPhoto";
import { ALLERGEN_OPTIONS, CITIES, DIET_OPTIONS } from "../food/cuisines";
import { navigate } from "../router";

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((item) => b.includes(item));
const BUDGET = /^\d{1,6}(\.\d{1,2})?$/;

type Save = { state: "idle" } | { state: "saving" } | { state: "saved" } | { state: "failed"; message: string };

function describe(error: unknown, fields: Record<string, string>): { message: string; fieldErrors: Record<string, string> } {
  if (!(error instanceof AccountError)) return { message: "Something went wrong. Try again.", fieldErrors: {} };
  switch (error.kind) {
    case "invalid": {
      const fieldErrors = Object.fromEntries(error.fields.filter((f) => f in fields).map((f) => [f, `Check ${fields[f]}.`]));
      return { message: "Some details weren’t accepted. Nothing was saved.", fieldErrors };
    }
    case "rate_limited":
      return { message: `Too many requests. Wait ${error.retryAfterSeconds ? `about ${error.retryAfterSeconds} seconds` : "a moment"}, then save again.`, fieldErrors: {} };
    case "network":
      return { message: "We couldn’t reach the server. Your changes are still here; try saving again.", fieldErrors: {} };
    case "forbidden":
      return { message: "The request was blocked. Reload the page and try again.", fieldErrors: {} };
    default:
      return { message: "Something went wrong on our side. Your changes are still here; try again.", fieldErrors: {} };
  }
}

function SaveBar({ save, dirty }: { save: Save; dirty: boolean }) {
  return (
    <div className="save-bar">
      <button type="submit" className="button" disabled={!dirty || save.state === "saving"}>
        {save.state === "saving" ? "Saving…" : "Save changes"}
      </button>
      <p role="status" className="save-status">
        {save.state === "saved" && !dirty ? "Saved." : ""}
      </p>
      {save.state === "failed" && (
        <p role="alert" className="form-alert">
          {save.message}
        </p>
      )}
    </div>
  );
}

function DetailsForm({ profile, onSaved, onLost }: { profile: Profile; onSaved: (p: Profile) => void; onLost: (error: AccountError) => void }) {
  const [name, setName] = useState(profile.fullName ?? "");
  const [address, setAddress] = useState(profile.address ?? "");
  const [save, setSave] = useState<Save>({ state: "idle" });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const patch: ProfilePatch = {};
  if (name.trim() !== (profile.fullName ?? "")) patch.fullName = name.trim() || null;
  if (address.trim() !== (profile.address ?? "")) patch.address = address.trim() || null;
  const dirty = Object.keys(patch).length > 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (name.trim().length > 100) found.fullName = "Use 100 characters or fewer.";
    if (address.trim().length > 500) found.address = "Use 500 characters or fewer.";
    setErrors(found);
    if (Object.keys(found).length || !dirty) return;
    setSave({ state: "saving" });
    try {
      onSaved(await saveProfile(patch));
      setSave({ state: "saved" });
    } catch (error) {
      if (error instanceof AccountError && error.kind === "unauthenticated") return onLost(error);
      const { message, fieldErrors } = describe(error, { fullName: "the name", address: "the address" });
      setErrors(fieldErrors);
      setSave({ state: "failed", message });
    }
  }

  return (
    <form className="panel" onSubmit={submit} noValidate aria-labelledby="details-title">
      <h2 id="details-title">Personal details</h2>
      <TextField label="Full name" autoComplete="name" maxLength={100} value={name} onChange={(v) => (setName(v), setSave({ state: "idle" }))} error={errors.fullName} />
      <TextArea label="Delivery address" autoComplete="street-address" rows={3} maxLength={500} value={address} onChange={(v) => (setAddress(v), setSave({ state: "idle" }))} error={errors.address} />
      <SaveBar save={save} dirty={dirty} />
    </form>
  );
}

function FoodForm({ profile, onSaved, onLost }: { profile: Profile; onSaved: (p: Profile) => void; onLost: (error: AccountError) => void }) {
  const knownCity = canonicalCity(profile.city, CITIES);
  const [diet, setDiet] = useState(profile.diet ?? "");
  const [allergens, setAllergens] = useState(profile.allergens);
  const [budget, setBudget] = useState(profile.defaultBudget === null ? "" : String(profile.defaultBudget));
  const [city, setCity] = useState(knownCity ?? "");
  const [save, setSave] = useState<Save>({ state: "idle" });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const touch = () => setSave({ state: "idle" });

  const budgetValue = budget.trim() === "" ? null : BUDGET.test(budget.trim()) ? Number(budget.trim()) : NaN;
  const patch: ProfilePatch = {};
  if (diet && diet !== profile.diet) patch.diet = diet as NonNullable<Profile["diet"]>;
  if (!sameSet(allergens, profile.allergens)) patch.allergens = allergens;
  if (budgetValue !== profile.defaultBudget && !Number.isNaN(budgetValue)) patch.defaultBudget = budgetValue;
  if (city !== (knownCity ?? "")) patch.city = city || null;
  const dirty = Object.keys(patch).length > 0 || Number.isNaN(budgetValue);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (Number.isNaN(budgetValue)) found.defaultBudget = "Enter an amount in rupees, with up to two decimals.";
    else if (budgetValue !== null && (budgetValue <= 0 || budgetValue > 100_000)) found.defaultBudget = "Enter an amount above ₹0 and up to ₹1,00,000.";
    setErrors(found);
    if (Object.keys(found).length || !Object.keys(patch).length) return;
    setSave({ state: "saving" });
    try {
      onSaved(await saveProfile(patch));
      setSave({ state: "saved" });
    } catch (error) {
      if (error instanceof AccountError && error.kind === "unauthenticated") return onLost(error);
      const { message, fieldErrors } = describe(error, { diet: "the diet", allergens: "the allergens", defaultBudget: "the budget", city: "the city" });
      setErrors(fieldErrors);
      setSave({ state: "failed", message });
    }
  }

  return (
    <form className="panel" onSubmit={submit} noValidate aria-labelledby="food-title">
      <h2 id="food-title">Food preferences</h2>
      <ChoiceGroup legend="Diet" hint={profile.diet ? undefined : "Not set yet. Choose one so menus can respect it."}>
        {DIET_OPTIONS.map((option) => (
          <Choice key={option.value} type="radio" name="diet" label={option.label} checked={diet === option.value} onChange={() => (setDiet(option.value), touch())} />
        ))}
      </ChoiceGroup>
      <ChoiceGroup legend="Allergens" hint="Select everything you must avoid.">
        {ALLERGEN_OPTIONS.map((option) => (
          <Choice
            key={option.value}
            type="checkbox"
            name="allergens"
            label={option.label}
            checked={allergens.includes(option.value)}
            onChange={(on) => (setAllergens((list) => (on ? [...list, option.value] : list.filter((item) => item !== option.value))), touch())}
          />
        ))}
      </ChoiceGroup>
      {profile.allergens.some((name) => !ALLERGEN_OPTIONS.some((o) => o.value === name)) && (
        <p className="field-hint">This account also lists allergens this screen can’t show. Saving keeps your selection as shown above.</p>
      )}
      <TextField
        label="Default budget (₹)"
        inputMode="decimal"
        autoComplete="off"
        value={budget}
        onChange={(v) => (setBudget(v), touch())}
        error={errors.defaultBudget}
        hint="Optional. Up to ₹1,00,000, with up to two decimals."
      />
      <SelectField
        label="City"
        value={city}
        onChange={(v) => (setCity(v), touch())}
        hint={profile.city && !knownCity ? `The saved city “${profile.city}” isn’t one we serve. Choose one of these.` : undefined}
      >
        <option value="">Not set</option>
        {CITIES.map((name) => (
          <option key={name}>{name}</option>
        ))}
      </SelectField>
      <SaveBar save={save} dirty={dirty} />
    </form>
  );
}

type Load = { status: "loading" } | { status: "ready"; profile: Profile } | { status: "error"; error: AccountError };

/** Profile and food preferences for the signed-in visitor. A signed-out visitor is sent to sign in. */
export function ProfilePage() {
  const auth = useAuth();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [signOutError, setSignOutError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => document.getElementById("profile-title")?.focus({ preventScroll: true }), []);

  useEffect(() => {
    let current = true;
    setLoad({ status: "loading" });
    getProfile().then(
      (profile) => current && setLoad({ status: "ready", profile }),
      (error: unknown) => {
        if (!current) return;
        if (error instanceof AccountError && error.kind === "unauthenticated") return auth.sessionLost(error);
        setLoad({ status: "error", error: error instanceof AccountError ? error : new AccountError("network") });
      },
    );
    return () => {
      current = false;
    };
    // `auth` changes whenever its state does; only a retry should load again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  async function leave() {
    setBusy(true);
    setSignOutError("");
    try {
      await auth.signOut();
      navigate({ name: "home" });
    } catch {
      setSignOutError("We couldn’t sign you out. You are still signed in; try again.");
    } finally {
      setBusy(false);
    }
  }

  const since = auth.account?.createdAt ? new Date(auth.account.createdAt).toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" }) : null;

  return (
    <div className="page profile-page">
      <header className="menu-head">
        <p className="kicker">Your account</p>
        <h1 id="profile-title" tabIndex={-1}>
          Profile
        </h1>
        <p className="meta">
          <span>{auth.account?.email}</span>
          {since && <span>Member since {since}</span>}
        </p>
        <div className="head-actions">
          <a className="button button-quiet" href="#/safety">
            Safety settings
          </a>
          <button type="button" className="button button-quiet" disabled={busy} onClick={leave}>
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </div>
        {signOutError && (
          <p className="form-alert" role="alert">
            {signOutError}
          </p>
        )}
      </header>

      {load.status === "loading" ? (
        <LoadingState label="Loading your profile" count={2} />
      ) : load.status === "error" ? (
        <ErrorState
          title={load.error.kind === "rate_limited" ? "Too many requests" : load.error.kind === "network" ? "We couldn’t reach the server" : "We couldn’t load your profile"}
          action={{ label: "Try again", onClick: () => setAttempt((n) => n + 1) }}
        >
          {load.error.kind === "rate_limited" ? "Wait a moment, then try again." : "Check your connection and try again."}
        </ErrorState>
      ) : (
        <div className="profile-layout">
          <aside className="profile-summary" aria-label="At a glance">
            <span className="monogram" aria-hidden="true">{initials(load.profile.fullName || auth.account?.email || "")}</span>
            <dl>
              <div>
                <dt>Name</dt>
                <dd>{load.profile.fullName || "Not set"}</dd>
              </div>
              <div>
                <dt>City</dt>
                <dd>{load.profile.city || "Not set"}</dd>
              </div>
              <div>
                <dt>Diet</dt>
                <dd>{DIET_OPTIONS.find((o) => o.value === load.profile.diet)?.label ?? "Not set"}</dd>
              </div>
              <div>
                <dt>Avoiding</dt>
                <dd>{load.profile.allergens.length ? load.profile.allergens.map((a) => a.replaceAll("_", " ")).join(", ") : "Nothing listed"}</dd>
              </div>
              <div>
                <dt>Default budget</dt>
                <dd>{load.profile.defaultBudget === null ? "Not set" : `₹${load.profile.defaultBudget}`}</dd>
              </div>
              <div>
                <dt>Delivery address</dt>
                <dd>{load.profile.address || "Not set"}</dd>
              </div>
            </dl>
          </aside>
          <div className="profile-forms">
            <DetailsForm profile={load.profile} onSaved={(profile) => setLoad({ status: "ready", profile })} onLost={auth.sessionLost} />
            <FoodForm profile={load.profile} onSaved={(profile) => setLoad({ status: "ready", profile })} onLost={auth.sessionLost} />
          </div>
        </div>
      )}
    </div>
  );
}

