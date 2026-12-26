import { useAuth } from "../auth/AuthContext";
import { requestNewChat } from "../chat/newChat";
import { useControls, controls } from "../discover/controls";
import { CITIES } from "../food/cuisines";
import { navigate } from "../router";
import { BrandMark } from "./Brand";
import { BoltIcon, CartIcon, CompassIcon, PinIcon, PlusIcon, ProfileIcon, ReceiptIcon, SearchIcon, SettingsIcon, SparkIcon } from "./Icons";
import { CloseIcon } from "./Icons";

type Props = { current: string; cartCount: number | null };

const is = (current: string, ...names: string[]) => (names.includes(current) ? "page" : undefined);

/** The dark rail on the left of a wide screen. On a phone the bottom bar does this job. */
export function Sidebar({ current }: { current: string }) {
  const auth = useAuth();
  const email = auth.account?.email ?? "";
  const signedIn = auth.status === "authenticated";
  return (
    <aside className="sidebar" aria-label="Twiggy Genie">
      <a className="side-brand" href="#/">
        <BrandMark />
        <span className="side-brand-name">
          Twiggy{" "}
          <span>
            Genie<em aria-hidden="true">✦</em>
          </span>
        </span>
      </a>
      <a
        className="side-new"
        href="#/genie"
        onClick={() => {
          requestNewChat();
        }}
      >
        <PlusIcon />
        New Conversation
      </a>
      <nav className="side-nav" aria-label="Main">
        <a href="#/" aria-current={is(current, "home", "menu")}>
          <SearchIcon />
          Discover Restaurants
        </a>
        <a href="#/orders" aria-current={is(current, "orders", "order")}>
          <ReceiptIcon />
          My Orders
        </a>
        <a href="#/profile" aria-current={is(current, "profile", "safety")}>
          <SettingsIcon />
          Preferences
        </a>
      </nav>
      <div className="side-mcp">
        <BoltIcon />
        <p>
          <strong>Connected via MCP</strong>
          <span>8 tools available</span>
        </p>
        <span className="live-dot" aria-hidden="true" />
      </div>
      <p className="side-script" aria-hidden="true">
        Good food.
        <br />
        Zero friction.
      </p>
      {signedIn ? (
        <a className="side-user" href="#/profile" aria-label={`Your profile, ${email}`}>
          <span className="avatar" aria-hidden="true">
            {(email[0] ?? "?").toUpperCase()}
          </span>
          <span className="side-user-name">{email.split("@")[0]}</span>
        </a>
      ) : (
        <a className="side-user" href="#/signin" aria-label="Sign in to Twiggy Genie" aria-current={is(current, "signin", "signup")}>
          <span className="avatar" aria-hidden="true">
            <ProfileIcon />
          </span>
          <span className="side-user-name">Sign in</span>
        </a>
      )}
    </aside>
  );
}

/** Search, city and the cart and profile shortcuts. Search and city are the discovery filters, wherever you are. */
export function Topbar({ signedIn, current, cartCount }: Props & { signedIn: boolean }) {
  const { q, city } = useControls();
  const toDiscovery = () => {
    if (current !== "home") navigate({ name: "home" });
  };
  return (
    <header className="topbar">
      <a className="brand" href="#/">
        <span className="brand-mark" aria-hidden="true">
          <SparkIcon />
        </span>
        Twiggy <em>Genie</em>
      </a>
      <div className="top-search search" role="search">
        <label className="visually-hidden" htmlFor="top-search">
          Search restaurants and dishes
        </label>
        <SearchIcon />
        <input
          id="top-search"
          type="search"
          autoComplete="off"
          maxLength={80}
          placeholder="Search restaurants, dishes…"
          value={q}
          onChange={(event) => {
            controls.set({ q: event.target.value });
            toDiscovery();
          }}
        />
        {q && (
          <button type="button" aria-label="Clear search" onClick={() => controls.set({ q: "" })}>
            <CloseIcon />
          </button>
        )}
      </div>
      <div className="topbar-actions">
        <label className="city-select">
          <PinIcon />
          <select
            aria-label="City"
            value={city}
            onChange={(event) => {
              controls.set({ city: event.target.value });
              toDiscovery();
            }}
          >
            {CITIES.map((name) => (
              <option key={name}>{name}</option>
            ))}
          </select>
        </label>
        <a
          href="#/cart"
          className="icon-button cart-link"
          aria-label={cartCount ? `Cart, ${cartCount} ${cartCount === 1 ? "item" : "items"}` : "Cart"}
          aria-current={is(current, "cart")}
        >
          <CartIcon />
          {cartCount ? <span className="cart-badge" aria-hidden="true">{cartCount > 99 ? "99+" : cartCount}</span> : null}
        </a>
        <a
          href={signedIn ? "#/profile" : "#/signin"}
          className="icon-button"
          aria-label={signedIn ? "Profile" : "Sign in"}
          aria-current={is(current, "profile", "signin", "signup")}
        >
          <ProfileIcon />
        </a>
      </div>
    </header>
  );
}

/** Phone navigation. CSS shows this instead of the sidebar. */
export function TabBar(props: Props) {
  return (
    <nav className="tabbar" aria-label="Sections">
      <a href="#/" aria-current={is(props.current, "home", "menu")}>
        <CompassIcon />
        Discover
      </a>
      <a href="#/orders" aria-current={is(props.current, "orders", "order")}>
        <ReceiptIcon />
        Orders
      </a>
      <a href="#/genie" aria-current={is(props.current, "genie")}>
        <SparkIcon />
        Genie
      </a>
      <a href="#/cart" aria-current={is(props.current, "cart")}>
        <CartIcon />
        Cart{props.cartCount ? <span className="visually-hidden">, {props.cartCount} items</span> : null}
        {props.cartCount ? <span className="cart-badge" aria-hidden="true">{props.cartCount > 99 ? "99+" : props.cartCount}</span> : null}
      </a>
    </nav>
  );
}
