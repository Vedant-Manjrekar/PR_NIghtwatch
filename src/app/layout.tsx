import type { Metadata } from "next";
import { countPendingApprovals } from "@/lib/dashboard/data";
import { Sidebar } from "@/components/sidebar";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "PR Nightwatch",
    template: "%s · PR Nightwatch",
  },
  description:
    "Autonomous GitHub PR monitoring, investigation, repair, and human-approved push dashboard.",
};

export const dynamic = "force-dynamic";

function pendingApprovalCount(): number {
  try {
    return countPendingApprovals();
  } catch {
    return 0;
  }
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <div className="app-shell">
          <Sidebar pendingApprovals={pendingApprovalCount()} />
          <main className="app-main">{children}</main>
        </div>
      </body>
    </html>
  );
}