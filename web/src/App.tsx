import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppFooter } from "./components/AppFooter";
import { AppHeader, TabBar } from "./components/Navigation";
import { AuthProvider, useAuth } from "./auth/AuthContext";
import { CartProvider, useCart } from "./cart/CartContext";
import { CartPage } from "./cart/CartPage";
import { ChatPage } from "./chat/ChatPage";
import { CheckoutPage } from "./checkout/CheckoutPage";
import { OrderPage } from "./orders/OrderPage";
import { OrdersPage } from "./orders/OrdersPage";
import { SafetyPage } from "./safety/SafetyPage";
import { AuthPage } from "./auth/AuthPages";
import { DiscoverPage } from "./discover/DiscoverPage";
import { MenuPage } from "./menu/MenuPage";
import { ProfilePage } from "./profile/ProfilePage";
import { LoadingState } from "./components/States";
import { navigate, useRoute, type Route } from "./router";

export function App() {
  return (
    <AuthProvider>
      <CartProvider>
        <Shell />
      </CartProvider>
    </AuthProvider>
  );
}

function Banner() {
  const auth = useAuth();
  if (auth.expired)
    return (
      <p className="banner" role="alert">
        Your session has expired. <a href="#/signin">Sign in again</a>
        <button type="button" onClick={auth.dismissExpired}>
          Dismiss
        </button>
      </p>
    );
  if (auth.status === "unreachable")
    return (
      <p className="banner" role="alert">
        We couldn’t check whether you’re signed in. You can keep browsing.
        <button type="button" onClick={auth.recheck}>
          Retry
        </button>
      </p>
    );
  return null;
}

const PROTECTED = new Set(["profile", "cart", "safety", "checkout", "orders", "order", "genie"]);

function Shell() {
  const auth = useAuth();
  const cart = useCart();
  const [notice, setNotice] = useState("");
  /** Nothing is behind these destinations yet, and pressing one says so. */
  const unavailable = (what: string) => setNotice(`Not available yet: ${what}.`);
  const route = useRoute();
  const home = route.name === "home";

  // Discovery stays mounted once opened, only hidden, so filters, the page and the scroll position
  // are still there when the visitor comes back from a menu.
  const opened = useRef(home);
  if (home) opened.current = true;
  const scroll = useRef(0);
  /** The card link that opened the menu, so going back puts focus where it was. */
  const opener = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (home) {
      window.scrollTo(0, scroll.current);
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
    } else {
      window.scrollTo(0, 0);
    }
    // Only the route's identity matters here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route.name, route.name === "menu" ? route.id : ""]);

  // Remembered continuously, because by the time the address changes the page is already hidden.
  useEffect(() => {
    const remember = () => {
      if (!document.getElementById("discover")?.hidden) scroll.current = window.scrollY;
    };
    window.addEventListener("scroll", remember, { passive: true });
    return () => window.removeEventListener("scroll", remember);
  }, []);

  return (
    <>
      {/* A hash link would change the route, so this moves focus instead. */}
      <a
        className="skip"
        href="#content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        Skip to content
      </a>
      <AppHeader onUnavailable={unavailable} signedIn={auth.status === "authenticated"} current={route.name} cartCount={cart.count} />
      <Banner />
      <main
        id="content"
        tabIndex={-1}
        onClickCapture={(event) => {
          const link = (event.target as HTMLElement).closest<HTMLElement>("[data-menu-link]");
          if (link) opener.current = link;
        }}
      >
        {opened.current && (
          <div id="discover" hidden={!home}>
            <DiscoverPage />
          </div>
        )}
        {route.name === "menu" && <MenuPage key={route.id} id={route.id} />}
        {(route.name === "signin" || route.name === "signup") && <AuthPage key={route.name} mode={route.name} />}
        {PROTECTED.has(route.name) && <Protected route={route} />}
      </main>
      <AppFooter />
      <p className="toast" role="status">
        {notice}
      </p>
      <TabBar onUnavailable={unavailable} current={route.name} cartCount={cart.count} />
    </>
  );
}

/** Profile needs a session. While we find out, nothing is shown; signed out, the visitor is sent to sign in and back. */
function Protected({ route }: { route: Route }) {
  const auth = useAuth();
  const signedOut = auth.status === "anonymous";
  useEffect(() => {
    if (signedOut) {
      auth.returnTo.current = route;
      navigate({ name: "signin" });
    }
  }, [signedOut, auth.returnTo, route]);
  if (auth.status === "authenticated") {
    switch (route.name) {
      case "cart":
        return <CartPage />;
      case "safety":
        return <SafetyPage />;
      case "checkout":
        return <CheckoutPage />;
      case "genie":
        // Keyed by account, so another person's conversations are never carried over.
        return <ChatPage key={auth.account?.email ?? ""} />;
      case "orders":
        return <OrdersPage />;
      case "order":
        return <OrderPage key={route.id} id={route.id} />;
      default:
        return <ProfilePage />;
    }
  }
  if (auth.status === "unreachable") return <p className="page section-note">Sign-in couldn’t be checked. Use Retry above.</p>;
  return <div className="page"><LoadingState label="Checking your sign-in" count={2} /></div>;
}
