import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import InlineDocumentModal, { isPreviewableDoc } from "../components/InlineDocumentModal";
import SimilarTenderDrawer from "../components/SimilarTenderDrawer";
import { buildOfficialNoticeHtml } from "./noticeSheet";
import { fetchInlinePdfBlobUrl } from "./pdfPreview";
import type { TenderDoc } from "./types";

const sampleDoc: TenderDoc = {
  id: "0015a0580f38fcd95d98de7d",
  title: "Purchase of 06 nos. portable multi gas detectors for underground excavation",
  authority: "NHPC Limited",
  state: "Himachal Pradesh",
  category: "Equipment",
  type: "goods",
  value: 786352,
  emd: 16000,
  fee: 500,
  published_at: "2026-12-10T10:00:00+05:30",
  closing_at: "2026-12-30T17:00:00+05:30",
  status: "active",
  source: "nhpc_tenders",
  ref: "NHPC/DMPP/2026/06",
  tender_number: "2026_NHPC_9911_1",
  url: "https://www.nhpcindia.com/welcome/tender_detail/9911",
  first_seen_at: "2026-12-18T10:00:00+05:30",
  corrigenda_count: 0,
  description: "Supply and commissioning of portable multi gas detectors.",
  documents: [
    {
      title: "NIT_Multi_Gas_Detector.pdf",
      type: "nit",
      local_url: "/data/pdfs/0015a0580f38fcd95d98de7d/6b24d7f803eb5.pdf",
      source_url: "https://www.nhpcindia.com/assests/pzi_public/tender_tendermaster/6b24d7f803eb5.pdf",
    },
  ],
};

describe("inline PDF preview and Similar Opportunities drawer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wraps PDF bytes in an application/pdf Blob URL and revokes cleanly without auto-download", async () => {
    const pdfBytes = new TextEncoder().encode("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(pdfBytes, {
          status: 200,
          headers: { "Content-Type": "application/octet-stream", "Content-Disposition": "attachment; filename=x.pdf" },
        }),
      ),
    );
    const createSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:http://localhost:5173/mock-pdf");
    const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const res = await fetchInlinePdfBlobUrl("/data/pdfs/abc/nit.pdf");
    expect(res.blobUrl).toBe("blob:http://localhost:5173/mock-pdf");
    expect(createSpy).toHaveBeenCalledTimes(1);
    const blobArg = createSpy.mock.calls[0][0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.type).toBe("application/pdf");

    res.revoke();
    expect(revokeSpy).toHaveBeenCalledWith("blob:http://localhost:5173/mock-pdf");
  });

  it("rejects HTML fallback responses when loading inline PDF", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("<html><body>Not found</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
      ),
    );
    await expect(fetchInlinePdfBlobUrl("/data/pdfs/missing/doc.pdf")).rejects.toThrow(/HTML/i);
  });

  it("renders InlineDocumentModal with separate Download link, Fullscreen toggle, and details.html tab", () => {
    expect(isPreviewableDoc(sampleDoc.documents![0])).toBe(true);
    const html = renderToStaticMarkup(
      createElement(InlineDocumentModal, {
        tender: sampleDoc,
        documents: sampleDoc.documents!,
        onClose: () => {},
      }),
    );
    expect(html).toContain("NIT_Multi_Gas_Detector.pdf");
    expect(html).toContain("details.html");
    expect(html).toContain("Download");
    expect(html).toContain("Fullscreen (F)");
    expect(html).toContain("Close (Esc)");

    // When no PDFs exist, modal defaults directly to structured details.html sheet
    const noticeModalHtml = renderToStaticMarkup(
      createElement(InlineDocumentModal, {
        tender: { ...sampleDoc, documents: [] },
        documents: [],
        onClose: () => {},
      }),
    );
    expect(noticeModalHtml).toContain("details.html");
    expect(noticeModalHtml).toContain("<iframe");

    const noticeDoc = buildOfficialNoticeHtml({
      ...sampleDoc,
      title: "Tender <script>alert(1)</script>",
    });
    expect(noticeDoc).toContain("Basic Details");
    expect(noticeDoc).toContain("Tender Fee &amp; EMD Details");
    expect(noticeDoc).toContain("Work / Item(s)");
    expect(noticeDoc).toContain("Critical Dates");
    expect(noticeDoc).toContain("Tender Documents / Cover Details");
    expect(noticeDoc).toContain("Tender Inviting Authority");
    expect(noticeDoc).not.toContain("<script>");
  });

  it("renders SimilarTenderDrawer with Quick Brief metrics, Close button, and View Full Tender action", () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(SimilarTenderDrawer, {
          tender: sampleDoc,
          onClose: () => {},
          onViewFull: () => {},
        }),
      ),
    );
    expect(html).toContain("Quick Brief");
    expect(html).toContain("2026_NHPC_9911_1");
    expect(html).toContain("Estimated Value");
    expect(html).toContain("EMD");
    expect(html).toContain("Published Date");
    expect(html).toContain("Closing Date");
    expect(html).toContain("View Full Tender →");
    expect(html).toContain("Close");
  });
});
