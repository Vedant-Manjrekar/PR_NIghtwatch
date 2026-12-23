import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "PR Nightwatch · Nightly Reports",
    template: "%s · PR Nightwatch",
  },
  description:
    "Public read-only Nightly Reports for PR Nightwatch autonomous PR monitoring and repair.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <div className="public-shell">
          <header className="public-header">
            <div className="public-header-inner">
              <Link href="/" className="brand">
                <span className="brand-dot" aria-hidden="true" />
                <span>PR Nightwatch</span>
              </Link>
              <span className="header-tag">Public Nightly Reports</span>
            </div>
          </header>
          <main className="public-main">{children}</main>
          <footer className="public-footer">
            <span>
              Sanitized static report snapshot · Read-only public view
            </span>
          </footer>
        </div>
      </body>
    </html>
  );
}
