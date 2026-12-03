import { DEFECT_FLAGS, type DefectFlag } from '../../lib/types';

/** "Incomplete" / "Latent defect" tick boxes: a defect type, separate from severity; either, both or neither. */
export function DefectTicks({ value, onChange, disabled }: {
  value: Partial<Record<DefectFlag, boolean>>; onChange(flag: DefectFlag, on: boolean): void; disabled?: boolean;
}) {
  return (
    <fieldset className="defect-ticks">
      <legend>Defect type</legend>
      {DEFECT_FLAGS.map((d) => (
        <label key={d.key} className="inline">
          <input type="checkbox" checked={!!value[d.key]} disabled={disabled} onChange={(e) => onChange(d.key, e.target.checked)} /> {d.label}
        </label>
      ))}
    </fieldset>
  );
}
