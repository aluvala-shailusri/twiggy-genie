import type { ReactNode } from "react";
import { PlateIcon } from "./Icons";

export function LoadingState({ label, count = 4 }: { label: string; count?: number }) {
  return (
    <div role="status">
      <span className="visually-hidden">{label}</span>
      <div className="grid dish-grid" aria-hidden="true">
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="card skeleton">
            <div className="card-media shimmer" />
            <div className="card-body">
              <span className="shimmer line" />
              <span className="shimmer line short" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

type MessageProps = { title: string; children: ReactNode; action?: { label: string; onClick: () => void } };

const Message = ({ title, children, action, role }: MessageProps & { role: "status" | "alert" }) => (
  <div className={`state ${role === "alert" ? "is-error" : ""}`} role={role}>
    <PlateIcon />
    <h2>{title}</h2>
    <p>{children}</p>
    {action && (
      <button type="button" className="button" onClick={action.onClick}>
        {action.label}
      </button>
    )}
  </div>
);

export const EmptyState = (props: MessageProps) => <Message role="status" {...props} />;
export const ErrorState = (props: MessageProps) => <Message role="alert" {...props} />;
