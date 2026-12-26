import sources from "../assets/photos/sources.json";

/** CC BY photos must be credited where they are shown, so this list is part of the shell. */
export function AppFooter() {
  return (
    <footer className="footer">
      <details>
        <summary>Photo credits</summary>
        <p>From Wikimedia Commons. Resized and cropped for display.</p>
        <ul>
          {sources.photos.map((photo) => (
            <li key={photo.slug}>
              <a href={photo.source} target="_blank" rel="noreferrer">
                {photo.title.replace(/\.\w+$/, "")}
              </a>{" "}
              by {photo.author},{" "}
              <a href={photo.licenseUrl} target="_blank" rel="noreferrer">
                {photo.license}
              </a>
            </li>
          ))}
        </ul>
      </details>
    </footer>
  );
}
