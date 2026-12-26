import { useId, useRef } from "react";
import { CloseIcon, SearchIcon } from "./Icons";

type Props = { label: string; placeholder: string; value: string; onChange: (value: string) => void };

export function SearchInput({ label, placeholder, value, onChange }: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="search" role="search">
      <label className="visually-hidden" htmlFor={id}>
        {label}
      </label>
      <SearchIcon />
      <input
        ref={input}
        id={id}
        type="search"
        autoComplete="off"
        maxLength={80}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange("");
            input.current?.focus();
          }}
        >
          <CloseIcon />
        </button>
      )}
    </div>
  );
}
