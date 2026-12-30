'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';

// Measure variable-height pages before retiring them. Retain the exact space
// for scrolling back, and never unmount a focused or expanded control.
function Page({
  children,
  estimate,
  pinned,
}: {
  children: () => ReactNode;
  estimate?: number;
  pinned: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(estimate);
  useEffect(() => {
    const node = ref.current;
    if (!node || !('IntersectionObserver' in window)) {
      setHeight(undefined);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setHeight(undefined);
        else if (
          !node.matches(':focus-within') &&
          !node.querySelector('details[open], input, textarea')
        ) {
          const measured = node.getBoundingClientRect().height;
          if (measured) setHeight(measured);
        }
      },
      {
        root: node.closest('.chat-scroll, .hub-page'),
        rootMargin: '1200px 0px',
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const visible = pinned || height === undefined;
  return (
    <div
      className="list-window"
      ref={ref}
      style={visible ? undefined : { height }}
    >
      {visible && children()}
    </div>
  );
}

export function WindowedList<T>({
  items,
  position,
  children,
}: {
  items: T[];
  position?: (item: T) => number;
  children: (item: T) => ReactNode;
}) {
  const pages = [];
  for (let start = 0; start < items.length;) {
    // Stable keys for prepends and live edits, even when concurrent sessions
    // have non-contiguous message positions.
    const group = (index: number) =>
      Math.floor((position ? position(items[index]) : index) / 20);
    const key = group(start);
    let end = start + 1;
    while (end < items.length && group(end) === key) end++;
    const rows = items.slice(start, end);
    pages.push(
      <Page
        key={key}
        pinned={position ? end === items.length : start === 0}
        estimate={!position && start >= 40 ? rows.length * 69 : undefined}
      >
        {() => rows.map(children)}
      </Page>,
    );
    start = end;
  }
  return pages;
}
