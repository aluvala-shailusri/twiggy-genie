import { useEffect, useState } from "react";
import { listOrders, STATUSES, type Order } from "../api/orders";
import { HttpError } from "../api/http";
import { useAuth } from "../auth/AuthContext";
import { EmptyState, ErrorState, LoadingState } from "../components/States";
import { orderHref } from "../router";
import { StatusBadge, STATUS_LABEL, when } from "./status";

const STEP_SHORT = { PLACED: "Placed", ACCEPTED: "Accepted", PREPARING: "Preparing", OUT_FOR_DELIVERY: "On the way", DELIVERED: "Arrived" } as const;

type Load = { status: "loading" } | { status: "ready"; orders: Order[] } | { status: "error"; error: HttpError };

/** The signed-in visitor's recent orders, each as the server last reported it. */
export function OrdersPage() {
  const auth = useAuth();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => document.getElementById("orders-title")?.focus({ preventScroll: true }), []);
  useEffect(() => {
    let current = true;
    setLoad({ status: "loading" });
    listOrders().then(
      (orders) => current && setLoad({ status: "ready", orders }),
      (raw: unknown) => {
        if (!current) return;
        const error = raw instanceof HttpError ? raw : new HttpError(0, null);
        if (error.unauthenticated) return auth.sessionLost(error);
        setLoad({ status: "error", error });
      },
    );
    return () => {
      current = false;
    };
    // `auth` changes with its own state; only a retry reloads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt]);

  return (
    <div className="page orders-page">
      <header className="menu-head">
        <p className="kicker">Your account</p>
        <h1 id="orders-title" tabIndex={-1}>
          Orders
        </h1>
      </header>
      {load.status === "loading" ? (
        <LoadingState label="Loading your orders" count={3} />
      ) : load.status === "error" ? (
        <ErrorState title={load.error.rateLimited ? "Too many requests" : load.error.network ? "We couldn’t reach the server" : "We couldn’t load your orders"} action={{ label: "Try again", onClick: () => setAttempt((n) => n + 1) }}>
          Nothing was changed. Try again.
        </ErrorState>
      ) : load.orders.length === 0 ? (
        <EmptyState title="No orders yet">
          When you place an order it will appear here. <a href="#/">Find something to eat</a>.
        </EmptyState>
      ) : (
        <>
          <ul className="order-list">
            {load.orders.map((order) => (
              <li key={order.orderId} className="card order-card">
                <div className="card-title">
                  <h2>
                    <a className="card-link" href={orderHref(order.orderId)} aria-label={`${order.restaurant.name}, order from ${when(order.placedAt)}, ${order.status.toLowerCase().replaceAll("_", " ")}`}>
                      {order.restaurant.name}
                    </a>
                  </h2>
                  <StatusBadge status={order.status} />
                </div>
                <p className="meta">
                  <span>{when(order.placedAt)}</span>
                  <span>
                    {order.items.reduce((n, i) => n + i.quantity, 0)} items
                  </span>
                  <span>₹{order.total}</span>
                  <span>
                    Order ID <code className="order-id">{order.orderId}</code>
                  </span>
                </p>
                <p className="allergens">{order.items.map((i) => `${i.quantity} × ${i.name}`).join(", ")}</p>
                {order.status !== "CANCELLED" && (() => {
                  const at = STATUSES.indexOf(order.status as (typeof STATUSES)[number]);
                  return (
                  <ol className="progress" aria-label={`Progress: ${STATUS_LABEL[order.status]}`}>
                    {STATUSES.map((step, index) => (
                      <li key={step} className={index < at ? "is-done" : index === at ? "is-current" : "is-todo"}>
                        <span className="dot" aria-hidden="true" />
                        <span className="step-label">{STEP_SHORT[step]}</span>
                      </li>
                    ))}
                  </ol>
                  );
                })()}
              </li>
            ))}
          </ul>
          {load.orders.length >= 20 && <p className="section-note">Showing your 20 most recent orders.</p>}
        </>
      )}
    </div>
  );
}
