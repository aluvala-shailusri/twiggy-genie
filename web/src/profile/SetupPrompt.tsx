import { useEffect, useState } from "react";
import { getProfile, type Profile } from "../api/account";

/** What the shop needs before it can fill a cart or take an order, and what only helps. */
export function missingSetup(profile: Profile) {
  return {
    required: [!profile.city && "your city", !profile.diet && "your diet"].filter(Boolean) as string[],
    optional: [!profile.address && "a delivery address", profile.defaultBudget === null && "a budget"].filter(Boolean) as string[],
  };
}

/**
 * A plain prompt shown above the cart, checkout and Genie when the profile is not set up yet, so that
 * adding to the cart does not end in an error that only names the missing field. It only reads the profile.
 */
export function SetupPrompt() {
  const [profile, setProfile] = useState<Profile | null>(null);
  useEffect(() => {
    let current = true;
    getProfile().then(
      (p) => current && setProfile(p),
      () => {
        // If the profile cannot be read, the screens report their own errors; nothing is claimed here.
      },
    );
    return () => {
      current = false;
    };
  }, []);

  if (!profile) return null;
  const { required, optional } = missingSetup(profile);
  if (required.length === 0 && !optional.includes("a delivery address")) return null;

  return (
    <section className="setup-prompt" aria-label="Finish setting up">
      <div>
        <h2>{required.length ? "Finish setting up before you order" : "Add a delivery address"}</h2>
        <p>
          {required.length > 0 && (
            <>
              Genie and the cart need <strong>{required.join(" and ")}</strong>.{" "}
            </>
          )}
          {optional.length > 0 && <>Also useful: {optional.join(" and ")} (optional).</>}
        </p>
      </div>
      <a className="button" href="#/profile">
        Open profile
      </a>
    </section>
  );
}
