export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
  group?: string;
  lang?: string;
}
export const shouldShowSelectSearch = (optionCount: number) => optionCount > 5;
export interface SelectProps {
  value: string;
  onValueChange: (value: string) => void;
  options: SelectOption[];
  label: string;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  scopeKey?: string;
  searchable?: boolean;
  triggerIcon?: ReactElement;
  classes?: { trigger?: string; menu?: string; option?: string };
  onCloseAutoFocus?: Primitive.SelectContentProps["onCloseAutoFocus"];
}

import * as Primitive from "@radix-ui/react-select";
import { Check, ChevronDown, Search } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { useWebsiteLanguage } from "./locale";
export function Select({
  value,
  onValueChange,
  options,
  label,
  disabled,
  className = "",
  placeholder,
  scopeKey,
  classes = {},
  searchable = shouldShowSelectSearch(options.length),
  triggerIcon,
  onCloseAutoFocus,
}: SelectProps) {
  const { t: uiText } = useWebsiteLanguage();
  const trigger = useRef<HTMLButtonElement>(null);
  const selectionId = useId();
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [container, setContainer] = useState<HTMLElement | undefined>(undefined);
  useEffect(() => {
    if (!open || !searchable) return;
    const frame = requestAnimationFrame(() => search.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [open, searchable, query]);
  const token = (value: string) => value || "__lumo_empty";
  const selection = options.find((option) => option.value === value);
  const groups: { label?: string; options: SelectOption[] }[] = [];
  const term = searchable ? query.trim().toLocaleLowerCase() : "";
  for (const option of options.filter(
    (option) =>
      !term ||
      [option.label, option.description, option.group].some((text) =>
        text?.toLocaleLowerCase().includes(term),
      ),
  )) {
    const last = groups.at(-1);
    if (last && last.label === option.group) last.options.push(option);
    else groups.push({ label: option.group, options: [option] });
  }
  return (
    <Primitive.Root
      key={scopeKey}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
        if (next) setContainer(trigger.current?.closest("dialog") || undefined);
      }}
      value={token(value)}
      onValueChange={(value) => onValueChange(value === "__lumo_empty" ? "" : value)}
      disabled={disabled || !options.length}
    >
      <Primitive.Trigger
        data-slot="select-trigger"
        ref={trigger}
        className={`lumo-select-trigger ${classes.trigger || "select-trigger"} ${className}`}
        aria-label={label}
        aria-describedby={triggerIcon ? selectionId : undefined}
      >
        {triggerIcon ? (
          <>
            {triggerIcon}
            <span hidden id={selectionId} lang={selection?.lang}>
              {selection?.label}
            </span>
          </>
        ) : (
          <>
            <span lang={selection?.lang}>
              {selection?.label || (placeholder ?? uiText("选择", "Select"))}
            </span>
            <Primitive.Icon className="lumo-select-icon">
              <ChevronDown size={14} />
            </Primitive.Icon>
          </>
        )}
      </Primitive.Trigger>
      <Primitive.Portal container={container}>
        <Primitive.Content
          data-slot="select-content"
          className={`lumo-select-menu ${classes.menu || "select-content"}`}
          data-searchable={searchable}
          position="popper"
          align="start"
          sideOffset={6}
          collisionPadding={12}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {searchable && (
            <label className="lumo-select-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={search}
                type="search"
                aria-label={uiText(`搜索${label}`, `Search ${label}`)}
                placeholder={uiText("搜索…", "Search…")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") return;
                  event.stopPropagation();
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    event.currentTarget
                      .closest(".lumo-select-menu")
                      ?.querySelector<HTMLElement>('[role="option"]:not([data-disabled])')
                      ?.focus();
                  }
                }}
              />
            </label>
          )}
          {!groups.length && (
            <p className="lumo-select-empty" role="status">
              {uiText("没有匹配的选项", "No matching options")}
            </p>
          )}
          <Primitive.Viewport>
            {groups.map((group) => (
              <Primitive.Group key={group.options[0].value} className="lumo-select-group">
                {group.label && (
                  <Primitive.Label className="lumo-select-label">{group.label}</Primitive.Label>
                )}
                {group.options.map((option) => (
                  <Primitive.Item
                    data-slot="select-item"
                    key={option.value}
                    textValue={option.label}
                    value={token(option.value)}
                    disabled={option.disabled}
                    className={`lumo-select-option ${classes.option || "select-item"}`}
                  >
                    <span className="lumo-select-option-copy">
                      <Primitive.ItemText lang={option.lang}>{option.label}</Primitive.ItemText>
                      {option.description && (
                        <span className="lumo-select-option-description">{option.description}</span>
                      )}
                    </span>
                    <Primitive.ItemIndicator>
                      <Check size={14} />
                    </Primitive.ItemIndicator>
                  </Primitive.Item>
                ))}
              </Primitive.Group>
            ))}
          </Primitive.Viewport>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
