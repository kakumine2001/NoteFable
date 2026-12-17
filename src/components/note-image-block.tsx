"use client";

import { createImageBlockConfig, imageParse } from "@blocknote/core";
import { createReactBlockSpec, ImageBlock, ImagePreview, ImageToExternalHTML } from "@blocknote/react";
import { FileImage } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "@/components/i18n-provider";
import { isImeKeyEvent } from "@/lib/ime";
import { NOTE_MEDIA_TEXT_LIMITS } from "@/lib/note-document";
import { resizedImageWidth } from "@/lib/note-media-interaction";

export const NoteImageContext = createContext<{
  captionId: string | null;
  editCaption: (id: string | null) => void;
} | null>(null);

export function NoteImageProvider({ editable, children }: { editable: boolean; children: ReactNode }) {
  const [captionId, editCaption] = useState<string | null>(null);
  const controls = useMemo(() => editable ? { captionId, editCaption } : null, [editable, captionId]);
  if (!editable && captionId) editCaption(null);
  return <NoteImageContext.Provider value={controls}>{children}</NoteImageContext.Provider>;
}

function CaptionEditor({ caption, save, close }: { caption: string; save: (value: string) => void; close: () => void }) {
  const t = useT();
  const input = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = input.current!;
    field.focus({ preventScroll: true });
    field.setSelectionRange(field.value.length, field.value.length);
    field.scrollIntoView({ block: "nearest" });
    // Some virtual keyboards send only beforeinput for Return.
    const finish = (event: InputEvent) => {
      if (!event.isComposing && (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph")) {
        event.preventDefault();
        field.blur();
      }
    };
    field.addEventListener("beforeinput", finish);
    return () => field.removeEventListener("beforeinput", finish);
  }, []);
  return <textarea
    ref={input}
    rows={1}
    enterKeyHint="done"
    dir="auto"
    aria-label={t("Edit caption")}
    placeholder={t("Add caption")}
    maxLength={NOTE_MEDIA_TEXT_LIMITS.caption}
    defaultValue={caption}
    onChange={(event) => {
      // Captions wrap visually, but the stored value is a single line.
      const field = event.currentTarget;
      const value = field.value.replace(/[\u0000-\u001f\u007f]/g, " ");
      if (field.value !== value) field.value = value;
      save(value);
    }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (!isImeKeyEvent(event.nativeEvent) && (event.key === "Enter" || event.key === "Escape")) {
        event.preventDefault();
        event.currentTarget.blur();
      }
    }}
    onBlur={close}
  />;
}

export const createNoteImageBlockSpec = createReactBlockSpec(createImageBlockConfig, {
  meta: { fileBlockAccept: ["image/*"] },
  parse: imageParse(),
  toExternalHTML: ImageToExternalHTML,
  runsBefore: ["file"],
  render: function NoteImage(props) {
    const { block, editor } = props;
    const { url, name, caption, showPreview, previewWidth, textAlignment } = block.props;
    const t = useT();
    const controls = useContext(NoteImageContext);
    const figure = useRef<HTMLElement>(null);
    const drag = useRef<{ pointerId: number; x: number; width: number; limit: number } | null>(null);
    const [width, setWidth] = useState<number>();
    if (!url) return <ImageBlock {...props} />;

    const editing = controls?.captionId === block.id;
    const changeWidth = (value: number) => {
      if (editor.isEditable) editor.updateBlock(block.id, { props: { previewWidth: value } });
    };
    const bounds = () => {
      const element = figure.current!;
      return { width: element.clientWidth, limit: element.parentElement!.clientWidth };
    };

    return <figure ref={figure} className="bn-file-block-content-wrapper notes-image" contentEditable={false}
      style={{ width: showPreview ? (width ?? previewWidth ?? "fit-content") : "100%" }}>
      {showPreview ? <div className="bn-visual-media-wrapper">
        <ImagePreview {...props} />
        {controls && (["left", "right"] as const).map((side) => <button
          key={side}
          type="button"
          tabIndex={side === "right" ? 0 : -1}
          aria-keyshortcuts="ArrowLeft ArrowRight"
          aria-label={t("Resize image")}
          className={`bn-resize-handle is-${side}`}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0 || !editor.isEditable) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = { pointerId: event.pointerId, x: event.clientX, ...bounds() };
          }}
          onPointerMove={(event) => {
            const start = drag.current;
            if (!start || start.pointerId !== event.pointerId) return;
            setWidth(resizedImageWidth(start, event.clientX - start.x, side, textAlignment === "center"));
          }}
          onPointerUp={(event) => {
            const start = drag.current;
            if (!start || start.pointerId !== event.pointerId) return;
            if (event.clientX !== start.x) changeWidth(resizedImageWidth(start, event.clientX - start.x, side, textAlignment === "center"));
          }}
          onLostPointerCapture={() => { drag.current = null; setWidth(undefined); }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            event.stopPropagation();
            changeWidth(resizedImageWidth(bounds(), event.key === "ArrowRight" ? 8 : -8, side, false));
          }}
        />)}
      </div> : <div className="bn-file-name-with-icon">
        <FileImage size={20} aria-hidden="true" /><span className="bn-file-name">{name || t("Image")}</span>
      </div>}
      {(caption || editing) && <figcaption className="bn-file-caption" dir="auto">
        {editing ? <CaptionEditor caption={caption} close={() => controls.editCaption(null)}
          save={(value) => { if (editor.isEditable) editor.updateBlock(block.id, { props: { caption: value } }); }} />
          : controls ? <button type="button" title={t("Edit caption")} onClick={() => controls.editCaption(block.id)}>{caption}</button>
          : caption}
      </figcaption>}
    </figure>;
  },
});
