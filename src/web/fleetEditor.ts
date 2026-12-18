// CodeMirror 6 editor for the Fleet Command "edit as a bash script" modal.
// Replaces the plain <textarea> with shell syntax highlighting, line numbers,
// bracket matching and a token/recent-command autocompleter — while keeping the
// modal's contract (a getValue/onChange/onRun surface) so main.ts stays thin.
import { EditorState, Prec, type Extension } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, placeholder as cmPlaceholder,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  StreamLanguage, syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput,
} from '@codemirror/language';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import {
  autocompletion, completionKeymap, completeFromList, closeBrackets, closeBracketsKeymap,
  type Completion,
} from '@codemirror/autocomplete';
import { tags as t } from '@lezer/highlight';

// Common shell keywords/builtins/snippets offered as keyword completions. These
// rank below recent fleet commands but above nothing — enough to feel IDE-ish
// without pretending to know the box's $PATH.
export const SHELL_BUILTINS: string[] = [
  'set -euo pipefail', 'if', 'then', 'elif', 'else', 'fi', 'for', 'while', 'do', 'done',
  'case', 'esac', 'function', 'return', 'break', 'continue', 'local', 'export', 'readonly',
  'echo', 'printf', 'read', 'cd', 'pwd', 'test', 'true', 'false', 'exit', 'trap', 'eval',
  'source', 'command', 'sudo', 'systemctl', 'journalctl', 'docker', 'apt-get', 'grep',
  'sed', 'awk', 'find', 'xargs', 'curl', 'tar', 'kill', 'ps', 'df', 'free', 'uptime',
];

// Pure: merge recent commands (first, deduped, blanks dropped) with the builtins.
// Recent entries are tagged so the UI shows "recent" and they rank ahead of the
// keyword block when CodeMirror's fuzzy matcher scores equally.
export function buildCompletions(recent: string[]): Completion[] {
  const seen = new Set<string>();
  const out: Completion[] = [];
  for (const raw of recent) {
    const label = (raw || '').trim();
    if (!label || seen.has(label)) continue;
    seen.add(label);
    out.push({ label, type: 'text', detail: 'recent', boost: 1 });
  }
  for (const label of SHELL_BUILTINS) {
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label, type: 'keyword' });
  }
  return out;
}

// Highlight + chrome theme driven entirely by the style.css token fence, so a
// theme switch re-skins the editor with no JS at all: HighlightStyle and
// EditorView.theme emit real CSS classes, so `var()` and `color-mix()` are just
// values the browser resolves per document — nothing here re-runs on switch.
// The editor is display content on recessed screen glass, so its syntax hues
// come from the --syn-* tokens and its chrome from the shared chassis roles.
const HIGHLIGHT = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.operatorKeyword], color: 'var(--accent)' },
  { tag: [t.string, t.special(t.string)], color: 'var(--syn-string)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--dim)', fontStyle: 'italic' },
  { tag: [t.number, t.bool, t.null], color: 'var(--syn-const)' },
  { tag: [t.variableName, t.propertyName], color: 'var(--text)' },
  { tag: [t.definitionKeyword, t.function(t.variableName)], color: 'var(--syn-fn)' },
  { tag: [t.operator, t.punctuation], color: 'var(--muted)' },
  { tag: t.atom, color: 'var(--syn-const)' },
]);

