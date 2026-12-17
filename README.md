# Paperdesk

Paperdesk is a browser-based PDF workspace built with React, TypeScript, PDF.js, and pdf-lib. It can open and preview PDFs, add text to pages, reorder/remove/extract pages, add blank pages, export selectable PDF text to Word `.docx`, and save drafts to a Firebase account.

## Run locally

1. Install Node.js 22 or newer.
2. Copy `.env.example` to `.env` and fill in the web app configuration from your Firebase project.
3. In Firebase Console, enable **Authentication → Email/Password**, create a **Cloud Firestore** database and **Storage** bucket, and deploy the rules in `firestore.rules` and `storage.rules`.
4. Install and start:

   ```sh
   npm install
   npm run dev
   ```

   In Windows PowerShell, use `npm.cmd install` and `npm.cmd run dev` if script execution blocks `npm`. Then open the URL printed by Vite (normally `http://localhost:5173`). In VS Code, install dependencies once and press **F5** with the **Launch Edge** configuration to start Vite and open the app.

Email verification is required before the workspace is available. Firebase web configuration is included in the client bundle by design; access control is enforced by Firebase Authentication and the included user-scoped rules. Never put service-account credentials in this app.

## Publish on GitHub Pages

1. Push this project to a GitHub repository. The Pages base path is inferred from the repository name during deployment.
2. Add the five `VITE_FIREBASE_*` values from `.env.example` as repository **Actions secrets**.
3. In repository **Settings → Pages**, select **GitHub Actions** as the build and deployment source.
4. Add the deployed Pages URL to Firebase Authentication's **Authorized domains**.
5. Push to the `main` branch or run the **Deploy Paperdesk to GitHub Pages** workflow.

## Current editing scope

Add, move, and resize text boxes; double-click a text box on the PDF to edit its content in place, and choose its font family in the tools panel. Text detection is enabled automatically when a PDF is opened; use the text detection toggle to turn it off if needed. Detected PDF text can be replaced, removed, moved, or resized, with text-layer-aligned bounds including rotated text. Interactive form fields and embedded images are detected automatically as each page is previewed. Text fields, dropdowns, option lists, radio buttons, and checkboxes are editable in the PDF preview; button, signature, and rich-text fields are identified, with rich-text fields read-only. Select an existing form field in the preview to remove it; select a dropdown to edit its choices in the tools panel or in the on-page choice editor. These changes, along with field values, are included when applying or downloading edits and can be undone. The editor keeps up to 50 undo steps for document changes. The Add to PDF palette groups form fields, text and markup, shapes, and signatures. Select a placed annotation on the page to remove it; select detected text to remove it from the text tools. Dropdown and radio button choices for new fields are configurable before placement, and dropdown choices can also be edited on the page. The Signature option lets users draw an ink signature with a live preview, add multiple pen strokes, and confirm before placing it, or type a written signature and preview it before placement. Ink signatures can be moved or resized on the page. Printed controls that are not interactive PDF fields are not editable. Existing digital-signature fields can be signed in another PDF application; the editor does not offer adding new signature fields. Ink and written signatures are visual marks, not cryptographic signatures. Detected embedded images can be moved, resized, replaced, or visually removed, and PNG/JPEG images can be added. Existing-image edits use a rendered crop and a visual cover, so nearby page content may be included in the crop and original image data may remain in the PDF. Scanned text without embedded text data cannot be selected without OCR. Replacing rotated text may not preserve its original rotation. The editor uses a high-density preview that fits the available workspace, with a fully collapsible tools sidebar that opens from the side on small screens. Download settings let users select resolution and JPEG quality for unapplied image edits; existing PDF content remains vector-based and is not rasterized. PDF-to-Word export preserves selectable text and page breaks; it does not preserve the original layout, images, form controls, or scanned text without OCR. Apply pending changes before saving a draft or organizing pages; downloading can apply pending edits. Cancel discards the current document and returns to the home screen. Documents are processed in the browser; drafts are stored in the signed-in user's Firebase Storage folder.
