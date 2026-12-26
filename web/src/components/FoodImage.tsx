import { useState } from "react";
import { PHOTOS, type PhotoId } from "../food/photos";
import { initials } from "../food/dishPhoto";

type Props = {
  /** Left out when no photo is known to show this item. */
  photo?: PhotoId;
  /** How wide the image is drawn, so the browser can pick a file. */
  sizes: string;
  eager?: boolean;
  /** For a picture that repeats what the text beside it says. */
  decorative?: boolean;
  /** Shown on the placeholder when there is no matching photo. */
  label?: string;
  caption?: string;
};

export function FoodImage({ photo, label, caption, ...props }: Props) {
  // Keyed by photo, so loading and failure never carry over to the next picture.
  return photo && PHOTOS[photo] ? <Picture key={photo} photo={photo} label={label} caption={caption} {...props} /> : <Missing label={label} caption={caption} />;
}

/** An honest placeholder: a neutral warm pattern with initials, never a picture of something else. */
const Missing = ({ label, caption }: { label?: string; caption?: string }) => (
  <span className="food-image is-missing">
    <svg className="pattern" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMid slice">
      <defs>
        <pattern id="leaf-diamonds" width="28" height="28" patternUnits="userSpaceOnUse">
          <path d="M14 3 25 14 14 25 3 14Z" fill="none" stroke="#d8cfc2" strokeWidth="1" opacity="0.7" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#leaf-diamonds)" />
    </svg>
    <span className="mono" aria-hidden="true">{initials(label ?? "")}</span>
    {caption && <span className="caption">{caption}</span>}
  </span>
);

function Picture({ photo, sizes, eager, decorative, label, caption }: Props & { photo: PhotoId }) {
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  if (state === "failed") return <Missing label={label} caption={caption} />;
  const { small, large, alt, position } = PHOTOS[photo]!;
  return (
    <span className={`food-image is-${state}`}>
      <img
        src={small}
        style={{ objectPosition: position }}
        srcSet={`${small} 400w, ${large} 800w`}
        sizes={sizes}
        alt={decorative ? "" : alt}
        loading={eager ? "eager" : "lazy"}
        decoding="async"
        draggable="false"
        onLoad={() => setState("loaded")}
        onError={() => setState("failed")}
      />
    </span>
  );
}
