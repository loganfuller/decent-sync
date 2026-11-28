import type { ReactNode } from "react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

/**
 * A segmented control: a few choices in one row, of which at most one is
 * chosen, as a record list's date presets and what a Shot's curves are
 * compared with. Pressing the one chosen gives `onValueChange` an empty
 * value, as none is then chosen: a control that always has a choice ignores
 * it. `label` names it for screen readers.
 */
export function Segmented({
  label,
  value,
  onValueChange,
  className,
  children,
}: {
  label: string;
  value: string;
  onValueChange(value: string): void;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ToggleGroup type="single" aria-label={label} value={value} onValueChange={onValueChange} spacing={0} className={`h-8 gap-0.5 rounded-lg bg-muted p-[3px] ${className ?? ""}`}>
      {children}
    </ToggleGroup>
  );
}

/**
 * One of a segmented control's choices, named by its text or by `aria-label`.
 * The chosen one is a lighter fill in the light theme; in the dark theme,
 * where a fill light enough to stand out would dim its text, it has a border
 * at 3:1 or more against the control's track as well (#751).
 */
export function SegmentedItem({ value, className, children, "aria-label": ariaLabel }: { value: string; className?: string; children: ReactNode; "aria-label"?: string }) {
  return (
    <ToggleGroupItem
      value={value}
      aria-label={ariaLabel}
      className={`h-full min-w-0 rounded-md! px-2.5 text-foreground/60 hover:bg-transparent hover:text-foreground data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm dark:border dark:border-transparent dark:data-[state=on]:border-muted-foreground/80 dark:data-[state=on]:bg-input/30 ${className ?? ""}`}
    >
      {children}
    </ToggleGroupItem>
  );
}
