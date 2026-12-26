import sources from "../assets/photos/sources.json";
import pack from "../assets/food/credits.json";

type Credit = { key: string; subject: string; licence: string; source: string };

/** Every picture that can be shown, with its author, licence and source. Nothing is listed or shown without a recorded licence. */
const credits: { label: string; by: string; licence: string; licenceUrl?: string; source: string; key: string }[] = [
  ...sources.photos.map((photo) => ({ key: photo.slug, label: photo.title.replace(/^File:/, "").replace(/\.\w+$/, ""), by: photo.author, licence: photo.license, licenceUrl: photo.licenseUrl, source: photo.source })),
  ...(pack as Credit[]).map((credit) => ({ key: credit.key, label: credit.subject, by: "", licence: credit.licence, source: credit.source })),
];

export function AppFooter() {
  return (
    <footer className="footer">
      <details>
        <summary>Photo credits</summary>
        <p>Food photos from Wikimedia Commons and Pexels, resized and cropped for display. They show the dish named, not the restaurant.</p>
        <ul>
          {credits.map((credit) => (
            <li key={credit.key}>
              <a href={credit.source} target="_blank" rel="noreferrer">
                {credit.label}
              </a>
              {credit.by && <> by {credit.by}</>},{" "}
              {credit.licenceUrl ? (
                <a href={credit.licenceUrl} target="_blank" rel="noreferrer">
                  {credit.licence}
                </a>
              ) : (
                credit.licence
              )}
            </li>
          ))}
        </ul>
      </details>
    </footer>
  );
}
