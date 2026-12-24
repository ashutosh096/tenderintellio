import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useData } from "../App";
import { loadSourceStatus } from "../lib/data";
import { loadFeeds, type FeedLink } from "../lib/feeds";
import { FeedList } from "../components/FeedList";
import type { SourceHealth } from "../lib/types";

export type PortalScope = "central" | "state" | "psu";
export type ScopeFilter = "ALL" | PortalScope;

export interface ActivePortalDef {
  id: string;
  name: string;
  category: "National" | "Central" | "State" | "PSU" | "Agency" | "Multilateral";
  scope: PortalScope;
  url: string;
  region: string;
}

const RAW_PORTALS: ActivePortalDef[] = [
  // ---- All-India / Central ----
  { id: "gem_browser", name: "GeM BidPlus (Government e-Marketplace)", category: "National", scope: "central", url: "https://bidplus.gem.gov.in/all-bids", region: "All-India" },
  { id: "cppp_epublish", name: "CPPP ePublishing (Central Public Procurement)", category: "Central", scope: "central", url: "https://eprocure.gov.in/epublish/app", region: "Central Govt & PSUs" },
  { id: "central_browser", name: "Central Public Procurement Portal (eTenders / CPPP)", category: "Central", scope: "central", url: "https://etenders.gov.in/", region: "Central Govt" },
  { id: "defproc_browser", name: "Defence Procurement Portal (DefProc)", category: "Central", scope: "central", url: "https://defproc.gov.in/", region: "Ministry of Defence" },
  { id: "niua_tenders", name: "National Institute of Urban Affairs (NIUA)", category: "Agency", scope: "central", url: "https://niua.in/tenders", region: "New Delhi / Urban" },
  { id: "nmcg_tenders", name: "National Mission for Clean Ganga (NMCG)", category: "Agency", scope: "central", url: "https://nmcg.nic.in/tenders.aspx", region: "Central / Water & River Rejuvenation" },
  { id: "worldbank_india", name: "World Bank India Procurement Notices", category: "Multilateral", scope: "central", url: "https://projects.worldbank.org/en/projects-operations/procurement", region: "All-India (World Bank Funded)" },
  { id: "afd_india", name: "AFD India Procurement Notices (dgMarket)", category: "Multilateral", scope: "central", url: "https://tenders-afd.dgmarket.com/tenders/brandedNoticeList.do?locationISO=in", region: "All-India (AFD Funded)" },
  { id: "bee_browser", name: "Bureau of Energy Efficiency (BEE)", category: "Agency", scope: "central", url: "https://beeindia.gov.in/", region: "Central / Energy" },
  { id: "niti_browser", name: "NITI Aayog", category: "Central", scope: "central", url: "https://www.niti.gov.in/", region: "Central Govt" },
  { id: "ndma_browser", name: "National Disaster Management Authority (NDMA)", category: "Central", scope: "central", url: "https://ndma.gov.in/", region: "Central / Disaster" },
  { id: "cgwb_browser", name: "Central Ground Water Board (CGWB)", category: "Agency", scope: "central", url: "http://cgwb.gov.in/", region: "Central / Water" },

  // ---- State-Level ----
  { id: "up_browser", name: "Uttar Pradesh eProcurement (GePNIC UP)", category: "State", scope: "state", url: "https://etender.up.nic.in/", region: "Uttar Pradesh" },
  { id: "usdma_tenders", name: "Uttarakhand SDMA (USDMA)", category: "State", scope: "state", url: "https://usdma.uk.gov.in/", region: "Uttarakhand" },
  { id: "asdma_tenders", name: "Assam SDMA (ASDMA)", category: "State", scope: "state", url: "https://asdma.assam.gov.in/", region: "Assam" },
  { id: "osdma_tenders", name: "Odisha SDMA (OSDMA)", category: "State", scope: "state", url: "https://www.osdma.org/", region: "Odisha" },
  { id: "gepnic_madhya_pradesh", name: "MP Tenders (GePNIC)", category: "State", scope: "state", url: "https://mptenders.gov.in/", region: "Madhya Pradesh" },
  { id: "gepnic_rajasthan", name: "Rajasthan eProcurement (GePNIC)", category: "State", scope: "state", url: "https://eproc.rajasthan.gov.in/", region: "Rajasthan" },
  { id: "gepnic_odisha", name: "Odisha eProcurement (GePNIC)", category: "State", scope: "state", url: "https://tendersodisha.gov.in/", region: "Odisha" },
  { id: "gepnic_uttarakhand", name: "Uttarakhand eProcurement (GePNIC)", category: "State", scope: "state", url: "https://uktenders.gov.in/", region: "Uttarakhand" },
  { id: "gepnic_himachal", name: "Himachal Pradesh eProcurement (GePNIC)", category: "State", scope: "state", url: "https://hptenders.gov.in/", region: "Himachal Pradesh" },
  { id: "gepnic_delhi", name: "Delhi eProcurement (GePNIC)", category: "State", scope: "state", url: "https://govtprocurement.delhi.gov.in/", region: "Delhi NCT" },

  // ---- PSU & Utilities ----
  { id: "nhpc_tenders", name: "NHPC Limited Active Tenders", category: "PSU", scope: "psu", url: "https://www.nhpcindia.com/home/tender", region: "Central PSU (Power)" },
  { id: "nhai_tenders", name: "National Highways Authority of India (NHAI)", category: "Agency", scope: "psu", url: "https://nhai.gov.in/", region: "Central / Highways" },
  { id: "gepnic_bhel", name: "BHEL eProcurement (GePNIC)", category: "PSU", scope: "psu", url: "https://eprocurebhel.co.in/", region: "PSU (Heavy Industries)" },
  { id: "gepnic_bel", name: "Bharat Electronics Ltd eProcurement (BEL)", category: "PSU", scope: "psu", url: "https://eprocurebel.co.in/", region: "PSU (MoD)" },
  { id: "gepnic_coal_india", name: "Coal India eProcurement (GePNIC)", category: "PSU", scope: "psu", url: "https://coalindiatenders.nic.in/", region: "PSU (Coal)" },
  { id: "mahagenco_notices", name: "MahaGenco Tender Notices", category: "PSU", scope: "psu", url: "https://www.mahagenco.in/tenders", region: "Maharashtra Utility (Solar/Power)" },
  { id: "mahatransco_tenders", name: "MahaTransco (MSETCL) Active Tenders", category: "PSU", scope: "psu", url: "https://www.mahatransco.in/tenders/active", region: "Maharashtra Utility (Grid)" },
  { id: "msedcl_tenders", name: "MSEDCL (Mahadiscom) Supplier Tenders", category: "PSU", scope: "psu", url: "https://www.mahadiscom.in/en/supplier/tenders/", region: "Maharashtra Utility (Power)" },
  { id: "sidbi_tenders", name: "SIDBI Tenders (robots.txt restricted)", category: "PSU", scope: "psu", url: "https://www.sidbi.in/en/tenders", region: "Central PSU / DFI" },
  { id: "adb_india", name: "ADB India Procurement (WAF restricted)", category: "Multilateral", scope: "central", url: "https://www.adb.org/projects/tenders/country/india", region: "Multilateral" },
  { id: "cpcb_tenders", name: "Central Pollution Control Board (CPCB)", category: "Agency", scope: "central", url: "https://cpcb.nic.in/tenders/", region: "Central / Environment" },
  { id: "gepnic_cpwd", name: "CPWD eTenders (Custom JS Login Portal)", category: "Central", scope: "central", url: "https://etender.cpwd.gov.in/", region: "Central Works" },
];

