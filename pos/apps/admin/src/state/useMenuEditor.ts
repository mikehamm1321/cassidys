import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { menuEditorMoneyFields } from '../components/fields';
import { UNREADABLE_ANSWER, unreadableAnswer } from './outdatedPage';
import type { MenuDocument } from '@cassidys/contracts';
import {
  ApiError,
  getDraft,
  getLocationId,
  getPublishedMenu,
  newIdempotencyKey,
  publishMenu,
  saveDraft,
  type PublishResponse,
} from '../api/menu-admin';
import { deepEqual, emptyDocument } from '../model/document';
import { IssueIndex, NO_ISSUES, validateDocument } from '../model/issues';
import { publishIssues } from '../model/publish-checks';
import { DraftHistory, removedText } from '../model/undo';

/** Where the document being edited came from. */
export type Source =
  | { kind: 'draft'; revision: number; updatedAt: string }
  | { kind: 'published'; version: number }
  | { kind: 'empty' };

export interface Notice {
  tone: 'ok' | 'error' | 'info';
  text: string;
  /** "Removed Large Pepperoni.": shown with Undo, for UNDO_NOTICE_MS. */
  undo?: boolean;
}

/** How long "Removed …" stays up with its Undo button. */
export const UNDO_NOTICE_MS = 10_000;

export interface Conflict {
  expectedRevision: number | undefined;
  actualRevision: number | undefined;
}

interface Loaded {
  document: MenuDocument;
  source: Source;
}