// Height is deliberately absent here: the editor stretches to fill its host
// (`.fleet-script`, a flex row), so the modal's own max-height governs how tall
// it gets and the editor is the part that yields when the modal runs out of
// room. A `max-height` of its own would leave the modal free to grow past the
// viewport and take the footer keys with it.
const THEME = EditorView.theme({
  '&': {
    color: 'var(--text)', backgroundColor: 'var(--screen)',
    border: '1px solid var(--border)', borderRadius: '8px',
    boxShadow: 'inset 0 2px 5px rgba(0, 0, 0, calc(0.5 * var(--shade)))',
    fontSize: '12.5px',
  },
  '&.cm-focused': {
    outline: 'none', borderColor: 'color-mix(in srgb, var(--accent) 45%, transparent)',
    boxShadow: 'inset 0 2px 5px rgba(0, 0, 0, calc(0.5 * var(--shade))), 0 0 0 2px color-mix(in srgb, var(--accent) 12%, transparent)',
  },
  // No minHeight: a floor on the scroller would stop it shrinking inside the
  // editor box and spill the content instead of scrolling it. The floor lives
  // on `.fleet-script` in style.css, where it bounds the whole editor.
  //
  // fontFamily stays a LITERAL and deliberately does NOT read var(--face): the
  // face token is the chassis legend face, which a theme may set to a sans
  // stack (Original does), and this is screen content — a shell script whose
  // indentation and column alignment only survive in a monospace face. Same
  // reason termFont.ts keeps its own bundled stack for the terminal.
  '.cm-scroller': {
    fontFamily: "'MesloLGMDZ Nerd Font', 'MesloLGSDZ Nerd Font', ui-monospace, SFMono-Regular, Menlo, monospace",
    lineHeight: '1.5',
  },
  '.cm-content': { padding: '8px 0', caretColor: 'var(--accent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)' },
  '.cm-gutters': {
    backgroundColor: 'transparent', color: 'var(--syn-gutter)', border: 'none',
  },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 4%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--muted)' },
  '&.cm-focused .cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)', color: 'inherit',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 20%, transparent)',
  },
  '.cm-placeholder': { color: 'var(--dim)' },
  '.cm-tooltip.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--panel)', border: '1px solid var(--border)',
    borderRadius: '8px', overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)', color: 'var(--text)',
  },
  '.cm-completionDetail': { color: 'var(--muted)', fontStyle: 'normal' },
}, { dark: true });

export interface FleetScriptEditor {
  readonly dom: HTMLElement;
  getValue(): string;
  setValue(text: string): void;
  focus(): void;
  destroy(): void;
}

export interface FleetScriptEditorOptions {
  initial: string;
  recent: string[];
  placeholder?: string;
  onChange?: (value: string) => void;
  onRun?: () => void;     // ⌘/Ctrl+Enter while the editor is focused
  onSave?: () => void;    // ⌘/Ctrl+S while the editor is focused
  onEscape?: () => void;  // Escape with no completion popup open
}

export function createFleetScriptEditor(opts: FleetScriptEditorOptions): FleetScriptEditor {
  const completions = buildCompletions(opts.recent);

  // Mod-Enter needs Prec.high: defaultKeymap (in the combined keymap below,
  // registered earlier = higher precedence) binds Mod-Enter to insertBlankLine,
  // which would otherwise shadow the advertised run shortcut entirely. Escape
  // deliberately stays at default precedence AFTER the combined keymap, so
  // completionKeymap consumes it first while the popup is open.
  const runKeymap = Prec.high(keymap.of([
    { key: 'Mod-Enter', preventDefault: true, run: () => { opts.onRun?.(); return true; } },
    // preventDefault matters here too: without it the browser's own save dialog
    // opens over the modal.
    { key: 'Mod-s', preventDefault: true, run: () => { opts.onSave?.(); return true; } },
  ]));
  const escapeKeymap = keymap.of([
    { key: 'Escape', run: () => { opts.onEscape?.(); return true; } },
  ]);

  const extensions: Extension[] = [
    lineNumbers(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    history(),
    drawSelection(),
    dropCursor(),
    indentOnInput(),
    bracketMatching(),
    closeBrackets(),
    StreamLanguage.define(shell),
    syntaxHighlighting(HIGHLIGHT),
    autocompletion({ override: [completeFromList(completions)], icons: false }),
    EditorState.allowMultipleSelections.of(true),
    EditorView.lineWrapping,
    THEME,
    // completionKeymap before escapeKeymap so Escape closes an open popup first.
    keymap.of([...closeBracketsKeymap, ...completionKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
    runKeymap,
    escapeKeymap,
  ];

  if (opts.placeholder) extensions.push(cmPlaceholder(opts.placeholder));
  if (opts.onChange) {
    extensions.push(EditorView.updateListener.of((u) => {
      if (u.docChanged) opts.onChange!(u.state.doc.toString());
    }));
  }

  const view = new EditorView({
    state: EditorState.create({ doc: opts.initial || '', extensions }),
  });

  return {
    dom: view.dom,
    getValue: () => view.state.doc.toString(),
    setValue: (text: string) => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    focus: () => view.focus(),
    destroy: () => view.destroy(),
  };
}