export const ACTIVE_PORTALS: ActivePortalDef[] = RAW_PORTALS.filter(
  (p) => !p.id.startsWith("s3waas_") && !/\bdistrict\b/i.test(p.name),
);

const CATEGORY_TONE: Record<ActivePortalDef["category"], string> = {
  National: "border-emerald-200 bg-emerald-50 text-emerald-700",
  Central: "border-sky-200 bg-sky-50 text-sky-700",
  State: "border-violet-200 bg-violet-50 text-violet-700",
  PSU: "border-indigo-200 bg-indigo-50 text-indigo-700",
  Agency: "border-amber-200 bg-amber-50 text-amber-700",
  Multilateral: "border-teal-200 bg-teal-50 text-teal-700",
};

/** Public source-coverage dashboard across National, State-Level, and PSU procurement portals. */
export default function SourcesPage() {
  const { docs, generatedAt: indexGeneratedAt, loading } = useData();
  const [sources, setSources] = useState<Record<string, SourceHealth> | null>();
  const [statusGeneratedAt, setStatusGeneratedAt] = useState<string | null>(null);
  const [feeds, setFeeds] = useState<FeedLink[] | null | undefined>(undefined);
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("ALL");
  const [activeOnly, setActiveOnly] = useState(false);

  useEffect(() => {
    void loadFeeds().then(setFeeds);
    void loadSourceStatus().then((snapshot) => {
      setSources(snapshot?.sources ?? null);
      setStatusGeneratedAt(snapshot?.generated_at ?? null);
    });
  }, []);

  const liveCounts = useMemo(() => {
    const nowMs = Date.now();
    const counts = new Map<string, number>();
    for (const d of docs) {
      const expired = d.status === "closed" || (d.closing_at != null && Date.parse(d.closing_at) < nowMs);
      if (expired) continue;
      counts.set(d.source, (counts.get(d.source) ?? 0) + 1);
    }
    return counts;
  }, [docs]);

  const portalRows = useMemo(() => {
    return ACTIVE_PORTALS.map((portal) => {
      const count = liveCounts.get(portal.id) ?? 0;
      const healthStatus = sources?.[portal.id]?.status;
      const badgeStatus = count > 0 ? "ACTIVE" : healthStatus ?? "EXPERIMENTAL";
      return { portal, count, badgeStatus };
    });
  }, [liveCounts, sources]);

  const filteredRows = useMemo(() => {
    return portalRows.filter(({ portal, badgeStatus, count }) => {
      if (scopeFilter !== "ALL" && portal.scope !== scopeFilter) return false;
      if (activeOnly && count === 0 && badgeStatus !== "ACTIVE") return false;
      return true;
    });
  }, [portalRows, scopeFilter, activeOnly]);

  const countsByScope = useMemo(() => {
    let central = 0;
    let state = 0;
    let psu = 0;
    let activeCount = 0;
    for (const r of portalRows) {
      if (r.portal.scope === "central") central++;
      else if (r.portal.scope === "state") state++;
      else psu++;
      if (r.count > 0 || r.badgeStatus === "ACTIVE") activeCount++;
    }
    return { total: portalRows.length, central, state, psu, activeCount };
  }, [portalRows]);

  const totalLive = useMemo(
    () => portalRows.reduce((acc, r) => acc + r.count, 0),
    [portalRows],
  );
  const timestamp = indexGeneratedAt ?? statusGeneratedAt;

  return (
    <div className="mx-auto max-w-5xl px-4 py-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-lg font-bold text-ink-900">Procurement Portals Coverage</h1>
          <p className="mt-0.5 text-sm text-ink-500">
            All-India / Central, State-Level, and PSU portals (district S3WaaS portals excluded).
            {timestamp && ` Updated ${new Date(timestamp).toLocaleString("en-IN")}.`}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="rounded-full bg-emerald-50 px-3 py-1 font-semibold text-emerald-700 ring-1 ring-emerald-200">
            {countsByScope.total} portals configured
          </span>
          <span className="rounded-full bg-white px-3 py-1 font-semibold text-ink-800 ring-1 ring-ink-200">
            {loading ? "Loading…" : `${totalLive.toLocaleString("en-IN")} active tenders`}
          </span>
        </div>
      </div>

      {/* Scope & Health Filter Pills */}
      <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="Portal scope filters" data-testid="sources-scope-filters">
        {(
          [
            ["ALL", `All Portals (${countsByScope.total})`],
            ["central", `All-India / Central (${countsByScope.central})`],
            ["state", `State-Level (${countsByScope.state})`],
            ["psu", `PSU & Utilities (${countsByScope.psu})`],
          ] as [ScopeFilter, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => setScopeFilter(key)}
            aria-pressed={scopeFilter === key}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
              scopeFilter === key
                ? "border-accent-500 bg-accent-600 text-white"
                : "border-ink-200 bg-white text-ink-600 hover:border-accent-300"
            }`}
          >
            {label}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setActiveOnly((v) => !v)}
          aria-pressed={activeOnly}
          className={`rounded-full border px-3 py-1 text-xs font-semibold transition ${
            activeOnly
              ? "border-emerald-600 bg-emerald-600 text-white"
              : "border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
          }`}
        >
          Active Only ({countsByScope.activeCount})
        </button>
      </div>

      <div className="card mt-4 overflow-x-auto">
        <table className="w-full min-w-[740px] text-sm" data-testid="sources-portal-table">
          <thead>
            <tr className="border-b border-ink-200 bg-ink-100/60 text-left text-xs font-semibold uppercase tracking-wide text-ink-500">
              <th className="px-4 py-2.5">Portal</th>
              <th className="px-3 py-2.5">Category</th>
              <th className="px-3 py-2.5">Coverage</th>
              <th className="px-3 py-2.5">Status</th>
              <th className="px-3 py-2.5 text-right">Active Tenders</th>
              <th className="px-4 py-2.5 text-right">Official Site</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-100">
            {filteredRows.map(({ portal, count, badgeStatus }) => (
              <tr key={portal.id} className="hover:bg-accent-50/30">
                <td className="px-4 py-2.5">
                  <Link
                    to={`/discover?source=${encodeURIComponent(portal.id)}`}
                    className="font-medium text-ink-800 hover:text-accent-600 hover:underline"
                  >
                    {portal.name}
                  </Link>
                  <div className="font-mono text-[11px] text-ink-400">{portal.id}</div>
                </td>
                <td className="px-3 py-2.5">
                  <span
                    className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${CATEGORY_TONE[portal.category]}`}
                  >
                    {portal.category}
                  </span>
                </td>
                <td className="px-3 py-2.5 text-xs text-ink-600">{portal.region}</td>
                <td className="px-3 py-2.5">
                  <StatusChip status={badgeStatus} />
                </td>
                <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-ink-800">
                  <Link
                    to={`/discover?source=${encodeURIComponent(portal.id)}`}
                    className="hover:text-accent-600 hover:underline"
                  >
                    {count.toLocaleString("en-IN")}
                  </Link>
                </td>
                <td className="px-4 py-2.5 text-right">
                  <a
                    href={portal.url}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                    className="btn !py-1 text-xs !border-accent-200 !bg-accent-50 !text-accent-700"
                  >
                    Open portal ↗
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section id="feeds" className="card mt-4 p-4">
        <h2 className="font-semibold text-ink-900">Subscribe (Atom feeds)</h2>
        <p className="mt-1 text-xs text-ink-500">Follow new tenders in any feed reader — no account needed.</p>
        <div className="mt-2">
          <FeedList feeds={feeds} />
        </div>
      </section>

      <p className="mt-4 rounded-lg border border-ink-200 bg-white p-3 text-xs leading-relaxed text-ink-500">
        TenderIntellio crawls politely: descriptive User-Agent, conservative delays, no CAPTCHA bypass, and no login
        automation. Click any portal name or tender count to filter matching tenders directly in Discover.
      </p>
    </div>
  );
}

function StatusChip({ status }: { status: string }) {
  const map: Record<string, string> = {
    ACTIVE: "border-emerald-200 bg-emerald-50 text-emerald-700",
    EXPERIMENTAL: "border-sky-200 bg-sky-50 text-sky-700",
    DEGRADED: "border-amber-200 bg-amber-50 text-amber-700",
    TEMPORARILY_BROKEN: "border-red-200 bg-red-50 text-red-700",
    POLICY_RESTRICTED: "border-violet-200 bg-violet-50 text-violet-700",
    CAPTCHA_LIMITED: "border-amber-200 bg-amber-50 text-amber-700",
    PENDING: "border-ink-200 bg-ink-100 text-ink-400",
  };
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] font-semibold ${map[status] ?? map.PENDING}`}>
      {status}
    </span>
  );
}