/** Draft → latest published → empty document, in that order (task card deliverable 3). */
export async function loadEditorSource(): Promise<Loaded> {
  try {
    const draft = await getDraft();
    return {
      document: draft.document,
      source: { kind: 'draft', revision: draft.revision, updatedAt: draft.updatedAt },
    };
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  const published = await getPublishedMenu();
  if (published !== undefined) {
    return {
      document: published.document,
      source: { kind: 'published', version: published.version },
    };
  }
  const locationId = (await getLocationId()) ?? 'main';
  return { document: emptyDocument(locationId), source: { kind: 'empty' } };
}

interface EditorState {
  document: MenuDocument;
  /** What the hub has (last loaded or saved); `dirty` compares against it. */
  baseline: MenuDocument;
  /** Draft revision on the hub; undefined until the first save. */
  revision: number | undefined;
  source: Source;
}

export function useMenuEditor() {
  const queryClient = useQueryClient();
  const sourceQuery = useQuery({
    queryKey: ['editor-source'],
    queryFn: loadEditorSource,
    retry: false,
    staleTime: Infinity,
  });
  const publishedQuery = useQuery({
    queryKey: ['published-menu'],
    queryFn: getPublishedMenu,
    retry: false,
  });

  const [state, setStateOnly] = useState<EditorState | undefined>(undefined);
  // The state as last set, for the changes that need what is on screen right now (undo).
  const stateRef = useRef<EditorState | undefined>(undefined);
  const setState = useCallback((next: EditorState | undefined) => {
    stateRef.current = next;
    setStateOnly(next);
  }, []);
  // Undo and redo for the draft (backlog 10); `historyVersion` redraws the buttons.
  const history = useRef(new DraftHistory());
  const [historyVersion, setHistoryVersion] = useState(0);
  const historyChanged = useCallback(() => {
    setHistoryVersion(history.current.version);
  }, []);
  const [issues, setIssues] = useState<IssueIndex>(NO_ISSUES);
  const [conflict, setConflict] = useState<Conflict | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [busy, setBusy] = useState<'save' | 'publish' | undefined>(undefined);
  const [lastPublished, setLastPublished] = useState<PublishResponse | undefined>(undefined);
  const appliedAt = useRef<number>(0);
  const publishKey = useRef<string | undefined>(undefined);

  // Apply each successful load exactly once (initial load and every Reload).
  useEffect(() => {
    const data = sourceQuery.data;
    if (data === undefined || sourceQuery.dataUpdatedAt === appliedAt.current) return;
    appliedAt.current = sourceQuery.dataUpdatedAt;
    setState({
      document: data.document,
      baseline: data.document,
      revision: data.source.kind === 'draft' ? data.source.revision : undefined,
      source: data.source,
    });
    setIssues(NO_ISSUES);
    setConflict(undefined);
    // What a closed field held was typed into the document this load replaces (R-79).
    menuEditorMoneyFields.forgetClosed();
    // A load (the first, or Reload) starts the steps again: undo never goes past it.
    history.current.clear();
    historyChanged();
  }, [sourceQuery.data, sourceQuery.dataUpdatedAt, setState, historyChanged]);

  const document = state?.document;
  const dirty = state !== undefined && !deepEqual(state.document, state.baseline);
  const liveIssues = useMemo(() => {
    if (document === undefined) return NO_ISSUES;
    const result = validateDocument(document);
    // Schema problems block Save and Publish; publish checks (a size whose toppings have no
    // price) block Publish only.
    const all = [...(result.ok ? [] : result.issues), ...publishIssues(document)];
    return all.length === 0 ? NO_ISSUES : new IssueIndex(all);
  }, [document]);

  const setDocument = useCallback(
    (next: MenuDocument) => {
      const current = stateRef.current;
      if (current === undefined) return;
      const change = history.current.record(current.document, next);
      setState({ ...current, document: next });
      historyChanged();
      if (change.kind === 'none') return;
      // A removal says so, with Undo; any other change puts the last message away (so an
      // Undo on screen always undoes the removal it names).
      setNotice(
        change.kind === 'structure' && change.removed !== undefined
          ? { tone: 'info', text: removedText(change.removed), undo: true }
          : undefined,
      );
    },
    [setState, historyChanged],
  );

  const undo = useCallback(() => {
    const current = stateRef.current;
    if (current === undefined) return;
    const back = history.current.undo(current.document);
    if (back === undefined) return;
    setState({ ...current, document: back });
    historyChanged();
    setNotice(undefined);
  }, [setState, historyChanged]);

  const redo = useCallback(() => {
    const current = stateRef.current;
    if (current === undefined) return;
    const forward = history.current.redo(current.document);
    if (forward === undefined) return;
    setState({ ...current, document: forward });
    historyChanged();
    setNotice(undefined);
  }, [setState, historyChanged]);

  // "Removed …" with Undo stays up for ten seconds, then goes.
  useEffect(() => {
    if (notice?.undo !== true) return;
    const shown = notice;
    const handle = window.setTimeout(() => {
      setNotice((now) => (now === shown ? undefined : now));
    }, UNDO_NOTICE_MS);
    return () => {
      window.clearTimeout(handle);
    };
  }, [notice]);

  const reload = useCallback(async () => {
    setConflict(undefined);
    setNotice(undefined);
    await reloadEditorQueries(queryClient);
  }, [queryClient]);

  const save = useCallback(async (): Promise<boolean> => {
    if (state === undefined || busy !== undefined) return false;
    // What is typed, not only the model: a price field holding "1,2O4.50" or nothing keeps
    // its last good value in the model, and saving that would save a number nobody sees.
    if (!menuEditorMoneyFields.check()) {
      setNotice({
        tone: 'error',
        text: menuEditorMoneyFields.firstNotice() ?? MONEY_FIELD_BLOCKED,
      });
      return false;
    }
    const checked = validateDocument(state.document);
    if (!checked.ok) {
      setIssues(new IssueIndex(checked.issues));
      setNotice({
        tone: 'error',
        text: `${checked.issues.length} problem${checked.issues.length === 1 ? '' : 's'} to fix before this can be saved.`,
      });
      return false;
    }
    setBusy('save');
    try {
      const saved = await saveDraft(checked.document, state.revision);
      setState({
        document: checked.document,
        baseline: checked.document,
        revision: saved.revision,
        source: { kind: 'draft', revision: saved.revision, updatedAt: saved.updatedAt },
      });
      setIssues(NO_ISSUES);
      setConflict(undefined);
      // Saved: undo starts again from here.
      history.current.clear();
      historyChanged();
      setNotice({
        tone: 'ok',
        text: `Draft saved (revision ${saved.revision}). Not live until you publish.`,
      });
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === 'DRAFT_CONFLICT') {
        const d = error.details as
          { expectedRevision?: number; actualRevision?: number } | undefined;
        setConflict({ expectedRevision: d?.expectedRevision, actualRevision: d?.actualRevision });
      } else if (error instanceof ApiError && (error.status === 422 || error.status === 400)) {
        const list = error.issues;
        setIssues(new IssueIndex(list));
        setNotice({
          tone: 'error',
          text:
            list.length > 0
              ? `The hub found ${list.length} problem${list.length === 1 ? '' : 's'} with the menu.`
              : error.message,
        });
      } else {
        setNotice({ tone: 'error', text: describeError(error) });
      }
      return false;
    } finally {
      setBusy(undefined);
    }
  }, [state, busy, setState, historyChanged]);

  const publish = useCallback(
    async (notes: string): Promise<boolean> => {
      if (state === undefined || busy !== undefined) return false;
      // The Changes tab shows this revision; the hub publishes it only if it is still the draft.
      const reviewed = state.revision;
      if (reviewed === undefined) return false;
      // Same guard as Save: a field still on screen holding "9.725" is not what gets published.
      if (!menuEditorMoneyFields.check()) {
        setNotice({
          tone: 'error',
          text: menuEditorMoneyFields.firstNotice() ?? MONEY_FIELD_BLOCKED,
        });
        return false;
      }
      setBusy('publish');
      // One key per publish attempt; a retry after a network failure reuses it.
      publishKey.current ??= newIdempotencyKey();
      try {
        const result = await publishMenu(notes, reviewed, publishKey.current);
        publishKey.current = undefined;
        queryClient.setQueryData(PUBLISH_CONFLICT_KEY, null);
        setLastPublished(result);
        history.current.clear();
        historyChanged();
        setNotice({
          tone: 'ok',
          text: `Published version ${result.version}. Terminals pick it up on their next menu refresh.`,
        });
        await queryClient.invalidateQueries({ queryKey: ['published-menu'] });
        await queryClient.invalidateQueries({ queryKey: ['menu-versions'] });
        return true;
      } catch (error) {
        if (!(error instanceof ApiError && error.code === 'NETWORK'))
          publishKey.current = undefined;
        if (error instanceof ApiError && error.status === 409 && error.code === 'DRAFT_CHANGED') {
          const d = error.details as { actualRevision?: number } | undefined;
          queryClient.setQueryData<PublishConflict>(PUBLISH_CONFLICT_KEY, {
            reviewedRevision: reviewed,
            actualRevision: d?.actualRevision,
          });
          return false;
        }
        setNotice({ tone: 'error', text: describeError(error) });
        return false;
      } finally {
        setBusy(undefined);
      }
    },
    [state, busy, queryClient, historyChanged],
  );

  const publishBlocker: string | undefined =
    state === undefined
      ? 'Loading'
      : state.revision === undefined || dirty
        ? 'Save the draft first'
        : !liveIssues.isEmpty
          ? 'Fix the problems in the editor first'
          : undefined;

  return {
    loading: sourceQuery.isPending,
    loadError: sourceQuery.error === null ? undefined : describeError(sourceQuery.error),
    retryLoad: () => {
      void sourceQuery.refetch();
    },
    state,
    document,
    dirty,
    issues,
    liveIssues,
    conflict,
    notice,
    dismissNotice: () => {
      setNotice(undefined);
    },
    busy,
    published: publishedQuery.data,
    /** The live menu has loaded (or is known not to exist); until then ids stay fixed. */
    publishedKnown: publishedQuery.isSuccess,
    lastPublished,
    publishBlocker,
    setDocument,
    save,
    publish,
    reload,
    undo,
    redo,
    // Read with the version, so a new step redraws the buttons.
    canUndo: historyVersion >= 0 && history.current.canUndo,
    canRedo: historyVersion >= 0 && history.current.canRedo,
  };
}

