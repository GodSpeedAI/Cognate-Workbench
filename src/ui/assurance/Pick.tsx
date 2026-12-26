/** @jsxImportSource react */
import type { ReactNode } from "react";
import { MenuSelect } from "../shell/MenuSelect.tsx";

export interface Choice { readonly value: string; readonly label: string; readonly group?: string }
/** A named choice out of a list, in the app's own menu. */
export const Pick = ({ label, value, options, onPick }: { readonly label: string; readonly value: string; readonly options: readonly Choice[]; readonly onPick: (value: string) => void }): ReactNode =>
  <div className="as-field"><span aria-hidden="true">{label}</span><MenuSelect variant="field" placement="down" ariaLabel={label} value={value} options={options} onPick={onPick} /></div>;
