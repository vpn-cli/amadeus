/** Shared class names. They use only design tokens (see src/styles/tokens.css). */

export const buttonPrimary =
  "inline-flex items-center justify-center gap-2 rounded-pill bg-accent px-7 py-3.5 text-base font-semibold text-accent-ink shadow-accent transition-colors duration-(--duration-base) ease-out-soft hover:bg-text disabled:cursor-not-allowed disabled:opacity-40";

export const buttonSecondary =
  "inline-flex items-center justify-center gap-2 rounded-pill border border-line bg-surface px-5 py-2.5 text-sm font-medium text-text transition-colors duration-(--duration-base) ease-out-soft hover:border-muted disabled:cursor-not-allowed disabled:opacity-40";

export const buttonQuiet =
  "inline-flex items-center gap-2 rounded-pill px-3 py-1.5 text-sm font-medium text-muted transition-colors duration-(--duration-base) ease-out-soft hover:text-text disabled:cursor-not-allowed disabled:opacity-40";

export const panel = "rounded-lg border border-line bg-surface shadow-raised";

export const eyebrow = "font-mono text-xs text-muted";
