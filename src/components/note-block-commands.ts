import { createExtension, docToBlocks, getNodeById, type ExtensionOptions } from "@blocknote/core";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { Extension } from "@tiptap/core";
import { closeHistory, isHistoryTransaction } from "@tiptap/pm/history";
import type { Node } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

// The editable itself remains the input (including IME replacements). Only
// text edits wholly inside this newly typed range belong to the command.
type Draft = { from: number; to: number; plus: boolean; placeholder?: string };

function draftRange(current: Draft, doc: Node) {
  const block = current.placeholder ? getNodeById(current.placeholder, doc) : undefined;
  const from = block ? block.posBeforeNode : current.from;
  return { from, to: block ? from + block.node.nodeSize : current.to, block };
}

function queryEnd(draft: Draft, tr: Transaction) {
  let end = draft.to;
  for (const step of tr.steps) {
    if (!(step instanceof ReplaceStep) || step.from < draft.from || step.to > end ||
        step.slice.openStart || step.slice.openEnd || step.slice.content.content.some((node) => !node.isText)) return;
    end += step.slice.size - (step.to - step.from);
  }
  return end;
}

function transient(tr: Transaction) {
  tr.setMeta("addToHistory", false).setMeta("preventUpdate", true);
}

export const noteBlockCommands = createExtension(({ editor }: ExtensionOptions) => {
  let draft: Draft | undefined;
  const menu = () => editor.getExtension(SuggestionMenu)!;

  // A '+' placeholder is provisional too. Its insertion and the command
  // must be one history event, isolated from the edits on either side.
  function record(action: (tr: Transaction) => void) {
    editor.transact((tr) => {
      closeHistory(tr);
      action(tr);
    });
    editor.transact(closeHistory);
  }

  function finish(outcome: "cancel" | "literal" | (() => void)) {
    const current = draft;
    if (!current) return;
    draft = undefined;
    if (menu().shown()) menu().closeMenu();

    const { doc, selection, storedMarks } = editor.prosemirrorState;
    const { from, to, block } = draftRange(current, doc);
    if (from < to) {
      editor.transact((tr) => {
        transient(tr);
        tr.delete(from, to);
      });
    }
    if (outcome === "cancel") return;
    if (outcome === "literal") {
      // A path, date, etc. typed after '/' is a real edit when the menu
      // dismisses itself. Replay the exact slice, including all marks.
      if (from < to) editor.transact((tr) => {
        tr.replace(from, from, doc.slice(from, to));
        tr.setSelection(selection.getBookmark().resolve(tr.doc));
        tr.setStoredMarks(storedMarks);
      });
      return;
    }
    record((tr) => {
      if (block) {
        tr.insert(from, block.node);
        if (current.from < current.to) tr.delete(current.from, current.to);
        tr.setSelection(TextSelection.create(tr.doc, current.from));
      }
      outcome();
    });
  }

  function cancel() {
    if (!draft) return false;
    finish("cancel");
    return true;
  }

  return {
    key: "noteBlockCommands",
    shouldOpen(tr: Transaction) {
      if (draft || !tr.selection.empty || tr.selection.$from.parent.type.spec.code) return false;
      const from = tr.selection.from;
      draft = { from, to: from, plus: false };
      return true;
    },
    add(id: string, above: boolean) {
      cancel();
      const block = editor.getBlock(id);
      if (!block || !editor.isEditable) return;
      const reuse = !above && block.type !== "codeBlock" && Array.isArray(block.content) && !block.content.length;
      const target = editor.transact((tr) => {
        transient(tr);
        const target = reuse ? block : editor.insertBlocks([{ type: "paragraph" }], block, above ? "before" : "after")[0];
        editor.setTextCursorPosition(target);
        return target;
      });
      const from = editor.prosemirrorState.selection.from;
      draft = { from, to: from, plus: true, placeholder: reuse ? undefined : target.id };
      menu().openSuggestionMenu("/");
    },
    // An unrelated change (e.g. a completed upload) may have to save
    // while the menu is open. Strip the draft from a copy, never the view.
    documentForSave() {
      if (!draft) return editor.document;
      const { tr } = editor.prosemirrorState;
      const { from, to } = draftRange(draft, tr.doc);
      return docToBlocks(tr.delete(from, to).doc);
    },
    active: () => !!draft,
    cancel,
    empty: () => draft && draft.from === draft.to,
    accept(action: () => void) {
      if (draft && editor.isEditable) finish(action);
    },
    run(action: () => void) {
      if (!editor.isEditable) return;
      if (draft) finish(action);
      else record(action);
    },
    mount({ dom, signal }: { dom: HTMLElement; signal: AbortSignal }) {
      // Some phone keyboards send beforeinput with no corresponding keydown.
      dom.addEventListener("beforeinput", (event) => {
        if (!draft || !event.cancelable || event.isComposing || editor.prosemirrorView.composing) return;
        if (event.inputType === "historyUndo" || event.inputType === "historyRedo" ||
            (event.inputType === "deleteContentBackward" && draft.from === draft.to)) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }, { capture: true, signal });
      const unsubscribe = menu().store.subscribe(({ currentVal }) => {
        const current = draft;
        if (!current || currentVal?.show) return;
        // BlockNote closes first, clears the query and calls onItemClick
        // synchronously. A close without a command may be a literal '/'.
        queueMicrotask(() => {
          if (draft === current) finish(current.plus ? "cancel" : "literal");
        });
      });
      return () => { draft = undefined; unsubscribe(); };
    },
    tiptapExtensions: [Extension.create({
      name: "noteCommandInput",
      dispatchTransaction({ transaction: tr, next }) {
        const current = draft;
        if (!current) return next(tr);
        if (isHistoryTransaction(tr)) { cancel(); return; }
        if (tr.docChanged) {
          const end = queryEnd(current, tr);
          if (end !== undefined) {
            current.to = end;
            transient(tr);
          } else {
            const from = tr.mapping.map(current.from);
            if (tr.doc.resolve(from).parent !== tr.before.resolve(current.from).parent) {
              // A structural change in the same line, such as a rich
              // paste, takes ownership of the text as an ordinary edit.
              finish("literal");
              return next(tr);
            }
            // BlockNote's decoration still references the old position
            // during this dispatch. Close before that position goes stale.
            if (from !== current.from) {
              menu().closeMenu();
              current.to += from - current.from;
              current.from = from;
              next(tr);
              if (draft === current) cancel();
              return;
            }
          }
        }
        next(tr);
        if (draft !== current || !menu().shown()) return;
        const selection = editor.prosemirrorState.selection;
        // Never let clearQuery consume existing text after the caret.
        if (selection.from !== current.to || !selection.empty || (!current.plus && current.from === current.to)) {
          finish(current.plus ? "cancel" : "literal");
        }
      },
    })],
  };
});
