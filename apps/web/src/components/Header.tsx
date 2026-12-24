import { buttonQuiet } from "./ui.js";

export interface HeaderProps {
  readonly echoMode: boolean;
  readonly outputMuted: boolean;
  readonly onToggleMute: () => void;
  readonly onHome?: () => void;
}

function muteLabel(echoMode: boolean, outputMuted: boolean): string {
  if (echoMode) {
    return outputMuted ? "Unmute Echo Output" : "Mute Echo Output";
  }
  return outputMuted ? "Unmute Output" : "Mute Output";
}

function SpeakerIcon({ muted }: { readonly muted: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3.5 8v4h3l4 3.5v-11L6.5 8h-3Z" />
      {muted ? (
        <path d="m13.5 8 4 4m0-4-4 4" />
      ) : (
        <path d="M13.5 7.5a3.5 3.5 0 0 1 0 5M15.5 5.5a6.4 6.4 0 0 1 0 9" />
      )}
    </svg>
  );
}

export function Header({ echoMode, outputMuted, onToggleMute, onHome }: HeaderProps) {
  return (
    <header className="fixed inset-x-0 top-0 z-20 flex items-center justify-between px-gutter py-4 bg-bg/70 backdrop-blur-md">
      {onHome ? (
        <button
          type="button"
          onClick={onHome}
          className="rounded-sm text-base font-semibold tracking-tight text-text"
        >
          Amadeus
        </button>
      ) : (
        <span className="text-base font-semibold tracking-tight text-text">Amadeus</span>
      )}
      <button
        type="button"
        data-testid="mute-toggle-btn"
        aria-pressed={outputMuted}
        onClick={onToggleMute}
        className={buttonQuiet}
      >
        <SpeakerIcon muted={outputMuted} />
        {muteLabel(echoMode, outputMuted)}
      </button>
    </header>
  );
}
