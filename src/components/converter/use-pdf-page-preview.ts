"use client";

import { useEffect, useMemo, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PdfAnnotation, PdfPageRef } from "@/lib/formats";

interface Preview { signature: string; page: string; doc: PDFDocumentProxy; task: { destroy: () => unknown } }

/**
 * The active page as it will be saved: text edits are drawn by the real
 * rewrite (fonts, spacing and all) shortly after typing stops. `fresh` is true
 * while the preview matches the edits exactly.
 */
export function usePdfPagePreview(
  file: File, attachments: File[] | undefined, openPassword: string | undefined,
  active: PdfPageRef | undefined, annotations: PdfAnnotation[], fontEpoch: number,
) {
  const pageEdits = useMemo(() => annotations.filter((a) => a.type === "edit" && a.page === active?.key), [annotations, active?.key]);
  const signature = JSON.stringify([active?.key, fontEpoch, pageEdits.map((a) => [a.text, a.x, a.y, a.size, a.color, a.font, a.bold, a.italic])]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const show = (next: Preview | null) => setPreview((prev) => {
    if (prev && prev.doc !== next?.doc) void prev.task.destroy();
    return next;
  });

  useEffect(() => () => show(null), []);
  useEffect(() => {
    if (!active || !pageEdits.length) { show(null); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const [{ editPdf }, { openPdf }] = await Promise.all([import("@/lib/conversion/pdf-edit"), import("@/lib/conversion/documents")]);
        const blob = await editPdf(file, { pdf: { openPassword, attachments, pages: [{ ...active, rotate: 0 }], annotations: pageEdits } });
        if (cancelled) return;
        const opened = await openPdf(blob);
        if (cancelled) { void opened.task.destroy(); return; }
        show({ signature, page: active.key, doc: opened.doc, task: opened.task });
      } catch { /* the overlay keeps showing the typed text */ }
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  return {
    doc: preview && preview.page === active?.key ? preview.doc : undefined,
    fresh: !!preview && preview.signature === signature,
  };
}
