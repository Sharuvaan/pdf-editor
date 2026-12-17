import { Fragment, useEffect, useRef, useState } from "react";
import {
  Stage,
  Layer,
  Group,
  Image as KonvaImage,
  Ellipse as KonvaEllipse,
  Line as KonvaLine,
  Text as KonvaText,
  Transformer,
  Rect,
} from "react-konva";
import type Konva from "konva";
import type { ChangeEvent, FormEvent, PointerEvent } from "react";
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
import {
  PDFButton,
  PDFCheckBox,
  PDFDocument,
  PDFDropdown,
  PDFOptionList,
  PDFRadioGroup,
  PDFSignature,
  PDFTextField,
  StandardFonts,
  rgb,
} from "pdf-lib";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { auth, db, isFirebaseConfigured, storage } from "./firebase";
import { createTextDocx } from "./docxExport";
import { addNativeMarkup } from "./pdfAnnotations";
import type { NativeMarkupType } from "./pdfAnnotations";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;

type Draft = {
  id: string;
  name: string;
  pageCount: number;
  updatedAt?: { toDate: () => Date };
};

type TextBoxFontFamily = "Arial" | "Times New Roman" | "Courier New";

type TextBox = {
  id: string;
  text: string;
  x: number;
  y: number;
  width: number;
  fontSize: number;
  fontFamily: TextBoxFontFamily;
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
  originalX: number;
  originalY: number;
  originalWidth: number;
  originalHeight: number;
};

type PdfFormWidget = {
  id: string;
  name: string;
  page: number;
  type:
    | "dropdown"
    | "optionList"
    | "checkbox"
    | "text"
    | "richText"
    | "radio"
    | "signature"
    | "button";
  value: string | string[] | boolean;
  options: string[];
  option?: string;
  multiple?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
};

type PdfFormEdit = {
  name: string;
  type: Exclude<PdfFormWidget["type"], "signature" | "button" | "richText">;
  value: string | string[] | boolean;
};

type PdfFormOptionsEdit = {
  name: string;
  options: string[];
};

type PendingPdfFormWidget = Omit<PdfFormWidget, "type"> & {
  type: Exclude<PdfFormWidget["type"], "signature" | "button" | "richText" | "optionList">;
  viewportTransform: Transform;
};

type PdfMarkup = {
  id: string;
  page: number;
  type: NativeMarkupType;
  x: number;
  y: number;
  width: number;
  height: number;
  color: string;
  text: string;
  points: number[];
  strokes?: number[][];
  viewportTransform: Transform;
};

type PlacementTool =
  | Exclude<PdfFormWidget["type"], "signature" | "button" | "richText" | "optionList">
  | NativeMarkupType
  | null;

type PlacementGesture = {
  start: { x: number; y: number };
  end: { x: number; y: number };
  points: number[];
};

type PdfImageItem = {
  id: string;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
  rotation: number;
  viewportTransform: Transform;
  dataUrl: string;
  pdfX: number;
  pdfY: number;
  pdfWidth: number;
  pdfHeight: number;
};

type PdfImageEdit = PdfImageItem & {
  isNew: boolean;
  deleted: boolean;
};

type EditablePdfText = PdfTextEdit & { changed: boolean };

type Transform = [number, number, number, number, number, number];

const SIGNATURE_PAD_SIZE = { width: 600, height: 200 };
const SIGNATURE_PLACEMENT_SIZE = { width: 180, height: 60 };

function fitSignatureStrokes(strokes: number[][]) {
  if (strokes.length === 0) return [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const stroke of strokes) {
    for (let index = 0; index < stroke.length; index += 2) {
      minX = Math.min(minX, stroke[index]);
      maxX = Math.max(maxX, stroke[index]);
      minY = Math.min(minY, stroke[index + 1]);
      maxY = Math.max(maxY, stroke[index + 1]);
    }
  }
  const scale = Math.min(
    (SIGNATURE_PLACEMENT_SIZE.width - 12) / Math.max(1, maxX - minX),
    (SIGNATURE_PLACEMENT_SIZE.height - 12) / Math.max(1, maxY - minY)
  );
  const drawnWidth = (maxX - minX) * scale;
  const drawnHeight = (maxY - minY) * scale;
  const offsetX = (SIGNATURE_PLACEMENT_SIZE.width - drawnWidth) / 2;
  const offsetY = (SIGNATURE_PLACEMENT_SIZE.height - drawnHeight) / 2;
  return strokes.map((stroke) =>
    stroke.map((coordinate, index) =>
      (coordinate - (index % 2 === 0 ? minX : minY)) * scale +
      (index % 2 === 0 ? offsetX : offsetY)
    )
  );
}

type ImageExportSettings = {
  dpi: number;
  jpegQuality: number;
};

type EditorSnapshot = {
  bytes: Uint8Array | null;
  pageCount: number;
  textBoxes: TextBox[];
  pdfTextEdits: PdfTextEdit[];
  formEdits: PdfFormEdit[];
  formOptionsEdits: PdfFormOptionsEdit[];
  removedFormFieldNames: string[];
  newFormWidgets: PendingPdfFormWidget[];
  pdfMarkups: PdfMarkup[];
  imageEdits: PdfImageEdit[];
};

function multiplyTransforms(left: number[], right: number[]): Transform {
  return [
    left[0] * right[0] + left[2] * right[1],
    left[1] * right[0] + left[3] * right[1],
    left[0] * right[2] + left[2] * right[3],
    left[1] * right[2] + left[3] * right[3],
    left[0] * right[4] + left[2] * right[5] + left[4],
    left[1] * right[4] + left[3] * right[5] + left[5],
  ];
}

function viewportRectToPdf(
  rect: { x: number; y: number; width: number; height: number },
  transform: number[]
) {
  const determinant = transform[0] * transform[3] - transform[1] * transform[2];
  if (Math.abs(determinant) < 0.000001) {
    throw new Error("Could not map the image position to the PDF page.");
  }
  const inverse: Transform = [
    transform[3] / determinant,
    -transform[1] / determinant,
    -transform[2] / determinant,
    transform[0] / determinant,
    (transform[2] * transform[5] - transform[3] * transform[4]) / determinant,
    (transform[1] * transform[4] - transform[0] * transform[5]) / determinant,
  ];
  const points = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ].map(([x, y]) => [
    inverse[0] * x + inverse[2] * y + inverse[4],
    inverse[1] * x + inverse[3] * y + inverse[5],
  ]);
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return {
    x: Math.min(...xs),
    y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs),
    height: Math.max(...ys) - Math.min(...ys),
  };
}

async function prepareImageForExport(
  dataUrl: string,
  rotation: number,
  pdfWidth: number,
  pdfHeight: number,
  settings: ImageExportSettings
): Promise<string> {
  const image = new window.Image();
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Could not prepare the image for this page."));
    image.src = dataUrl;
  });
  const normalizedRotation = ((rotation % 360) + 360) % 360;
  const swap = normalizedRotation === 90 || normalizedRotation === 270;
  const rotatedWidth = swap ? image.naturalHeight : image.naturalWidth;
  const rotatedHeight = swap ? image.naturalWidth : image.naturalHeight;
  const maxWidth = Math.max(1, Math.ceil((Math.abs(pdfWidth) / 72) * settings.dpi));
  const maxHeight = Math.max(1, Math.ceil((Math.abs(pdfHeight) / 72) * settings.dpi));
  const scale = Math.min(1, maxWidth / rotatedWidth, maxHeight / rotatedHeight);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rotatedWidth * scale));
  canvas.height = Math.max(1, Math.round(rotatedHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Image processing is unavailable in this browser.");
  if (dataUrl.startsWith("data:image/jpeg")) {
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.translate(canvas.width / 2, canvas.height / 2);
  context.rotate((normalizedRotation * Math.PI) / 180);
  context.drawImage(
    image,
    -image.naturalWidth * scale / 2,
    -image.naturalHeight * scale / 2,
    image.naturalWidth * scale,
    image.naturalHeight * scale
  );
  return dataUrl.startsWith("data:image/jpeg")
    ? canvas.toDataURL("image/jpeg", settings.jpegQuality)
    : canvas.toDataURL("image/png");
}

function extractImageBounds(
  operatorList: { fnArray: number[]; argsArray: unknown[][] },
  viewport: { transform: number[]; width: number; height: number }
) {
  const bounds: Array<{ x: number; y: number; width: number; height: number }> = [];
  const stack: Transform[] = [];
  let transform: Transform = [1, 0, 0, 1, 0, 0];
  const addBounds = (imageTransform: number[]) => {
    const matrix = multiplyTransforms(viewport.transform, imageTransform);
    const points = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ].map(([x, y]) => [
      matrix[0] * x + matrix[2] * y + matrix[4],
      matrix[1] * x + matrix[3] * y + matrix[5],
    ]);
    const xValues = points.map(([x]) => x);
    const yValues = points.map(([, y]) => y);
    const x = Math.max(0, Math.min(...xValues));
    const y = Math.max(0, Math.min(...yValues));
    const right = Math.min(viewport.width, Math.max(...xValues));
    const bottom = Math.min(viewport.height, Math.max(...yValues));
    if (right - x >= 6 && bottom - y >= 6) {
      bounds.push({ x, y, width: right - x, height: bottom - y });
    }
  };

  operatorList.fnArray.forEach((operation, index) => {
    if (operation === pdfjs.OPS.save) {
      stack.push([...transform] as Transform);
    } else if (operation === pdfjs.OPS.restore) {
      const previous = stack.pop();
      if (previous) transform = previous;
    } else if (operation === pdfjs.OPS.transform) {
      const next = operatorList.argsArray[index] as number[];
      if (next.length >= 6) transform = multiplyTransforms(transform, next);
    } else if (
      operation === pdfjs.OPS.paintImageXObject ||
      operation === pdfjs.OPS.paintInlineImageXObject ||
      operation === pdfjs.OPS.paintImageMaskXObject
    ) {
      addBounds(transform);
    } else if (operation === pdfjs.OPS.paintImageXObjectRepeat) {
      const args = operatorList.argsArray[index] as [string, number, number, number[]];
      const scaleX = args[1];
      const scaleY = args[2];
      const positions = args[3];
      for (let position = 0; position < positions.length; position += 2) {
        addBounds(multiplyTransforms(transform, [
          scaleX,
          0,
          0,
          scaleY,
          positions[position],
          positions[position + 1],
        ]));
      }
    }
  });

  return bounds;
}

async function normalizeImageFile(file: File): Promise<string> {
  const sourceUrl = URL.createObjectURL(file);
  try {
    const image = new window.Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Could not read the selected image."));
      image.src = sourceUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image processing is unavailable in this browser.");
    context.drawImage(image, 0, 0);
    return canvas.toDataURL(file.type === "image/jpeg" ? "image/jpeg" : "image/png", 1);
  } finally {
    URL.revokeObjectURL(sourceUrl);
  }
}

function imageDataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(",")[1];
  if (!base64) throw new Error("Image data is invalid.");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function fitCanvasText(text: string, fontSize: number, width: number) {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return fontSize;
  context.font = `${fontSize}px Arial`;
  const textWidth = context.measureText(text).width;
  return textWidth > width ? Math.max(4, fontSize * width / textWidth) : fontSize;
}

function EditablePdfTextBox({
  item,
  selected,
  onSelect,
  onEdit,
  onChange,
}: {
  item: EditablePdfText;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
  onChange: (next: PdfTextEdit) => void;
}) {
  const groupRef = useRef<Konva.Group>(null);
  const transformerRef = useRef<Konva.Transformer>(null);

  useEffect(() => {
    if (!selected || !groupRef.current || !transformerRef.current) return;
    transformerRef.current.nodes([groupRef.current]);
    transformerRef.current.getLayer()?.batchDraw();
  }, [selected]);

  return (
    <>
      <Group
        ref={groupRef}
        x={item.x}
        y={item.y}
        draggable
        onClick={onSelect}
        onTap={onSelect}
        onDblClick={onEdit}
        onDblTap={onEdit}
        onDragStart={onSelect}
        onDragEnd={(event) =>
          onChange({
            ...item,
            x: event.target.x(),
            y: event.target.y(),
            baseline: item.baseline - (event.target.y() - item.y) / item.scale,
          })
        }
        onTransformEnd={() => {
          const node = groupRef.current;
          if (!node) return;
          const scaleX = node.scaleX();
          const scaleY = node.scaleY();
          const nextX = node.x();
          const nextY = node.y();
          node.scaleX(1);
          node.scaleY(1);
          onChange({
            ...item,
            x: nextX,
            y: nextY,
            width: Math.max(12, item.width * scaleX),
            height: Math.max(8, item.height * scaleY),
            fontSize: Math.max(4, item.fontSize * scaleY),
            baseline: item.baseline - (nextY - item.y) / item.scale,
          });
        }}
      >
        <Rect
          width={item.width}
          height={item.height}
          fill={item.changed ? "white" : "rgba(49, 94, 232, 0.025)"}
          stroke={selected ? "#315ee8" : "rgba(49, 94, 232, 0.25)"}
          strokeWidth={selected ? 2 : 0.7}
        />
        {item.changed && (
          <KonvaText
            width={item.width}
            text={item.replacement}
            fontSize={fitCanvasText(
              item.replacement,
              Math.max(4, item.fontSize * item.scale),
              item.width
            )}
            wrap="none"
            fill="#000000"
          />
        )}
      </Group>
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
            newBox.width < 12 || newBox.height < 8 ? oldBox : newBox
          }
        />
      )}
    </>
  );
}

