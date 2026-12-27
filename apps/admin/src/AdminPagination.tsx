import { useWebsiteLanguage } from "@lumo/web-shared/language";
import { Button, Select } from "@lumo/web-shared/primitives";
import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Ellipsis } from "lucide-react";
import "./admin-pagination.less";

export const DEFAULT_PAGE_SIZE = 10;
const sizes = [DEFAULT_PAGE_SIZE, 20, 50, 100];

type PaginationProps = {
  total: number;
  page: number;
  pageSize: number;
  onChange: (page: number, pageSize: number) => void;
  disabled?: boolean;
  label?: string;
};

export function AdminPagination({
  total,
  page,
  pageSize,
  onChange,
  disabled,
  label,
}: PaginationProps) {
  const { t } = useWebsiteLanguage();
  if (!total) return null;
  const last = Math.ceil(total / pageSize);
  const start = last <= 7 ? 1 : Math.max(1, Math.min(page - 2, last - 4));
  const end = last <= 7 ? last : start + 4;
  const changePage = (value: number) => onChange(value, pageSize);
  const pageButton = (value: number) => (
    <Button
      key={value}
      type="button"
      disabled={disabled}
      aria-label={t(`第 ${value} 页`, `Page ${value}`)}
      aria-current={value === page ? "page" : undefined}
      onClick={() => changePage(value)}
    >
      {value}
    </Button>
  );
  return (
    <nav className="admin-pagination" aria-label={label ?? t("分页", "Pagination")}>
      <span className="admin-pagination-total">
        {t(`共 ${total} 条`, `${total} ${total === 1 ? "item" : "items"}`)}
      </span>
      <div className="admin-pagination-controls">
        <div className="admin-pagination-pages">
          <Button
            type="button"
            disabled={disabled || page <= 1}
            aria-label={t("上一页", "Previous page")}
            onClick={() => changePage(page - 1)}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </Button>
          {start > 1 && pageButton(1)}
          {start > 2 && (
            <Button
              type="button"
              className="pagination-jump"
              disabled={disabled}
              aria-label={t("向前跳转 5 页", "Go back 5 pages")}
              onClick={() => changePage(Math.max(1, page - 5))}
            >
              <Ellipsis size={16} aria-hidden="true" />
            </Button>
          )}
          {Array.from({ length: end - start + 1 }, (_, index) => pageButton(start + index))}
          {end < last - 1 && (
            <Button
              type="button"
              className="pagination-jump"
              disabled={disabled}
              aria-label={t("向后跳转 5 页", "Go forward 5 pages")}
              onClick={() => changePage(Math.min(last, page + 5))}
            >
              <Ellipsis size={16} aria-hidden="true" />
            </Button>
          )}
          {end < last && pageButton(last)}
          <Button
            type="button"
            disabled={disabled || page >= last}
            aria-label={t("下一页", "Next page")}
            onClick={() => changePage(page + 1)}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </Button>
        </div>
        <Select
          className="admin-pagination-size"
          label={t("每页条数", "Items per page")}
          value={String(pageSize)}
          disabled={disabled}
          options={sizes.map((size) => ({
            value: String(size),
            label: t(`${size} 条/页`, `${size} / page`),
          }))}
          onValueChange={(value) => onChange(1, Number(value))}
        />
      </div>
    </nav>
  );
}

export function useListPagination<T>(rows: T[], resetKey = "") {
  const [cursor, setCursor] = useState({ page: 1, pageSize: DEFAULT_PAGE_SIZE, resetKey });
  const { pageSize } = cursor;
  const last = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = cursor.resetKey === resetKey ? Math.min(cursor.page, last) : 1;
  useEffect(() => {
    if (cursor.page !== page || cursor.resetKey !== resetKey)
      setCursor({ page, pageSize, resetKey });
  }, [cursor.page, cursor.resetKey, page, pageSize, resetKey]);
  const changePage = (next: number, size = pageSize) =>
    setCursor({ page: next, pageSize: size, resetKey });
  return {
    items: rows.slice((page - 1) * pageSize, page * pageSize),
    pagination: { total: rows.length, page, pageSize, onChange: changePage },
    changePage,
  };
}
