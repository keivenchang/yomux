// SPDX-FileCopyrightText: Copyright (c) 2026 Keiven Chang. All rights reserved.
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
//
// Source entry for the vendored ProseMirror spike bundle.
// Rebuild with:
// cd tools/prosemirror-bundle
// npm ci
// npm run build

import {MarkdownParser, MarkdownSerializer, defaultMarkdownParser, defaultMarkdownSerializer} from 'prosemirror-markdown';
import {DOMParser, DOMSerializer, Schema} from 'prosemirror-model';
import {EditorState, Plugin, Selection, TextSelection, Transaction} from 'prosemirror-state';
import {baseKeymap, setBlockType, toggleMark} from 'prosemirror-commands';
import {Decoration, DecorationSet, EditorView} from 'prosemirror-view';
import {keymap} from 'prosemirror-keymap';
import {closeHistory, history, redo, undo} from 'prosemirror-history';
import {addListNodes, bulletList, liftListItem, listItem, orderedList, sinkListItem, splitListItem, wrapInList} from 'prosemirror-schema-list';
import MarkdownIt from 'markdown-it';

window.YOmuxProseMirror = {
  DOMParser,
  DOMSerializer,
  Decoration,
  DecorationSet,
  EditorState,
  EditorView,
  MarkdownParser,
  MarkdownSerializer,
  Plugin,
  Schema,
  Selection,
  TextSelection,
  Transaction,
  addListNodes,
  bulletList,
  baseKeymap,
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  keymap,
  closeHistory,
  history,
  listItem,
  liftListItem,
  orderedList,
  redo,
  setBlockType,
  sinkListItem,
  splitListItem,
  toggleMark,
  undo,
  wrapInList,
  MarkdownIt,
};
