import { STATUSES, type Order, type Status } from "../api/orders";

export const STATUS_LABEL: Record<Status, string> = {
  PLACED: "Order placed",
  ACCEPTED: "Accepted by the restaurant",
  PREPARING: "Being prepared",
  OUT_FOR_DELIVERY: "Out for delivery",
  DELIVERED: "Delivered",
  CANCELLED: "Cancelled",
};

export const TERMINAL = new Set<Status>(["DELIVERED", "CANCELLED"]);

/** Written in the API's own words: cancelling is allowed until the order is out for delivery. */
export const CANCELLABLE = new Set<Status>(["PLACED", "ACCEPTED", "PREPARING"]);

export const when = (iso: string) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

export const StatusBadge = ({ status }: { status: Status }) => <span className={`status-badge is-${status.toLowerCase()}`}>{STATUS_LABEL[status]}</span>;

/**
 * The steps the server has recorded, with their times, followed by the steps still to come with no
 * times at all: a time is shown only if the server gave one.
 */
export function Timeline({ order }: { order: Order }) {
  const at = new Map(order.timeline.map((event) => [event.status, event.at]));
  const cancelled = order.status === "CANCELLED";
  const steps: Status[] = cancelled ? [...order.timeline.map((e) => e.status)].filter((s, i, all) => all.indexOf(s) === i) : [...STATUSES];
  return (
    <ol className="timeline" aria-label="Order progress">
      {steps.map((step) => {
        const time = at.get(step);
        const current = step === order.status;
        return (
          <li key={step} className={time ? (current ? "is-current" : "is-done") : "is-todo"} aria-current={current ? "step" : undefined}>
            <span className="dot" aria-hidden="true" />
            <span className="step-name">
              {STATUS_LABEL[step]}
              {!time && <span className="visually-hidden"> (not reached yet)</span>}
            </span>
            {time && <time dateTime={time}>{when(time)}</time>}
          </li>
        );
      })}
    </ol>
  );
}