function EditableImage({
  item,
  selected,
  onSelect,
  onChange,
}: {
  item: PdfImageEdit;
  selected: boolean;
  onSelect: () => void;
  onChange: (next: PdfImageEdit) => void;
}) {
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const imageRef = useRef<Konva.Image>(null);
  const transformerRef = useRef<Konva.Transformer>(null);

  useEffect(() => {
    let active = true;
    const source = new window.Image();
    source.onload = () => {
      if (active) setImage(source);
    };
    source.onerror = () => {
      if (active) setImage(null);
    };
    source.src = item.dataUrl;
    return () => {
      active = false;
    };
  }, [item.dataUrl]);

  useEffect(() => {
    if (!selected || !imageRef.current || !transformerRef.current) return;
    transformerRef.current.nodes([imageRef.current]);
    transformerRef.current.getLayer()?.batchDraw();
  }, [selected, image]);

  if (item.deleted || !image) return null;

  return (
    <>
      <KonvaImage
        ref={imageRef}
        image={image}
        x={item.x}
        y={item.y}
        width={item.width}
        height={item.height}
        draggable
        onClick={onSelect}
        onTap={onSelect}
        onDragEnd={(event) =>
          onChange({ ...item, x: event.target.x(), y: event.target.y() })
        }
        onTransformEnd={() => {
          const node = imageRef.current;
          if (!node) return;
          const scaleX = node.scaleX();
          const scaleY = node.scaleY();
          node.scaleX(1);
          node.scaleY(1);
          onChange({
            ...item,
            x: node.x(),
            y: node.y(),
            width: Math.max(12, node.width() * scaleX),
            height: Math.max(12, node.height() * scaleY),
          });
        }}
      />
      {selected && (
        <Transformer
          ref={transformerRef}
          rotateEnabled={false}
          keepRatio
          enabledAnchors={[
            "top-left",
            "top-right",
            "bottom-left",
            "bottom-right",
          ]}
          boundBoxFunc={(oldBox, newBox) =>
            newBox.width < 12 || newBox.height < 12 ? oldBox : newBox
          }
        />
      )}
    </>
  );
}

