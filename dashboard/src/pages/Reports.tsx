import { Activity, FileText, Download, Shield, AlertTriangle } from "lucide-react";
import { downloadReport } from "@/lib/api";
import { useDateRange } from "@/hooks/useDateRange";

const REPORTS = [
  {
    id: "audit" as const,
    title: "Compliance Audit Report",
    article: "Art. 12 — Record-Keeping",
    description: "What was logged in the period: risk distribution, detections with the provisions they relate to, and the checks of the audit trail's integrity.",
    icon: FileText,
    color: "bg-blue-50 text-blue-600 border-blue-200",
  },
  {
    id: "fria" as const,
    title: "Fundamental Rights Impact Assessment",
    article: "Art. 27 — FRIA Draft",
    description: "Draft along the six elements of Art. 27(1). Required from public bodies, providers of public services, and deployers of AI for credit scoring or life and health insurance; voluntary for others.",
    icon: Shield,
    color: "bg-purple-50 text-purple-600 border-purple-200",
  },
  {
    id: "incidents" as const,
    title: "Events to Assess as Incidents",
    article: "Art. 73 — Serious Incidents",
    description: "Requests that were blocked or scored 7 or higher. A person decides whether one of them is a serious incident; the report says who then informs whom, and by when.",
    icon: AlertTriangle,
    color: "bg-red-50 text-red-600 border-red-200",
  },
  {
    id: "monitoring" as const,
    title: "Monitoring Data",
    article: "Art. 72 — Post-Market Monitoring",
    description: "Requests, scores, detections and models over the period, for the provider's monitoring system or the deployer's own monitoring (Art. 26(5)).",
    icon: Activity,
    color: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
];

export function Reports() {
  const { from, to, setRange } = useDateRange();

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-4 sm:space-y-6">
      <h1 className="text-lg sm:text-xl font-semibold">Generate Reports</h1>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-gray-500">Period:</span>
        <input
          type="date"
          value={from}
          onChange={(e) => setRange(e.target.value, to)}
          className="text-sm border border-gray-200 rounded-lg px-3 py-1.5"
        />
        <span className="text-gray-400 text-sm">to</span>
        <input
          type="date"
          value={to}
          onChange={(e) => setRange(from, e.target.value)}
          className="text-sm border border-gray-200 rounded-lg px-3 py-1.5"
        />
      </div>

      <div className="grid grid-cols-1 gap-4 max-w-2xl">
        {REPORTS.map(({ id, title, article, description, icon: Icon, color }) => (
          <div key={id} className={`rounded-xl border p-4 sm:p-6 ${color}`}>
            <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
              <div className="flex items-start gap-3 sm:gap-4 min-w-0">
                <Icon size={22} className="mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <h2 className="font-semibold text-sm sm:text-base">{title}</h2>
                  <p className="text-sm opacity-80 mt-0.5">{article}</p>
                  <p className="text-sm opacity-60 mt-2 leading-relaxed">{description}</p>
                </div>
              </div>
              <button
                onClick={() => downloadReport(id, from, to)}
                className="flex items-center justify-center gap-1.5 bg-white/80 hover:bg-white w-full sm:w-auto px-4 py-2 rounded-lg text-sm font-medium transition-colors shadow-sm shrink-0"
              >
                <Download size={14} />
                PDF
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="max-w-2xl bg-gray-50 rounded-xl border border-gray-200 p-4 sm:p-5">
        <h3 className="text-sm font-medium text-gray-700 mb-2">Retention Requirements</h3>
        <ul className="text-sm text-gray-500 space-y-1">
          <li>Arts. 19 and 26(6) — Logs are kept for at least <strong>6 months</strong></li>
          <li>Art. 18 — The provider keeps the technical documentation for <strong>10 years</strong></li>
        </ul>
      </div>
    </div>
  );
}
