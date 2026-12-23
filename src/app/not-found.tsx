import Link from "next/link";
import { EmptyState } from "@/components/states";

export default function NotFound() {
  return (
    <div style={{ marginTop: 40 }}>
      <EmptyState
        title="Not found"
        hint="The page or resource you requested does not exist."
      />
      <div style={{ textAlign: "center", marginTop: 16 }}>
        <Link href="/" className="link-accent small">
          ← Back to overview
        </Link>
      </div>
    </div>
  );
}