import type { JSX } from "preact";

export type IconName =
  | "check"
  | "alert"
  | "clock"
  | "question"
  | "pause"
  | "shield"
  | "pr"
  | "commit"
  | "terminal"
  | "consult"
  | "transfer"
  | "clip"
  | "archive"
  | "copy"
  | "close"
  | "chevronDown"
  | "columns"
  | "refresh"
  | "dot"
  | "eye"
  | "search"
  | "compass"
  | "spark";

export interface IconProps {
  name: IconName;
  size?: number;
  label?: string;
}

/**
 * Craft #6: Pure monochrome stroke SVG icon set so status and action affordances render
 * identically across Windows 10/11 DPI scales without emoji font inconsistencies.
 */
export function Icon({ name, size = 14, label }: IconProps): JSX.Element {
  const ariaProps = label
    ? { role: "img" as const, "aria-label": label }
    : { "aria-hidden": "true" as const };

  return (
    <svg
      className="svg-icon"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...ariaProps}
    >
      {renderPath(name)}
    </svg>
  );
}

function renderPath(name: IconName): JSX.Element {
  switch (name) {
    case "check":
      return <path d="M3 8.5L6.3 11.8L13 4.5" />;
    case "alert":
      return (
        <>
          <path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" />
          <path d="M8 6.3V9.3" />
          <circle cx="8" cy="11.4" r="0.5" fill="currentColor" />
        </>
      );
    case "clock":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M8 4.8V8.2L10.5 9.8" />
        </>
      );
    case "question":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M6.4 6.2C6.6 5.2 7.5 4.8 8.3 4.9C9.2 5 9.8 5.7 9.6 6.6C9.4 7.5 8.1 7.8 8 8.9" />
          <circle cx="8" cy="11.3" r="0.5" fill="currentColor" />
        </>
      );
    case "pause":
      return (
        <>
          <rect x="4.2" y="3.2" width="2.4" height="9.6" rx="0.6" />
          <rect x="9.4" y="3.2" width="2.4" height="9.6" rx="0.6" />
        </>
      );
    case "shield":
      return <path d="M8 2L13 4.1V8.2C13 11.2 10.9 13.4 8 14.3C5.1 13.4 3 11.2 3 8.2V4.1L8 2Z" />;
    case "pr":
      return (
        <>
          <circle cx="4.5" cy="4" r="1.7" />
          <circle cx="4.5" cy="12" r="1.7" />
          <circle cx="11.5" cy="12" r="1.7" />
          <path d="M4.5 5.7V10.3" />
          <path d="M11.5 10.3V6.5C11.5 5.1 10.5 4 9 4H7.5" />
        </>
      );
    case "commit":
      return (
        <>
          <circle cx="8" cy="8" r="2.4" />
          <path d="M1.8 8H5.6" />
          <path d="M10.4 8H14.2" />
        </>
      );
    case "terminal":
      return (
        <>
          <rect x="2" y="2.8" width="12" height="10.4" rx="1.6" />
          <path d="M4.6 6.2L6.8 8L4.6 9.8" />
          <path d="M8.2 10H11.2" />
        </>
      );
    case "consult":
      return <path d="M2.5 3.5H13.5V10.5H6.2L3 13V10.5H2.5V3.5Z" />;
    case "transfer":
      return (
        <>
          <path d="M3 5.5H12.8L10.3 3" />
          <path d="M13 10.5H3.2L5.7 13" />
        </>
      );
    case "clip":
      return <path d="M10.8 4.8L5.9 9.7C5.1 10.5 3.8 10.5 3 9.7C2.2 8.9 2.2 7.6 3 6.8L8.4 1.4C9.7 0.1 11.8 0.1 13.1 1.4C14.4 2.7 14.4 4.8 13.1 6.1L7.6 11.6" />;
    case "archive":
      return (
        <>
          <rect x="2.2" y="3" width="11.6" height="2.6" rx="0.7" />
          <path d="M3.2 5.6V12.4C3.2 13 3.7 13.4 4.2 13.4H11.8C12.3 13.4 12.8 13 12.8 12.4V5.6" />
          <path d="M6.4 8.5H9.6" />
        </>
      );
    case "copy":
      return (
        <>
          <rect x="5.4" y="5.4" width="8" height="8" rx="1.2" />
          <path d="M3.4 10.6H2.8C2.2 10.6 1.8 10.2 1.8 9.6V2.8C1.8 2.2 2.2 1.8 2.8 1.8H9.6C10.2 1.8 10.6 2.2 10.6 2.8V3.4" />
        </>
      );
    case "close":
      return (
        <>
          <path d="M4 4L12 12" />
          <path d="M12 4L4 12" />
        </>
      );
    case "chevronDown":
      return <path d="M4.2 6.2L8 10L11.8 6.2" />;
    case "columns":
      return (
        <>
          <rect x="2" y="2.6" width="12" height="10.8" rx="1.4" />
          <path d="M7.2 2.6V13.4" />
        </>
      );
    case "refresh":
      return (
        <>
          <path d="M13.2 4.2V7.6H9.8" />
          <path d="M12.8 7.4C12.1 4.9 9.8 3.2 7.2 3.5C4.5 3.8 2.6 6.1 2.8 8.8C3 11.4 5.3 13.3 8 13.2C10 13.1 11.7 11.9 12.5 10.2" />
        </>
      );
    case "dot":
      return <circle cx="8" cy="8" r="3.4" fill="currentColor" stroke="none" />;
    case "eye":
      return (
        <>
          <path d="M1.6 8C3 5 5.3 3.6 8 3.6C10.7 3.6 13 5 14.4 8C13 11 10.7 12.4 8 12.4C5.3 12.4 3 11 1.6 8Z" />
          <circle cx="8" cy="8" r="2.1" />
        </>
      );
    case "search":
      return (
        <>
          <circle cx="7.2" cy="7.2" r="4.4" />
          <path d="M10.5 10.5L13.8 13.8" />
        </>
      );
    case "compass":
      return (
        <>
          <circle cx="8" cy="8" r="5.8" />
          <path d="M10.8 5.2L9.2 9.2L5.2 10.8L6.8 6.8L10.8 5.2Z" />
        </>
      );
    case "spark":
      return (
        <path d="M8 1.8L9.6 6.4L14.2 8L9.6 9.6L8 14.2L6.4 9.6L1.8 8L6.4 6.4L8 1.8Z" />
      );
  }
}
