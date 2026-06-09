import { useState } from "react";
import { Outlet } from "react-router-dom";
import Sidebar, { SIDEBAR_EXPANDED, SIDEBAR_COLLAPSED } from "@/components/Sidebar";
import { GlobalSearch } from "@/components/GlobalSearch";
import { PeriodProvider } from "@/context/PeriodContext";
import { WizardProvider } from "@/context/WizardContext";
import NextPeriodWizard from "@/components/wizard/NextPeriodWizard";
import ResumeWizardChip from "@/components/wizard/ResumeWizardChip";
import { JiraTicketPanelProvider } from "@/components/JiraTicketPanel";

/**
 * App shell — ported from src/components/ClientLayout.tsx. The next-auth
 * SessionProvider wrapper is dropped (auth is the AuthGate in main.tsx); the
 * nested data/UI providers are preserved verbatim so layout + chrome are
 * identical. `children` → react-router <Outlet/>.
 */
export default function AppLayout() {
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const marginLeft = sidebarCollapsed ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED;

  return (
    <PeriodProvider>
      <WizardProvider>
        <JiraTicketPanelProvider>
          <Sidebar collapsed={sidebarCollapsed} onToggle={() => setSidebarCollapsed((c) => !c)} />
          <GlobalSearch />
          <main
            className="main-content"
            style={{
              marginLeft,
              width: `calc(100% - ${marginLeft}px)`,
              transition:
                "margin-left 0.25s cubic-bezier(0.2, 0.8, 0.2, 1), width 0.25s cubic-bezier(0.2, 0.8, 0.2, 1)",
            }}
          >
            <Outlet />
          </main>
          <NextPeriodWizard />
          <ResumeWizardChip />
        </JiraTicketPanelProvider>
      </WizardProvider>
    </PeriodProvider>
  );
}
