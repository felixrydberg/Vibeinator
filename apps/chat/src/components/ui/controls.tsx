import type { ComponentProps, ReactNode, ReactElement } from "react";
import { Button as Primitive } from "@base-ui/react/button";
import { Input as Field } from "@base-ui/react/input";
import { Dialog } from "@base-ui/react/dialog";
import { Tooltip } from "@base-ui/react/tooltip";
import { Checkbox as Check } from "@base-ui/react/checkbox";
import { IconX, IconCheck } from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.ts";
export { cn };
const button = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-sm border border-transparent text-ui-sm font-medium transition-colors duration-100 disabled:opacity-45 active:enabled:bg-accent active:enabled:text-foreground [&_svg:not([class*=size-])]:size-3.5",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/85",
        outline: "bg-card border-input hover:bg-muted",
        ghost: "hover:bg-accent",
        destructive: "text-destructive border-destructive/25 hover:bg-destructive/10",
      },
      size: { sm: "h-7 px-2.5", xs: "h-6 px-2 text-[11px]", icon: "size-7 p-0" },
    },
    defaultVariants: { variant: "outline", size: "sm" },
  },
);
export function Button({
  variant,
  size,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & VariantProps<typeof button>) {
  return <Primitive type={type} className={cn(button({ variant, size }), className)} {...props} />;
}
const field =
  "min-w-0 w-full rounded-sm border border-input bg-card px-2 text-ui-sm placeholder:text-muted-foreground/80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-55";
export function Input({ className, ...props }: ComponentProps<"input">) {
  return <Field className={cn(field, "h-7", className)} {...props} />;
}
export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select className={cn(field, "h-7", className)} {...props} />;
}
export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(field, "resize-y py-2", className)} {...props} />;
}
export function Checkbox({
  className,
  ...props
}: Omit<Check.Root.Props, "className"> & { className?: string }) {
  return (
    <Check.Root
      data-slot="checkbox"
      className={cn(
        "relative inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center rounded-[4px] border border-ring/60 bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 data-disabled:opacity-50 data-checked:border-primary data-checked:bg-primary",
        className,
      )}
      {...props}
    >
      <Check.Indicator className="absolute inset-0 flex items-center justify-center text-primary-foreground">
        <IconCheck size={12} stroke={3} />
      </Check.Indicator>
    </Check.Root>
  );
}
export function Hint({
  label,
  children,
  side,
  align,
  popupClassName,
}: {
  label: ReactNode;
  children: ReactElement;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  popupClassName?: string;
}) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner side={side} align={align} sideOffset={6} className="z-80">
          <Tooltip.Popup
            className={cn(
              popupClassName
                ? "text-ui-sm"
                : "rounded-sm bg-primary px-2 py-1 text-[11px] text-primary-foreground shadow-sm",
              popupClassName,
            )}
          >
            {label}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
export function Modal({
  open,
  onClose,
  title,
  id,
  children,
  className,
  headerClassName,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  id: string;
  children: ReactNode;
  className?: string;
  headerClassName?: string;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(v) => {
        if (!v) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/30 transition-opacity duration-100 data-starting-style:opacity-0 data-ending-style:opacity-0" />
        <Dialog.Popup
          id={id}
          className={cn(
            "fixed top-1/2 left-1/2 z-50 max-h-[94dvh] w-[480px] max-w-[96vw] -translate-1/2 overflow-auto rounded-xl border bg-card p-5 text-ui shadow-xl transition-[opacity,scale] duration-100 outline-none data-starting-style:scale-[.99] data-starting-style:opacity-0 data-ending-style:opacity-0",
            className,
          )}
        >
          <div className={cn("mb-4 flex items-center justify-between gap-2", headerClassName)}>
            <Dialog.Title className="text-[15px] font-semibold tracking-tight">
              {title}
            </Dialog.Title>
            <Dialog.Close
              aria-label="Dismiss"
              className="grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-accent"
            >
              <IconX size={15} />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
