import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

/**
 * Last-resort boundary: a render crash anywhere shows this dark
 * recovery panel instead of unmounting to a white screen. Reloading
 * re-reads stored state; photos/profiles/edits live server-side.
 */
class RootErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    // Fallback UI below is the recovery path.
  }

  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          minHeight: "100dvh", background: "#333333", color: "#e6e6e6",
          display: "flex", flexDirection: "column", alignItems: "center",
          justifyContent: "center", gap: "12px", padding: "24px",
          textAlign: "center",
          fontFamily: '"Segoe UI", "Avenir Next", system-ui, sans-serif',
        }}
      >
        <p style={{ margin: 0, fontSize: "15px", maxWidth: "420px" }}>
          The editor hit a display problem. Your photos, profiles, and
          edits are stored safely — reload to continue.
        </p>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{
            minHeight: "44px", padding: "0 18px", borderRadius: "4px",
            border: "1px solid #5c5c5c", background: "#4a90d9",
            color: "#ffffff", fontSize: "14px", fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Reload editor
        </button>
      </div>
    );
  }
}

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={spaceQueryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <RootErrorBoundary>
          <App />
        </RootErrorBoundary>
      </div>
    </QueryClientProvider>
  </StrictMode>,
);
