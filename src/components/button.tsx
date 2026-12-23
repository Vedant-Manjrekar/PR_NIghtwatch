"use client";

export function Button({
  children,
  variant = "secondary",
  size = "default",
  disabled = false,
  loading = false,
  onClick,
  className = "",
  type = "button",
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "default" | "small" | "icon";
  loading?: boolean;
}) {
  const baseClass = "button";
  const variantClass = variant !== "secondary" ? variant : "";
  const sizeClass = size !== "default" ? `small` : "";
  const disabledClass = disabled || loading ? "" : "";

  return (
    <button
      type={type}
      className={`${baseClass} ${variantClass} ${sizeClass} ${className}`.trim()}
      disabled={disabled || loading}
      onClick={onClick}
      {...props}
    >
      {loading ? (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span className="spinner" style={{ width: 14, height: 14 }} />
          {children}
        </span>
      ) : (
        children
      )}
    </button>
  );
}

export const button = Button;