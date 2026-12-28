import { Count } from "@roster-lock/types";
import { InputProps } from "../../../../../utils/react";
import { ToolTipSpan } from "../../../../../components/ToolTip";
import { CountUnknownInput } from "../../../components/CountUnknown";

import tooltip from "./tooltip.md";

// A mandatory piece type's count. Off means any number (the field is removed).
// Turning it on starts at "*", which allows the same - narrow it from there.
export function PieceCountInput(
  { value, onChange }: InputProps<Count | undefined>
){
  return <div>
    <h3><ToolTipSpan tip={tooltip} clickable>Roster Count</ToolTipSpan></h3>
    <label>
      <input
        type="checkbox"
        checked={value !== undefined}
        onChange={(e)=> onChange(e.target.checked ? "*" : undefined)}
      />
      {" Limit how many pieces the roster lists"}
    </label>
    {value !== undefined && <CountUnknownInput value={value} onChange={onChange} />}
  </div>
}
