import { useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import ResultsList from "../components/ResultsList";

export default function Discover({ mode }: { mode: "all" | "new" | "closing" | "changed" }) {
  const [sp] = useSearchParams();
  const navigate = useNavigate();

  // Preset sensible params for special modes (once, only when empty).
  useEffect(() => {
    if (sp.toString()) return;
    if (mode === "closing") navigate("?within=3", { replace: true });
    else if (mode === "new") navigate("?newToday=1&sort=newest", { replace: true });
  }, [mode, sp, navigate]);

  const titles: Record<typeof mode, string> = {
    all: "Discover Tenders",
    new: "New Tenders",
    closing: "Closing Soon",
    changed: "Recently Changed",
  };

  return (
    <div className="mx-auto max-w-6xl px-4 py-5">
      <h1 className="mb-1 text-xl font-bold text-ink-900">{titles[mode]}</h1>
      <ResultsList mode={mode} />
    </div>
  );
}
