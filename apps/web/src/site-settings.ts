const filingMode = import.meta.env.VITE_LUMO_FILING_MODE !== "false";

export const publicPlatformFeatures =
  !filingMode && import.meta.env.VITE_LUMO_PUBLIC_PLATFORM_FEATURES === "true";

export const publicMarketplace =
  !filingMode && import.meta.env.VITE_LUMO_PUBLIC_MARKETPLACE === "true";

export const publicSponsorLink =
  !filingMode && import.meta.env.VITE_LUMO_PUBLIC_SPONSOR_LINK === "true";

export const adminUrl =
  import.meta.env.VITE_LUMO_ADMIN_URL ||
  (import.meta.env.DEV && ["localhost", "127.0.0.1"].includes(window.location.hostname)
    ? `${window.location.protocol}//${window.location.hostname}:1431/`
    : "/admin/");
