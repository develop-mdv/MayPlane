'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { Hub, SessionDetail } from '@/lib/hub';

const pageSize = 40;
const recent = new WeakMap<Hub['api'], Map<string, SessionDetail>>();
type Unchanged = {
  unchanged: true;
  id: string;
  epoch: string;
  revision: number;
};

function remember(api: Hub['api'], detail: SessionDetail) {
  const cache = recent.get(api) || new Map<string, SessionDetail>();
  recent.set(api, cache);
  cache.delete(detail.id);
  const messages = detail.messages.slice(-pageSize);
  if (messages.reduce((n, m) => n + m.content.length, 0) > 500000) return;
  if (cache.size >= 6) cache.delete(cache.keys().next().value!);
  cache.set(detail.id, {
    ...detail,
    messages,
    hasOlder: detail.hasOlder || detail.messages.length > pageSize,
  });
}

function merge(current: SessionDetail, next: SessionDetail) {
  const positions = new Map(current.messages.map((m) => [m.position, m]));
  const first = current.messages[0]?.position;
  for (const message of next.messages) {
    if (current.hasOlder && message.position < first) continue;
    if (message.appendFrom !== undefined) {
      const previous = positions.get(message.position);
      if (
        !previous ||
        previous.id !== message.id ||
        previous.content.length !== message.appendFrom
      )
        throw new Error('Chat history changed');
      positions.set(message.position, {
        ...message,
        content: previous.content + message.content,
        appendFrom: undefined,
      });
    } else positions.set(message.position, message);
  }
  return {
    ...next,
    hasOlder: current.hasOlder,
    messages: [...positions.values()].sort((a, b) => a.position - b.position),
  };
}

// AgentChat is keyed by session ID. Scope both memory and network activity to
// this login. A page of old messages must never advance the live revision.
export function useChatHistory(
  { api, feed }: Hub,
  id: string | undefined,
  scroller: RefObject<HTMLDivElement | null>,
  onPrepend: () => void,
) {
  const [detail, setDetail] = useState<SessionDetail | null>(
    () => (id && recent.get(api)?.get(id)) || null,
  );
  const [detailError, setDetailError] = useState('');
  const [olderError, setOlderError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const latest = useRef(detail);
  const lifetime = useRef<AbortController | null>(null);
  const paging = useRef(false);
  const anchor = useRef<{ node: HTMLElement; top: number } | null>(null);
  const requestId = useRef(0);

  const reload = useCallback(async () => {
    const signal = lifetime.current?.signal;
    if (!id || !signal || signal.aborted) return;
    const before = latest.current;
    const request = ++requestId.current;
    const tail = before?.messages.at(-1);
    const query = before
      ? '&since=' +
        before.revision +
        '&epoch=' +
        before.epoch +
        (tail?.role === 'assistant'
          ? '&tail=' + tail.position + '&offset=' + tail.content.length
          : '')
      : '';
    const next = await api<
      | SessionDetail
      | Unchanged
      | (Pick<
          SessionDetail,
          'id' | 'epoch' | 'revision' | 'messages' | 'delta'
        > & { messagesOnly: true })
    >(
      `/hub/sessions/${id}?limit=${pageSize}${query}`,
      'GET',
      undefined,
      signal,
    );
    if (signal.aborted || request !== requestId.current) return;
    if (
      !next ||
      next.id !== id ||
      !next.epoch ||
      !Number.isSafeInteger(next.revision)
    )
      throw new Error(
        'The panel returned an unexpected response. Please try again.',
      );
    setDetailError('');
    if ('unchanged' in next) return;
    const current = latest.current;
    const page =
      'messagesOnly' in next && next.messagesOnly && current
        ? { ...current, ...next }
        : (next as SessionDetail);
    if (!Array.isArray(page.messages) || !Array.isArray(page.approvals))
      throw new Error(
        'The panel returned an unexpected response. Please try again.',
      );
    const result =
      page.delta && current && current.epoch === page.epoch
        ? merge(current, page)
        : page;
    latest.current = result;
    remember(api, result);
    setDetail(result);
  }, [api, id]);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    lifetime.current = controller;
    const stop = feed.watch('chat:' + id, reload, setDetailError, 2000);
    return () => {
      controller.abort();
      stop();
    };
  }, [feed, id, reload]);

  async function earlier() {
    const current = latest.current;
    const signal = lifetime.current?.signal;
    if (
      !id ||
      !current?.hasOlder ||
      paging.current ||
      !signal ||
      signal.aborted
    )
      return;
    paging.current = true;
    setLoadingOlder(true);
    setOlderError('');
    try {
      const first = current.messages[0].position;
      const page = await api<SessionDetail>(
        `/hub/sessions/${id}?limit=${pageSize}&before=${first}&epoch=${current.epoch}`,
        'GET',
        undefined,
        signal,
      );
      const live = latest.current;
      if (
        signal.aborted ||
        live?.epoch !== current.epoch ||
        live.messages[0]?.position !== first
      )
        return;
      if (
        page.id !== id ||
        page.epoch !== current.epoch ||
        !Array.isArray(page.messages)
      )
        throw new Error('Could not load earlier messages.');
      const node = scroller.current?.querySelector<HTMLElement>(
        '[data-chat-position]',
      );
      if (node)
        anchor.current = { node, top: node.getBoundingClientRect().top };
      onPrepend();
      latest.current = {
        ...live,
        messages: [...page.messages, ...live.messages],
        hasOlder: page.hasOlder,
      };
      setDetail(latest.current);
    } catch (reason) {
      if (!signal.aborted) {
        setOlderError('Could not load earlier messages.');
        if ((reason as { status?: number }).status === 409)
          void reload().catch(() => {});
      }
    } finally {
      paging.current = false;
      if (!signal.aborted) setLoadingOlder(false);
    }
  }

  useLayoutEffect(() => {
    const saved = anchor.current;
    anchor.current = null;
    if (saved?.node.isConnected && scroller.current)
      scroller.current.scrollBy({
        top: saved.node.getBoundingClientRect().top - saved.top,
        behavior: 'instant',
      });
  }, [detail, scroller]);

  return { detail, detailError, reload, earlier, loadingOlder, olderError };
}
