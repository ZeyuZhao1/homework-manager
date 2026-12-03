import { useEffect, useRef, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { service } from './service'

export default function WorkflowPdfPreview({ fileId, startPage }: { fileId: string; startPage: number }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null)
  const [pageNumber, setPageNumber] = useState(Math.max(1, Math.floor(startPage)))
  const [error, setError] = useState('')
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    let stopped = false
    let dispose: (() => void) | undefined
    void Promise.all([service.readSystemPrintDocument(fileId), import('pdfjs-dist/legacy/build/pdf.mjs')]).then(async ([buffer, pdfjs]) => {
      if (stopped) return
      pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).href
      const assets = new URL('pdfjs/', document.baseURI).href
      const task = pdfjs.getDocument({ data: new Uint8Array(buffer), cMapUrl: `${assets}cmaps/`, cMapPacked: true, standardFontDataUrl: `${assets}standard_fonts/`, wasmUrl: `${assets}wasm/` })
      dispose = () => { void task.destroy().catch(() => {}) }
      const documentPDF = await task.promise
      if (!stopped) setPdf(documentPDF)
    }).catch(() => { if (!stopped) setError('无法预览此 PDF，可尝试用系统程序打开。') })
    return () => { stopped = true; dispose?.() }
  }, [fileId])
  const page = pdf ? Math.min(pdf.numPages, pageNumber) : pageNumber
  useEffect(() => {
    if (!pdf) return
    let stopped = false
    let cancel: (() => void) | undefined
    void pdf.getPage(page).then(async pdfPage => {
      const element = canvas.current
      if (stopped || !element) return
      const native = pdfPage.getViewport({ scale: 1 })
      const viewport = pdfPage.getViewport({ scale: Math.min(1.5, 640 / Math.max(native.width, native.height)) })
      element.width = Math.ceil(viewport.width)
      element.height = Math.ceil(viewport.height)
      const render = pdfPage.render({ canvas: element, viewport })
      cancel = () => render.cancel()
      try { await render.promise } finally { pdfPage.cleanup() }
    }).catch(() => { if (!stopped) setError('无法呈现该页。') })
    return () => { stopped = true; cancel?.() }
  }, [pdf, page])
  return <section aria-label="PDF 文件预览" className="workflow-preview">
    {error ? <p role="alert">{error}</p> : null}
    {!pdf && !error ? <p role="status">正在读取 PDF…</p> : null}
    {pdf && !error ? <>
      <div className="workflow-actions">
        <button type="button" className="button button-quiet" disabled={page <= 1} onClick={() => setPageNumber(page - 1)}>上一页</button>
        <span role="status">第 {page} / {pdf.numPages} 页</span>
        <button type="button" className="button button-quiet" disabled={page >= pdf.numPages} onClick={() => setPageNumber(page + 1)}>下一页</button>
      </div>
      <canvas ref={canvas} aria-label={`PDF 第 ${page} 页`} />
    </> : null}
  </section>
}
