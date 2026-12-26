/** Twiggy Genie's mark: a chef's hat on a curl of steam that ends like a genie's tail. */
export const BrandMark = () => (
  <svg className="brand-svg" viewBox="0 0 64 72" aria-hidden="true" focusable="false">
    <path d="M18 22c-6-1-9-6-7-10 2-5 8-6 11-3 2-5 10-6 13-1 4-3 11-1 12 5 1 4-2 7-6 8v6H18z" fill="#fff" />
    <rect x="18" y="26" width="28" height="5" rx="2" fill="#d6efc3" />
    <path d="M14 36c8 6 28 6 36 0-1 9-6 14-14 17-5 2-4 7 3 9-9 2-15-3-13-9 1-4 5-5 8-7-8 1-14-3-20-10z" fill="#e8f6dc" />
    <path d="M22 41c3 2 6 3 9 3 4 0 7-1 10-3" fill="none" stroke="#14452f" strokeWidth="2.2" strokeLinecap="round" />
    <circle cx="26" cy="38" r="1.6" fill="#14452f" />
    <circle cx="38" cy="38" r="1.6" fill="#14452f" />
  </svg>
);

/** A cheerful robot chef with a serving cloche. Drawn here, so there is no picture to credit or to mislead. */
export const Mascot = () => (
  <svg className="mascot" viewBox="0 0 220 230" role="img" aria-label="Genie, the robot chef">
    <g fill="#e9c46a">
      <path d="M32 40l4 10 10 4-10 4-4 10-4-10-10-4 10-4z" />
      <path d="M62 52l2.5 6 6 2.5-6 2.5-2.5 6-2.5-6-6-2.5 6-2.5z" />
    </g>
    {/* cloche */}
    <ellipse cx="52" cy="176" rx="46" ry="7" fill="#9fb3a8" />
    <path d="M12 174c0-26 18-42 40-42s40 16 40 42z" fill="#cdd9d2" />
    <path d="M22 168c2-16 12-26 26-29" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" opacity=".8" />
    <circle cx="52" cy="130" r="5" fill="#9fb3a8" />
    {/* body */}
    <path d="M100 232c-2-34 6-58 34-58s40 24 38 58z" fill="#f6f8f4" stroke="#cfd8d2" strokeWidth="2" />
    <path d="M128 188c8 6 20 6 28 0" fill="none" stroke="#1b7a4a" strokeWidth="5" strokeLinecap="round" />
    <path d="M96 190c-8 2-14 0-20-4" fill="none" stroke="#f6f8f4" strokeWidth="14" strokeLinecap="round" />
    {/* head */}
    <circle cx="96" cy="112" r="10" fill="#1b7a4a" />
    <circle cx="190" cy="112" r="10" fill="#1b7a4a" />
    <rect x="94" y="68" width="98" height="86" rx="40" fill="#f6f8f4" stroke="#cfd8d2" strokeWidth="2" />
    <rect x="106" y="82" width="74" height="58" rx="28" fill="#17382b" />
    <path d="M122 106c3-6 10-6 13 0M151 106c3-6 10-6 13 0" fill="none" stroke="#7be3a0" strokeWidth="5" strokeLinecap="round" />
    <path d="M129 122c9 8 20 8 29 0" fill="none" stroke="#7be3a0" strokeWidth="5" strokeLinecap="round" />
    {/* hat */}
    <path d="M104 70c-14-2-20-16-12-25 6-7 16-7 22-1 4-12 22-14 29-3 10-4 20 6 17 16-2 7-8 10-14 10z" fill="#fff" stroke="#e1e8e2" strokeWidth="2" />
    <rect x="106" y="62" width="80" height="12" rx="5" fill="#f1f5f0" stroke="#e1e8e2" strokeWidth="2" />
  </svg>
);

/** The pictured ingredients on the Smart Filters banner: tomatoes and basil, nothing that claims to be a dish. */
export const Ingredients = () => (
  <svg className="ingredients" viewBox="0 0 320 120" aria-hidden="true" focusable="false">
    <path d="M200 20c20-14 46-10 56 6-18 14-44 14-56-6z" fill="#3f8a4a" />
    <path d="M214 30c14-6 28-6 40-2" fill="none" stroke="#2c6a38" strokeWidth="2" />
    <circle cx="238" cy="78" r="24" fill="#d8402f" />
    <circle cx="238" cy="78" r="24" fill="url(#shine)" />
    <path d="M226 58l12 6 12-6-6 10h-12z" fill="#2f7a3c" />
    <circle cx="282" cy="92" r="20" fill="#e2503a" />
    <path d="M272 76l10 5 10-5-5 9h-10z" fill="#2f7a3c" />
    <ellipse cx="170" cy="98" rx="30" ry="18" fill="#b8552b" />
    <ellipse cx="170" cy="92" rx="26" ry="12" fill="#d1682f" />
    <path d="M150 52c18-18 40-12 44 6-18 10-38 8-44-6z" fill="#4f9a55" />
    <defs>
      <radialGradient id="shine" cx="35%" cy="30%">
        <stop offset="0" stopColor="#fff" stopOpacity=".5" />
        <stop offset=".5" stopColor="#fff" stopOpacity="0" />
      </radialGradient>
    </defs>
  </svg>
);
