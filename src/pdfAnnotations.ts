import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFString,
} from "pdf-lib";
import type { PDFPage } from "pdf-lib";

export type NativeMarkupType =
  | "freeText"
  | "stickyNote"
  | "highlight"
  | "underline"
  | "strikeout"
  | "rectangle"
  | "ellipse"
  | "line"
  | "arrow"
  | "stamp"
  | "inkSignature";

export type NativeMarkupData = {
  id: string;
  type: NativeMarkupType;
  color: string;
  text: string;
  points: number[];
  quadPoints?: number[];
};

type PdfRectangle = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function colorComponents(color: string) {
  const hex = color.replace("#", "");
  return [
    parseInt(hex.slice(0, 2), 16) / 255,
    parseInt(hex.slice(2, 4), 16) / 255,
    parseInt(hex.slice(4, 6), 16) / 255,
  ];
}

export function addNativeMarkup(
  pdf: PDFDocument,
  page: PDFPage,
  markup: NativeMarkupData,
  rect: PdfRectangle
) {
  const context = pdf.context;
  const subtype = {
    freeText: "FreeText",
    stickyNote: "Text",
    highlight: "Highlight",
    underline: "Underline",
    strikeout: "StrikeOut",
    rectangle: "Square",
    ellipse: "Circle",
    line: "Line",
    arrow: "Line",
    stamp: "Stamp",
    inkSignature: "Ink",
  }[markup.type];

  const annotation = context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of(subtype),
    Rect: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height],
    F: 4,
    C: colorComponents(markup.color),
    T: PDFHexString.fromText("Paperdesk"),
    NM: PDFHexString.fromText(`paperdesk-${markup.id}`),
    Contents: PDFHexString.fromText(markup.text),
    BS: { Type: PDFName.of("Border"), W: 1, S: PDFName.of("S") },
  });

  if (markup.type === "freeText") {
    annotation.set(
      PDFName.of("DA"),
      PDFString.of(`/Helv 12 Tf ${colorComponents(markup.color).join(" ")} rg`)
    );
    annotation.set(PDFName.of("Q"), PDFNumber.of(0));
  } else if (markup.type === "stickyNote") {
    annotation.set(PDFName.of("Name"), PDFName.of("Comment"));
  } else if (markup.type === "highlight" || markup.type === "underline" || markup.type === "strikeout") {
    annotation.set(PDFName.of("QuadPoints"), context.obj(markup.quadPoints ?? []));
    annotation.set(PDFName.of("CA"), PDFNumber.of(markup.type === "highlight" ? 0.35 : 1));
  } else if (markup.type === "line" || markup.type === "arrow") {
    annotation.set(PDFName.of("L"), context.obj(markup.points));
    if (markup.type === "arrow") {
      annotation.set(
        PDFName.of("LE"),
        context.obj([PDFName.of("None"), PDFName.of("ClosedArrow")])
      );
    }
  } else if (markup.type === "stamp") {
    annotation.set(PDFName.of("Name"), PDFName.of("Draft"));
  } else if (markup.type === "inkSignature") {
    annotation.set(PDFName.of("InkList"), context.obj([markup.points]));
  }

  page.node.addAnnot(context.register(annotation));
}

export function addDigitalSignatureField(
  pdf: PDFDocument,
  page: PDFPage,
  name: string,
  rect: PdfRectangle
) {
  const context = pdf.context;
  const form = pdf.getForm();
  const field = context.obj({
    FT: PDFName.of("Sig"),
    T: PDFHexString.fromText(name),
    Ff: 0,
    TU: PDFHexString.fromText("Blank signature field; sign using another PDF app."),
  });
  const fieldRef = context.register(field);
  const widget = context.obj({
    Type: PDFName.of("Annot"),
    Subtype: PDFName.of("Widget"),
    Rect: [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height],
    P: page.ref,
    Parent: fieldRef,
    F: 4,
    BS: { Type: PDFName.of("Border"), W: 1, S: PDFName.of("S") },
    MK: { BC: [0.19, 0.36, 0.91], BG: [1, 1, 1] },
  });
  const widgetRef = context.register(widget);
  field.set(PDFName.of("Kids"), context.obj([widgetRef]));
  form.acroForm.addField(fieldRef);
  form.acroForm.dict.set(PDFName.of("SigFlags"), PDFNumber.of(1));
  page.node.addAnnot(widgetRef);
}
