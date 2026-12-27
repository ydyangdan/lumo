// shadcn/ui New York primitives, adapted to the workspace's Less pipeline.
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "@radix-ui/react-slot";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import * as Tabs from "@radix-ui/react-tabs";
import { Check, Laptop, LoaderCircle, Moon, Search, Sun } from "lucide-react";
import type { ComponentProps } from "react";
import { setThemePreference, themePreferences, useThemePreference } from "./theme";

const buttonVariants = cva("lumo-button web-button", {
  variants: {
    variant: {
      default: "web-button-primary",
      outline: "web-button-outline",
      ghost: "web-button-ghost",
      destructive: "web-button-destructive",
    },
    size: { default: "", sm: "web-button-sm", lg: "web-button-lg", icon: "web-button-icon" },
  },
  defaultVariants: { variant: "ghost", size: "default" },
});

export function Button({
  asChild = false,
  className,
  variant,
  size,
  loading = false,
  disabled,
  children,
  type,
  ...props
}: ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & { asChild?: boolean; loading?: boolean }) {
  const Comp = asChild ? Slot : "button";
  const classes = buttonVariants({ variant, size, className });
  if (asChild) {
    return (
      <Comp data-slot="button" className={classes} {...props}>
        {children}
      </Comp>
    );
  }
  return (
    <button
      {...props}
      data-slot="button"
      className={classes}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || props["aria-busy"]}
    >
      {loading && <LoaderCircle size={14} className="lumo-button-spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

export function Input({ className = "", ...props }: ComponentProps<"input">) {
  return <input data-slot="input" className={`lumo-input web-input ${className}`} {...props} />;
}

export function SearchInput({ className = "", ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <label className={`lumo-composite-field lumo-search-input ${className}`}>
      <Search size={15} aria-hidden="true" />
      <Input {...props} type="search" className="lumo-composite-input" />
    </label>
  );
}

export function TabsList({ className = "", ...props }: ComponentProps<typeof Tabs.List>) {
  return <Tabs.List data-slot="tabs-list" className={`web-tabs-list ${className}`} {...props} />;
}

export function TabsTrigger({ className = "", ...props }: ComponentProps<typeof Tabs.Trigger>) {
  return (
    <Tabs.Trigger data-slot="tabs-trigger" className={`web-tabs-trigger ${className}`} {...props} />
  );
}

export { Root as Tabs, Content as TabsContent } from "@radix-ui/react-tabs";

const themeIcons = { system: Laptop, light: Sun, dark: Moon };

export function ThemeSelect({
  localize = (chinese) => chinese,
}: {
  localize?: (chinese: string, english: string) => string;
}) {
  const preference = useThemePreference();
  const label = localize("外观主题", "Appearance");
  const labels = {
    system: localize("跟随系统", "System"),
    light: localize("亮色", "Light"),
    dark: localize("暗色", "Dark"),
  };
  const CurrentIcon = themeIcons[preference];
  return (
    <Dropdown.Root>
      <Dropdown.Trigger asChild>
        <Button type="button" size="icon" className="web-theme-trigger" aria-label={label}>
          <CurrentIcon size={17} aria-hidden="true" />
        </Button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content className="web-dropdown" align="end" sideOffset={7} collisionPadding={12}>
          <Dropdown.Label className="web-dropdown-label">{label}</Dropdown.Label>
          <Dropdown.RadioGroup value={preference}>
            {themePreferences.map((value) => {
              const Icon = themeIcons[value];
              return (
                <Dropdown.RadioItem
                  key={value}
                  value={value}
                  className="web-dropdown-item"
                  onSelect={() => setThemePreference(value)}
                >
                  <Icon size={16} aria-hidden="true" />
                  {labels[value]}
                  <Dropdown.ItemIndicator className="web-dropdown-indicator">
                    <Check size={15} aria-hidden="true" />
                  </Dropdown.ItemIndicator>
                </Dropdown.RadioItem>
              );
            })}
          </Dropdown.RadioGroup>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}

export {
  Root as Collapsible,
  Trigger as CollapsibleTrigger,
  Content as CollapsibleContent,
} from "@radix-ui/react-collapsible";
export { Select } from "./select";
export { Checkbox, Slider, Textarea, Empty, ErrorState, MessageFeedback } from "./controls";
export {
  Root as DropdownMenu,
  Trigger as DropdownMenuTrigger,
  Content as DropdownMenuContent,
  Portal as DropdownMenuPortal,
  Item as DropdownMenuItem,
} from "@radix-ui/react-dropdown-menu";