function EditableTextBox({
  item,
  selected,
  onSelect,
  onEdit,
  onChange,
}: {
  item: TextBox;
  selected: boolean;
  onSelect: () => void;
  onEdit: () => void;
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
        fontFamily={item.fontFamily}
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
        onDblClick={onEdit}
        onDblTap={onEdit}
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

function EditableInkSignature({
  markup,
  selected,
  onSelect,
  onChange,
}: {
  markup: PdfMarkup;
  selected: boolean;
  onSelect: () => void;
  onChange: (next: PdfMarkup) => void;
}) {
  const groupRef = useRef<Konva.Group>(null);
  const transformerRef = useRef<Konva.Transformer>(null);
  const localStrokes = (markup.strokes ?? [markup.points]).map((stroke) =>
    stroke.map((coordinate, index) =>
      coordinate - (index % 2 === 0 ? markup.x : markup.y)
    )
  );
  const boundsWidth = Math.max(12, markup.width);
  const boundsHeight = Math.max(12, markup.height);

  useEffect(() => {
    if (!selected || !groupRef.current || !transformerRef.current) return;
    transformerRef.current.nodes([groupRef.current]);
    transformerRef.current.getLayer()?.batchDraw();
  }, [selected]);

  return (
    <>
      <Group
        ref={groupRef}
        x={markup.x}
        y={markup.y}
        draggable
        onClick={onSelect}
        onTap={onSelect}
        onDragStart={onSelect}
        onDragEnd={(event) => {
          const x = event.target.x();
          const y = event.target.y();
          const deltaX = x - markup.x;
          const deltaY = y - markup.y;
          onChange({
            ...markup,
            x,
            y,
            points: markup.points.map((coordinate, index) =>
              coordinate + (index % 2 === 0 ? deltaX : deltaY)
            ),
            strokes: markup.strokes?.map((stroke) =>
              stroke.map((coordinate, index) =>
                coordinate + (index % 2 === 0 ? deltaX : deltaY)
              )
            ),
          });
        }}
        onTransformEnd={() => {
          const node = groupRef.current;
          if (!node) return;
          const scaleX = node.scaleX();
          const scaleY = node.scaleY();
          const x = node.x();
          const y = node.y();
          node.scaleX(1);
          node.scaleY(1);
          onChange({
            ...markup,
            x,
            y,
            width: Math.max(4, markup.width * scaleX),
            height: Math.max(4, markup.height * scaleY),
            points: markup.points.map((coordinate, index) => {
              const local = coordinate - (index % 2 === 0 ? markup.x : markup.y);
              return (local * (index % 2 === 0 ? scaleX : scaleY)) +
                (index % 2 === 0 ? x : y);
            }),
            strokes: localStrokes.map((stroke) =>
              stroke.map((coordinate, index) =>
                (coordinate * (index % 2 === 0 ? scaleX : scaleY)) +
                (index % 2 === 0 ? x : y)
              )
            ),
          });
        }}
      >
        <Rect
          width={boundsWidth}
          height={boundsHeight}
          fill="rgba(49, 94, 232, 0.001)"
        />
        {localStrokes.map((stroke, index) => (
          <KonvaLine
            key={index}
            points={stroke}
            stroke={markup.color}
            strokeWidth={3}
            lineCap="round"
            lineJoin="round"
          />
        ))}
      </Group>
      {selected && (
        <Transformer
          ref={transformerRef}
          rotateEnabled={false}
          keepRatio
          enabledAnchors={["top-left", "top-right", "bottom-left", "bottom-right"]}
          boundBoxFunc={(oldBox, newBox) =>
            newBox.width < 20 || newBox.height < 20 ? oldBox : newBox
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
  const [detectTextEnabled, setDetectTextEnabled] = useState(true);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [textBoxes, setTextBoxes] = useState<TextBox[]>([]);
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [editingTextBoxId, setEditingTextBoxId] = useState<string | null>(null);
  const [pdfTextItems, setPdfTextItems] = useState<PdfTextItem[]>([]);
  const [selectedPdfTextId, setSelectedPdfTextId] = useState<string | null>(null);
  const [editingPdfTextId, setEditingPdfTextId] = useState<string | null>(null);
  const [pdfTextEdits, setPdfTextEdits] = useState<PdfTextEdit[]>([]);
  const [formWidgets, setFormWidgets] = useState<PdfFormWidget[]>([]);
  const [formEdits, setFormEdits] = useState<PdfFormEdit[]>([]);
  const [formOptionsEdits, setFormOptionsEdits] = useState<PdfFormOptionsEdit[]>([]);
  const [removedFormFieldNames, setRemovedFormFieldNames] = useState<string[]>([]);
  const [selectedFormFieldName, setSelectedFormFieldName] = useState<string | null>(null);
  const [newFormWidgets, setNewFormWidgets] = useState<PendingPdfFormWidget[]>([]);
  const [dropdownOptionsDraft, setDropdownOptionsDraft] = useState("");
  const [signatureDialogOpen, setSignatureDialogOpen] = useState(false);
  const [signatureDrawingOpen, setSignatureDrawingOpen] = useState(false);
  const [writtenSignatureText, setWrittenSignatureText] = useState("");
  const [inkSignatureStrokes, setInkSignatureStrokes] = useState<number[][]>([]);
  const [activeInkStroke, setActiveInkStroke] = useState<number[] | null>(null);
  const [pendingInkStrokes, setPendingInkStrokes] = useState<number[][]>([]);
  const activeInkStrokeRef = useRef<number[] | null>(null);
  const [pdfMarkups, setPdfMarkups] = useState<PdfMarkup[]>([]);
  const [selectedMarkupId, setSelectedMarkupId] = useState<string | null>(null);
  const [placementTool, setPlacementTool] = useState<PlacementTool>(null);
  const [annotationColor, setAnnotationColor] = useState("#315ee8");
  const [newFieldOptions, setNewFieldOptions] = useState("Option 1, Option 2, Option 3");
  const [placementPreview, setPlacementPreview] = useState<{
    type: PlacementTool;
    start: { x: number; y: number };
    end: { x: number; y: number };
    points: number[];
  } | null>(null);
  const placementGestureRef = useRef<PlacementGesture | null>(null);
  const [imageItems, setImageItems] = useState<PdfImageItem[]>([]);
  const [imageEdits, setImageEdits] = useState<PdfImageEdit[]>([]);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [viewportScale, setViewportScale] = useState(1);
  const [previewZoom, setPreviewZoom] = useState(100);
  const [previewWidth, setPreviewWidth] = useState(0);
  const [pageViewportTransform, setPageViewportTransform] = useState<Transform>([
    1, 0, 0, -1, 0, 0,
  ]);
  const [pageRotation, setPageRotation] = useState(0);
  const [showDrafts, setShowDrafts] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false);
  const [downloadSettings, setDownloadSettings] = useState<ImageExportSettings>({
    dpi: 300,
    jpegQuality: 0.9,
  });
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const paperWrapRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const undoStackRef = useRef<EditorSnapshot[]>([]);
  const editorSnapshotRef = useRef<EditorSnapshot | null>(null);
  const skipUndoTrackingRef = useRef(false);
  const [undoHistoryLength, setUndoHistoryLength] = useState(0);

  function resetUndoHistory() {
    undoStackRef.current = [];
    skipUndoTrackingRef.current = true;
    setUndoHistoryLength(0);
  }

  function undoLastChange() {
    const snapshot = undoStackRef.current.pop();
    if (!snapshot) return;

    skipUndoTrackingRef.current = true;
    setUndoHistoryLength(undoStackRef.current.length);
    setBytes(snapshot.bytes);
    setPageCount(snapshot.pageCount);
    setTextBoxes(snapshot.textBoxes);
    setPdfTextEdits(snapshot.pdfTextEdits);
    setFormEdits(snapshot.formEdits);
    setFormOptionsEdits(snapshot.formOptionsEdits);
    setRemovedFormFieldNames(snapshot.removedFormFieldNames);
    setNewFormWidgets(snapshot.newFormWidgets);
    setPdfMarkups(snapshot.pdfMarkups);
    setImageEdits(snapshot.imageEdits);
  }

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
    const current: EditorSnapshot = {
      bytes,
      pageCount,
      textBoxes,
      pdfTextEdits,
      formEdits,
      formOptionsEdits,
      removedFormFieldNames,
      newFormWidgets,
      pdfMarkups,
      imageEdits,
    };
    const previous = editorSnapshotRef.current;
    if (skipUndoTrackingRef.current) {
      skipUndoTrackingRef.current = false;
    } else if (previous && (
      previous.bytes !== current.bytes ||
      previous.pageCount !== current.pageCount ||
      previous.textBoxes !== current.textBoxes ||
      previous.pdfTextEdits !== current.pdfTextEdits ||
      previous.formEdits !== current.formEdits ||
      previous.formOptionsEdits !== current.formOptionsEdits ||
      previous.removedFormFieldNames !== current.removedFormFieldNames ||
      previous.newFormWidgets !== current.newFormWidgets ||
      previous.pdfMarkups !== current.pdfMarkups ||
      previous.imageEdits !== current.imageEdits
    )) {
      undoStackRef.current.push(previous);
      if (undoStackRef.current.length > 50) undoStackRef.current.shift();
      setUndoHistoryLength(undoStackRef.current.length);
    }
    editorSnapshotRef.current = current;
  }, [
    bytes,
    pageCount,
    textBoxes,
    pdfTextEdits,
    formEdits,
    formOptionsEdits,
    removedFormFieldNames,
    newFormWidgets,
    pdfMarkups,
    imageEdits,
  ]);

  useEffect(() => {
    const paperWrap = paperWrapRef.current;
    if (!paperWrap) return;

    const updateWidth = () => {
      const nextWidth = paperWrap.clientWidth;
      setPreviewWidth((current) => current === nextWidth ? current : nextWidth);
    };
    const observer = new ResizeObserver(updateWidth);
    observer.observe(paperWrap);
    updateWidth();
    return () => observer.disconnect();
  }, [bytes, showDrafts]);

  useEffect(() => {
    if (!bytes || !canvasRef.current) return;
    if (previewWidth <= 0) return;
    let cancelled = false;
    let cancelRender: (() => void) | undefined;
    async function renderPage() {
      const task = pdfjs.getDocument({ data: bytes!.slice() });
      const pdf = await task.promise;
      if (cancelled) return;
      const pdfPage = await pdf.getPage(page + 1);
      if (cancelled || !canvasRef.current) return;
      const base = pdfPage.getViewport({ scale: 1 });
      const fitWidthScale = Math.max(1, previewWidth - 12) / base.width;
      const viewport = pdfPage.getViewport({
        scale: fitWidthScale * previewZoom / 100,
      });
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 3);
      const [textContent, operatorList, editablePdf] = await Promise.all([
        detectTextEnabled ? pdfPage.getTextContent() : Promise.resolve(null),
        pdfPage.getOperatorList(),
        PDFDocument.load(bytes!),
      ]);

      const extractedText: PdfTextItem[] = textContent ? textContent.items.flatMap(
        (rawItem, index) => {
          if (!("str" in rawItem) || !rawItem.str.trim()) {
            return [];
          }

          const item = rawItem;
          const transform = item.transform;
          const style = textContent.styles[item.fontName];
          const viewportTextTransform = multiplyTransforms(
            viewport.transform,
            transform
          );
          const fontHeight = Math.hypot(
            viewportTextTransform[2],
            viewportTextTransform[3]
          );
          if (fontHeight <= 0) return [];

          let angle = Math.atan2(
            viewportTextTransform[1],
            viewportTextTransform[0]
          );
          if (style?.vertical) angle += Math.PI / 2;
          const ascentRatio = style?.ascent
            ?? (style?.descent !== undefined ? 1 + style.descent : 0.8);
          const fontAscent = fontHeight * ascentRatio;
          const left = viewportTextTransform[4] + fontAscent * Math.sin(angle);
          const top = viewportTextTransform[5] - fontAscent * Math.cos(angle);
          const textWidth = Math.abs(
            (style?.vertical ? item.height : item.width) * viewport.scale
          );
          const directionX = Math.cos(angle);
          const directionY = Math.sin(angle);
          const verticalX = -Math.sin(angle);
          const verticalY = Math.cos(angle);
          const corners = [
            [left, top],
            [left + directionX * textWidth, top + directionY * textWidth],
            [left + verticalX * fontHeight, top + verticalY * fontHeight],
            [
              left + directionX * textWidth + verticalX * fontHeight,
              top + directionY * textWidth + verticalY * fontHeight,
            ],
          ];
          const xs = corners.map(([cornerX]) => cornerX);
          const ys = corners.map(([, cornerY]) => cornerY);
          const x = Math.min(...xs);
          const y = Math.min(...ys);
          const width = Math.max(...xs) - x;
          const height = Math.max(...ys) - y;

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
            fontSize: Math.hypot(transform[2], transform[3]) || item.height,
            scale: viewport.scale,
            baseline: transform[5],
          }];
        }
      ) : [];

      if (cancelled) return;

      setPdfTextItems(extractedText);
      setSelectedPdfTextId(null);
      setEditingPdfTextId(null);
      setViewportScale(viewport.scale);
      const pdfPages = editablePdf.getPages();
      const detectedWidgets: PdfFormWidget[] = [];
      const skippedRichTextFields: string[] = [];
      for (const field of editablePdf.getForm().getFields()) {
        let type: PdfFormWidget["type"];
        let value: string | string[] | boolean;
        let options: string[];
        let multiple = false;
        if (field instanceof PDFDropdown) {
          type = "dropdown";
          value = field.getSelected()[0] ?? "";
          options = field.getOptions();
        } else if (field instanceof PDFOptionList) {
          type = "optionList";
          value = field.getSelected();
          options = field.getOptions();
          multiple = field.isMultiselect();
        } else if (field instanceof PDFCheckBox) {
          type = "checkbox";
          value = field.isChecked();
          options = [];
        } else if (field instanceof PDFTextField) {
          if (field.isRichFormatted()) {
            type = "richText";
            value = "";
            options = [];
            skippedRichTextFields.push(field.getName());
          } else {
            type = "text";
            try {
              value = field.getText() ?? "";
              options = [];
            } catch (error) {
              if (
                error instanceof Error &&
                error.message.startsWith("Reading rich text fields is not supported:")
              ) {
                type = "richText";
                value = "";
                options = [];
                skippedRichTextFields.push(field.getName());
              } else {
                throw error;
              }
            }
          }
        } else if (field instanceof PDFRadioGroup) {
          type = "radio";
          value = field.getSelected() ?? "";
          options = field.getOptions();
        } else if (field instanceof PDFSignature) {
          type = "signature";
          value = "";
          options = [];
        } else if (field instanceof PDFButton) {
          type = "button";
          value = "";
          options = [];
        } else {
          continue;
        }
        field.acroField.getWidgets().forEach((widget, widgetIndex) => {
          const fieldPage = pdfPages.findIndex((candidate) => candidate.ref === widget.P());
          if (fieldPage !== page) return;
          const rectangle = widget.getRectangle();
          const viewportRect = viewport.convertToViewportRectangle([
            rectangle.x,
            rectangle.y,
            rectangle.x + rectangle.width,
            rectangle.y + rectangle.height,
          ]);
          detectedWidgets.push({
            id: `${field.getName()}-${widgetIndex}`,
            name: field.getName(),
            page,
            type,
            value,
            options,
            multiple,
            option: type === "radio" ? options[widgetIndex] : undefined,
            x: Math.min(viewportRect[0], viewportRect[2]),
            y: Math.min(viewportRect[1], viewportRect[3]),
            width: Math.abs(viewportRect[2] - viewportRect[0]),
            height: Math.abs(viewportRect[3] - viewportRect[1]),
          });
        });
      }
      setFormWidgets(detectedWidgets);
      const canvas = canvasRef.current;
      canvas.width = Math.ceil(viewport.width * pixelRatio);
      canvas.height = Math.ceil(viewport.height * pixelRatio);
      setCanvasSize({
        width: viewport.width,
        height: viewport.height,
    });
      setPageViewportTransform([...viewport.transform] as Transform);
      setPageRotation(viewport.rotation);
      const renderTask = pdfPage.render({
        canvas,
        canvasContext: canvas.getContext("2d")!,
        viewport,
        transform: [pixelRatio, 0, 0, pixelRatio, 0, 0],
      });
      cancelRender = () => renderTask.cancel();
      await renderTask.promise;
      if (cancelled) return;

      const detectedImages = extractImageBounds(operatorList, viewport);
      const extractedImages: PdfImageItem[] = detectedImages.flatMap((bounds, index) => {
        const left = Math.floor(bounds.x * pixelRatio);
        const top = Math.floor(bounds.y * pixelRatio);
        const width = Math.min(
          canvas.width - left,
          Math.ceil((bounds.x + bounds.width) * pixelRatio) - left
        );
        const height = Math.min(
          canvas.height - top,
          Math.ceil((bounds.y + bounds.height) * pixelRatio) - top
        );
        if (width < 6 || height < 6) return [];

        const crop = document.createElement("canvas");
        crop.width = width;
        crop.height = height;
        const context = crop.getContext("2d");
        if (!context) throw new Error("Image processing is unavailable in this browser.");
        context.drawImage(canvas, left, top, width, height, 0, 0, width, height);

        const pdfRect = viewportRectToPdf(bounds, viewport.transform);
        return [{
          id: `${page}-image-${index}`,
          page,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          scale: viewport.scale,
          rotation: viewport.rotation,
          viewportTransform: [...viewport.transform] as Transform,
          dataUrl: crop.toDataURL("image/png"),
          pdfX: pdfRect.x,
          pdfY: pdfRect.y,
          pdfWidth: pdfRect.width,
          pdfHeight: pdfRect.height,
        }];
      });
      setImageItems(extractedImages);
      setSelectedImageId(null);
      if (skippedRichTextFields.length > 0) {
        setNotice(
          `PDF preview is ready. Rich-text fields cannot be edited here: ${skippedRichTextFields.join(", ")}.`
        );
      }
    }
    renderPage().catch((error: unknown) => {
      if (!cancelled) {
        setNotice(error instanceof Error ? error.message : "Could not render this PDF.");
      }
    });
    return () => {
      cancelled = true;
      cancelRender?.();
    };
  }, [bytes, page, detectTextEnabled, previewWidth, previewZoom, showDrafts]);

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
      resetUndoHistory();
      setBytes(new Uint8Array(await loaded.save({ updateFieldAppearances: false })));
      setFileName(file.name);
      setPageCount(loaded.getPageCount());
      setPage(0);
      setDetectTextEnabled(true);
      setPreviewZoom(100);
      setTextBoxes([]);
      setSelectedTextId(null);
      setEditingTextBoxId(null);
      setEditingPdfTextId(null);
      setPdfTextEdits([]);
      setSelectedPdfTextId(null);
      setFormEdits([]);
      setFormOptionsEdits([]);
      setRemovedFormFieldNames([]);
      setFormWidgets([]);
      setNewFormWidgets([]);
      setSelectedFormFieldName(null);
      setDropdownOptionsDraft("");
      setPdfMarkups([]);
      setSelectedMarkupId(null);
      setPlacementTool(null);
      setPlacementPreview(null);
      setImageItems([]);
      setImageEdits([]);
      setSelectedImageId(null);
      setShowDrafts(false);
      setNotice("");
    } catch (error) {
      setNotice(error instanceof Error ? `Could not open PDF: ${error.message}` : "Could not open this PDF.");
    }
  }

  function discardCurrentDocument() {
    if (!window.confirm("Discard this document and all unsaved edits?")) return;
    resetUndoHistory();
    setBytes(null);
    setFileName("");
    setPage(0);
    setPageCount(0);
    setPreviewZoom(100);
    setTextBoxes([]);
    setSelectedTextId(null);
    setEditingTextBoxId(null);
    setEditingPdfTextId(null);
    setPdfTextItems([]);
    setSelectedPdfTextId(null);
    setPdfTextEdits([]);
    setFormOptionsEdits([]);
    setRemovedFormFieldNames([]);
    setFormWidgets([]);
    setFormEdits([]);
    setNewFormWidgets([]);
    setSelectedFormFieldName(null);
    setDropdownOptionsDraft("");
    setPdfMarkups([]);
    setSelectedMarkupId(null);
    setPlacementTool(null);
    setPlacementPreview(null);
    setImageItems([]);
    setImageEdits([]);
    setSelectedImageId(null);
    setCanvasSize({ width: 0, height: 0 });
    setViewportScale(1);
    setPageViewportTransform([1, 0, 0, -1, 0, 0]);
    setPageRotation(0);
    setSidebarCollapsed(false);
    setDownloadDialogOpen(false);
    setShowDrafts(false);
    setNotice("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }

  async function updatePdf(edit: (pdf: PDFDocument) => void | Promise<void>) {
    if (!bytes) return;
    if (hasPendingDocumentChanges) {
      setNotice("Apply pending changes before organizing pages.");
      return;
    }
    try {
      const pdf = await PDFDocument.load(bytes);
      await edit(pdf);
      const next = new Uint8Array(await pdf.save({ updateFieldAppearances: false }));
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
    setEditingPdfTextId(null);
    setSelectedPdfTextId(null);

    const newBox: TextBox = {
      id,
      text: "Double-click or edit this text",
      x: 40,
      y: 40,
      width: 280,
      fontSize: 24,
      fontFamily: "Arial",
      color: "#1e293b",
      bold: false,
      italic: false,
      underline: false,
      align: "left",
    };

    setTextBoxes((current) => [...current, newBox]);
    setSelectedTextId(id);
    setEditingTextBoxId(null);
    setSelectedImageId(null);
    setSelectedPdfTextId(null);
    setSelectedMarkupId(null);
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
  setEditingTextBoxId(null);
}

function selectTextBox(id: string) {
  setSelectedTextId(id);
  setEditingTextBoxId(null);
  setEditingPdfTextId(null);
  setSelectedPdfTextId(null);
  setSelectedImageId(null);
  setSelectedMarkupId(null);
  setSelectedFormFieldName(null);
}

function editTextBoxOnPage(id: string) {
  selectTextBox(id);
  setEditingTextBoxId(id);
}

function selectPdfText(item: PdfTextItem) {
  setSelectedPdfTextId(item.id);
  setEditingPdfTextId(null);
  setSelectedTextId(null);
  setEditingTextBoxId(null);
  setSelectedImageId(null);
  setSelectedMarkupId(null);
}

function editPdfTextOnPage(item: PdfTextItem) {
  selectPdfText(item);
  setEditingPdfTextId(item.id);
}

function selectPdfMarkup(id: string) {
  setSelectedMarkupId(id);
  setEditingPdfTextId(null);
  setSelectedPdfTextId(null);
  setSelectedTextId(null);
  setEditingTextBoxId(null);
  setSelectedImageId(null);
  setSelectedFormFieldName(null);
}

function removeSelectedMarkup() {
  if (!selectedMarkupId) return;
  setPdfMarkups((current) => current.filter((markup) => markup.id !== selectedMarkupId));
  setSelectedMarkupId(null);
}

function updateSelectedPdfText(replacement: string) {
  if (!selectedPdfTextId) return;
  const item = pdfTextItems.find((candidate) => candidate.id === selectedPdfTextId);
  if (!item) return;
  const existing = pdfTextEdits.find(
    (edit) => edit.id === selectedPdfTextId && edit.page === page
  );
  updatePdfTextEdit({
    ...(existing ?? {
      ...item,
      page,
      replacement: item.text,
      originalX: item.x,
      originalY: item.y,
      originalWidth: item.width,
      originalHeight: item.height,
    }),
    replacement,
  });
}

function updatePdfTextEdit(next: PdfTextEdit) {
  const original = pdfTextItems.find((item) => item.id === next.id);
  const isOriginal = original
    && next.replacement === original.text
    && next.x === original.x
    && next.y === original.y
    && next.width === original.width
    && next.height === original.height
    && next.fontSize === original.fontSize;
  setPdfTextEdits((current) => {
    const exists = current.some((edit) => edit.id === next.id && edit.page === next.page);
    if (isOriginal) {
      return current.filter((edit) => edit.id !== next.id || edit.page !== next.page);
    }
    return exists
      ? current.map((edit) =>
          edit.id === next.id && edit.page === next.page ? next : edit
        )
      : [...current, next];
  });
}

function updateFormValue(widget: PdfFormWidget, value: string | string[] | boolean) {
  if (
    widget.type === "signature" ||
    widget.type === "button" ||
    widget.type === "richText"
  ) return;
  selectPdfFormField(widget);
  const type = widget.type;
  setFormEdits((current) => {
    const existing = current.some((edit) => edit.name === widget.name);
    const next = { name: widget.name, type, value };
    return existing
      ? current.map((edit) => edit.name === widget.name ? next : edit)
      : [...current, next];
  });
}

function selectPdfFormField(widget: PdfFormWidget | PendingPdfFormWidget) {
  setSelectedFormFieldName(widget.name);
  setEditingTextBoxId(null);
  setEditingPdfTextId(null);
  setSelectedTextId(null);
  setSelectedPdfTextId(null);
  setSelectedImageId(null);
  setSelectedMarkupId(null);
  if (widget.type === "dropdown") {
    const editedOptions = formOptionsEdits.find((edit) => edit.name === widget.name);
    setDropdownOptionsDraft((editedOptions?.options ?? widget.options).join(", "));
  }
}

function removeSelectedFormField() {
  if (!selectedFormFieldName) return;
  const name = selectedFormFieldName;
  const isPendingField = newFormWidgets.some((widget) => widget.name === name);
  if (isPendingField) {
    setNewFormWidgets((current) => current.filter((widget) => widget.name !== name));
  } else {
    setRemovedFormFieldNames((current) =>
      current.includes(name) ? current : [...current, name]
    );
  }
  setFormEdits((current) => current.filter((edit) => edit.name !== name));
  setFormOptionsEdits((current) => current.filter((edit) => edit.name !== name));
  setSelectedFormFieldName(null);
  setDropdownOptionsDraft("");
}

function saveDropdownOptions(name: string) {
  const options = Array.from(new Set(
    dropdownOptionsDraft.split(",").map((option) => option.trim()).filter(Boolean)
  ));
  if (options.length < 2) {
    setNotice("A dropdown needs at least two distinct options.");
    return;
  }

  const pendingDropdown = newFormWidgets.some(
    (widget) => widget.name === name && widget.type === "dropdown"
  );
  if (pendingDropdown) {
    setNewFormWidgets((current) =>
      current.map((widget) =>
        widget.name === name && widget.type === "dropdown"
          ? { ...widget, options }
          : widget
      )
    );
  } else {
    setFormOptionsEdits((current) => {
      const next = { name, options };
      return current.some((edit) => edit.name === name)
        ? current.map((edit) => edit.name === name ? next : edit)
        : [...current, next];
    });
  }
  const widget = newFormWidgets.find((item) => item.name === name)
    ?? formWidgets.find((item) => item.name === name);
  const currentValue = formEdits.find((edit) => edit.name === name)?.value ?? widget?.value;
  if (typeof currentValue === "string" && currentValue && !options.includes(currentValue)) {
    setFormEdits((current) => {
      const cleared: PdfFormEdit = { name, type: "dropdown", value: "" };
      return current.some((edit) => edit.name === name)
        ? current.map((edit) => edit.name === name ? cleared : edit)
        : [...current, cleared];
    });
  }
  setNotice("");
}

function getPlacementPoint(event: PointerEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(canvasSize.width, (event.clientX - bounds.left) * canvasSize.width / bounds.width)),
    y: Math.max(0, Math.min(canvasSize.height, (event.clientY - bounds.top) * canvasSize.height / bounds.height)),
  };
}

function getSignaturePadPoint(event: PointerEvent<HTMLDivElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(
      SIGNATURE_PAD_SIZE.width,
      (event.clientX - bounds.left) * SIGNATURE_PAD_SIZE.width / bounds.width
    )),
    y: Math.max(0, Math.min(
      SIGNATURE_PAD_SIZE.height,
      (event.clientY - bounds.top) * SIGNATURE_PAD_SIZE.height / bounds.height
    )),
  };
}

