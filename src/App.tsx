import { useEffect, useRef, useState } from "react";
import {
  Stage,
  Layer,
  Text as KonvaText,
  Transformer,
  Rect,
} from "react-konva";
import type Konva from "konva";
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

type TextBox = {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  color: string;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  align: "left" | "center" | "right";
};

type PdfTextItem = {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  scale: number;
  baseline: number;
};

type PdfTextEdit = PdfTextItem & {
  page: number;
  replacement: string;
};

function EditableTextBox({
  item,
  selected,
  onSelect,
  onChange,
}: {
  item: TextBox;
  selected: boolean;
  onSelect: () => void;
  onChange: (next: TextBox) => void;
}) {
  const textRef = useRef<Konva.Text>(null);
  const transformerRef = useRef<Konva.Transformer>(null);

  useEffect(() => {
    if (!selected || !textRef.current || !transformerRef.current) return;

    transformerRef.current.nodes([textRef.current]);
    transformerRef.current.getLayer()?.batchDraw();
  }, [selected]);

  return (
    <>
      <KonvaText
        ref={textRef}
        x={item.x}
        y={item.y}
        width={item.width}
        text={item.text}
        fontSize={item.fontSize}
        fill={item.color}
        fontStyle={
          item.bold && item.italic
            ? "bold italic"
            : item.bold
              ? "bold"
              : item.italic
                ? "italic"
                : "normal"
        }
        textDecoration={item.underline ? "underline" : ""}
        align={item.align}
        draggable
        onClick={onSelect}
        onTap={onSelect}
        onDragEnd={(event) => {
          onChange({
            ...item,
            x: event.target.x(),
            y: event.target.y(),
          });
        }}
        onTransformEnd={() => {
          const node = textRef.current;
          if (!node) return;

          const scaleX = node.scaleX();
          const scaleY = node.scaleY();

          node.scaleX(1);
          node.scaleY(1);

          onChange({
            ...item,
            x: node.x(),
            y: node.y(),
            width: Math.max(40, node.width() * scaleX),
            fontSize: Math.max(8, item.fontSize * scaleY),
          });
        }}
      />

      {selected && (
        <Transformer
          ref={transformerRef}
          rotateEnabled={false}
          enabledAnchors={[
            "middle-left",
            "middle-right",
            "top-left",
            "top-right",
            "bottom-left",
            "bottom-right",
          ]}
          boundBoxFunc={(oldBox, newBox) =>
            newBox.width < 40 || newBox.height < 15 ? oldBox : newBox
          }
        />
      )}
    </>
  );
}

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
  const [textBoxes, setTextBoxes] = useState<TextBox[]>([]);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [pdfTextItems, setPdfTextItems] = useState<PdfTextItem[]>([]);
  const [selectedPdfTextId, setSelectedPdfTextId] = useState<string | null>(null);
  const [pdfTextEdits, setPdfTextEdits] = useState<PdfTextEdit[]>([]);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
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
      // Extract selectable text from the current PDF page.
      const textContent = await pdfPage.getTextContent();

      const extractedText: PdfTextItem[] = textContent.items.flatMap(
        (rawItem, index) => {
          // Ignore non-text PDF content and empty text.
          if (!("str" in rawItem) || !rawItem.str.trim()) {
            return [];
          }

          const item = rawItem;
          const transform = item.transform;

          // First version: skip rotated text to avoid inaccurate selection boxes.
          if (
            Math.abs(transform[1]) > 0.001 ||
            Math.abs(transform[2]) > 0.001
          ) {
            return [];
          }

          const style = textContent.styles[item.fontName];

          const ascent = (style?.ascent ?? 0.8) * item.height;
          const descent = Math.abs(style?.descent ?? -0.2) * item.height;

          const rectangle = viewport.convertToViewportRectangle([
            transform[4],
            transform[5] - descent,
            transform[4] + item.width,
            transform[5] + ascent,
          ]);

          const x = Math.min(rectangle[0], rectangle[2]);
          const y = Math.min(rectangle[1], rectangle[3]);
          const width = Math.abs(rectangle[2] - rectangle[0]);
          const height = Math.abs(rectangle[3] - rectangle[1]);

          if (width < 2 || height < 2) {
            return [];
          }

          return [{
            id: `${page}-${index}`,
            text: item.str,
            x,
            y,
            width,
            height,
            fontSize: item.height,
            scale: viewport.scale,
            baseline: transform[5],
          }];
        }
      );

      if (cancelled) return;

      setPdfTextItems(extractedText);
      setSelectedPdfTextId(null);
      const canvas = canvasRef.current;
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      setCanvasSize({
        width: viewport.width,
        height: viewport.height,
    });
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
      setTextBoxes([]);
      setSelectedTextId(null);
      setPdfTextEdits([]);
      setSelectedPdfTextId(null);
      setShowDrafts(false);
      setNotice("");
    } catch (error) {
      setNotice(error instanceof Error ? `Could not open PDF: ${error.message}` : "Could not open this PDF.");
    }
  }

  async function updatePdf(edit: (pdf: PDFDocument) => void | Promise<void>) {
    if (!bytes) return;
    if (textBoxes.length > 0 || pdfTextEdits.length > 0) {
      setNotice("Apply pending text changes before organizing pages.");
      return;
    }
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

  function addTextBox() {
  const id = crypto.randomUUID();
    setSelectedPdfTextId(null);

  const newBox: TextBox = {
    id,
    text: "Double-click or edit this text",
    x: 40,
    y: 40,
    width: 280,
    fontSize: 24,
    color: "#1e293b",
    bold: false,
    italic: false,
    underline: false,
    align: "left",
  };

  setTextBoxes((current) => [...current, newBox]);
  setSelectedTextId(id);
}

function updateTextBox(id: string, changes: Partial<TextBox>) {
  setTextBoxes((current) =>
    current.map((item) =>
      item.id === id ? { ...item, ...changes } : item
    )
  );
}

function deleteSelectedTextBox() {
  if (!selectedTextId) return;

  setTextBoxes((current) =>
    current.filter((item) => item.id !== selectedTextId)
  );

  setSelectedTextId(null);
}

function selectPdfText(item: PdfTextItem) {
  setSelectedPdfTextId(item.id);
  setSelectedTextId(null);
}

function updateSelectedPdfText(replacement: string) {
  if (!selectedPdfTextId) return;
  const item = pdfTextItems.find((candidate) => candidate.id === selectedPdfTextId);
  if (!item) return;

  setPdfTextEdits((current) => {
    if (replacement === item.text) {
      return current.filter(
        (edit) => edit.id !== selectedPdfTextId || edit.page !== page
      );
    }
    const existing = current.some(
      (edit) => edit.id === selectedPdfTextId && edit.page === page
    );
    return existing
      ? current.map((edit) =>
          edit.id === selectedPdfTextId && edit.page === page
            ? { ...edit, replacement }
            : edit
        )
      : [...current, { ...item, page, replacement }];
  });
}

async function applyTextChanges() {
  if (!bytes || (textBoxes.length === 0 && pdfTextEdits.length === 0)) return;

  try {
    const pdf = await PDFDocument.load(bytes);

    const fonts = {
      regular: await pdf.embedFont(StandardFonts.Helvetica),
      bold: await pdf.embedFont(StandardFonts.HelveticaBold),
      italic: await pdf.embedFont(StandardFonts.HelveticaOblique),
      boldItalic: await pdf.embedFont(StandardFonts.HelveticaBoldOblique),
    };

    for (const edit of pdfTextEdits) {
      const target = pdf.getPage(edit.page);
      const fontSize = Math.max(4, edit.fontSize);
      const scale = edit.scale;
      const x = edit.x / scale;
      const y = target.getHeight() - (edit.y + edit.height) / scale;
      const width = edit.width / scale;
      const height = edit.height / scale;

      target.drawRectangle({
        x: x - 1,
        y: y - 1,
        width: width + 2,
        height: height + 2,
        color: rgb(1, 1, 1),
      });

      if (edit.replacement) {
        const textWidth = fonts.regular.widthOfTextAtSize(edit.replacement, fontSize);
        const fittedFontSize = textWidth > width
          ? fontSize * width / textWidth
          : fontSize;
        target.drawText(edit.replacement, {
          x,
          y: edit.baseline,
          size: fittedFontSize,
          font: fonts.regular,
          color: rgb(0, 0, 0),
        });
      }
    }

    const target = pdf.getPage(page);
    const scale = canvasSize.width / target.getWidth();

    for (const box of textBoxes) {
      const font =
        box.bold && box.italic
          ? fonts.boldItalic
          : box.bold
            ? fonts.bold
            : box.italic
              ? fonts.italic
              : fonts.regular;

      const fontSize = box.fontSize / scale;
      const x = box.x / scale;
      const y = target.getHeight() - (box.y / scale) - fontSize;

      const hex = box.color.replace("#", "");
      const red = parseInt(hex.substring(0, 2), 16) / 255;
      const green = parseInt(hex.substring(2, 4), 16) / 255;
      const blue = parseInt(hex.substring(4, 6), 16) / 255;

      target.drawText(box.text, {
        x,
        y,
        size: fontSize,
        font,
        color: rgb(red, green, blue),
        maxWidth: box.width / scale,
        lineHeight: fontSize * 1.2,
        wordBreaks: [" "],
      });

      if (box.underline) {
        const textWidth = Math.min(
          font.widthOfTextAtSize(box.text, fontSize),
          box.width / scale
        );

        target.drawLine({
          start: { x, y: y - 2 },
          end: { x: x + textWidth, y: y - 2 },
          thickness: 0.8,
          color: rgb(red, green, blue),
        });
      }
    }

    const next = new Uint8Array(await pdf.save());

    setBytes(next);
    setTextBoxes([]);
    setSelectedTextId(null);
    setPdfTextEdits([]);
    setSelectedPdfTextId(null);
    setNotice("Text changes applied to the PDF.");
  } catch (error) {
    setNotice(
      error instanceof Error
        ? error.message
        : "Could not apply text changes."
    );
  }
}

  async function saveDraft() {
    if (!bytes || !user || !db || !storage) return;
    if (textBoxes.length > 0 || pdfTextEdits.length > 0) {
      setNotice("Apply pending text changes before saving this draft.");
      return;
    }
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
      setTextBoxes([]);
      setSelectedTextId(null);
      setPdfTextEdits([]);
      setSelectedPdfTextId(null);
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
    if (textBoxes.length > 0 || pdfTextEdits.length > 0) {
      setNotice("Apply pending text changes before extracting a page.");
      return;
    }
    const source = await PDFDocument.load(bytes);
    const output = await PDFDocument.create();
    const [copied] = await output.copyPages(source, [page]);
    output.addPage(copied);
    downloadPdf(new Uint8Array(await output.save()), `${fileName.replace(/\.pdf$/i, "")}-page-${page + 1}.pdf`);
  }

  async function movePage(direction: -1 | 1) {
    if (!bytes || page + direction < 0 || page + direction >= pageCount) return;
    if (textBoxes.length > 0 || pdfTextEdits.length > 0) {
      setNotice("Apply pending text changes before organizing pages.");
      return;
    }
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
      setTextBoxes([]);
      setSelectedTextId(null);
      setPdfTextEdits([]);
      setSelectedPdfTextId(null);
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

  const selectedPdfText = pdfTextItems.find(
    (item) => item.id === selectedPdfTextId
  );
  const selectedPdfTextEdit = pdfTextEdits.find(
    (edit) => edit.id === selectedPdfTextId && edit.page === page
  );
  const hasPendingTextChanges = textBoxes.length > 0 || pdfTextEdits.length > 0;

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
              <div className="tool-section text-editor-tools">
                <h3>Text editor</h3>
                <p>Select existing text to replace or remove it, or add a new text box.</p>

                <button className="primary full" onClick={addTextBox}>
                  ＋ Add text box
                </button>

                {selectedPdfText && (
                  <>
                    <label className="editor-label">
                      Existing PDF text
                      <textarea
                        rows={3}
                        value={selectedPdfTextEdit?.replacement ?? selectedPdfText.text}
                        onChange={(e) => updateSelectedPdfText(e.target.value)}
                      />
                    </label>
                    <button
                      className="danger full"
                      onClick={() => updateSelectedPdfText("")}
                    >
                      Remove selected text
                    </button>
                    {selectedPdfTextEdit && (
                      <button
                        className="secondary full"
                        onClick={() => updateSelectedPdfText(selectedPdfText.text)}
                      >
                        Restore original text
                      </button>
                    )}
                    <p className="editor-hint">
                      Removing or replacing text covers it with white; this is not secure redaction.
                    </p>
                  </>
                )}

                {selectedTextId && (
                  <>
                    <label className="editor-label">
                      Text content
                      <textarea
                        rows={4}
                        value={
                          textBoxes.find((item) => item.id === selectedTextId)?.text ?? ""
                        }
                        onChange={(e) =>
                          updateTextBox(selectedTextId, { text: e.target.value })
                        }
                      />
                    </label>

                    <label className="editor-label">
                      Font size
                      <input
                        type="number"
                        min="8"
                        max="100"
                        value={
                          textBoxes.find((item) => item.id === selectedTextId)?.fontSize ?? 24
                        }
                        onChange={(e) =>
                          updateTextBox(selectedTextId, {
                            fontSize: Math.max(8, Number(e.target.value)),
                          })
                        }
                      />
                    </label>

                    <label className="editor-label">
                      Text colour
                      <input
                        type="color"
                        value={
                          textBoxes.find((item) => item.id === selectedTextId)?.color ??
                          "#1e293b"
                        }
                        onChange={(e) =>
                          updateTextBox(selectedTextId, { color: e.target.value })
                        }
                      />
                    </label>

                    <div className="format-controls">
                      <label>
                        <input
                          type="checkbox"
                          checked={
                            textBoxes.find((item) => item.id === selectedTextId)?.bold ?? false
                          }
                          onChange={(e) =>
                            updateTextBox(selectedTextId, { bold: e.target.checked })
                          }
                        />
                        Bold
                      </label>

                      <label>
                        <input
                          type="checkbox"
                          checked={
                            textBoxes.find((item) => item.id === selectedTextId)?.italic ?? false
                          }
                          onChange={(e) =>
                            updateTextBox(selectedTextId, { italic: e.target.checked })
                          }
                        />
                        Italic
                      </label>

                      <label>
                        <input
                          type="checkbox"
                          checked={
                            textBoxes.find((item) => item.id === selectedTextId)?.underline ?? false
                          }
                          onChange={(e) =>
                            updateTextBox(selectedTextId, { underline: e.target.checked })
                          }
                        />
                        Underline
                      </label>
                    </div>

                    <label className="editor-label">
                      Alignment
                      <select
                        value={
                          textBoxes.find((item) => item.id === selectedTextId)?.align ?? "left"
                        }
                        onChange={(e) =>
                          updateTextBox(selectedTextId, {
                            align: e.target.value as TextBox["align"],
                          })
                        }
                      >
                        <option value="left">Left</option>
                        <option value="center">Center</option>
                        <option value="right">Right</option>
                      </select>
                    </label>

                    <button className="danger full" onClick={deleteSelectedTextBox}>
                      Delete selected text box
                    </button>
                  </>
                )}

                {hasPendingTextChanges && (
                  <button className="primary full" onClick={() => void applyTextChanges()}>
                    Apply text changes
                  </button>
                )}

                <p className="editor-hint">
                  Select a new text box to edit it. Drag it to move or use its handles
                  to resize it. Apply changes before saving or downloading.
                </p>
              </div>
              <div className="tool-section"><h3>Organize pages</h3><p>Changes apply to page {page + 1}.</p><div className="button-row"><button className="secondary" disabled={page === 0} onClick={() => void movePage(-1)}>↑ Move up</button><button className="secondary" disabled={page >= pageCount - 1} onClick={() => void movePage(1)}>↓ Move down</button></div><button className="secondary full" onClick={() => void extractPage()}>↗ Extract this page</button><button className="danger full" disabled={pageCount <= 1} onClick={() => void updatePdf((pdf) => { pdf.removePage(page); })}>− Remove this page</button><button className="secondary full" onClick={() => void updatePdf((pdf) => { pdf.addPage(); })}>＋ Add blank page</button></div>
              <div className="panel-footer"><button className="secondary full" disabled={busy} onClick={() => void saveDraft()}>▣ Save as draft</button><button className="primary full" onClick={() => hasPendingTextChanges ? setNotice("Apply pending text changes before downloading.") : downloadPdf(bytes, fileName || "edited.pdf")}>↓ Download PDF</button></div>
            </aside>
            
            <div className="paper-wrap">
              <div
                className="pdf-canvas-layer"
                style={{
                  width: canvasSize.width || 760,
                  maxWidth: "100%",
                }}
              >
                <canvas ref={canvasRef} />

                {canvasSize.width > 0 && canvasSize.height > 0 && (
                  <Stage
                    width={canvasSize.width}
                    height={canvasSize.height}
                    style={{
                      position: "absolute",
                      top: 0,
                      left: 0,
                      width: "100%",
                      height: "100%",
                    }}
                    onMouseDown={(e) => {
                      if (e.target === e.target.getStage()) {
                        setSelectedTextId(null);
                        setSelectedPdfTextId(null);
                      }
                    }}
                    onTouchStart={(e) => {
                      if (e.target === e.target.getStage()) {
                        setSelectedTextId(null);
                        setSelectedPdfTextId(null);
                      }
                    }}
                  >
                    <Layer>
                      {pdfTextEdits.filter((edit) => edit.page === page).map((edit) => (
                        <Rect
                          key={`mask-${edit.id}`}
                          x={edit.x}
                          y={edit.y}
                          width={edit.width}
                          height={edit.height}
                          fill="white"
                          listening={false}
                        />
                      ))}
                      {pdfTextEdits.filter((edit) => edit.page === page && edit.replacement).map((edit) => (
                        <KonvaText
                          key={`replacement-${edit.id}`}
                          x={edit.x}
                          y={edit.y}
                          width={edit.width}
                          text={edit.replacement}
                          fontSize={Math.max(8, edit.fontSize * edit.scale)}
                          fill="#000000"
                          listening={false}
                        />
                      ))}
                      {pdfTextItems.map((item) => {
                      const isSelected = selectedPdfTextId === item.id;

                      return (
                        <Rect
                          key={`existing-${item.id}`}
                          x={item.x}
                          y={item.y}
                          width={item.width}
                          height={item.height}
                          fill="rgba(49, 94, 232, 0.025)"
                          stroke={isSelected ? "#315ee8" : "rgba(49, 94, 232, 0.25)"}
                          strokeWidth={isSelected ? 2 : 0.7}
                          onClick={() => {
                            selectPdfText(item);
                          }}
                          onTap={() => {
                            selectPdfText(item);
                          }}
                        />
                      );
                    })}
                      {textBoxes.map((item) => (
                        <EditableTextBox
                          key={item.id}
                          item={item}
                          selected={selectedTextId === item.id}
                          onSelect={() => {
                            setSelectedTextId(item.id);
                            setSelectedPdfTextId(null);
                          }}
                          onChange={(next) =>
                            setTextBoxes((current) =>
                              current.map((box) =>
                                box.id === next.id ? next : box
                              )
                            )
                          }
                        />
                      ))}
                    </Layer>
                  </Stage>
                )}
              </div>
            </div>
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