export const MONEY_FIELD_BLOCKED =
  'An amount is not filled in correctly. Fix the highlighted field, then save.';

/** The hub refused a publish because the draft moved on from the revision on screen. */
export interface PublishConflict {
  reviewedRevision: number;
  actualRevision: number | undefined;
}

/**
 * Kept in the query cache rather than in the hook, so the Changes tab (which shows it beside
 * the Publish button) can read it and reload without new props from the app shell.
 */
export const PUBLISH_CONFLICT_KEY = ['menu-publish-conflict'] as const;

/** Load the draft and the live menu again; clears a publish conflict. */
export async function reloadEditorQueries(client: QueryClient): Promise<void> {
  await client.invalidateQueries({ queryKey: ['editor-source'] });
  await client.invalidateQueries({ queryKey: ['published-menu'] });
  await client.invalidateQueries({ queryKey: PUBLISH_CONFLICT_KEY });
}

/** For the Changes tab: the publish conflict, if any, and how to reload. */
export function usePublishConflict(): {
  conflict: PublishConflict | null;
  reload: () => Promise<void>;
} {
  const client = useQueryClient();
  const query = useQuery<PublishConflict | null>({
    queryKey: PUBLISH_CONFLICT_KEY,
    // Asked again only on reload, which clears it.
    queryFn: () => null,
    initialData: null,
    staleTime: Infinity,
  });
  return {
    conflict: query.data,
    reload: () => reloadEditorQueries(client),
  };
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'NETWORK') return error.message;
    if (error.status === 503) return `The hub cannot do that right now: ${error.message}`;
    return `${error.message} (${error.code})`;
  }
  // Not the parse error itself: it means nothing to the person and hides what to do.
  if (unreadableAnswer(error)) return UNREADABLE_ANSWER;
  if (error instanceof Error) return error.message;
  return 'Something went wrong';
}
