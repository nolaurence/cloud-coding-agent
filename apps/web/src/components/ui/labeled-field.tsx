import type { ReactNode } from "react";
import { Field, FieldLabel } from "@/components/ui/field";

export function LabeledField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Field className="gap-1.5">
      <FieldLabel className="w-full flex-col items-stretch gap-1.5 text-xs text-muted-foreground has-data-checked:border-transparent has-data-checked:bg-transparent dark:has-data-checked:border-transparent dark:has-data-checked:bg-transparent">
        <span>{label}</span>
        {children}
      </FieldLabel>
    </Field>
  );
}