function startSignatureStroke(event: PointerEvent<HTMLDivElement>) {
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  const point = getSignaturePadPoint(event);
  const stroke = [point.x, point.y];
  activeInkStrokeRef.current = stroke;
  setActiveInkStroke(stroke);
}

function moveSignatureStroke(event: PointerEvent<HTMLDivElement>) {
  const current = activeInkStrokeRef.current;
  if (!current) return;
  const point = getSignaturePadPoint(event);
  const lastX = current[current.length - 2];
  const lastY = current[current.length - 1];
  if (Math.hypot(point.x - lastX, point.y - lastY) < 1) return;
  const next = [...current, point.x, point.y];
  activeInkStrokeRef.current = next;
  setActiveInkStroke(next);
}

function finishSignatureStroke(event: PointerEvent<HTMLDivElement>) {
  const current = activeInkStrokeRef.current;
  if (!current) return;
  const point = getSignaturePadPoint(event);
  const lastX = current[current.length - 2];
  const lastY = current[current.length - 1];
  const next = Math.hypot(point.x - lastX, point.y - lastY) >= 1
    ? [...current, point.x, point.y]
    : current.length === 2 ? [...current, ...current] : current;
  activeInkStrokeRef.current = null;
  setActiveInkStroke(null);
  setInkSignatureStrokes((strokes) => [...strokes, next]);
}

