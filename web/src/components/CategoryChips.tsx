type Props = { label: string; options: readonly string[]; selected: string; onSelect: (option: string) => void };

export function CategoryChips({ label, options, selected, onSelect }: Props) {
  return (
    <div className="chips" role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option} type="button" className="chip" aria-pressed={option === selected} onClick={() => onSelect(option)}>
          {option}
        </button>
      ))}
    </div>
  );
}
