import { useEffect, useState, type FormEvent } from "react";
import { getProfile, type Profile } from "../api/account";
import { HttpError } from "../api/http";
import { getSafety, listFrom, putSafety, settingsFrom, type SafetyDiet, type SafetySettings } from "../api/safety";
import { useAuth } from "../auth/AuthContext";
import { useCart } from "../cart/CartContext";
import { Choice, ChoiceGroup } from "../components/FormFields";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState, LoadingState } from "../components/States";
import { ALLERGEN_OPTIONS } from "../food/cuisines";

const SAFETY_DIETS: { value: SafetyDiet | ""; label: string }[] = [
  { value: "", label: "No diet restriction" },
  { value: "veg", label: "Vegetarian" },
  { value: "jain", label: "Jain" },
  { value: "eggetarian", label: "Eggetarian" },
];
const pretty = (name: string) => name.replaceAll("_", " ");
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** What the server said would be taken away, in words. `diet` is its name for a looser diet. */
const removalText = (name: string) => (name === "diet" ? "Your diet restriction would become looser than it is now." : `“${pretty(name)}” would no longer be avoided.`);

const failure = (error: HttpError) =>
  error.network
    ? "We couldn’t reach the server. Nothing was saved."
    : error.rateLimited
      ? `Too many requests. Wait ${error.retryAfterSeconds ? `about ${error.retryAfterSeconds} seconds` : "a moment"} and try again.`
      : error.status === 400
        ? "Those settings weren’t accepted. Nothing was saved."
        : "Something went wrong on our side. Nothing was saved.";

function ProfileSide({ profile }: { profile: Profile | null | "error" }) {
  return (
    <section className="panel" aria-labelledby="profile-side">
      <h2 id="profile-side">Your profile</h2>
      <p className="field-hint">Your own preferences. You can loosen these at any time; they are edited on the profile page.</p>
      {profile === null ? (
        <p className="field-hint">Loading…</p>
      ) : profile === "error" ? (
        <p className="field-hint">Your profile couldn’t be loaded just now.</p>
      ) : (
        <dl className="facts">
          <div>
            <dt>Diet</dt>
            <dd>{profile.diet ?? "Not set"}</dd>
          </div>
          <div>
            <dt>Allergens</dt>
            <dd>{profile.allergens.length ? profile.allergens.map(pretty).join(", ") : "None listed"}</dd>
          </div>
          <div>
            <dt>Budget</dt>
            <dd>{profile.defaultBudget === null ? "None" : `₹${profile.defaultBudget}`}</dd>
          </div>
          <div>
            <dt>City</dt>
            <dd>{profile.city ?? "Not set"}</dd>
          </div>
        </dl>
      )}
      <a className="button button-quiet" href="#/profile">
        Edit profile
      </a>
    </section>
  );
}

type Load = { status: "loading" } | { status: "ready"; settings: SafetySettings } | { status: "error"; error: HttpError };
type Review = { removals: string[]; error: string };

/**
 * The safety policy, separate from the profile. It can be tightened freely; anything that would
 * loosen it is listed by the server first and takes a second, explicit confirmation.
 */