function placePdfItem(type: PlacementTool, gesture: PlacementGesture) {
  if (!type || canvasSize.width <= 0 || canvasSize.height <= 0) return;
  const options = newFieldOptions.split(",").map((option) => option.trim()).filter(Boolean);
  const defaultSize: Record<string, [number, number]> = {
    dropdown: [170, 30],
    text: [170, 30],
    checkbox: [22, 22],
    radio: [94, 22],
    freeText: [170, 48],
    stickyNote: [28, 28],
    highlight: [120, 22],
    underline: [120, 18],
    strikeout: [120, 18],
    rectangle: [100, 54],
    ellipse: [100, 54],
    line: [100, 2],
    arrow: [100, 2],
    stamp: [100, 38],
  };
  let x = Math.min(gesture.start.x, gesture.end.x);
  let y = Math.min(gesture.start.y, gesture.end.y);
  let width = Math.abs(gesture.end.x - gesture.start.x);
  let height = Math.abs(gesture.end.y - gesture.start.y);
  if (type === "inkSignature") {
    if (pendingInkStrokes.length === 0) {
      setNotice("Draw and confirm your signature before placing it.");
      return;
    }
    const placementScale = Math.min(
      1,
      canvasSize.width / SIGNATURE_PLACEMENT_SIZE.width,
      canvasSize.height / SIGNATURE_PLACEMENT_SIZE.height
    );
    width = SIGNATURE_PLACEMENT_SIZE.width * placementScale;
    height = SIGNATURE_PLACEMENT_SIZE.height * placementScale;
    x = Math.max(0, Math.min(gesture.end.x, canvasSize.width - width));
    y = Math.max(0, Math.min(gesture.end.y, canvasSize.height - height));
    const strokes = pendingInkStrokes.map((stroke) =>
      stroke.map((coordinate, index) =>
        coordinate * placementScale + (index % 2 === 0 ? x : y)
      )
    );
    const id = crypto.randomUUID();
    setPdfMarkups((current) => [...current, {
      id,
      page,
      type,
      x,
      y,
      width,
      height,
      color: annotationColor,
      text: "",
      points: [],
      strokes,
      viewportTransform: pageViewportTransform,
    }]);
    selectPdfMarkup(id);
    setPendingInkStrokes([]);
    setPlacementTool(null);
    setPlacementPreview(null);
    setNotice("");
    return;
  }
  if (type === "line" || type === "arrow") {
    const xs = gesture.points.filter((_, index) => index % 2 === 0);
    const ys = gesture.points.filter((_, index) => index % 2 === 1);
    if (xs.length > 0 && ys.length > 0) {
      x = Math.min(...xs);
      y = Math.min(...ys);
      width = Math.max(1, Math.max(...xs) - x);
      height = Math.max(1, Math.max(...ys) - y);
    }
  } else if (width < 5 || height < 5) {
    [width, height] = defaultSize[type] ?? [100, 40];
    x = Math.min(x, Math.max(0, canvasSize.width - width));
    y = Math.min(y, Math.max(0, canvasSize.height - height));
  }
  width = Math.max(1, Math.min(width, canvasSize.width - x));
  height = Math.max(1, Math.min(height, canvasSize.height - y));
  const id = crypto.randomUUID();

  if (type === "dropdown" || type === "text" || type === "checkbox" || type === "radio") {
    if (type === "dropdown" && options.length < 2) {
      setNotice("Enter at least two comma-separated choices for the new dropdown.");
      return;
    }
    if (type === "radio" && options.length < 2) {
      setNotice("Enter at least two comma-separated choices for the radio button field.");
      return;
    }
    const name = `Paperdesk_${type}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    if (type === "radio") {
      const radioOptions = options;
      const optionWidth = Math.min(22, width / radioOptions.length);
      setNewFormWidgets((current) => [
        ...current,
        ...radioOptions.map((option, index) => ({
          id: `${id}-${index}`,
          name,
          page,
          type,
          value: "",
          options: radioOptions,
          option,
          x: x + index * (width / radioOptions.length),
          y,
          width: optionWidth,
          height: Math.min(height, 22),
          viewportTransform: pageViewportTransform,
        })),
      ]);
    } else {
      setNewFormWidgets((current) => [
        ...current,
        {
          id,
          name,
          page,
          type,
          value: type === "checkbox" ? false : "",
          options: type === "dropdown" ? options : [],
          x,
          y,
          width,
          height,
          viewportTransform: pageViewportTransform,
        },
      ]);
      if (type === "dropdown") {
        setSelectedFormFieldName(name);
        setDropdownOptionsDraft(options.join(", "));
      }
    }
    setPlacementTool(null);
    setNotice("");
    return;
  }

  setPdfMarkups((current) => [...current, {
    id,
    page,
    type,
    x,
    y,
    width,
    height,
    color: annotationColor,
    text: type === "freeText" ? writtenSignatureText.trim() : "Note",
    points: gesture.points,
    viewportTransform: pageViewportTransform,
  }]);
  selectPdfMarkup(id);
  setPlacementTool(null);
}

function startPlacement(event: PointerEvent<HTMLDivElement>) {
  if (!placementTool) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  const point = getPlacementPoint(event);
  const gesture = {
    start: point,
    end: point,
    points: placementTool === "inkSignature" ? [] : [point.x, point.y],
  };
  placementGestureRef.current = gesture;
  setPlacementPreview({ type: placementTool, ...gesture });
}

function movePlacement(event: PointerEvent<HTMLDivElement>) {
  const gesture = placementGestureRef.current;
  const point = getPlacementPoint(event);
  if (!gesture) {
    if (placementTool === "inkSignature" && pendingInkStrokes.length > 0) {
      setPlacementPreview({
        type: placementTool,
        start: point,
        end: point,
        points: [],
      });
    }
    return;
  }
  const next = { ...gesture, end: point };
  placementGestureRef.current = next;
  setPlacementPreview({ type: placementTool, ...next });
}

function finishPlacement(event: PointerEvent<HTMLDivElement>) {
  const gesture = placementGestureRef.current;
  if (!gesture) return;
  const point = getPlacementPoint(event);
  const finalGesture = { ...gesture, end: point };
  if (placementTool === "line" || placementTool === "arrow") {
    finalGesture.points = [gesture.start.x, gesture.start.y, point.x, point.y];
  }
  placementGestureRef.current = null;
  setPlacementPreview(null);
  placePdfItem(placementTool, finalGesture);
}

function updateImageEdit(item: PdfImageEdit) {
  setImageEdits((current) => {
    const exists = current.some((edit) => edit.id === item.id);
    return exists
      ? current.map((edit) => edit.id === item.id ? item : edit)
      : [...current, item];
  });
}

function selectImage(item: PdfImageItem) {
  setSelectedImageId(item.id);
  setSelectedTextId(null);
  setEditingTextBoxId(null);
  setEditingPdfTextId(null);
  setSelectedPdfTextId(null);
  setSelectedMarkupId(null);
}

function updateImageGeometry(item: PdfImageEdit) {
  updateImageEdit({ ...item, deleted: false });
}

function removeSelectedImage() {
  if (!selectedImageId) return;
  const selectedEdit = imageEdits.find((edit) => edit.id === selectedImageId);
  if (selectedEdit?.isNew) {
    setImageEdits((current) => current.filter((edit) => edit.id !== selectedImageId));
    setSelectedImageId(null);
  } else if (selectedEdit) {
    updateImageEdit({ ...selectedEdit, deleted: true });
  } else {
    const selected = imageItems.find((item) => item.id === selectedImageId);
    if (selected) updateImageEdit({ ...selected, isNew: false, deleted: true });
  }
}

async function addOrReplaceImage(event: ChangeEvent<HTMLInputElement>) {
  const file = event.target.files?.[0];
  if (!file) return;
  if (!["image/png", "image/jpeg"].includes(file.type)) {
    setNotice("Choose a PNG or JPEG image.");
    event.target.value = "";
    return;
  }

  try {
    const normalized = await normalizeImageFile(file);
    if (selectedImageId) {
      const currentEdit = imageEdits.find((edit) => edit.id === selectedImageId);
      const original = imageItems.find((item) => item.id === selectedImageId);
      const target = currentEdit ?? (original ? { ...original, isNew: false, deleted: false } : null);
      if (target) updateImageEdit({ ...target, dataUrl: normalized, deleted: false });
    } else {
      const loadedImage = new window.Image();
      await new Promise<void>((resolve, reject) => {
        loadedImage.onload = () => resolve();
        loadedImage.onerror = () => reject(new Error("Could not read the selected image."));
        loadedImage.src = normalized;
      });
      if (canvasSize.width <= 0 || canvasSize.height <= 0) {
        throw new Error("Wait for the PDF page to finish rendering before adding an image.");
      }
      const maxDimension = Math.min(220, canvasSize.width * 0.45, canvasSize.height * 0.45);
      const imageScale = maxDimension / Math.max(loadedImage.naturalWidth, loadedImage.naturalHeight);
      const width = loadedImage.naturalWidth * imageScale;
      const height = loadedImage.naturalHeight * imageScale;
      const rect = viewportRectToPdf(
        { x: 40, y: 40, width, height },
        pageViewportTransform
      );
      const image: PdfImageEdit = {
        id: crypto.randomUUID(),
        page,
        x: 40,
        y: 40,
        width,
        height,
        scale: viewportScale,
        rotation: pageRotation,
        viewportTransform: pageViewportTransform,
        dataUrl: normalized,
        pdfX: rect.x,
        pdfY: rect.y,
        pdfWidth: rect.width,
        pdfHeight: rect.height,
        isNew: true,
        deleted: false,
      };
      setImageEdits((current) => [...current, image]);
      setSelectedImageId(image.id);
      setSelectedTextId(null);
      setEditingPdfTextId(null);
      setSelectedPdfTextId(null);
    }
  } catch (error) {
    setNotice(error instanceof Error ? error.message : "Could not add this image.");
  } finally {
    event.target.value = "";
  }
}

async function buildEditedPdf(settings: ImageExportSettings): Promise<Uint8Array> {
  if (!bytes) throw new Error("Open a PDF before applying changes.");
    const pdf = await PDFDocument.load(bytes);

    const fonts = {
      regular: await pdf.embedFont(StandardFonts.Helvetica),
      bold: await pdf.embedFont(StandardFonts.HelveticaBold),
      italic: await pdf.embedFont(StandardFonts.HelveticaOblique),
      boldItalic: await pdf.embedFont(StandardFonts.HelveticaBoldOblique),
    };
    const writtenSignatureFont = await pdf.embedFont(StandardFonts.TimesRomanItalic);
    const textBoxStandardFonts: Record<TextBoxFontFamily, {
      regular: StandardFonts;
      bold: StandardFonts;
      italic: StandardFonts;
      boldItalic: StandardFonts;
    }> = {
      Arial: {
        regular: StandardFonts.Helvetica,
        bold: StandardFonts.HelveticaBold,
        italic: StandardFonts.HelveticaOblique,
        boldItalic: StandardFonts.HelveticaBoldOblique,
      },
      "Times New Roman": {
        regular: StandardFonts.TimesRoman,
        bold: StandardFonts.TimesRomanBold,
        italic: StandardFonts.TimesRomanItalic,
        boldItalic: StandardFonts.TimesRomanBoldItalic,
      },
      "Courier New": {
        regular: StandardFonts.Courier,
        bold: StandardFonts.CourierBold,
        italic: StandardFonts.CourierOblique,
        boldItalic: StandardFonts.CourierBoldOblique,
      },
    };
    const embeddedFonts = new Map<StandardFonts, typeof fonts.regular>([
      [StandardFonts.Helvetica, fonts.regular],
      [StandardFonts.HelveticaBold, fonts.bold],
      [StandardFonts.HelveticaOblique, fonts.italic],
      [StandardFonts.HelveticaBoldOblique, fonts.boldItalic],
    ]);

    for (const edit of pdfTextEdits) {
      const target = pdf.getPage(edit.page);
      const fontSize = Math.max(4, edit.fontSize);
      const scale = edit.scale;
      const x = edit.x / scale;
      const y = target.getHeight() - (edit.y + edit.height) / scale;
      const width = edit.width / scale;
      const height = edit.height / scale;
      const originalX = edit.originalX / scale;
      const originalY =
        target.getHeight() - (edit.originalY + edit.originalHeight) / scale;

      target.drawRectangle({
        x: originalX - 1,
        y: originalY - 1,
        width: edit.originalWidth / scale + 2,
        height: edit.originalHeight / scale + 2,
        color: rgb(1, 1, 1),
      });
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

    for (const edit of imageEdits) {
      const target = pdf.getPage(edit.page);
      if (!edit.isNew) {
        target.drawRectangle({
          x: edit.pdfX,
          y: edit.pdfY,
          width: edit.pdfWidth,
          height: edit.pdfHeight,
          color: rgb(1, 1, 1),
        });
      }
      if (!edit.deleted) {
        const destination = viewportRectToPdf(
          { x: edit.x, y: edit.y, width: edit.width, height: edit.height },
          edit.viewportTransform
        );
        const imageData = await prepareImageForExport(
          edit.dataUrl,
          -edit.rotation,
          destination.width,
          destination.height,
          settings
        );
        const imageBytes = imageDataUrlToBytes(imageData);
        const embeddedImage = imageData.startsWith("data:image/jpeg")
          ? await pdf.embedJpg(imageBytes)
          : await pdf.embedPng(imageBytes);
        target.drawImage(embeddedImage, destination);
      }
    }

    const form = pdf.getForm();
    for (const name of removedFormFieldNames) {
      const field = form.getFields().find((item) => item.getName() === name);
      if (field) form.removeField(field);
    }

    const radioGroups = new Map<string, PendingPdfFormWidget[]>();
    for (const widget of newFormWidgets) {
      if (widget.type === "radio") {
        const group = radioGroups.get(widget.name) ?? [];
        group.push(widget);
        radioGroups.set(widget.name, group);
        continue;
      }

      const targetPage = pdf.getPage(widget.page);
      const rect = viewportRectToPdf(
        { x: widget.x, y: widget.y, width: widget.width, height: widget.height },
        widget.viewportTransform
      );
      if (widget.type === "dropdown") {
        const field = form.createDropdown(widget.name);
        field.addOptions(widget.options);
        field.addToPage(targetPage, {
          ...rect,
          font: fonts.regular,
          borderColor: rgb(0.19, 0.36, 0.91),
          backgroundColor: rgb(1, 1, 1),
        });
      } else if (widget.type === "text") {
        const field = form.createTextField(widget.name);
        field.addToPage(targetPage, {
          ...rect,
          font: fonts.regular,
          borderColor: rgb(0.19, 0.36, 0.91),
          backgroundColor: rgb(1, 1, 1),
        });
      } else if (widget.type === "checkbox") {
        const field = form.createCheckBox(widget.name);
        field.addToPage(targetPage, {
          ...rect,
          borderColor: rgb(0.19, 0.36, 0.91),
          backgroundColor: rgb(1, 1, 1),
        });
      }
    }

    for (const [name, widgets] of radioGroups) {
      const field = form.createRadioGroup(name);
      for (const widget of widgets) {
        const targetPage = pdf.getPage(widget.page);
        const rect = viewportRectToPdf(
          { x: widget.x, y: widget.y, width: widget.width, height: widget.height },
          widget.viewportTransform
        );
        field.addOptionToPage(widget.option!, targetPage, {
          ...rect,
          borderColor: rgb(0.19, 0.36, 0.91),
          backgroundColor: rgb(1, 1, 1),
        });
      }
    }

    const viewportPointToPdf = (x: number, y: number, transform: Transform) => {
      const point = viewportRectToPdf({ x, y, width: 0, height: 0 }, transform);
      return [point.x, point.y];
    };
    for (const markup of pdfMarkups) {
      const rect = viewportRectToPdf(
        { x: markup.x, y: markup.y, width: markup.width, height: markup.height },
        markup.viewportTransform
      );
      if (markup.type === "freeText") {
        const fontSize = Math.min(32, rect.height * 0.72);
        const fittedFontSize = Math.min(
          fontSize,
          (rect.width - 6) / writtenSignatureFont.widthOfTextAtSize(markup.text, fontSize) * fontSize
        );
        const hex = markup.color.replace("#", "");
        pdf.getPage(markup.page).drawText(markup.text, {
          x: rect.x + 3,
          y: rect.y + (rect.height - fittedFontSize) / 2,
          size: fittedFontSize,
          font: writtenSignatureFont,
          color: rgb(
            parseInt(hex.slice(0, 2), 16) / 255,
            parseInt(hex.slice(2, 4), 16) / 255,
            parseInt(hex.slice(4, 6), 16) / 255
          ),
        });
        continue;
      }
      const points: number[] = [];
      for (let index = 0; index < markup.points.length; index += 2) {
        points.push(
          ...viewportPointToPdf(
            markup.points[index],
            markup.points[index + 1],
            markup.viewportTransform
          )
        );
      }
      const strokes = markup.strokes?.map((stroke) => {
        const pdfStroke: number[] = [];
        for (let index = 0; index < stroke.length; index += 2) {
          pdfStroke.push(
            ...viewportPointToPdf(
              stroke[index],
              stroke[index + 1],
              markup.viewportTransform
            )
          );
        }
        return pdfStroke;
      });
      const quadPoints = [
        ...viewportPointToPdf(markup.x, markup.y, markup.viewportTransform),
        ...viewportPointToPdf(markup.x + markup.width, markup.y, markup.viewportTransform),
        ...viewportPointToPdf(markup.x, markup.y + markup.height, markup.viewportTransform),
        ...viewportPointToPdf(
          markup.x + markup.width,
          markup.y + markup.height,
          markup.viewportTransform
        ),
      ];
      addNativeMarkup(
        pdf,
        pdf.getPage(markup.page),
        { ...markup, points, strokes, quadPoints },
        rect
      );
    }

    for (const edit of formOptionsEdits) {
      if (removedFormFieldNames.includes(edit.name)) continue;
      const field = form.getField(edit.name);
      if (!(field instanceof PDFDropdown)) {
        throw new Error(`Unsupported dropdown field "${edit.name}".`);
      }
      field.setOptions(edit.options);
      if (field.getSelected().some((value) => !edit.options.includes(value))) {
        field.clear();
      }
      field.updateAppearances(fonts.regular);
    }

    if (formEdits.length > 0) {
      for (const edit of formEdits) {
        const field = form.getField(edit.name);
        if (edit.type === "dropdown" && field instanceof PDFDropdown) {
          if (typeof edit.value !== "string") {
            throw new Error(`Invalid value for dropdown "${edit.name}".`);
          }
          if (edit.value) field.select(edit.value);
          else field.clear();
          field.updateAppearances(fonts.regular);
        } else if (edit.type === "optionList" && field instanceof PDFOptionList) {
          if (!Array.isArray(edit.value) || !edit.value.every((value) => typeof value === "string")) {
            throw new Error(`Invalid value for option list "${edit.name}".`);
          }
          if (edit.value.length > 0) field.select(edit.value);
          else field.clear();
          field.updateAppearances(fonts.regular);
        } else if (edit.type === "checkbox" && field instanceof PDFCheckBox) {
          if (typeof edit.value !== "boolean") {
            throw new Error(`Invalid value for checkbox "${edit.name}".`);
          }
          if (edit.value) field.check();
          else field.uncheck();
          field.updateAppearances();
        } else if (edit.type === "text" && field instanceof PDFTextField) {
          if (typeof edit.value !== "string") {
            throw new Error(`Invalid value for text field "${edit.name}".`);
          }
          field.setText(edit.value);
          field.updateAppearances(fonts.regular);
        } else if (edit.type === "radio" && field instanceof PDFRadioGroup) {
          if (typeof edit.value !== "string") {
            throw new Error(`Invalid value for radio button field "${edit.name}".`);
          }
          if (edit.value) field.select(edit.value);
          else field.clear();
          field.updateAppearances();
        } else {
          throw new Error(`Unsupported PDF field "${edit.name}".`);
        }
      }
    }

    const target = pdf.getPage(page);
    const scale = canvasSize.width / target.getWidth();

    for (const box of textBoxes) {
      const familyFonts = textBoxStandardFonts[box.fontFamily];
      const standardFont =
        box.bold && box.italic
          ? familyFonts.boldItalic
          : box.bold
            ? familyFonts.bold
            : box.italic
              ? familyFonts.italic
              : familyFonts.regular;
      let font = embeddedFonts.get(standardFont);
      if (!font) {
        font = await pdf.embedFont(standardFont);
        embeddedFonts.set(standardFont, font);
      }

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

    return new Uint8Array(await pdf.save({ updateFieldAppearances: false }));
}

function clearPendingDocumentEdits() {
  setTextBoxes([]);
  setSelectedTextId(null);
  setEditingTextBoxId(null);
  setEditingPdfTextId(null);
  setPdfTextEdits([]);
  setSelectedPdfTextId(null);
  setFormEdits([]);
  setFormOptionsEdits([]);
  setRemovedFormFieldNames([]);
  setNewFormWidgets([]);
  setSelectedFormFieldName(null);
  setDropdownOptionsDraft("");
  setPdfMarkups([]);
  setSelectedMarkupId(null);
  setPlacementTool(null);
  setPlacementPreview(null);
  setImageEdits([]);
  setSelectedImageId(null);
}

async function applyDocumentChanges() {
  if (!bytes || !hasPendingDocumentChanges) return;
  setBusy(true);
  try {
    const next = await buildEditedPdf(downloadSettings);
    setBytes(next);
    clearPendingDocumentEdits();
    setNotice("Document changes applied to the PDF.");
  } catch (error) {
    setNotice(error instanceof Error ? error.message : "Could not apply document changes.");
  } finally {
    setBusy(false);
  }
}

async function downloadWithSettings() {
  if (!bytes) return;
  setBusy(true);
  try {
    const output = hasPendingDocumentChanges
      ? await buildEditedPdf(downloadSettings)
      : bytes;
    if (hasPendingDocumentChanges) {
      setBytes(output);
      clearPendingDocumentEdits();
    }
    downloadPdf(output, fileName || "edited.pdf");
    setDownloadDialogOpen(false);
    setNotice("PDF downloaded. Existing text, vector content, and form fields were preserved.");
  } catch (error) {
    setNotice(error instanceof Error ? error.message : "Could not download this PDF.");
  } finally {
    setBusy(false);
  }
}

  async function saveDraft() {
    if (!bytes || !user || !db || !storage) return;
    if (hasPendingDocumentChanges) {
      setNotice("Apply pending changes before saving this draft.");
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
      resetUndoHistory();
      setBytes(new Uint8Array(await loaded.save({ updateFieldAppearances: false })));
      setFileName(draft.name);
      setPageCount(loaded.getPageCount());
      setPage(0);
      setDetectTextEnabled(true);
      setPreviewZoom(100);
      setTextBoxes([]);
      setSelectedTextId(null);
      setEditingTextBoxId(null);
      setEditingPdfTextId(null);
      setPdfTextEdits([]);
      setSelectedPdfTextId(null);
      setFormEdits([]);
      setFormOptionsEdits([]);
      setRemovedFormFieldNames([]);
      setFormWidgets([]);
      setNewFormWidgets([]);
      setSelectedFormFieldName(null);
      setDropdownOptionsDraft("");
      setPdfMarkups([]);
      setSelectedMarkupId(null);
      setImageItems([]);
      setImageEdits([]);
      setSelectedImageId(null);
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
    if (hasPendingDocumentChanges) {
      setNotice("Apply pending changes before extracting a page.");
      return;
    }
    const source = await PDFDocument.load(bytes);
    const output = await PDFDocument.create();
    const [copied] = await output.copyPages(source, [page]);
    output.addPage(copied);
    downloadPdf(
      new Uint8Array(await output.save({ updateFieldAppearances: false })),
      `${fileName.replace(/\.pdf$/i, "")}-page-${page + 1}.pdf`
    );
  }

  async function movePage(direction: -1 | 1) {
    if (!bytes || page + direction < 0 || page + direction >= pageCount) return;
    if (hasPendingDocumentChanges) {
      setNotice("Apply pending changes before organizing pages.");
      return;
    }
    try {
      const pdf = await PDFDocument.load(bytes);
      const order = Array.from({ length: pdf.getPageCount() }, (_, i) => i);
      [order[page], order[page + direction]] = [order[page + direction], order[page]];
      const reordered = await PDFDocument.create();
      const copied = await reordered.copyPages(pdf, order);
      copied.forEach((item) => reordered.addPage(item));
      setBytes(new Uint8Array(await reordered.save({ updateFieldAppearances: false })));
      setPage(page + direction);
      setNotice("Page order updated.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not reorder pages.");
    }
  }

  async function convertPdfToWord() {
    if (!bytes) return;
    setBusy(true);
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;
    try {
      const source = hasPendingDocumentChanges
        ? await buildEditedPdf(downloadSettings)
        : bytes;
      loadingTask = pdfjs.getDocument({ data: source.slice() });
      const pdf = await loadingTask.promise;
      const pageLines: string[][] = [];
      let foundText = false;

      for (let pageIndex = 0; pageIndex < pdf.numPages; pageIndex += 1) {
        const page = await pdf.getPage(pageIndex + 1);
        const content = await page.getTextContent();
        const lines: string[] = [];
        let line = "";
        let previous: { x: number; y: number; width: number; height: number } | null = null;
        const flushLine = () => {
          const text = line.trim();
          if (text) {
            lines.push(text);
            foundText = true;
          }
          line = "";
        };

        for (const rawItem of content.items) {
          if (!("str" in rawItem) || !rawItem.str) continue;
          const item = rawItem;
          const x = item.transform[4];
          const y = item.transform[5];
          if (
            previous &&
            Math.abs(y - previous.y) > Math.max(item.height, previous.height) * 0.45
          ) {
            flushLine();
          }
          if (line && previous) {
            const gap = x - (previous.x + previous.width);
            if (gap > Math.max(1, item.height * 0.12) && !/\s$/.test(line) && !/^\s/.test(item.str)) {
              line += " ";
            }
          }
          line += item.str;
          previous = { x, y, width: item.width, height: item.height };
          if (item.hasEOL) flushLine();
        }
        flushLine();
        pageLines.push(lines);
      }
      if (!foundText) {
        throw new Error("No selectable text was found. Scanned pages require OCR and cannot be converted here.");
      }

      const blob = createTextDocx(pageLines);
      const url = URL.createObjectURL(blob);
      const link = window.document.createElement("a");
      link.href = url;
      link.download = `${fileName.replace(/\.pdf$/i, "") || "paperdesk-export"}.docx`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      setDownloadDialogOpen(false);
      setNotice("Word document exported. Text and page breaks are included; original layout, images, and form controls may not be preserved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not export this PDF to Word.");
    } finally {
      if (loadingTask) await loadingTask.destroy();
      setBusy(false);
    }
  }

  const selectedPdfText = pdfTextItems.find(
    (item) => item.id === selectedPdfTextId
  );
  const selectedPdfTextEdit = pdfTextEdits.find(
    (edit) => edit.id === selectedPdfTextId && edit.page === page
  );
  const editingPdfTextItem = pdfTextItems.find(
    (item) => item.id === editingPdfTextId
  );
  const editingPdfTextEdit = pdfTextEdits.find(
    (edit) => edit.id === editingPdfTextId && edit.page === page
  );
  const selectedImageEdit = imageEdits.find((edit) => edit.id === selectedImageId);
  const selectedImage = imageItems.find((item) => item.id === selectedImageId);
  const selectedPdfMarkup = pdfMarkups.find(
    (markup) => markup.id === selectedMarkupId && markup.page === page
  );
  const editingTextBox = textBoxes.find((box) => box.id === editingTextBoxId);
  const canvasDisplayScale = canvasSize.width > 0
    ? (canvasRef.current?.clientWidth ?? canvasSize.width) / canvasSize.width
    : 1;
  const pageFormWidgets = [
    ...formWidgets.filter((widget) => !removedFormFieldNames.includes(widget.name)),
    ...newFormWidgets.filter((widget) => widget.page === page),
  ];
  const selectedFormField = pageFormWidgets.find(
    (widget) => widget.name === selectedFormFieldName
  );
  const selectedFormDropdown = [...formWidgets, ...newFormWidgets].find(
    (widget) => widget.name === selectedFormFieldName && widget.type === "dropdown"
  );
  const selectedFormDropdownOnPage = pageFormWidgets.find(
    (widget) => widget.name === selectedFormFieldName && widget.type === "dropdown"
  );
  const dropdownEditorPosition = selectedFormDropdownOnPage && canvasSize.width > 0
    ? (() => {
        const widget = selectedFormDropdownOnPage;
        const editorWidth = Math.min(260, Math.max(0, canvasSize.width - 16));
        const placeRight = widget.x + widget.width + editorWidth + 16 <= canvasSize.width;
        const left = placeRight
          ? widget.x + widget.width + 8
          : Math.max(8, widget.x - 8);
        const top = Math.max(8, Math.min(widget.y, canvasSize.height - 160));
        return {
          left: `${(left / canvasSize.width) * 100}%`,
          top: `${(top / canvasSize.height) * 100}%`,
          transform: placeRight ? "none" : "translateX(-100%)",
        };
      })()
    : undefined;
  const hasPendingImageChanges = imageEdits.some((edit) => !edit.deleted);
  const hasPendingDocumentChanges =
    textBoxes.length > 0 ||
    pdfTextEdits.length > 0 ||
    formEdits.length > 0 ||
    formOptionsEdits.length > 0 ||
    removedFormFieldNames.length > 0 ||
    imageEdits.length > 0 ||
    newFormWidgets.length > 0 ||
    pdfMarkups.length > 0;
  const placementTools: Array<{ type: Exclude<PlacementTool, null>; label: string }> = [
    { type: "dropdown", label: "Dropdown" },
    { type: "text", label: "Text field" },
    { type: "checkbox", label: "Checkbox" },
    { type: "radio", label: "Radio button" },
    { type: "stickyNote", label: "Sticky note" },
    { type: "highlight", label: "Highlight" },
    { type: "underline", label: "Underline" },
    { type: "strikeout", label: "Strikeout" },
    { type: "rectangle", label: "Rectangle" },
    { type: "ellipse", label: "Ellipse" },
    { type: "line", label: "Line" },
    { type: "arrow", label: "Arrow" },
    { type: "stamp", label: "Draft stamp" },
    { type: "inkSignature", label: "Ink signature" },
    { type: "freeText", label: "Written signature" },
  ];
  const addTools: Array<{
    type: "textBox" | "signature" | Exclude<PlacementTool, null>;
    label: string;
  }> = [
    { type: "textBox", label: "Text box" },
    ...placementTools.filter((tool) => tool.type !== "inkSignature" && tool.type !== "freeText"),
    { type: "signature", label: "Signature" },
  ];
  const toolGroups: Array<{ label: string; tools: typeof addTools }> = [
    {
      label: "Form fields",
      tools: addTools.filter((tool) =>
        ["textBox", "dropdown", "text", "checkbox", "radio"].includes(tool.type)
      ),
    },
    {
      label: "Text & markup",
      tools: addTools.filter((tool) =>
        ["stickyNote", "highlight", "underline", "strikeout", "stamp"].includes(tool.type)
      ),
    },
    {
      label: "Shapes",
      tools: addTools.filter((tool) =>
        ["rectangle", "ellipse", "line", "arrow"].includes(tool.type)
      ),
    },
    {
      label: "Signatures",
      tools: addTools.filter((tool) => tool.type === "signature"),
    },
  ];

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
      <main className={bytes ? "workspace workspace-editor" : "workspace"}>
        <section className="welcome">
          <div className="welcome-copy">
            <div className="welcome-title-line">
              <p className="eyebrow">DOCUMENT STUDIO</p>
              <h1>{showDrafts ? "Your drafts" : fileName || "Make it a paperless day."}</h1>
            </div>
            <p className="subtle">{showDrafts ? "Pick up right where you left off." : bytes ? `${pageCount} ${pageCount === 1 ? "page" : "pages"} · Changes stay in your browser until you save.` : "Everything you need to shape a document, all in one friendly space."}</p>
          </div>
          {!showDrafts && <div className="actions">
            {bytes && <button className="danger" disabled={busy} onClick={discardCurrentDocument}>Discard & return home</button>}
            {bytes && <button className="secondary" disabled={busy} onClick={() => void saveDraft()}>▣ Save as draft</button>}
            {bytes && <button className="secondary" disabled={busy} onClick={() => void convertPdfToWord()}>⇧ Export to Word</button>}
            {bytes ? (
              <button className="primary" disabled={busy} onClick={() => setDownloadDialogOpen(true)}>↓ Download PDF</button>
            ) : (
              <button className="primary" onClick={() => fileInputRef.current?.click()}>＋ Open a PDF</button>
            )}
          </div>}
          <input ref={fileInputRef} hidden type="file" accept="application/pdf,.pdf" onChange={(e) => void acceptPdf(e.target.files?.[0])} />
          <input ref={imageInputRef} hidden type="file" accept="image/png,image/jpeg" onChange={(e) => void addOrReplaceImage(e)} />
        </section>
        {notice && <div className="notice" role="status">{notice}<button onClick={() => setNotice("")}>×</button></div>}
        {showDrafts ? (
          <section className="draft-grid">
            {drafts.length === 0 ? <div className="empty-card"><span>▤</span><h2>No drafts yet</h2><p>Open a PDF and save it to come back to it later.</p><button className="primary" onClick={() => { setShowDrafts(false); fileInputRef.current?.click(); }}>Open a PDF</button></div> :
              drafts.map((draft) => <article className="draft-card" key={draft.id}><div className="draft-icon">PDF</div><div className="draft-info"><strong>{draft.name}</strong><span>{draft.pageCount} pages{draft.updatedAt ? ` · Updated ${draft.updatedAt.toDate().toLocaleDateString()}` : ""}</span></div><div className="draft-actions"><button className="primary" onClick={() => void openDraft(draft)}>Open</button><button className="icon-button" aria-label={`Delete ${draft.name}`} onClick={() => void removeDraft(draft)}>×</button></div></article>)}
          </section>
        ) : bytes ? (
          <section className={`editor${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
            <aside className={`tool-panel${sidebarCollapsed ? " is-collapsed" : ""}`}>
              <div className="panel-heading">
                <span>EDIT TOOLS</span>
                <span className="pill">{pageCount} pages</span>
                <button
                  className="secondary undo-button"
                  aria-label="Undo last document change"
                  title="Undo last document change"
                  disabled={undoHistoryLength === 0 || busy}
                  onClick={undoLastChange}
                >
                  ↶ Undo
                </button>
                <button
                  className="icon-button sidebar-toggle"
                  aria-label={sidebarCollapsed ? "Expand editing sidebar" : "Collapse editing sidebar"}
                  title={sidebarCollapsed ? "Expand editing sidebar" : "Collapse editing sidebar"}
                  onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}
                >
                  {sidebarCollapsed ? "›" : "‹"}
                </button>
              </div>
              <div className="tool-section">
                <h3>Add to PDF</h3>
                <p>Click or drag to add items. Select a placed annotation to remove it.</p>
                {toolGroups.map((group) => (
                  <div className="placement-tool-group" key={group.label}>
                    <h4>{group.label}</h4>
                    <div className="placement-tool-grid">
                      {group.tools.map((tool) => (
                        <button
                          key={tool.type}
                          className={tool.type !== "signature" && placementTool === tool.type ? "primary" : "secondary"}
                          aria-pressed={tool.type !== "signature" && placementTool === tool.type}
                          onClick={() => {
                            if (tool.type === "signature") {
                              setPlacementTool(null);
                              setPlacementPreview(null);
                              placementGestureRef.current = null;
                              setPendingInkStrokes([]);
                              setSignatureDialogOpen(true);
                              setWrittenSignatureText("");
                              return;
                            }
                            if (tool.type === "textBox") {
                              addTextBox();
                              return;
                            }
                            const selectedTool = tool.type;
                            setPlacementTool((current) => current === selectedTool ? null : selectedTool);
                            setPlacementPreview(null);
                            placementGestureRef.current = null;
                          }}
                        >
                          ＋ {tool.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
                {selectedPdfMarkup && (
                  <button className="danger full" onClick={removeSelectedMarkup}>
                    Remove selected annotation
                  </button>
                )}
                {placementTool && (
                  <button className="secondary full" onClick={() => {
                    setPlacementTool(null);
                    setPlacementPreview(null);
                    placementGestureRef.current = null;
                    if (placementTool === "inkSignature") setPendingInkStrokes([]);
                  }}>
                    Cancel placement
                  </button>
                )}
                {(placementTool === "dropdown" || placementTool === "radio") && (
                  <label className="editor-label">
                    New field choices
                    <input
                      value={newFieldOptions}
                      onChange={(event) => setNewFieldOptions(event.target.value)}
                      placeholder="Choice 1, Choice 2"
                    />
                  </label>
                )}
                <label className="editor-label">
                  Annotation colour
                  <input
                    type="color"
                    value={annotationColor}
                    onChange={(event) => setAnnotationColor(event.target.value)}
                  />
                </label>
                {(newFormWidgets.length > 0 || pdfMarkups.length > 0) && (
                  <div className="pending-pdf-items">
                    {Array.from(new Set(newFormWidgets.map((widget) => widget.name))).map((name) => {
                      const field = newFormWidgets.find((widget) => widget.name === name);
                      return (
                        <div key={name}>
                          <span>{name}</span>
                          {field?.type === "dropdown" && (
                            <button
                              className="pending-field-edit"
                              aria-label={`Edit choices for ${name}`}
                              onClick={() => selectPdfFormField(field)}
                            >
                              Options
                            </button>
                          )}
                          <button
                            aria-label={`Remove ${name}`}
                            onClick={() => {
                              setNewFormWidgets((current) => current.filter((widget) => widget.name !== name));
                              setFormEdits((current) => current.filter((edit) => edit.name !== name));
                              setFormOptionsEdits((current) => current.filter((edit) => edit.name !== name));
                              if (selectedFormFieldName === name) {
                                setSelectedFormFieldName(null);
                                setDropdownOptionsDraft("");
                              }
                            }}
                          >×</button>
                        </div>
                      );
                    })}
                    {pdfMarkups.map((markup) => (
                      <div key={markup.id}>
                        <span>{placementTools.find((tool) => tool.type === markup.type)?.label ?? markup.type}</span>
                        <button
                          aria-label={`Remove ${markup.type} annotation`}
                          onClick={() => setPdfMarkups((current) => current.filter((item) => item.id !== markup.id))}
                        >×</button>
                      </div>
                    ))}
                  </div>
                )}
                {selectedFormField && (
                  <div className="selected-form-field-tools">
                    <p className="editor-hint">Selected field: {selectedFormField.name}</p>
                    <button className="danger full" onClick={removeSelectedFormField}>
                      Remove selected field
                    </button>
                  </div>
                )}
                {selectedFormDropdown && (
                  <div className="dropdown-options-editor">
                    <label className="editor-label">
                      Choices for {selectedFormDropdown.name}
                      <input
                        value={dropdownOptionsDraft}
                        onChange={(event) => setDropdownOptionsDraft(event.target.value)}
                        aria-describedby="dropdown-options-help"
                      />
                    </label>
                    <p id="dropdown-options-help" className="editor-hint">
                      Separate choices with commas. Add at least two distinct choices.
                    </p>
                    <button
                      className="secondary full"
                      onClick={() => saveDropdownOptions(selectedFormDropdown.name)}
                    >
                      Apply dropdown choices
                    </button>
                  </div>
                )}
              </div>
              <div className="tool-section text-editor-tools">
                <h3>Text editor</h3>
                <p>Double-click detected text to edit it on the preview, or select it to edit here.</p>
                <label className="format-controls detect-text-control">
                  <input
                    type="checkbox"
                    checked={detectTextEnabled}
                    onChange={(event) => setDetectTextEnabled(event.target.checked)}
                  />
                  Detect existing PDF text
                </label>
                {!detectTextEnabled && (
                  <p className="editor-hint">
                    Text detection is off; interactive form fields remain available on the PDF.
                  </p>
                )}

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

                <div className="tool-section">
                  <h3>Images</h3>
                  <p>Select a detected image to move or resize it. You can also replace it or add another.</p>
                  <button className="secondary full" onClick={() => imageInputRef.current?.click()}>
                    {selectedImageId ? "Replace selected image" : "＋ Add image"}
                  </button>
                  {(selectedImage || selectedImageEdit) && (
                    <button className="danger full" onClick={removeSelectedImage}>
                      Remove selected image
                    </button>
                  )}
                  <p className="editor-hint">
                    Existing images are replaced using a visual overlay; the original image data may remain in the PDF.
                  </p>
                </div>

                {selectedTextId && (
                  <>
                    <p className="editor-hint">Double-click the text on the PDF to edit it in place.</p>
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
                      Font
                      <select
                        value={
                          textBoxes.find((item) => item.id === selectedTextId)?.fontFamily ?? "Arial"
                        }
                        onChange={(e) =>
                          updateTextBox(selectedTextId, {
                            fontFamily: e.target.value as TextBoxFontFamily,
                          })
                        }
                      >
                        <option value="Arial">Arial</option>
                        <option value="Times New Roman">Times New Roman</option>
                        <option value="Courier New">Courier New</option>
                      </select>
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

                {hasPendingDocumentChanges && (
                  <button className="primary full" disabled={busy} onClick={() => void applyDocumentChanges()}>
                    Apply all changes
                  </button>
                )}

                <p className="editor-hint">
                  Select text or an image on the page to move or resize it. Downloading can
                  apply pending edits using your selected image quality.
                </p>
              </div>
              <div className="tool-section"><h3>Organize pages</h3><p>Changes apply to page {page + 1}.</p><div className="button-row"><button className="secondary" disabled={page === 0} onClick={() => void movePage(-1)}>↑ Move up</button><button className="secondary" disabled={page >= pageCount - 1} onClick={() => void movePage(1)}>↓ Move down</button></div><button className="secondary full" onClick={() => void extractPage()}>↗ Extract this page</button><button className="danger full" disabled={pageCount <= 1} onClick={() => void updatePdf((pdf) => { pdf.removePage(page); })}>− Remove this page</button><button className="secondary full" onClick={() => void updatePdf((pdf) => { pdf.addPage(); })}>＋ Add blank page</button></div>
            </aside>

            <div className="preview-area">
              <div className="preview-toolbar">
                {sidebarCollapsed && (
                  <button className="secondary sidebar-open" onClick={() => setSidebarCollapsed(false)}>
                    Show editing tools
                  </button>
                )}
                <div className="page-controls">
                  <button className="icon-button" aria-label="Previous page" disabled={page <= 0} onClick={() => setPage((current) => Math.max(0, current - 1))}>‹</button>
                  <span>PAGE {page + 1} OF {pageCount}</span>
                  <button className="icon-button" aria-label="Next page" disabled={page >= pageCount - 1} onClick={() => setPage((current) => Math.min(pageCount - 1, current + 1))}>›</button>
                </div>
                <div className="preview-zoom-controls">
                  <button
                    className="icon-button"
                    aria-label="Zoom out"
                    disabled={previewZoom <= 50}
                    onClick={() => setPreviewZoom((zoom) => Math.max(50, zoom - 10))}
                  >−</button>
                  <input
                    type="range"
                    min="50"
                    max="200"
                    step="10"
                    value={previewZoom}
                    aria-label="PDF preview zoom"
                    onChange={(event) => setPreviewZoom(Number(event.target.value))}
                  />
                  <span>{previewZoom}%</span>
                  <button
                    className="icon-button"
                    aria-label="Zoom in"
                    disabled={previewZoom >= 200}
                    onClick={() => setPreviewZoom((zoom) => Math.min(200, zoom + 10))}
                  >+</button>
                  <button className="secondary preview-fit" onClick={() => setPreviewZoom(100)}>
                    Fit content
                  </button>
                </div>
                <span className="preview-resolution">High quality preview</span>
              </div>
              <div
                className={`paper-wrap${previewZoom > 100 ? " is-zoomed" : ""}`}
                ref={paperWrapRef}
              >
              <div
                className="pdf-canvas-layer"
                style={{
                  width: canvasSize.width,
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
                        setSelectedImageId(null);
                        setSelectedMarkupId(null);
                      }
                    }}
                    onTouchStart={(e) => {
                      if (e.target === e.target.getStage()) {
                        setSelectedTextId(null);
                        setSelectedPdfTextId(null);
                        setSelectedImageId(null);
                        setSelectedMarkupId(null);
                      }
                    }}
                  >
                    <Layer>
                      {pdfTextItems.map((item) => {
                        const edit = pdfTextEdits.find(
                          (candidate) => candidate.id === item.id && candidate.page === page
                        );
                        const current: EditablePdfText = {
                          ...(edit ?? {
                            ...item,
                            page,
                            replacement: item.text,
                            originalX: item.x,
                            originalY: item.y,
                            originalWidth: item.width,
                            originalHeight: item.height,
                          }),
                          changed: Boolean(edit),
                        };
                        return (
                          <Fragment key={`pdf-text-${item.id}`}>
                            {edit && (
                              <Rect
                                x={edit.originalX}
                                y={edit.originalY}
                                width={edit.originalWidth}
                                height={edit.originalHeight}
                                fill="white"
                                listening={false}
                              />
                            )}
                            <EditablePdfTextBox
                              item={current}
                              selected={selectedPdfTextId === item.id}
                              onSelect={() => selectPdfText(item)}
                              onEdit={() => editPdfTextOnPage(item)}
                              onChange={updatePdfTextEdit}
                            />
                          </Fragment>
                        );
                      })}
                      {imageItems.map((item) => {
                        const edit = imageEdits.find((candidate) => candidate.id === item.id);
                        const current = edit ?? { ...item, isNew: false, deleted: false };
                        return (
                          <Fragment key={`image-${item.id}`}>
                            {!edit && (
                              <Rect
                                x={item.x}
                                y={item.y}
                                width={item.width}
                                height={item.height}
                                fill="rgba(49, 94, 232, 0.015)"
                                stroke={selectedImageId === item.id ? "#315ee8" : "rgba(49, 94, 232, 0.3)"}
                                strokeWidth={selectedImageId === item.id ? 2 : 0.7}
                                onClick={() => selectImage(item)}
                                onTap={() => selectImage(item)}
                              />
                            )}
                            {edit && (
                              <Rect
                                x={item.x}
                                y={item.y}
                                width={item.width}
                                height={item.height}
                                fill="white"
                                listening={false}
                              />
                            )}
                            {!current.deleted && (edit || selectedImageId === item.id) && (
                              <EditableImage
                                item={current}
                                selected={selectedImageId === item.id}
                                onSelect={() => selectImage(item)}
                                onChange={updateImageGeometry}
                              />
                            )}
                          </Fragment>
                        );
                      })}
                      {imageEdits.filter((edit) => edit.isNew && edit.page === page).map((item) => (
                        <EditableImage
                          key={`new-image-${item.id}`}
                          item={item}
                          selected={selectedImageId === item.id}
                          onSelect={() => setSelectedImageId(item.id)}
                          onChange={updateImageGeometry}
                        />
                      ))}
                      {textBoxes.map((item) => (
                        <EditableTextBox
                          key={item.id}
                          item={item}
                          selected={selectedTextId === item.id}
                          onSelect={() => selectTextBox(item.id)}
                          onEdit={() => editTextBoxOnPage(item.id)}
                          onChange={(next) =>
                            setTextBoxes((current) =>
                              current.map((box) =>
                                box.id === next.id ? next : box
                              )
                            )
                          }
                        />
                      ))}
                      {pdfMarkups.filter((item) => item.page === page).map((markup) => {
                        const points = markup.points;
                        if (markup.type === "inkSignature") {
                          return (
                            <EditableInkSignature
                              key={markup.id}
                              markup={markup}
                              selected={selectedMarkupId === markup.id}
                              onSelect={() => selectPdfMarkup(markup.id)}
                              onChange={(next) =>
                                setPdfMarkups((current) =>
                                  current.map((item) => item.id === next.id ? next : item)
                                )
                              }
                            />
                          );
                        }
                        if (markup.type === "line" || markup.type === "arrow") {
                          const x1 = points[0] ?? markup.x;
                          const y1 = points[1] ?? markup.y;
                          const x2 = points[2] ?? markup.x + markup.width;
                          const y2 = points[3] ?? markup.y + markup.height;
                          const angle = Math.atan2(y2 - y1, x2 - x1);
                          return (
                            <Fragment key={markup.id}>
                              <KonvaLine
                                points={[x1, y1, x2, y2]}
                                stroke={markup.color}
                                strokeWidth={2}
                                listening={false}
                              />
                              {markup.type === "arrow" && (
                                <KonvaLine
                                  points={[
                                    x2 - 11 * Math.cos(angle - Math.PI / 6),
                                    y2 - 11 * Math.sin(angle - Math.PI / 6),
                                    x2,
                                    y2,
                                    x2 - 11 * Math.cos(angle + Math.PI / 6),
                                    y2 - 11 * Math.sin(angle + Math.PI / 6),
                                  ]}
                                  stroke={markup.color}
                                  strokeWidth={2}
                                  listening={false}
                                />
                              )}
                            </Fragment>
                          );
                        }
                        if (markup.type === "rectangle") {
                          return (
                            <Rect
                              key={markup.id}
                              x={markup.x}
                              y={markup.y}
                              width={markup.width}
                              height={markup.height}
                              stroke={markup.color}
                              strokeWidth={2}
                              listening={false}
                            />
                          );
                        }
                        if (markup.type === "ellipse") {
                          return (
                            <KonvaEllipse
                              key={markup.id}
                              x={markup.x + markup.width / 2}
                              y={markup.y + markup.height / 2}
                              radiusX={markup.width / 2}
                              radiusY={markup.height / 2}
                              stroke={markup.color}
                              strokeWidth={2}
                              listening={false}
                            />
                          );
                        }
                        if (markup.type === "highlight" || markup.type === "underline" || markup.type === "strikeout") {
                          return (
                            <Rect
                              key={markup.id}
                              x={markup.x}
                              y={markup.type === "highlight" ? markup.y : markup.y + markup.height * (markup.type === "underline" ? 0.88 : 0.48)}
                              width={markup.width}
                              height={markup.type === "highlight" ? markup.height : 2}
                              fill={markup.color}
                              opacity={markup.type === "highlight" ? 0.32 : 1}
                              listening={false}
                            />
                          );
                        }
                        return (
                          <Fragment key={markup.id}>
                            {markup.type === "stickyNote" && (
                              <Rect
                                x={markup.x}
                                y={markup.y}
                                width={markup.width}
                                height={markup.height}
                                fill="#fff5c2"
                                stroke={markup.color}
                                strokeWidth={1}
                                listening={false}
                              />
                            )}
                            <KonvaText
                              x={markup.x}
                              y={markup.y}
                              width={markup.width}
                              height={markup.height}
                              text={markup.type === "stamp" ? "DRAFT" : markup.text}
                              fontSize={markup.type === "stamp" ? 18 : markup.type === "freeText" ? fitCanvasText(markup.text, Math.min(32, markup.height * 0.72), markup.width - 8) : 13}
                              fontStyle={markup.type === "stamp" ? "bold" : markup.type === "freeText" ? "italic" : "normal"}
                              fontFamily={markup.type === "freeText" ? "cursive" : undefined}
                              fill={markup.color}
                              padding={4}
                              listening={false}
                            />
                          </Fragment>
                        );
                      })}
                      {pdfMarkups.filter((item) => item.page === page).map((markup) => {
                        if (markup.type === "inkSignature") return null;
                        const selected = selectedMarkupId === markup.id;
                        const padding = 10;
                        const hitWidth = Math.max(24, markup.width);
                        const hitHeight = Math.max(24, markup.height);
                        const hitX = markup.x - (hitWidth - markup.width) / 2;
                        const hitY = markup.y - (hitHeight - markup.height) / 2;
                        return (
                          <Fragment key={`markup-hit-${markup.id}`}>
                            <Rect
                              x={hitX}
                              y={hitY}
                              width={hitWidth}
                              height={hitHeight}
                              fill="rgba(0, 0, 0, 0.001)"
                              onClick={() => selectPdfMarkup(markup.id)}
                              onTap={() => selectPdfMarkup(markup.id)}
                            />
                            {selected && (
                              <Rect
                                x={markup.x - padding}
                                y={markup.y - padding}
                                width={markup.width + padding * 2}
                                height={markup.height + padding * 2}
                                stroke="#315ee8"
                                dash={[5, 3]}
                                strokeWidth={1.5}
                                listening={false}
                              />
                            )}
                          </Fragment>
                        );
                      })}
                    </Layer>
                  </Stage>
                )}
                <div
                  className={`pdf-form-overlay${placementTool ? " is-placing" : ""}${placementTool === "inkSignature" ? " is-ink-signature" : ""}`}
                  aria-label="Interactive PDF fields"
                  onPointerDown={startPlacement}
                  onPointerMove={movePlacement}
                  onPointerUp={finishPlacement}
                >
                {pageFormWidgets.map((widget) => {
                  const edit = formEdits.find((item) => item.name === widget.name);
                  const value = edit?.value ?? widget.value;
                  const dropdownOptions = formOptionsEdits.find(
                    (item) => item.name === widget.name
                  )?.options ?? widget.options;
                  const selectedClass = selectedFormFieldName === widget.name
                    ? " is-selected"
                    : "";
                  const position = {
                    left: `${(widget.x / canvasSize.width) * 100}%`,
                    top: `${(widget.y / canvasSize.height) * 100}%`,
                    width: `${(widget.width / canvasSize.width) * 100}%`,
                    height: `${(widget.height / canvasSize.height) * 100}%`,
                  };
                  if (widget.type === "signature") {
                    return (
                      <div
                        key={widget.id}
                        className={`pdf-form-control pdf-signature-control${selectedClass}`}
                        aria-label={widget.name}
                        title={`${widget.name}: sign using another PDF app`}
                        style={position}
                        role="button"
                        tabIndex={0}
                        onClick={() => selectPdfFormField(widget)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            selectPdfFormField(widget);
                          }
                        }}
                      >
                        Signature
                      </div>
                    );
                  }
                  if (widget.type === "button" || widget.type === "richText") {
                    return (
                      <div
                        key={widget.id}
                        className={`pdf-form-control pdf-form-control-detected${selectedClass}`}
                        aria-label={`${widget.name} ${widget.type === "button" ? "button" : "rich-text field"}`}
                        title={`${widget.name}${widget.type === "richText" ? ": rich-text field (read-only)" : ": button field"}`}
                        style={position}
                        role="button"
                        tabIndex={0}
                        onClick={() => selectPdfFormField(widget)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            selectPdfFormField(widget);
                          }
                        }}
                      />
                    );
                  }
                  if (widget.type === "dropdown") {
                    return (
                      <select
                        key={widget.id}
                        className={`pdf-form-control${selectedClass}`}
                        aria-label={widget.name}
                        title={widget.name}
                        style={position}
                        value={typeof value === "string" ? value : ""}
                        onFocus={() => selectPdfFormField(widget)}
                        onChange={(event) => updateFormValue(widget, event.target.value)}
                      >
                        {!value && <option value="">Select…</option>}
                        {dropdownOptions.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    );
                  }
                  if (widget.type === "optionList") {
                    const selectedOptions = Array.isArray(value) ? value : [];
                    return (
                      <select
                        key={widget.id}
                        className={`pdf-form-control${selectedClass}`}
                        aria-label={widget.name}
                        title={widget.name}
                        style={position}
                        multiple={widget.multiple}
                        value={widget.multiple ? selectedOptions : selectedOptions[0] ?? ""}
                        onFocus={() => selectPdfFormField(widget)}
                        onChange={(event) => updateFormValue(
                          widget,
                          widget.multiple
                            ? Array.from(event.currentTarget.selectedOptions, (option) => option.value)
                            : event.currentTarget.value ? [event.currentTarget.value] : []
                        )}
                      >
                        {dropdownOptions.map((option) => (
                          <option key={option} value={option}>{option}</option>
                        ))}
                      </select>
                    );
                  }
                  if (widget.type === "text") {
                    return (
                      <input
                        key={widget.id}
                        className={`pdf-form-control${selectedClass}`}
                        aria-label={widget.name}
                        title={widget.name}
                        style={position}
                        value={typeof value === "string" ? value : ""}
                        onFocus={() => selectPdfFormField(widget)}
                        onChange={(event) => updateFormValue(widget, event.target.value)}
                      />
                    );
                  }
                  return (
                    <input
                      key={widget.id}
                      className={`pdf-form-control pdf-form-control-choice${widget.type === "radio" ? " pdf-form-control-radio" : ""}${selectedClass}`}
                      type={widget.type === "checkbox" ? "checkbox" : "radio"}
                      aria-label={widget.type === "radio" ? `${widget.name}: ${widget.option}` : widget.name}
                      title={widget.type === "radio" ? `${widget.name}: ${widget.option}` : widget.name}
                      name={widget.name}
                      style={position}
                      onFocus={() => selectPdfFormField(widget)}
                      checked={widget.type === "checkbox"
                        ? value === true
                        : value === widget.option}
                      onChange={(event) => updateFormValue(
                        widget,
                        widget.type === "checkbox" ? event.target.checked : widget.option ?? ""
                      )}
                    />
                  );
                })}
                {selectedFormDropdownOnPage && (
                  <div
                    className="pdf-inline-choice-editor"
                    aria-label={`Edit choices for ${selectedFormDropdownOnPage.name}`}
                    style={dropdownEditorPosition}
                    onPointerDown={(event) => event.stopPropagation()}
                  >
                    <div className="pdf-inline-choice-heading">
                      <strong>Dropdown choices</strong>
                      <button
                        type="button"
                        aria-label="Close dropdown choice editor"
                        onClick={() => setSelectedFormFieldName(null)}
                      >
                        ×
                      </button>
                    </div>
                    <input
                      aria-label={`Choices for ${selectedFormDropdownOnPage.name}`}
                      value={dropdownOptionsDraft}
                      onChange={(event) => setDropdownOptionsDraft(event.target.value)}
                    />
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => saveDropdownOptions(selectedFormDropdownOnPage.name)}
                    >
                      Apply choices
                    </button>
                  </div>
                )}
                {placementPreview?.type === "inkSignature" && (
                  <svg
                    className="placement-ink-preview"
                    viewBox={`0 0 ${canvasSize.width} ${canvasSize.height}`}
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    {pendingInkStrokes.map((stroke, strokeIndex) => (
                      <polyline
                        key={strokeIndex}
                        points={stroke.map((coordinate, index) => (
                          coordinate + (index % 2 === 0
                            ? placementPreview.end.x
                            : placementPreview.end.y)
                        ).toFixed(2)).join(",")}
                        fill="none"
                        stroke={annotationColor}
                        strokeWidth="3"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ))}
                  </svg>
                )}
                {placementPreview && placementPreview.type !== "inkSignature" && (
                  <div
                    className="placement-hint"
                    style={{
                      left: `${(Math.min(placementPreview.start.x, placementPreview.end.x) / canvasSize.width) * 100}%`,
                      top: `${(Math.min(placementPreview.start.y, placementPreview.end.y) / canvasSize.height) * 100}%`,
                      width: `${(Math.max(1, Math.abs(placementPreview.end.x - placementPreview.start.x)) / canvasSize.width) * 100}%`,
                      height: `${(Math.max(1, Math.abs(placementPreview.end.y - placementPreview.start.y)) / canvasSize.height) * 100}%`,
                    }}
                  />
                )}
                </div>
                {editingTextBox && canvasSize.width > 0 && (
                  <textarea
                    className="pdf-inline-text-editor"
                    aria-label="Edit text box content on the PDF"
                    autoFocus
                    rows={2}
                    value={editingTextBox.text}
                    style={{
                      left: `${(editingTextBox.x / canvasSize.width) * 100}%`,
                      top: `${(editingTextBox.y / canvasSize.height) * 100}%`,
                      width: `${(editingTextBox.width / canvasSize.width) * 100}%`,
                      minHeight: `${Math.max(42, editingTextBox.fontSize * 1.6) * canvasDisplayScale}px`,
                      color: editingTextBox.color,
                      fontSize: `${editingTextBox.fontSize * canvasDisplayScale}px`,
                      fontFamily: editingTextBox.fontFamily,
                      fontWeight: editingTextBox.bold ? "bold" : "normal",
                      fontStyle: editingTextBox.italic ? "italic" : "normal",
                      textDecoration: editingTextBox.underline ? "underline" : "none",
                      textAlign: editingTextBox.align,
                    }}
                    onChange={(event) =>
                      updateTextBox(editingTextBox.id, { text: event.target.value })
                    }
                    onBlur={() => setEditingTextBoxId(null)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setEditingTextBoxId(null);
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                  />
                )}
                {editingPdfTextItem && canvasSize.width > 0 && canvasSize.height > 0 && (
                  <textarea
                    className="pdf-inline-text-editor"
                    aria-label="Edit detected PDF text on the preview"
                    autoFocus
                    rows={2}
                    value={editingPdfTextEdit?.replacement ?? editingPdfTextItem.text}
                    style={{
                      left: `${(editingPdfTextItem.x / canvasSize.width) * 100}%`,
                      top: `${(editingPdfTextItem.y / canvasSize.height) * 100}%`,
                      width: `${(Math.max(1, Math.min(
                        canvasSize.width - editingPdfTextItem.x,
                        Math.max(editingPdfTextItem.width, 120)
                      )) / canvasSize.width) * 100}%`,
                      minHeight: `${Math.max(
                        32,
                        editingPdfTextItem.height,
                        editingPdfTextItem.fontSize * editingPdfTextItem.scale * 1.6
                      ) * canvasDisplayScale}px`,
                      color: "#000",
                      fontSize: `${Math.max(4, editingPdfTextItem.fontSize * editingPdfTextItem.scale * canvasDisplayScale)}px`,
                      fontFamily: "Arial, sans-serif",
                    }}
                    onChange={(event) => updateSelectedPdfText(event.target.value)}
                    onBlur={() => setEditingPdfTextId(null)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setEditingPdfTextId(null);
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                  />
                )}
              </div>
              </div>
            </div>
          </section>
        ) : (
          <p className="home-prompt">Open a PDF to start editing or export its text to Word.</p>
        )}
        {signatureDrawingOpen && bytes && (
          <div className="dialog-backdrop signature-dialog-backdrop">
            <section className="download-dialog signature-dialog" role="dialog" aria-modal="true" aria-labelledby="signature-drawing-title">
              <div className="dialog-heading">
                <div>
                  <p className="eyebrow">INK SIGNATURE</p>
                  <h2 id="signature-drawing-title">Draw your signature</h2>
                </div>
                <button
                  className="icon-button"
                  aria-label="Close signature drawing"
                  onClick={() => {
                    setSignatureDrawingOpen(false);
                    setInkSignatureStrokes([]);
                    setActiveInkStroke(null);
                    activeInkStrokeRef.current = null;
                  }}
                >×</button>
              </div>
              <div
                className="signature-pad"
                aria-label="Signature drawing area. Lift your pointer to add another stroke."
                onPointerDown={startSignatureStroke}
                onPointerMove={moveSignatureStroke}
                onPointerUp={finishSignatureStroke}
                onPointerCancel={finishSignatureStroke}
              >
                <svg
                  viewBox={`0 0 ${SIGNATURE_PAD_SIZE.width} ${SIGNATURE_PAD_SIZE.height}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {[...inkSignatureStrokes, ...(activeInkStroke ? [activeInkStroke] : [])].map((stroke, index) => (
                    <polyline
                      key={index}
                      points={stroke.map((coordinate) => coordinate.toFixed(2)).join(",")}
                      fill="none"
                      stroke={annotationColor}
                      strokeWidth="4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ))}
                </svg>
              </div>
              <p className="editor-hint">
                Draw for as long as you need. Lift your pen or pointer and continue with another
                stroke; the preview stays visible.
              </p>
              <div className="button-row signature-pad-actions">
                <button
                  className="secondary"
                  disabled={inkSignatureStrokes.length === 0 || activeInkStroke !== null}
                  onClick={() => setInkSignatureStrokes((strokes) => strokes.slice(0, -1))}
                >
                  Undo stroke
                </button>
                <button
                  className="secondary"
                  disabled={inkSignatureStrokes.length === 0 && activeInkStroke === null}
                  onClick={() => {
                    setInkSignatureStrokes([]);
                    setActiveInkStroke(null);
                    activeInkStrokeRef.current = null;
                  }}
                >
                  Clear
                </button>
              </div>
              <div className="button-row dialog-actions">
                <button
                  className="secondary"
                  onClick={() => {
                    setSignatureDrawingOpen(false);
                    setInkSignatureStrokes([]);
                    setActiveInkStroke(null);
                    activeInkStrokeRef.current = null;
                  }}
                >
                  Cancel
                </button>
                <button
                  className="primary"
                  disabled={inkSignatureStrokes.length === 0 || activeInkStroke !== null}
                  onClick={() => {
                    setPendingInkStrokes(fitSignatureStrokes(inkSignatureStrokes));
                    setSignatureDrawingOpen(false);
                    setPlacementTool("inkSignature");
                    setPlacementPreview(null);
                    placementGestureRef.current = null;
                    setNotice("Move over the PDF to preview your signature, then click to place it.");
                  }}
                >
                  Confirm signature
                </button>
              </div>
            </section>
          </div>
        )}
        {signatureDialogOpen && bytes && (
          <div className="dialog-backdrop signature-dialog-backdrop">
            <section className="download-dialog signature-dialog" role="dialog" aria-modal="true" aria-labelledby="signature-dialog-title">
              <div className="dialog-heading">
                <div>
                  <p className="eyebrow">ADD A SIGNATURE</p>
                  <h2 id="signature-dialog-title">Choose a signature method</h2>
                </div>
                <button className="icon-button" aria-label="Close signature options" onClick={() => setSignatureDialogOpen(false)}>×</button>
              </div>
              <button
                className="secondary full signature-method-button"
                onClick={() => {
                  setSignatureDialogOpen(false);
                  setSignatureDrawingOpen(true);
                  setInkSignatureStrokes([]);
                  setActiveInkStroke(null);
                  activeInkStrokeRef.current = null;
                  setPlacementPreview(null);
                  placementGestureRef.current = null;
                }}
              >
                Draw an ink signature
              </button>
              <label className="editor-label">
                Or type your signature
                <input
                  autoFocus
                  value={writtenSignatureText}
                  onChange={(event) => setWrittenSignatureText(event.target.value)}
                  placeholder="Type your name"
                  maxLength={100}
                />
              </label>
              <div className="signature-written-preview" aria-live="polite">
                {writtenSignatureText.trim() || "Your signature"}
              </div>
              <button
                className="primary full"
                disabled={!writtenSignatureText.trim()}
                onClick={() => {
                  setSignatureDialogOpen(false);
                  setPlacementTool("freeText");
                  setPlacementPreview(null);
                  placementGestureRef.current = null;
                  setPendingInkStrokes([]);
                  setNotice("Click on the PDF page to place your written signature.");
                }}
              >
                Use written signature
              </button>
              <p className="editor-hint">
                Ink signatures can be drawn on the page with a live preview. Written signatures are
                added as styled text.
              </p>
            </section>
          </div>
        )}
        {downloadDialogOpen && bytes && (
          <div className="dialog-backdrop">
            <section className="download-dialog" role="dialog" aria-modal="true" aria-labelledby="download-dialog-title">
              <div className="dialog-heading">
                <div>
                  <p className="eyebrow">EXPORT SETTINGS</p>
                  <h2 id="download-dialog-title">Download PDF</h2>
                </div>
                <button className="icon-button" aria-label="Close download settings" onClick={() => setDownloadDialogOpen(false)}>×</button>
              </div>
              <p className="subtle">
                Your PDF remains vector-based and searchable. These options only affect images in
                edits that have not yet been applied.
              </p>
              {hasPendingImageChanges ? (
                <>
                  <label className="editor-label">
                    Image resolution
                    <select
                      value={downloadSettings.dpi}
                      onChange={(event) => setDownloadSettings((current) => ({
                        ...current,
                        dpi: Number(event.target.value),
                      }))}
                    >
                      <option value={150}>Screen (150 DPI)</option>
                      <option value={300}>High (300 DPI)</option>
                      <option value={600}>Print (600 DPI)</option>
                    </select>
                  </label>
                  <label className="editor-label">
                    JPEG quality
                    <select
                      value={downloadSettings.jpegQuality}
                      onChange={(event) => setDownloadSettings((current) => ({
                        ...current,
                        jpegQuality: Number(event.target.value),
                      }))}
                    >
                      <option value={0.75}>Smaller file (75%)</option>
                      <option value={0.9}>High quality (90%)</option>
                      <option value={0.98}>Maximum quality (98%)</option>
                    </select>
                  </label>
                  <p className="editor-hint">
                    Image resolution is capped by the source image. JPEG quality applies to JPEG
                    images; PNG images stay lossless.
                  </p>
                </>
              ) : (
                <p className="editor-hint">
                  There are no unapplied image edits, so the existing image data will be preserved
                  unchanged. Make image edits before downloading to choose their export resolution
                  and quality.
                </p>
              )}
              <div className="button-row dialog-actions">
                <button className="secondary" disabled={busy} onClick={() => setDownloadDialogOpen(false)}>Cancel</button>
                <button className="secondary" disabled={busy} onClick={() => void convertPdfToWord()}>
                  {busy ? "Converting…" : "Export to Word"}
                </button>
                <button className="primary" disabled={busy} onClick={() => void downloadWithSettings()}>
                  {busy ? "Preparing PDF…" : hasPendingDocumentChanges ? "Apply & download" : "Download"}
                </button>
              </div>
            </section>
          </div>
        )}
        <footer>Private by design · Your documents are stored in your account</footer>
      </main>
    </div>
  );
}

export default App;
