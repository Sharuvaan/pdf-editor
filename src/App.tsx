import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, FormEvent } from "react";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signOut,
  type User,
} from "firebase/auth";
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
} from "firebase/firestore";
import { deleteObject, getBytes, ref, uploadBytes } from "firebase/storage";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { jsPDF } from "jspdf";
import * as mammoth from "mammoth";
import { auth, db, isFirebaseConfigured, storage } from "./firebase";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

type Draft = {
  id: string;
  name: string;
  pageCount: number;
  updatedAt?: { toDate: () => Date };
};

function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [fileName, setFileName] = useState("");
  const [page, setPage] = useState(0);
  const [pageCount, setPageCount] = useState(0);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [annotation, setAnnotation] = useState("");
  const [showDrafts, setShowDrafts] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const wordInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!auth) {
      setAuthReady(true);
      return;
    }
    return onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
    });
  }, []);

  useEffect(() => {
    if (!bytes || !canvasRef.current) return;
    let cancelled = false;
    async function renderPage() {
      const task = pdfjs.getDocument({ data: bytes!.slice() });
      const pdf = await task.promise;
      if (cancelled) return;
      const pdfPage = await pdf.getPage(page + 1);
      if (cancelled || !canvasRef.current) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const scale = Math.min(1.35, 760 / base.width, 760 / base.height);
      const viewport = pdfPage.getViewport({ scale });
      const canvas = canvasRef.current;
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      await pdfPage.render({ canvas, canvasContext: canvas.getContext("2d")!, viewport }).promise;
    }
    renderPage().catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Could not render this PDF."));
    return () => { cancelled = true; };
  }, [bytes, page]);

  useEffect(() => {
    if (user?.emailVerified) void loadDrafts();
  }, [user]);

  async function submitAuth(event: FormEvent) {
    event.preventDefault();
    setAuthError("");
    setBusy(true);
    try {
      if (!auth) throw new Error("Sign-in is unavailable until Firebase is configured.");
      if (mode === "signup") {
        const credential = await createUserWithEmailAndPassword(auth, email, password);
        await sendEmailVerification(credential.user);
        await signOut(auth);
        setNotice("Verification email sent. Verify your address, then sign in.");
      } else {
        const credential = await signInWithEmailAndPassword(auth, email, password);
        if (!credential.user.emailVerified) {
          await sendEmailVerification(credential.user);
          await signOut(auth);
          setAuthError("Please verify your email first. A new verification link has been sent.");
        }
      }
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Authentication failed.");
    } finally {
      setBusy(false);
    }
  }

  async function loadDrafts() {
    if (!db || !user) return;
    try {
      const result = await getDocs(query(collection(db, "users", user.uid, "drafts"), orderBy("updatedAt", "desc")));
      setDrafts(result.docs.map((item) => ({ id: item.id, ...item.data() } as Draft)));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not load saved drafts.");
    }
  }

  async function acceptPdf(file?: File) {
    if (!file) return;
    if (file.type !== "application/pdf") {
      setNotice("Choose a PDF file to open.");
      return;
    }
    try {
      const loaded = await PDFDocument.load(await file.arrayBuffer());
      setBytes(new Uint8Array(await loaded.save()));
      setFileName(file.name);
      setPageCount(loaded.getPageCount());
      setPage(0);
      setShowDrafts(false);
      setNotice("");
    } catch (error) {
      setNotice(error instanceof Error ? `Could not open PDF: ${error.message}` : "Could not open this PDF.");
    }
  }

  async function updatePdf(edit: (pdf: PDFDocument) => void | Promise<void>) {
    if (!bytes) return;
    try {
      const pdf = await PDFDocument.load(bytes);
      await edit(pdf);
      const next = new Uint8Array(await pdf.save());
      setBytes(next);
      setPageCount(pdf.getPageCount());
      setPage(Math.min(page, pdf.getPageCount() - 1));
      setNotice("Change applied. Save as a draft or download your PDF.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not apply this edit.");
    }
  }

  async function addText() {
    if (!annotation.trim()) return;
    await updatePdf(async (pdf) => {
      const target = pdf.getPage(page);
      const font = await pdf.embedFont(StandardFonts.Helvetica);
      target.drawText(annotation.trim(), {
        x: 48,
        y: Math.max(50, target.getHeight() - 80),
        size: 14,
        font,
        color: rgb(0.12, 0.22, 0.4),
        maxWidth: target.getWidth() - 96,
      });
    });
    setAnnotation("");
  }

  async function saveDraft() {
    if (!bytes || !user || !db || !storage) return;
    setBusy(true);
    try {
      const id = crypto.randomUUID();
      const storagePath = `users/${user.uid}/drafts/${id}.pdf`;
      await uploadBytes(ref(storage, storagePath), new Blob([Uint8Array.from(bytes)], { type: "application/pdf" }), { contentType: "application/pdf" });
      await setDoc(doc(db, "users", user.uid, "drafts", id), {
        name: fileName || "Untitled.pdf",
        pageCount,
        storagePath,
        updatedAt: serverTimestamp(),
      });
      await loadDrafts();
      setNotice("Draft saved to your account.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save your draft.");
    } finally {
      setBusy(false);
    }
  }

  async function openDraft(draft: Draft) {
    if (!db || !storage || !user) return;
    try {
      const snapshot = await getDoc(doc(db, "users", user.uid, "drafts", draft.id));
      const storagePath = snapshot.data()?.storagePath as string | undefined;
      if (!storagePath) throw new Error("Draft file reference is missing.");
      const loaded = await PDFDocument.load(await getBytes(ref(storage, storagePath)));
      setBytes(new Uint8Array(await loaded.save()));
      setFileName(draft.name);
      setPageCount(loaded.getPageCount());
      setPage(0);
      setShowDrafts(false);
      setNotice("");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not open this draft.");
    }
  }

  async function removeDraft(draft: Draft) {
    if (!db || !storage || !user) return;
    try {
      const snapshot = await getDoc(doc(db, "users", user.uid, "drafts", draft.id));
      const path = snapshot.data()?.storagePath as string | undefined;
      if (path) await deleteObject(ref(storage, path));
      await deleteDoc(doc(db, "users", user.uid, "drafts", draft.id));
      await loadDrafts();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not delete this draft.");
    }
  }

  function downloadPdf(data: Uint8Array, name: string) {
    const url = URL.createObjectURL(new Blob([Uint8Array.from(data)], { type: "application/pdf" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function extractPage() {
    if (!bytes) return;
    const source = await PDFDocument.load(bytes);
    const output = await PDFDocument.create();
    const [copied] = await output.copyPages(source, [page]);
    output.addPage(copied);
    downloadPdf(new Uint8Array(await output.save()), `${fileName.replace(/\.pdf$/i, "")}-page-${page + 1}.pdf`);
  }

  async function movePage(direction: -1 | 1) {
    if (!bytes || page + direction < 0 || page + direction >= pageCount) return;
    try {
      const pdf = await PDFDocument.load(bytes);
      const order = Array.from({ length: pdf.getPageCount() }, (_, i) => i);
      [order[page], order[page + direction]] = [order[page + direction], order[page]];
      const reordered = await PDFDocument.create();
      const copied = await reordered.copyPages(pdf, order);
      copied.forEach((item) => reordered.addPage(item));
      setBytes(new Uint8Array(await reordered.save()));
      setPage(page + direction);
      setNotice("Page order updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not reorder pages.");
    }
  }

  async function convertWord(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    try {
      const result = await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
      if (!result.value.trim()) throw new Error("No readable text was found in that Word document.");
      const pdf = new jsPDF();
      const lines = pdf.splitTextToSize(result.value, 170);
      let y = 18;
      for (const line of lines) {
        if (y > 280) { pdf.addPage(); y = 18; }
        pdf.text(line, 20, y);
        y += 7;
      }
      const converted = new Uint8Array(pdf.output("arraybuffer"));
      setBytes(converted);
      setFileName(file.name.replace(/\.docx?$/i, ".pdf"));
      const parsed = await PDFDocument.load(converted);
      setPageCount(parsed.getPageCount());
      setPage(0);
      setNotice("Word text converted to PDF. Complex layouts, images, and tables may not be retained.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not convert this Word document.");
    } finally {
      setBusy(false);
      event.target.value = "";
    }
  }

  if (!authReady) return <main className="center-screen">Loading Paperdesk…</main>;
  if (!user?.emailVerified) {
    return (
      <main className="auth-page">
        <section className="auth-card">
          <div className="brand-mark">P</div>
          <p className="eyebrow">YOUR PDF WORKSPACE</p>
          <h1>{mode === "login" ? "Welcome back" : "Create your account"}</h1>
          <p className="subtle">A calm, simple place to work with your documents.</p>
          {!isFirebaseConfigured && <div className="alert">Add your Firebase settings to <code>.env</code> to enable account access.</div>}
          {notice && <div className="success">{notice}</div>}
          <form onSubmit={submitAuth}>
            <label>Email address<input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></label>
            <label>Password<input type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} minLength={6} required value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            {authError && <p className="error">{authError}</p>}
            <button className="primary full" disabled={busy || !isFirebaseConfigured}>{busy ? "Please wait…" : mode === "login" ? "Sign in" : "Sign up"}</button>
          </form>
          <button className="text-button" onClick={() => { setMode(mode === "login" ? "signup" : "login"); setAuthError(""); }}>
            {mode === "login" ? "New here? Create an account" : "Already have an account? Sign in"}
          </button>
        </section>
      </main>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href="#"><span className="brand-mark small">P</span><span>paperdesk</span></a>
        <nav><button className="nav-link" onClick={() => setShowDrafts(!showDrafts)}>My drafts <span className="draft-count">{drafts.length}</span></button></nav>
        <div className="account"><span className="account-email">{user.email}</span><button className="text-button" onClick={() => auth && signOut(auth)}>Sign out</button></div>
      </header>
      <main className="workspace">
        <section className="welcome">
          <div><p className="eyebrow">DOCUMENT STUDIO</p><h1>{showDrafts ? "Your drafts" : fileName || "Make it a paperless day."}</h1><p className="subtle">{showDrafts ? "Pick up right where you left off." : bytes ? `${pageCount} ${pageCount === 1 ? "page" : "pages"} · Changes stay in your browser until you save.` : "Everything you need to shape a document, all in one friendly space."}</p></div>
          {!showDrafts && <div className="actions"><button className="secondary" onClick={() => wordInputRef.current?.click()}>⇧ Convert Word</button><button className="primary" onClick={() => fileInputRef.current?.click()}>＋ Open a PDF</button></div>}
          <input ref={fileInputRef} hidden type="file" accept="application/pdf,.pdf" onChange={(e) => void acceptPdf(e.target.files?.[0])} />
          <input ref={wordInputRef} hidden type="file" accept=".docx" onChange={(e) => void convertWord(e)} />
        </section>
        {notice && <div className="notice" role="status">{notice}<button onClick={() => setNotice("")}>×</button></div>}
        {showDrafts ? (
          <section className="draft-grid">
            {drafts.length === 0 ? <div className="empty-card"><span>▤</span><h2>No drafts yet</h2><p>Open a PDF and save it to come back to it later.</p><button className="primary" onClick={() => { setShowDrafts(false); fileInputRef.current?.click(); }}>Open a PDF</button></div> :
              drafts.map((draft) => <article className="draft-card" key={draft.id}><div className="draft-icon">PDF</div><div className="draft-info"><strong>{draft.name}</strong><span>{draft.pageCount} pages{draft.updatedAt ? ` · Updated ${draft.updatedAt.toDate().toLocaleDateString()}` : ""}</span></div><div className="draft-actions"><button className="primary" onClick={() => void openDraft(draft)}>Open</button><button className="icon-button" aria-label={`Delete ${draft.name}`} onClick={() => void removeDraft(draft)}>×</button></div></article>)}
          </section>
        ) : bytes ? (
          <section className="editor">
            <aside className="tool-panel">
              <div className="panel-heading"><span>EDIT TOOLS</span><span className="pill">{pageCount} pages</span></div>
              <div className="tool-section"><h3>Add text</h3><p>Place text near the top of this page.</p><textarea value={annotation} onChange={(e) => setAnnotation(e.target.value)} placeholder="Type something…" rows={3} /><button className="secondary full" disabled={!annotation.trim()} onClick={() => void addText()}>Add to page</button></div>
              <div className="tool-section"><h3>Organize pages</h3><p>Changes apply to page {page + 1}.</p><div className="button-row"><button className="secondary" disabled={page === 0} onClick={() => void movePage(-1)}>↑ Move up</button><button className="secondary" disabled={page >= pageCount - 1} onClick={() => void movePage(1)}>↓ Move down</button></div><button className="secondary full" onClick={() => void extractPage()}>↗ Extract this page</button><button className="danger full" disabled={pageCount <= 1} onClick={() => void updatePdf((pdf) => { pdf.removePage(page); })}>− Remove this page</button><button className="secondary full" onClick={() => void updatePdf((pdf) => { pdf.addPage(); })}>＋ Add blank page</button></div>
              <div className="panel-footer"><button className="secondary full" disabled={busy} onClick={() => void saveDraft()}>▣ Save as draft</button><button className="primary full" onClick={() => downloadPdf(bytes, fileName || "edited.pdf")}>↓ Download PDF</button></div>
            </aside>
            <div className="preview-area"><div className="preview-toolbar"><span>PAGE {page + 1} OF {pageCount}</span><div className="button-row"><button className="icon-button" aria-label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button><span>{page + 1} / {pageCount}</span><button className="icon-button" aria-label="Next page" disabled={page >= pageCount - 1} onClick={() => setPage(page + 1)}>›</button></div></div><div className="paper-wrap"><canvas ref={canvasRef} /></div></div>
          </section>
        ) : (
          <section className="welcome-panel"><div className="welcome-copy"><span className="illustration">▤</span><h2>Your documents, thoughtfully organized.</h2><p>Open a PDF to add text, rearrange or remove pages, extract a page, and save your work as a draft.</p><div className="button-row"><button className="primary" onClick={() => fileInputRef.current?.click()}>Choose a PDF</button><button className="secondary" onClick={() => wordInputRef.current?.click()}>Convert a Word file</button></div></div><div className="feature-list"><div><span>✎</span><strong>Make it yours</strong><small>Add text to any page and download the result.</small></div><div><span>▦</span><strong>Stay organized</strong><small>Reorder, extract, add, or remove pages.</small></div><div><span>♡</span><strong>Pick up later</strong><small>Save drafts securely to your account.</small></div></div></section>
        )}
        <footer>Private by design · Your documents are stored in your account</footer>
      </main>
    </div>
  );
}

export default App;
