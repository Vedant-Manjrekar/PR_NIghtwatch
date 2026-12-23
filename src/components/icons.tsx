import type { SVGProps } from "react";

/** Minimal inline icon set (16px, stroke-based) — no icon library dependency. */

function base(props: SVGProps<SVGSVGElement>): SVGProps<SVGSVGElement> {
  return {
    width: 16,
    height: 16,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    ...props,
  };
}

export function IconOverview(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1" />
      <rect x="9" y="1.5" width="5.5" height="5.5" rx="1" />
      <rect x="1.5" y="9" width="5.5" height="5.5" rx="1" />
      <rect x="9" y="9" width="5.5" height="5.5" rx="1" />
    </svg>
  );
}

export function IconPullRequest(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <circle cx="4" cy="3.5" r="2" />
      <circle cx="4" cy="12.5" r="2" />
      <circle cx="12" cy="3.5" r="2" />
      <path d="M4 5.5v5" />
      <path d="M12 5.5v2a3 3 0 0 1-3 3H6.5" />
    </svg>
  );
}

export function IconAgents(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <rect x="3" y="5" width="10" height="7" rx="2" />
      <path d="M8 5V2.5" />
      <circle cx="8" cy="2" r="0.8" />
      <path d="M6 8.5h.01M10 8.5h.01" />
    </svg>
  );
}

export function IconWorkflow(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <circle cx="3.5" cy="3.5" r="2" />
      <circle cx="12.5" cy="8" r="2" />
      <circle cx="3.5" cy="12.5" r="2" />
      <path d="M5.5 3.5h3a2 2 0 0 1 2 2v.5" />
      <path d="M10.5 9.5 5.5 12" />
    </svg>
  );
}

export function IconApprovals(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <path d="M8 1.5 13.5 4v4c0 3.2-2.3 5.4-5.5 6.5C4.8 13.4 2.5 11.2 2.5 8V4L8 1.5Z" />
      <path d="m5.8 8 1.6 1.6 2.8-3" />
    </svg>
  );
}

export function IconReliability(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <path d="M1.5 8h3l2-4.5 3 9 2-4.5h3" />
    </svg>
  );
}

export function IconLogs(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <path d="M3 2.5h10v11l-2.5-1.5-2.5 1.5-2.5-1.5L3 13.5v-11Z" />
      <path d="M6 6h4M6 9h4" />
    </svg>
  );
}

export function IconSettings(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 1.8v1.6M8 12.6v1.6M14.2 8h-1.6M3.4 8H1.8M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1M12.4 12.4l-1.1-1.1M4.7 4.7 3.6 3.6" />
    </svg>
  );
}

export function IconMoon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <path d="M13.5 9.5A5.8 5.8 0 0 1 6.5 2.5a5.8 5.8 0 1 0 7 7Z" />
    </svg>
  );
}

export function IconMenu(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base(props)}>
      <path d="M2 4h12M2 8h12M2 12h12" />
    </svg>
  );
}

export function IconExternal(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...base({ width: 12, height: 12, ...props })}>
      <path d="M6 2.5H2.5v11h11V10" />
      <path d="M9 2h5v5M14 2 7 9" />
    </svg>
  );
}