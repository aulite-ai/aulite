import { useState } from "react";
import { NavLink, Outlet } from "react-router-dom";
import { LayoutDashboard, List, Shield, FileText, Settings, Menu, X } from "lucide-react";

const NAV = [
  { to: "/", icon: LayoutDashboard, label: "Overview" },
  { to: "/requests", icon: List, label: "Requests" },
  { to: "/compliance", icon: Shield, label: "Compliance" },
  { to: "/reports", icon: FileText, label: "Reports" },
  { to: "/settings", icon: Settings, label: "Settings" },
];

export function Layout() {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <>
      <div className="flex h-screen">
        <div className="fixed top-0 left-0 right-0 z-30 flex items-center justify-between bg-gray-900 px-4 py-3 lg:hidden">
          <img src="/sidebar-aulite.svg" alt="Aulite" className="h-5" />
          <button onClick={() => setMobileOpen(!mobileOpen)} className="text-gray-300 p-1">
            {mobileOpen ? <X size={22} /> : <Menu size={22} />}
          </button>
        </div>

        {mobileOpen && (
          <div className="fixed inset-0 z-30 bg-black/50 lg:hidden" onClick={() => setMobileOpen(false)} />
        )}

        <nav
          className={`
            fixed inset-y-0 left-0 z-40 w-56 bg-gray-900 text-gray-300 flex flex-col shrink-0
            transform transition-transform duration-200 ease-in-out
            lg:static lg:translate-x-0
            ${mobileOpen ? "translate-x-0" : "-translate-x-full"}
          `}
        >
          <div className="px-4 py-5 flex items-center gap-2">
            <img src="/sidebar-aulite.svg" alt="Aulite" className="h-6" />
          </div>

          <div className="flex-1 px-3 py-2 space-y-0.5">
            {NAV.map(({ to, icon: Icon, label }) => (
              <NavLink
                key={to}
                to={to}
                end={to === "/"}
                onClick={() => setMobileOpen(false)}
                className={({ isActive }) =>
                  `flex items-center gap-2.5 px-3 py-2 rounded-lg text-sm transition-colors ${
                    isActive ? "bg-gray-800 text-white" : "hover:bg-gray-800/50 hover:text-white"
                  }`
                }
              >
                <Icon size={18} />
                <span className="flex-1">{label}</span>
              </NavLink>
            ))}
          </div>

          <div className="px-5 py-4 border-t border-gray-800 text-xs text-gray-600">
            Regulation (EU) 2024/1689
          </div>
        </nav>

        <main className="flex-1 overflow-auto pt-12 lg:pt-0">
          <Outlet />
        </main>
      </div>
    </>
  );
}
