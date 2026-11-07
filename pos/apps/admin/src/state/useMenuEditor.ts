import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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

/** Where the document being edited came from. */
export type Source =
  | { kind: 'draft'; revision: number; updatedAt: string }
  | { kind: 'published'; version: number }
  | { kind: 'empty' };

export interface Notice {
  tone: 'ok' | 'error' | 'info';
  text: string;
}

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

  const [state, setState] = useState<EditorState | undefined>(undefined);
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
  }, [sourceQuery.data, sourceQuery.dataUpdatedAt]);

  const document = state?.document;
  const dirty = state !== undefined && !deepEqual(state.document, state.baseline);
  const liveIssues = useMemo(() => {
    if (document === undefined) return NO_ISSUES;
    const result = validateDocument(document);
    return result.ok ? NO_ISSUES : new IssueIndex(result.issues);
  }, [document]);

  const setDocument = useCallback((next: MenuDocument) => {
    setState((prev) => (prev === undefined ? prev : { ...prev, document: next }));
    setNotice(undefined);
  }, []);

  const reload = useCallback(async () => {
    setConflict(undefined);
    setNotice(undefined);
    await queryClient.invalidateQueries({ queryKey: ['editor-source'] });
    await queryClient.invalidateQueries({ queryKey: ['published-menu'] });
  }, [queryClient]);

  const save = useCallback(async (): Promise<boolean> => {
    if (state === undefined || busy !== undefined) return false;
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
  }, [state, busy]);

  const publish = useCallback(
    async (notes: string): Promise<boolean> => {
      if (state === undefined || busy !== undefined) return false;
      setBusy('publish');
      // One key per publish attempt; a retry after a network failure reuses it.
      publishKey.current ??= newIdempotencyKey();
      try {
        const result = await publishMenu(notes, publishKey.current);
        publishKey.current = undefined;
        setLastPublished(result);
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
        setNotice({ tone: 'error', text: describeError(error) });
        return false;
      } finally {
        setBusy(undefined);
      }
    },
    [state, busy, queryClient],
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
    lastPublished,
    publishBlocker,
    setDocument,
    save,
    publish,
    reload,
  };
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'NETWORK') return error.message;
    if (error.status === 503) return `The hub cannot do that right now: ${error.message}`;
    return `${error.message} (${error.code})`;
  }
  if (error instanceof Error) return error.message;
  return 'Something went wrong';
}