export function SafetyPage() {
  const auth = useAuth();
  const cart = useCart();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [profile, setProfile] = useState<Profile | null | "error">(null);
  const [attempt, setAttempt] = useState(0);

  const [diet, setDiet] = useState<SafetyDiet | "">("");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [languages, setLanguages] = useState(false);
  const [accept, setAccept] = useState(false);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState("");
  const [saved, setSaved] = useState("");
  const [review, setReview] = useState<Review | null>(null);

  const fill = (settings: SafetySettings) => {
    setDiet(settings.diet ?? "");
    setAllergens(settings.allergens);
    setLanguages(settings.otherLanguagesCovered);
    setAccept(false);
  };

  useEffect(() => document.getElementById("safety-title")?.focus({ preventScroll: true }), []);

  useEffect(() => {
    let current = true;
    setLoad({ status: "loading" });
    getSafety().then(
      (settings) => {
        if (!current) return;
        fill(settings);
        setLoad({ status: "ready", settings });
      },
      (raw: unknown) => {
        if (!current) return;
        const error = raw instanceof HttpError ? raw : new HttpError(0, null);
        if (error.unauthenticated) return auth.sessionLost(error);
        setLoad({ status: "error", error });
      },
    );
    getProfile().then(
      (p) => current && setProfile(p),
      () => current && setProfile("error"),
    );
    return () => {
      current = false;
    };
    // `auth` changes with its own state; only a retry reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  const settings = load.status === "ready" ? load.settings : null;
  const dirty = settings !== null && (diet !== (settings.diet ?? "") || !sameSet(allergens, settings.allergens) || languages !== settings.otherLanguagesCovered || (settings.unsupported.length > 0 && accept) || settings.unresolved.length > 0);

  async function save(confirmRemovals: string[]) {
    if (!settings) return;
    setSaving(true);
    setAlert("");
    setSaved("");
    try {
      const next = await putSafety({
        version: settings.version,
        diet: diet || null,
        allergens,
        // Only what the person has ticked as understood, and only exactly what the server listed.
        acceptUnchecked: accept ? settings.unsupported : [],
        confirmRemovals,
        otherLanguagesCovered: languages,
      });
      setLoad({ status: "ready", settings: next });
      fill(next);
      setReview(null);
      setSaved("Safety settings saved.");
      void cart.reload();
    } catch (raw) {
      const error = raw instanceof HttpError ? raw : new HttpError(0, null);
      if (error.unauthenticated) return auth.sessionLost(error);
      if (error.status === 409 && error.code === "REMOVAL_NOT_CONFIRMED") {
        // The server decides what counts as loosening; this only shows its list and asks.
        setReview({ removals: listFrom(error, "removals"), error: "" });
      } else if (error.status === 409 && error.code === "SAFETY_SETTINGS_CHANGED") {
        const newer = settingsFrom(error);
        setReview(null);
        if (newer) {
          setLoad({ status: "ready", settings: newer });
          fill(newer);
        } else setAttempt((n) => n + 1);
        setAlert("Your safety settings were changed somewhere else. The latest are shown now and your edits were not saved. Review them and save again.");
      } else if (error.status === 409 && error.code === "RESTRICTIONS_CHANGED") {
        const unsupported = listFrom(error, "unsupported");
        setReview(null);
        setLoad({ status: "ready", settings: { ...settings, unsupported } });
        setAccept(false);
        setAlert("The requirements that can’t be checked have changed. Review them, tick to confirm you understand, and save again.");
      } else if (review) setReview({ ...review, error: failure(error) });
      else setAlert(failure(error));
    } finally {
      setSaving(false);
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!saving && dirty) void save([]);
  };

  const effective = cart.state.status === "ready" ? cart.state.cart.effective : null;

  return (
    <div className="page safety-page">
      <header className="menu-head">
        <p className="kicker">Your account</p>
        <h1 id="safety-title" tabIndex={-1}>
          Safety settings
        </h1>
        <p className="auth-lead">A separate record from your profile, used for your cart and the assistant. It can be tightened freely. Loosening it is always shown to you first.</p>
      </header>

      <div className="profile-grid">
        <ProfileSide profile={profile} />
        <section className="panel" aria-labelledby="inforce-title">
          <h2 id="inforce-title">In force now</h2>
          <p className="field-hint">The stricter of your profile, any limits on your cart, and your safety settings applies.</p>
          {effective ? (
            <dl className="facts">
              <div>
                <dt>Diet</dt>
                <dd>{effective.diet ?? "No restriction"}</dd>
              </div>
              <div>
                <dt>Avoiding</dt>
                <dd>{effective.allergens.length ? effective.allergens.map(pretty).join(", ") : "Nothing listed"}</dd>
              </div>
              <div>
                <dt>Budget cap</dt>
                <dd>{effective.maxTotal === null ? "None" : `₹${effective.maxTotal}`}</dd>
              </div>
            </dl>
          ) : (
            <p className="field-hint">{cart.state.status === "error" ? "Your cart couldn’t be loaded, so this can’t be shown." : "Loading…"}</p>
          )}
        </section>
      </div>

      {load.status === "loading" ? (
        <LoadingState label="Loading your safety settings" count={2} />
      ) : load.status === "error" ? (
        <ErrorState title={load.error.rateLimited ? "Too many requests" : load.error.network ? "We couldn’t reach the server" : "We couldn’t load your safety settings"} action={{ label: "Try again", onClick: () => setAttempt((n) => n + 1) }}>
          Nothing was changed. Try again.
        </ErrorState>
      ) : (
        <form className="panel" onSubmit={submit} noValidate aria-labelledby="policy-title">
          <h2 id="policy-title">Safety policy</h2>
          <p className="field-hint">Version {load.settings.version}. Saving checks that this is still the latest.</p>

          {load.settings.unresolved.length > 0 && (
            <p className="banner-box" role="status">
              The assistant couldn’t interpret something you said about: {load.settings.unresolved.join(", ")}. Saving these settings records your own answer and clears this note.
            </p>
          )}
          {load.settings.unsupported.length > 0 && (
            <div className="banner-box">
              <p>
                <strong>These requirements can’t be checked against the menu:</strong> {load.settings.unsupported.join(", ")}.
              </p>
              <label className="choice-line">
                <input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} />
                <span>I understand these won’t be enforced.</span>
              </label>
            </div>
          )}

          <ChoiceGroup legend="Diet" hint="Applies to everything you add to a cart.">
            {SAFETY_DIETS.map((option) => (
              <Choice key={option.value || "none"} type="radio" name="safety-diet" label={option.label} checked={diet === option.value} onChange={() => setDiet(option.value)} />
            ))}
          </ChoiceGroup>
          <ChoiceGroup legend="Allergens to avoid" hint="Dishes with these, or with unknown allergens, are blocked.">
            {ALLERGEN_OPTIONS.map((option) => (
              <Choice
                key={option.value}
                type="checkbox"
                name="safety-allergens"
                label={option.label}
                checked={allergens.includes(option.value)}
                onChange={(on) => setAllergens((list) => (on ? [...list, option.value] : list.filter((x) => x !== option.value)))}
              />
            ))}
          </ChoiceGroup>
          {settings && settings.allergens.some((a) => !ALLERGEN_OPTIONS.some((o) => o.value === a)) && (
            <p className="field-hint">The policy lists allergens this screen can’t show. Saving keeps your selection as shown above.</p>
          )}
          <label className="choice-line">
            <input type="checkbox" checked={languages} onChange={(e) => setLanguages(e.target.checked)} />
            <span>These settings are complete for messages written in other languages.</span>
          </label>

          <div className="save-bar">
            <button type="submit" className="button" disabled={!dirty || saving}>
              {saving ? "Saving…" : "Save safety settings"}
            </button>
            <p role="status" className="save-status">
              {saved}
            </p>
            {alert && (
              <p role="alert" className="form-alert">
                {alert}
              </p>
            )}
          </div>
        </form>
      )}

      {review && (
        <ConfirmDialog
          title="This loosens your protection"
          confirmLabel="Yes, loosen my settings"
          busy={saving}
          error={review.error}
          onConfirm={() => void save(review.removals)}
          onCancel={() => setReview(null)}
        >
          <p>Saving these settings would take away:</p>
          <ul className="review-lines">
            {review.removals.map((name) => (
              <li key={name}>{removalText(name)}</li>
            ))}
          </ul>
          <p className="field-hint">Carts and orders you make afterwards are checked against the looser settings. Cancel to keep what you have.</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
